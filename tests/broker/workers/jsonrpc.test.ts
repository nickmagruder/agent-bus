import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  RPC_LIMITS,
  RpcConnection,
  RpcError,
  RpcFatalError,
  RpcLineReader,
  type RpcLimits,
} from '../../../src/broker/workers/jsonrpc.ts';

const enc = new TextEncoder();
const bytes = (s: string): Uint8Array => enc.encode(s);

/** A valid JSON-RPC line of exactly `size` bytes, `\n` not counted. */
function lineOfSize(size: number): string {
  const head = '{"jsonrpc":"2.0","method":"';
  const tail = '"}';
  return head + 'a'.repeat(size - head.length - tail.length) + tail;
}

/** The `RpcFatalError` that `fn` throws; fails the test if it throws anything else. */
function fatalOf(fn: () => unknown): RpcFatalError {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(RpcFatalError);
    return e as RpcFatalError;
  }
  throw new Error('expected an RpcFatalError');
}

describe('RPC_LIMITS', () => {
  it('has the plan’s caps', () => {
    expect(RPC_LIMITS).toEqual({
      maxLineBytes: 8_000_000,
      maxOutputBytes: 100_000_000,
      maxErrorMessageChars: 200,
    });
  });
});

describe('RpcFatalError', () => {
  it('carries its reason and a message naming it', () => {
    const e = new RpcFatalError('line_too_long');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('RpcFatalError');
    expect(e.reason).toBe('line_too_long');
    expect(e.message).toContain('line_too_long');
  });
});

describe('RpcLineReader', () => {
  it('parses one message per line', () => {
    const r = new RpcLineReader();
    const out = r.push(
      bytes('{"jsonrpc":"2.0","id":1,"result":{}}\n{"jsonrpc":"2.0","method":"m"}\n'),
    );
    expect(out).toEqual([
      { jsonrpc: '2.0', id: 1, result: {} },
      { jsonrpc: '2.0', method: 'm' },
    ]);
  });

  it('joins a line split across chunks, and holds a partial line until its newline', () => {
    const r = new RpcLineReader();
    expect(r.push(bytes('{"jsonrpc":"2.'))).toEqual([]);
    expect(r.push(bytes('0","id":7,'))).toEqual([]);
    expect(r.push(bytes('"result":1}\n{"jsonrpc"'))).toEqual([
      { jsonrpc: '2.0', id: 7, result: 1 },
    ]);
    expect(r.push(bytes(':"2.0","method":"n"}\n'))).toEqual([{ jsonrpc: '2.0', method: 'n' }]);
  });

  it('joins a multi-byte character split across chunks', () => {
    const r = new RpcLineReader();
    const all = bytes('{"jsonrpc":"2.0","method":"é"}\n');
    const cut = all.indexOf(0xc3) + 1;
    expect(r.push(all.subarray(0, cut))).toEqual([]);
    expect(r.push(all.subarray(cut))).toEqual([{ jsonrpc: '2.0', method: 'é' }]);
  });

  it('accepts \\r\\n line endings, even with the \\r and \\n in separate chunks', () => {
    const r = new RpcLineReader();
    expect(r.push(bytes('{"jsonrpc":"2.0","id":1,"result":null}\r\n'))).toEqual([
      { jsonrpc: '2.0', id: 1, result: null },
    ]);
    expect(r.push(bytes('{"jsonrpc":"2.0","id":2,"result":null}\r'))).toEqual([]);
    expect(r.push(bytes('\n'))).toEqual([{ jsonrpc: '2.0', id: 2, result: null }]);
  });

  it('skips empty lines', () => {
    const r = new RpcLineReader();
    expect(r.push(bytes('\n\r\n{"jsonrpc":"2.0","method":"m"}\n\n'))).toEqual([
      { jsonrpc: '2.0', method: 'm' },
    ]);
  });

  it('passes a line of exactly maxLineBytes, with \\n or \\r\\n', () => {
    const line = lineOfSize(RPC_LIMITS.maxLineBytes);
    expect(new RpcLineReader().push(bytes(`${line}\n`))).toHaveLength(1);
    expect(new RpcLineReader().push(bytes(`${line}\r\n`))).toHaveLength(1);
  });

  it('passes a line of exactly maxLineBytes whose \\r and \\n arrive in separate chunks', () => {
    const r = new RpcLineReader({ maxLineBytes: 40 });
    expect(r.push(bytes(`${lineOfSize(40)}\r`))).toEqual([]);
    expect(r.push(bytes('\n'))).toHaveLength(1);
  });

  it('fails a line one byte over maxLineBytes with line_too_long', () => {
    const line = lineOfSize(RPC_LIMITS.maxLineBytes + 1);
    expect(fatalOf(() => new RpcLineReader().push(bytes(`${line}\n`))).reason).toBe(
      'line_too_long',
    );
  });

  it('fails an over-long line before its newline arrives', () => {
    const r = new RpcLineReader({ maxLineBytes: 10 });
    expect(r.push(bytes('a'.repeat(11)))).toEqual([]);
    expect(fatalOf(() => r.push(bytes('a'))).reason).toBe('line_too_long');
  });

  it('fails an over-long line split across chunks', () => {
    const r = new RpcLineReader({ maxLineBytes: 30 });
    const line = lineOfSize(31);
    expect(r.push(bytes(line.slice(0, 20)))).toEqual([]);
    expect(fatalOf(() => r.push(bytes(`${line.slice(20)}\n`))).reason).toBe('line_too_long');
  });

  it('passes a valid 5 MB line', () => {
    const line = lineOfSize(5_000_000);
    const out = new RpcLineReader().push(bytes(`${line}\n`));
    expect(out).toHaveLength(1);
    expect(out[0]?.method).toMatch(/^a+$/);
  });

  it('fails with output_too_large once total output passes the cap, even in valid lines', () => {
    const line = `${lineOfSize(40)}\n`;
    const r = new RpcLineReader({ maxOutputBytes: 100 });
    expect(r.push(bytes(line))).toHaveLength(1);
    expect(r.push(bytes(line))).toHaveLength(1);
    expect(fatalOf(() => r.push(bytes(line))).reason).toBe('output_too_large');
  });

  it('passes output of exactly maxOutputBytes', () => {
    const line = `${lineOfSize(49)}\n`;
    const r = new RpcLineReader({ maxOutputBytes: 100 });
    expect(r.push(bytes(line + line))).toHaveLength(2);
    expect(fatalOf(() => r.push(bytes('\n'))).reason).toBe('output_too_large');
  });

  it.each([
    ['non-JSON text', 'not json'],
    ['truncated JSON', '{"jsonrpc":"2.0"'],
    ['a JSON array', '[{"jsonrpc":"2.0","method":"m"}]'],
    ['JSON null', 'null'],
    ['a JSON string', '"2.0"'],
    ['a JSON number', '2'],
    ['an object without jsonrpc', '{"id":1,"result":{}}'],
    ['an object with jsonrpc 1.0', '{"jsonrpc":"1.0","id":1,"result":{}}'],
    ['an object with jsonrpc as a number', '{"jsonrpc":2,"id":1,"result":{}}'],
    ['whitespace only', '   '],
    ['a leading UTF-8 BOM', '\uFEFF{"jsonrpc":"2.0","method":"m"}'],
  ])('fails %s with malformed', (_name, line) => {
    expect(fatalOf(() => new RpcLineReader().push(bytes(`${line}\n`))).reason).toBe('malformed');
  });

  it('fails invalid UTF-8 with malformed', () => {
    const line = Uint8Array.of(...bytes('{"jsonrpc":"2.0","method":"'), 0xff, ...bytes('"}\n'));
    expect(fatalOf(() => new RpcLineReader().push(line)).reason).toBe('malformed');
  });

  it('returns nothing from a chunk whose later line is malformed', () => {
    const r = new RpcLineReader();
    const e = fatalOf(() => r.push(bytes('{"jsonrpc":"2.0","method":"m"}\nnot json\n')));
    expect(e.reason).toBe('malformed');
  });

  it('never puts the offending line in the error message', () => {
    const e = fatalOf(() => new RpcLineReader().push(bytes('secret-looking-text\n')));
    expect(e.message).not.toContain('secret-looking-text');
  });

  it('stays failed: every later push throws the first error', () => {
    const r = new RpcLineReader();
    const first = fatalOf(() => r.push(bytes('not json\n')));
    const again = fatalOf(() => r.push(bytes('{"jsonrpc":"2.0","method":"m"}\n')));
    expect(again).toBe(first);
  });

  it.each([
    ['line_too_long', { maxLineBytes: 10 }, 'a'.repeat(12)],
    ['output_too_large', { maxOutputBytes: 10 }, 'a'.repeat(11)],
  ] as const)('stays failed after %s', (reason, limits, text) => {
    const r = new RpcLineReader(limits);
    const first = fatalOf(() => r.push(bytes(text)));
    expect(first.reason).toBe(reason);
    expect(fatalOf(() => r.push(bytes('\n')))).toBe(first);
  });

  it.each([Number.NaN, -1, 0, 1.5, Number.POSITIVE_INFINITY])(
    'refuses a cap of %s instead of turning it off',
    (bad) => {
      expect(() => new RpcLineReader({ maxLineBytes: bad })).toThrow(RangeError);
      expect(() => new RpcLineReader({ maxOutputBytes: bad })).toThrow(RangeError);
    },
  );
});

const FAKE = fileURLToPath(new URL('../../fixtures/fake-acp-server.ts', import.meta.url));
const any = z.unknown();
const children: ChildProcessWithoutNullStreams[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const child of children.splice(0)) child.kill();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type Options = {
  onRequest?: (method: string, params: unknown) => Promise<unknown>;
  limits?: Partial<RpcLimits>;
};

/** Starts the fake server and connects to it, recording what reaches the callbacks. */
function connect(scenario: string, options: Options = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rpc-'));
  dirs.push(dir);
  const logFile = join(dir, 'received.log');
  const child = spawn(process.execPath, [FAKE, scenario, logFile], { shell: false });
  children.push(child);
  const notifications: [string, unknown][] = [];
  const fatals: RpcFatalError[] = [];
  let reportFatal: (e: RpcFatalError) => void = () => {};
  const fatal = new Promise<RpcFatalError>((resolve) => (reportFatal = resolve));
  const conn = new RpcConnection({
    input: child.stdout,
    output: child.stdin,
    onRequest: options.onRequest ?? (() => Promise.resolve(null)),
    onNotification: (method, params) => notifications.push([method, params]),
    onFatal: (e) => {
      fatals.push(e);
      reportFatal(e);
    },
    limits: options.limits,
  });
  const received = (): unknown[] =>
    readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as unknown);
  return { conn, child, fatal, fatals, notifications, received };
}

/** The `RpcFatalError` a promise rejects with. */
async function rejectionOf(promise: Promise<unknown>): Promise<RpcFatalError> {
  const e = await promise.then(
    () => undefined,
    (err: unknown) => err,
  );
  expect(e).toBeInstanceOf(RpcFatalError);
  return e as RpcFatalError;
}

describe('RpcError', () => {
  it('cuts its message to maxErrorMessageChars and keeps its code', () => {
    const e = new RpcError(-32000, 'y'.repeat(1000));
    expect(e).toBeInstanceOf(Error);
    expect(e.code).toBe(-32000);
    expect(e.message).toHaveLength(RPC_LIMITS.maxErrorMessageChars);
  });

  it('never cuts a surrogate pair in half', () => {
    expect(new RpcError(1, `ab😀`, 3).message).toBe('ab');
    expect(new RpcError(1, `ab😀`, 4).message).toBe('ab😀');
  });
});

describe('RpcConnection with the fake ACP server', () => {
  it('round-trips a request and checks the result against its schema', async () => {
    const { conn, received } = connect('echo');
    const schema = z.object({ protocolVersion: z.literal(1) });
    await expect(conn.request('initialize', { protocolVersion: 1 }, schema, 5000)).resolves.toEqual(
      { protocolVersion: 1 },
    );
    expect(received()).toEqual([
      { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } },
    ]);
  });

  it('fails closed when a result breaks its schema', async () => {
    const { conn, fatal } = connect('echo');
    const e = await rejectionOf(conn.request('echo', { a: 1 }, z.object({ b: z.string() }), 5000));
    expect(e.reason).toBe('malformed');
    expect((await fatal).reason).toBe('malformed');
  });

  it('rejects an error response with an RpcError of 200 chars at most and no data', async () => {
    const { conn, fatals } = connect('echo');
    const e = await conn.request('fail', {}, any, 5000).catch((err: unknown) => err);
    expect(e).toBeInstanceOf(RpcError);
    const rpc = e as RpcError;
    expect(rpc.code).toBe(-32000);
    expect(rpc.message.length).toBeLessThanOrEqual(200);
    expect(rpc.message.startsWith('boom x')).toBe(true);
    expect(JSON.stringify(rpc)).not.toContain('DATA-LEAK');
    expect('data' in rpc).toBe(false);
    expect(fatals).toEqual([]);
  });

  it('rejects a timed-out request, then treats its late answer as fatal', async () => {
    const { conn, fatal } = connect('echo');
    await expect(conn.request('slow', 300, any, 50)).rejects.toThrow(/slow timed out after 50 ms/);
    expect((await fatal).reason).toBe('unknown_response');
  });

  it('delivers notifications and sends its own', async () => {
    const { conn, notifications, received } = connect('echo');
    conn.notify('session/cancel', { sessionId: 's' });
    await conn.request('notify-me', { n: 1 }, any, 5000);
    expect(notifications).toEqual([['session/update', { n: 1 }]]);
    expect(received()[0]).toEqual({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId: 's' },
    });
  });

  it('answers the worker’s requests with the result, an RpcError, or -32603', async () => {
    const answers: Record<string, () => Promise<unknown>> = {
      ok: () => Promise.resolve({ outcome: 'cancelled' }),
      refused: () => Promise.reject(new RpcError(-32601, 'no such method')),
      broken: () => Promise.reject(new Error('internal SECRET detail')),
    };
    const { conn } = connect('echo', {
      onRequest: (method, params) => {
        expect(method).toBe('session/request_permission');
        const answer = answers[params as string];
        if (!answer) throw new Error(`no answer for ${String(params)}`);
        return answer();
      },
    });
    const answer = (kind: string) =>
      conn.request('ask', kind, z.object({ answer: z.unknown() }), 5000).then((r) => r.answer);
    expect(await answer('ok')).toEqual({
      jsonrpc: '2.0',
      id: 'srv-1',
      result: { outcome: 'cancelled' },
    });
    expect(await answer('refused')).toEqual({
      jsonrpc: '2.0',
      id: 'srv-2',
      error: { code: -32601, message: 'no such method' },
    });
    expect(await answer('broken')).toEqual({
      jsonrpc: '2.0',
      id: 'srv-3',
      error: { code: -32603, message: 'Internal error' },
    });
  });

  it.each([
    ['garbage', 'malformed', {}],
    ['long-line', 'line_too_long', {}],
    ['flood', 'output_too_large', { maxOutputBytes: 2_000_000 }],
    ['stray-response', 'unknown_response', {}],
    ['exit-early', 'closed', {}],
  ] as const)('%s ends the run with %s', async (scenario, reason, limits) => {
    const { conn, fatal, fatals } = connect(scenario, { limits });
    const e = await rejectionOf(conn.request('initialize', {}, any, 10_000));
    expect(e.reason).toBe(reason);
    expect(await fatal).toBe(e);
    await expect(conn.request('initialize', {}, any, 10_000)).rejects.toBe(e);
    expect(fatals).toHaveLength(1);
  });

  it('passes one valid 5 MB line', async () => {
    const { conn, fatals } = connect('big-line-ok');
    const result = await conn.request('initialize', {}, z.object({ text: z.string() }), 10_000);
    expect(result.text).toHaveLength(5_000_000);
    expect(fatals).toEqual([]);
  });

  it('close rejects every pending request with closed and reports no fatal', async () => {
    const { conn, fatals } = connect('silent');
    const pending = [conn.request('a', {}, any, 10_000), conn.request('b', {}, any, 10_000)];
    conn.close();
    for (const e of await Promise.all(pending.map(rejectionOf))) expect(e.reason).toBe('closed');
    expect((await rejectionOf(conn.request('c', {}, any, 10_000))).reason).toBe('closed');
    expect(fatals).toEqual([]);
  });

  it('never throws out of notify after close or after the worker died', async () => {
    const closed = connect('silent');
    closed.conn.close();
    expect(() => closed.conn.notify('session/cancel', {})).not.toThrow();

    const died = connect('exit-early');
    died.conn.notify('go', {});
    await died.fatal;
    expect(() => died.conn.notify('session/cancel', {})).not.toThrow();
  });
});

describe('RpcConnection on in-memory streams', () => {
  function local(callbacks: Partial<ConstructorParameters<typeof RpcConnection>[0]> = {}) {
    const input = new PassThrough();
    const output = new PassThrough();
    const fatals: RpcFatalError[] = [];
    const conn = new RpcConnection({
      input,
      output,
      onRequest: () => Promise.resolve(null),
      onNotification: () => {},
      onFatal: (e) => fatals.push(e),
      ...callbacks,
    });
    const reply = (message: object) => input.write(`${JSON.stringify(message)}\n`);
    return { conn, input, output, fatals, reply };
  }

  it.each([
    ['a response with neither result nor error', { jsonrpc: '2.0', id: 1 }],
    ['an error without a numeric code', { jsonrpc: '2.0', id: 1, error: { message: 'x' } }],
    ['an error without a string message', { jsonrpc: '2.0', id: 1, error: { code: 1 } }],
    ['a request with a null id', { jsonrpc: '2.0', id: null, method: 'm' }],
    ['a message with a non-string method', { jsonrpc: '2.0', method: 7 }],
    ['a message with neither id nor method', { jsonrpc: '2.0' }],
    ['a response with both result and error', { jsonrpc: '2.0', id: 1, result: 1, error: {} }],
  ])('treats %s as malformed', async (_name, message) => {
    const { conn, reply, fatals } = local();
    const pending = conn.request('m', {}, any, 5000);
    reply(message);
    expect((await rejectionOf(pending)).reason).toBe('malformed');
    expect(fatals.map((e) => e.reason)).toEqual(['malformed']);
  });

  it('refuses a bad timeout or error-message cap', () => {
    const { conn } = local();
    expect(() => conn.request('m', {}, any, 0)).toThrow(RangeError);
    const make = () =>
      new RpcConnection({
        input: new PassThrough(),
        output: new PassThrough(),
        onRequest: () => Promise.resolve(null),
        onNotification: () => {},
        onFatal: () => {},
        limits: { maxErrorMessageChars: -1 },
      });
    expect(make).toThrow(RangeError);
  });

  it('a write error on the worker’s stdin ends the run as closed', async () => {
    const { conn, output, fatals } = local();
    const pending = conn.request('m', {}, any, 5000);
    output.destroy(new Error('EPIPE'));
    expect((await rejectionOf(pending)).reason).toBe('closed');
    expect(fatals.map((e) => e.reason)).toEqual(['closed']);
  });

  it('a read error on the worker’s stdout ends the run as closed', async () => {
    const { conn, input, fatals } = local();
    const pending = conn.request('m', {}, any, 5000);
    input.destroy(new Error('read failed'));
    expect((await rejectionOf(pending)).reason).toBe('closed');
    expect(fatals.map((e) => e.reason)).toEqual(['closed']);
  });

  it('a throwing callback ends the run instead of escaping the stream listener', async () => {
    const { conn, reply, fatals } = local({
      onNotification: () => {
        throw new Error('handler bug');
      },
    });
    const pending = conn.request('m', {}, any, 5000);
    reply({ jsonrpc: '2.0', method: 'session/update', params: {} });
    expect((await rejectionOf(pending)).reason).toBe('malformed');
    expect(fatals.map((e) => e.reason)).toEqual(['malformed']);
  });

  it('a throwing onFatal is dropped once the run has ended', async () => {
    const { conn, reply } = local({
      onFatal: () => {
        throw new Error('caller bug');
      },
    });
    const pending = conn.request('m', {}, any, 5000);
    reply({ jsonrpc: '2.0' });
    expect((await rejectionOf(pending)).reason).toBe('malformed');
  });

  it('answers -32603 when a handler’s result can’t be serialised', async () => {
    const { output, reply } = local({ onRequest: () => Promise.resolve({ n: 1n }) });
    const answered = new Promise<string>((resolve) => output.once('data', (b) => resolve(`${b}`)));
    reply({ jsonrpc: '2.0', id: 'w1', method: 'session/request_permission', params: {} });
    expect(JSON.parse(await answered)).toEqual({
      jsonrpc: '2.0',
      id: 'w1',
      error: { code: -32603, message: 'Internal error' },
    });
  });

  it('rejects a request whose params can’t be serialised and keeps no pending entry', async () => {
    const { conn, reply, fatals } = local();
    await expect(conn.request('m', { n: 1n }, any, 5000)).rejects.toThrow(TypeError);
    // Its id (1) is forgotten, so an answer to it is an unknown response.
    reply({ jsonrpc: '2.0', id: 1, result: null });
    await new Promise((resolve) => setImmediate(resolve));
    expect(fatals.map((e) => e.reason)).toEqual(['unknown_response']);
  });

  it('fails a request at once when the worker’s stdin has already ended', async () => {
    const { conn, output, fatals } = local();
    output.end();
    expect((await rejectionOf(conn.request('m', {}, any, 5000))).reason).toBe('closed');
    expect(fatals.map((e) => e.reason)).toEqual(['closed']);
  });
});
