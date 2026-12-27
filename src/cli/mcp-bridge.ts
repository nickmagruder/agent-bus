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
 *
 * Worker mode (#177 D-H): with `AGENT_BUS_WORKER_SESSION` and
 * `AGENT_BUS_WORKER_KEY` both set (a read-only worker's own bus identity),
 * every forwarded `tools/call` gets them as its `session` and `key`
 * arguments, replacing whatever the model sent, and `register` is refused
 * here, never forwarded. One without the other refuses to start. Neither
 * value is ever written to stdout or stderr: broker replies that name the
 * session (`update_task`'s `holder`) say `<worker session>` instead (#325).
 */
import type { Readable, Writable } from 'node:stream';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { DEFAULT_PORT } from '../shared/config.ts';
import { PLATFORMS, type Platform } from '../shared/platform.ts';
import { parseSessionId } from '../shared/session-id.ts';
import { SESSION_KEY_PATTERN, redactSessionKeys } from '../shared/session-key.ts';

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

/** What the bridge never writes out: the bearer token and, in worker mode, the identity. */
interface Secrets {
  token: string;
  worker?: WorkerIdentity;
}

interface WorkerIdentity {
  session: string;
  key: string;
}

function scrubToken(text: string, secrets: Secrets): string {
  let out = secrets.token ? text.replaceAll(secrets.token, '<token>') : text;
  if (secrets.worker) {
    out = out
      .replaceAll(secrets.worker.key, '<worker key>')
      .replaceAll(secrets.worker.session, '<worker session>');
  }
  // Any other session key (one the model sent, say) is blanked too.
  return redactSessionKeys(out.replace(/\bBearer\s+\S+/gi, 'Bearer <token>'));
}

/** A broker reply as the worker's model may see it: no session key, and not its own session ID. */
function hideIdentity(message: JSONRPCMessage, worker: WorkerIdentity): JSONRPCMessage {
  const text = redactSessionKeys(JSON.stringify(message));
  return JSON.parse(text.replaceAll(worker.session, '<worker session>')) as JSONRPCMessage;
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
  secrets: Secrets,
): JSONRPCMessage | undefined {
  if (!('id' in message) || !('method' in message)) return undefined;
  return {
    jsonrpc: '2.0',
    id: message.id,
    error: {
      code: -32000,
      message: `agent-bus bridge: request to the broker failed: ${scrubToken(describeError(error), secrets)}`,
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

const IDEMPOTENT_TOOLS: ReadonlySet<string> = new Set([
  'list_agents',
  'list_quota',
  'list_task_usage',
  'list_tasks',
]);
const TRANSIENT_SOCKET_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'UND_ERR_SOCKET']);
const MAX_TRANSIENT_RETRIES = 2;
const RETRY_BASE_MS = 50;

function isTransientSocketError(error: unknown, seen = new Set<unknown>()): boolean {
  if (typeof error !== 'object' || error === null || seen.has(error)) return false;
  seen.add(error);
  const code = (error as { code?: unknown }).code;
  if (typeof code === 'string' && TRANSIENT_SOCKET_CODES.has(code)) return true;
  return isTransientSocketError((error as { cause?: unknown }).cause, seen);
}

/**
 * Only read-only, repeatable JSON-RPC requests may be retried after a dropped
 * keep-alive socket (#286). Never check_inbox (which marks items delivered) or
 * any mutating tool.
 */
function isIdempotentRequestBody(body: unknown): boolean {
  if (typeof body !== 'string') return false;
  try {
    const parsed: unknown = JSON.parse(body);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return false;
    const msg = parsed as { id?: unknown; method?: unknown; params?: unknown };
    if (typeof msg.id !== 'string' && typeof msg.id !== 'number') return false;
    if (msg.method === 'initialize' || msg.method === 'tools/list') return true;
    if (msg.method === 'tools/call') {
      const params = msg.params;
      if (typeof params !== 'object' || params === null || Array.isArray(params)) return false;
      const name = (params as { name?: unknown }).name;
      return typeof name === 'string' && IDEMPOTENT_TOOLS.has(name);
    }
    return false;
  } catch {
    return false;
  }
}

function sleepWithAbort(ms: number, signal?: AbortSignal | null): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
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

const SESSION_NAME = 'AGENT_BUS_WORKER_SESSION';
const KEY_NAME = 'AGENT_BUS_WORKER_KEY';

/**
 * The worker identity from `env`: undefined outside worker mode, an error
 * line (naming the variable, never its value) when it is half set or malformed.
 */
function readWorker(
  env: NodeJS.ProcessEnv,
  platform: Platform,
): { worker?: WorkerIdentity; error?: string } {
  const session = env[SESSION_NAME];
  const key = env[KEY_NAME];
  if (session === undefined && key === undefined) return {};
  if (session === undefined || key === undefined) {
    return { error: `${SESSION_NAME} and ${KEY_NAME} must be set together` };
  }
  if (parseSessionId(session)?.platform !== platform) {
    return { error: `${SESSION_NAME} must be a ${platform} session ID` };
  }
  if (!SESSION_KEY_PATTERN.test(key)) return { error: `${KEY_NAME} must be a session key` };
  return { worker: { session, key } };
}

type Verdict = { forward: JSONRPCMessage } | { reply?: JSONRPCMessage };

/**
 * Worker mode's rule for one message from the model: a `tools/call` is
 * forwarded with the worker's `session` and `key` (the model's dropped), or,
 * for `register`, answered here with an error (a notification gets none).
 * Everything else passes as it is.
 */
function workerVerdict(message: JSONRPCMessage, worker: WorkerIdentity): Verdict {
  if (!('method' in message) || message.method !== 'tools/call') return { forward: message };
  const params = (message.params ?? {}) as { name?: unknown; arguments?: unknown };
  if (params.name === 'register') {
    if (!('id' in message)) return {};
    const error = { code: -32601, message: 'agent-bus bridge: a worker may not call register' };
    return { reply: { jsonrpc: '2.0', id: message.id, error } };
  }
  const given = params.arguments;
  const args =
    typeof given === 'object' && given !== null && !Array.isArray(given)
      ? (given as Record<string, unknown>)
      : {};
  return {
    forward: {
      ...message,
      params: { ...params, arguments: { ...args, session: worker.session, key: worker.key } },
    },
  };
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
  const platform =
    options.argv.length === 1 ? PLATFORMS.find((p) => p === options.argv[0]) : undefined;
  if (!platform) {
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

  const { worker, error: workerError } = readWorker(options.env, platform);
  if (workerError !== undefined) {
    safeStderr(options.stderr, workerError);
    return 2;
  }
  const secrets: Secrets = { token, ...(worker ? { worker } : {}) };

  const writeErr = (text: string): void => {
    safeStderr(options.stderr, `agent-bus mcp-bridge: ${scrubToken(text, secrets)}`);
  };

  let closing = false;
  const bridgeAbort = new AbortController();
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
    const reply = forwardFailure(request, error, secrets);
    if (reply) sendDownstream(reply);
  };

  // StreamableHTTPClientTransport resolves send() as soon as SSE headers arrive
  // and reads the body in the background; observe the SSE stream so a mid-call
  // disconnect or premature EOF still returns JSON-RPC -32000 instead of hanging.
  const observingFetch: FetchLike = async (input, init) => {
    const canRetry = init?.method?.toUpperCase() === 'POST' && isIdempotentRequestBody(init.body);
    let response: Response;
    for (let attempt = 0; ; attempt += 1) {
      try {
        response = await baseFetch(input, init);
        break;
      } catch (error) {
        if (
          !canRetry ||
          attempt >= MAX_TRANSIENT_RETRIES ||
          closing ||
          bridgeAbort.signal.aborted ||
          init?.signal?.aborted ||
          !isTransientSocketError(error)
        ) {
          throw error;
        }
        const retrySignal = init?.signal
          ? AbortSignal.any([init.signal, bridgeAbort.signal])
          : bridgeAbort.signal;
        const delayMs = Math.floor(RETRY_BASE_MS * 2 ** attempt * (1 + Math.random()));
        await sleepWithAbort(delayMs, retrySignal);
        if (closing || retrySignal.aborted) throw error;
      }
    }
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
    bridgeAbort.abort();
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

  downstream.onmessage = (received) => {
    if (closing) return;
    const verdict: Verdict = worker ? workerVerdict(received, worker) : { forward: received };
    if (!('forward' in verdict)) {
      if (verdict.reply) sendDownstream(verdict.reply);
      return;
    }
    const message = verdict.forward;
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
    // A worker never needs its identity: none reaches the model, even if a reply echoes it.
    sendDownstream(worker ? hideIdentity(message, worker) : message);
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
