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
  return token ? text.replaceAll(token, '<token>') : text;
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

  const port = parsePort(options.env.AGENT_BUS_PORT);
  if (port === undefined) {
    safeStderr(options.stderr, 'AGENT_BUS_PORT must be an integer between 1 and 65535');
    return 2;
  }

  const writeErr = (text: string): void => {
    safeStderr(options.stderr, `agent-bus mcp-bridge: ${scrubToken(text, token)}`);
  };

  const url = new URL(`http://127.0.0.1:${port}/mcp`);
  const upstream = new StreamableHTTPClientTransport(url, {
    requestInit: { headers: { authorization: `Bearer ${token}` } },
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  const downstream = new StdioServerTransport(options.stdin, options.stdout);

  let closing = false;
  let resolveDone: ((code: number) => void) | undefined;
  const done = new Promise<number>((resolve) => {
    resolveDone = resolve;
  });

  const onStop = (): void => {
    void shutdown(0);
  };

  const shutdown = async (code: number): Promise<void> => {
    if (closing) return;
    closing = true;
    options.stdin.off('end', onStop);
    options.stdin.off('close', onStop);
    options.signal?.removeEventListener('abort', onStop);
    await Promise.allSettled([downstream.close(), upstream.close()]);
    resolveDone?.(code);
  };

  downstream.onmessage = (message) => {
    if (closing) return;
    upstream.send(message).catch((error: unknown) => {
      if (closing) return;
      writeErr(`forward failed: ${describeError(error)}`);
      const reply = forwardFailure(message, error, token);
      if (reply && !closing) {
        void downstream.send(reply).catch((sendErr: unknown) => {
          if (!closing) writeErr(`write failed: ${describeError(sendErr)}`);
        });
      }
    });
  };

  upstream.onmessage = (message) => {
    if (closing) return;
    void downstream.send(message).catch((sendErr: unknown) => {
      if (!closing) writeErr(`write failed: ${describeError(sendErr)}`);
    });
  };

  upstream.onerror = (error) => {
    if (!closing) writeErr(`upstream error: ${describeError(error)}`);
  };

  downstream.onerror = (error) => {
    if (!closing) writeErr(`stdio error: ${describeError(error)}`);
  };

  // StdioServerTransport does not close on stdin EOF, so listen explicitly.
  downstream.onclose = onStop;
  options.stdin.once('end', onStop);
  options.stdin.once('close', onStop);
  options.signal?.addEventListener('abort', onStop, { once: true });

  try {
    await upstream.start();
    await downstream.start();
  } catch (error) {
    writeErr(`failed to start: ${describeError(error)}`);
    await shutdown(1);
    return done;
  }

  if (options.stdin.readableEnded || options.stdin.destroyed || options.signal?.aborted) {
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
