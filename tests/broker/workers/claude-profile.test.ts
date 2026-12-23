import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AcpWorkerAdapter,
  MCP_BRIDGE_ENTRY,
  agentBusMcpServer,
} from '../../../src/broker/workers/acp-adapter.ts';
import {
  ACP_MODE_UPDATE_KINDS,
  CLAUDE_SESSION_META,
  claudeProfile,
  enforceDefaultMode,
} from '../../../src/broker/workers/claude-profile.ts';
import { RpcError, type RpcConnection } from '../../../src/broker/workers/jsonrpc.ts';
import { PROFILES } from '../../../src/broker/workers/profiles.ts';
import type { SpawnWorker } from '../../../src/broker/workers/spawn.ts';
import {
  WORKER_ALLOWED_BUS_TOOLS,
  WorkerFailure,
  type WorkerBrief,
  type WorkerStartOptions,
  type WorkerUpdate,
} from '../../../src/broker/workers/types.ts';
import { workerEnv } from '../../../src/shared/child-env.ts';
import { directSpawn } from './direct-spawn.ts';

// A fake value only: not a real credential.
const OWN = 'abk_own-token-for-claude';
/** A canary worker identity (#177 D-H): never a real session or key. */
const WORKER = {
  session: 'claude/example/c0ffee',
  key: `abk_${'workerCanaryKey'.padEnd(43, '0')}`,
};
const FAKE = fileURLToPath(new URL('../../fixtures/fake-acp-server.ts', import.meta.url));
const FAIL_CLOSED = [
  'set-mode-missing-config',
  'set-mode-no-current',
  'set-mode-stays-auto',
  'offers-bypass',
  'grouped-options',
];

// Each fake worker is a cold Node start that type-strips its fixture: about 0.2 s idle and up to
// 0.8 s on a busy PC. The test starting 11 in a row took 9 s at 12 Vitest workers on 8 cores,
// past the 5 s default (#348).
const SPAWN_TIMEOUT_MS = 30_000;

let dir = '';
let runs = 0;
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'claude-profile-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

type Logged = { method?: string; params?: Record<string, unknown> };

/** An adapter with the Claude profile over the fake server, counting tree kills. */
function claudeWorker(scenario: string) {
  const log = path.join(dir, `log-${++runs}.jsonl`);
  const calls = { killed: 0, dead: false, deadAtReject: false, sent: [] as string[] };
  const spawn: SpawnWorker = (command, o) => {
    const proc = directSpawn(command, o);
    // Every write, since a killed fake may not log its last lines.
    const write = proc.stdin.write.bind(proc.stdin) as (chunk: string) => boolean;
    proc.stdin.write = ((chunk: string) => (
      calls.sent.push(chunk),
      write(chunk)
    )) as typeof proc.stdin.write;
    void proc.exited.then(() => (calls.dead = true));
    return { ...proc, killTree: () => (calls.killed++, proc.killTree()) };
  };
  const adapter = new AcpWorkerAdapter({
    profile: claudeProfile,
    command: {
      platform: 'claude',
      file: process.execPath,
      args: [FAKE, scenario, log],
      extraEnv: {},
      verified: true,
    },
    env: workerEnv('claude', { from: process.env }),
    spawn,
  });
  const start = (patch: Partial<WorkerStartOptions> = {}) =>
    adapter
      .start({
        cwd: dir,
        mode: 'read_only',
        mcpServers: [agentBusMcpServer('claude', OWN, MCP_BRIDGE_ENTRY, 47_100, WORKER)],
        ownToken: OWN,
        secrets: [OWN, WORKER.key],
        ...patch,
      })
      .catch((e: unknown) => {
        calls.deadAtReject = calls.dead;
        throw e;
      });
  const lines = (): Logged[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as Logged)
      : [];
  const methods = () => lines().flatMap((l) => (l.method ? [l.method] : []));
  return { adapter, calls, start, lines, methods };
}

const BRIEF: WorkerBrief = {
  taskId: 't-1',
  fromSession: 'claude/x/1',
  title: 'Look',
  brief: 'Read',
};

const FORCE_DEFAULT = (sessionId: string) => ({ sessionId, configId: 'mode', value: 'default' });

describe('CLAUDE_SESSION_META', () => {
  it('is the #174 lockdown meta, with the bus token kept off argv (D-F)', () => {
    expect(CLAUDE_SESSION_META).toEqual({
      claudeCode: {
        options: {
          settingSources: [],
          settings: { disableAllHooks: true },
          allowDangerouslySkipPermissions: false,
          mcpServersDelivery: 'initialize',
        },
      },
    });
    expect(JSON.stringify(CLAUDE_SESSION_META)).not.toMatch(/extraArgs|executableArgs/);
  });

  it("the meta object can't be mutated", () => {
    const options = CLAUDE_SESSION_META.claudeCode.options;
    for (const level of [
      CLAUDE_SESSION_META,
      CLAUDE_SESSION_META.claudeCode,
      options,
      options.settingSources,
      options.settings,
    ]) {
      expect(Object.isFrozen(level)).toBe(true);
    }
    const loose = options as unknown as Record<string, unknown> & {
      settingSources: string[];
      settings: Record<string, unknown>;
    };
    expect(() => (loose.allowDangerouslySkipPermissions = true)).toThrow(TypeError);
    expect(() => loose.settingSources.push('user')).toThrow(TypeError);
    expect(() => (loose.settings.disableAllHooks = false)).toThrow(TypeError);
    expect(() => (loose.extraArgs = { 'sdk-url': 'x' })).toThrow(TypeError);
    expect(claudeProfile.sessionMeta()).toBe(CLAUDE_SESSION_META);
  });
});

describe('claudeProfile', () => {
  it('is the frozen, verified Claude profile in PROFILES', () => {
    expect(claudeProfile.platform).toBe('claude');
    expect(claudeProfile.verified).toBe(true);
    expect(Object.isFrozen(claudeProfile)).toBe(true);
    expect(PROFILES.claude).toBe(claudeProfile);
  });

  it('reads the two ACP v1 mode-update kinds (sdk 2.14.0 schema)', () => {
    expect(ACP_MODE_UPDATE_KINDS).toEqual(['current_mode_update', 'config_option_update']);
    expect(Object.isFrozen(ACP_MODE_UPDATE_KINDS)).toBe(true);
  });

  const configUpdate = (...configOptions: unknown[]) => ({
    sessionUpdate: 'config_option_update',
    configOptions,
  });
  const mode = (currentValue: unknown, options: unknown = [{ value: 'default' }]) => ({
    id: 'mode',
    category: 'mode',
    currentValue,
    options,
  });

  it.each([
    [
      'a current_mode_update to default',
      { sessionUpdate: 'current_mode_update', currentModeId: 'default' },
    ],
    ['a config_option_update with the mode at default', configUpdate(mode('default'))],
    [
      'a config_option_update with no mode option',
      configUpdate({ id: 'model', currentValue: 'x' }),
    ],
    ['an agent message', { sessionUpdate: 'agent_message_chunk', content: { text: 'auto' } }],
    ['an unknown kind', { sessionUpdate: 'some_future_update', currentModeId: 'auto' }],
    ['an update without a kind', { currentModeId: 'auto' }],
  ])('passes %s', (_, update) => {
    expect(claudeProfile.onSessionUpdate(update)).toBe('ok');
  });

  it.each([
    [
      'a current_mode_update to acceptEdits',
      { sessionUpdate: 'current_mode_update', currentModeId: 'acceptEdits' },
    ],
    [
      'a current_mode_update to bypassPermissions',
      { sessionUpdate: 'current_mode_update', currentModeId: BYPASS },
    ],
    ['a current_mode_update without a mode', { sessionUpdate: 'current_mode_update' }],
    [
      'a current_mode_update with a non-string mode',
      { sessionUpdate: 'current_mode_update', currentModeId: { id: 'default' } },
    ],
    ['a config_option_update to plan', configUpdate(mode('plan'))],
    ['a config_option_update without a current mode', configUpdate(mode(undefined))],
    [
      'a config_option_update offering bypassPermissions',
      configUpdate(mode('default', [{ value: BYPASS }])),
    ],
    ['a config_option_update with unreadable mode values', configUpdate(mode('default', 'x'))],
    ['a config_option_update without a list', { sessionUpdate: 'config_option_update' }],
    [
      'another mode-category option off default',
      configUpdate(mode('default'), {
        id: 'permission',
        category: 'mode',
        currentValue: 'auto',
        options: [],
      }),
    ],
  ])('flags %s as a violation', (_, update) => {
    expect(claudeProfile.onSessionUpdate(update)).toBe('violation');
  });
});

/** A stand-in for `conn.request` that answers with `answer` and records its calls. */
function stubRequest(answer: () => unknown) {
  const sent: { method: string; params: unknown; timeoutMs: number }[] = [];
  const request = ((method: string, params: unknown, schema: { parse(v: unknown): unknown }, t) => {
    sent.push({ method, params, timeoutMs: t });
    return Promise.resolve().then(() => schema.parse(answer()));
  }) as RpcConnection['request'];
  return { request, sent };
}

const BYPASS = 'bypassPermissions';
const modeOption = (currentValue: unknown, options: unknown = [{ value: 'default' }]) => ({
  configOptions: [
    { id: 'model', currentValue: 'opus' },
    { id: 'mode', currentValue, ...(options === null ? {} : { options }) },
  ],
});

async function lockdownOf(run: Promise<unknown>): Promise<string> {
  const err = await run.then(
    () => new Error('did not fail'),
    (e: unknown) => e as Error,
  );
  expect(err).toBeInstanceOf(WorkerFailure);
  expect((err as WorkerFailure).reason).toBe('lockdown');
  expect(err.message).not.toContain('WORKER-TEXT');
  return err.message;
}

describe('enforceDefaultMode', () => {
  it('sets the mode option to default and accepts a confirmed default', async () => {
    const grouped = [{ group: 'g', name: 'G', options: [{ value: 'default' }, { value: 'plan' }] }];
    for (const answer of [modeOption('default'), modeOption('default', grouped)]) {
      const s = stubRequest(() => answer);
      await expect(enforceDefaultMode(s.request, 'sess-9')).resolves.toBeUndefined();
      expect(s.sent).toEqual([
        { method: 'session/set_config_option', params: FORCE_DEFAULT('sess-9'), timeoutMs: 30_000 },
      ]);
    }
  });

  it.each([
    ['no configOptions', {}],
    ['a null answer', null],
    ['no mode option', { configOptions: [{ id: 'model', currentValue: 'opus' }] }],
    ['no currentValue', modeOption(undefined)],
    ['a mode that stays auto', modeOption('auto')],
    ['bypassPermissions offered', modeOption('default', [{ value: 'bypassPermissions' }])],
    [
      'bypassPermissions nested in a group',
      modeOption('default', [
        { group: 'g', name: 'G', options: [{ value: 'default' }, { value: 'bypassPermissions' }] },
      ]),
    ],
    ['unreadable mode values', modeOption('default', 'WORKER-TEXT')],
    ['a mode option with no values', modeOption('default', null)],
    ['a value item with neither value nor options', modeOption('default', [{ id: BYPASS }])],
    [
      'an item with both value and options',
      modeOption('default', [{ value: 'default', options: [{ value: BYPASS }] }]),
    ],
    ['a group item without a value', modeOption('default', [{ options: [{ id: BYPASS }] }])],
    [
      'two mode options',
      {
        configOptions: [
          ...modeOption('default').configOptions,
          { id: 'mode', currentValue: 'auto', options: [] },
        ],
      },
    ],
    [
      'a value nested under a group item',
      modeOption('default', [
        { group: 'g', options: [{ value: 'default', options: [{ value: BYPASS }] }] },
      ]),
    ],
    [
      'bypassPermissions as the current value of another mode-category option',
      {
        configOptions: [
          ...modeOption('default').configOptions,
          { id: 'permission', category: 'mode', currentValue: BYPASS, options: [] },
        ],
      },
    ],
    [
      'a non-string current value on another mode-category option',
      {
        configOptions: [
          ...modeOption('default').configOptions,
          { id: 'permission', category: 'mode', currentValue: { id: BYPASS }, options: [] },
        ],
      },
    ],
    [
      'bypassPermissions under another mode-category option',
      {
        configOptions: [
          ...modeOption('default').configOptions,
          { id: 'permission', category: 'mode', options: [{ value: BYPASS }] },
        ],
      },
    ],
  ])('fails closed on %s', async (_, answer) => {
    await lockdownOf(enforceDefaultMode(stubRequest(() => answer).request, 's'));
  });

  it('turns a refused set into a lockdown and passes other errors on', async () => {
    const refused = stubRequest(() => {
      throw new RpcError(-32602, 'WORKER-TEXT no');
    });
    expect(await lockdownOf(enforceDefaultMode(refused.request, 's'))).toMatch(/-32602/);
    const broken = stubRequest(() => {
      throw new Error('closed');
    });
    await expect(enforceDefaultMode(broken.request, 's')).rejects.toThrow('closed');
  });
});

describe('claudeProfile.afterSession', () => {
  it('fails closed before forcing the mode when the session offers bypassPermissions', async () => {
    const listed = {
      modes: { currentModeId: 'auto', availableModes: [{ id: 'bypassPermissions' }] },
    };
    const grouped = modeOption('auto', [{ group: 'g', options: [{ value: 'bypassPermissions' }] }]);
    const bare = { configOptions: [{ id: 'mode', currentValue: 'auto' }] };
    for (const response of [listed, grouped, bare, { modes: 'WORKER-TEXT' }]) {
      const s = stubRequest(() => modeOption('default'));
      await lockdownOf(
        claudeProfile.afterSession({ request: s.request, sessionId: 's', response }),
      );
      expect(s.sent).toEqual([]);
    }
  });

  it('forces the default mode after a load answered with null', async () => {
    const s = stubRequest(() => modeOption('default'));
    await claudeProfile.afterSession({ request: s.request, sessionId: 'old', response: null });
    expect(s.sent.map((c) => c.params)).toEqual([FORCE_DEFAULT('old')]);
  });
});

// #325: the five agent-bus tools a worker may use, named by fields the CLI sets.
const ALLOWED = ['ask_human', 'wait_for_reply', 'notify_human', 'check_inbox', 'update_task'];
const OWN_SERVER = { name: 'agent-bus', source: 'dynamic' };

/** A permission request's tool call as `claude-agent-acp` 0.117.0 sends it. */
const toolCallOf = (claudeCode: unknown, title = 'Use a tool') => ({
  toolCallId: 'toolu_1',
  title,
  rawInput: { question: 'May I?' },
  _meta: { claudeCode },
});
const busCall = (tool: string, mcpServer: unknown = OWN_SERVER) =>
  toolCallOf({ toolName: `mcp__agent-bus__${tool}`, mcpServer });

/** Every tool call that must be refused, by what is wrong with it. */
const REFUSED: [string, unknown][] = [
  ['a file write', toolCallOf({ toolName: 'Write' })],
  ['a file write with no meta', { toolCallId: 't', title: 'Write hello.txt', kind: 'edit' }],
  ['a shell command', toolCallOf({ toolName: 'Bash' })],
  [
    'a shell command said to come from agent-bus',
    toolCallOf({ toolName: 'Bash', mcpServer: OWN_SERVER }),
  ],
  ...['register', 'send_message', 'list_tasks', 'claim_task', 'create_task', 'claim_lease'].map(
    (tool): [string, unknown] => [`another agent-bus tool (${tool})`, busCall(tool)],
  ),
  [
    'the same tool name on another server',
    toolCallOf({
      toolName: 'mcp__other__ask_human',
      mcpServer: { name: 'other', source: 'dynamic' },
    }),
  ],
  [
    'an agent-bus tool name served by another server',
    busCall('ask_human', { name: 'other', source: 'dynamic' }),
  ],
  [
    'another server under the agent-bus server name',
    toolCallOf({ toolName: 'mcp__other__ask_human', mcpServer: OWN_SERVER }),
  ],
  ...['user', 'project', 'local', 'plugin', 'managed', 'claudeai', 'sdk', 'Dynamic', ''].map(
    (source): [string, unknown] => [
      `an agent-bus server from elsewhere (${source || 'empty'})`,
      busCall('ask_human', { name: 'agent-bus', source }),
    ],
  ),
  ['no server', toolCallOf({ toolName: 'mcp__agent-bus__ask_human' })],
  ['a server with no source', busCall('ask_human', { name: 'agent-bus' })],
  [
    'a title that imitates an allowed tool',
    toolCallOf({ toolName: 'Write' }, 'mcp__agent-bus__ask_human'),
  ],
  [
    'input and other fields that imitate an allowed tool',
    {
      toolCallId: 'mcp__agent-bus__ask_human',
      title: 'mcp__agent-bus__ask_human',
      name: 'mcp__agent-bus__ask_human',
      toolName: 'mcp__agent-bus__ask_human',
      rawInput: { _meta: busCall('ask_human')._meta, toolName: 'mcp__agent-bus__ask_human' },
    },
  ],
  ['no tool name', toolCallOf({ mcpServer: OWN_SERVER })],
  [
    'a tool name that is not text',
    toolCallOf({ toolName: ['mcp__agent-bus__ask_human'], mcpServer: OWN_SERVER }),
  ],
  ...[
    'ASK_HUMAN',
    'ask_human ',
    ' ask_human',
    'ask_human\n',
    'ask_human__x',
    'x__ask_human',
    '',
  ].map((tool): [string, unknown] => [`a near miss (${JSON.stringify(tool)})`, busCall(tool)]),
  ['a bare tool name', toolCallOf({ toolName: 'ask_human', mcpServer: OWN_SERVER })],
  ['no tool call', null],
];

describe('worker permission requests (#325)', () => {
  const choose = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } });
  /** Runs one turn per tool call in one session, each asking once; the answer and denials of each. */
  async function answersTo(toolCalls: readonly unknown[], scenario = 'tool-permission') {
    const h = claudeWorker(scenario);
    await h.start();
    const denied: number[] = [];
    for (const toolCall of toolCalls) {
      const updates: WorkerUpdate[] = [];
      const turn = h.adapter.prompt({ ...BRIEF, brief: JSON.stringify(toolCall) }, (u) =>
        updates.push(u),
      );
      if (scenario === 'tool-permission-on-cancel') {
        await vi.waitFor(() => expect(h.methods()).toContain('session/prompt'));
        await h.adapter.cancel();
      }
      await expect(turn).resolves.toMatchObject({ stopReason: 'end_turn' });
      denied.push(updates.filter((u) => u.kind === 'denied').length);
    }
    await h.adapter.close();
    const answers = h.lines().filter((l) => l.method === undefined) as { result?: unknown }[];
    expect(answers).toHaveLength(toolCalls.length);
    return answers.map((a, i) => ({ answer: a.result, denied: denied[i] }));
  }

  it("the allowlist is Nick's five tools", () => {
    expect([...WORKER_ALLOWED_BUS_TOOLS].sort()).toEqual([...ALLOWED].sort());
  });

  it('allows each of the five on its own agent-bus server, once', async () => {
    const results = await answersTo(ALLOWED.map((tool) => busCall(tool)));
    expect(results).toEqual(ALLOWED.map(() => ({ answer: choose('allow'), denied: 0 })));
  });

  it("allows a subagent's call: same server, identity and broker checks", async () => {
    const call = toolCallOf({
      toolName: 'mcp__agent-bus__ask_human',
      parentToolUseId: 'toolu_parent',
      mcpServer: OWN_SERVER,
    });
    expect(await answersTo([call])).toEqual([{ answer: choose('allow'), denied: 0 }]);
  });

  it('refuses an allowed tool while no turn is running', async () => {
    const h = claudeWorker('tool-permission-no-turn');
    await h.start();
    const answers = () => h.lines().filter((l) => l.method === undefined) as { result?: unknown }[];
    await vi.waitFor(() => expect(answers()).toHaveLength(1));
    expect(answers()[0]?.result).toEqual(choose('reject'));
    await h.adapter.close();
  });

  it('refuses everything else', { timeout: SPAWN_TIMEOUT_MS }, async () => {
    const results = await answersTo(REFUSED.map(([, toolCall]) => toolCall));
    // Paired with its name, so a failure says which case was let through.
    expect(results.map((result, i) => [REFUSED[i]?.[0], result])).toEqual(
      REFUSED.map(([name]) => [name, { answer: choose('reject'), denied: 1 }]),
    );
  });

  it('refuses when the allow_once option shares its id with allow_always', async () => {
    const results = await answersTo([busCall('ask_human')], 'tool-permission-same-id');
    expect(results).toEqual([{ answer: choose('no'), denied: 1 }]);
  });

  it('refuses a request that arrives once the turn is being cancelled', async () => {
    const results = await answersTo([busCall('ask_human')], 'tool-permission-on-cancel');
    expect(results).toEqual([{ answer: choose('reject'), denied: 1 }]);
  });
});

describe('AcpWorkerAdapter with claudeProfile', () => {
  it('session/new carries exactly the meta, and the mode is forced before model and effort', async () => {
    const h = claudeWorker('start-auto');
    await expect(h.start({ model: 'sonnet', effort: 'high' })).resolves.toEqual({
      sessionId: 'sess-1',
      model: 'sonnet',
    });
    const [, created, forced] = h.lines();
    expect(created?.method).toBe('session/new');
    expect(Object.keys(created?.params ?? {})).toEqual(['cwd', 'mcpServers', '_meta']);
    expect(created?.params?._meta).toEqual(CLAUDE_SESSION_META);
    expect(forced?.params).toEqual(FORCE_DEFAULT('sess-1'));
    expect(h.methods()).toEqual([
      'initialize',
      'session/new',
      'session/set_config_option',
      'session/set_config_option',
      'session/set_config_option',
    ]);
    await h.adapter.close();
    expect(h.calls.killed).toBe(0);
  });

  it('session/load carries exactly the meta, and the mode is forced after it', async () => {
    const h = claudeWorker('start-auto');
    // The load replays an old `auto` update first: ignored, the forced set decides.
    await expect(h.start({ resumeSessionId: 'sess-old' })).resolves.toEqual({
      sessionId: 'sess-old',
      model: 'opus',
    });
    const [, loaded, forced] = h.lines();
    expect(loaded?.method).toBe('session/load');
    expect(Object.keys(loaded?.params ?? {})).toEqual(['sessionId', 'cwd', 'mcpServers', '_meta']);
    expect(loaded?.params?._meta).toEqual(CLAUDE_SESSION_META);
    expect(forced?.params).toEqual(FORCE_DEFAULT('sess-old'));
    expect(h.methods()).toEqual(['initialize', 'session/load', 'session/set_config_option']);
    await h.adapter.close();
  });

  it.each(FAIL_CLOSED)(
    'start fails closed with %s, after new and after load, and kills the tree',
    { timeout: SPAWN_TIMEOUT_MS },
    async (scenario) => {
      for (const resume of [{}, { resumeSessionId: 'sess-old' }]) {
        const h = claudeWorker(scenario);
        const err = await h.start(resume).then(
          () => new Error('start did not fail'),
          (e: unknown) => e as Error,
        );
        expect(err).toBeInstanceOf(WorkerFailure);
        expect((err as WorkerFailure).reason).toBe('lockdown');
        expect(err.message).not.toMatch(/WORKER-TEXT|STDERR-LEAK/);
        expect(h.calls.killed).toBeGreaterThan(0);
        expect(h.calls.deadAtReject).toBe(true);
        expect(h.methods()).not.toContain('session/prompt');
        // A session that offers bypassPermissions fails before the forced set.
        expect(h.methods().includes('session/set_config_option')).toBe(
          !['offers-bypass', 'grouped-options'].includes(scenario),
        );
      }
    },
  );

  it.each(['start-auto', 'late-default-update'])(
    '%s starts and runs a turn, with updates to default accepted',
    async (scenario) => {
      const h = claudeWorker(scenario);
      await h.start({ model: 'sonnet' });
      await expect(h.adapter.prompt(BRIEF)).resolves.toMatchObject({ stopReason: 'end_turn' });
      await h.adapter.close();
      expect(h.calls.killed).toBe(0);
    },
  );

  it('drift-mid-turn ends the session: cancel sent, tree killed, prompt rejects lockdown', async () => {
    const h = claudeWorker('drift-mid-turn');
    await h.start();
    expect(await lockdownOf(h.adapter.prompt(BRIEF))).not.toMatch(/STDERR-LEAK/);
    expect(h.calls.sent.join('')).toContain('"method":"session/cancel"');
    expect(h.calls.killed).toBeGreaterThan(0);
    await h.adapter.close();
  });

  it('exit-plan-permission is denied and the mode stays default', async () => {
    const h = claudeWorker('exit-plan-permission');
    await h.start();
    const updates: unknown[] = [];
    await expect(h.adapter.prompt(BRIEF, (u) => updates.push(u))).resolves.toMatchObject({
      stopReason: 'end_turn',
    });
    expect(updates).toContainEqual({ kind: 'denied', title: 'ExitPlanMode' });
    const answers = h.lines().filter((l) => l.method === undefined) as { result?: unknown }[];
    expect(answers.map((a) => a.result)).toEqual([
      { outcome: { outcome: 'selected', optionId: 'reject' } },
    ]);
    await h.adapter.close();
    expect(h.calls.killed).toBe(0);
  });

  it(
    'a drift read together with the forced set answer is a violation',
    { timeout: SPAWN_TIMEOUT_MS },
    async () => {
      for (const resume of [{}, { resumeSessionId: 'sess-old' }]) {
        const h = claudeWorker('drift-with-set-answer');
        await lockdownOf(h.start(resume));
        expect(h.calls.killed).toBeGreaterThan(0);
        expect(h.calls.deadAtReject).toBe(true);
        expect(h.methods()).not.toContain('session/prompt');
      }
    },
  );

  it('effort is re-applied after load (effort-reset-on-load)', async () => {
    const h = claudeWorker('effort-reset-on-load');
    await h.start({ resumeSessionId: 'sess-old', effort: 'high' });
    // The load answer claims `high` already; the effort is set anyway, since it came back at `low`.
    const sets = h.lines().filter((l) => l.method === 'session/set_config_option');
    expect(sets.map((l) => l.params)).toEqual([
      FORCE_DEFAULT('sess-old'),
      { sessionId: 'sess-old', configId: 'effort', value: 'high' },
    ]);
    await h.adapter.close();
  });

  it('load-replays-auto loads cleanly: replayed modes are ignored, the forced set decides', async () => {
    const h = claudeWorker('load-replays-auto');
    await expect(h.start({ resumeSessionId: 'sess-old', model: 'sonnet' })).resolves.toEqual({
      sessionId: 'sess-old',
      model: 'sonnet',
    });
    await expect(h.adapter.prompt(BRIEF)).resolves.toMatchObject({ stopReason: 'end_turn' });
    await h.adapter.close();
    expect(h.calls.killed).toBe(0);
  });

  it.each([
    ['model', { model: 'sonnet' }],
    ['effort', { effort: 'high' }],
  ])(
    'a non-default mode update during the %s call is a violation',
    { timeout: SPAWN_TIMEOUT_MS },
    async (_, patch) => {
      for (const scenario of ['drift-mid-turn', 'drift-in-config-answer']) {
        const h = claudeWorker(scenario);
        await lockdownOf(h.start(patch));
        expect(h.calls.killed).toBeGreaterThan(0);
        expect(h.calls.deadAtReject).toBe(true);
        expect(h.methods()).not.toContain('session/prompt');
      }
    },
  );

  it('session/set_mode is never sent', { timeout: SPAWN_TIMEOUT_MS }, async () => {
    for (const scenario of [
      'start-auto',
      'late-default-update',
      'drift-mid-turn',
      'exit-plan-permission',
      'load-replays-auto',
      'drift-with-set-answer',
      ...FAIL_CLOSED,
    ]) {
      const h = claudeWorker(scenario);
      await h.start({ resumeSessionId: 'sess-old' }).catch(() => undefined);
      await h.adapter.close();
      expect(h.methods()).not.toContain('session/set_mode');
    }
  });
});
