import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../../src/broker/budget.ts';
import type { GitHubApi, PullRequestReviewSummary } from '../../src/broker/github.ts';
import { Inbox } from '../../src/broker/inbox.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { Notifier, Questions } from '../../src/broker/questions.ts';
import { ReviewPostError, type ReviewApp } from '../../src/broker/github-app.ts';
import { ReviewPoster } from '../../src/broker/review-poster.ts';
import { REVIEW_THRESHOLDS, ReviewRouter } from '../../src/broker/review-router.ts';
import { REVIEW_MAX } from '../../src/broker/review-tasks.ts';
import { BusService } from '../../src/broker/service.ts';
import { DM_TARGET, Store } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { TaskSlack } from '../../src/broker/task-slack.ts';
import { TaskStore, type NewTask, type TaskRecord } from '../../src/broker/task-store.ts';
import { TASK_LIMITS, TaskService } from '../../src/broker/tasks.ts';
import { WORKER_KEY_NAME, WORKER_SESSION_NAME } from '../../src/broker/workers/acp-adapter.ts';
import { ManagedPolicyError } from '../../src/broker/workers/managed-policy.ts';
import { WorkerRepos } from '../../src/broker/workers/repos.ts';
import { WorkerRunStore, type WorkerRunRecord } from '../../src/broker/workers/run-store.ts';
import { WorkerSupervisor, type ReviewInput } from '../../src/broker/workers/supervisor.ts';
import { WORKER_CAPS, WorkerFailure } from '../../src/broker/workers/types.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { APP_KEY, FakeSlack, TOKENS, USER_ID } from './fakes.ts';
import { connectMcp } from './mcp-harness.ts';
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
/** Where the fake checkouts are (#485). */
const slotOf = (taskId: string) => `C:\\data\\worktrees\\.reviews\\${taskId}-00000000`;
const INPUT: ReviewInput = { text: '', rules: '', checkout: slotOf('t-000000') };
const { claimWindowMs, reviewDeadlineMs, hookMs } = REVIEW_THRESHOLDS;
const REVIEW_LINK = 'https://github.com/octo/agent-bus/pull/42#pullrequestreview-7';

const REVIEW_TEXT = '0 blocking findings, 0 non-blocking.';

/** The checkouts on the fake disk. */
let onDisk: Set<string>;
type Checkouts = NonNullable<ConstructorParameters<typeof WorkerSupervisor>[0]['reviewCheckouts']>;
const createCheckout = vi.fn<Checkouts['create']>();
const sweep = vi.fn<Checkouts['sweep']>();
const reviewCheckouts: Checkouts = {
  allocate: slotOf,
  create: createCheckout,
  exists: (slot) => Promise.resolve(onDisk.has(slot)),
  remove: (slot) => {
    onDisk.delete(slot);
    return Promise.resolve();
  },
  sweep,
};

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

const postReview = vi.fn<ReviewApp['postReview']>();
const getMaterial = vi.fn<GitHubApi['getReviewMaterial']>();
const getPullRequest: GitHubApi['getPullRequest'] = (repo, number) =>
  Promise.resolve({
    repo,
    number,
    state: 'open',
    headSha: HEAD,
    url: REVIEW_LINK,
    author: 'octocat',
  });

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
  postReview.mockReset().mockResolvedValue(REVIEW_LINK);
  getMaterial.mockReset().mockResolvedValue({
    title: 'Add x',
    body: 'Part of #1',
    baseRef: 'main',
    diff: 'THE-DIFF',
    issues: [],
  });
  onDisk = new Set();
  createCheckout.mockReset().mockImplementation((slot) => {
    onDisk.add(slot);
    return Promise.resolve('THE-RULES');
  });
  sweep.mockReset().mockResolvedValue(0);
  const github = {
    listPullRequestReviews: listReviews,
    getReviewMaterial: getMaterial,
    getPullRequest,
  };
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
    reviewCheckouts,
    reviews: new ReviewPoster(
      github,
      { ownLogin: () => Promise.resolve('octocat'), postReview },
      { authors: ['octocat'], prAuthorApp: undefined, tasks: records },
    ),
  };
  supervisor = new WorkerSupervisor(deps);
  // After Claude, Codex is asked, then Copilot, then Antigravity: a fixed clock keeps these fresh.
  const startedAt = now;
  const budget = new Budget(store, () => startedAt);
  for (const [platform, usedPercent] of [
    ['codex', 10],
    ['copilot', 20],
  ] as const) {
    budget.record(platform, 'self-reported', [
      { window: 'weekly', usedPercent, windowMinutes: null, resetsAt: null },
    ]);
  }
  router = new ReviewRouter({
    tasks: records,
    budget,
    now: () => now,
    followUp: {
      store,
      events: taskSlack,
      github,
      reviewAuthors: ['octocat'],
      prAuthorApp: undefined,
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
  author: 'octocat',
  authorAssociation: 'OWNER',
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
    result: { text: REVIEW_TEXT, links: [] },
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
    expect(adapters[0]?.startOptions).toMatchObject({ mode: 'read_only', cwd: slotOf(task.id) });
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

  describe('and one unmarked review for two tasks (#321)', () => {
    type Turn = { stopReason: 'end_turn'; text: string; truncated: boolean };
    const turn: Turn = { stopReason: 'end_turn', text: 'I could not post.', truncated: false };

    async function held() {
      let finish: (turn: Turn) => void = () => undefined;
      const task = await started({ prompt: new Promise((resolve) => (finish = resolve)) });
      const by = service.register({ platform: 'codex', purpose: 'x', project: 'agent-bus' });
      const other = review({ targetPlatform: 'codex' });
      const { id } = by.session;
      records.moveTask(other.id, { from: 'submitted', to: 'working', by: id, holder: id });
      const report = () =>
        tasks.updateTask({
          platform: 'codex',
          session: id,
          key: by.key,
          task: other.id,
          state: 'completed',
          result: { text: 'Done', links: [REVIEW_LINK] },
        });
      return { task, other, report, finish: () => finish(turn) };
    }

    it('names the review that counted when the turn ends, so no other task takes it', async () => {
      const { task, other, report, finish } = await held();
      listReviews.mockResolvedValue([posted()]);
      finish();
      await ended(task, 'completed');
      expect(get(task)).toMatchObject({ state: 'completed', result: { links: [REVIEW_LINK] } });
      expect(report).toThrow(/its own review/);
      expect(get(other).state).toBe('working');
    });

    it('refuses update_task if the other task took the review once it was posted (#333)', async () => {
      const { task, other, report } = await held();
      postReview.mockImplementationOnce(() => {
        report();
        return Promise.resolve(REVIEW_LINK);
      });
      await expect(tasks.updateTaskChecked(update(task))).rejects.toThrow(/its own review/);
      expect(get(other).state).toBe('completed');
      expect(get(task).state).toBe('working');
    });

    it('completes nothing at the turn end if the other task took it meanwhile', async () => {
      const { task, other, report, finish } = await held();
      // Taken after this worker's check read the finished tasks, before it completes.
      const { completeForWorker } = tasks;
      vi.spyOn(tasks, 'completeForWorker').mockImplementationOnce((...args) => {
        report();
        return completeForWorker.apply(tasks, args);
      });
      listReviews.mockResolvedValue([posted()]);
      finish();
      await ended(task, 'completed');
      expect(get(other).state).toBe('completed');
      expect(get(task).state).toBe('working');
      await router.tick();
      expect(get(task).state).not.toBe('completed');
      expect(attempts(task)).toContainEqual(['claude', 'worker', 'worker_failed']);
    });
  });

  it('approved by hand keeps its result when that cites an earlier review (#321)', async () => {
    const earlier = review();
    records.completeUnclaimedReview(earlier.id, 'Done', { text: 'Done', links: [REVIEW_LINK] });
    const text = `Findings 1-3 of ${REVIEW_LINK} are fixed.`;
    scripts.push({ prompt: Promise.resolve({ stopReason: 'end_turn', text, truncated: false }) });
    const { review: details } = get(earlier);
    const task = records.insertTask({
      createdBy: author,
      title: 'Review',
      brief: 'Review it',
      targetSession: null,
      targetPlatform: 'claude',
      targetProject: 'agent-bus',
      approvalExpiresAt: now,
      kind: 'review',
      review: details ?? undefined,
    });
    records.decideApproval(task.id, 'approved', 'nick');
    supervisor.spawn(get(task));
    await ended(task, 'completed');
    expect(get(task)).toMatchObject({ state: 'completed', result: { text } });
    expect(records.notices(author)).toContainEqual({ taskId: task.id, notice: 'completed' });
  });

  describe("approved by hand, whose text cites an open task's review (#333)", () => {
    const text = `Findings 1-3 of ${REVIEW_LINK} are fixed.`;
    const prompt = () =>
      Promise.resolve({ stopReason: 'end_turn' as const, text, truncated: false });

    /** An attended review in work, and one a person approved, with its worker running. */
    async function cited(script: FakeScript) {
      const by = service.register({ platform: 'codex', purpose: 'x', project: 'agent-bus' });
      const { id } = by.session;
      const open = review({ targetPlatform: 'codex' });
      records.moveTask(open.id, { from: 'submitted', to: 'working', by: id, holder: id });
      const task = records.insertTask({
        createdBy: author,
        title: 'Review',
        brief: 'Review it',
        targetSession: null,
        targetPlatform: 'claude',
        targetProject: 'agent-bus',
        approvalExpiresAt: now,
        kind: 'review',
        review: get(open).review ?? undefined,
      });
      records.decideApproval(task.id, 'approved', 'nick');
      scripts.push(script);
      supervisor.spawn(get(task));
      const report = () =>
        tasks.updateTask({
          platform: 'codex',
          session: id,
          key: by.key,
          task: open.id,
          state: 'completed',
          result: { text: 'Done', links: [REVIEW_LINK] },
        });
      return { open, task, report };
    }
    /** The worker's result, recorded at its turn end or by its own update_task. */
    const ways: [string, () => Promise<Awaited<ReturnType<typeof cited>>>][] = [
      [
        'its turn end',
        async () => {
          const made = await cited({ prompt: prompt() });
          await ended(made.task, 'completed');
          return made;
        },
      ],
      [
        'update_task',
        async () => {
          const made = await cited({ prompt: 'hang' });
          await vi.waitFor(() => expect(onlyRun(made.task).state).toBe('running'));
          await tasks.updateTaskChecked(update(made.task, { result: { text, links: [] } }));
          return made;
        },
      ],
    ];

    it.each(ways)('by %s, leaves that review to its own reviewer', async (_way, complete) => {
      const { open, task, report } = await complete();
      expect(get(task)).toMatchObject({ state: 'completed', result: { text } });
      expect(report().state).toBe('completed');
      expect(get(open).result?.links).toEqual([REVIEW_LINK]);
    });

    it.each(ways)('by %s, leaves that review to the router', async (_way, complete) => {
      const { open, task } = await complete();
      expect(get(task).state).toBe('completed');
      listReviews.mockResolvedValue([posted()]);
      pass(reviewDeadlineMs + 1);
      await router.tick();
      expect(get(open)).toMatchObject({ state: 'completed', result: { links: [REVIEW_LINK] } });
    });

    it('naming no review, does not hold back one posted while it was open', async () => {
      const text = 'No findings.';
      const { open, task } = await cited({
        prompt: Promise.resolve({ stopReason: 'end_turn', text, truncated: false }),
      });
      listReviews.mockResolvedValue([posted()]);
      await ended(task, 'completed');
      pass(reviewDeadlineMs + 1);
      await router.tick();
      expect(get(open)).toMatchObject({ state: 'completed', result: { links: [REVIEW_LINK] } });
    });

    it('by update_task, is accepted when the cited review completed its task', async () => {
      const { task, report } = await cited({ prompt: 'hang' });
      await vi.waitFor(() => expect(onlyRun(task).state).toBe('running'));
      report();
      const several = `${text} So is ${REVIEW_LINK}1.`;
      await tasks.updateTaskChecked(update(task, { result: { text: several, links: [] } }));
      expect(get(task)).toMatchObject({ state: 'completed', result: { text: several } });
      // The review still completed one task only, also for a store opened later.
      const reopened = new TaskStore(store, () => now);
      expect(reopened.reviewTaken(review(), 7)).toBe(true);
      expect(reopened.reviewTaken(review(), 71)).toBe(false);
    });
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

  it('gets a separate Claude worker when a Claude session wrote the PR (#455)', async () => {
    const claude = service.register({ platform: 'claude', purpose: 'x', project: 'agent-bus' });
    const task = review({ createdBy: claude.session.id }, 'claude');
    expect(supervisor.canSpawnApproved(task)).toBeUndefined();
    scripts.push({ prompt: 'hang' });
    pass(claimWindowMs + 1);
    await router.tick();
    const { sessionId } = onlyRun(task);
    expect(get(task)).toMatchObject({ state: 'working', holder: sessionId });
    expect(sessionId).not.toBe(claude.session.id);
    expect(adapters).toHaveLength(1);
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
    expect(() => supervisor.spawnApprovedReadOnly(get(plain), INPUT)).toThrow('not_review');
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

  it('(no GitHub App) starts no worker and passes the review on', async () => {
    const without = new WorkerSupervisor({ ...deps, reviews: undefined });
    const task = review();
    expect(without.canSpawnApproved(task)).toBe('unavailable');
    await expect(without.takeUnclaimedReview(task)).resolves.toBe('skipped_unavailable');
    expect(adapters).toEqual([]);
    await without.stopAll();
  });

  it('(PR text not available) passes the review on and records why', async () => {
    getMaterial.mockRejectedValue(new Error('GitHub answered 406 for octo/agent-bus'));
    const task = review();
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    expect(attempts(task)?.at(-1)).toEqual(['claude', 'worker', 'worker_failed']);
    expect(store.latestEventOfKind('worker.review_refused')?.data).toMatchObject({
      reason: 'GitHub answered 406 for octo/agent-bus',
    });
    expect(runs.forTask(task.id)).toEqual([]);
  });

  it('(no review could count, #337) passes the review on and records why', async () => {
    const github = {
      listPullRequestReviews: listReviews,
      getReviewMaterial: getMaterial,
      getPullRequest,
    };
    const app = { ownLogin: () => Promise.resolve('my-app[bot]'), postReview };
    const trust = { authors: ['octocat'], prAuthorApp: 'pr-app[bot]', tasks: records };
    await supervisor.stopAll();
    supervisor = new WorkerSupervisor({ ...deps, reviews: new ReviewPoster(github, app, trust) });
    const task = review();
    pass(claimWindowMs + 1);
    await router.tick();
    expect(adapters).toEqual([]);
    expect(runs.forTask(task.id)).toEqual([]);
    expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
    expect(attempts(task)?.at(-1)).toEqual(['claude', 'worker', 'worker_failed']);
    expect(store.latestEventOfKind('worker.review_refused')?.data).toEqual({
      taskId: task.id,
      reason: expect.stringContaining('would not count') as string,
    });
  });

  it('changes nothing about the task when the spawn itself refuses', () => {
    const named = service.register({ platform: 'claude', purpose: 'x', project: 'agent-bus' });
    const task = review({ targetSession: named.session.id });
    fillerRun(ROOT);
    expect(() => supervisor.spawnApprovedReadOnly(task, INPUT)).toThrow('repo_busy');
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
  it('posts its text through the app, and keeps only the link', async () => {
    const start = { sessionId: 'cli-1', model: 'claude-opus-5-6' };
    const task = await started({ start, prompt: 'hang' });
    const done = await tasks.updateTaskChecked(update(task));
    expect(done).toMatchObject({
      state: 'completed',
      result: { text: `Review posted: ${REVIEW_LINK}`, links: [REVIEW_LINK] },
    });
    expect(postReview).toHaveBeenCalledOnce();
    const [target, body] = postReview.mock.calls[0] ?? [];
    expect(target).toMatchObject({ repo: 'octo/agent-bus', prNumber: 42, headSha: HEAD });
    expect(body).toContain('`claude-opus-5-6`');
    expect(body).toContain(REVIEW_TEXT);
  });

  it('gets the PR text in its prompt, and no word of posting it itself', async () => {
    await started({ prompt: 'hang' });
    const [brief] = adapters[0]?.briefs ?? [];
    expect(brief?.material).toContain('THE-DIFF');
    expect(brief?.rules).toBe('THE-RULES');
    expect(brief?.brief).toContain('Do not post the review');
    expect(brief?.brief.length).toBeLessThanOrEqual(TASK_LIMITS.textMax);
  });

  it.each([
    ['a token', { text: `Found ghs_123_${'a.b-'.repeat(12)}`, links: [] }, 'secret_in_text'],
    ['the app key', { text: `Found ${APP_KEY}`, links: [] }, 'secret_in_text'],
    ['nothing', { text: '  ', links: [] }, 'bad_state'],
    ['too much', { text: 'x'.repeat(REVIEW_MAX + 1), links: [] }, 'too_long'],
    ['separate links', { text: 'Fine', links: [REVIEW_LINK] }, 'bad_result'],
  ])('is refused, with nothing posted, for a review with %s', async (_what, result, code) => {
    const task = await started({ prompt: 'hang' });
    await expect(tasks.updateTaskChecked(update(task, { result }))).rejects.toMatchObject({ code });
    expect(postReview).not.toHaveBeenCalled();
    expect(get(task)).toMatchObject({ state: 'working', result: null });
  });

  it('may be longer than other results', async () => {
    const task = await started({ prompt: 'hang' });
    const result = { text: 'x'.repeat(REVIEW_MAX), links: [] };
    expect((await tasks.updateTaskChecked(update(task, { result }))).state).toBe('completed');
  });

  it('records why a post failed, and the next platform gets the review', async () => {
    postReview.mockRejectedValue(new Error('Bearer secret-bearer'));
    let finish: (turn: { stopReason: 'end_turn'; text: string; truncated: boolean }) => void = () =>
      undefined;
    const task = await started({ prompt: new Promise((resolve) => (finish = resolve)) });
    await expect(tasks.updateTaskChecked(update(task))).rejects.toThrow('the post failed');
    expect(store.latestEventOfKind('worker.review_not_posted')?.data).toEqual({
      taskId: task.id,
      reason: 'the post failed',
    });
    finish({ stopReason: 'end_turn', text: 'Could not post', truncated: false });
    await ended(task, 'failed');
    await router.tick();
    expect(get(task)).toMatchObject({ targetPlatform: 'codex', result: null });
    expect(postReview).toHaveBeenCalledOnce();
  });

  it('is completed by the follow-up when the broker stopped between posting and completing', async () => {
    const task = await started({ prompt: 'hang' });
    postReview.mockImplementation(() => {
      listReviews.mockResolvedValue([posted()]);
      return new Promise(() => undefined);
    });
    void tasks.updateTaskChecked(update(task));
    await vi.waitFor(() => expect(postReview).toHaveBeenCalledOnce());
    const next = new WorkerSupervisor(deps);
    next.reconcile();
    await router.tick();
    expect(get(task)).toMatchObject({ state: 'completed', result: { links: [REVIEW_LINK] } });
    expect(postReview).toHaveBeenCalledOnce();
    await next.stopAll();
  });

  it('is refused unchecked, and asks GitHub nothing for a caller without its key', async () => {
    const task = await started({ prompt: 'hang' });
    expect(() => tasks.updateTask(update(task))).toThrow('agent-bus posts it');
    await expect(
      tasks.updateTaskChecked(update(task, { key: `abk_${'x'.repeat(43)}` })),
    ).rejects.toMatchObject({ code: 'bad_key' });
    expect(listReviews).not.toHaveBeenCalled();
    expect(postReview).not.toHaveBeenCalled();
    expect(get(task).state).toBe('working');
  });

  it('posts nothing when the review was taken back while GitHub was asked', async () => {
    const task = await started({ prompt: 'hang' });
    const { sessionId } = onlyRun(task);
    listReviews.mockImplementation(() => {
      const move = { from: 'working', to: 'submitted', by: 'agent-bus' } as const;
      records.moveTask(task.id, { ...move, expectedHolder: sessionId });
      return Promise.resolve([]);
    });
    await expect(tasks.updateTaskChecked(update(task))).rejects.toThrow('taken back');
    expect(postReview).not.toHaveBeenCalled();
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

describe("a review worker's checkout (#485)", () => {
  const review42 = { repo: 'octo/agent-bus', prNumber: 42, headSha: HEAD };
  const gone = (task: TaskRecord) =>
    vi.waitFor(() => expect(onDisk.has(slotOf(task.id))).toBe(false));
  const refusedWhy = () => store.latestEventOfKind('worker.review_refused')?.data;

  it('holds the PR head, made with its base branch, and is recorded on the run', async () => {
    const task = await started({ prompt: 'hang' });
    expect(createCheckout).toHaveBeenCalledExactlyOnceWith(
      slotOf(task.id),
      expect.objectContaining(review42),
      'main',
    );
    expect(onlyRun(task)).toMatchObject({ repoRoot: ROOT, worktreePath: slotOf(task.id) });
    expect(onDisk).toEqual(new Set([slotOf(task.id)]));
  });

  it('gives the worker no credential beyond its own session', async () => {
    const task = await started({ prompt: 'hang' });
    const { startOptions } = adapters[0] ?? {};
    expect(startOptions).toMatchObject({ mode: 'read_only', cwd: slotOf(task.id) });
    expect(startOptions?.mcpServers.map((server) => server.name)).toEqual(['agent-bus']);
    const names = startOptions?.mcpServers[0]?.env.map((entry) => entry.name).sort();
    expect(names).toEqual(
      ['AGENT_BUS_PORT', 'AGENT_BUS_TOKEN_CLAUDE', WORKER_KEY_NAME, WORKER_SESSION_NAME].sort(),
    );
  });

  it('is removed after success', async () => {
    let finish: (turn: { stopReason: 'end_turn'; text: string; truncated: boolean }) => void = () =>
      undefined;
    const task = await started({ prompt: new Promise((resolve) => (finish = resolve)) });
    listReviews.mockResolvedValue([posted()]);
    finish({ stopReason: 'end_turn', text: `Posted ${REVIEW_LINK}`, truncated: false });
    await ended(task, 'completed');
    await gone(task);
  });

  it.each([
    ['a failed start', { start: new WorkerFailure('exited', 'x') }],
    ['a failed turn', { prompt: new WorkerFailure('exited', 'x') }],
  ])('is removed after %s', async (_what, script) => {
    scripts.push(script);
    const task = review();
    pass(claimWindowMs + 1);
    await router.tick();
    await ended(task, 'failed');
    await gone(task);
  });

  it('is removed after a cancellation', async () => {
    const task = await started({ prompt: 'hang' });
    await supervisor.cancelForTask(task.id, 'canceled by Nick');
    await ended(task, 'canceled');
    await gone(task);
  });

  it('is removed at the next broker start, which sweeps the rest', async () => {
    const task = await started({ prompt: 'hang' });
    const next = new WorkerSupervisor(deps);
    next.reconcile();
    await gone(task);
    await vi.waitFor(() => expect(sweep).toHaveBeenCalledExactlyOnceWith([]));
    expect(get(task).statusMessage ?? '').not.toContain('resume-worker');
    await next.stopAll();
  });

  describe('of a hibernated run', () => {
    async function hibernated(): Promise<TaskRecord> {
      const task = review();
      scripts.push({
        onPrompt: () => {
          supervisor.hibernate(get(task).holder ?? '', 'question');
        },
      });
      pass(claimWindowMs + 1);
      await router.tick();
      await ended(task, 'hibernated');
      return task;
    }
    const answer = (task: TaskRecord) => {
      const reply = records.addTaskMessage({
        taskId: task.id,
        sender: 'human',
        slackUser: 'U1',
        role: 'user',
        body: 'Go on',
        slackChannelId: 'C1',
        slackTs: '1.2',
      });
      records.addMessagePointer(onlyRun(task).sessionId, task.id, reply.id);
      supervisor.tick();
    };

    it('stays, also over a restart, and the run resumes in it', async () => {
      const task = await hibernated();
      const next = new WorkerSupervisor(deps);
      next.reconcile();
      await vi.waitFor(() => expect(sweep).toHaveBeenCalledWith([slotOf(task.id)]));
      await next.stopAll();
      expect(onDisk.has(slotOf(task.id))).toBe(true);
      scripts.push({ resume: ['hang'] });
      answer(task);
      await ended(task, 'running');
      expect(adapters.at(-1)?.startOptions).toMatchObject({ cwd: slotOf(task.id) });
      expect(createCheckout).toHaveBeenCalledOnce();
    });

    it('that is gone fails the run, and never starts it in the local folder', async () => {
      const task = await hibernated();
      onDisk.clear();
      answer(task);
      await ended(task, 'failed');
      expect(adapters).toHaveLength(1);
      expect(onlyRun(task).lastError).toContain('checkout is gone');
    });

    it('is removed when the wait is canceled', async () => {
      const task = await hibernated();
      const expectedHolder = onlyRun(task).sessionId;
      const move = { from: 'working', to: 'canceled', by: 'nick' } as const;
      records.moveTask(task.id, { ...move, expectedHolder });
      supervisor.tick();
      await ended(task, 'canceled');
      await gone(task);
    });
  });

  it('that cannot be made passes the review on, and records why', async () => {
    createCheckout.mockRejectedValue(new Error('fetching the pull request failed'));
    const task = review();
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('codex');
    expect(attempts(task)?.at(-1)).toEqual(['claude', 'worker', 'worker_failed']);
    expect(refusedWhy()).toMatchObject({ reason: 'fetching the pull request failed' });
    expect(runs.forTask(task.id)).toEqual([]);
    expect(adapters).toEqual([]);
  });

  it('is removed when the review was taken while it was made', async () => {
    const task = review();
    createCheckout.mockImplementation((slot) => {
      onDisk.add(slot);
      records.moveTask(task.id, { from: 'submitted', to: 'canceled', by: 'nick' });
      return Promise.resolve('');
    });
    pass(claimWindowMs + 1);
    await router.tick();
    expect(onDisk).toEqual(new Set());
    expect(adapters).toEqual([]);
  });

  describe('for a review approved by hand', () => {
    function clicked(): TaskRecord {
      const task = records.insertTask({
        createdBy: author,
        title: 'Review',
        brief: 'Review it',
        targetSession: null,
        targetPlatform: 'claude',
        targetProject: 'agent-bus',
        approvalExpiresAt: now,
        kind: 'review',
        review: { ...review42, authorPlatform: 'antigravity', attempts: [] },
      });
      records.decideApproval(task.id, 'approved', 'nick');
      return get(task);
    }

    it('is made too, and its text is the result, so nothing says it is posted', async () => {
      scripts.push({ prompt: 'hang' });
      const task = clicked();
      supervisor.spawn(task);
      await ended(task, 'running');
      await vi.waitFor(() => expect(adapters[0]?.briefs).toHaveLength(1));
      expect(adapters[0]?.startOptions).toMatchObject({ cwd: slotOf(task.id) });
      expect(adapters[0]?.briefs[0]).toMatchObject({
        rules: 'THE-RULES',
        brief: expect.stringContaining('becomes the result of this task') as string,
      });
    });

    it('that cannot be made fails the run before anything starts', async () => {
      createCheckout.mockRejectedValue(new Error('the pull request head changed'));
      const task = clicked();
      supervisor.spawn(task);
      await ended(task, 'failed');
      expect(adapters).toEqual([]);
      expect(refusedWhy()).toMatchObject({ reason: 'the pull request head changed' });
    });

    it('is removed when the run is canceled while it is made', async () => {
      let finish: () => void = () => undefined;
      createCheckout.mockImplementation(
        (slot) =>
          new Promise((resolve) => {
            finish = () => {
              onDisk.add(slot);
              resolve('');
            };
          }),
      );
      const task = clicked();
      supervisor.spawn(task);
      await vi.waitFor(() => expect(createCheckout).toHaveBeenCalled());
      const canceled = supervisor.cancelForTask(task.id, 'canceled by Nick');
      await ended(task, 'canceled');
      finish();
      await canceled;
      await supervisor.stopAll();
      expect(onDisk).toEqual(new Set());
      expect(adapters).toEqual([]);
    });

    it('without a GitHub App runs in the local folder, and must say so', async () => {
      const without = new WorkerSupervisor({ ...deps, reviews: undefined });
      scripts.push({ prompt: 'hang' });
      const task = clicked();
      without.spawn(task);
      await vi.waitFor(() => expect(adapters[0]?.briefs).toHaveLength(1));
      expect(adapters[0]?.startOptions).toMatchObject({ cwd: ROOT });
      expect(adapters[0]?.briefs[0]?.brief).toContain('perhaps at another commit');
      expect(createCheckout).not.toHaveBeenCalled();
      await without.stopAll();
    });
  });
});

describe('the broker', () => {
  it('wires the router, the worker supervisor and the GitHub App together', async () => {
    const logged: unknown[] = [];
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
        githubApp: { appId: 'Iv1.test', privateKey: APP_KEY },
        reviewAuthors: ['my-app[bot]'],
        prAuthorApp: 'pr-app[bot]',
      },
      {
        log: (...line) => logged.push(line),
        slackApi: new FakeSlack(),
        connection: null,
        queueOptions: { minIntervalMs: 0 },
        digest: null,
        tickMs: 20,
        github: {
          mergedPullRequests: () => Promise.reject(new Error('unused')),
          getPullRequest,
          listPullRequestReviews: listReviews,
          getReviewMaterial: getMaterial,
        },
        reviewApp: { ownLogin: () => Promise.resolve('my-app[bot]'), postReview },
        reviewCheckouts,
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
      const worker = await connectMcp(broker.port, 'claude');
      const complete = () =>
        worker.callTool({
          name: 'update_task',
          arguments: {
            session: value(WORKER_SESSION_NAME),
            key: value(WORKER_KEY_NAME),
            task: task.id,
            state: 'completed',
            result_text: `${REVIEW_TEXT}${' long'.repeat(1000)}`,
          },
        });
      try {
        postReview.mockRejectedValueOnce(new ReviewPostError('GitHub review: 422'));
        expect((await complete()).isError).toBe(true);
        expect(real.getTask(task.id)?.state).toBe('working');
        // Sent, but it counts only once GitHub lists it by a trusted app (#337).
        expect((await complete()).isError).toBe(true);
        expect(real.getTask(task.id)?.state).toBe('working');
        listReviews.mockResolvedValue([
          {
            id: 7,
            author: 'my-app[bot]',
            authorAssociation: 'NONE',
            commitId: HEAD,
            body: `<!-- ai-review -->\n<!-- agent-bus-task: ${task.id} -->`,
            state: 'COMMENTED',
            submittedAt: new Date().toISOString(),
          },
        ]);
        expect((await complete()).isError).toBeFalsy();
      } finally {
        await worker.close();
      }
      expect(real.getTask(task.id)?.state).toBe('completed');
      expect(wiredPolicy).toHaveBeenCalledOnce();
      expect(adapters).toHaveLength(1);
      expect(adapters[0]?.startOptions).toMatchObject({ mode: 'read_only' });
      expect(postReview).toHaveBeenCalledTimes(2);
      // The app's key reaches no worker, log line, stored row or Slack post.
      const { startOptions, briefs } = adapters[0] ?? {};
      const seen = JSON.stringify([startOptions?.mcpServers, briefs, logged]);
      expect(seen).not.toContain(APP_KEY);
      for (const table of ['events', 'outbox', 'tasks']) {
        const rows = broker.store.db.prepare(`SELECT * FROM ${table}`).all();
        expect(JSON.stringify(rows)).not.toContain(APP_KEY);
      }
    } finally {
      await broker.stop();
      await rm(dataDir, { recursive: true, force: true });
    }
  });
});
