import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import { runMcpBridge, USAGE } from '../../src/cli/mcp-bridge.ts';
import { FakeSlack, TOKENS, USER_ID } from '../broker/fakes.ts';

let dir: string;
let broker: Broker;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-mcp-bridge-'));
  broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    },
    {
      log: silentLogger,
      slackApi: new FakeSlack(),
      connection: null,
      digest: null,
      holdMs: 250,
      heartbeatMs: 40,
    },
  );
});

afterAll(async () => {
  await broker.stop();
  await rm(dir, { recursive: true, force: true });
});

function createStreams() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = '';
  let err = '';
  stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
  stderr.on('data', (chunk: Buffer) => (err += chunk.toString('utf8')));
  return {
    stdin,
    stdout,
    stderr,
    out: () => out,
    err: () => err,
    messages: () =>
      out
        .trim()
        .split('\n')
        .filter((line) => line.length > 0)
        .map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}

describe('runMcpBridge', () => {
  it('forwards initialize, tools/list, and tools/call over stdio to the HTTP broker and exits 0 on stdin EOF', async () => {
    const s = createStreams();
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
    });

    s.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'agy', version: '1.0' },
        },
      }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 1)).toBe(true));

    s.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    s.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
    );
    await vi.waitFor(() => expect(s.out()).toContain('"notify_human"'));

    s.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'register',
          arguments: { purpose: 'Bridge test', project: 'agent-bus' },
        },
      }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 3)).toBe(true));
    const regReply = s.messages().find((m) => m.id === 3) as {
      result?: { structuredContent?: { session?: string } };
    };
    expect(regReply.result?.structuredContent?.session).toMatch(
      /^antigravity\/agent-bus\/[0-9a-f]{4}$/,
    );

    // Wait past setImmediate so any stray SSE-EOF failPending timer would fire before shutdown.
    await new Promise((resolve) => setTimeout(resolve, 30));
    const finalMessages = s.messages();
    for (const id of [1, 2, 3]) {
      expect(finalMessages.filter((m) => m.id === id)).toHaveLength(1);
    }
    expect(finalMessages.every((m) => !('error' in m))).toBe(true);
    expect(s.err()).toBe('');

    s.stdin.end();
    expect(await run).toBe(0);
    expect(s.out() + s.err()).not.toContain(TOKENS.antigravity);
  });

  it('forwards notifications/progress heartbeats over SSE before the held tool result', async () => {
    const s = createStreams();
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
    });

    s.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: {
          name: 'register',
          arguments: { purpose: 'Progress test', project: 'agent-bus' },
        },
      }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 1)).toBe(true));
    const registered = (
      s.messages().find((m) => m.id === 1) as {
        result: { structuredContent: { session: string; key: string } };
      }
    ).result.structuredContent;

    s.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'wait_for_reply',
          arguments: { session: registered.session, key: registered.key },
          _meta: { progressToken: 'prog-1' },
        },
      }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 2)).toBe(true), {
      timeout: 3000,
    });
    await new Promise((resolve) => setTimeout(resolve, 30));

    const msgs = s.messages();
    const progressIdx = msgs.findIndex(
      (m) =>
        m.method === 'notifications/progress' &&
        (m.params as { progressToken?: unknown } | undefined)?.progressToken === 'prog-1',
    );
    const resultIdx = msgs.findIndex((m) => m.id === 2);
    expect(progressIdx).toBeGreaterThanOrEqual(0);
    expect(resultIdx).toBeGreaterThan(progressIdx);
    expect(msgs.filter((m) => m.id === 2)).toHaveLength(1);
    expect(msgs.every((m) => !('error' in m))).toBe(true);
    expect(s.err()).toBe('');

    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('returns a JSON-RPC -32000 error for requests, stays silent for notifications, and never leaks the token when the broker is unreachable', async () => {
    const s = createStreams();
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '1' },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
    });

    // Notification without an id must not elicit a JSON-RPC reply.
    s.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    s.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 2)).toBe(true));

    const msgs = s.messages();
    expect(msgs).toHaveLength(1);
    expect(msgs[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 2,
      error: { code: -32000, message: expect.stringContaining('agent-bus bridge') as string },
    });
    expect(s.out() + s.err()).not.toContain(TOKENS.antigravity);

    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('scrubs the bearer token from JSON-RPC error responses and stderr even when fetch quotes it', async () => {
    const s = createStreams();
    const leakingFetch: typeof fetch = () =>
      Promise.reject(new Error(`auth header Bearer ${TOKENS.antigravity} failed`));
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
      fetch: leakingFetch,
    });

    s.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 9, method: 'tools/list', params: {} }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 9)).toBe(true));

    expect(s.out()).toContain('<token>');
    expect(s.err()).toContain('<token>');
    expect(s.out() + s.err()).not.toContain(TOKENS.antigravity);

    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('returns exit code 2 without printing to stdout when AGENT_BUS_TOKEN_ANTIGRAVITY is missing', async () => {
    const s = createStreams();
    const code = await runMcpBridge({
      argv: ['antigravity'],
      env: {},
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
    });
    expect(code).toBe(2);
    expect(s.out()).toBe('');
    expect(s.err()).toContain('AGENT_BUS_TOKEN_ANTIGRAVITY');
  });

  it.each([
    [[], USAGE],
    [['slack'], USAGE],
    [['antigravity', 'extra'], USAGE],
  ])('returns exit code 2 with usage on bad argv %j', async (argv, expected) => {
    const s = createStreams();
    const code = await runMcpBridge({
      argv,
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
    });
    expect(code).toBe(2);
    expect(s.out()).toBe('');
    expect(s.err()).toContain(expected);
  });

  it.each(['abc', '0', '70000', '-1', '1.5'])(
    'returns exit code 2 on bad AGENT_BUS_PORT=%s',
    async (port) => {
      const s = createStreams();
      const code = await runMcpBridge({
        argv: ['antigravity'],
        env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: port },
        stdin: s.stdin,
        stdout: s.stdout,
        stderr: s.stderr,
      });
      expect(code).toBe(2);
      expect(s.out()).toBe('');
      expect(s.err()).toContain('AGENT_BUS_PORT');
    },
  );

  it('exits 0 cleanly on stdin destroy (close) and AbortSignal', async () => {
    const s1 = createStreams();
    const run1 = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s1.stdin,
      stdout: s1.stdout,
      stderr: s1.stderr,
    });
    s1.stdin.destroy();
    expect(await run1).toBe(0);

    const s2 = createStreams();
    const controller = new AbortController();
    const run2 = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s2.stdin,
      stdout: s2.stdout,
      stderr: s2.stderr,
      signal: controller.signal,
    });
    controller.abort();
    expect(await run2).toBe(0);
  });

  it('returns a scrubbed JSON-RPC -32000 error on mid-stream SSE disconnect or premature EOF', async () => {
    // Case 1: SSE stream errors after headers (e.g. broker crash mid-hold)
    const s1 = createStreams();
    const errorSseFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              setTimeout(
                () => controller.error(new Error(`dropped with ${TOKENS.antigravity}`)),
                10,
              );
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      );
    const run1 = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s1.stdin,
      stdout: s1.stdout,
      stderr: s1.stderr,
      fetch: errorSseFetch,
    });
    s1.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 21, method: 'tools/list', params: {} }) + '\n',
    );
    await vi.waitFor(() => expect(s1.messages().some((m) => m.id === 21)).toBe(true));
    expect(s1.messages()[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 21,
      error: { code: -32000, message: expect.stringContaining('<token>') as string },
    });
    expect(s1.out() + s1.err()).not.toContain(TOKENS.antigravity);
    s1.stdin.end();
    expect(await run1).toBe(0);

    // Case 2: SSE stream closes cleanly without delivering a JSON-RPC response
    const s2 = createStreams();
    const emptySseFetch: typeof fetch = () =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.close();
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
      );
    const run2 = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s2.stdin,
      stdout: s2.stdout,
      stderr: s2.stderr,
      fetch: emptySseFetch,
    });
    s2.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 22, method: 'tools/list', params: {} }) + '\n',
    );
    await vi.waitFor(() => expect(s2.messages().some((m) => m.id === 22)).toBe(true));
    expect(s2.messages()[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 22,
      error: { code: -32000, message: expect.stringContaining('SSE stream closed') as string },
    });
    s2.stdin.end();
    expect(await run2).toBe(0);
  });

  it('shuts down cleanly on stdout/stderr stream errors (EPIPE) without crashing', async () => {
    const s = createStreams();
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: {
        AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
        AGENT_BUS_PORT: String(broker.port),
      },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
    });
    // Emit errors on stderr and stdout as Node does on a broken pipe.
    s.stderr.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    s.stdout.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    expect(await run).toBe(0);
  });

  it.each(['   ', 'bad\ntoken', 'bad token', 'bad\u00e9token'])(
    'rejects non-printable-ASCII token %j with exit code 2 without echoing it',
    async (badToken) => {
      const s = createStreams();
      const code = await runMcpBridge({
        argv: ['antigravity'],
        env: { AGENT_BUS_TOKEN_ANTIGRAVITY: badToken },
        stdin: s.stdin,
        stdout: s.stdout,
        stderr: s.stderr,
      });
      expect(code).toBe(2);
      expect(s.out()).toBe('');
      expect(s.err()).toContain('AGENT_BUS_TOKEN_ANTIGRAVITY');
      expect(s.err()).not.toContain(badToken);
    },
  );

  it('returns a scrubbed -32000 error when the broker rejects the token with 401', async () => {
    const wrong = 'w'.repeat(48);
    const s = createStreams();
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: wrong, AGENT_BUS_PORT: String(broker.port) },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
    });
    s.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 31, method: 'tools/list', params: {} }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 31)).toBe(true));
    expect(s.messages()[0]).toMatchObject({
      jsonrpc: '2.0',
      id: 31,
      error: { code: -32000 },
    });
    expect(s.out() + s.err()).not.toContain(wrong);
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it.each([
    ['initialize', { jsonrpc: '2.0', id: 101, method: 'initialize', params: {} }, 'ECONNRESET'],
    ['tools/list', { jsonrpc: '2.0', id: 102, method: 'tools/list', params: {} }, 'UND_ERR_SOCKET'],
    [
      'tools/call list_agents',
      { jsonrpc: '2.0', id: 103, method: 'tools/call', params: { name: 'list_agents' } },
      'ECONNRESET',
    ],
    [
      'tools/call list_quota',
      { jsonrpc: '2.0', id: 104, method: 'tools/call', params: { name: 'list_quota' } },
      'UND_ERR_SOCKET',
    ],
    [
      'tools/call list_task_usage',
      { jsonrpc: '2.0', id: 105, method: 'tools/call', params: { name: 'list_task_usage' } },
      'ECONNRESET',
    ],
    [
      'tools/call list_tasks',
      { jsonrpc: '2.0', id: 106, method: 'tools/call', params: { name: 'list_tasks' } },
      'UND_ERR_SOCKET',
    ],
  ])(
    'retries transient socket error up to 2 times for idempotent %s (#286)',
    async (_label, req, code) => {
      const s = createStreams();
      let attempts = 0;
      const flakyFetch: typeof fetch = (_input, init) => {
        attempts += 1;
        if (attempts <= 2) {
          const socketErr = Object.assign(new Error(`socket ${code}`), { code });
          return Promise.reject(new TypeError('fetch failed', { cause: socketErr }));
        }
        const body = JSON.parse(String(init?.body)) as { id: number };
        return Promise.resolve(
          new Response(JSON.stringify({ jsonrpc: '2.0', id: body.id, result: { ok: true } }), {
            headers: { 'content-type': 'application/json' },
          }),
        );
      };
      const run = runMcpBridge({
        argv: ['antigravity'],
        env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '47100' },
        stdin: s.stdin,
        stdout: s.stdout,
        stderr: s.stderr,
        fetch: flakyFetch,
      });
      s.stdin.write(JSON.stringify(req) + '\n');
      await vi.waitFor(() => expect(s.messages().some((m) => m.id === req.id)).toBe(true), {
        timeout: 3000,
      });
      expect(attempts).toBe(3);
      expect(s.messages()[0]).toMatchObject({ jsonrpc: '2.0', id: req.id, result: { ok: true } });
      expect(s.err()).toBe('');
      s.stdin.end();
      expect(await run).toBe(0);
    },
  );

  it('stops retrying an idempotent request after 2 retries and returns -32000 (#286)', async () => {
    const s = createStreams();
    let attempts = 0;
    const alwaysReset: typeof fetch = () => {
      attempts += 1;
      const socketErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return Promise.reject(new TypeError('fetch failed', { cause: socketErr }));
    };
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '47100' },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
      fetch: alwaysReset,
    });
    s.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 110,
        method: 'tools/call',
        params: { name: 'list_tasks' },
      }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 110)).toBe(true), {
      timeout: 3000,
    });
    expect(attempts).toBe(3);
    expect(s.messages()[0]).toMatchObject({ jsonrpc: '2.0', id: 110, error: { code: -32000 } });
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it.each([
    ['check_inbox', 'ECONNRESET'],
    ['notify_human', 'ECONNRESET'],
    ['ask_human', 'UND_ERR_SOCKET'],
    ['create_task', 'ECONNRESET'],
    ['update_task', 'UND_ERR_SOCKET'],
    ['register', 'ECONNRESET'],
  ])('never retries non-idempotent tool %s on %s (#286)', async (name, code) => {
    const s = createStreams();
    let attempts = 0;
    const resetFetch: typeof fetch = () => {
      attempts += 1;
      const socketErr = Object.assign(new Error(`socket ${code}`), { code });
      return Promise.reject(new TypeError('fetch failed', { cause: socketErr }));
    };
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '47100' },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
      fetch: resetFetch,
    });
    s.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 120, method: 'tools/call', params: { name } }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 120)).toBe(true));
    expect(attempts).toBe(1);
    expect(s.messages()[0]).toMatchObject({ jsonrpc: '2.0', id: 120, error: { code: -32000 } });
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('never retries non-transient errors on idempotent requests (#286)', async () => {
    const s = createStreams();
    let attempts = 0;
    const refusedFetch: typeof fetch = () => {
      attempts += 1;
      const err = Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' });
      return Promise.reject(new TypeError('fetch failed', { cause: err }));
    };
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '47100' },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
      fetch: refusedFetch,
    });
    s.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 130, method: 'tools/list', params: {} }) + '\n',
    );
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 130)).toBe(true));
    expect(attempts).toBe(1);
    expect(s.messages()[0]).toMatchObject({ jsonrpc: '2.0', id: 130, error: { code: -32000 } });
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('cancels retry backoff cleanly on AbortSignal or stdin EOF without a follow-up fetch (#286)', async () => {
    const req =
      JSON.stringify({
        jsonrpc: '2.0',
        id: 140,
        method: 'tools/call',
        params: { name: 'list_tasks' },
      }) + '\n';

    const s1 = createStreams();
    const controller = new AbortController();
    let attempts1 = 0;
    const resetFetch1: typeof fetch = () => {
      attempts1 += 1;
      const socketErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return Promise.reject(new TypeError('fetch failed', { cause: socketErr }));
    };
    const run1 = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '47100' },
      stdin: s1.stdin,
      stdout: s1.stdout,
      stderr: s1.stderr,
      fetch: resetFetch1,
      signal: controller.signal,
    });
    s1.stdin.write(req);
    await vi.waitFor(() => expect(attempts1).toBe(1));
    controller.abort();
    expect(await run1).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(attempts1).toBe(1);

    const s2 = createStreams();
    let attempts2 = 0;
    const resetFetch2: typeof fetch = () => {
      attempts2 += 1;
      const socketErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return Promise.reject(new TypeError('fetch failed', { cause: socketErr }));
    };
    const run2 = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '47100' },
      stdin: s2.stdin,
      stdout: s2.stdout,
      stderr: s2.stderr,
      fetch: resetFetch2,
    });
    s2.stdin.write(req);
    await vi.waitFor(() => expect(attempts2).toBe(1));
    s2.stdin.end();
    expect(await run2).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 120));
    expect(attempts2).toBe(1);
  });

  it.each([
    ['tools/list notification', { jsonrpc: '2.0', method: 'tools/list', params: {} }],
    [
      'tools/call list_tasks notification',
      { jsonrpc: '2.0', method: 'tools/call', params: { name: 'list_tasks' } },
    ],
  ])('never retries %s without an id (#286)', async (_label, note) => {
    const s = createStreams();
    let attempts = 0;
    const resetFetch: typeof fetch = () => {
      attempts += 1;
      const socketErr = Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' });
      return Promise.reject(new TypeError('fetch failed', { cause: socketErr }));
    };
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '47100' },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
      fetch: resetFetch,
    });
    s.stdin.write(JSON.stringify(note) + '\n');
    await vi.waitFor(() => expect(attempts).toBe(1));
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(attempts).toBe(1);
    expect(s.messages()).toEqual([]);
    s.stdin.end();
    expect(await run).toBe(0);
  });
});

// --- Worker mode (#177 D-H) ---------------------------------------------------

/** A canary worker identity: never a real session or key. */
const WORKER = {
  AGENT_BUS_WORKER_SESSION: 'claude/example/c0ffee',
  AGENT_BUS_WORKER_KEY: `abk_${'bridgeCanaryKey'.padEnd(43, '0')}`,
};
const MODEL_KEY = `abk_${'modelSentKey'.padEnd(43, '1')}`;

/** A fake broker: records each request body and answers it with an empty result. */
function recordingBroker() {
  const bodies: Record<string, unknown>[] = [];
  const fetch: typeof globalThis.fetch = (_input, init) => {
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    bodies.push(body);
    if (!('id' in body)) return Promise.resolve(new Response(null, { status: 202 }));
    const reply = { jsonrpc: '2.0', id: body.id, result: { content: [] } };
    return Promise.resolve(
      new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } }),
    );
  };
  return { bodies, fetch };
}

function workerBridge(
  s: ReturnType<typeof createStreams>,
  fetch?: typeof globalThis.fetch,
  env: NodeJS.ProcessEnv = {},
) {
  return runMcpBridge({
    argv: ['claude'],
    env: { AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude, AGENT_BUS_PORT: '47100', ...WORKER, ...env },
    stdin: s.stdin,
    stdout: s.stdout,
    stderr: s.stderr,
    ...(fetch ? { fetch } : {}),
  });
}

const call = (id: number, name: string, args?: unknown): string =>
  JSON.stringify({
    jsonrpc: '2.0',
    id,
    method: 'tools/call',
    params: { name, ...(args === undefined ? {} : { arguments: args }) },
  }) + '\n';

describe('runMcpBridge worker mode', () => {
  it("stamps session and key over the model's values", async () => {
    const s = createStreams();
    const broker = recordingBroker();
    const run = workerBridge(s, broker.fetch);
    s.stdin.write(
      call(1, 'check_inbox', { session: 'claude/other/abcd', key: MODEL_KEY, peek: true }),
    );
    s.stdin.write(call(2, 'list_tasks'));
    s.stdin.write(call(3, 'notify_human', ['not', 'an', 'object']));
    s.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }) + '\n');
    await vi.waitFor(() => expect(s.messages().map((m) => m.id)).toEqual([1, 2, 3, 4]));

    const stamped = { session: WORKER.AGENT_BUS_WORKER_SESSION, key: WORKER.AGENT_BUS_WORKER_KEY };
    const params = broker.bodies.map((b) => b.params as Record<string, unknown> | undefined);
    expect(params[0]).toEqual({ name: 'check_inbox', arguments: { peek: true, ...stamped } });
    expect(params[1]).toEqual({ name: 'list_tasks', arguments: stamped });
    expect(params[2]).toEqual({ name: 'notify_human', arguments: stamped });
    expect(broker.bodies[3]).toMatchObject({ method: 'tools/list' });
    expect(JSON.stringify(broker.bodies)).not.toContain(MODEL_KEY);
    // The model never sees the key: nothing the bridge wrote back holds it.
    expect(s.out() + s.err()).not.toContain(WORKER.AGENT_BUS_WORKER_KEY);
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('refuses register with a JSON-RPC error and never forwards it', async () => {
    const s = createStreams();
    const broker = recordingBroker();
    const run = workerBridge(s, broker.fetch);
    s.stdin.write(call(7, 'register', { purpose: 'second identity', project: 'example' }));
    s.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', method: 'tools/call', params: { name: 'register' } }) + '\n',
    );
    s.stdin.write(call(8, 'list_tasks'));
    await vi.waitFor(() => expect(s.messages().map((m) => m.id)).toEqual([7, 8]));
    expect(s.messages()[0]).toMatchObject({
      id: 7,
      error: { code: -32601, message: expect.stringContaining('register') as string },
    });
    expect(broker.bodies.map((b) => (b.params as { name?: string }).name)).toEqual(['list_tasks']);
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('blanks every session key in broker replies to the model', async () => {
    const s = createStreams();
    const echoing: typeof fetch = (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { id: number; params: unknown };
      const reply = { jsonrpc: '2.0', id: body.id, result: { echo: body.params, also: MODEL_KEY } };
      return Promise.resolve(
        new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } }),
      );
    };
    const run = workerBridge(s, echoing);
    s.stdin.write(call(5, 'check_inbox'));
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 5)).toBe(true));
    expect(s.out()).toContain('abk_[hidden]');
    expect(s.out()).not.toContain(WORKER.AGENT_BUS_WORKER_KEY);
    expect(s.out()).not.toContain(MODEL_KEY);
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it("hides the worker's session and key in the real broker's update_task reply (#325)", async () => {
    const { service, store, port } = broker;
    const { session: creator } = service.register({
      platform: 'codex',
      purpose: 'Planning',
      project: 'example',
    });
    const tasks = new TaskStore(store);
    const { id } = tasks.insertTask({
      createdBy: creator.id,
      title: 'Read the code',
      brief: 'Read it and report.',
      targetSession: null,
      targetPlatform: 'claude',
      targetProject: 'example',
      approvalExpiresAt: new Date(Date.now() + 60 * 60_000),
    });
    tasks.decideApproval(id, 'approved', ACTOR.nick);
    const { session, key } = service.registerWorker({
      platform: 'claude',
      project: 'example',
      taskId: id,
    });
    tasks.moveTask(id, {
      from: 'submitted',
      to: 'working',
      by: session.id,
      holder: session.id,
    });

    const s = createStreams();
    const run = workerBridge(s, undefined, {
      AGENT_BUS_PORT: String(port),
      AGENT_BUS_WORKER_SESSION: session.id,
      AGENT_BUS_WORKER_KEY: key,
    });
    const args = { session: 'filled-in', key: 'filled-in', task: id, note: 'Halfway there' };
    s.stdin.write(call(6, 'update_task', args));
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 6)).toBe(true));
    expect(s.messages().find((m) => m.id === 6)).toMatchObject({
      result: { structuredContent: { task: { id, holder: '<worker session>' } } },
    });
    expect(s.out()).not.toContain(session.id);
    expect(s.out()).not.toContain(key);
    // Other sessions stay readable: the worker may need to know who asked.
    expect(s.out()).toContain(creator.id);
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it('forwards nothing from a batch, so a batched register never reaches the broker', async () => {
    const s = createStreams();
    const broker = recordingBroker();
    const run = workerBridge(s, broker.fetch);
    // The SDK refuses batches; this pins that, so an upgrade can't reopen it.
    s.stdin.write(JSON.stringify([JSON.parse(call(11, 'register', { purpose: 'x' }))]) + '\n');
    s.stdin.write(call(12, 'list_tasks'));
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 12)).toBe(true));
    expect(broker.bodies.map((b) => (b.params as { name?: string }).name)).toEqual(['list_tasks']);
    s.stdin.end();
    expect(await run).toBe(0);
  });

  it.each([
    ['only the session', { AGENT_BUS_WORKER_SESSION: WORKER.AGENT_BUS_WORKER_SESSION }],
    ['only the key', { AGENT_BUS_WORKER_KEY: WORKER.AGENT_BUS_WORKER_KEY }],
    ['an empty key', { ...WORKER, AGENT_BUS_WORKER_KEY: '' }],
    ['a key that is not a session key', { ...WORKER, AGENT_BUS_WORKER_KEY: 'abk_short' }],
    ['a session that is not an ID', { ...WORKER, AGENT_BUS_WORKER_SESSION: 'me' }],
    ["another platform's session", { ...WORKER, AGENT_BUS_WORKER_SESSION: 'codex/x/abcd' }],
  ])('refuses to start with %s', async (_label, worker) => {
    const s = createStreams();
    const fetch = vi.fn<typeof globalThis.fetch>();
    const code = await runMcpBridge({
      argv: ['claude'],
      env: { AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude, ...worker },
      stdin: s.stdin,
      stdout: s.stdout,
      stderr: s.stderr,
      fetch,
    });
    expect(code).toBe(2);
    expect(s.out()).toBe('');
    expect(s.err()).toMatch(/AGENT_BUS_WORKER_(SESSION|KEY)/);
    expect(s.err()).not.toContain(WORKER.AGENT_BUS_WORKER_KEY);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("the bridge's stderr never holds the key", async () => {
    const s = createStreams();
    const { AGENT_BUS_WORKER_SESSION: session, AGENT_BUS_WORKER_KEY: key } = WORKER;
    const leakingFetch: typeof fetch = () =>
      Promise.reject(new Error(`call for ${session} with ${key} and ${MODEL_KEY} failed`));
    const run = workerBridge(s, leakingFetch);
    s.stdin.write(call(9, 'check_inbox'));
    await vi.waitFor(() => expect(s.messages().some((m) => m.id === 9)).toBe(true));
    expect(s.err()).toContain('<worker key>');
    expect(s.err()).toContain('<worker session>');
    expect(s.out() + s.err()).not.toContain(key);
    expect(s.out() + s.err()).not.toContain(session);
    expect(s.out() + s.err()).not.toContain(MODEL_KEY);
    s.stdin.end();
    expect(await run).toBe(0);
  });
});
