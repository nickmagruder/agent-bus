/**
 * Local stdio-to-HTTP MCP bridge for clients that do not expand `${VAR}`
 * environment variables in HTTP `headers` (Google Antigravity, AG3 / #143).
 *
 *   node src/cli/mcp-bridge.ts <claude|codex|copilot|antigravity>
 *
 * Reads `AGENT_BUS_TOKEN_<PLATFORM>` and optional `AGENT_BUS_PORT` (default
 * 47823) from the environment, connects strictly to `http://127.0.0.1:<port>/mcp`,
 * forwards JSON-RPC messages between stdio and Streamable HTTP, and exits 0
 * when stdin closes. stdout carries JSON-RPC only; diagnostics go to stderr
 * with the bearer token scrubbed.
 */
import type { Readable, Writable } from 'node:stream';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_PORT } from '../shared/config.ts';
import { PLATFORMS, type Platform } from '../shared/platform.ts';

export const USAGE = `usage: node src/cli/mcp-bridge.ts <${PLATFORMS.join('|')}>`;

export interface McpBridgeOptions {
  argv: string[];
  env: NodeJS.ProcessEnv;
  stdin: Readable;
  stdout: Writable;
  stderr: Writable;
  fetch?: FetchLike;
  signal?: AbortSignal;
}

function scrubToken(text: string, token: string): string {
  const withoutExact = token ? text.replaceAll(token, '<token>') : text;
  return withoutExact.replace(/\bBearer\s+\S+/gi, 'Bearer <token>');
}

function describeError(error: unknown, seen = new Set<unknown>()): string {
  if (!(error instanceof Error)) return String(error);
  if (seen.has(error)) return error.message;
  seen.add(error);
  const cause = (error as { cause?: unknown }).cause;
  return cause === undefined
    ? error.message
    : `${error.message} (cause: ${describeError(cause, seen)})`;
}

/** JSON-RPC `-32000` error reply for a failed request; notifications get none. */
function forwardFailure(
  message: JSONRPCMessage,
  error: unknown,
  token: string,
): JSONRPCMessage | undefined {
  if (!('id' in message) || !('method' in message)) return undefined;
  return {
    jsonrpc: '2.0',
    id: message.id,
    error: {
      code: -32000,
      message: `agent-bus bridge could not reach the broker: ${scrubToken(describeError(error), token)}`,
    },
  };
}

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined || raw === '') return DEFAULT_PORT;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return undefined;
  const port = Number(trimmed);
  return Number.isInteger(port) && port >= 1 && port <= 65535 ? port : undefined;
}

function requestIdFromBody(body: unknown): string | number | undefined {
  if (typeof body !== 'string') return undefined;
  try {
    const parsed: unknown = JSON.parse(body);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      'method' in parsed &&
      'id' in parsed
    ) {
      const id = (parsed as { id?: unknown }).id;
      if (typeof id === 'string' || typeof id === 'number') return id;
    }
  } catch {
    // Non-JSON or batch body; no single request ID to track.
  }
  return undefined;
}

function safeStderr(stderr: Writable, line: string): void {
  try {
    if (!stderr.destroyed && !stderr.writableEnded) stderr.write(`${line}\n`);
  } catch {
    // Never crash the bridge while reporting a diagnostic.
  }
}

/** Runs the stdio-to-HTTP bridge until stdin closes or `signal` aborts. */
export async function runMcpBridge(options: McpBridgeOptions): Promise<number> {
  const platform = options.argv[0] as Platform;
  if (options.argv.length !== 1 || !PLATFORMS.includes(platform)) {
    safeStderr(options.stderr, USAGE);
    return 2;
  }

  const tokenName = `AGENT_BUS_TOKEN_${platform.toUpperCase()}`;
  const token = options.env[tokenName];
  if (!token) {
    safeStderr(options.stderr, `${tokenName} is not set`);
    return 2;
  }
  if (!/^[\x21-\x7e]+$/.test(token)) {
    safeStderr(options.stderr, `${tokenName} must be one word of printable ASCII`);
    return 2;
  }

  const port = parsePort(options.env.AGENT_BUS_PORT);
  if (port === undefined) {
    safeStderr(options.stderr, 'AGENT_BUS_PORT must be an integer between 1 and 65535');
    return 2;
  }

  const writeErr = (text: string): void => {
    safeStderr(options.stderr, `agent-bus mcp-bridge: ${scrubToken(text, token)}`);
  };

  let closing = false;
  const pending = new Map<string | number, JSONRPCMessage>();
  const pendingTimers = new Set<NodeJS.Immediate>();
  let resolveDone: ((code: number) => void) | undefined;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const baseFetch: FetchLike = options.fetch ?? fetch;
  const downstream = new StdioServerTransport(options.stdin, options.stdout);

  const sendDownstream = (message: JSONRPCMessage): void => {
    if (closing || options.stdout.destroyed || options.stdout.writableEnded) return;
    void downstream.send(message).catch((sendErr: unknown) => {
      if (!closing) writeErr(`write failed: ${describeError(sendErr)}`);
    });
  };

  const failPending = (id: string | number, error: unknown): void => {
    const request = pending.get(id);
    if (!request || closing) return;
    pending.delete(id);
    writeErr(`forward failed: ${describeError(error)}`);
    const reply = forwardFailure(request, error, token);
    if (reply) sendDownstream(reply);
  };

  // StreamableHTTPClientTransport resolves send() as soon as SSE headers arrive
  // and reads the body in the background; observe the SSE stream so a mid-call
  // disconnect or premature EOF still returns JSON-RPC -32000 instead of hanging.
  const observingFetch: FetchLike = async (input, init) => {
    const response = await baseFetch(input, init);
    const contentType = response.headers.get('content-type') ?? '';
    const requestId =
      init?.method?.toUpperCase() === 'POST' ? requestIdFromBody(init.body) : undefined;
    if (
      requestId === undefined ||
      !response.ok ||
      !contentType.toLowerCase().includes('text/event-stream') ||
      !response.body
    ) {
      return response;
    }
    const reader = response.body.getReader();
    const observedBody = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done: finished, value } = await reader.read();
          if (finished) {
            controller.close();
            // Let TextDecoderStream / EventSourceParserStream flush any final event first.
            const timer = setImmediate(() => {
              pendingTimers.delete(timer);
              failPending(requestId, new Error('SSE stream closed before response'));
            });
            pendingTimers.add(timer);
            return;
          }
          controller.enqueue(value);
        } catch (error) {
          controller.error(error);
          failPending(requestId, error);
        }
      },
      cancel(reason) {
        return reader.cancel(reason);
      },
    });
    return new Response(observedBody, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const upstream = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    fetch: observingFetch,
  });

  const ignoreStderrError = (): void => undefined;

  const onStop = (): void => {
    void shutdown(0);
  };

  const shutdown = async (code: number): Promise<void> => {
    if (closing) return;
    closing = true;
    for (const timer of pendingTimers) clearImmediate(timer);
    pendingTimers.clear();
    pending.clear();
    options.stdin.off('end', onStop);
    options.stdin.off('close', onStop);
    options.stdout.off('error', onStop);
    options.stdout.off('close', onStop);
    options.stderr.off('error', ignoreStderrError);
    options.signal?.removeEventListener('abort', onStop);
    await Promise.allSettled([downstream.close(), upstream.close()]);
    resolveDone?.(code);
  };

  downstream.onmessage = (message) => {
    if (closing) return;
    const isRequest = 'id' in message && 'method' in message;
    if (isRequest) pending.set(message.id, message);
    upstream.send(message).catch((error: unknown) => {
      if (closing) return;
      if (isRequest) {
        failPending(message.id, error);
      } else {
        writeErr(`forward failed: ${describeError(error)}`);
      }
    });
  };

  upstream.onmessage = (message) => {
    if (closing) return;
    if ('id' in message && !('method' in message) && message.id !== undefined) {
      pending.delete(message.id);
    }
    sendDownstream(message);
  };

  upstream.onerror = (error) => {
    if (!closing) writeErr(`upstream error: ${describeError(error)}`);
  };

  downstream.onerror = (error) => {
    if (!closing) writeErr(`stdio error: ${describeError(error)}`);
  };

  // StdioServerTransport does not close on stdin EOF or handle stdout EPIPE.
  downstream.onclose = onStop;
  options.stdin.once('end', onStop);
  options.stdin.once('close', onStop);
  options.stdout.once('error', onStop);
  options.stdout.once('close', onStop);
  options.stderr.on('error', ignoreStderrError);
  options.signal?.addEventListener('abort', onStop, { once: true });

  try {
    await upstream.start();
    await downstream.start();
  } catch (error) {
    writeErr(`failed to start: ${describeError(error)}`);
    await shutdown(1);
    return done;
  }

  if (
    options.stdin.readableEnded ||
    options.stdin.destroyed ||
    options.stdout.destroyed ||
    options.stdout.writableEnded ||
    options.signal?.aborted
  ) {
    await shutdown(0);
  }
  return done;
}

if (import.meta.main) {
  const controller = new AbortController();
  const stop = (): void => controller.abort();
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  process.exitCode = await runMcpBridge({
    argv: process.argv.slice(2),
    env: process.env,
    stdin: process.stdin,
    stdout: process.stdout,
    stderr: process.stderr,
    signal: controller.signal,
  });
}
