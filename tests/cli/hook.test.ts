import { spawn } from 'node:child_process';
import { request } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { APPROVAL_CLI, runHook, timeoutFor } from '../../src/cli/hook.ts';
import { FakeSlack, TOKENS, USER_ID } from '../broker/fakes.ts';

const repoRoot = path.resolve(import.meta.dirname, '..', '..');
let dir: string;
let broker: Broker;
const slack = new FakeSlack();

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-hook-'));
  broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    },
    {
      log: silentLogger,
      slackApi: slack,
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
    },
  );
});

afterAll(async () => {
  await broker.stop();
  await rm(dir, { recursive: true, force: true });
});

function env(platform: 'CLAUDE' | 'CODEX' = 'CLAUDE'): NodeJS.ProcessEnv {
  const token = platform === 'CLAUDE' ? TOKENS.claude : TOKENS.codex;
  return { [`AGENT_BUS_TOKEN_${platform}`]: token, AGENT_BUS_PORT: String(broker.port) };
}

/** Bus-ID deliveries the broker has recorded for one application session. */
function delivered(platform: 'claude' | 'codex', appSessionId: string): number {
  const row = broker.store.db
    .prepare(
      `SELECT COUNT(*) AS n
       FROM events JOIN sessions ON events.session_id = sessions.id
       WHERE events.kind = 'hook.context_delivered' AND sessions.platform = ?
         AND sessions.app_session_id = ?`,
    )
    .get(platform, appSessionId) as { n: number };
  return Number(row.n);
}

function payload(fields: Record<string, unknown>): string {
  return JSON.stringify({ session_id: 'app-1', cwd: repoRoot, ...fields });
}

describe('runHook against the broker', () => {
  it.each([
    { launch: 'non-daemon-cli', marker: 'cli', surface: 'cli' },
    { launch: 'daemon-without-marker', marker: undefined, surface: 'desktop' },
    { launch: 'daemon-with-inherited-marker', marker: 'cli', surface: 'cli' },
    { launch: 'desktop', marker: undefined, surface: 'desktop' },
  ])('records the observed Codex hook surface for $launch', async ({ launch, marker, surface }) => {
    await runHook({
      argv: ['codex'],
      stdin: payload({
        session_id: `codex-258-${launch}`,
        hook_event_name: 'SessionStart',
        source: 'startup',
      }),
      env: { ...env('CODEX'), AGENT_BUS_HOOK_SURFACE: marker },
      cwd: repoRoot,
    });

    expect(broker.store.findByAppSession('codex', `codex-258-${launch}`)).toMatchObject({
      surface,
      hookVerified: true,
    });
  });

  it('SessionStart prints the bus ID as added context', async () => {
    const result = await runHook({
      argv: ['claude'],
      stdin: payload({ hook_event_name: 'SessionStart', source: 'startup' }),
      env: env(),
      cwd: repoRoot,
    });
    const output = JSON.parse(result.stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart');
    expect(output.hookSpecificOutput.additionalContext).toMatch(/claude\/agent-bus\/[0-9a-f]{4}/);
  });

  it('PermissionRequest DMs me and prints nothing, leaving the decision to the app', async () => {
    const result = await runHook({
      argv: ['codex'],
      stdin: payload({
        hook_event_name: 'PermissionRequest',
        tool_name: 'shell',
        tool_input: { command: 'rm -rf build' },
      }),
      env: env('CODEX'),
      cwd: repoRoot,
    });
    expect(result).toEqual({ stdout: '' });
    // The DM is held for the grace period; end it now instead of waiting a minute.
    broker.store.db
      .prepare("UPDATE held_pings SET due_at = ? WHERE state = 'held'")
      .run(new Date(0).toISOString());
    expect(broker.service.flushHeldPings()).toBe(1);
    await broker.queue.idle();
    const dm = slack.posts.find((p) => p.channel === `D_${USER_ID}`);
    expect(dm?.text).toContain('rm -rf build');
    expect(dm?.username).toBe('Codex · agent-bus');
  });

  it('uses the platform from the token: a Codex token cannot post as Claude', async () => {
    await runHook({
      argv: ['claude'],
      stdin: payload({ hook_event_name: 'Stop', last_assistant_message: 'done' }),
      env: { AGENT_BUS_TOKEN_CLAUDE: TOKENS.codex, AGENT_BUS_PORT: String(broker.port) },
      cwd: repoRoot,
    });
    await broker.queue.idle();
    const stop = slack.posts.find((p) => p.text.includes('Turn finished'));
    expect(stop?.username).toBe('Codex · agent-bus');
  });

  it('notes a missing token without calling the broker', async () => {
    let called = false;
    const result = await runHook({
      argv: ['claude'],
      stdin: payload({ hook_event_name: 'Stop' }),
      env: {},
      cwd: repoRoot,
      fetch: (async () => {
        called = true;
        return new Response('{}');
      }) as typeof fetch,
    });
    expect(result).toEqual({ stdout: '', note: 'AGENT_BUS_TOKEN_CLAUDE is not set' });
    expect(called).toBe(false);
  });

  it.each([
    ['not JSON', '{nope', 'hook payload is not JSON'],
    ['null', 'null', 'hook payload has no event or session ID'],
    ['no session', JSON.stringify({ hook_event_name: 'Stop' }), 'hook payload has no event'],
  ])('handles a %s payload quietly', async (_, stdin, note) => {
    const result = await runHook({ argv: ['claude'], stdin, env: env(), cwd: repoRoot });
    expect(result.stdout).toBe('');
    expect(result.note).toContain(note);
  });

  it('rejects an unknown platform', async () => {
    const result = await runHook({ argv: ['gemini'], stdin: '{}', env: env(), cwd: repoRoot });
    expect(result.note).toContain('must be one of');
  });

  it('Stop hands my Slack reply to the agent once, then pings when it stops again', async () => {
    const start = await runHook({
      argv: ['claude'],
      stdin: payload({ session_id: 'app-stop', hook_event_name: 'SessionStart' }),
      env: env(),
      cwd: repoRoot,
    });
    const busId = /claude\/agent-bus\/[0-9a-f]{4}/.exec(start.stdout)?.[0] ?? '';
    broker.store.setThread(busId, 'C_STOP', '1700000100.000001');
    broker.inbox.receive({
      channel: 'C_STOP',
      channelType: 'channel',
      ts: '1700000100.000002',
      threadTs: '1700000100.000001',
      user: USER_ID,
      text: 'Use plan B',
      hasFiles: false,
    });

    const stop = (active: boolean) =>
      runHook({
        argv: ['claude'],
        stdin: payload({
          session_id: 'app-stop',
          hook_event_name: 'Stop',
          stop_hook_active: active,
          last_assistant_message: 'Done.',
        }),
        env: env(),
        cwd: repoRoot,
      });
    const blocked = JSON.parse((await stop(false)).stdout) as { decision: string; reason: string };
    expect(blocked.decision).toBe('block');
    expect(blocked.reason).toContain('Use plan B');
    expect(broker.store.countUndelivered(busId)).toBe(0);
    const confirmed = {
      channel: 'C_STOP',
      ts: '1700000100.000002',
      name: 'white_check_mark',
    };
    // Written isn't read: no ✅ until the app shows it kept the agent going.
    expect(slack.reactions).not.toContainEqual(confirmed);
    // The agent dealt with it and stops again (stop_hook_active): no block, so
    // the app stops normally, and that confirms the delivery.
    expect(await stop(true)).toEqual({ stdout: '' });
    await expect.poll(() => slack.reactions).toContainEqual(confirmed);
  });

  const HOST = 'local_0a1b2c3d-1111-2222-3333-444455556666';
  const hostOf = (platform: 'claude' | 'codex', appSessionId: string) =>
    broker.store.findByAppSession(platform, appSessionId)?.hostSessionId;
  const startWithHost = (
    appSessionId: string,
    hostId: string,
    argv = ['claude'],
    extra: Partial<Parameters<typeof runHook>[0]> = {},
  ) =>
    runHook({
      argv,
      stdin: payload({ session_id: appSessionId, hook_event_name: 'SessionStart' }),
      env: {
        ...env(argv[0] === 'codex' ? 'CODEX' : 'CLAUDE'),
        CLAUDE_CODE_HOST_SESSION_ID: hostId,
      },
      cwd: repoRoot,
      ...extra,
    });

  it('records the desktop app session ID for a Claude desktop session (#479)', async () => {
    await startWithHost('app-host', HOST);
    expect(hostOf('claude', 'app-host')).toBe(HOST);
  });

  it.each([
    ['a CLI session', 'app-host-cli', HOST, ['claude', '--surface', 'cli']],
    ['a malformed ID', 'app-host-bad', 'local_<!channel>', ['claude']],
    ['another platform', 'app-host-codex', HOST, ['codex']],
  ])('records no app session ID for %s', async (_, appSessionId, hostId, argv) => {
    await startWithHost(appSessionId, hostId, argv);
    const platform = argv[0] === 'codex' ? 'codex' : 'claude';
    expect(broker.store.findByAppSession(platform, appSessionId)).toBeDefined();
    expect(hostOf(platform, appSessionId)).toBeNull();
  });

  it('the broker rejects a malformed app session ID', async () => {
    const response = await fetch(`http://127.0.0.1:${broker.port}/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKENS.claude}` },
      body: JSON.stringify({
        event: 'SessionStart',
        appSessionId: 'app-host-refused',
        hostSessionId: `${HOST}|evil>`,
      }),
    });
    expect(response.status).toBe(400);
    expect(broker.store.findByAppSession('claude', 'app-host-refused')).toBeUndefined();
  });

  it('sends the event without the ID to a broker that predates it', async () => {
    const bodies: Record<string, unknown>[] = [];
    const oldBroker = (async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      return 'hostSessionId' in body ? new Response('', { status: 400 }) : fetch(url, init);
    }) as typeof fetch;
    const result = await startWithHost('app-host-old', HOST, ['claude'], { fetch: oldBroker });
    expect(bodies.map((body) => body.hostSessionId)).toEqual([HOST, undefined]);
    expect(result.stdout).toContain('claude/agent-bus/');
  });

  it('Stop prints nothing when the broker fails', async () => {
    const result = await runHook({
      argv: ['claude'],
      stdin: payload({ hook_event_name: 'Stop' }),
      env: env(),
      cwd: repoRoot,
      fetch: (async () => new Response('boom', { status: 500 })) as typeof fetch,
    });
    expect(result).toEqual({ stdout: '', note: 'broker answered 500' });
  });

  it('gives Stop the longest wait, SessionStart, UserPromptSubmit and PreInvocation the shortest', () => {
    expect(timeoutFor('Stop')).toBe(15_000);
    expect(timeoutFor('SessionStart')).toBe(2000);
    expect(timeoutFor('UserPromptSubmit')).toBe(2000);
    expect(timeoutFor('PreInvocation')).toBe(timeoutFor('UserPromptSubmit'));
    // Inside the apps' short SessionEnd budget (#100).
    expect(timeoutFor('SessionEnd')).toBe(2000);
    // Codex allows an Interrupt hook 3 s at most, process start included.
    expect(timeoutFor('Interrupt')).toBe(2000);
    expect(timeoutFor('PermissionRequest')).toBe(3000);
  });

  it("drops the held prompt on Codex's Interrupt and prints nothing (#369)", async () => {
    const run = (hook_event_name: string, fields = {}) =>
      runHook({
        argv: ['codex'],
        stdin: JSON.stringify({
          hook_event_name,
          session_id: 'cdx-stop',
          turn_id: 't1',
          ...fields,
        }),
        env: { AGENT_BUS_TOKEN_CODEX: TOKENS.codex, AGENT_BUS_PORT: String(broker.port) },
        cwd: repoRoot,
      });
    await run('PermissionRequest', { tool_name: 'Bash', tool_input: { command: 'git push' } });
    const session = broker.store.findByAppSession('codex', 'cdx-stop');
    expect(broker.store.heldPings(session?.id ?? '')).toHaveLength(1);
    expect(await run('Interrupt')).toEqual({ stdout: '' });
    expect(broker.store.heldPings(session?.id ?? '')).toEqual([]);
  });

  it('reads Antigravity workspacePaths[0] and prints injectSteps on SessionStart', async () => {
    const result = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'conv-ws',
        workspacePaths: [repoRoot],
      }),
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: String(broker.port) },
      cwd: path.dirname(repoRoot),
    });
    const out = JSON.parse(result.stdout) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(out.injectSteps[0]?.systemMessage.systemMessage).toMatch(
      /antigravity\/agent-bus\/[0-9a-f]{4}/,
    );
  });

  it('drops Antigravity subagent hooks silently without calling the broker (AG8)', async () => {
    let called = false;
    const result = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'sub-1',
        rootConversationId: 'conv-1',
        workspacePaths: [repoRoot],
      }),
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: String(broker.port) },
      cwd: repoRoot,
      fetch: (async () => {
        called = true;
        return new Response('{}');
      }) as typeof fetch,
    });
    expect(result).toEqual({ stdout: '' });
    expect(called).toBe(false);
  });

  it('skips calling the broker on Antigravity PreInvocation when invocationNum !== 0', async () => {
    let called = false;
    for (const extra of [{ invocationNum: 1 }, {}]) {
      const skipped = await runHook({
        argv: ['antigravity'],
        stdin: JSON.stringify({
          hookEventName: 'PreInvocation',
          conversationId: 'conv-pre',
          rootConversationId: 'conv-pre',
          ...extra,
        }),
        env: {
          AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
          AGENT_BUS_PORT: String(broker.port),
        },
        cwd: repoRoot,
        fetch: (async () => {
          called = true;
          return new Response('{}');
        }) as typeof fetch,
      });
      expect(skipped).toEqual({ stdout: '' });
    }
    expect(called).toBe(false);

    // invocationNum === 0 still reaches the broker so Task 4 can recover missed SessionStart context.
    let firstCall = false;
    const firstTurn = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-pre',
        rootConversationId: 'conv-pre',
        invocationNum: 0,
      }),
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: String(broker.port) },
      cwd: repoRoot,
      fetch: (async () => {
        firstCall = true;
        return new Response(
          JSON.stringify({ session: 'antigravity/agent-bus/1234', action: 'ignored' }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        );
      }) as typeof fetch,
    });
    expect(firstTurn).toEqual({ stdout: '' });
    expect(firstCall).toBe(true);
  });

  it('Antigravity Stop hands my Slack reply via decision: continue once, then confirms on continued Stop (AG6)', async () => {
    const agyEnv = {
      AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
      AGENT_BUS_PORT: String(broker.port),
    };
    const start = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'agy-cli-1',
        rootConversationId: 'agy-cli-1',
        workspacePaths: [repoRoot],
      }),
      env: agyEnv,
      cwd: repoRoot,
    });
    const parsedStart = JSON.parse(start.stdout) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    const busId =
      /antigravity\/agent-bus\/[0-9a-f]{4}/.exec(
        parsedStart.injectSteps[0]?.systemMessage.systemMessage ?? '',
      )?.[0] ?? '';
    expect(busId).toMatch(/^antigravity\/agent-bus\/[0-9a-f]{4}$/);
    const replyTs = '1700000150.000002';
    broker.store.setThread(busId, 'C_AGY_STOP', '1700000150.000001');
    broker.inbox.receive({
      channel: 'C_AGY_STOP',
      channelType: 'channel',
      ts: replyTs,
      threadTs: '1700000150.000001',
      user: USER_ID,
      text: 'check this',
      hasFiles: false,
    });

    const stop1 = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'agy-cli-1',
        rootConversationId: 'agy-cli-1',
        continuationActive: false,
        executionNum: 0,
      }),
      env: agyEnv,
      cwd: repoRoot,
    });
    expect(JSON.parse(stop1.stdout)).toMatchObject({
      decision: 'continue',
      reason: expect.stringContaining('check this') as unknown,
    });
    expect(broker.store.countUndelivered(busId)).toBe(0);
    const confirmed = { channel: 'C_AGY_STOP', ts: replyTs, name: 'white_check_mark' };
    expect(slack.reactions).not.toContainEqual(confirmed);

    // Continued Stop (Antigravity keeps continuationActive: false and bumps executionNum: 1):
    const stop2 = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'agy-cli-1',
        rootConversationId: 'agy-cli-1',
        continuationActive: false,
        executionNum: 1,
      }),
      env: agyEnv,
      cwd: repoRoot,
    });
    expect(stop2).toEqual({ stdout: '' });
    await expect.poll(() => slack.reactions).toContainEqual(confirmed);
  });

  it('UserPromptSubmit hands over the bus ID when SessionStart missed, then stays quiet', async () => {
    const prompt = (sessionId: string) =>
      runHook({
        argv: ['codex'],
        stdin: payload({
          session_id: sessionId,
          hook_event_name: 'UserPromptSubmit',
          prompt: 'my secret prompt',
        }),
        env: env('CODEX'),
        cwd: repoRoot,
      });
    const first = JSON.parse((await prompt('app-race')).stdout) as {
      hookSpecificOutput: { hookEventName: string; additionalContext: string };
    };
    expect(first.hookSpecificOutput.hookEventName).toBe('UserPromptSubmit');
    expect(first.hookSpecificOutput.additionalContext).toMatch(/codex\/agent-bus\/[0-9a-f]{4}/);
    // Recorded (fast) once the response was written; the very next prompt adds nothing.
    await expect.poll(() => delivered('codex', 'app-race')).toBe(1);
    expect((await prompt('app-race')).stdout).toBe('');
    // The prompt itself never reaches the broker.
    const audit = JSON.stringify(broker.store.db.prepare('SELECT data FROM events').all());
    expect(audit).not.toContain('my secret prompt');
  });

  it('UserPromptSubmit stays quiet when SessionStart delivered the ID', async () => {
    const run = (event: string) =>
      runHook({
        argv: ['claude'],
        stdin: payload({ session_id: 'app-started', hook_event_name: event }),
        env: env(),
        cwd: repoRoot,
      });
    const before = delivered('claude', 'app-started');
    expect((await run('SessionStart')).stdout).toContain('additionalContext');
    await expect.poll(() => delivered('claude', 'app-started')).toBe(before + 1);
    expect((await run('UserPromptSubmit')).stdout).toBe('');
  });

  it('prints nothing when the broker refuses', async () => {
    const result = await runHook({
      argv: ['claude'],
      stdin: payload({ hook_event_name: 'SessionStart' }),
      env: env(),
      cwd: repoRoot,
      fetch: (async () => new Response('nope', { status: 500 })) as typeof fetch,
    });
    expect(result).toEqual({ stdout: '', note: 'broker answered 500' });
  });
});

describe('runHook dialects, surface and worker skip', () => {
  const copilotEnv = { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: '4999' };

  function spy(response: Record<string, unknown> = { session: 's', action: 'ignored' }) {
    const calls: { url: string; body: unknown }[] = [];
    const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) as unknown });
      return Response.json(response);
    }) as typeof fetch;
    return { calls, doFetch };
  }

  it.each([[['claude']], [['claude', '--unknown']], [['--bogus', 'flag']], [[]]])(
    'exits silently with zero HTTP calls when AGENT_BUS_WORKER_HOOK_SKIP=1 (%j)',
    async (argv) => {
      const { calls, doFetch } = spy();
      const res = await runHook({
        argv,
        stdin: '{not-even-json',
        env: { ...env(), AGENT_BUS_WORKER_HOOK_SKIP: '1' },
        cwd: repoRoot,
        fetch: doFetch,
      });
      expect(res).toEqual({ stdout: '' });
      expect(calls).toEqual([]);
    },
  );

  it.each(['0', '', 'true', 'yes'])(
    'does not skip when AGENT_BUS_WORKER_HOOK_SKIP=%j',
    async (value) => {
      const { calls, doFetch } = spy();
      await runHook({
        argv: ['claude'],
        stdin: payload({ hook_event_name: 'Stop' }),
        env: { ...env(), AGENT_BUS_WORKER_HOOK_SKIP: value },
        cwd: repoRoot,
        fetch: doFetch,
      });
      expect(calls).toHaveLength(1);
    },
  );

  it('forwards --surface cli and the normalized Copilot event to /hook', async () => {
    const { calls, doFetch } = spy({
      session: 'copilot/agent-bus/0001',
      action: 'context',
      context: 'id',
    });
    const res = await runHook({
      argv: ['copilot', '--event', 'sessionStart', '--surface', 'cli'],
      stdin: JSON.stringify({ sessionId: 'cp-cli-1', cwd: repoRoot }),
      env: copilotEnv,
      cwd: repoRoot,
      fetch: doFetch,
    });
    expect(calls[0]?.body).toMatchObject({
      event: 'SessionStart',
      appSessionId: 'cp-cli-1',
      surface: 'cli',
    });
    expect(JSON.parse(res.stdout)).toEqual({ additionalContext: 'id' });
  });

  it('infers the surface from AGENT_BUS_HOOK_SURFACE, and the flag wins', async () => {
    const { calls, doFetch } = spy();
    const run = (argv: string[], hookSurface: string | undefined) =>
      runHook({
        argv,
        stdin: JSON.stringify({ sessionId: 'cp-1', cwd: repoRoot }),
        env: { ...copilotEnv, ...(hookSurface ? { AGENT_BUS_HOOK_SURFACE: hookSurface } : {}) },
        cwd: repoRoot,
        fetch: doFetch,
      });
    await run(['copilot', '--event', 'sessionStart'], 'cli');
    await run(['copilot', '--event', 'sessionStart', '--surface', 'desktop'], 'cli');
    await run(['copilot', '--event', 'sessionStart'], 'laptop');
    await run(['copilot', '--event', 'sessionStart'], undefined);
    expect(calls.map((call) => (call.body as { surface?: string }).surface)).toEqual([
      'cli',
      'desktop',
      undefined,
      undefined,
    ]);
  });

  it('notes an invalid --surface without calling the broker', async () => {
    const { calls, doFetch } = spy();
    const res = await runHook({
      argv: ['copilot', '--event', 'sessionStart', '--surface', 'laptop'],
      stdin: JSON.stringify({ sessionId: 'cp-cli-1' }),
      env: copilotEnv,
      cwd: repoRoot,
      fetch: doFetch,
    });
    expect(res).toEqual({ stdout: '', note: 'surface must be desktop or cli' });
    expect(calls).toEqual([]);
  });

  it('drops a Copilot subagent hook silently: no note, no fetch', async () => {
    const { calls, doFetch } = spy();
    const res = await runHook({
      argv: ['copilot', '--event', 'agentStop'],
      stdin: JSON.stringify({ sessionId: 'cp-sub', parentAgentId: 'cp-1', cwd: repoRoot }),
      env: copilotEnv,
      cwd: repoRoot,
      fetch: doFetch,
    });
    expect(res).toEqual({ stdout: '' });
    expect(calls).toEqual([]);
  });

  it('drops an Antigravity subagent hook silently: no note, no fetch', async () => {
    const { calls, doFetch } = spy();
    const res = await runHook({
      argv: ['antigravity', '--event', 'Stop'],
      stdin: JSON.stringify({ conversationId: 'c-sub', rootConversationId: 'c-1', cwd: repoRoot }),
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: doFetch,
    });
    expect(res).toEqual({ stdout: '' });
    expect(calls).toEqual([]);
  });

  it("does not apply Copilot's subagent keys to another platform", async () => {
    const { calls, doFetch } = spy();
    await runHook({
      argv: ['claude', '--event', 'Stop'],
      stdin: payload({ parentAgentId: 'x' }),
      env: env(),
      cwd: repoRoot,
      fetch: doFetch,
    });
    expect(calls).toHaveLength(1);
  });
});

describe('runHook waiting for a Slack answer', () => {
  const APPROVAL_ID = 'ap-0123456789ab';
  const ALLOW =
    '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}';

  interface Call {
    url: string;
    body: unknown;
    authorization: string | undefined;
    signal: AbortSignal | undefined;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * A fake broker: `/hook` answers `hook`, each `/approval` the next of
   * `rounds` (a Response, or an Error to throw), and every call moves the
   * clock on by `stepMs`.
   */
  function fake(
    rounds: (Response | Error)[],
    options: { hook?: Record<string, unknown>; stepMs?: number } = {},
  ) {
    const calls: Call[] = [];
    let clock = 0;
    const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({
        url: String(input),
        body: JSON.parse(String(init?.body)) as unknown,
        authorization: headers?.authorization,
        signal: init?.signal ?? undefined,
      });
      clock += options.stepMs ?? 1000;
      if (String(input).endsWith('/hook')) {
        return Response.json(
          options.hook ?? { session: 'claude/x/0001', action: 'held', approvalId: APPROVAL_ID },
        );
      }
      const next = rounds.shift() ?? Response.json({ outcome: 'waiting' });
      if (next instanceof Error) throw next;
      return next;
    }) as typeof fetch;
    return { calls, doFetch, now: () => clock };
  }

  const outcome = (value: string) => Response.json({ outcome: value });

  async function permission(doFetch: typeof fetch, now: () => number, event = 'PermissionRequest') {
    return runHook({
      argv: ['claude'],
      stdin: payload({ hook_event_name: event, tool_name: 'Bash', tool_input: { command: 'ls' } }),
      env: { AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: doFetch,
      now,
    });
  }

  it('waits on /approval after a held PermissionRequest and prints allow', async () => {
    const { calls, doFetch, now } = fake([
      outcome('waiting'),
      outcome('waiting'),
      outcome('approved'),
    ]);
    expect(await permission(doFetch, now)).toEqual({ stdout: ALLOW });
    expect(calls.map((call) => call.url)).toEqual([
      'http://127.0.0.1:4999/hook',
      'http://127.0.0.1:4999/approval',
      'http://127.0.0.1:4999/approval',
      'http://127.0.0.1:4999/approval',
    ]);
    for (const call of calls.slice(1)) {
      expect(call.body).toEqual({ approvalId: APPROVAL_ID, appSessionId: 'app-1' });
      expect(call.authorization).toBe(`Bearer ${TOKENS.claude}`);
    }
  });

  it('prints deny with a message for denied', async () => {
    const { doFetch, now } = fake([outcome('denied')]);
    const { stdout } = await permission(doFetch, now);
    expect(JSON.parse(stdout)).toEqual({
      hookSpecificOutput: {
        hookEventName: 'PermissionRequest',
        decision: { behavior: 'deny', message: 'Denied from Slack.' },
      },
    });
  });

  it.each(['cancelled', 'expired', 'unknown'])('prints nothing for %s', async (value) => {
    const { calls, doFetch, now } = fake([outcome(value)]);
    expect(await permission(doFetch, now)).toEqual({ stdout: '' });
    expect(calls).toHaveLength(2);
  });

  it('stops asking at the deadline', async () => {
    const stepMs = 60_000;
    const { calls, doFetch, now } = fake([], { stepMs });
    const result = await permission(doFetch, now);
    expect(result.stdout).toBe('');
    expect(result.note).toBe('no Slack answer before the deadline');
    // Rounds start at 0, 60 s, …, 660 s after the first: none at 690 s or later.
    expect(calls).toHaveLength(1 + Math.ceil(APPROVAL_CLI.deadlineMs / stepMs));
  });

  it('does not wait without an approvalId', async () => {
    const { calls, doFetch, now } = fake([], {
      hook: { session: 'claude/x/0001', action: 'held' },
    });
    expect(await permission(doFetch, now)).toEqual({ stdout: '' });
    expect(calls).toHaveLength(1);
  });

  it('does not wait for other events, even given an approvalId', async () => {
    const { calls, doFetch, now } = fake([outcome('approved')], {
      hook: { session: 'claude/x/0001', action: 'sent', approvalId: APPROVAL_ID },
    });
    expect(await permission(doFetch, now, 'Stop')).toEqual({ stdout: '' });
    expect(calls).toHaveLength(1);
  });

  it('waits only on Claude Code and Codex, which can take a decision', async () => {
    const { calls, doFetch, now } = fake([outcome('approved')]);
    const result = await runHook({
      argv: ['copilot', '--event', 'PermissionRequest'],
      stdin: payload({ tool_name: 'shell', tool_input: { command: 'ls' } }),
      env: { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: doFetch,
      now,
    });
    expect(result).toEqual({ stdout: '' });
    expect(calls.map((call) => call.url)).toEqual(['http://127.0.0.1:4999/hook']);
  });

  it('never waits on /approval for a Copilot CLI permissionRequest, even given an approvalId', async () => {
    const { calls, doFetch, now } = fake([outcome('approved')], {
      hook: { session: 'copilot/x/0001', action: 'held', approvalId: APPROVAL_ID },
    });
    const result = await runHook({
      argv: ['copilot', '--event', 'permissionRequest', '--surface', 'cli'],
      stdin: JSON.stringify({
        sessionId: 'cp-1',
        cwd: repoRoot,
        toolName: 'powershell',
        toolArgs: '{"command":"ls"}',
      }),
      env: { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: doFetch,
      now,
    });
    expect(result).toEqual({ stdout: '' });
    expect(calls.map((call) => call.url)).toEqual(['http://127.0.0.1:4999/hook']);
    expect(calls[0]?.body).toMatchObject({ event: 'PermissionRequest', toolSummary: 'ls' });
  });

  it('prints nothing when /approval cannot be reached', async () => {
    const { calls, doFetch, now } = fake([new Error('connect ECONNREFUSED')]);
    const result = await permission(doFetch, now);
    expect(result.stdout).toBe('');
    expect(result.note).toContain('ECONNREFUSED');
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['a 500', new Response('boom', { status: 500 })],
    ['an unknown outcome', Response.json({ outcome: 'maybe' })],
    ['a body that is not JSON', new Response('{nope')],
  ])('prints nothing and stops on %s', async (_, response) => {
    const { calls, doFetch, now } = fake([response, outcome('approved')]);
    const result = await permission(doFetch, now);
    expect(result.stdout).toBe('');
    expect(result.note).toBeDefined();
    expect(calls).toHaveLength(2);
  });

  it('gives each round its own timeout', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    const { calls, doFetch, now } = fake([outcome('waiting'), outcome('approved')]);
    await permission(doFetch, now);
    const roundTimeouts = timeout.mock.calls.filter(([ms]) => ms === APPROVAL_CLI.roundTimeoutMs);
    expect(roundTimeouts).toHaveLength(2);
    const signals = new Set(calls.slice(1).map((call) => call.signal));
    expect(signals.size).toBe(2);
    expect([...signals]).toEqual(timeout.mock.results.slice(1).map((result) => result.value));
  });
});

describe('POST /hook', () => {
  function post(body: string, token = TOKENS.claude): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: broker.port,
          path: '/hook',
          method: 'POST',
          headers: { host: `127.0.0.1:${broker.port}`, authorization: `Bearer ${token}` },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  }

  it('requires a platform token', async () => {
    expect(await post('{}', 'z'.repeat(48))).toBe(401);
  });

  it.each([
    ['missing session', { event: 'Stop' }],
    ['unknown field', { event: 'Stop', appSessionId: 'a', decision: 'allow' }],
    ['oversized text', { event: 'Stop', appSessionId: 'a', lastMessage: 'x'.repeat(2001) }],
    ['wrong type', { event: 'Stop', appSessionId: 'a', stopHookActive: 'yes' }],
    [
      'a malformed toolAction',
      { event: 'PermissionRequest', appSessionId: 'a', toolAction: 'Shot!' },
    ],
    ['negative invocationNum', { event: 'PreInvocation', appSessionId: 'a', invocationNum: -1 }],
    [
      'non-integer invocationNum',
      { event: 'PreInvocation', appSessionId: 'a', invocationNum: 1.5 },
    ],
    ['string invocationNum', { event: 'PreInvocation', appSessionId: 'a', invocationNum: '0' }],
    ['an unknown surface', { event: 'SessionStart', appSessionId: 'a', surface: 'laptop' }],
    ['a worker surface', { event: 'SessionStart', appSessionId: 'a', surface: 'worker' }],
  ])('rejects %s with 400', async (_, body) => {
    expect(await post(JSON.stringify(body))).toBe(400);
  });

  it('accepts a valid request', async () => {
    for (const surface of ['cli', 'desktop']) {
      expect(
        await post(
          JSON.stringify({ event: 'SessionStart', appSessionId: 'cp', surface }),
          TOKENS.copilot,
        ),
      ).toBe(200);
    }
    expect(await post(JSON.stringify({ event: 'UserPromptSubmit', appSessionId: 'a' }))).toBe(200);
    expect(
      await post(
        JSON.stringify({ event: 'PreInvocation', appSessionId: 'a', invocationNum: 0 }),
        TOKENS.antigravity,
      ),
    ).toBe(200);
    expect(
      await post(
        JSON.stringify({ event: 'PreInvocation', appSessionId: 'a', invocationNum: 2 }),
        TOKENS.antigravity,
      ),
    ).toBe(200);
  });
});

describe('hook process', () => {
  it.each(['SessionStart', 'UserPromptSubmit', 'Stop'])(
    'exits 0 with empty stdout when the broker is down (%s)',
    async (event) => {
      const result = await new Promise<{ code: number | null; stdout: string; stderr: string }>(
        (resolve, reject) => {
          const child = spawn(
            process.execPath,
            [path.join(repoRoot, 'src/cli/hook.ts'), 'claude'],
            {
              env: { ...process.env, AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude, AGENT_BUS_PORT: '1' },
            },
          );
          let stdout = '';
          let stderr = '';
          child.stdout.on('data', (chunk: Buffer) => (stdout += chunk.toString()));
          child.stderr.on('data', (chunk: Buffer) => (stderr += chunk.toString()));
          child.on('error', reject);
          child.on('close', (code) => resolve({ code, stdout, stderr }));
          child.stdin.end(payload({ hook_event_name: event }));
        },
      );
      expect(result.code).toBe(0);
      expect(result.stdout).toBe('');
      expect(result.stderr).toContain('agent-bus hook:');
      expect(result.stderr).not.toContain(TOKENS.claude);
    },
  );
});
