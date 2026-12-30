import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Inbox } from '../../../src/broker/inbox.ts';
import { silentLogger } from '../../../src/broker/log.ts';
import { Notifier, Questions } from '../../../src/broker/questions.ts';
import { BusService, WORKER_NOT_RUNNING } from '../../../src/broker/service.ts';
import { DM_TARGET, Store, type OutboxRecord } from '../../../src/broker/store.ts';
import { ACTOR, TaskStore, type NewTask, type TaskRecord } from '../../../src/broker/task-store.ts';
import { TaskAttempts } from '../../../src/broker/task-attempts.ts';
import { TASK_SLACK, TaskSlack } from '../../../src/broker/task-slack.ts';
import { TaskInbox } from '../../../src/broker/task-inbox.ts';
import { TaskService } from '../../../src/broker/tasks.ts';
import { WORKER_KEY_NAME, WORKER_SESSION_NAME } from '../../../src/broker/workers/acp-adapter.ts';
import { WorkerExecutableError } from '../../../src/broker/workers/factory.ts';
import { ManagedPolicyError } from '../../../src/broker/workers/managed-policy.ts';
import { WorkerRepos } from '../../../src/broker/workers/repos.ts';
import {
  WorkerRunStore,
  type WorkerRunRecord,
  type WorkerRunState,
} from '../../../src/broker/workers/run-store.ts';
import { WorkerSupervisor, type SpawnRefusal } from '../../../src/broker/workers/supervisor.ts';
import {
  WORKER_CAPS,
  WORKER_LIMITS,
  WorkerFailure,
  type WorkerInput,
} from '../../../src/broker/workers/types.ts';
import type { BrokerConfig } from '../../../src/shared/config.ts';
import { FakeAdapter, type FakeScript } from './fake-adapter.ts';
import { TOKENS, USER_ID } from '../fakes.ts';

// #177 Task 4a: the worker supervisor's spawn, caps, first turn, cancel and run ends.

const REPO = 'C:\\repos\\example';
const OTHER = 'C:\\repos\\other';
const THIRD = 'C:\\repos\\third';
const BRIDGE = 'C:\\repos\\agent-bus\\src\\cli\\mcp-bridge.ts';
const ADAPTER_TEXT = 'adapter says C:\\Users\\someone\\secret.txt';

const CONFIG: BrokerConfig = {
  port: 4123,
  dataDir: 'C:\\data',
  tokens: { claude: TOKENS.claude, codex: TOKENS.codex },
  slack: { botToken: 'xoxb-test-bot', appToken: 'xapp-test-app', userId: USER_ID },
};

let store: Store;
let service: BusService;
let tasks: TaskService;
let taskSlack: TaskSlack;
let records: TaskStore;
let runs: WorkerRunStore;
let notifier: Notifier;
let questions: Questions;
let taskInbox: TaskInbox;
let deps: ConstructorParameters<typeof WorkerSupervisor>[0];
let supervisor: WorkerSupervisor;
const reactions = vi.fn<(channel: string, ts: string, name: string) => void>();
let now: Date;
let creator: string;
let creatorKey: string;
let scripts: FakeScript[];
let adapters: FakeAdapter[];
const checkPolicy = vi.fn<() => Promise<void>>();
/** Where a repo root resolves now, when a test swaps it (default: itself). */
const resolved = new Map<string, string>();
const logs = vi.fn();

beforeEach(() => {
  now = new Date('2026-12-17T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  notifier = new Notifier();
  questions = new Questions({
    store,
    queue: { kick: () => undefined },
    notifier,
    editor: { update: () => undefined },
    humanUserId: USER_ID,
    log: silentLogger,
    now: () => now,
  });
  taskInbox = new TaskInbox(store, () => now);
  reactions.mockReset();
  const inbox = new Inbox({
    store,
    queue: { kick: () => undefined },
    humanUserId: USER_ID,
    reactions: { add: reactions },
    questions,
    notifier,
    taskInbox,
    now: () => now,
  });
  taskSlack = new TaskSlack({
    store,
    service,
    queue: { kick: () => undefined },
    editor: { update: () => undefined },
    humanUserId: USER_ID,
    log: silentLogger,
    now: () => now,
  });
  tasks = new TaskService(
    store,
    service,
    () => now,
    taskSlack,
    (id) => notifier.notify(id),
  );
  records = new TaskStore(store, () => now);
  runs = new WorkerRunStore(store, () => now);
  const made = service.register({ platform: 'codex', purpose: 'Planning', project: 'agent-bus' });
  creator = made.session.id;
  creatorKey = made.key;
  scripts = [];
  adapters = [];
  checkPolicy.mockReset().mockResolvedValue(undefined);
  logs.mockClear();
  resolved.clear();
  deps = {
    store,
    runs,
    tasks,
    taskSlack,
    service,
    repos: new WorkerRepos([
      { root: REPO, project: 'agent-bus' },
      { root: OTHER, project: 'other' },
      { root: THIRD, project: 'third' },
    ]),
    config: CONFIG,
    checkPolicy,
    factory: async () => {
      const adapter = new FakeAdapter(scripts.shift() ?? {});
      adapters.push(adapter);
      return adapter;
    },
    now: () => now,
    bridgeEntry: BRIDGE,
    port: CONFIG.port,
    log: logs,
    inbox,
    taskInbox,
    notifier,
    questions,
    realpath: (p: string) => resolved.get(p) ?? p,
  };
  supervisor = new WorkerSupervisor(deps);
});

afterEach(async () => {
  await supervisor.stopAll();
  store.close();
});

/** A pending pool task for claude in `project`. */
function newTask(overrides: Partial<NewTask> = {}): TaskRecord {
  const made = records.insertTask({
    createdBy: creator,
    title: 'Read the code',
    brief: 'Read src/broker and report.',
    targetSession: null,
    targetPlatform: 'claude',
    targetProject: 'agent-bus',
    approvalExpiresAt: new Date(now.getTime() + 8 * 60 * 60_000),
    ...overrides,
  });
  taskSlack.created(made);
  return records.getTask(made.id) as TaskRecord;
}

function approved(task: TaskRecord): TaskRecord {
  const after = records.decideApproval(task.id, 'approved', ACTOR.nick);
  if (!after) throw new Error('approval failed');
  return after;
}

/** A run recorded straight in the store (no process), moved through `path`. */
function storedRun(repoRoot: string, path: WorkerRunState[] = []): WorkerRunRecord {
  const task = newTask({ targetProject: 'other' });
  const { session } = service.registerWorker({
    platform: 'claude',
    project: 'other',
    taskId: task.id,
  });
  let run = runs.insert({
    taskId: task.id,
    sessionId: session.id,
    platform: 'claude',
    mode: 'read_only',
    repoRoot,
  });
  for (const to of path) {
    const patch = to === 'hibernated' ? { hibernateExpiresAt: new Date(now.getTime() + 1) } : {};
    const moved = runs.move(run.id, run.state, to, patch);
    if (!moved) throw new Error(`move to ${to} failed`);
    run = moved;
  }
  return run;
}

const END = { stopReason: 'end_turn', text: 'done', truncated: false } as const;

function cancelByCreator(taskId: string): void {
  tasks.updateTask({
    platform: 'codex',
    session: creator,
    key: creatorKey,
    task: taskId,
    state: 'canceled',
  });
}

function keyRevoked(sessionId: string): boolean {
  const row = store.db
    .prepare(
      "SELECT COUNT(*) AS n FROM events WHERE kind = 'session.key_revoked' AND session_id = ?",
    )
    .get(sessionId) as { n: number };
  return Number(row.n) > 0;
}

function eventKinds(): string[] {
  const rows = store.db.prepare('SELECT kind FROM events ORDER BY id').all() as { kind: string }[];
  return rows.map((row) => row.kind);
}

function everything(): string {
  const events = store.db.prepare('SELECT data FROM events').all() as { data: string }[];
  const task = store.db.prepare('SELECT status_message, result FROM tasks').all();
  const run = store.db.prepare('SELECT last_error FROM worker_runs').all();
  return JSON.stringify([events, task, run]);
}

function threadLines(task: TaskRecord): string[] {
  return (
    store.db
      .prepare('SELECT text FROM outbox WHERE reply_to = ? ORDER BY id')
      .all(task.threadPostId) as { text: string }[]
  ).map((row) => row.text);
}

async function settled(runId: string, state: WorkerRunState): Promise<WorkerRunRecord> {
  await vi.waitFor(() => expect(runs.get(runId)?.state).toBe(state));
  return runs.get(runId) as WorkerRunRecord;
}

describe('canSpawn', () => {
  it('returns each SpawnRefusal in turn, and undefined for an eligible task', () => {
    const refusals: [SpawnRefusal, () => TaskRecord][] = [
      ['not_verified', () => newTask({ targetPlatform: 'copilot' })],
      ['not_pool', () => newTask({ targetSession: creator })],
      ['no_repo', () => newTask({ targetProject: 'nowhere' })],
      ['not_pending', () => approved(newTask())],
    ];
    for (const [refusal, make] of refusals) expect(supervisor.canSpawn(make())).toBe(refusal);
    expect(supervisor.canSpawn(newTask())).toBeUndefined();
  });

  it('refuses a busy repo', () => {
    storedRun(REPO, ['running']);
    expect(supervisor.canSpawn(newTask())).toBe('repo_busy');
    expect(supervisor.canSpawn(newTask({ targetProject: 'third' }))).toBeUndefined();
  });

  it('refuses a third active run', () => {
    storedRun(OTHER);
    storedRun(THIRD, ['running', 'hibernating']);
    expect(supervisor.canSpawn(newTask())).toBe('global_cap');
  });

  it('refuses a seventh start within the hour', () => {
    for (let i = 0; i < WORKER_CAPS.startsPerHour; i++) storedRun(OTHER, ['failed']);
    expect(supervisor.canSpawn(newTask())).toBe('hourly_cap');
    now = new Date(now.getTime() + 60 * 60_000 + 1);
    expect(supervisor.canSpawn(newTask())).toBeUndefined();
  });

  it("a hibernated run doesn't count toward the caps", () => {
    storedRun(REPO, ['running', 'hibernating', 'hibernated']);
    storedRun(OTHER, ['running', 'hibernating', 'hibernated']);
    expect(supervisor.canSpawn(newTask())).toBeUndefined();
  });

  it('a resume counts toward startsPerHour', () => {
    for (let i = 0; i < WORKER_CAPS.startsPerHour - 2; i++) storedRun(OTHER, ['failed']);
    const run = storedRun(OTHER, ['running', 'hibernating', 'hibernated']);
    expect(supervisor.canSpawn(newTask())).toBeUndefined();
    expect(runs.move(run.id, 'hibernated', 'resuming')).toBeDefined();
    runs.move(run.id, 'resuming', 'hibernated', {
      hibernateExpiresAt: new Date(now.getTime() + 1),
    });
    expect(supervisor.canSpawn(newTask())).toBe('hourly_cap');
  });
});

describe('spawn', () => {
  it('starts the adapter read-only in the repo with the worker identity', async () => {
    const task = approved(newTask({ model: 'opus', effort: 'high' }));
    const { runId } = supervisor.spawn(task);
    const run = await settled(runId, 'completed');
    const [adapter] = adapters;
    const options = adapter?.startOptions;
    expect(options?.mode).toBe('read_only');
    expect(options?.cwd).toBe(REPO);
    expect(options?.model).toBe('opus');
    expect(options?.effort).toBe('high');
    expect(options?.ownToken).toBe(TOKENS.claude);
    const env = new Map(options?.mcpServers[0]?.env.map((entry) => [entry.name, entry.value]));
    expect(env.get(WORKER_SESSION_NAME)).toBe(run.sessionId);
    const key = env.get(WORKER_KEY_NAME) ?? '';
    expect(key).toMatch(/^abk_/);
    expect(options?.secrets).toEqual(
      expect.arrayContaining([key, TOKENS.claude, TOKENS.codex, 'xoxb-test-bot', 'xapp-test-app']),
    );
    expect(options?.mcpServers[0]?.args).toEqual([BRIDGE, 'claude']);
    expect(adapter?.briefs).toEqual([
      { taskId: task.id, fromSession: creator, title: task.title, brief: task.brief },
    ]);
    expect(runs.cliSessionId(runId)).toBe('cli-session-1');
    expect(run.repoRoot).toBe(REPO);
    expect(run.mode).toBe('read_only');
  });

  it("a spawned worker's attempt has the model its app reports (#273)", async () => {
    scripts.push({ start: { sessionId: 'cli-session-1', model: 'opus-x' }, prompt: 'hang' });
    const task = approved(newTask({ model: 'opus', effort: 'high' }));
    const run = await settled(supervisor.spawn(task).runId, 'running');
    expect(new TaskAttempts(store).since(new Date(0), 10)).toEqual([
      expect.objectContaining({
        taskId: task.id,
        sessionId: run.sessionId,
        model: 'opus-x',
        effort: 'high',
        settingsSource: 'worker',
      }),
    ]);
  });

  it.each(['Opus X <!channel>', `sk-${'a'.repeat(24)}`])(
    "a reported model that isn't a model name is left null: %s",
    async (model) => {
      scripts.push({ start: { sessionId: 'cli-session-1', model }, prompt: 'hang' });
      const { runId } = supervisor.spawn(approved(newTask({ model: 'opus' })));
      await settled(runId, 'running');
      expect(new TaskAttempts(store).since(new Date(0), 10)).toEqual([
        expect.objectContaining({ model: null, effort: null, settingsSource: null }),
      ]);
    },
  );

  it('claims the task for the worker session and approves nothing itself', async () => {
    scripts.push({ prompt: 'hang' });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    const run = await settled(runId, 'running');
    const after = records.getTask(task.id);
    expect(after?.state).toBe('working');
    expect(after?.holder).toBe(run.sessionId);
  });

  it("refuses a task that isn't approved, or that a cap blocks", () => {
    const pending = newTask();
    expect(() => supervisor.spawn(pending)).toThrow(/not_pending/);
    storedRun(REPO, ['running']);
    const capped = approved(newTask());
    expect(() => supervisor.spawn(capped)).toThrow(/repo_busy/);
    for (const task of [pending, capped]) {
      expect(runs.forTask(task.id)).toEqual([]);
      expect(records.getTask(task.id)?.state).toBe('submitted');
      expect(records.getTask(task.id)?.holder).toBeNull();
    }
    expect(records.getTask(pending.id)?.approval).toBe('pending');
    expect(adapters).toEqual([]);
  });

  it('a start that fails moves the run to failed and the task to failed with the reason, never adapter text', async () => {
    scripts.push({ start: new WorkerFailure('timeout', ADAPTER_TEXT) });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    const run = await settled(runId, 'failed');
    expect(run.lastError).toBe('worker start failed: timeout');
    const after = records.getTask(task.id);
    expect(after?.state).toBe('failed');
    expect(after?.statusMessage).toBe('worker start failed: timeout');
    expect(adapters[0]?.closed).toBe(true);
    expect(everything()).not.toContain('secret.txt');
  });

  it.each([
    ['policy_present', 'managed policy present'],
    ['policy_unreadable', 'managed policy unreadable'],
    ['env_forced', 'worker start refused'],
    [undefined, 'worker start refused'],
  ] as const)('records a refused start (%s) as %s without details', async (refusal, reason) => {
    scripts.push({ start: new WorkerFailure('refused', ADAPTER_TEXT, refusal) });
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'failed');
    expect(run.lastError).toBe(reason);
    expect(records.getTask(task.id)?.statusMessage).toBe(reason);
    expect(threadLines(task).join('\n')).toContain(reason);
    expect(JSON.stringify([everything(), threadLines(task), logs.mock.calls])).not.toContain(
      'secret.txt',
    );
  });

  it.each([
    ['no cause', undefined, 'worker executable unavailable'],
    ['its cause', 'version_timed_out', 'worker executable unavailable (version_timed_out)'],
  ] as const)(
    'records a WorkerExecutableError from factory with %s, without details',
    async (_name, code, reason) => {
      const factoryError = new WorkerExecutableError(
        `C:\\Users\\nick\\claude.ps1 ${ADAPTER_TEXT}`,
        code,
      );
      const local = new WorkerSupervisor({
        ...deps,
        factory: () => Promise.reject(factoryError),
      });
      try {
        const task = approved(newTask());
        const run = await settled(local.spawn(task).runId, 'failed');
        expect(run.lastError).toBe(reason);
        expect(records.getTask(task.id)?.statusMessage).toBe(reason);
        expect(threadLines(task).join('\n')).toContain(reason);
        const persisted = JSON.stringify([everything(), threadLines(task), logs.mock.calls]);
        expect(persisted).not.toContain('managed policy unreadable');
        expect(persisted).not.toContain('claude.ps1');
        expect(persisted).not.toContain('secret.txt');
      } finally {
        await local.stopAll();
      }
    },
  );

  it('a spawn whose first prompt fails goes to failed, never hibernated', async () => {
    scripts.push({ prompt: new WorkerFailure('exited', ADAPTER_TEXT) });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    const run = await settled(runId, 'failed');
    expect(run.lastError).toBe('worker failed: exited');
    expect(records.getTask(task.id)?.state).toBe('failed');
    expect(eventKinds()).not.toContain('worker.hibernated');
    expect(everything()).not.toContain('secret.txt');
  });

  it('a turn that stops for another reason fails the run and task with the reason', async () => {
    scripts.push({ prompt: { stopReason: 'max_tokens', text: ADAPTER_TEXT, truncated: false } });
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'failed');
    expect(run.lastError).toBe('worker stopped: max_tokens');
    expect(records.getTask(task.id)?.statusMessage).toBe('worker stopped: max_tokens');
    expect(everything()).not.toContain('secret.txt');
  });
  it('a spawn rolled back with its click transaction starts no worker', async () => {
    const task = newTask();
    expect(() =>
      store.transaction(() => {
        supervisor.spawn(approved(task));
        throw new Error('click failed');
      }),
    ).toThrow('click failed');
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(adapters).toEqual([]);
    expect(runs.forTask(task.id)).toEqual([]);
    expect(records.getTask(task.id)?.approval).toBe('pending');
  });
});

describe('preflight', () => {
  it.each([
    ['present', 'managed policy present'],
    ['unreadable', 'managed policy unreadable'],
  ] as const)('returns %s detail only for the click and audits %s', async (kind, reason) => {
    const task = newTask();
    checkPolicy.mockRejectedValueOnce(new ManagedPolicyError(kind, ADAPTER_TEXT));
    expect(await supervisor.preflight(task)).toEqual({
      kind: 'managed_policy',
      refused: ADAPTER_TEXT,
    });
    expect(checkPolicy).toHaveBeenCalledExactlyOnceWith('claude');
    expect(store.latestEventOfKind('worker.spawn_refused')?.data).toEqual({
      taskId: task.id,
      reason,
    });
    expect(JSON.stringify(logs.mock.calls)).toContain(reason);
    expect(JSON.stringify([everything(), threadLines(task), logs.mock.calls])).not.toContain(
      'secret.txt',
    );
    expect(records.getTask(task.id)?.approval).toBe('pending');
    expect(runs.forTask(task.id)).toEqual([]);
  });

  it('audits executable resolution failures separately from managed policy without local paths', async () => {
    const task = newTask();
    const detail = `C:\\Users\\nick\\claude.ps1 ${ADAPTER_TEXT}`;
    checkPolicy.mockRejectedValueOnce(new WorkerExecutableError(detail));
    expect(await supervisor.preflight(task)).toEqual({
      kind: 'worker_executable',
      refused: detail,
    });
    expect(checkPolicy).toHaveBeenCalledExactlyOnceWith('claude');
    expect(store.latestEventOfKind('worker.spawn_refused')?.data).toEqual({
      taskId: task.id,
      reason: 'worker executable unavailable',
    });
    expect(JSON.stringify(logs.mock.calls)).toContain('worker executable unavailable');
    const persisted = JSON.stringify([everything(), threadLines(task), logs.mock.calls]);
    expect(persisted).not.toContain('managed policy unreadable');
    expect(persisted).not.toContain('claude.ps1');
    expect(persisted).not.toContain('secret.txt');
    expect(records.getTask(task.id)?.approval).toBe('pending');
    expect(runs.forTask(task.id)).toEqual([]);
  });

  it.each([
    [
      new ManagedPolicyError('unreadable', ADAPTER_TEXT, 'reader_timed_out'),
      'managed policy unreadable',
      'reader_timed_out',
    ],
    [
      new WorkerExecutableError(ADAPTER_TEXT, 'version_timed_out'),
      'worker executable unavailable',
      'version_timed_out',
    ],
  ])('records the cause code of a refusal (#480): %s', async (error, reason, cause) => {
    const task = newTask();
    checkPolicy.mockRejectedValueOnce(error);
    expect(await supervisor.preflight(task)).toHaveProperty('refused', ADAPTER_TEXT);
    const data = { taskId: task.id, reason, cause };
    expect(store.latestEventOfKind('worker.spawn_refused')?.data).toEqual(data);
    expect(logs).toHaveBeenCalledWith('warn', 'worker spawn refused', data);
    expect(JSON.stringify([everything(), logs.mock.calls])).not.toContain('secret.txt');
  });

  it('returns undefined with no policy and records no refusal', async () => {
    expect(await supervisor.preflight(newTask())).toBeUndefined();
    expect(eventKinds()).not.toContain('worker.spawn_refused');
  });

  it('fails closed on an unexpected check failure without returning its detail', async () => {
    checkPolicy.mockRejectedValueOnce(new Error(ADAPTER_TEXT));
    expect(await supervisor.preflight(newTask())).toEqual({
      kind: 'managed_policy',
      refused: 'managed policy unreadable',
    });
    expect(JSON.stringify([everything(), logs.mock.calls])).not.toContain('secret.txt');
  });

  it('leaves an unverified target for the synchronous admission check to refuse', async () => {
    const task = newTask({ targetPlatform: 'codex' });
    expect(await supervisor.preflight(task)).toBeUndefined();
    expect(supervisor.canSpawn(task)).toBe('not_verified');
    expect(checkPolicy).not.toHaveBeenCalled();
  });
});

describe('cancel and the end of a run', () => {
  it('cancelForTask during starting abandons the start: tree closed, run canceled, key revoked', async () => {
    scripts.push({ start: 'hang' });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await vi.waitFor(() => expect(adapters[0]?.calls).toEqual(['start']));
    await supervisor.cancelForTask(task.id, 'canceled by Nick');
    const run = await settled(runId, 'canceled');
    expect(adapters[0]?.calls).toEqual(['start', 'close']);
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(runs.cliSessionId(runId)).toBeUndefined();
    // The abandoned start's rejection changes nothing, and no prompt follows.
    await new Promise((resolve) => setImmediate(resolve));
    expect(runs.get(runId)?.state).toBe('canceled');
    expect(adapters[0]?.briefs).toEqual([]);
  });

  it('cancelForTask during running cancels the turn then closes', async () => {
    scripts.push({ prompt: 'hang' });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await settled(runId, 'running');
    await vi.waitFor(() => expect(adapters[0]?.calls).toEqual(['start', 'prompt']));
    await supervisor.cancelForTask(task.id, 'canceled by Nick');
    const run = await settled(runId, 'canceled');
    expect(adapters[0]?.calls).toEqual(['start', 'prompt', 'cancel', 'close']);
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(records.getTask(task.id)?.statusMessage).toBe('canceled by Nick');
  });

  it('every final state revokes the key', async () => {
    // completed: the worker records its own result in its turn, as itself.
    scripts.push({
      onPrompt: () => {
        const env = new Map(
          adapters[0]?.startOptions?.mcpServers[0]?.env.map((e) => [e.name, e.value]),
        );
        const args = {
          platform: 'claude' as const,
          session: env.get(WORKER_SESSION_NAME) ?? '',
          key: env.get(WORKER_KEY_NAME),
          task: completedTask.id,
        };
        expect(() => tasks.updateTask({ ...args, note: 'cli-session-1' })).toThrow('sensitive');
        const resultCases = [
          { text: TOKENS.claude, links: [] },
          { text: 'done', links: ['https://example.com/cli-session-1'] },
        ];
        for (const result of resultCases) {
          expect(() => tasks.updateTask({ ...args, state: 'completed', result })).toThrow(
            'sensitive',
          );
        }
        tasks.updateTask({ ...args, state: 'completed', result: { text: 'All read.', links: [] } });
      },
    });
    const completedTask = approved(newTask());
    const completed = supervisor.spawn(completedTask).runId;
    const done = await settled(completed, 'completed');
    expect(records.getTask(completedTask.id)?.result).toEqual({ text: 'All read.', links: [] });
    expect(keyRevoked(done.sessionId)).toBe(true);
    expect(threadLines(completedTask).join(' ')).toContain(
      `node scripts/resume-worker.ts ${completedTask.id}`,
    );
    expect(threadLines(completedTask).join(' ')).not.toContain('cli-session-1');

    scripts.push({ start: new WorkerFailure('protocol', 'bad frame') });
    const failed = await settled(supervisor.spawn(approved(newTask())).runId, 'failed');
    expect(keyRevoked(failed.sessionId)).toBe(true);

    scripts.push({ prompt: 'hang' });
    const canceledTask = approved(newTask());
    const canceledId = supervisor.spawn(canceledTask).runId;
    await settled(canceledId, 'running');
    await supervisor.cancelForTask(canceledTask.id, 'canceled by Nick');
    expect(keyRevoked((await settled(canceledId, 'canceled')).sessionId)).toBe(true);
    expect(eventKinds().filter((kind) => kind === 'worker.usage')).toHaveLength(3);
  });

  it('an end_turn completes a still-working task with bounded text and valid https links', async () => {
    const special = ['https://example.com/wiki/Foo_(bar)', 'https://[2001:db8::1]/a'];
    const links = [
      ...special,
      ...Array.from({ length: 22 }, (_, index) => `https://example.com/${index}`),
    ];
    const text =
      `http://example.com/no https://user:pass@example.com/no [label](${special[0]}) ${special[1]}. ${links.slice(2).join(' ')} ` +
      '&'.repeat(WORKER_LIMITS.maxResultChars);
    scripts.push({ prompt: { ...END, text } });
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'completed');
    const after = records.getTask(task.id);
    expect(after?.state).toBe('completed');
    expect(after?.result).toEqual({
      text: text.slice(0, WORKER_LIMITS.maxResultChars),
      links: links.slice(0, 20),
    });
    expect(after?.statusMessage).toContain('broker');
    const line = threadLines(task).find((line) => line.startsWith(':white_check_mark:'));
    expect(line?.length).toBeLessThan(40_000);
    expect(line).toContain(`node scripts/resume-worker.ts ${task.id}`);
    expect(line).toContain('recorded by the broker');
    expect(line).not.toContain('cli-session-1');
    expect(keyRevoked(run.sessionId)).toBe(true);
  });

  it.each([true, false])('omits a clipped final URL (adapter truncated: %s)', async (truncated) => {
    const complete = 'https://example.com/complete';
    const partial = 'https://example.com/clip';
    const filler = 'z'.repeat(WORKER_LIMITS.maxResultChars - complete.length - partial.length - 2);
    const clipped = `${complete} ${filler} ${partial}`;
    scripts.push({ prompt: { ...END, text: truncated ? clipped : clipped + 'ped', truncated } });
    const task = approved(newTask());
    await settled(supervisor.spawn(task).runId, 'completed');
    expect(records.getTask(task.id)?.result).toEqual({ text: clipped, links: [complete] });
  });

  it('refuses sensitive worker result text and does not mirror sensitive milestone titles', async () => {
    scripts.push({
      onPrompt: (_brief, update) => {
        update({ kind: 'denied', title: 'cli-session-1' });
        update({ kind: 'tool', title: TOKENS.claude, status: 'completed' });
      },
      prompt: { ...END, text: 'cli-session-1' },
    });
    const task = approved(newTask());
    await settled(supervisor.spawn(task).runId, 'failed');
    expect(records.getTask(task.id)?.statusMessage).toBe('worker result contained sensitive data');
    expect(everything()).not.toContain('cli-session-1');
    expect(threadLines(task).join(' ')).not.toContain('cli-session-1');
    expect(threadLines(task).join(' ')).not.toContain(TOKENS.claude);
  });

  it('refuses a fallback result whose normalized link exposes the CLI session ID', async () => {
    scripts.push({
      start: { sessionId: 'example.com' },
      prompt: { ...END, text: 'https://EXAMPLE.COM/path' },
    });
    const task = approved(newTask());
    await settled(supervisor.spawn(task).runId, 'failed');
    expect(records.getTask(task.id)?.result).toBeNull();
    expect(everything()).not.toContain('example.com');
  });

  it('a non-end_turn stop fails with its reason, never the text', async () => {
    scripts.push({ prompt: { stopReason: 'max_tokens', text: ADAPTER_TEXT, truncated: false } });
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'failed');
    expect(run.lastError).toBe('worker stopped: max_tokens');
    expect(records.getTask(task.id)?.statusMessage).toBe('worker stopped: max_tokens');
    expect(everything()).not.toContain(ADAPTER_TEXT);
  });

  it('milestones qualify by kind, are escaped and cut, and rate-limited per task', async () => {
    scripts.push({
      onPrompt: (_brief, update) => {
        update({ kind: 'tool', title: 'pending', status: 'pending' });
        update({ kind: 'tool', title: '<@everyone>' + 'z'.repeat(100), status: 'completed' });
        update({ kind: 'denied', title: 'too soon' });
        now = new Date(now.getTime() + 30_000);
        update({ kind: 'denied', title: 'write' });
      },
    });
    const task = approved(newTask());
    await settled(supervisor.spawn(task).runId, 'completed');
    const lines = threadLines(task).filter((line) => /^:(gear|no_entry):/.test(line));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('&lt;@everyone&gt;');
    expect(lines[0]?.length).toBeLessThan(100);
    expect(lines[1]).toContain('denied:');
    expect(lines[1]).toContain('write');
  });

  it('milestones stop at the thread budget and leave room for completion', async () => {
    scripts.push({
      onPrompt: (_brief, update) => {
        for (let i = 0; i < TASK_SLACK.mirrorPerTask + 5; i++) {
          update({ kind: 'denied', title: 'write' });
          now = new Date(now.getTime() + 30_000);
        }
      },
    });
    const task = approved(newTask());
    await settled(supervisor.spawn(task).runId, 'completed');
    const lines = threadLines(task);
    expect(lines.filter((line) => line.startsWith(':no_entry:'))).toHaveLength(
      TASK_SLACK.mirrorPerTask - TASK_SLACK.reservedForStates - 1,
    );
    expect(lines.join(' ')).toContain('Completed');
    expect(lines.length).toBeLessThanOrEqual(TASK_SLACK.mirrorPerTask);
  });

  it('audits the latest usage exactly once per run without the CLI session ID', async () => {
    scripts.push({
      onPrompt: (_brief, update) => {
        update({ kind: 'usage', used: 1, size: 100 });
        update({ kind: 'usage', used: 2, size: 100 });
        now = new Date(now.getTime() + 1_000);
      },
    });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await settled(runId, 'completed');
    await supervisor.stopAll();
    const rows = store.db.prepare("SELECT data FROM events WHERE kind = 'worker.usage'").all() as {
      data: string;
    }[];
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]?.data ?? '{}')).toEqual({
      runId,
      taskId: task.id,
      platform: 'claude',
      turns: 1,
      used: 2,
      size: 100,
      durationMs: 1000,
    });
    expect(rows[0]?.data).not.toContain('cli-session-1');
  });

  it('tick cancels a run whose task was canceled', async () => {
    scripts.push({ prompt: 'hang' });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await settled(runId, 'running');
    tasks.updateTask({
      platform: 'codex',
      session: creator,
      key: creatorKey,
      task: task.id,
      state: 'canceled',
    });
    supervisor.tick();
    const run = await settled(runId, 'canceled');
    expect(adapters[0]?.closed).toBe(true);
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(records.getTask(task.id)?.state).toBe('canceled');
  });

  it('a task canceled before the tick abandons a deferred start', async () => {
    let release: (value: { sessionId: string }) => void = () => undefined;
    scripts.push({ start: new Promise((resolve) => (release = resolve)) });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await vi.waitFor(() => expect(adapters[0]?.calls).toEqual(['start']));
    cancelByCreator(task.id);
    release({ sessionId: 'cli-session-1' });
    const run = await settled(runId, 'canceled');
    await vi.waitFor(() => expect(adapters[0]?.closed).toBe(true));
    expect(adapters[0]?.briefs).toEqual([]);
    expect(keyRevoked(run.sessionId)).toBe(true);
  });

  it('a task canceled during the turn ends the run canceled, not completed', async () => {
    let release: (value: typeof END) => void = () => undefined;
    scripts.push({ prompt: new Promise((resolve) => (release = resolve)) });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await vi.waitFor(() => expect(adapters[0]?.calls).toEqual(['start', 'prompt']));
    cancelByCreator(task.id);
    release(END);
    const run = await settled(runId, 'canceled');
    await vi.waitFor(() => expect(adapters[0]?.closed).toBe(true));
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(records.getTask(task.id)?.state).toBe('canceled');
  });

  it('the key is revoked and the process closed even when closing the task fails', async () => {
    const close = vi.spyOn(tasks, 'failForWorker').mockImplementation(() => {
      throw new Error('outbox down');
    });
    scripts.push({ start: new WorkerFailure('timeout', ADAPTER_TEXT) });
    const { runId } = supervisor.spawn(approved(newTask()));
    await vi.waitFor(() => expect(adapters[0]?.closed).toBe(true));
    // Not final while its task is open, so the tick finds it and tries again (#329).
    const run = await settled(runId, 'starting');
    expect(keyRevoked(run.sessionId)).toBe(true);
    close.mockRestore();
    supervisor.tick();
    await settled(runId, 'failed');
    expect(records.getTask(run.taskId)?.state).toBe('failed');
  });

  it('a failed run read while canceling still revokes the key and closes the process', async () => {
    scripts.push({ prompt: 'hang' });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    const run = await settled(runId, 'running');
    await vi.waitFor(() => expect(adapters[0]?.calls).toEqual(['start', 'prompt']));
    vi.spyOn(runs, 'get').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    await supervisor.cancelForTask(task.id, 'canceled by Nick');
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(adapters[0]?.calls).toEqual(['start', 'prompt', 'cancel', 'close']);
    // The store recovered: the dead run is final and holds no cap slot.
    expect(runs.get(runId)?.state).toBe('canceled');
    expect(supervisor.canSpawn(newTask())).toBeUndefined();
  });

  it('a run that cannot be read is still cut off, and ended by the tick', async () => {
    scripts.push({ prompt: 'hang' });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    const run = await settled(runId, 'running');
    await vi.waitFor(() => expect(adapters[0]?.calls).toEqual(['start', 'prompt']));
    const read = vi.spyOn(runs, 'get').mockImplementation(() => {
      throw new Error('database is locked');
    });
    await supervisor.cancelForTask(task.id, 'canceled by Nick');
    expect(keyRevoked(run.sessionId)).toBe(true);
    // Its turn may be running: canceled too.
    expect(adapters[0]?.calls).toEqual(['start', 'prompt', 'cancel', 'close']);
    read.mockRestore();
    expect(runs.get(runId)?.state).toBe('running');
    supervisor.tick();
    expect(runs.get(runId)?.state).toBe('canceled');
  });

  it('a failed run read before the start fails the run without starting it', async () => {
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    vi.spyOn(runs, 'get').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    // drive() reads the run after its first await: let it, before the test reads.
    await new Promise((resolve) => setImmediate(resolve));
    const run = await settled(runId, 'failed');
    expect(run.lastError).toBe('worker failed: store error');
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(adapters).toEqual([]);
  });

  it('stopAll waits for a teardown already under way', async () => {
    let releaseClose: () => void = () => undefined;
    scripts.push({ prompt: 'hang', closeWhen: new Promise((resolve) => (releaseClose = resolve)) });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await vi.waitFor(() => expect(adapters[0]?.calls).toEqual(['start', 'prompt']));
    const canceling = supervisor.cancelForTask(task.id, 'canceled by Nick');
    let stopped = false;
    const stopping = supervisor.stopAll().then(() => {
      stopped = true;
    });
    for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    expect(adapters[0]?.calls).toContain('close');
    expect(stopped).toBe(false);
    releaseClose();
    await Promise.all([canceling, stopping]);
    expect(stopped).toBe(true);
    expect(runs.get(runId)?.state).toBe('canceled');
  });

  it('stopAll closes every live adapter', async () => {
    scripts.push({ prompt: 'hang' }, { start: 'hang' });
    const first = supervisor.spawn(approved(newTask())).runId;
    await settled(first, 'running');
    const second = supervisor.spawn(approved(newTask({ targetProject: 'other' }))).runId;
    await vi.waitFor(() => expect(adapters).toHaveLength(2));
    await supervisor.stopAll();
    expect(adapters.every((adapter) => adapter.closed)).toBe(true);
    for (const id of [first, second]) {
      const run = runs.get(id);
      expect(run?.state).toBe('failed');
      expect(run?.lastError).toBe('broker stopped');
      expect(keyRevoked(run?.sessionId ?? '')).toBe(true);
    }
  });
});

// #177 Task 6 (D-P): a worker that asks hibernates at the turn boundary.
describe('hibernation', () => {
  /** The worker's own bus identity, as its bridge stamps it into each call. */
  function asWorker(index = 0): { platform: 'claude'; session: string; key: string | undefined } {
    const env = new Map(
      adapters[index]?.startOptions?.mcpServers[0]?.env.map((e) => [e.name, e.value]),
    );
    return {
      platform: 'claude',
      session: env.get(WORKER_SESSION_NAME) ?? '',
      key: env.get(WORKER_KEY_NAME),
    };
  }

  function ask(who = asWorker()): void {
    service.ask({ ...who, question: 'Which file first?', defaultAnswer: 'Start with service.ts' });
  }

  it("the turn's end moves hibernating to hibernated with a 24 h expiry and no live adapter", async () => {
    let during: WorkerRunState | undefined;
    scripts.push({
      onPrompt: () => {
        ask();
        during = runs.bySession(asWorker().session)?.state;
      },
    });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    const run = await settled(runId, 'hibernated');
    expect(during).toBe('hibernating');
    expect(run).toMatchObject({
      resumeTrigger: 'question',
      hibernatedAt: now.toISOString(),
      hibernateExpiresAt: new Date(now.getTime() + WORKER_CAPS.hibernateTtlMs).toISOString(),
      lastError: null,
      endedAt: null,
    });
    expect(adapters[0]?.calls).toEqual(['start', 'prompt', 'close']);
    // Not the run's end: the key stays for the resume, the task stays held, no usage yet.
    expect(keyRevoked(run.sessionId)).toBe(false);
    expect(records.getTask(task.id)).toMatchObject({ state: 'working', holder: run.sessionId });
    expect(eventKinds()).not.toContain('worker.usage');
    await supervisor.stopAll();
    expect(runs.get(runId)?.state).toBe('hibernated');
    expect(adapters[0]?.calls).toEqual(['start', 'prompt', 'close']);
  });

  it('a failed run read while canceling a hibernating run still clears its resume trigger', async () => {
    scripts.push({ onPrompt: () => ask(), prompt: 'hang' });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await settled(runId, 'hibernating');
    vi.spyOn(runs, 'get').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    await supervisor.cancelForTask(task.id, 'canceled by Nick');
    expect(runs.get(runId)).toMatchObject({ state: 'canceled', resumeTrigger: null });
  });

  it("a worker's update_task input-required hibernates the run", async () => {
    scripts.push({
      onPrompt: (brief) => {
        tasks.updateTask({
          ...asWorker(),
          task: brief.taskId,
          state: 'input-required',
          note: 'Which repo?',
        });
      },
    });
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'hibernated');
    expect(run.resumeTrigger).toBe('input_required');
    expect(records.getTask(task.id)?.state).toBe('input-required');
  });

  it('a second ask_human in the same turn keeps the run hibernating and both questions', async () => {
    const states: (WorkerRunState | undefined)[] = [];
    scripts.push({
      onPrompt: () => {
        for (let i = 0; i < 2; i++) {
          ask();
          states.push(runs.bySession(asWorker().session)?.state);
        }
      },
    });
    const run = await settled(supervisor.spawn(approved(newTask())).runId, 'hibernated');
    expect(states).toEqual(['hibernating', 'hibernating']);
    expect(store.openQuestions(run.sessionId)).toHaveLength(2);
    expect(eventKinds().filter((kind) => kind === 'worker.hibernating')).toHaveLength(1);
  });

  it("a worker's ask_human while starting, resuming or hibernated is refused", () => {
    const paths: WorkerRunState[][] = [
      [],
      ['running', 'hibernating', 'hibernated', 'resuming'],
      ['running', 'hibernating', 'hibernated'],
      ['failed'],
    ];
    for (const path of paths) {
      const task = approved(newTask({ targetProject: 'other' }));
      const { session, key } = service.registerWorker({
        platform: 'claude',
        project: 'other',
        taskId: task.id,
      });
      records.moveTask(task.id, {
        from: 'submitted',
        to: 'working',
        by: session.id,
        holder: session.id,
      });
      const run = runs.insert({
        taskId: task.id,
        sessionId: session.id,
        platform: 'claude',
        mode: 'read_only',
        repoRoot: OTHER,
      });
      let state: WorkerRunState = run.state;
      for (const to of path) {
        const patch =
          to === 'hibernated' ? { hibernateExpiresAt: new Date(now.getTime() + 1) } : {};
        state = runs.move(run.id, state, to, patch)?.state ?? state;
      }
      const who = { platform: 'claude' as const, session: session.id, key };
      expect(() => ask(who)).toThrow(WORKER_NOT_RUNNING);
      expect(() =>
        tasks.updateTask({ ...who, task: task.id, state: 'input-required', note: 'Which repo?' }),
      ).toThrow(WORKER_NOT_RUNNING);
      expect(store.openQuestions(session.id)).toEqual([]);
      expect(runs.get(run.id)?.state).toBe(state);
      expect(records.getTask(task.id)?.state).toBe('working');
    }
  });

  it('a worker that completes its task after asking ends completed', async () => {
    let during: WorkerRunState | undefined;
    scripts.push({
      onPrompt: (brief) => {
        ask();
        during = runs.bySession(asWorker().session)?.state;
        tasks.updateTask({
          ...asWorker(),
          task: brief.taskId,
          state: 'completed',
          result: { text: 'All read.', links: [] },
        });
      },
    });
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'completed');
    expect(during).toBe('hibernating');
    expect(records.getTask(task.id)?.result).toEqual({ text: 'All read.', links: [] });
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(adapters[0]?.closed).toBe(true);
  });

  it('a turn that ends with the task completed after asking still completes', async () => {
    scripts.push({
      onPrompt: (brief) => {
        const args = { ...asWorker(), task: brief.taskId };
        tasks.updateTask({ ...args, state: 'input-required', note: 'Which repo?' });
        tasks.updateTask({ ...args, state: 'working' });
        tasks.updateTask({ ...args, state: 'completed', result: { text: 'Done.', links: [] } });
      },
    });
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'completed');
    expect(run.resumeTrigger).toBeNull();
    expect(run.hibernateExpiresAt).toBeNull();
    expect(records.getTask(task.id)?.state).toBe('completed');
  });

  it('a cancel during the hibernation close ends the run canceled with its key revoked', async () => {
    let releaseClose: () => void = () => undefined;
    scripts.push({
      onPrompt: () => ask(),
      closeWhen: new Promise((resolve) => (releaseClose = resolve)),
    });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await vi.waitFor(() => expect(adapters[0]?.closed).toBe(true));
    cancelByCreator(task.id);
    releaseClose();
    expect(keyRevoked((await settled(runId, 'canceled')).sessionId)).toBe(true);
  });

  it('a hibernation records a forced exit code, and fails when the exit is not seen', async () => {
    scripts.push({ onPrompt: () => ask(), exitCode: 1 });
    const forced = await settled(supervisor.spawn(approved(newTask())).runId, 'hibernated');
    expect(forced.lastError).toBe('1');

    scripts.push({ onPrompt: () => ask(asWorker(1)), exitCode: null });
    const task = approved(newTask({ targetProject: 'other' }));
    const lost = await settled(supervisor.spawn(task).runId, 'failed');
    expect(lost.lastError).toBe('worker close failed');
    expect(keyRevoked(lost.sessionId)).toBe(true);
    expect(records.getTask(task.id)?.state).toBe('failed');
  });
});

// #177 Task 7a: a hibernated worker resumes its exact CLI session when input arrives.
describe('resume', () => {
  const ANSWER = 'Start with tasks.ts';

  /** The worker's bus identity as adapter `index` was started with it. */
  function asWorker(index = 0): { platform: 'claude'; session: string; key: string | undefined } {
    const env = new Map(
      adapters[index]?.startOptions?.mcpServers[0]?.env.map((e) => [e.name, e.value]),
    );
    return {
      platform: 'claude',
      session: env.get(WORKER_SESSION_NAME) ?? '',
      key: env.get(WORKER_KEY_NAME),
    };
  }

  function ask(index = 0): void {
    service.ask({
      ...asWorker(index),
      question: 'Which file first?',
      defaultAnswer: 'Start with service.ts',
    });
  }

  function answer(sessionId: string, text = ANSWER): void {
    const [question] = store.openQuestions(sessionId);
    if (!question) throw new Error('no open question');
    questions.closeWithAnswer(question, text, 'reply');
    questions.afterClose(question.id);
  }

  /** A failure notice that points to Nick's answer, which the worker never used (#306). */
  function unusedAnswer(reason: string, sessionId: string): string {
    const [row] = store.db
      .prepare("SELECT id FROM questions WHERE session_id = ? AND state = 'answered'")
      .all(sessionId) as { id: string }[];
    return `${reason}; the worker never finished a turn with Nick's answer to ${row?.id ?? 'none'}`;
  }

  function sendAsCreator(taskId: string, body: string): void {
    tasks.sendMessage({ platform: 'codex', session: creator, key: creatorKey, task: taskId, body });
  }

  /** A run that asked in its first turn and is now `hibernated`, with no live process. */
  async function hibernated(
    first: FakeScript = {},
    second: FakeScript = {},
  ): Promise<{ task: TaskRecord; run: WorkerRunRecord }> {
    scripts.push({ onPrompt: () => ask(adapters.length - 1), ...first }, second);
    const task = approved(newTask());
    const run = await settled(supervisor.spawn(task).runId, 'hibernated');
    return { task, run };
  }

  function count(kind: string): number {
    return eventKinds().filter((k) => k === kind).length;
  }

  it("Nick's answer resumes the exact session with the answer framed as verified-human", async () => {
    const keys: { old?: string; new?: number } = {};
    const { task, run } = await hibernated(
      {},
      {
        onResume: () => {
          try {
            tasks.listTasks(asWorker(0));
            keys.old = 'accepted';
          } catch {
            keys.old = 'refused';
          }
          keys.new = tasks.listTasks(asWorker(1)).length;
        },
      },
    );
    const oldKey = asWorker(0).key;
    answer(run.sessionId);
    await vi.waitFor(() => expect(adapters[1]?.resumes).toHaveLength(1));
    expect(adapters[1]?.startOptions).toMatchObject({
      resumeSessionId: 'cli-session-1',
      mode: 'read_only',
      cwd: REPO,
    });
    expect(adapters[1]?.resumes[0]).toEqual([
      { from: 'verified-human', kind: 'answer', text: ANSWER },
    ]);
    // The same bus session; its key is reissued for the new bridge and the old one ends.
    const resumed = asWorker(1);
    expect(resumed.session).toBe(run.sessionId);
    expect(resumed.key).not.toBe(oldKey);
    expect(adapters[1]?.startOptions?.secrets).toContain(resumed.key);
    // During the resumed turn, only the new key works.
    expect(keys).toEqual({ old: 'refused', new: 1 });
    await settled(run.id, 'completed');
    expect(adapters[1]?.calls).toEqual(['start', 'resume', 'close']);
    expect(records.getTask(task.id)?.state).toBe('completed');
    expect(store.undeliveredOutcomes(run.sessionId)).toEqual([]);
    expect(everything()).not.toContain('cli-session-1');
  });

  it('an expired question resumes with the expired input', async () => {
    const { run } = await hibernated();
    now = new Date(now.getTime() + 2 * 24 * 60 * 60_000);
    questions.tick();
    await vi.waitFor(() => expect(adapters[1]?.resumes).toHaveLength(1));
    expect(adapters[1]?.resumes[0]).toEqual([
      { from: 'verified-human', kind: 'expired', text: 'Which file first?' },
    ]);
    await settled(run.id, 'completed');
  });

  it('a thread reply resumes', async () => {
    const { task, run } = await hibernated();
    // Nick's reply in the session's thread, then one in the task's, as Inbox routes them.
    store.addToInbox({
      sessionId: run.sessionId,
      slackUser: USER_ID,
      body: 'Read the tests too',
      slackChannelId: 'C1',
      slackTs: '1.1',
    });
    const reply = records.addTaskMessage({
      taskId: task.id,
      sender: 'human',
      slackUser: USER_ID,
      role: 'user',
      body: 'And the docs',
      slackChannelId: 'C1',
      slackTs: '1.2',
    });
    records.addMessagePointer(run.sessionId, task.id, reply.id);
    notifier.notify(run.sessionId);
    await vi.waitFor(() => expect(adapters[1]?.resumes).toHaveLength(1));
    expect(adapters[1]?.resumes[0]).toEqual([
      { from: 'verified-human', kind: 'reply', text: 'Read the tests too' },
      { from: 'verified-human', kind: 'reply', text: 'And the docs' },
    ]);
    await settled(run.id, 'completed');
    expect(store.undelivered(run.sessionId, 20)).toEqual([]);
  });

  it('a creator send_message resumes, framed as untrusted', async () => {
    const { task, run } = await hibernated();
    sendAsCreator(task.id, 'Also check mcp.ts');
    await vi.waitFor(() => expect(adapters[1]?.resumes).toHaveLength(1));
    expect(adapters[1]?.resumes[0]).toEqual([
      { from: 'agent', session: creator, text: 'Also check mcp.ts' },
    ]);
    await settled(run.id, 'completed');
  });

  it('two wakes in one tick resume once with both inputs', async () => {
    const { task, run } = await hibernated();
    sendAsCreator(task.id, 'Also check mcp.ts');
    now = new Date(now.getTime() + 1000);
    answer(run.sessionId);
    await settled(run.id, 'completed');
    expect(adapters).toHaveLength(2);
    expect(adapters[1]?.resumes).toEqual([
      [
        { from: 'agent', session: creator, text: 'Also check mcp.ts' },
        { from: 'verified-human', kind: 'answer', text: ANSWER },
      ],
    ]);
    expect(count('worker.resuming')).toBe(1);
  });

  it('a wake during hibernating resumes once the run is hibernated', async () => {
    let releaseClose: () => void = () => undefined;
    scripts.push(
      {
        onPrompt: () => {
          ask();
          answer(asWorker(0).session);
        },
        closeWhen: new Promise((resolve) => (releaseClose = resolve)),
      },
      {},
    );
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await vi.waitFor(() => expect(adapters[0]?.closed).toBe(true));
    expect(runs.get(runId)?.state).toBe('hibernating');
    expect(adapters).toHaveLength(1);
    releaseClose();
    await settled(runId, 'completed');
    expect(adapters).toHaveLength(2);
    expect(adapters[1]?.resumes).toEqual([
      [{ from: 'verified-human', kind: 'answer', text: ANSWER }],
    ]);
  });

  it('a wake for a running worker is held until its turn ends, then runs one more turn', async () => {
    let endTurn: (r: typeof END) => void = () => undefined;
    scripts.push({ prompt: new Promise((resolve) => (endTurn = resolve)) });
    const task = approved(newTask());
    const { runId } = supervisor.spawn(task);
    await vi.waitFor(() => expect(adapters[0]?.calls).toContain('prompt'));
    sendAsCreator(task.id, 'Also check mcp.ts');
    await Promise.resolve();
    expect(adapters[0]?.calls).toEqual(['start', 'prompt']);
    endTurn(END);
    await settled(runId, 'completed');
    expect(adapters).toHaveLength(1);
    expect(adapters[0]?.calls).toEqual(['start', 'prompt', 'resume', 'close']);
    expect(adapters[0]?.resumes).toEqual([
      [{ from: 'agent', session: creator, text: 'Also check mcp.ts' }],
    ]);
  });

  it('a resume blocked by a cap waits without counting an attempt', async () => {
    const { run } = await hibernated();
    storedRun(REPO, ['running']);
    answer(run.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 0 });
    expect(runs.get(run.id)?.resumeTrigger).toBe('question');
    expect(count('worker.resuming')).toBe(0);
    expect(adapters).toHaveLength(1);
  });

  it("a cap-blocked resume takes no inputs, and the tick's later resume gets them", async () => {
    const { run } = await hibernated();
    const blocker = storedRun(REPO, ['running']);
    answer(run.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(store.undeliveredOutcomes(run.sessionId)).toHaveLength(1);
    runs.move(blocker.id, 'running', 'failed', { lastError: 'test' });
    supervisor.tick();
    await settled(run.id, 'completed');
    expect(adapters[1]?.resumes).toEqual([
      [{ from: 'verified-human', kind: 'answer', text: ANSWER }],
    ]);
  });

  it('cancel during resuming ends canceled and a later wake does nothing', async () => {
    const { task, run } = await hibernated({}, { start: 'hang' });
    answer(run.sessionId);
    await vi.waitFor(() => expect(adapters[1]?.calls).toEqual(['start']));
    expect(runs.get(run.id)?.state).toBe('resuming');
    cancelByCreator(task.id);
    supervisor.tick();
    await settled(run.id, 'canceled');
    expect(adapters[1]?.closed).toBe(true);
    expect(keyRevoked(run.sessionId)).toBe(true);
    store.addToInbox({
      sessionId: run.sessionId,
      slackUser: USER_ID,
      body: 'Still there?',
      slackChannelId: 'C1',
      slackTs: '2.1',
    });
    notifier.notify(run.sessionId);
    supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(adapters).toHaveLength(2);
    expect(runs.get(run.id)?.state).toBe('canceled');
  });

  it('a failed start untakes the inputs', async () => {
    const fail = { start: new WorkerFailure('exited', ADAPTER_TEXT) };
    const { run } = await hibernated({}, fail);
    scripts.push(fail, fail);
    answer(run.sessionId);
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 1 }),
    );
    expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
    expect(keyRevoked(run.sessionId)).toBe(true);
    supervisor.tick();
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 2 }),
    );
    supervisor.tick();
    const after = await settled(run.id, 'failed');
    expect(after.lastError).toBe('worker start failed: exited');
    expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
    expect(keyRevoked(run.sessionId)).toBe(true);
  });

  it('a wake whose take is empty changes nothing', async () => {
    const { run } = await hibernated();
    notifier.notify(run.sessionId);
    supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 0 });
    expect(count('worker.resuming')).toBe(0);
    expect(adapters).toHaveLength(1);
  });

  it('a resume moves an input-required task back to working, so an end_turn without update_task completes it', async () => {
    const seen: (string | undefined)[] = [];
    const { task, run } = await hibernated(
      {
        onPrompt: (brief) => {
          tasks.updateTask({
            ...asWorker(0),
            task: brief.taskId,
            state: 'input-required',
            note: 'Which file first?',
          });
        },
      },
      {
        resume: [
          { stopReason: 'end_turn', text: 'Read it: https://example.com/a', truncated: false },
        ],
        onResume: () => seen.push(records.getTask(task.id)?.state),
      },
    );
    expect(records.getTask(task.id)?.state).toBe('input-required');
    sendAsCreator(task.id, 'Use the main repo');
    await settled(run.id, 'completed');
    expect(seen).toEqual(['working']);
    expect(records.getTask(task.id)).toMatchObject({
      state: 'completed',
      holder: run.sessionId,
      result: { text: 'Read it: https://example.com/a', links: ['https://example.com/a'] },
    });
  });

  it('a wake for a hibernated run whose task was canceled ends it canceled with its key revoked', async () => {
    const { task, run } = await hibernated();
    cancelByCreator(task.id);
    await settled(run.id, 'canceled');
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(adapters).toHaveLength(1);
  });

  // Review of #303: the allowlist (D-I), atomic takes, durable confirmation, batches.
  it('a resume whose repo is no longer allowlisted fails closed before taking inputs, across a restart', async () => {
    const asks = (): FakeScript => ({ onPrompt: () => ask(adapters.length - 1) });
    scripts.push(asks(), asks());
    const sleeper = async () => {
      const task = approved(newTask());
      return { task, run: await settled(supervisor.spawn(task).runId, 'hibernated') };
    };
    const remapped = await sleeper();
    const removed = await sleeper();
    // Move the second run's task to the 'other' project so the restart can drop it.
    store.db.prepare("UPDATE tasks SET target_project = 'other' WHERE id = ?").run(removed.task.id);
    store.db
      .prepare('UPDATE worker_runs SET repo_root = ? WHERE id = ?')
      .run(OTHER, removed.run.id);
    await supervisor.stopAll();
    supervisor = new WorkerSupervisor({
      ...deps,
      repos: new WorkerRepos([{ root: THIRD, project: 'agent-bus' }]),
    });
    for (const { task, run } of [remapped, removed]) {
      answer(run.sessionId);
      const after = await settled(run.id, 'failed');
      expect(after.lastError).toBe('worker repo not allowed');
      expect(keyRevoked(run.sessionId)).toBe(true);
      expect(records.getTask(task.id)?.state).toBe('failed');
      expect(store.undeliveredOutcomes(run.sessionId)).toHaveLength(1);
    }
    expect(adapters).toHaveLength(2);
    expect(count('worker.resuming')).toBe(0);
  });

  it('a resume whose repo folder no longer resolves to its root is refused, its inputs untaken', async () => {
    const { run } = await hibernated();
    resolved.set(REPO, 'C:\\repos\\elsewhere');
    answer(run.sessionId);
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 1 }),
    );
    expect(store.undeliveredOutcomes(run.sessionId)).toHaveLength(1);
    supervisor.tick();
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 2 }),
    );
    supervisor.tick();
    const after = await settled(run.id, 'failed');
    expect(after.lastError).toBe('worker start refused');
    expect(adapters).toHaveLength(1);
    expect(store.undeliveredOutcomes(run.sessionId)).toHaveLength(1);
  });

  it('a resume whose move or new key fails takes nothing', async () => {
    const { run } = await hibernated();
    vi.spyOn(runs, 'move').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    answer(run.sessionId);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs.get(run.id)?.state).toBe('hibernated');
    expect(store.undeliveredOutcomes(run.sessionId)).toHaveLength(1);
    vi.spyOn(service, 'reissueWorkerKey').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(runs.get(run.id)?.state).toBe('hibernated');
    expect(store.undeliveredOutcomes(run.sessionId)).toHaveLength(1);
    expect(adapters).toHaveLength(1);
    expect(logs).toHaveBeenCalledWith('error', 'worker wake failed', { error: 'Error' });
  });

  it('inputs stay worker_resume through the turn and are confirmed for good when it ends', async () => {
    const vias: unknown[] = [];
    const viaOf = (questionId: string, pointer: number) => [
      store.getQuestion(questionId)?.deliveredVia,
      (
        store.db.prepare('SELECT delivered_via FROM task_inbox WHERE id = ?').get(pointer) as {
          delivered_via: string;
        }
      ).delivered_via,
    ];
    const ids = { question: '', pointer: -1 };
    const { task, run } = await hibernated(
      {},
      { onResume: () => vias.push(viaOf(ids.question, ids.pointer)) },
    );
    const [question] = store.openQuestions(run.sessionId);
    sendAsCreator(task.id, 'Also check mcp.ts');
    const pointer = (
      store.db.prepare('SELECT id FROM task_inbox WHERE session_id = ?').get(run.sessionId) as {
        id: number;
      }
    ).id;
    Object.assign(ids, { question: question?.id ?? '', pointer });
    answer(run.sessionId);
    await settled(run.id, 'completed');
    expect(vias).toEqual([['worker_resume', 'worker_resume']]);
    expect(viaOf(ids.question, pointer)).toEqual([
      'worker_resume_confirmed',
      'worker_resume_confirmed',
    ]);
  });

  it("a task-thread reply earns its check mark only once the worker's resumed turn ends", async () => {
    const during: number[] = [];
    let replyId = -1;
    const { task, run } = await hibernated(
      {},
      { onResume: () => during.push(records.fullyDeliveredReplies([replyId]).length) },
    );
    const reply = records.addTaskMessage({
      taskId: task.id,
      sender: 'human',
      slackUser: USER_ID,
      role: 'user',
      body: 'Both of you: read the docs',
      slackChannelId: 'C1',
      slackTs: '3.1',
    });
    replyId = reply.id;
    records.addMessagePointer(creator, task.id, reply.id);
    records.addMessagePointer(run.sessionId, task.id, reply.id);
    // The creator reads it first.
    const creatorSession = store.getSession(creator);
    if (!creatorSession) throw new Error('no creator');
    taskInbox.take(creatorSession, 'check_inbox', { task: task.id });
    notifier.notify(run.sessionId);
    await settled(run.id, 'completed');
    expect(during).toEqual([0]);
    expect(records.fullyDeliveredReplies([reply.id])).toHaveLength(1);
    expect(reactions).toHaveBeenCalledWith('C1', '3.1', 'white_check_mark');
  });

  it('task messages beyond one take resume in bounded turns, none stranded', async () => {
    const { task, run } = await hibernated();
    for (let i = 0; i < 11; i++) {
      const message = records.addTaskMessage({
        taskId: task.id,
        sender: 'agent',
        fromSession: creator,
        role: 'user',
        body: `note ${String(i)}`,
      });
      records.addMessagePointer(run.sessionId, task.id, message.id);
    }
    notifier.notify(run.sessionId);
    await settled(run.id, 'completed');
    expect(adapters[1]?.resumes.map((inputs) => inputs.length)).toEqual([10, 1]);
    expect(adapters[1]?.resumes[1]).toEqual([{ from: 'agent', session: creator, text: 'note 10' }]);
  });

  it('replies beyond one take during a running turn reach the worker in bounded turns', async () => {
    let endTurn: (r: typeof END) => void = () => undefined;
    scripts.push({ prompt: new Promise((resolve) => (endTurn = resolve)) });
    const { runId } = supervisor.spawn(approved(newTask()));
    await vi.waitFor(() => expect(adapters[0]?.calls).toContain('prompt'));
    const sessionId = runs.get(runId)?.sessionId ?? '';
    for (let i = 0; i < 21; i++) {
      store.addToInbox({
        sessionId,
        slackUser: USER_ID,
        body: `reply ${String(i)}`,
        slackChannelId: 'C1',
        slackTs: `4.${String(i)}`,
      });
    }
    notifier.notify(sessionId);
    endTurn(END);
    await settled(runId, 'completed');
    expect(adapters[0]?.resumes.map((inputs) => inputs.length)).toEqual([20, 1]);
    expect(store.undelivered(sessionId, 50)).toEqual([]);
  });

  it('inputs reach the resumed turn only once', async () => {
    const { run } = await hibernated();
    answer(run.sessionId);
    await settled(run.id, 'completed');
    const all = adapters.flatMap((a) => a.resumes).flat() as WorkerInput[];
    expect(all).toHaveLength(1);
  });

  // #177 Task 7b: failed resumes retry up to maxResumeAttempts, then fail with takeover line + DM.
  function dmTexts(): string[] {
    return (
      store.db.prepare('SELECT text FROM outbox WHERE target = ? ORDER BY id').all(DM_TARGET) as {
        text: string;
      }[]
    ).map((row) => row.text);
  }

  function hibernatedFroms(runId: string): string[] {
    return (
      store.db
        .prepare("SELECT data FROM events WHERE kind = 'worker.hibernated' ORDER BY id")
        .all() as { data: string }[]
    )
      .map((row) => JSON.parse(row.data) as { runId: string; from: string })
      .filter((event) => event.runId === runId)
      .map((event) => event.from);
  }

  it.each([
    [
      'start',
      { start: new WorkerFailure('exited', ADAPTER_TEXT) },
      'resuming',
      'worker start failed: exited',
    ],
    [
      'first prompt',
      { resume: [new WorkerFailure('exited', ADAPTER_TEXT)] },
      'running',
      'worker failed: exited',
    ],
  ] as const)(
    'a failing resume (%s) is retried twice, then fails the run and the task',
    async (_phase, makeFail, expectedFrom, expectedError) => {
      const fail = (): FakeScript =>
        'resume' in makeFail ? { resume: [...makeFail.resume] } : { start: makeFail.start };
      const { task, run } = await hibernated({}, fail());
      scripts.push(fail(), fail());
      const dmsBefore = dmTexts().length;
      answer(run.sessionId);
      await vi.waitFor(() =>
        expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 1 }),
      );
      expect(hibernatedFroms(run.id)).toEqual(['hibernating', expectedFrom]);
      expect(records.getTask(task.id)?.state).toBe('working');
      expect(keyRevoked(run.sessionId)).toBe(true);
      expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
      expect(dmTexts()).toHaveLength(dmsBefore);

      // No extra retry without a tick.
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(adapters).toHaveLength(2);

      supervisor.tick();
      await vi.waitFor(() =>
        expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 2 }),
      );
      expect(hibernatedFroms(run.id)).toEqual(['hibernating', expectedFrom, expectedFrom]);
      expect(dmTexts()).toHaveLength(dmsBefore);

      supervisor.tick();
      const after = await settled(run.id, 'failed');
      expect(after.resumeAttempts).toBe(WORKER_CAPS.maxResumeAttempts + 1);
      expect(after.lastError).toBe(expectedError);
      expect(records.getTask(task.id)).toMatchObject({
        state: 'failed',
        statusMessage: unusedAnswer(expectedError, run.sessionId),
      });
      expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
      expect(adapters).toHaveLength(4);
      expect(dmTexts()).toHaveLength(dmsBefore + 1);
      expect(everything()).not.toContain('secret.txt');
    },
  );

  it('the failure line and DM hold the resume-worker command and no session ID', async () => {
    const fail = (): FakeScript => ({ start: new WorkerFailure('timeout', ADAPTER_TEXT) });
    const { task, run } = await hibernated({}, fail());
    scripts.push(fail(), fail());
    const dmsBefore = dmTexts().length;
    answer(run.sessionId);
    await vi.waitFor(() => expect(runs.get(run.id)?.resumeAttempts).toBe(1));
    supervisor.tick();
    await vi.waitFor(() => expect(runs.get(run.id)?.resumeAttempts).toBe(2));
    supervisor.tick();
    await settled(run.id, 'failed');
    const expectedCmd = `node scripts/resume-worker.ts ${task.id}`;
    const line = threadLines(task).find((text) => text.includes("couldn't resume"));
    const dm = dmTexts().slice(dmsBefore);
    expect(line).toBeDefined();
    expect(dm).toHaveLength(1);
    for (const text of [line ?? '', dm[0] ?? '']) {
      expect(text).toContain(task.title);
      expect(text).toContain(expectedCmd);
      expect(text).toContain('worker start failed: timeout');
      expect(text).not.toContain('cli-session-1');
      expect(text).not.toContain(run.sessionId);
      expect(text).not.toContain('secret.txt');
    }
  });

  it("a resume that succeeds on retry clears nothing it shouldn't", async () => {
    const { task, run } = await hibernated(
      {},
      { start: new WorkerFailure('exited', ADAPTER_TEXT) },
    );
    scripts.push({});
    const dmsBefore = dmTexts().length;
    answer(run.sessionId);
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 1 }),
    );
    supervisor.tick();
    const after = await settled(run.id, 'completed');
    expect(after.resumeAttempts).toBe(1);
    expect(records.getTask(task.id)?.state).toBe('completed');
    expect(dmTexts()).toHaveLength(dmsBefore);
    expect(adapters[2]?.resumeOptions).toEqual([undefined]);
  });

  it('a resumed turn that fails mid-turn untakes its inputs and the retry prompts with the same inputs, framed as a re-send', async () => {
    const { task, run } = await hibernated(
      {},
      { resume: [new WorkerFailure('exited', ADAPTER_TEXT)] },
    );
    scripts.push({ start: new WorkerFailure('timeout', ADAPTER_TEXT) }, {});
    answer(run.sessionId);
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 1 }),
    );
    expect(adapters[1]?.resumes).toEqual([
      [{ from: 'verified-human', kind: 'answer', text: ANSWER }],
    ]);
    expect(adapters[1]?.resumeOptions).toEqual([undefined]);
    expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);

    // A start failure on retry 1 must not clear the re-send warning for retry 2.
    supervisor.tick();
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 2 }),
    );
    supervisor.tick();
    await settled(run.id, 'completed');
    expect(records.getTask(task.id)?.state).toBe('completed');
    expect(adapters[3]?.resumes).toEqual([
      [{ from: 'verified-human', kind: 'answer', text: ANSWER }],
    ]);
    expect(adapters[3]?.resumeOptions).toEqual([{ resend: true }]);
  });

  it('inputs are confirmed only when the resumed turn ends', async () => {
    const vias: (string | null | undefined)[][] = [];
    const { task, run } = await hibernated(
      {},
      { resume: [new WorkerFailure('exited', ADAPTER_TEXT)] },
    );
    const [question] = store.openQuestions(run.sessionId);
    const reply = records.addTaskMessage({
      taskId: task.id,
      sender: 'human',
      slackUser: USER_ID,
      role: 'user',
      body: 'Check the logs too',
      slackChannelId: 'C1',
      slackTs: '5.1',
    });
    records.addMessagePointer(creator, task.id, reply.id);
    records.addMessagePointer(run.sessionId, task.id, reply.id);
    const pointer = (
      store.db.prepare('SELECT id FROM task_inbox WHERE session_id = ?').get(run.sessionId) as {
        id: number;
      }
    ).id;
    const creatorSession = store.getSession(creator);
    if (!creatorSession) throw new Error('no creator');
    taskInbox.take(creatorSession, 'check_inbox', { task: task.id });
    const viaOf = () => [
      store.getQuestion(question?.id ?? '')?.deliveredVia,
      (
        store.db.prepare('SELECT delivered_via FROM task_inbox WHERE id = ?').get(pointer) as {
          delivered_via: string | null;
        }
      ).delivered_via,
    ];
    scripts.push({ onResume: () => vias.push(viaOf()) });
    answer(run.sessionId);
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 1 }),
    );
    expect(viaOf()).toEqual([null, null]);
    expect(reactions).not.toHaveBeenCalledWith('C1', '5.1', 'white_check_mark');
    supervisor.tick();
    await settled(run.id, 'completed');
    expect(vias).toEqual([['worker_resume', 'worker_resume']]);
    expect(viaOf()).toEqual(['worker_resume_confirmed', 'worker_resume_confirmed']);
    expect(reactions).toHaveBeenCalledWith('C1', '5.1', 'white_check_mark');
  });

  it.each([
    ['policy_present', 'managed policy present'],
    ['policy_unreadable', 'managed policy unreadable'],
  ] as const)(
    'a resume refused by the managed policy (%s) fails at once without a retry or an attempt',
    async (refusal, reason) => {
      const { task, run } = await hibernated(
        {},
        { start: new WorkerFailure('refused', ADAPTER_TEXT, refusal) },
      );
      const dmsBefore = dmTexts().length;
      answer(run.sessionId);
      const after = await settled(run.id, 'failed');
      expect(after).toMatchObject({ resumeAttempts: 0, lastError: reason });
      expect(hibernatedFroms(run.id)).toEqual(['hibernating']);
      expect(records.getTask(task.id)).toMatchObject({
        state: 'failed',
        statusMessage: unusedAnswer(reason, run.sessionId),
      });
      expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
      expect(keyRevoked(run.sessionId)).toBe(true);
      expect(adapters).toHaveLength(2);
      supervisor.tick();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(adapters).toHaveLength(2);
      const line = threadLines(task).find((text) => text.includes("couldn't resume"));
      const dms = dmTexts().slice(dmsBefore);
      expect(line).toContain(`node scripts/resume-worker.ts ${task.id}`);
      expect(dms).toHaveLength(1);
      expect(dms[0]).toContain(`node scripts/resume-worker.ts ${task.id}`);
      expect(JSON.stringify([everything(), threadLines(task), dms, logs.mock.calls])).not.toContain(
        'secret.txt',
      );
    },
  );

  it('a resume refused by assertWorkerEnvForced fails the same way', async () => {
    const { task, run } = await hibernated(
      {},
      { start: new WorkerFailure('refused', ADAPTER_TEXT, 'env_forced') },
    );
    const dmsBefore = dmTexts().length;
    answer(run.sessionId);
    const after = await settled(run.id, 'failed');
    expect(after).toMatchObject({ resumeAttempts: 0, lastError: 'worker start refused' });
    expect(hibernatedFroms(run.id)).toEqual(['hibernating']);
    expect(records.getTask(task.id)).toMatchObject({
      state: 'failed',
      statusMessage: unusedAnswer('worker start refused', run.sessionId),
    });
    expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(adapters).toHaveLength(2);
    supervisor.tick();
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(adapters).toHaveLength(2);
    const line = threadLines(task).find((text) => text.includes("couldn't resume"));
    const dms = dmTexts().slice(dmsBefore);
    expect(line).toContain(`node scripts/resume-worker.ts ${task.id}`);
    expect(dms).toHaveLength(1);
    expect(dms[0]).toContain(`node scripts/resume-worker.ts ${task.id}`);
    expect(JSON.stringify([everything(), threadLines(task), dms, logs.mock.calls])).not.toContain(
      'secret.txt',
    );
  });

  it('a resume whose repo folder is gone is retried as usual', async () => {
    const fail = (): FakeScript => ({
      start: new WorkerFailure('refused', 'worker cwd is not an existing folder'),
    });
    const { task, run } = await hibernated({}, fail());
    scripts.push(fail(), fail());
    answer(run.sessionId);
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 1 }),
    );
    expect(hibernatedFroms(run.id)).toEqual(['hibernating', 'resuming']);
    supervisor.tick();
    await vi.waitFor(() =>
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 2 }),
    );
    supervisor.tick();
    const after = await settled(run.id, 'failed');
    expect(after).toMatchObject({
      resumeAttempts: WORKER_CAPS.maxResumeAttempts + 1,
      lastError: 'worker start refused',
    });
    expect(records.getTask(task.id)).toMatchObject({
      state: 'failed',
      statusMessage: unusedAnswer('worker start refused', run.sessionId),
    });
    expect(adapters).toHaveLength(4);
  });

  it('a retry whose close sees no exit code fails instead of retrying concurrently', async () => {
    const { task, run } = await hibernated(
      {},
      { resume: [new WorkerFailure('exited', ADAPTER_TEXT)], exitCode: null },
    );
    const dmsBefore = dmTexts().length;
    answer(run.sessionId);
    const after = await settled(run.id, 'failed');
    expect(after).toMatchObject({ resumeAttempts: 1, lastError: 'worker close failed' });
    expect(hibernatedFroms(run.id)).toEqual(['hibernating']);
    expect(records.getTask(task.id)).toMatchObject({
      state: 'failed',
      statusMessage: unusedAnswer('worker close failed', run.sessionId),
    });
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
    expect(dmTexts()).toHaveLength(dmsBefore + 1);
    expect(dmTexts().at(-1)).toContain(`node scripts/resume-worker.ts ${task.id}`);
  });

  it('a resumed turn that asks and then crashes fails closed without retrying', async () => {
    const { task, run } = await hibernated(
      {},
      {
        onResume: () => ask(1),
        resume: [new WorkerFailure('exited', ADAPTER_TEXT)],
      },
    );
    const dmsBefore = dmTexts().length;
    answer(run.sessionId);
    const after = await settled(run.id, 'failed');
    expect(after).toMatchObject({
      resumeAttempts: 0,
      resumeTrigger: null,
      lastError: 'worker failed: exited',
    });
    expect(hibernatedFroms(run.id)).toEqual(['hibernating']);
    expect(records.getTask(task.id)).toMatchObject({
      state: 'failed',
      statusMessage: unusedAnswer('worker failed: exited', run.sessionId),
    });
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
    // One DM for the new question from ask(1), plus one takeover DM.
    const takeoverDms = dmTexts()
      .slice(dmsBefore)
      .filter((text) => text.includes("couldn't resume"));
    expect(takeoverDms).toHaveLength(1);
    expect(takeoverDms[0]).toContain(`node scripts/resume-worker.ts ${task.id}`);
  });

  it('a cancel while a failed resume is closing ends canceled with no failure DM', async () => {
    let releaseClose: () => void = () => undefined;
    const { task, run } = await hibernated(
      {},
      {
        resume: [new WorkerFailure('exited', ADAPTER_TEXT)],
        closeWhen: new Promise((resolve) => (releaseClose = resolve)),
      },
    );
    const dmsBefore = dmTexts().length;
    answer(run.sessionId);
    await vi.waitFor(() => expect(adapters[1]?.calls).toContain('close'));
    cancelByCreator(task.id);
    releaseClose();
    const after = await settled(run.id, 'canceled');
    expect(after.resumeAttempts).toBe(0);
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
    expect(dmTexts()).toHaveLength(dmsBefore);
  });

  it('a resumed turn that closes its task and then crashes ends failed without stranding in hibernated', async () => {
    const { task, run } = await hibernated(
      {},
      {
        onResume: () => {
          tasks.updateTask({
            ...asWorker(1),
            task: task.id,
            state: 'completed',
            result: { text: 'Finished.', links: [] },
          });
        },
        resume: [new WorkerFailure('exited', ADAPTER_TEXT)],
      },
    );
    const dmsBefore = dmTexts().length;
    answer(run.sessionId);
    const after = await settled(run.id, 'failed');
    expect(after).toMatchObject({ resumeAttempts: 0, lastError: 'worker failed: exited' });
    expect(hibernatedFroms(run.id)).toEqual(['hibernating']);
    expect(records.getTask(task.id)).toMatchObject({
      state: 'completed',
      result: { text: 'Finished.', links: [] },
    });
    expect(keyRevoked(run.sessionId)).toBe(true);
    expect(dmTexts()).toHaveLength(dmsBefore);
  });

  // #177 Task 8: a hibernated run that waited its 24 h gets one DM with Resume, Release and Cancel.
  describe('expiry', () => {
    const CARRY_ON = [
      {
        from: 'verified-human',
        kind: 'reply',
        text: 'Nick asks you to carry on without an answer',
      },
    ];

    function expiryDms(): OutboxRecord[] {
      const rows = store.db
        .prepare("SELECT id FROM outbox WHERE target = ? AND text LIKE '%has waited 24 h%'")
        .all(DM_TARGET) as { id: number }[];
      return rows.map((row) => store.getPost(row.id) as OutboxRecord);
    }

    /** A click on the buttons of the run's current wait, or of the one given. */
    function decide(
      runId: string,
      action: 'resume' | 'release' | 'cancel',
      user = USER_ID,
      wait = runs.get(runId)?.hibernateExpiresAt ?? '',
    ) {
      return supervisor.decideExpiry(runId, action, user, wait);
    }

    /** Nick's reply in the thread of the expiry DM, once Slack has it. */
    function replyUnder(dm: OutboxRecord | undefined, text: string, ts: string) {
      store.db
        .prepare(
          "UPDATE outbox SET state = 'sent', slack_channel_id = 'D1', slack_ts = '9.1' WHERE id = ?",
        )
        .run(dm?.id ?? -1);
      return deps.inbox.receive({
        channel: 'D1',
        channelType: 'im',
        ts,
        threadTs: '9.1',
        user: USER_ID,
        text,
        hasFiles: false,
      });
    }

    const shown = () => JSON.stringify(expiryDms()[0]?.blocks);

    /** The buttons on a DM, as `[action_id, block_id]`. */
    function buttons(dm: OutboxRecord | undefined): string[][] {
      const blocks = (dm?.blocks ?? []) as {
        type: string;
        block_id?: string;
        elements?: { action_id: string }[];
      }[];
      return blocks
        .filter((block) => block.type === 'actions')
        .flatMap((block) => (block.elements ?? []).map((e) => [e.action_id, block.block_id ?? '']));
    }

    /** What a DM's buttons carry: the wait they decide. */
    function buttonValue(dm: OutboxRecord | undefined): string {
      const blocks = (dm?.blocks ?? []) as { elements?: { value?: string }[] }[];
      const values = blocks.flatMap((b) => (b.elements ?? []).flatMap((e) => e.value ?? []));
      expect(new Set(values).size).toBe(1);
      return values[0] ?? '';
    }

    const threeButtons = (runId: string) =>
      ['resume', 'release', 'cancel'].map((action) => [`agentbus_worker_${action}`, runId]);

    function pass24h(): void {
      now = new Date(now.getTime() + WORKER_CAPS.hibernateTtlMs);
    }

    /** A run past its 24 h whose DM went out. */
    async function expired(
      first: FakeScript = {},
      second: FakeScript = {},
    ): Promise<{ task: TaskRecord; run: WorkerRunRecord }> {
      const made = await hibernated(first, second);
      pass24h();
      supervisor.tick();
      expect(expiryDms()).toHaveLength(1);
      return made;
    }

    const needsInput: FakeScript = {
      onPrompt: (brief) => {
        tasks.updateTask({
          ...asWorker(adapters.length - 1),
          task: brief.taskId,
          state: 'input-required',
          note: 'Which repo?',
        });
      },
    };

    const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

    it('the expiry DM is sent once when hibernate_expires_at passes', async () => {
      const { task, run } = await hibernated();
      now = new Date(now.getTime() + WORKER_CAPS.hibernateTtlMs - 1);
      supervisor.tick();
      expect(expiryDms()).toEqual([]);
      now = new Date(now.getTime() + 1);
      supervisor.tick();
      supervisor.tick();
      const dms = expiryDms();
      expect(dms).toHaveLength(1);
      expect(dms[0]?.text).toContain(
        `The worker for \`${task.title}\` has waited 24 h for an answer.`,
      );
      expect(buttons(dms[0])).toEqual(threeButtons(run.id));
      expect(JSON.stringify(dms)).not.toContain('cli-session-1');
      expect(count('worker.expiry_dm')).toBe(1);
      expect(runs.get(run.id)?.state).toBe('hibernated');
      expect(records.getTask(task.id)).toMatchObject({ state: 'working', holder: run.sessionId });
    });

    it('a DM that fails to queue is tried again on the next tick', async () => {
      await hibernated();
      pass24h();
      vi.spyOn(store, 'enqueue').mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      supervisor.tick();
      expect(expiryDms()).toEqual([]);
      expect(count('worker.expiry_dm')).toBe(0);
      supervisor.tick();
      expect(expiryDms()).toHaveLength(1);
    });

    it('a DM whose record fails is not queued, so the next tick sends only one', async () => {
      await hibernated();
      pass24h();
      vi.spyOn(runs, 'recordExpiryDm').mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      supervisor.tick();
      expect(expiryDms()).toEqual([]);
      supervisor.tick();
      expect(expiryDms()).toHaveLength(1);
    });

    it('a run that expired while the broker was down gets its DM on the first tick', async () => {
      const { run } = await hibernated();
      await supervisor.stopAll();
      pass24h();
      supervisor = new WorkerSupervisor(deps);
      expect(supervisor.reconcile()).toEqual({ failed: 0, kept: 1 });
      expect(expiryDms()).toEqual([]);
      supervisor.tick();
      expect(expiryDms()).toHaveLength(1);
      expect(runs.get(run.id)?.state).toBe('hibernated');
      // Nor does another restart send it again.
      await supervisor.stopAll();
      supervisor = new WorkerSupervisor(deps);
      supervisor.reconcile();
      supervisor.tick();
      expect(expiryDms()).toHaveLength(1);
      answer(run.sessionId);
      await settled(run.id, 'completed');
    });

    it('a run whose answer waits on a cap gets no expiry DM', async () => {
      const { run } = await hibernated();
      storedRun(REPO, ['running']);
      answer(run.sessionId);
      pass24h();
      supervisor.tick();
      await pause();
      expect(runs.get(run.id)?.state).toBe('hibernated');
      expect(expiryDms()).toEqual([]);
    });

    it('a run whose task was canceled gets no expiry DM', async () => {
      const { task, run } = await hibernated();
      pass24h();
      cancelByCreator(task.id);
      supervisor.tick();
      await settled(run.id, 'canceled');
      expect(expiryDms()).toEqual([]);
    });

    it('a late answer after the expiry DM still resumes, and the DM loses its buttons', async () => {
      const { run } = await expired();
      answer(run.sessionId);
      await settled(run.id, 'completed');
      expect(adapters[1]?.resumes).toEqual([
        [{ from: 'verified-human', kind: 'answer', text: ANSWER }],
      ]);
      expect(buttons(expiryDms()[0])).toEqual([]);
      for (const action of ['resume', 'release', 'cancel'] as const) {
        expect(decide(run.id, action, USER_ID)).toBe('closed');
      }
      expect(runs.get(run.id)?.state).toBe('completed');
    });

    it("a reply under the expiry DM reaches only that run's worker, and resumes it", async () => {
      const { run } = await expired(needsInput);
      const other = storedRun(OTHER, ['running', 'hibernating', 'hibernated']);
      expect(replyUnder(expiryDms()[0], 'The main repo', '9.2')).toMatchObject({
        action: 'routed',
        sessionId: run.sessionId,
      });
      await settled(run.id, 'completed');
      expect(adapters[1]?.resumes).toEqual([
        [{ from: 'verified-human', kind: 'reply', text: 'The main repo' }],
      ]);
      expect(store.countUndelivered(other.sessionId)).toBe(0);
      expect(store.countUndelivered(creator)).toBe(0);
      expect(runs.get(other.id)?.state).toBe('hibernated');
    });

    it('a reply under the DM of a released run starts nothing and leaves its task open', async () => {
      const { task, run } = await expired();
      expect(decide(run.id, 'release')).toBe('released');
      replyUnder(expiryDms()[0], 'The main repo', '9.2');
      supervisor.tick();
      await pause();
      expect(runs.get(run.id)?.state).toBe('canceled');
      expect(adapters).toHaveLength(1);
      expect(records.getTask(task.id)).toMatchObject({ state: 'submitted', holder: null });
    });

    it("an old wait's buttons do nothing during the next wait, even once its DM is out", async () => {
      const { task, run } = await expired({}, { onResume: () => ask(1) });
      const old = buttonValue(expiryDms()[0]);
      expect(old).toBe(run.hibernateExpiresAt);
      answer(run.sessionId);
      await vi.waitFor(() => expect(count('worker.hibernated')).toBe(2));
      pass24h();
      supervisor.tick();
      const second = buttonValue(expiryDms()[1]);
      expect(second).not.toBe(old);
      for (const action of ['resume', 'release', 'cancel'] as const) {
        expect(decide(run.id, action, USER_ID, old)).toBe('closed');
      }
      expect(runs.get(run.id)?.state).toBe('hibernated');
      expect(store.countUndelivered(run.sessionId)).toBe(0);
      expect(records.getTask(task.id)).toMatchObject({ state: 'working', holder: run.sessionId });
      expect(buttons(expiryDms()[1])).toEqual(threeButtons(run.id));
      expect(decide(run.id, 'cancel', USER_ID, second)).toBe('canceled');
    });

    it('a click never takes the task from a later holder', async () => {
      const { task, run } = await expired();
      records.moveTask(task.id, {
        from: 'working',
        to: 'submitted',
        by: ACTOR.nick,
        expectedHolder: run.sessionId,
      });
      const later = service.register({ platform: 'claude', purpose: 'Work', project: 'agent-bus' });
      records.moveTask(task.id, {
        from: 'submitted',
        to: 'working',
        by: later.session.id,
        holder: later.session.id,
      });
      for (const action of ['resume', 'release', 'cancel'] as const) {
        expect(decide(run.id, action)).toBe('closed');
      }
      expect(records.getTask(task.id)).toMatchObject({
        state: 'working',
        holder: later.session.id,
      });
      expect(store.countUndelivered(run.sessionId)).toBe(0);
    });

    it('a worker that asks again after its expiry DM gets a new one 24 h later', async () => {
      const { run } = await expired({}, { onResume: () => ask(1) });
      answer(run.sessionId);
      await vi.waitFor(() => expect(count('worker.hibernated')).toBe(2));
      supervisor.tick();
      expect(expiryDms()).toHaveLength(1);
      // Before the new wait expires, no click acts on it.
      expect(decide(run.id, 'cancel', USER_ID)).toBe('closed');
      expect(runs.get(run.id)?.state).toBe('hibernated');
      pass24h();
      supervisor.tick();
      expect(expiryDms()).toHaveLength(2);
      expect(buttons(expiryDms()[1])).toEqual(threeButtons(run.id));
    });

    it('Resume resumes the exact session, asking it to carry on without an answer', async () => {
      const { task, run } = await expired(needsInput);
      expect(decide(run.id, 'resume', USER_ID)).toBe('resumed');
      expect(decide(run.id, 'resume', USER_ID)).toBe('closed');
      await settled(run.id, 'completed');
      expect(adapters).toHaveLength(2);
      expect(adapters[1]?.startOptions?.resumeSessionId).toBe('cli-session-1');
      expect(adapters[1]?.resumes).toEqual([CARRY_ON]);
      expect(records.getTask(task.id)?.state).toBe('completed');
      expect(buttons(expiryDms()[0])).toEqual([]);
      expect(reactions).not.toHaveBeenCalled();
    });

    it('a Resume a cap blocks waits for a slot, once, and can still be canceled', async () => {
      const { run } = await expired();
      const blocker = storedRun(REPO, ['running']);
      expect(decide(run.id, 'resume', USER_ID)).toBe('resumed');
      expect(decide(run.id, 'resume', USER_ID)).toBe('resumed');
      await pause();
      expect(runs.get(run.id)).toMatchObject({ state: 'hibernated', resumeAttempts: 0 });
      expect(buttons(expiryDms()[0]).map(([action]) => action)).toEqual([
        'agentbus_worker_release',
        'agentbus_worker_cancel',
      ]);
      expect(JSON.stringify(expiryDms()[0]?.blocks)).toContain('Resume is queued');
      runs.move(blocker.id, 'running', 'failed', { lastError: 'test' });
      supervisor.tick();
      await settled(run.id, 'completed');
      expect(adapters[1]?.resumes).toEqual([CARRY_ON]);
    });

    it('a Resume whose start fails keeps its input for the retry', async () => {
      const { run } = await expired({}, { start: new WorkerFailure('exited', ADAPTER_TEXT) });
      expect(decide(run.id, 'resume', USER_ID)).toBe('resumed');
      await vi.waitFor(() => expect(runs.get(run.id)?.resumeAttempts).toBe(1));
      // Waiting for the retry, it can be released or canceled again.
      expect(buttons(expiryDms()[0]).map(([action]) => action)).toEqual([
        'agentbus_worker_release',
        'agentbus_worker_cancel',
      ]);
      supervisor.tick();
      await settled(run.id, 'completed');
      expect(adapters[2]?.resumes).toEqual([CARRY_ON]);
      expect(expiryDms()).toHaveLength(1);
    });

    it('a resumed run that then fails shows as failed on the DM', async () => {
      const { run } = await expired(
        {},
        { start: new WorkerFailure('refused', ADAPTER_TEXT, 'policy_present') },
      );
      expect(decide(run.id, 'resume')).toBe('resumed');
      expect(shown()).toContain('The worker resumed');
      await settled(run.id, 'failed');
      expect(shown()).toContain("The worker's run failed");
      expect(shown()).not.toContain('The worker resumed');
    });

    it('a resume the broker restart ended shows as failed on the DM', async () => {
      const { run } = await expired({}, { start: 'hang' });
      expect(decide(run.id, 'resume')).toBe('resumed');
      expect(shown()).toContain('The worker resumed');
      supervisor = new WorkerSupervisor(deps);
      expect(supervisor.reconcile()).toEqual({ failed: 1, kept: 0 });
      expect(shown()).toContain("The worker's run failed");
    });

    it('Resume for a repo no longer allowlisted ends the run and says closed', async () => {
      const { run } = await expired();
      await supervisor.stopAll();
      supervisor = new WorkerSupervisor({ ...deps, repos: new WorkerRepos([]) });
      expect(decide(run.id, 'resume', USER_ID)).toBe('closed');
      expect(runs.get(run.id)).toMatchObject({
        state: 'failed',
        lastError: 'worker repo not allowed',
      });
      expect(buttons(expiryDms()[0])).toEqual([]);
    });

    it.each([
      ['working', {}],
      ['input-required', needsInput],
    ] as const)('Release puts an %s task back in its pool', async (state, first) => {
      const { task, run } = await expired(first);
      expect(records.getTask(task.id)?.state).toBe(state);
      expect(decide(run.id, 'release', USER_ID)).toBe('released');
      expect(runs.get(run.id)).toMatchObject({ state: 'canceled', resumeTrigger: null });
      expect(keyRevoked(run.sessionId)).toBe(true);
      expect(records.getTask(task.id)).toMatchObject({
        state: 'submitted',
        approval: 'approved',
        holder: null,
      });
      expect(threadLines(task).at(-1)).toContain('open to claim again');
      expect(buttons(expiryDms()[0])).toEqual([]);
      expect(JSON.stringify(expiryDms()[0]?.blocks)).toContain('Released');
      // The old worker stays ended, whatever arrives.
      expect(decide(run.id, 'resume', USER_ID)).toBe('closed');
      notifier.notify(run.sessionId);
      supervisor.tick();
      await pause();
      expect(adapters).toHaveLength(1);
      expect(runs.get(run.id)?.state).toBe('canceled');
    });

    it('Cancel cancels the task and the run, and tells the creator', async () => {
      const { task, run } = await expired(needsInput);
      const woken: string[] = [];
      notifier.onNotify((sessionId) => woken.push(sessionId));
      expect(decide(run.id, 'cancel', USER_ID)).toBe('canceled');
      expect(runs.get(run.id)).toMatchObject({ state: 'canceled', resumeTrigger: null });
      expect(keyRevoked(run.sessionId)).toBe(true);
      expect(records.getTask(task.id)?.state).toBe('canceled');
      expect(woken).toContain(creator);
      expect(JSON.stringify(expiryDms()[0]?.blocks)).toContain('Canceled');
      expect(decide(run.id, 'release', USER_ID)).toBe('closed');
    });

    it.each(['release', 'cancel'] as const)(
      'a %s that fails part-way changes nothing',
      async (action) => {
        const { task, run } = await expired();
        vi.spyOn(service, 'revokeKey').mockImplementationOnce(() => {
          throw new Error('database is locked');
        });
        expect(() => decide(run.id, action, USER_ID)).toThrow();
        expect(runs.get(run.id)?.state).toBe('hibernated');
        expect(records.getTask(task.id)).toMatchObject({ state: 'working', holder: run.sessionId });
        expect(buttons(expiryDms()[0])).toEqual(threeButtons(run.id));
      },
    );

    it.each(['resume', 'release', 'cancel'] as const)(
      "only Nick's %s click counts; another user's is audited",
      async (action) => {
        const { task, run } = await expired();
        expect(decide(run.id, action, 'U_STRANGER')).toBe('not_human');
        expect(decide('w-'.padEnd(200, 'x'), action, 'U_STRANGER')).toBe('not_human');
        await pause();
        expect(runs.get(run.id)?.state).toBe('hibernated');
        expect(records.getTask(task.id)).toMatchObject({ state: 'working', holder: run.sessionId });
        expect(keyRevoked(run.sessionId)).toBe(false);
        expect(adapters).toHaveLength(1);
        const dropped = store.db
          .prepare("SELECT data FROM events WHERE kind = 'inbound.dropped' ORDER BY id")
          .all() as { data: string }[];
        expect(dropped.map((row) => JSON.parse(row.data) as unknown)).toEqual([
          { reason: 'not_human', user: 'U_STRANGER', run: run.id, via: 'worker_button' },
          {
            reason: 'not_human',
            user: 'U_STRANGER',
            run: 'w-'.padEnd(20, 'x'),
            via: 'worker_button',
          },
        ]);
      },
    );

    it('a click for an unknown run, or one hibernated but not expired, is closed', async () => {
      const { run } = await hibernated();
      expect(decide('w-00000000', 'resume', USER_ID)).toBe('closed');
      for (const action of ['resume', 'release', 'cancel'] as const) {
        expect(decide(run.id, action, USER_ID)).toBe('closed');
      }
      expect(runs.get(run.id)?.state).toBe('hibernated');
      expect(keyRevoked(run.sessionId)).toBe(false);
    });
  });

  // #177 Task 8 (D-R): runs a stopped or crashed broker left behind.
  describe('reconcile', () => {
    /** The broker crashed: a new supervisor over the same store, the old one never stopped. */
    function restart(): { failed: number; kept: number } {
      supervisor = new WorkerSupervisor(deps);
      return supervisor.reconcile();
    }

    it.each([
      ['starting', []],
      ['running', ['running']],
      ['hibernating', ['running', 'hibernating']],
      ['resuming', ['running', 'hibernating', 'hibernated', 'resuming']],
    ] as [WorkerRunState, WorkerRunState[]][])(
      'fails a %s run and its task, and revokes its key',
      (state, path) => {
        const run = storedRun(OTHER, path);
        records.decideApproval(run.taskId, 'approved', ACTOR.nick);
        tasks.claimForWorker(run.taskId, run.sessionId);
        expect(runs.get(run.id)?.state).toBe(state);
        const key = service.reissueWorkerKey(run.sessionId);
        const identity = { platform: 'claude', session: run.sessionId, key } as const;
        expect(() => tasks.listTasks(identity)).not.toThrow();
        expect(restart()).toEqual({ failed: 1, kept: 0 });
        expect(runs.get(run.id)).toMatchObject({
          state: 'failed',
          lastError: 'broker restarted',
          resumeTrigger: null,
        });
        expect(keyRevoked(run.sessionId)).toBe(true);
        expect(() => tasks.listTasks(identity)).toThrow();
        const task = records.getTask(run.taskId) as TaskRecord;
        expect(task.state).toBe('failed');
        expect(task.statusMessage).toContain(`node scripts/resume-worker.ts ${task.id}`);
        expect(threadLines(task).at(-1)).toContain(`node scripts/resume-worker.ts ${task.id}`);
        // The caps are free again, and a second pass finds nothing.
        expect(runs.active()).toEqual([]);
        expect(supervisor.reconcile()).toEqual({ failed: 0, kept: 0 });
      },
    );

    it('keeps hibernated runs, their keys and tasks', async () => {
      const { task, run } = await hibernated();
      expect(restart()).toEqual({ failed: 0, kept: 1 });
      expect(runs.get(run.id)).toEqual(run);
      expect(keyRevoked(run.sessionId)).toBe(false);
      expect(records.getTask(task.id)).toMatchObject({ state: 'working', holder: run.sessionId });
    });

    it('untakes the worker_resume inputs of the runs it fails, not the confirmed ones', async () => {
      // The first resumed turn takes the answer, and more input arrives during it.
      const arrive = vi.fn().mockImplementationOnce(() => {
        store.addToInbox({
          sessionId: run.sessionId,
          slackUser: USER_ID,
          body: 'Read mcp.ts too',
          slackChannelId: 'C1',
          slackTs: '5.1',
        });
        sendAsCreator(task.id, 'And tasks.ts');
      });
      const { task, run } = await hibernated({}, { resume: [END, 'hang'], onResume: arrive });
      answer(run.sessionId);
      await vi.waitFor(() => expect(adapters[1]?.resumes).toHaveLength(2));
      expect(runs.get(run.id)?.state).toBe('running');
      expect(store.countUndelivered(run.sessionId)).toBe(0);
      expect(restart()).toEqual({ failed: 1, kept: 0 });
      expect(store.undelivered(run.sessionId, 10).map((m) => m.body)).toEqual(['Read mcp.ts too']);
      const session = store.getSession(run.sessionId);
      if (!session) throw new Error('no session');
      expect(
        taskInbox
          .take(session, 'check_inbox', { task: task.id, messagesOnly: true })
          .items.map((item) => item.message?.body),
      ).toEqual(['And tasks.ts']);
      expect(store.undeliveredOutcomes(run.sessionId)).toEqual([]);
    });

    it("untakes Nick's answer when the broker stops in the middle of a resume", async () => {
      const { run } = await hibernated({}, { start: 'hang' });
      answer(run.sessionId);
      await settled(run.id, 'resuming');
      expect(store.undeliveredOutcomes(run.sessionId)).toEqual([]);
      expect(restart()).toEqual({ failed: 1, kept: 0 });
      expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
      expect(runs.get(run.id)?.state).toBe('failed');
    });

    it('leaves a task its worker already closed as it is', () => {
      const run = storedRun(OTHER, ['running']);
      records.decideApproval(run.taskId, 'approved', ACTOR.nick);
      tasks.claimForWorker(run.taskId, run.sessionId);
      cancelByCreator(run.taskId);
      expect(restart()).toEqual({ failed: 1, kept: 0 });
      expect(records.getTask(run.taskId)?.state).toBe('canceled');
    });

    it('one run it cannot fail is logged with its key revoked, and the rest go on', () => {
      const stuck = storedRun(OTHER, ['running']);
      const other = storedRun(THIRD, ['running']);
      vi.spyOn(runs, 'move').mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      expect(restart()).toEqual({ failed: 1, kept: 0 });
      expect(runs.get(stuck.id)?.state).toBe('running');
      expect(keyRevoked(stuck.sessionId)).toBe(true);
      expect(runs.get(other.id)?.state).toBe('failed');
      expect(logs).toHaveBeenCalledWith('error', 'worker reconcile failed', {
        runId: stuck.id,
        error: 'Error',
      });
      // The tick tries it again, so it doesn't hold its slot until the next restart.
      supervisor.tick();
      expect(runs.get(stuck.id)).toMatchObject({ state: 'failed', lastError: 'broker restarted' });
      expect(runs.active()).toEqual([]);
    });

    it('a run whose last step fails is left whole, then failed on the next tick', async () => {
      const { task, run } = await hibernated({}, { start: 'hang' });
      answer(run.sessionId);
      await settled(run.id, 'resuming');
      const fail = vi.spyOn(tasks, 'failForWorker').mockImplementation(() => {
        throw new Error('database is locked');
      });
      expect(restart()).toEqual({ failed: 0, kept: 0 });
      supervisor.tick();
      expect(fail).toHaveBeenCalledTimes(2);
      expect(runs.get(run.id)?.state).toBe('resuming');
      expect(store.undeliveredOutcomes(run.sessionId)).toEqual([]);
      expect(records.getTask(task.id)).toMatchObject({ state: 'working', holder: run.sessionId });
      // Its key is revoked, once, whatever else fails.
      expect(count('session.key_revoked')).toBe(1);
      fail.mockRestore();
      supervisor.tick();
      expect(runs.get(run.id)?.state).toBe('failed');
      expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
      expect(records.getTask(task.id)?.state).toBe('failed');
    });

    it("a lost worker's key that can't be revoked at start is revoked by the tick, once", async () => {
      const { run } = await hibernated({}, { start: 'hang' });
      answer(run.sessionId);
      await settled(run.id, 'resuming');
      const revoke = vi.spyOn(service, 'revokeKey').mockImplementation(() => {
        throw new Error('database is locked');
      });
      const fail = vi.spyOn(tasks, 'failForWorker').mockImplementation(() => {
        throw new Error('database is locked');
      });
      expect(restart()).toEqual({ failed: 0, kept: 0 });
      expect(count('session.key_revoked')).toBe(0);
      expect(() => tasks.listTasks(asWorker(1))).not.toThrow();
      revoke.mockRestore();
      supervisor.tick();
      expect(runs.get(run.id)?.state).toBe('resuming');
      expect(() => tasks.listTasks(asWorker(1))).toThrow();
      fail.mockRestore();
      supervisor.tick();
      expect(runs.get(run.id)?.state).toBe('failed');
      // Failed at last, it's forgotten: later ticks don't touch it.
      const read = vi.spyOn(runs, 'get');
      supervisor.tick();
      expect(read).not.toHaveBeenCalledWith(run.id);
    });

    it("the tick never fails this broker's own runs", async () => {
      restart();
      scripts.push({ prompt: 'hang' });
      const { runId } = supervisor.spawn(approved(newTask()));
      await settled(runId, 'running');
      supervisor.tick();
      expect(runs.get(runId)?.state).toBe('running');
    });
  });
});
