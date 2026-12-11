/**
 * JSON-RPC 2.0 framing for a worker's stdio (Phase 5 Wave 2, #175). A
 * worker's stdout is untrusted, so it is read from raw bytes with hard caps
 * and fails closed (D-E): one bad line ends the run. `RpcConnection` sits on
 * top of `RpcLineReader`.
 */

import type { Readable, Writable } from 'node:stream';
import type { ZodType } from 'zod';

/** Caps on what a worker may send. */
export const RPC_LIMITS = {
  /** One line, its `\n` and any `\r` before it not counted. */
  maxLineBytes: 8_000_000,
  /** Everything the worker writes to stdout over its whole run. */
  maxOutputBytes: 100_000_000,
  /** An error response's message is cut to this; its `data` is dropped. */
  maxErrorMessageChars: 200,
} as const;

export type RpcLimits = { [K in keyof typeof RPC_LIMITS]: number };

export type RpcFatalReason =
  'malformed' | 'line_too_long' | 'output_too_large' | 'unknown_response' | 'closed';

/**
 * The worker broke the protocol or went away; the run ends. Its message
 * names the reason only, never the worker's output.
 */
export class RpcFatalError extends Error {
  readonly reason: RpcFatalReason;

  constructor(reason: RpcFatalReason) {
    super(`worker JSON-RPC stream failed: ${reason}`);
    this.name = 'RpcFatalError';
    this.reason = reason;
  }
}

/** A parsed line: a JSON object with `jsonrpc: '2.0'`; nothing else checked yet. */
export type RpcMessage = { jsonrpc: '2.0' } & Record<string, unknown>;

const LF = 0x0a;
const CR = 0x0d;

/**
 * Splits a worker's stdout into JSON-RPC messages from raw bytes (no
 * `readline`: it has no length cap). `push` each chunk as it arrives; it
 * returns the messages whose lines it completed, or throws `RpcFatalError`.
 * The first failure sticks: every later `push` throws the same error.
 * A failing `push` returns nothing from its chunk, even lines before the bad one.
 * Empty lines are skipped.
 */
export class RpcLineReader {
  private readonly limits: Pick<RpcLimits, 'maxLineBytes' | 'maxOutputBytes'>;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  /** The current line's bytes so far, without its `\n`. */
  private parts: Uint8Array[] = [];
  private partBytes = 0;
  private totalBytes = 0;
  private failed: RpcFatalError | undefined;

  constructor(limits: Partial<RpcLimits> = {}) {
    this.limits = {
      maxLineBytes: checkLimit('maxLineBytes', limits.maxLineBytes),
      maxOutputBytes: checkLimit('maxOutputBytes', limits.maxOutputBytes),
    };
  }

  /** Keeps references to `chunk` until its line ends: never reuse the buffer. */
  push(chunk: Uint8Array): RpcMessage[] {
    if (this.failed) throw this.failed;
    try {
      return this.read(chunk);
    } catch (e) {
      // `read` throws only RpcFatalError (decode and parse errors become malformed).
      this.failed = e as RpcFatalError;
      this.parts = [];
      throw this.failed;
    }
  }

  private read(chunk: Uint8Array): RpcMessage[] {
    this.totalBytes += chunk.byteLength;
    if (this.totalBytes > this.limits.maxOutputBytes) throw new RpcFatalError('output_too_large');
    const out: RpcMessage[] = [];
    let start = 0;
    for (let nl = chunk.indexOf(LF); nl !== -1; nl = chunk.indexOf(LF, start)) {
      this.hold(chunk.subarray(start, nl));
      const message = this.finishLine();
      if (message) out.push(message);
      start = nl + 1;
    }
    this.hold(chunk.subarray(start));
    return out;
  }

  /** Adds bytes to the current line, failing as soon as no `\r\n` could save it. */
  private hold(bytes: Uint8Array): void {
    if (bytes.byteLength === 0) return;
    this.partBytes += bytes.byteLength;
    // One byte of slack for a `\r` that the `\n` would strip.
    if (this.partBytes > this.limits.maxLineBytes + 1) throw new RpcFatalError('line_too_long');
    this.parts.push(bytes);
  }

  private finishLine(): RpcMessage | undefined {
    let line = this.parts.length === 1 ? this.parts[0] : concat(this.parts, this.partBytes);
    this.parts = [];
    this.partBytes = 0;
    if (line === undefined) return undefined;
    if (line[line.byteLength - 1] === CR) line = line.subarray(0, -1);
    if (line.byteLength > this.limits.maxLineBytes) throw new RpcFatalError('line_too_long');
    if (line.byteLength === 0) return undefined;
    return parseMessage(line, this.decoder);
  }
}

/** A cap that is missing takes the default; one that isn't a positive integer is refused. */
function checkLimit(name: keyof RpcLimits, value: number | undefined): number {
  if (value === undefined) return RPC_LIMITS[name];
  // NaN or a negative cap would turn every `>` check off.
  if (!Number.isSafeInteger(value) || value < 1) throw new RangeError(`bad ${name}: ${value}`);
  return value;
}

function concat(parts: Uint8Array[], size: number): Uint8Array | undefined {
  if (parts.length === 0) return undefined;
  const line = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    line.set(part, at);
    at += part.byteLength;
  }
  return line;
}

function parseMessage(line: Uint8Array, decoder: TextDecoder): RpcMessage {
  let value: unknown;
  try {
    value = JSON.parse(decoder.decode(line));
  } catch {
    throw new RpcFatalError('malformed');
  }
  if (!isRpcMessage(value)) throw new RpcFatalError('malformed');
  return value;
}

function isRpcMessage(value: unknown): value is RpcMessage {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).jsonrpc === '2.0'
  );
}

/**
 * A JSON-RPC error response, or the error a request handler answers with.
 * The message is cut to `maxErrorMessageChars`; `data` is never kept.
 */
export class RpcError extends Error {
  readonly code: number;

  constructor(code: number, message: string, maxChars: number = RPC_LIMITS.maxErrorMessageChars) {
    super(cut(message, maxChars));
    this.name = 'RpcError';
    this.code = code;
  }
}

/** Cuts to `max` UTF-16 units without leaving half a surrogate pair. */
function cut(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = text.slice(0, max);
  return /[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head;
}

export type RpcConnectionOptions = {
  /** The worker's stdout. */
  input: Readable;
  /** The worker's stdin. */
  output: Writable;
  /** Answers a request from the worker; throw `RpcError` to answer with that error. */
  onRequest: (method: string, params: unknown) => Promise<unknown>;
  /** A throw here ends the run as `malformed` rather than escaping the stream listener. */
  onNotification: (method: string, params: unknown) => void;
  /**
   * Called once, when the worker breaks the protocol or goes away (not after
   * `close`). A throw here is dropped: the run has already ended.
   */
  onFatal: (e: RpcFatalError) => void;
  limits?: Partial<RpcLimits>;
};

type Pending = {
  schema: ZodType<unknown>;
  resolve: (value: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
};

type RequestId = string | number;

/**
 * JSON-RPC 2.0 over a worker's stdio. Anything the worker sends that breaks
 * the protocol (D-E) ends the connection: every pending request rejects with
 * the `RpcFatalError`, `onFatal` hears it once, and later requests reject at
 * once. An unknown incoming method is `onRequest`'s to refuse.
 */
export class RpcConnection {
  private readonly options: RpcConnectionOptions;
  private readonly reader: RpcLineReader;
  private readonly maxErrorMessageChars: number;
  private readonly pending = new Map<number, Pending>();
  private nextId = 1;
  /** Set once the connection has ended, by `close` or a fatal error. */
  private ended: RpcFatalError | undefined;

  constructor(options: RpcConnectionOptions) {
    this.options = options;
    this.reader = new RpcLineReader(options.limits);
    this.maxErrorMessageChars = checkLimit(
      'maxErrorMessageChars',
      options.limits?.maxErrorMessageChars,
    );
    const closed = () => this.fail(new RpcFatalError('closed'));
    options.input.on('data', (chunk: Buffer) => this.receive(chunk));
    options.input.on('end', closed);
    options.input.on('close', closed);
    options.input.on('error', closed);
    // Stays attached: a write to a dead worker (EPIPE) must never throw.
    options.output.on('error', closed);
  }

  /** Sends a request; its result must pass `schema`, or the connection fails closed. */
  request<T>(method: string, params: unknown, schema: ZodType<T>, timeoutMs: number): Promise<T> {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new RangeError(`bad timeoutMs: ${timeoutMs}`);
    }
    if (this.ended) return Promise.reject(this.ended);
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A late answer to this id is then an unknown response, so fatal.
        this.pending.delete(id);
        reject(new Error(`worker request ${method} timed out after ${timeoutMs} ms`));
      }, timeoutMs);
      this.pending.set(id, { schema, resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        this.send({ jsonrpc: '2.0', id, method, params });
      } catch (e) {
        // Params that can't be serialised (a BigInt, a cycle): nothing was sent.
        this.forget(id);
        reject(e as Error);
      }
    });
  }

  /** Sends a notification; does nothing once the connection has ended. */
  notify(method: string, params: unknown): void {
    this.send({ jsonrpc: '2.0', method, params });
  }

  /** Ends the connection: pending requests reject with `closed`; `onFatal` isn't called. */
  close(): void {
    if (this.end(new RpcFatalError('closed'))) this.options.output.end();
  }

  private send(message: object): void {
    if (this.ended) return;
    // Stdin ended under us: fail now rather than let requests wait out their timeouts.
    if (!this.options.output.writable) return this.fail(new RpcFatalError('closed'));
    this.options.output.write(`${JSON.stringify(message)}\n`);
  }

  private receive(chunk: Buffer): void {
    if (this.ended) return;
    try {
      for (const message of this.reader.push(chunk)) {
        if (this.ended) return;
        this.dispatch(message);
      }
    } catch (e) {
      // Anything else came from a callback or a schema: end the run rather
      // than throw out of the stream listener and take the broker down.
      this.fail(e instanceof RpcFatalError ? e : new RpcFatalError('malformed'));
    }
  }

  private dispatch(m: RpcMessage): void {
    if (typeof m.method === 'string') {
      if (!('id' in m)) return this.options.onNotification(m.method, m.params);
      if (!isRequestId(m.id)) throw new RpcFatalError('malformed');
      return this.answer(m.id, m.method, m.params);
    }
    if ('method' in m || !('id' in m)) throw new RpcFatalError('malformed');
    this.settle(m);
  }

  private settle(m: RpcMessage): void {
    const hasResult = 'result' in m;
    if (hasResult === 'error' in m) throw new RpcFatalError('malformed');
    const error = hasResult ? undefined : parseError(m.error, this.maxErrorMessageChars);
    const entry = typeof m.id === 'number' ? this.pending.get(m.id) : undefined;
    if (!entry) throw new RpcFatalError('unknown_response');
    if (hasResult) {
      const parsed = entry.schema.safeParse(m.result);
      if (!parsed.success) throw new RpcFatalError('malformed');
      this.forget(m.id as number);
      entry.resolve(parsed.data);
      return;
    }
    this.forget(m.id as number);
    entry.reject(error as RpcError);
  }

  private answer(id: RequestId, method: string, params: unknown): void {
    Promise.resolve()
      .then(() => this.options.onRequest(method, params))
      // A result that can't be serialised lands in the catch too.
      .then((result) => this.send({ jsonrpc: '2.0', id, result: result ?? null }))
      .catch((e: unknown) => {
        // Never pass a handler's own message to the worker: only an RpcError's.
        const error =
          e instanceof RpcError
            ? { code: e.code, message: e.message }
            : { code: -32603, message: 'Internal error' };
        this.send({ jsonrpc: '2.0', id, error });
      });
  }

  private forget(id: number): void {
    const entry = this.pending.get(id);
    if (entry) clearTimeout(entry.timer);
    this.pending.delete(id);
  }

  private fail(e: RpcFatalError): void {
    if (!this.end(e)) return;
    try {
      this.options.onFatal(e);
    } catch {
      // The run has ended and every request rejected; a caller bug must not crash the broker.
    }
  }

  /** Rejects every pending request with `e`; false if already ended. */
  private end(e: RpcFatalError): boolean {
    if (this.ended) return false;
    this.ended = e;
    // Stop reading: what the worker writes now is ignored, and teardown is the spawner's.
    this.options.input.pause();
    for (const [id, entry] of this.pending) {
      this.forget(id);
      entry.reject(e);
    }
    return true;
  }
}

function isRequestId(id: unknown): id is RequestId {
  return typeof id === 'string' || (typeof id === 'number' && Number.isFinite(id));
}

/** An error response's `error`: a numeric code and a string message, or malformed. */
function parseError(error: unknown, maxChars: number): RpcError {
  if (typeof error !== 'object' || error === null) throw new RpcFatalError('malformed');
  const { code, message } = error as Record<string, unknown>;
  if (!Number.isInteger(code) || typeof message !== 'string') {
    throw new RpcFatalError('malformed');
  }
  return new RpcError(code as number, message, maxChars);
}
