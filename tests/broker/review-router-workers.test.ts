import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../../src/broker/budget.ts';
import type { PullRequestReviewSummary } from '../../src/broker/github.ts';
import { Inbox } from '../../src/broker/inbox.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { Notifier, Questions } from '../../src/broker/questions.ts';
import {
  findPostedReview,
  REVIEW_THRESHOLDS,
  ReviewRouter,
} from '../../src/broker/review-router.ts';
import { BusService } from '../../src/broker/service.ts';
import { DM_TARGET, Store } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { TaskSlack } from '../../src/broker/task-slack.ts';
import { TaskStore, type NewTask, type TaskRecord } from '../../src/broker/task-store.ts';
import { TaskService } from '../../src/broker/tasks.ts';
import { WORKER_KEY_NAME, WORKER_SESSION_NAME } from '../../src/broker/workers/acp-adapter.ts';
import { ManagedPolicyError } from '../../src/broker/workers/managed-policy.ts';
import { WorkerRepos } from '../../src/broker/workers/repos.ts';
import { WorkerRunStore, type WorkerRunRecord } from '../../src/broker/workers/run-store.ts';
import { WorkerSupervisor } from '../../src/broker/workers/supervisor.ts';
import { WORKER_CAPS, WorkerFailure } from '../../src/broker/workers/types.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';
import { FakeAdapter, type FakeScript } from './workers/fake-adapter.ts';

// #200 Task 5 (#315): read-only workers for auto-approved reviews nobody claims.

const wiredPolicy = vi.hoisted(() => vi.fn<() => Promise<void>>(() => Promise.resolve()));
vi.mock('../../src/broker/workers/factory.ts', async (original) => ({
  ...(await original<typeof import('../../src/broker/workers/factory.ts')>()),
  checkWorkerPolicy: wiredPolicy,
}));

const HEAD = 'a'.repeat(40);
const ROOT = 'C:\\repos\\agent-bus';
const OTHER = 'C:\\repos\\other';
const THIRD = 'C:\\repos\\third';
const { claimWindowMs, reviewDeadlineMs, hookMs } = REVIEW_THRESHOLDS;
const REVIEW_LINK = 'https://github.com/octo/agent-bus/pull/42#pullrequestreview-7';

let store: Store;
let service: BusService;
let records: TaskStore;
let runs: WorkerRunStore;
let tasks: TaskService;
let supervisor: WorkerSupervisor;
let deps: ConstructorParameters<typeof WorkerSupervisor>[0];
let router: ReviewRouter;
let now: Date;
let author: string;
let scripts: FakeScript[];
let adapters: FakeAdapter[];
const checkPolicy = vi.fn<() => Promise<void>>();
const listReviews = vi.fn<(repo: string, number: number) => Promise<PullRequestReviewSummary[]>>();

beforeEach(() => {
  now = new Date('2026-12-21T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  records = new TaskStore(store, () => now);
  runs = new WorkerRunStore(store, () => now);
  const queue = { kick: () => undefined };
  const editor = { update: () => undefined };
  const common = { store, queue, editor, humanUserId: USER_ID, log: silentLogger, now: () => now };
  const notifier = new Notifier();
  const questions = new Questions({ ...common, notifier });
  const taskInbox = new TaskInbox(store, () => now);
  const inbox = new Inbox({
    ...common,
    reactions: { add: () => undefined },
    questions,
    notifier,
    taskInbox,
  });
  const taskSlack = new TaskSlack({ ...common, service });
  const wake = (id: string) => notifier.notify(id);
  tasks = new TaskService(store, service, () => now, taskSlack, wake);
  scripts = [];
  adapters = [];
  checkPolicy.mockReset().mockResolvedValue(undefined);
  listReviews.mockReset().mockResolvedValue([]);
  const github = { listPullRequestReviews: listReviews };
  deps = {
    store,
    runs,
    tasks,
    taskSlack,
    service,
    repos: new WorkerRepos([
      { root: ROOT, project: 'agent-bus' },
      { root: OTHER, project: 'other' },
      { root: THIRD, project: 'third' },
    ]),
    config: {
      port: 4123,
      dataDir: 'C:\\data',
      tokens: { claude: TOKENS.claude },
      slack: { botToken: 'xoxb-test-bot', appToken: 'xapp-test-app', userId: USER_ID },
    },
    checkPolicy,
    factory: () => {
      const adapter = new FakeAdapter(scripts.shift() ?? {});
      adapters.push(adapter);
      return Promise.resolve(adapter);
    },
    now: () => now,
    bridgeEntry: 'C:\\repos\\agent-bus\\src\\cli\\mcp-bridge.ts',
    port: 4123,
    log: silentLogger,
    inbox,
    taskInbox,
    notifier,
    questions,
    realpath: (p) => p,
    beforeComplete: async (task) => (await findPostedReview(task, github)) !== undefined,
  };
  supervisor = new WorkerSupervisor(deps);
  router = new ReviewRouter({
    tasks: records,
    budget: new Budget(store, () => now),
    now: () => now,
    followUp: {
      store,
      events: taskSlack,
      github,
      wake,
      log: silentLogger,
      onClaimTimeout: (task) => supervisor.takeUnclaimedReview(task),
      workerEnded: (sessionId) => supervisor.hasEnded(sessionId),
    },
  });
  author = service.register({ platform: 'antigravity', purpose: 'x', project: 'agent-bus' }).session
    .id;
});

afterEach(async () => {
  vi.useRealTimers();
  await supervisor.stopAll();
  store.close();
});

const pass = (ms: number) => {
  now = new Date(now.getTime() + ms);
};
const posted = (): PullRequestReviewSummary => ({
  id: 7,
  commitId: HEAD,
  body: '<!-- ai-review -->\n\nNo findings.',
  state: 'COMMENTED',
  submittedAt: now.toISOString(),
});

/** An auto-approved review for Claude's pool, of an Antigravity PR unless `authorPlatform` says so. */
function review(over: Partial<NewTask> = {}, authorPlatform: Platform = 'antigravity'): TaskRecord {
  return records.insertAutoApprovedTask({
    createdBy: author,
    title: 'Review',
    brief: 'Review it',
    targetSession: null,
    targetPlatform: 'claude',
    targetProject: 'agent-bus',
    approvalExpiresAt: now,
    kind: 'review',
    review: { repo: 'octo/agent-bus', prNumber: 42, headSha: HEAD, authorPlatform, attempts: [] },
    ...over,
  });
}
function get(task: TaskRecord): TaskRecord {
  const found = records.getTask(task.id);
  if (!found) throw new Error('no task');
  return found;
}
const attempts = (task: TaskRecord) =>
  get(task).review?.attempts.map((a) => [a.platform, a.route, a.outcome]);
function onlyRun(task: TaskRecord): WorkerRunRecord {
  const [run, ...more] = runs.forTask(task.id);
  if (!run || more.length > 0)
    throw new Error(`expected one run, got ${more.length + (run ? 1 : 0)}`);
  return run;
}
const dms = () =>
  Number(store.db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE target = ?').get(DM_TARGET)?.n);
const revoked = (sessionId: string) =>
  Number(
    store.db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE kind = 'session.key_revoked' AND session_id = ?",
      )
      .get(sessionId)?.n,
  );

/** A review whose claim window ran out, and the tick that starts its worker. */
async function started(script: FakeScript, over: Partial<NewTask> = {}): Promise<TaskRecord> {
  scripts.push(script);
  const task = review(over);
  pass(claimWindowMs + 1);
  await router.tick();
  await vi.waitFor(() => expect(onlyRun(task).state).not.toBe('starting'));
  return task;
}
const ended = (task: TaskRecord, state: WorkerRunRecord['state']) =>
  vi.waitFor(() => expect(onlyRun(task).state).toBe(state));

/** The worker's own update_task, with the key its bridge got. */
function update(task: TaskRecord, over: Partial<Parameters<TaskService['updateTask']>[0]> = {}) {
  const env = adapters.at(-1)?.startOptions?.mcpServers[0]?.env ?? [];
  return {
    platform: 'claude' as const,
    session: onlyRun(task).sessionId,
    key: env.find((entry) => entry.value.startsWith('abk_'))?.value,
    task: task.id,
    state: 'completed' as const,
    result: { text: 'Posted.', links: [REVIEW_LINK] },
    ...over,
  };
}

/** A run recorded with no process, to fill a cap. */
function fillerRun(root: string, state?: 'failed'): void {
  const task = records.insertTask({
    createdBy: author,
    title: 'Other',
    brief: 'Other',
    targetSession: null,
    targetPlatform: 'claude',
    targetProject: 'other',
    approvalExpiresAt: now,
  });
  const { session } = service.registerWorker({
    platform: 'claude',
    project: 'other',
    taskId: task.id,
  });
  const run = runs.insert({
    taskId: task.id,
    sessionId: session.id,
    platform: 'claude',
    mode: 'read_only',
    repoRoot: root,
  });
  if (state) runs.move(run.id, 'starting', state);
}

describe('an unclaimed auto-approved review', () => {
  it('gets one read-only worker, and completes once its marked review is on GitHub', async () => {
    let finish: (turn: { stopReason: 'end_turn'; text: string; truncated: boolean }) => void = () =>
      undefined;
    const task = await started({ prompt: new Promise((resolve) => (finish = resolve)) });
    expect(checkPolicy).toHaveBeenCalledOnce();
    expect(adapters[0]?.startOptions).toMatchObject({ mode: 'read_only', cwd: ROOT });
    expect(onlyRun(task).mode).toBe('read_only');
    expect(get(task)).toMatchObject({ state: 'working', holder: onlyRun(task).sessionId });
    pass(claimWindowMs + 1);
    await router.tick();
    await router.tick();
    expect(adapters).toHaveLength(1);
    listReviews.mockResolvedValue([posted()]);
    finish({ stopReason: 'end_turn', text: `Posted ${REVIEW_LINK}`, truncated: false });
    await ended(task, 'completed');
    expect(get(task)).toMatchObject({ state: 'completed', result: { links: [REVIEW_LINK] } });
    expect(records.notices(author)).toEqual([{ taskId: task.id, notice: 'completed' }]);
    expect(dms()).toBe(0);
  });

  it('sent to a named session is opened to the pool for its worker', async () => {
    const named = service.register({ platform: 'claude', purpose: 'x', project: 'agent-bus' });
    const task = await started({ prompt: 'hang' }, { targetSession: named.session.id });
    expect(get(task)).toMatchObject({ targetSession: null, holder: onlyRun(task).sessionId });
  });

  it('starts no worker for a review someone claims during the policy check', async () => {
    const named = service.register({ platform: 'claude', purpose: 'x', project: 'agent-bus' });
    const task = review();
    pass(claimWindowMs + 1);
    checkPolicy.mockImplementation(() => {
      const by = named.session.id;
      records.moveTask(task.id, { from: 'submitted', to: 'working', by, holder: by });
      return Promise.resolve();
    });
    await router.tick();
    expect(get(task)).toMatchObject({ state: 'working', holder: named.session.id });
    expect(runs.forTask(task.id)).toEqual([]);
    expect(attempts(task)).toEqual([]);
  });

  it('never starts a Claude worker for a Claude-authored PR', async () => {
    const task = review({ targetPlatform: 'antigravity' }, 'claude');
    for (let i = 0; i < 5; i++) {
      pass(claimWindowMs + 1);
      await router.tick();
    }
    expect(get(task).state).toBe('failed');
    expect(attempts(task)?.map(([platform]) => platform)).not.toContain('claude');
    const forced = { ...review(), review: { ...task.review, authorPlatform: 'claude' } };
    expect(supervisor.canSpawnApproved(forced as TaskRecord)).toBe('own_platform');
    expect(adapters).toEqual([]);
  });

  it('only an auto-approved review may get a worker without a click', () => {
    const plain = records.insertTask({
      createdBy: author,
      title: 'Read',
      brief: 'Read',
      targetSession: null,
      targetPlatform: 'claude',
      targetProject: 'agent-bus',
      approvalExpiresAt: now,
    });
    records.decideApproval(plain.id, 'approved', 'nick');
    expect(supervisor.canSpawnApproved(get(plain))).toBe('not_review');
    expect(() => supervisor.spawnApprovedReadOnly(get(plain))).toThrow('not_review');
  });
});

describe('a worker that is refused', () => {
  it.each([
    ['repo_busy', () => fillerRun(ROOT)],
    [
      'global_cap',
      () => {
        fillerRun(OTHER);
        fillerRun(THIRD);
      },
    ],
    [
      'hourly_cap',
      () => {
        for (let i = 0; i < WORKER_CAPS.startsPerHour; i++) fillerRun(OTHER, 'failed');
      },
    ],
  ])('(%s) passes the review on in the same tick, once', async (refusal, fill) => {
    fill();
    const task = review();
    pass(claimWindowMs + 1);
    expect(supervisor.canSpawnApproved(task)).toBe(refusal);
    await router.tick();
    expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
    expect(attempts(task)).toEqual([
      ['claude', 'session', 'claim_timeout'],
      ['claude', 'worker', 'skipped_unavailable'],
    ]);
    // Claude had its turn: a freed cap doesn't bring the review back to it.
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('copilot');
    expect(adapters).toEqual([]);
    expect(dms()).toBe(0);
  });

  it('(no worker repo) passes the review on', async () => {
    const task = review({ targetProject: 'nowhere' });
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    expect(attempts(task)?.at(-1)).toEqual(['claude', 'worker', 'skipped_unavailable']);
  });

  it('(managed policy) passes the review on without its details', async () => {
    checkPolicy.mockRejectedValue(new ManagedPolicyError('present', 'C:\\secret-path'));
    const task = review();
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    expect(attempts(task)?.at(-1)).toEqual(['claude', 'worker', 'worker_failed']);
    expect(JSON.stringify(store.db.prepare('SELECT data FROM events').all())).not.toContain(
      'secret-path',
    );
    expect(runs.forTask(task.id)).toEqual([]);
    expect(dms()).toBe(0);
  });

  it('changes nothing about the task when the spawn itself refuses', () => {
    const named = service.register({ platform: 'claude', purpose: 'x', project: 'agent-bus' });
    const task = review({ targetSession: named.session.id });
    fillerRun(ROOT);
    expect(() => supervisor.spawnApprovedReadOnly(task)).toThrow('repo_busy');
    expect(get(task)).toEqual(task);
  });

  it('passes the review on when the check never settles, and a late answer starts nothing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let settle: () => void = () => undefined;
    checkPolicy.mockReturnValue(new Promise((resolve) => (settle = resolve)));
    const task = review();
    pass(claimWindowMs + 1);
    const ticking = router.tick();
    await vi.advanceTimersByTimeAsync(hookMs - 1);
    expect(get(task)).toEqual(task);
    await vi.advanceTimersByTimeAsync(1);
    await ticking;
    expect(get(task).targetPlatform).toBe('codex');
    settle();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs.forTask(task.id)).toEqual([]);
    expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
  });
});

describe('a worker that ends without a posted review', () => {
  it.each<[string, FakeScript]>([
    ['its turn ends', {}],
    ['it stops early', { prompt: { stopReason: 'max_tokens', text: '', truncated: false } }],
    ['it crashes', { prompt: new WorkerFailure('exited', 'gone') }],
    ['it cannot start', { start: new WorkerFailure('refused', 'no', 'policy_present') }],
  ])('hands the review to the next platform when %s', async (_what, script) => {
    const task = await started(script);
    await ended(task, 'failed');
    expect(get(task).state).toBe('working');
    await router.tick();
    expect(get(task)).toMatchObject({
      state: 'submitted',
      holder: null,
      targetPlatform: 'codex',
      result: null,
    });
    expect(attempts(task)).toEqual([['claude', 'worker', 'worker_failed']]);
    expect(store.latestEventOfKind('task.review_fallback')?.data).toMatchObject({
      from: 'claude',
      to: 'codex',
      reason: 'worker_failed',
    });
    expect(records.notices(author)).toEqual([]);
    expect(dms()).toBe(0);
  });

  it('completes the review if it crashed after posting', async () => {
    const task = await started({ prompt: new WorkerFailure('exited', 'gone') });
    await ended(task, 'failed');
    listReviews.mockResolvedValue([posted()]);
    await router.tick();
    expect(get(task)).toMatchObject({ state: 'completed', result: { links: [REVIEW_LINK] } });
  });

  it('completes the review if it only shows up after the review was passed on', async () => {
    const task = await started({});
    await ended(task, 'failed');
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    listReviews.mockResolvedValue([posted()]);
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task).state).toBe('completed');
  });

  it('is asked about again, not failed, when GitHub could not be asked at its end', async () => {
    listReviews.mockRejectedValue(new Error('GitHub answered 503'));
    const task = await started({});
    await ended(task, 'failed');
    await router.tick();
    expect(get(task).state).toBe('working');
    listReviews.mockResolvedValue([posted()]);
    await router.tick();
    expect(get(task).state).toBe('completed');
  });

  it('is given up after two deadlines of GitHub errors', async () => {
    listReviews.mockRejectedValue(new Error('GitHub answered 503'));
    const task = await started({});
    await ended(task, 'failed');
    pass(2 * reviewDeadlineMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
  });

  it('is followed up after a broker restart', async () => {
    const task = await started({ prompt: 'hang' });
    // A second supervisor stands in for the next broker.
    const next = new WorkerSupervisor(deps);
    expect(next.reconcile()).toMatchObject({ failed: 1 });
    expect(get(task).state).toBe('working');
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    expect(attempts(task)).toEqual([['claude', 'worker', 'worker_failed']]);
    await next.stopAll();
  });
});

describe("a worker's update_task on its review", () => {
  it('completes it only once the marked review is on GitHub', async () => {
    const task = await started({ prompt: 'hang' });
    await expect(tasks.updateTaskChecked(update(task))).rejects.toMatchObject({
      code: 'bad_state',
    });
    listReviews.mockRejectedValue(new Error('GitHub answered 503'));
    await expect(tasks.updateTaskChecked(update(task))).rejects.toMatchObject({
      code: 'bad_state',
    });
    expect(get(task)).toMatchObject({ state: 'working', result: null });
    listReviews.mockResolvedValue([{ ...posted(), commitId: 'b'.repeat(40) }]);
    await expect(tasks.updateTaskChecked(update(task))).rejects.toThrow('GitHub');
    listReviews.mockResolvedValue([posted()]);
    expect((await tasks.updateTaskChecked(update(task))).state).toBe('completed');
  });

  it('is refused unchecked, and asks GitHub nothing for a caller without its key', async () => {
    const task = await started({ prompt: 'hang' });
    listReviews.mockResolvedValue([posted()]);
    expect(() => tasks.updateTask(update(task))).toThrow('GitHub');
    await expect(
      tasks.updateTaskChecked(update(task, { key: `abk_${'x'.repeat(43)}` })),
    ).rejects.toMatchObject({ code: 'bad_key' });
    expect(listReviews).not.toHaveBeenCalled();
    expect(get(task).state).toBe('working');
  });

  it('is refused when the review was taken back while GitHub was asked', async () => {
    const task = await started({ prompt: 'hang' });
    const { sessionId } = onlyRun(task);
    listReviews.mockImplementation(() => {
      const move = { from: 'working', to: 'submitted', by: 'agent-bus' } as const;
      records.moveTask(task.id, { ...move, expectedHolder: sessionId });
      return Promise.resolve([posted()]);
    });
    await expect(tasks.updateTaskChecked(update(task))).rejects.toThrow();
    expect(get(task)).toMatchObject({ state: 'submitted', result: null });
  });

  it.each(['failed', 'submitted'] as const)(
    "can't end it as %s, which would skip the next reviewer",
    async (state) => {
      const task = await started({ prompt: 'hang' });
      const input = update(task, { state, note: 'Cannot post', result: undefined });
      await expect(tasks.updateTaskChecked(input)).rejects.toThrow('End your turn');
      expect(get(task).state).toBe('working');
    },
  );
});

describe('a review taken back from its worker', () => {
  it("ends the worker's run, and starts no second one", async () => {
    const task = await started({ prompt: 'hang' });
    const { sessionId } = onlyRun(task);
    pass(reviewDeadlineMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    expect(attempts(task)).toEqual([['claude', 'worker', 'review_timeout']]);
    supervisor.tick();
    await ended(task, 'canceled');
    await vi.waitFor(() => expect(adapters[0]?.calls.slice(-2)).toEqual(['cancel', 'close']));
    expect(revoked(sessionId)).toBe(1);
    expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
    for (let i = 0; i < 3; i++) {
      pass(claimWindowMs + 1);
      await router.tick();
    }
    expect(get(task).state).toBe('failed');
    expect(adapters).toHaveLength(1);
  });

  it('stays completed when its review turned up late, and the run still ends', async () => {
    const task = await started({ prompt: 'hang' });
    pass(reviewDeadlineMs + 1);
    await router.tick();
    listReviews.mockResolvedValue([posted()]);
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task)).toMatchObject({ state: 'completed', holder: null });
    supervisor.tick();
    await ended(task, 'canceled');
    expect(get(task)).toMatchObject({ state: 'completed', result: { links: [REVIEW_LINK] } });
  });

  it('ends a run that waits hibernated for an answer', async () => {
    const task = review();
    const script: FakeScript = {
      onPrompt: () => {
        supervisor.hibernate(get(task).holder ?? '', 'question');
      },
    };
    scripts.push(script);
    pass(claimWindowMs + 1);
    await router.tick();
    await ended(task, 'hibernated');
    await router.tick();
    expect(get(task).state).toBe('working');
    pass(reviewDeadlineMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    supervisor.tick();
    await ended(task, 'canceled');
    expect(revoked(onlyRun(task).sessionId)).toBe(1);
  });

  it('refuses a second worker on one platform for the same review', async () => {
    const task = await started({ prompt: 'hang' });
    const { sessionId } = onlyRun(task);
    const move = { from: 'working', to: 'submitted', by: 'nick' } as const;
    records.moveTask(task.id, { ...move, expectedHolder: sessionId });
    expect(supervisor.canSpawnApproved(get(task))).toBe('already_ran');
  });
});

describe('the broker', () => {
  it('wires the router, the worker supervisor and the GitHub check together', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'agent-bus-review-workers-'));
    const root = path.join(dataDir, 'agent-bus');
    await mkdir(root);
    const broker = await startBroker(
      {
        port: 0,
        dataDir,
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
        workerRepos: [root],
      },
      {
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection: null,
        queueOptions: { minIntervalMs: 0 },
        digest: null,
        tickMs: 20,
        github: {
          mergedPullRequests: () => Promise.reject(new Error('unused')),
          getPullRequest: () => Promise.resolve(null),
          listPullRequestReviews: listReviews,
        },
        workerFactory: () => {
          const adapter = new FakeAdapter({ prompt: 'hang' });
          adapters.push(adapter);
          return Promise.resolve(adapter);
        },
      },
    );
    try {
      const creator = broker.service.register({
        platform: 'antigravity',
        purpose: 'x',
        project: 'agent-bus',
      });
      const real = new TaskStore(broker.store);
      const task = real.insertAutoApprovedTask({
        createdBy: creator.session.id,
        title: 'Review',
        brief: 'Review it',
        targetSession: null,
        targetPlatform: 'claude',
        targetProject: 'agent-bus',
        approvalExpiresAt: new Date(),
        kind: 'review',
        review: {
          repo: 'octo/agent-bus',
          prNumber: 42,
          headSha: HEAD,
          authorPlatform: 'antigravity',
          attempts: [],
        },
      });
      const opened = new Date(Date.now() - claimWindowMs - 1000).toISOString();
      broker.store.db.prepare('UPDATE tasks SET open_since = ? WHERE id = ?').run(opened, task.id);
      await vi.waitFor(() => expect(adapters[0]?.calls).toContain('prompt'), 4000);
      const env = adapters[0]?.startOptions?.mcpServers[0]?.env ?? [];
      const value = (name: string) => env.find((entry) => entry.name === name)?.value;
      const worker = new Client({ name: 'worker', version: '0' });
      await worker.connect(
        new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${broker.port}/mcp`), {
          requestInit: { headers: { authorization: `Bearer ${TOKENS.claude}` } },
        }),
      );
      const complete = () =>
        worker.callTool({
          name: 'update_task',
          arguments: {
            session: value(WORKER_SESSION_NAME),
            key: value(WORKER_KEY_NAME),
            task: task.id,
            state: 'completed',
            result_text: 'Posted.',
          },
        });
      try {
        listReviews.mockResolvedValue([]);
        expect((await complete()).isError).toBe(true);
        expect(real.getTask(task.id)?.state).toBe('working');
        listReviews.mockResolvedValue([{ ...posted(), submittedAt: new Date().toISOString() }]);
        expect((await complete()).isError).toBeFalsy();
      } finally {
        await worker.close();
      }
      expect(real.getTask(task.id)?.state).toBe('completed');
      expect(wiredPolicy).toHaveBeenCalledOnce();
      expect(adapters).toHaveLength(1);
      expect(adapters[0]?.startOptions).toMatchObject({ mode: 'read_only' });
      expect(listReviews).toHaveBeenCalledWith('octo/agent-bus', 42);
    } finally {
      await broker.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
