import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget, BUDGET, type BudgetWindow } from '../../src/broker/budget.ts';
import type { GitHubApi, PullRequestReviewSummary } from '../../src/broker/github.ts';
import { silentLogger } from '../../src/broker/log.ts';
import {
  rankReviewCandidates,
  REVIEW_PLATFORM_TIEBREAK,
  REVIEW_THRESHOLDS,
  ReviewRouter,
  servesReview,
  type ReviewFollowUp,
  type ServesReview,
} from '../../src/broker/review-router.ts';
import { AGENT_CARDS, BusService } from '../../src/broker/service.ts';
import { DM_TARGET, Store, type SessionRecord } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { TASK_SLACK, TaskSlack } from '../../src/broker/task-slack.ts';
import {
  ACTOR,
  TaskStore,
  type NewTask,
  type ReviewAttempt,
  type TaskRecord,
} from '../../src/broker/task-store.ts';
import { TASK_LIMITS } from '../../src/broker/tasks.ts';
import { PLATFORMS, type Platform } from '../../src/shared/platform.ts';
import type { TaskWork } from '../../src/shared/task-usage.ts';
import { USER_ID } from './fakes.ts';

let store: Store;
let service: BusService;
let budget: Budget;
let records: TaskStore;
let now: Date;

beforeEach(() => {
  now = new Date('2026-12-21T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  budget = new Budget(store, () => now);
  records = new TaskStore(store, () => now);
});

afterEach(() => store.close());

const window = (usedPercent: number, over: Partial<BudgetWindow> = {}): BudgetWindow => ({
  window: 'weekly',
  usedPercent,
  windowMinutes: null,
  resetsAt: null,
  ...over,
});
const read = (platform: Platform, ...windows: BudgetWindow[]) =>
  budget.record(platform, 'self-reported', windows);
const rank = (tried: Platform[] = [], openCounts: Partial<Record<Platform, number>> = {}) =>
  rankReviewCandidates(new Set(tried), budget, openCounts);

describe('rankReviewCandidates', () => {
  it('ranks by the tightest window, not the average, with the most room first', () => {
    read('codex', window(10), window(70, { window: '5-hour' }));
    read('antigravity', window(50), window(50, { window: '5-hour' }));
    read('copilot', window(60));
    expect(rank()).toEqual({
      ranked: ['antigravity', 'copilot', 'codex', 'claude'],
      skipped: [],
    });
  });

  it('decides on unrounded percentages: 80.0% fits, 80.4% does not', () => {
    read('codex', window(80.0));
    read('antigravity', window(80.4));
    read('copilot', window(100));
    expect(rank()).toEqual({
      ranked: ['codex', 'claude'],
      skipped: [
        { platform: 'antigravity', outcome: 'skipped_quota' },
        { platform: 'copilot', outcome: 'skipped_quota' },
      ],
    });
  });

  it('compares unrounded percentages between candidates', () => {
    read('antigravity', window(50.4));
    read('codex', window(50.3));
    expect(rank(['copilot']).ranked).toEqual(['codex', 'antigravity', 'claude']);
  });

  it('ranks unknown and stale quota behind every known fit, however full the stale one was', () => {
    read('antigravity', window(95));
    now = new Date(now.getTime() + BUDGET.staleMs['self-reported'] + 1);
    read('copilot', window(80));
    expect(rank()).toEqual({
      ranked: ['copilot', 'antigravity', 'codex', 'claude'],
      skipped: [],
    });
  });

  it('ignores a window that reset since it was read, and keeps the live ones', () => {
    const resetsAt = new Date(now.getTime() + 60_000).toISOString();
    read('codex', window(99, { window: '5-hour', resetsAt }), window(30));
    read('antigravity', window(99, { resetsAt }));
    read('copilot', window(40));
    now = new Date(now.getTime() + 120_000);
    expect(rank().ranked).toEqual(['codex', 'copilot', 'antigravity', 'claude']);
  });

  it('breaks ties, and orders all-unknown candidates, by REVIEW_PLATFORM_TIEBREAK', () => {
    const order = ['antigravity', 'codex', 'claude', 'copilot'];
    expect(rank().ranked).toEqual(order);
    for (const platform of PLATFORMS) read(platform, window(20));
    expect(rank().ranked).toEqual(order);
    expect([...REVIEW_PLATFORM_TIEBREAK].sort()).toEqual([...PLATFORMS].sort());
  });

  it('skips a platform at the open-task cap, before looking at its quota', () => {
    read('codex', window(99));
    expect(
      rank([], {
        codex: TASK_LIMITS.openPerTarget,
        antigravity: TASK_LIMITS.openPerTarget - 1,
      }),
    ).toEqual({
      ranked: ['antigravity', 'claude', 'copilot'],
      skipped: [{ platform: 'codex', outcome: 'skipped_queue' }],
    });
  });

  it('ranks every platform once, whoever wrote the PR, and leaves out one already tried', () => {
    for (const platform of PLATFORMS) {
      const all = rank().ranked;
      expect([...all].sort()).toEqual([...PLATFORMS].sort());
      expect(rank([platform]).ranked).toEqual(all.filter((other) => other !== platform));
    }
    expect(rank([...PLATFORMS])).toEqual({ ranked: [], skipped: [] });
  });
});

describe('a platform with nobody to take the review (#491)', () => {
  const HOUR = 60 * 60_000;
  const register = (platform: Platform, project = 'agent-bus') =>
    service.register({ platform, purpose: 'x', project }).session;
  const noWorker = () => false;
  const serves = (platform: Platform, excluded: string[] = []) =>
    servesReview(store, () => now, noWorker)(platform, 'agent-bus', new Set(excluded));

  it('ranks it last, whatever its quota, and keeps it in the list', () => {
    read('antigravity', window(0));
    read('codex', window(70));
    const live = new Set<Platform>(['codex', 'claude']);
    expect(
      rankReviewCandidates(new Set(), budget, {}, (platform) => live.has(platform)).ranked,
    ).toEqual(['codex', 'claude', 'antigravity', 'copilot']);
  });

  it('is one with no session seen recently that could claim it', () => {
    expect(serves('codex')).toBe(false);
    const session = register('codex');
    expect(serves('codex')).toBe(true);
    expect(serves('antigravity')).toBe(false);
    expect(serves('codex', [session.id])).toBe(false);
    now = new Date(now.getTime() + AGENT_CARDS.seenWithinMs + 1);
    expect(serves('codex')).toBe(false);
  });

  it('does not count a worker or a session in another project', () => {
    service.registerWorker({ platform: 'claude', project: 'agent-bus', taskId: 'task-1' });
    register('codex', 'clankers');
    expect(serves('claude')).toBe(false);
    expect(serves('codex')).toBe(false);
  });

  it('does not count a session that ended, until it starts again', () => {
    const hook = (event: string) =>
      service.hook('codex', { event, appSessionId: 'app-1', project: 'agent-bus' });
    hook('SessionStart');
    expect(serves('codex')).toBe(true);
    now = new Date(now.getTime() + HOUR / 60);
    hook('SessionEnd');
    expect(serves('codex')).toBe(false);
    hook('SessionStart');
    expect(serves('codex')).toBe(true);
  });

  it('does not count a Codex Desktop helper (#259)', () => {
    const start = (appSessionId: string, ephemeral?: true) =>
      service.hook('codex', {
        event: 'SessionStart',
        appSessionId,
        project: 'agent-bus',
        surface: 'desktop',
        ...(ephemeral ? { ephemeral } : {}),
      });
    start('helper', true);
    expect(serves('codex')).toBe(false);
    start('real');
    expect(serves('codex')).toBe(true);
  });

  it('counts a platform the broker can start a worker for', () => {
    const canStart = vi.fn((platform: Platform) => platform === 'claude');
    const check = servesReview(store, () => now, canStart);
    expect(check('claude', 'agent-bus', new Set())).toBe(true);
    expect(check('codex', 'agent-bus', new Set())).toBe(false);
    expect(canStart).toHaveBeenCalledWith('claude', 'agent-bus');
  });

  it('is passed over when a full queue moves the first choice', () => {
    const requester = register('claude');
    register('copilot');
    read('antigravity', window(0));
    read('copilot', window(60));
    for (let i = 0; i < TASK_LIMITS.openPerTarget; i++) {
      records.insertTask({
        createdBy: requester.id,
        title: 'Open',
        brief: 'Wait.',
        targetSession: null,
        targetPlatform: 'codex',
        targetProject: 'agent-bus',
        approvalExpiresAt: now,
      });
    }
    const router = new ReviewRouter({
      tasks: records,
      budget,
      now: () => now,
      serves: servesReview(store, () => now, noWorker),
    });
    const { target } = router.selectInitialTarget(
      { platform: 'codex', project: 'agent-bus' },
      'claude',
      'agent-bus',
      new Set([requester.id]),
    );
    // Not Antigravity (no session), and not the requester's own Claude.
    expect(target?.platform).toBe('copilot');
  });
});

describe('ReviewRouter.selectInitialTarget', () => {
  const pool = (platform: Platform, project = 'agent-bus') => ({ platform, project });
  const router = () => new ReviewRouter({ tasks: records, budget, now: () => now });

  function fill(author: Platform, target: Platform, session: string | null = null): void {
    const creator = service.register({ platform: author, purpose: 'x', project: 'agent-bus' });
    for (let i = 0; i < TASK_LIMITS.openPerTarget; i++) {
      records.insertTask({
        createdBy: creator.session.id,
        title: 'Open',
        brief: 'Wait.',
        targetSession: session,
        targetPlatform: target,
        targetProject: 'agent-bus',
        approvalExpiresAt: now,
      });
    }
  }
  const skipped = (platform: Platform, outcome: string) => ({
    platform,
    route: 'session',
    startedAt: now.toISOString(),
    endedAt: now.toISOString(),
    outcome,
  });

  it('keeps a requested target that fits, even when another has more room', () => {
    read('codex', window(REVIEW_THRESHOLDS.maxUsedPercent));
    read('antigravity', window(0));
    expect(router().selectInitialTarget(pool('codex'), 'claude', 'agent-bus')).toEqual({
      target: pool('codex'),
      attempts: [],
    });
  });

  it('moves a full queue to the next ranked platform and records skipped_queue', () => {
    fill('claude', 'codex');
    read('antigravity', window(50));
    read('copilot', window(10));
    expect(router().selectInitialTarget(pool('codex'), 'claude', 'agent-bus')).toEqual({
      target: pool('copilot'),
      attempts: [skipped('codex', 'skipped_queue')],
    });
  });

  it("counts a named session's own queue and falls back to another platform's pool", () => {
    const agy = service.register({ platform: 'antigravity', purpose: 'x', project: 'agent-bus' });
    const target = { session: agy.session.id, ...pool('antigravity') };
    fill('claude', 'antigravity');
    expect(router().selectInitialTarget(target, 'claude', 'agent-bus').target).toEqual(target);
    fill('claude', 'antigravity', agy.session.id);
    expect(router().selectInitialTarget(target, 'claude', 'agent-bus')).toEqual({
      target: pool('codex'),
      attempts: [skipped('antigravity', 'skipped_queue')],
    });
  });

  it('records every platform it passed over', () => {
    read('antigravity', window(80.4));
    read('codex', window(81));
    read('claude', window(90));
    expect(router().selectInitialTarget(pool('antigravity'), 'claude', 'agent-bus')).toEqual({
      target: pool('copilot'),
      attempts: [
        skipped('antigravity', 'skipped_quota'),
        skipped('codex', 'skipped_quota'),
        skipped('claude', 'skipped_quota'),
      ],
    });
  });

  it.each(PLATFORMS)('treats %s like any other platform when it wrote the PR', (author) => {
    const [other] = PLATFORMS.filter((platform) => platform !== author);
    if (!other) throw new Error('no other platform');
    for (const platform of PLATFORMS) read(platform, window(platform === author ? 0 : 50));
    // Asked for, it's kept; and with the most room, it's the fallback.
    expect(router().selectInitialTarget(pool(author), author, 'agent-bus')).toEqual({
      target: pool(author),
      attempts: [],
    });
    read(other, window(95));
    expect(router().selectInitialTarget(pool(other), author, 'agent-bus')).toEqual({
      target: pool(author),
      attempts: [skipped(other, 'skipped_quota')],
    });
    // Over quota, it's skipped like the rest.
    read(author, window(95));
    const { target, attempts } = router().selectInitialTarget(pool(author), author, 'agent-bus');
    expect(target?.platform).not.toBe(author);
    expect(attempts).toContainEqual(skipped(author, 'skipped_quota'));
  });

  it('is exhausted when every platform is full or over quota', () => {
    read('claude', window(95));
    fill('claude', 'antigravity');
    read('codex', window(90));
    read('copilot', window(100));
    const { target, attempts } = router().selectInitialTarget(pool('codex'), 'claude', 'agent-bus');
    expect(target).toBeNull();
    expect(attempts.map((a) => [a.platform, a.outcome])).toEqual([
      ['codex', 'skipped_quota'],
      ['antigravity', 'skipped_queue'],
      ['claude', 'skipped_quota'],
      ['copilot', 'skipped_quota'],
    ]);
  });
});

describe('ReviewRouter.tick', () => {
  const HEAD = 'a'.repeat(40);
  const { claimWindowMs, reviewDeadlineMs } = REVIEW_THRESHOLDS;
  let slack: TaskSlack;
  let woken: string[];
  let listReviews: ReturnType<
    typeof vi.fn<(repo: string, number: number) => Promise<PullRequestReviewSummary[]>>
  >;
  let author: SessionRecord;
  const getPullRequest = vi.fn<GitHubApi['getPullRequest']>();
  /** The PR as GitHub returns it, opened by `login`. */
  const prBy = (login: string | null) => ({
    repo: 'octo/agent-bus',
    number: 42,
    state: 'open' as const,
    headSha: HEAD,
    url: 'https://github.com/octo/agent-bus/pull/42',
    author: login,
  });

  beforeEach(() => {
    getPullRequest.mockReset().mockResolvedValue(prBy('octocat'));
    woken = [];
    listReviews = vi.fn(() => Promise.resolve([]));
    slack = new TaskSlack({
      store,
      service,
      queue: { kick: () => undefined },
      editor: { update: () => undefined },
      humanUserId: USER_ID,
      log: silentLogger,
      now: () => now,
    });
    author = session('claude');
    // Antigravity is asked first, then Codex, then Copilot, then Claude (its quota is unknown).
    read('antigravity', window(10));
    read('codex', window(20));
    read('copilot', window(30));
  });

  const session = (platform: Platform): SessionRecord =>
    service.register({ platform, purpose: 'x', project: 'agent-bus' }).session;
  const ticker = (over: Partial<ReviewFollowUp> = {}, tasks = records) =>
    new ReviewRouter({
      tasks,
      budget,
      now: () => now,
      followUp: {
        store,
        events: slack,
        github: { listPullRequestReviews: listReviews, getPullRequest },
        reviewAuthors: ['octocat', 'my-app[bot]'],
        prAuthorApp: undefined,
        wake: (id) => woken.push(id),
        log: silentLogger,
        ...over,
      },
    });
  const pass = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };
  function review(over: Partial<NewTask> = {}): TaskRecord {
    const task = records.insertAutoApprovedTask({
      createdBy: author.id,
      title: 'Review',
      brief: 'Review',
      targetSession: null,
      targetPlatform: 'antigravity',
      targetProject: 'agent-bus',
      approvalExpiresAt: now,
      kind: 'review',
      review: {
        repo: 'octo/agent-bus',
        prNumber: 42,
        headSha: HEAD,
        authorPlatform: 'claude',
        rule: 'typed_review_v1',
        attempts: [],
      },
      ...over,
    });
    slack.autoApproved(task, 'typed_review_v1');
    return get(task);
  }
  function get(task: TaskRecord): TaskRecord {
    const found = records.getTask(task.id);
    if (!found) throw new Error('no task');
    return found;
  }
  function claim(task: TaskRecord, holder: SessionRecord): TaskRecord {
    const claimed = records.moveTask(task.id, {
      from: 'submitted',
      to: 'working',
      by: holder.id,
      holder: holder.id,
    });
    if (!claimed) throw new Error('not claimed');
    return claimed;
  }
  const ask = (task: TaskRecord, holder: SessionRecord) =>
    records.moveTask(task.id, {
      from: 'working',
      to: 'input-required',
      by: holder.id,
      expectedHolder: holder.id,
      statusMessage: 'Which issue?',
    });
  const outcomes = (task: TaskRecord) =>
    get(task).review?.attempts.map((attempt) => [attempt.platform, attempt.outcome]);
  const events = (kind: string) =>
    Number(store.db.prepare('SELECT COUNT(*) AS n FROM events WHERE kind = ?').get(kind)?.n);
  const dms = () =>
    Number(store.db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE target = ?').get(DM_TARGET)?.n);
  const offers = (to: SessionRecord) =>
    new TaskInbox(store, () => now)
      .take(to, 'check_inbox')
      .items.filter((item) => item.kind === 'offer')
      .map((item) => item.task.id);
  const posted = (over: Partial<PullRequestReviewSummary> = {}): PullRequestReviewSummary => ({
    id: 7,
    author: 'octocat',
    authorAssociation: 'OWNER',
    commitId: HEAD,
    body: '<!-- ai-review -->\n\nNo findings.',
    state: 'COMMENTED',
    submittedAt: now.toISOString(),
    ...over,
  });

  it('leaves a review alone until its claim window has passed', async () => {
    const task = review();
    pass(claimWindowMs);
    await ticker().tick();
    expect(get(task)).toEqual(task);
  });

  it('sends an unclaimed review to the next pool, which is offered it with a fresh window', async () => {
    const agy = session('antigravity');
    const codex = session('codex');
    const work: TaskWork = {
      workType: 'pr-review',
      workTier: null,
      issueRef: 'octo/agent-bus#42',
      estimate: { window: '5-hour', percent: 15 },
    };
    const task = review({ targetSession: agy.id, model: 'gemini-pro', effort: 'high', work });
    expect(offers(codex)).toEqual([]);
    pass(claimWindowMs + 1);
    await ticker().tick();
    const moved = get(task);
    expect(moved).toMatchObject({
      state: 'submitted',
      targetSession: null,
      targetPlatform: 'codex',
      openSince: now.toISOString(),
    });
    expect(moved.review?.attempts).toEqual([
      {
        platform: 'antigravity',
        route: 'session',
        startedAt: task.openSince,
        endedAt: now.toISOString(),
        outcome: 'claim_timeout',
      },
    ]);
    // They were meant for the platform it left.
    expect(moved.model).toBeUndefined();
    expect(moved.effort).toBeUndefined();
    expect(moved.work).toEqual({ ...work, estimate: null });
    expect(offers(codex)).toEqual([task.id]);
    expect(store.latestEventOfKind('task.review_fallback')?.data).toEqual({
      task: task.id,
      from: 'antigravity',
      to: 'codex',
      reason: 'claim_timeout',
    });
    pass(claimWindowMs);
    await ticker().tick();
    expect(get(task).targetPlatform).toBe('codex');
  });

  it("drops the notice a named reviewer hadn't read when its review moved on", async () => {
    const agy = session('antigravity');
    const task = review({ targetSession: agy.id });
    records.addNotice(agy.id, task.id, 'approved');
    pass(claimWindowMs + 1);
    await ticker().tick();
    expect(new TaskInbox(store, () => now).take(agy, 'check_inbox').items).toEqual([]);
  });

  it('drops that notice too when the review failed with nobody else to try', async () => {
    read('claude', window(95));
    read('codex', window(95));
    read('copilot', window(95));
    const agy = session('antigravity');
    const task = review({ targetSession: agy.id });
    records.addNotice(agy.id, task.id, 'approved');
    pass(claimWindowMs + 1);
    await ticker().tick();
    expect(get(task)).toMatchObject({ state: 'failed', targetSession: agy.id });
    expect(new TaskInbox(store, () => now).take(agy, 'check_inbox').items).toEqual([]);
  });

  it('tries each platform once, the author’s too, then fails and tells the creator', async () => {
    read('claude', window(0));
    const task = review();
    const router = ticker();
    for (let i = 0; i < 5; i++) {
      pass(claimWindowMs + 1);
      await router.tick();
    }
    expect(outcomes(task)).toEqual([
      ['antigravity', 'claim_timeout'],
      ['claude', 'claim_timeout'],
      ['codex', 'claim_timeout'],
      ['copilot', 'claim_timeout'],
    ]);
    expect(get(task)).toMatchObject({ state: 'failed', holder: null });
    expect(get(task).closedAt).not.toBeNull();
    expect(records.notices(author.id)).toEqual([{ taskId: task.id, notice: 'failed' }]);
    expect(woken).toEqual([author.id]);
    expect(events('task.review_fallback')).toBe(3);
    const lines = store.db
      .prepare("SELECT text FROM outbox WHERE session_id = ? AND text LIKE '%Review exhausted%'")
      .all(author.id);
    expect(lines).toHaveLength(1);
    expect(dms()).toBe(1);
  });

  it('records who it skipped, and gives one only skipped before another chance', async () => {
    read('codex', window(95));
    const task = review();
    pass(claimWindowMs + 1);
    await ticker().tick();
    expect(get(task).targetPlatform).toBe('copilot');
    expect(outcomes(task)).toEqual([
      ['antigravity', 'claim_timeout'],
      ['codex', 'skipped_quota'],
    ]);
    read('codex', window(5));
    pass(claimWindowMs + 1);
    await ticker().tick();
    expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
  });

  it("passes a review to the author's own pool, but never to the author (#455)", async () => {
    read('claude', window(0));
    const task = review();
    pass(claimWindowMs + 1);
    await ticker().tick();
    expect(get(task).targetPlatform).toBe('claude');
    expect(offers(author)).toEqual([]);
    expect(offers(session('claude'))).toEqual([task.id]);
  });

  it("offers a review to nobody up its author's chain, though their pool may get it", async () => {
    const asker = session('codex');
    const parent = records.insertTask({
      createdBy: asker.id,
      title: 'Build it',
      brief: 'Open a PR.',
      targetSession: author.id,
      targetPlatform: 'claude',
      targetProject: 'agent-bus',
      approvalExpiresAt: now,
    });
    const task = review({ parentId: parent.id });
    pass(claimWindowMs + 1);
    await ticker().tick();
    expect(get(task).targetPlatform).toBe('codex');
    expect(outcomes(task)).toEqual([['antigravity', 'claim_timeout']]);
    expect(offers(asker)).toEqual([]);
    expect(offers(session('codex'))).toEqual([task.id]);
  });

  describe.each(['working', 'input-required'] as const)('a review left %s', (state) => {
    function held(): { task: TaskRecord; holder: SessionRecord } {
      const holder = session('antigravity');
      const task = review();
      pass(60_000);
      claim(task, holder);
      if (state === 'input-required') ask(task, holder);
      return { task, holder };
    }

    it('has the whole deadline from its claim, which notes do not extend', async () => {
      const { task, holder } = held();
      pass(reviewDeadlineMs);
      records.noteTask(task.id, holder.id, 'Still reading');
      await ticker().tick();
      expect(listReviews).not.toHaveBeenCalled();
      pass(1);
      await ticker().tick();
      expect(get(task).targetPlatform).toBe('codex');
    });

    it('is taken back and passed on when no review was posted', async () => {
      const { task } = held();
      const claimedAt = now.toISOString();
      const codex = session('codex');
      pass(reviewDeadlineMs + 1);
      await ticker().tick();
      expect(listReviews).toHaveBeenCalledWith('octo/agent-bus', 42);
      expect(get(task)).toMatchObject({
        state: 'submitted',
        holder: null,
        targetSession: null,
        targetPlatform: 'codex',
        statusMessage: null,
        openSince: now.toISOString(),
      });
      expect(get(task).review?.attempts).toEqual([
        expect.objectContaining({ outcome: 'review_timeout', startedAt: claimedAt }),
      ]);
      expect(offers(codex)).toEqual([task.id]);
    });

    it('is completed when its marked review is on GitHub', async () => {
      const { task, holder } = held();
      pass(reviewDeadlineMs + 1);
      listReviews.mockResolvedValue([posted({ id: 6, body: 'Looks fine.' }), posted()]);
      await ticker().tick();
      expect(get(task)).toMatchObject({
        state: 'completed',
        holder: holder.id,
        result: { links: ['https://github.com/octo/agent-bus/pull/42#pullrequestreview-7'] },
      });
      expect(outcomes(task)).toEqual([['antigravity', 'completed']]);
      expect(records.notices(author.id)).toEqual([{ taskId: task.id, notice: 'completed' }]);
      expect(woken).toEqual([author.id]);
      expect(events('task.review_fallback')).toBe(0);
    });

    it('fails when nobody else is left', async () => {
      read('claude', window(95));
      read('codex', window(95));
      read('copilot', window(95));
      const { task } = held();
      pass(reviewDeadlineMs + 1);
      await ticker().tick();
      expect(get(task).state).toBe('failed');
      expect(outcomes(task)).toEqual([
        ['antigravity', 'review_timeout'],
        ['codex', 'skipped_quota'],
        ['claude', 'skipped_quota'],
        ['copilot', 'skipped_quota'],
      ]);
      expect(records.notices(author.id)).toEqual([{ taskId: task.id, notice: 'failed' }]);
    });
  });

  it.each([
    ['a pending review', { state: 'PENDING' }],
    ['another commit', { commitId: 'b'.repeat(40) }],
    ['a commit GitHub no longer has', { commitId: null }],
    ['no marker', { body: 'No findings.' }],
    ["a stranger's", { author: 'stranger', authorAssociation: 'NONE' }],
    ["an owner's who is not named", { author: 'someone-else', authorAssociation: 'OWNER' }],
    ["a deleted account's", { author: null }],
    ['a login that only starts like a trusted one', { author: 'my-app' }],
    ['one written for another task', { body: '<!-- ai-review -->\n<!-- agent-bus-task: t-0 -->' }],
    ['one posted before the task was opened', { submittedAt: '2026-12-21T19:59:59Z' }],
  ])('does not take %s for the review', async (_what, over) => {
    const task = review();
    claim(task, session('antigravity'));
    pass(reviewDeadlineMs + 1);
    listReviews.mockResolvedValue([posted(over)]);
    await ticker().tick();
    expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
  });

  it('takes the newest review, and one from the second the task was opened', async () => {
    pass(400);
    const task = review();
    claim(task, session('antigravity'));
    pass(reviewDeadlineMs + 1);
    listReviews.mockResolvedValue([
      posted({ id: 8, submittedAt: '2026-12-21T20:05:00Z' }),
      // GitHub's times have whole seconds, so this may be after the task.
      posted({ id: 7, submittedAt: '2026-12-21T20:00:00Z' }),
    ]);
    await ticker().tick();
    expect(get(task).result?.links).toEqual([
      'https://github.com/octo/agent-bus/pull/42#pullrequestreview-8',
    ]);
  });

  it.each(['OctoCat', 'my-app[bot]'])('takes the review of trusted author %s', async (login) => {
    const task = review();
    claim(task, session('antigravity'));
    pass(reviewDeadlineMs + 1);
    listReviews.mockResolvedValue([posted({ author: login, authorAssociation: 'NONE' })]);
    await ticker().tick();
    expect(get(task).state).toBe('completed');
  });

  it('trusts nobody when no author is named', async () => {
    const task = review();
    claim(task, session('antigravity'));
    pass(reviewDeadlineMs + 1);
    listReviews.mockResolvedValue([posted()]);
    await ticker({ reviewAuthors: [] }).tick();
    expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
  });

  describe('a PR opened by a GitHub App (#337)', () => {
    const prAuthorApp = 'pr-app[bot]';
    // Both apps are listed, so only the self-review rule can refuse the author's.
    const reviewAuthors = ['octocat', 'my-app[bot]', prAuthorApp];
    async function tickWith(reviewer: string | null, over: Partial<ReviewFollowUp> = {}) {
      const task = review();
      claim(task, session('antigravity'));
      pass(reviewDeadlineMs + 1);
      listReviews.mockResolvedValue([posted({ author: reviewer })]);
      await ticker({ reviewAuthors, prAuthorApp, ...over }).tick();
      return get(task);
    }
    const PASSED_ON = { state: 'submitted', targetPlatform: 'codex' };

    it.each(['my-app[bot]', 'octocat'])('takes a review by %s', async (reviewer) => {
      getPullRequest.mockResolvedValue(prBy('PR-App[bot]'));
      expect((await tickWith(reviewer)).state).toBe('completed');
    });

    it.each([
      ['the app that opened it', 'PR-App[bot]'],
      ['an unknown bot', 'other-app[bot]'],
      ['a deleted account', null],
    ])('refuses a review by %s', async (_what, reviewer) => {
      getPullRequest.mockResolvedValue(prBy(prAuthorApp));
      expect(await tickWith(reviewer)).toMatchObject(PASSED_ON);
    });

    it('refuses the reviewer app on a PR it opened itself', async () => {
      getPullRequest.mockResolvedValue(prBy('my-app[bot]'));
      expect(await tickWith('my-app[bot]')).toMatchObject(PASSED_ON);
    });

    it("never counts the author app's reviews, whoever opened the PR", async () => {
      expect(await tickWith(prAuthorApp)).toMatchObject(PASSED_ON);
    });

    it("still takes a person's review of a PR from the same login", async () => {
      expect((await tickWith('octocat')).state).toBe('completed');
    });

    it.each([
      ['has no author', prBy(null)],
      ['has an empty author', prBy('')],
      ['is not found', null],
    ])('refuses every review when the PR %s', async (_what, pr) => {
      getPullRequest.mockResolvedValue(pr);
      expect(await tickWith('my-app[bot]')).toMatchObject(PASSED_ON);
    });

    it('waits when the PR cannot be read, and completes nothing', async () => {
      getPullRequest.mockRejectedValue(new Error('GitHub answered 503'));
      expect((await tickWith('my-app[bot]')).state).toBe('working');
    });

    it('changes nothing with no app set, and never asks who opened the PR', async () => {
      getPullRequest.mockResolvedValue(prBy('my-app[bot]'));
      const task = await tickWith('my-app[bot]', { prAuthorApp: undefined });
      expect(task.state).toBe('completed');
      expect(getPullRequest).not.toHaveBeenCalled();
    });
  });

  describe('two tasks for one PR and commit (#321)', () => {
    const link = (id: number) =>
      `https://github.com/octo/agent-bus/pull/42#pullrequestreview-${id}`;
    function twoHeld(): [TaskRecord, TaskRecord] {
      const tasks: [TaskRecord, TaskRecord] = [review(), review()];
      for (const task of tasks) claim(task, session('antigravity'));
      pass(reviewDeadlineMs + 1);
      return tasks;
    }
    const finish = (task: TaskRecord, text: string) =>
      records.moveTask(task.id, {
        from: 'working',
        to: 'completed',
        by: 'nick',
        expectedHolder: get(task).holder ?? '',
        result: { text, links: [] },
      });

    it('lets one review complete only one, in the same tick and after a restart', async () => {
      const tasks = twoHeld();
      listReviews.mockResolvedValue([posted()]);
      await ticker().tick();
      const states = () => tasks.map((task) => get(task).state).sort();
      expect(states()).toEqual(['completed', 'working']);
      // Nothing is kept in memory: a new router and store read the same database.
      await ticker({}, new TaskStore(store, () => now)).tick();
      expect(states()).toEqual(['completed', 'submitted']);
    });

    it('completes both when each has its own review', async () => {
      const tasks = twoHeld();
      listReviews.mockResolvedValue([posted(), posted({ id: 71 })]);
      await ticker().tick();
      await ticker().tick();
      expect(tasks.map((task) => get(task).result?.links[0]).sort()).toEqual([link(7), link(71)]);
    });

    it('gives a marked review only to the task it names', async () => {
      const [first, second] = twoHeld();
      const body = `<!-- ai-review -->\n\nFine.\n\n<!-- agent-bus-task: ${second.id} -->`;
      listReviews.mockResolvedValue([posted({ body })]);
      await ticker().tick();
      expect(get(first).state).toBe('submitted');
      expect(get(second).state).toBe('completed');
    });

    it.each([
      ['names it in its text', `Posted ${link(7)}, 0 blocking`],
      ['names no review, so it may be that one', 'Posted, 0 blocking'],
    ])('does not reuse the review of a task whose result %s', async (_what, text) => {
      const [first, second] = twoHeld();
      const review7 = posted();
      finish(first, text);
      listReviews.mockResolvedValue([review7]);
      await ticker().tick();
      expect(get(second)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
    });

    it('takes a review posted after the other task closed without naming one', async () => {
      const [first, second] = twoHeld();
      finish(first, 'Blocked: no gh login');
      pass(1000);
      listReviews.mockResolvedValue([posted()]);
      await ticker().tick();
      expect(get(second).state).toBe('completed');
    });
  });

  describe('a review posted after its reviewer ran out of time', () => {
    async function takenBack(): Promise<TaskRecord> {
      const task = review();
      claim(task, session('antigravity'));
      pass(reviewDeadlineMs + 1);
      await ticker().tick();
      expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
      listReviews.mockClear();
      pass(claimWindowMs + 1);
      return task;
    }

    it('completes the task before the hook or the next reviewer is tried', async () => {
      const task = await takenBack();
      listReviews.mockResolvedValue([posted()]);
      const onClaimTimeout = vi.fn(() => true);
      await ticker({ onClaimTimeout }).tick();
      expect(onClaimTimeout).not.toHaveBeenCalled();
      expect(get(task)).toMatchObject({
        state: 'completed',
        holder: null,
        result: { links: ['https://github.com/octo/agent-bus/pull/42#pullrequestreview-7'] },
      });
      expect(get(task).closedAt).not.toBeNull();
      // Codex never claimed it, so it isn't credited with the review.
      expect(outcomes(task)).toEqual([
        ['antigravity', 'review_timeout'],
        ['codex', 'claim_timeout'],
      ]);
      expect(records.notices(author.id)).toEqual([{ taskId: task.id, notice: 'completed' }]);
      expect(events('task.review_fallback')).toBe(1);
    });

    it('is still passed on when there is none, or GitHub cannot be asked', async () => {
      const task = await takenBack();
      listReviews.mockRejectedValue(new Error('GitHub answered 503'));
      await ticker().tick();
      expect(listReviews).toHaveBeenCalledTimes(1);
      expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'copilot' });
    });

    describe('with nobody left and GitHub not answering (#321)', () => {
      async function lastOne(router = ticker()): Promise<TaskRecord> {
        const task = await takenBack();
        read('claude', window(95));
        read('copilot', window(95));
        listReviews.mockRejectedValue(new Error('GitHub answered 503'));
        await router.tick();
        expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
        expect(outcomes(task)).toEqual([['antigravity', 'review_timeout']]);
        return task;
      }

      it('waits for the next tick, which finds the review', async () => {
        const task = await lastOne();
        listReviews.mockResolvedValue([posted()]);
        await ticker().tick();
        expect(get(task).state).toBe('completed');
        expect(records.notices(author.id)).toEqual([{ taskId: task.id, notice: 'completed' }]);
      });

      it('fails once GitHub answers that there is none', async () => {
        const task = await lastOne();
        listReviews.mockResolvedValue([]);
        await ticker().tick();
        expect(get(task).state).toBe('failed');
      });

      it('waits at most one more claim window', async () => {
        const router = ticker();
        const task = await lastOne(router);
        pass(claimWindowMs - 1);
        await router.tick();
        expect(get(task).state).toBe('submitted');
        pass(1);
        await router.tick();
        expect(get(task).state).toBe('failed');
        expect(records.notices(author.id)).toEqual([{ taskId: task.id, notice: 'failed' }]);
      });

      it('counts that window from the first error, however late the tick', async () => {
        const task = await takenBack();
        read('claude', window(95));
        read('copilot', window(95));
        listReviews.mockRejectedValue(new Error('GitHub answered 503'));
        pass(10 * claimWindowMs);
        const router = ticker();
        await router.tick();
        expect(get(task).state).toBe('submitted');
        pass(claimWindowMs);
        await router.tick();
        expect(get(task).state).toBe('failed');
      });
    });
  });

  it('does not ask GitHub about a review nobody has claimed yet', async () => {
    review();
    pass(claimWindowMs + 1);
    await ticker().tick();
    expect(listReviews).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    'waits one more deadline when GitHub cannot be asked (client: %s)',
    async (client) => {
      const task = review();
      claim(task, session('antigravity'));
      listReviews.mockRejectedValue(new Error('GitHub answered 503'));
      const router = ticker(client ? {} : { github: undefined });
      pass(reviewDeadlineMs + 1);
      await router.tick();
      expect(get(task).state).toBe('working');
      pass(reviewDeadlineMs);
      await router.tick();
      expect(get(task)).toMatchObject({ state: 'submitted', targetPlatform: 'codex' });
    },
  );

  it('writes one fallback for concurrent ticks, of one router or two', async () => {
    const unclaimed = review();
    const claimed = review();
    claim(claimed, session('antigravity'));
    pass(reviewDeadlineMs + 1);
    const before = store.pendingDigestItems().length;
    const [one, two] = [ticker(), ticker()];
    await Promise.all([one.tick(), one.tick(), two.tick()]);
    expect(outcomes(unclaimed)).toEqual([['antigravity', 'claim_timeout']]);
    expect(outcomes(claimed)).toEqual([['antigravity', 'review_timeout']]);
    expect(events('task.review_fallback')).toBe(2);
    expect(store.pendingDigestItems()).toHaveLength(before + 2);
  });

  it('leaves a review its holder finished, or a later claim, while GitHub was asked', async () => {
    const holder = session('antigravity');
    const [finished, reclaimed] = [review(), review()];
    claim(finished, holder);
    claim(reclaimed, holder);
    pass(reviewDeadlineMs + 1);
    listReviews.mockImplementation(() => {
      if (get(finished).state === 'working') {
        const move = { from: 'working', by: holder.id, expectedHolder: holder.id } as const;
        records.moveTask(finished.id, { ...move, to: 'completed' });
        records.moveTask(reclaimed.id, { ...move, to: 'submitted' });
        claim(reclaimed, holder);
      }
      return Promise.resolve([]);
    });
    await ticker().tick();
    expect(get(finished)).toMatchObject({ state: 'completed', review: { attempts: [] } });
    expect(get(reclaimed)).toMatchObject({
      state: 'working',
      holder: holder.id,
      review: { attempts: [] },
    });
  });

  it('undoes the release when the fallback cannot be recorded, and carries on with the rest', async () => {
    const holder = session('antigravity');
    const [broken, fine] = [review(), review()];
    claim(broken, holder);
    claim(fine, holder);
    pass(reviewDeadlineMs + 1);
    const real = slack.reviewFallback.bind(slack);
    vi.spyOn(slack, 'reviewFallback').mockImplementation((task, ...rest) => {
      if (task.id === broken.id) throw new Error('fallback write failed');
      real(task, ...rest);
    });
    await ticker().tick();
    expect(get(broken)).toMatchObject({ state: 'working', holder: holder.id });
    expect(outcomes(broken)).toEqual([]);
    expect(get(fine).targetPlatform).toBe('codex');
  });

  it('passes an unclaimed review to a platform that can serve it first (#491)', async () => {
    const task = review();
    const serves: ServesReview = (platform) => platform === 'copilot';
    const router = new ReviewRouter({
      tasks: records,
      budget,
      now: () => now,
      serves,
      followUp: {
        store,
        events: slack,
        github: { listPullRequestReviews: listReviews, getPullRequest },
        reviewAuthors: ['octocat'],
        prAuthorApp: undefined,
        wake: (id) => woken.push(id),
        log: silentLogger,
      },
    });
    pass(claimWindowMs + 1);
    await router.tick();
    expect(get(task).targetPlatform).toBe('copilot');
  });

  describe('onClaimTimeout', () => {
    it('keeps the review where it is when the hook deals with it', async () => {
      const task = review();
      const onClaimTimeout = vi.fn(() => Promise.resolve(true));
      const router = ticker({ onClaimTimeout });
      await router.tick();
      expect(onClaimTimeout).not.toHaveBeenCalled();
      pass(claimWindowMs + 1);
      await Promise.all([router.tick(), router.tick()]);
      expect(onClaimTimeout).toHaveBeenCalledExactlyOnceWith(task);
      expect(get(task)).toEqual(task);
    });

    it.each([
      ['declines', () => false],
      [
        'throws',
        () => {
          throw new Error('no worker');
        },
      ],
      ['rejects', () => Promise.reject(new Error('no worker'))],
    ])('passes the review on when the hook %s', async (_what, onClaimTimeout) => {
      const task = review();
      pass(claimWindowMs + 1);
      await ticker({ onClaimTimeout }).tick();
      expect(get(task).targetPlatform).toBe('codex');
    });

    it('holds up only its own review when it never answers', async () => {
      const [hung, other] = [review(), review()];
      pass(claimWindowMs + 1);
      const onClaimTimeout = vi.fn((task: TaskRecord) =>
        task.id === hung.id ? new Promise<boolean>(() => undefined) : false,
      );
      const router = ticker({ onClaimTimeout });
      void router.tick();
      await vi.waitFor(() => expect(get(other).targetPlatform).toBe('codex'));
      pass(claimWindowMs + 1);
      await router.tick();
      expect(get(other).targetPlatform).toBe('copilot');
      expect(get(hung)).toEqual(hung);
      expect(onClaimTimeout.mock.calls.filter(([task]) => task.id === hung.id)).toHaveLength(1);
    });

    it('leaves a review that was claimed while the hook ran', async () => {
      const agy = session('antigravity');
      const task = review();
      pass(claimWindowMs + 1);
      await ticker({
        onClaimTimeout: () => {
          claim(task, agy);
          return Promise.resolve(false);
        },
      }).tick();
      expect(get(task)).toMatchObject({ state: 'working', holder: agy.id });
      expect(outcomes(task)).toEqual([]);
    });
  });

  it('changes nothing once stopped, even in a tick waiting on GitHub', async () => {
    const task = review();
    claim(task, session('antigravity'));
    pass(reviewDeadlineMs + 1);
    let answer: (reviews: PullRequestReviewSummary[]) => void = () => undefined;
    listReviews.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const router = ticker();
    const ticking = router.tick();
    router.stop();
    answer([posted()]);
    await ticking;
    await router.tick();
    expect(get(task).state).toBe('working');
  });

  it('leaves tasks Nick approves himself alone', async () => {
    const pending = records.insertTask({
      createdBy: author.id,
      title: 'Review',
      brief: 'Review',
      targetSession: null,
      targetPlatform: 'antigravity',
      targetProject: 'agent-bus',
      approvalExpiresAt: now,
      kind: 'review',
      review: {
        repo: 'octo/agent-bus',
        prNumber: 42,
        headSha: HEAD,
        authorPlatform: 'claude',
        attempts: [],
      },
    });
    records.decideApproval(pending.id, 'approved', ACTOR.nick);
    const before = get(pending);
    pass(reviewDeadlineMs * 4);
    await ticker().tick();
    expect(get(pending)).toEqual(before);
    slack.tick();
    expect(dms()).toBe(0);
    pass(TASK_SLACK.waitingAfterMs);
    slack.tick();
    expect(dms()).toBe(1);
  });

  describe('TaskStore.advanceReviewTarget', () => {
    const attempt: ReviewAttempt = {
      platform: 'antigravity',
      route: 'session',
      startedAt: '2026-12-21T20:00:00.000Z',
      outcome: 'claim_timeout',
    };

    it('changes nothing for a stale attempt count or a claimed review', () => {
      const task = review();
      expect(records.advanceReviewTarget(task.id, 1, 'codex', attempt)).toBeUndefined();
      expect(get(task)).toEqual(task);
      expect(records.advanceReviewTarget(task.id, 0, 'codex', attempt)?.targetPlatform).toBe(
        'codex',
      );
      expect(records.advanceReviewTarget(task.id, 0, 'copilot', attempt)).toBeUndefined();
      const claimed = claim(task, session('codex'));
      expect(records.advanceReviewTarget(task.id, 1, 'copilot', attempt)).toBeUndefined();
      expect(get(task)).toEqual(claimed);
    });

    it("takes the author's platform (#455)", () => {
      const task = review();
      expect(records.advanceReviewTarget(task.id, 0, 'claude', attempt)?.targetPlatform).toBe(
        'claude',
      );
    });
  });
});
