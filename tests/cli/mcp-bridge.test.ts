import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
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
    { log: silentLogger, slackApi: new FakeSlack(), connection: null, digest: null },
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

    s.stdin.end();
    expect(await run).toBe(0);
    expect(s.out() + s.err()).not.toContain(TOKENS.antigravity);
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
});
