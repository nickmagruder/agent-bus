import { describe, expect, it } from 'vitest';
import { RPC_LIMITS, RpcFatalError, RpcLineReader } from '../../../src/broker/workers/jsonrpc.ts';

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
