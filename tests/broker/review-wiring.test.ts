import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Budget } from '../../src/broker/budget.ts';
import { GitHubStatusError, type PullRequestHead } from '../../src/broker/github.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { REVIEW_THRESHOLDS } from '../../src/broker/review-router.ts';
import { REVIEW_REFUSALS, type ReviewRefusal } from '../../src/broker/review-tasks.ts';
import { BusError, BusService } from '../../src/broker/service.ts';
import { DM_TARGET, Store } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { TaskSlack } from '../../src/broker/task-slack.ts';
import {
  ACTOR,
  TaskStore,
  type ReviewAttempt,
  type TaskRecord,
} from '../../src/broker/task-store.ts';
import {
  REVIEW_LOOKUP,
  TASK_LIMITS,
  TaskService,
  type CreateReviewTaskInput,
} from '../../src/broker/tasks.ts';
import { PLATFORMS, type Platform } from '../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';
import { connectMcp, textOf } from './mcp-harness.ts';

// These start a real broker (one restarts it on disk twice, one drives two MCP clients through
// about 25 HTTP calls): 0.3 to 1.7 s here. A test in this file exceeded the 5 s default on a busy
// PC (#348).
const BROKER_TIMEOUT_MS = 20_000;
// vi.waitFor gives up after 1 s by default, too short for a restarted broker's router on a busy PC.
const ROUTER_WAIT = { timeout: 10_000 };
const SHA = 'a'.repeat(40);
const REPO = 'octo/agent-bus';
const REVIEW = { repo: REPO, prNumber: 42, headSha: SHA };
const OPEN_PR: PullRequestHead = {
  repo: REPO,
  number: 42,
  state: 'open',
  headSha: SHA,
  url: `https://github.com/${REPO}/pull/42`,
  author: 'octocat',
};

let store: Store;
let service: BusService;
let records: TaskStore;
let slackTasks: TaskSlack;
let woken: string[];
let now: Date;
let budget: Budget;

beforeEach(() => {
  now = new Date('2026-12-17T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  records = new TaskStore(store, () => now);
  budget = new Budget(store, () => now);
  woken = [];
  slackTasks = new TaskSlack({
    store,
    service,
    queue: { kick: () => undefined },
    editor: { update: () => undefined },
    humanUserId: USER_ID,
    log: silentLogger,
    now: () => now,
  });
});

afterEach(() => store.close());

type Agent = { id: string; key: string; platform: Platform };
const agent = (platform: Platform, project = 'agent-bus'): Agent => {
  const { session, key } = service.register({ platform, purpose: 'Working', project });
  if (!key) throw new Error('no key');
  return { id: session.id, key, platform };
};
const reviewReq = (
  from: Agent,
  over: Partial<CreateReviewTaskInput> = {},
): CreateReviewTaskInput => ({
  platform: from.platform,
  session: from.id,
  key: from.key,
  review: REVIEW,
  to: { platform: 'antigravity', project: 'agent-bus' },
  ...over,
});
const makeTasks = (
  getPullRequest: (repo: string, number: number) => Promise<PullRequestHead | null>,
  reviewRepos: readonly string[] = [REPO],
  sleep: (ms: number) => Promise<unknown> = () => Promise.resolve(),
) =>
  new TaskService(
    store,
    service,
    () => now,
    slackTasks,
    (id) => woken.push(id),
    {
      github: { getPullRequest },
      reviewRepos,
      sleep,
    },
  );
/** An auto-approved review task to insert, waiting for Antigravity. */
const reviewRow = (createdBy: string, attempts: ReviewAttempt[] = []) => ({
  createdBy,
  title: 'Review',
  brief: 'Review',
  targetSession: null,
  targetPlatform: 'antigravity' as const,
  targetProject: 'agent-bus',
  approvalExpiresAt: now,
  kind: 'review' as const,
  review: { ...REVIEW, authorPlatform: 'claude' as const, attempts },
});
const dmCount = () =>
  (
    store.db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE target = ?').get(DM_TARGET) as {
      n: number;
    }
  ).n;

const refusals = () =>
  store.db
    .prepare("SELECT session_id, data FROM events WHERE kind = 'task.auto_approval_refused'")
    .all()
    .map((row) => ({
      session: row.session_id,
      data: JSON.parse(String(row.data)) as unknown,
    }));

/** The reason is on the task, in one event, in the requester's thread and on Nick's DM (#480). */
function expectRefusal(task: TaskRecord, from: Agent, reason: ReviewRefusal) {
  expect(task.review?.refusal).toBe(reason);
  expect(refusals()).toEqual([{ session: from.id, data: { task: task.id, reason } }]);
  const said = `Not auto-approved (${reason}): ${REVIEW_REFUSALS[reason]}.`;
  const requesterPosts = store.db
    .prepare('SELECT text FROM outbox WHERE session_id = ? AND in_thread = 1')
    .all(from.id)
    .map((row) => String(row.text));
  expect(requesterPosts.at(-1)).toContain(said);
  const dm = store.getPost(records.getTask(task.id)?.approvalPostId ?? -1);
  expect(JSON.stringify(dm?.blocks)).toContain(said);
}

describe('TaskService.createReviewTask', () => {
  it('a typed review task is pr-review with its PR as the issue', async () => {
    const task = await makeTasks(() => Promise.resolve(OPEN_PR)).createReviewTask(
      reviewReq(agent('claude'), {
        review: { ...REVIEW, repo: 'Octo/Agent-Bus' },
        work: {
          workType: 'research',
          workTier: 'hard',
          issueRef: 'octo/other#1',
          estimate: { window: '5-hour', percent: 5 },
        },
      }),
    );
    expect(task.work).toEqual({
      workType: 'pr-review',
      workTier: 'hard',
      issueRef: 'octo/agent-bus#42',
      estimate: { window: '5-hour', percent: 5 },
    });
    // What it says about the work changes nothing about approval.
    expect(task).toMatchObject({ autoApproved: true, approval: 'approved' });
  });

  it('auto-approves a matching review without DMing Nick and wakes a named target', async () => {
    const claude = agent('claude');
    const agy = agent('antigravity');
    const task = await makeTasks(() => Promise.resolve(OPEN_PR)).createReviewTask(
      reviewReq(claude, { to: { session: agy.id } }),
    );
    expect(task).toMatchObject({
      kind: 'review',
      approval: 'approved',
      autoApproved: true,
      state: 'submitted',
      title: `Review ${REPO}#42 at aaaaaaa`,
      review: { ...REVIEW, authorPlatform: 'claude', rule: 'typed_review_v1', attempts: [] },
    });
    expect(task.brief).toContain('<!-- ai-review -->');
    expect(dmCount()).toBe(0);
    expect(woken).toEqual([agy.id]);
    expect(records.notices(agy.id)).toEqual([{ taskId: task.id, notice: 'approved' }]);
    const ev = store.db.prepare("SELECT data FROM events WHERE kind = 'task.approval'").get() as {
      data: string;
    };
    expect(JSON.parse(ev.data)).toMatchObject({
      task: task.id,
      from: 'pending',
      to: 'approved',
      by: ACTOR.broker,
    });
  });

  it('skips awaitingApprovalPerPlatform cap when auto-approved', async () => {
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    for (let i = 0; i < TASK_LIMITS.awaitingApprovalPerPlatform; i++) {
      tasks.createTask({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        title: `P${i}`,
        brief: 'Wait.',
        to: { platform: 'codex', project: `proj-${i}` },
      });
    }
    const task = await tasks.createReviewTask(reviewReq(claude));
    expect(task).toMatchObject({ approval: 'approved', autoApproved: true });
  });

  it('enforces awaitingApprovalPerPlatform cap when a review falls back to pending', async () => {
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    for (let i = 0; i < TASK_LIMITS.awaitingApprovalPerPlatform; i++) {
      tasks.createTask({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        title: `P${i}`,
        brief: 'Wait.',
        to: { platform: 'codex', project: `proj-${i}` },
      });
    }
    await expect(
      makeTasks(() => Promise.resolve(OPEN_PR), ['other/repo']).createReviewTask(reviewReq(claude)),
    ).rejects.toMatchObject({ code: 'too_many_tasks' });
    await expect(
      tasks.createReviewTask(reviewReq(claude, { title: 'Custom title' })),
    ).rejects.toMatchObject({ code: 'too_many_tasks' });
  });

  it.each([
    ['malformed repo', { ...REVIEW, repo: 'not-a-repo' }],
    ['nested repo path', { ...REVIEW, repo: 'octo/a/b' }],
    ['zero pr_number', { ...REVIEW, prNumber: 0 }],
    ['negative pr_number', { ...REVIEW, prNumber: -1 }],
    ['fractional pr_number', { ...REVIEW, prNumber: 1.5 }],
    ['uppercase head_sha', { ...REVIEW, headSha: 'A'.repeat(40) }],
    ['short head_sha', { ...REVIEW, headSha: 'abc' }],
  ])('rejects %s with bad_option without calling GitHub', async (_label, badReview) => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    await expect(
      makeTasks(getPr).createReviewTask(reviewReq(claude, { review: badReview })),
    ).rejects.toMatchObject({ code: 'bad_option' });
    expect(getPr).not.toHaveBeenCalled();
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 0 });
  });

  it('refuses invalid options or already-full caps before calling GitHub', async () => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    const tasks = makeTasks(getPr);
    await expect(
      tasks.createReviewTask(reviewReq(claude, { model: 'BAD_MODEL' })),
    ).rejects.toMatchObject({ code: 'bad_option' });
    expect(getPr).not.toHaveBeenCalled();

    for (let i = 0; i < TASK_LIMITS.openPerTarget; i++) {
      tasks.createTask({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        title: `Open ${i}`,
        brief: 'Wait.',
        to: { platform: 'antigravity', project: 'agent-bus' },
      });
    }
    // A review that can't be auto-approved never reroutes, so a full queue refuses it at once.
    await expect(
      tasks.createReviewTask(reviewReq(claude, { title: 'Custom title' })),
    ).rejects.toMatchObject({ code: 'too_many_tasks' });
    expect(getPr).not.toHaveBeenCalled();
  });

  it('TaskStore.insertAutoApprovedTask refuses non-review tasks', () => {
    const claude = agent('claude');
    expect(() =>
      records.insertAutoApprovedTask({
        createdBy: claude.id,
        title: 'General',
        brief: 'Not a review.',
        targetSession: null,
        targetPlatform: 'antigravity',
        targetProject: 'agent-bus',
        parentId: null,
        approvalExpiresAt: new Date(now.getTime() + 60_000),
      }),
    ).toThrow('Only typed review tasks may be inserted as auto-approved');
  });

  it.each([
    ['wrong repo', 'repo_not_allowlisted', { allowlist: ['other/repo'] }],
    ['closed PR', 'pr_closed', { pr: { ...OPEN_PR, state: 'closed' as const } }],
    ['PR not found', 'pr_not_found', { pr: null }],
    ['stale SHA', 'sha_mismatch', { pr: { ...OPEN_PR, headSha: 'b'.repeat(40) } }],
    ['GitHub error', 'github_unavailable', { error: true }],
    ['caller title', 'free_text_title', { title: 'Custom title' }],
    ['caller brief', 'free_text_brief', { brief: 'Custom brief' }],
    ['workspace_edit mode', 'workspace_edit_mode', { mode: 'workspace_edit' as const }],
    ['to_project mismatch', 'project_mismatch', { project: 'other-project' }],
    ['the root pool', 'project_mismatch', { project: 'misc' }],
  ] as const)('falls back to pending Nick approval on %s: %s', async (_label, reason, spec) => {
    const claude = agent('claude');
    const tasks = makeTasks(
      () =>
        'error' in spec
          ? Promise.reject(new Error('503'))
          : Promise.resolve('pr' in spec ? spec.pr : OPEN_PR),
      'allowlist' in spec ? spec.allowlist : [REPO],
    );
    const task = await tasks.createReviewTask(
      reviewReq(claude, {
        ...('title' in spec ? { title: spec.title } : {}),
        ...('brief' in spec ? { brief: spec.brief } : {}),
        ...('mode' in spec ? { mode: spec.mode } : {}),
        to: { platform: 'antigravity', project: 'project' in spec ? spec.project : 'agent-bus' },
      }),
    );
    expect(task).toMatchObject({ approval: 'pending', autoApproved: false, kind: 'review' });
    expect(task.review?.rule).toBeUndefined();
    expect(task.title).toBe('title' in spec ? spec.title : `Review ${REPO}#42 at aaaaaaa`);
    expect(task.brief).toContain('brief' in spec ? spec.brief : '<!-- ai-review -->');
    expect(dmCount()).toBe(1);
    expect(woken).toEqual([]);
    expectRefusal(task, claude, reason);
  });

  it('auto-approves a review that names a session at the multi-project root (#480)', async () => {
    const claude = agent('claude');
    const root = agent('codex', 'misc');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const task = await tasks.createReviewTask(reviewReq(claude, { to: { session: root.id } }));
    expect(task).toMatchObject({
      approval: 'approved',
      autoApproved: true,
      targetSession: root.id,
      targetPlatform: 'codex',
      // The PR's repo, so that fallbacks and workers look there.
      targetProject: 'agent-bus',
    });
    expect(task.review?.refusal).toBeUndefined();
    expect(dmCount()).toBe(0);
    expect(refusals()).toEqual([]);
    expect(woken).toEqual([root.id]);
    expect(
      tasks.claimTask({ platform: 'codex', session: root.id, key: root.key, task: task.id }).holder,
    ).toBe(root.id);
  });

  it('gives a named root review to nobody else, not even in either project (#480)', async () => {
    const claude = agent('claude');
    const root = agent('codex', 'misc');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const task = await tasks.createReviewTask(reviewReq(claude, { to: { session: root.id } }));
    for (const other of [agent('codex', 'misc'), agent('codex')]) {
      expect(() =>
        tasks.claimTask({ platform: 'codex', session: other.id, key: other.key, task: task.id }),
      ).toThrow(BusError);
    }
  });

  it('sends a busy root reviewer’s review to a pool of the PR’s repo (#480)', async () => {
    const claude = agent('claude');
    const root = agent('antigravity', 'misc');
    budget.record('antigravity', 'self-reported', [
      { window: 'weekly', usedPercent: 95, windowMinutes: null, resetsAt: null },
    ]);
    const task = await makeTasks(() => Promise.resolve(OPEN_PR)).createReviewTask(
      reviewReq(claude, { to: { session: root.id } }),
    );
    expect(task).toMatchObject({
      autoApproved: true,
      targetSession: null,
      targetPlatform: 'codex',
      targetProject: 'agent-bus',
    });
  });

  it('keeps a named session of another project waiting for Nick (#480)', async () => {
    const claude = agent('claude');
    const other = agent('codex', 'other-project');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    const task = await makeTasks(getPr).createReviewTask(
      reviewReq(claude, { to: { session: other.id } }),
    );
    expect(task).toMatchObject({
      approval: 'pending',
      targetSession: other.id,
      targetProject: 'other-project',
    });
    expect(getPr).not.toHaveBeenCalled();
    expect(woken).toEqual([]);
    expectRefusal(task, claude, 'project_mismatch');
  });

  it('refuses a root session that names itself (#480)', async () => {
    const root = agent('claude', 'misc');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    await expect(
      makeTasks(getPr).createReviewTask(reviewReq(root, { to: { session: root.id } })),
    ).rejects.toMatchObject({ code: 'task_loop' });
    expect(getPr).not.toHaveBeenCalled();
  });

  it('tries a failed GitHub lookup again, outside any transaction (#480)', async () => {
    const inTransaction: boolean[] = [];
    const getPr = vi.fn(() => {
      inTransaction.push(store.db.isTransaction);
      return getPr.mock.calls.length < REVIEW_LOOKUP.tries
        ? Promise.reject(new Error('503'))
        : Promise.resolve(OPEN_PR);
    });
    const sleep = vi.fn(() => {
      inTransaction.push(store.db.isTransaction);
      return Promise.resolve();
    });
    const task = await makeTasks(getPr, [REPO], sleep).createReviewTask(reviewReq(agent('claude')));
    expect(task).toMatchObject({ approval: 'approved', autoApproved: true });
    expect(getPr).toHaveBeenCalledTimes(REVIEW_LOOKUP.tries);
    expect(sleep.mock.calls).toEqual([[REVIEW_LOOKUP.delayMs], [REVIEW_LOOKUP.delayMs]]);
    expect(inTransaction).toEqual([false, false, false, false, false]);
    expect(refusals()).toEqual([]);
  });

  it('stops after a limited number of failed lookups, and waits for Nick (#480)', async () => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.reject(new Error('503')));
    const task = await makeTasks(getPr).createReviewTask(reviewReq(claude));
    expect(getPr).toHaveBeenCalledTimes(REVIEW_LOOKUP.tries);
    expect(task.approval).toBe('pending');
    expectRefusal(task, claude, 'github_unavailable');
  });

  it('starts no new lookup once the slow ones used up the time (#480)', async () => {
    const getPr = vi.fn(() => {
      now = new Date(now.getTime() + REVIEW_LOOKUP.newTryWithinMs + 1);
      return Promise.reject(new Error('timed out'));
    });
    const task = await makeTasks(getPr).createReviewTask(reviewReq(agent('claude')));
    expect(getPr).toHaveBeenCalledTimes(1);
    expect(task.review?.refusal).toBe('github_unavailable');
  });

  it.each([
    ['github_rate_limited', new GitHubStatusError('limited', 403, true)],
    ['github_no_access', new GitHubStatusError('denied', 403, false)],
    ['github_no_access', new GitHubStatusError('bad token', 401, false)],
  ] as const)('asks once and waits for Nick on %s (#480)', async (reason, error) => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.reject(error));
    const sleep = vi.fn(() => Promise.resolve());
    const task = await makeTasks(getPr, [REPO], sleep).createReviewTask(reviewReq(claude));
    expect(getPr).toHaveBeenCalledTimes(1);
    expect(sleep).not.toHaveBeenCalled();
    expect(task).toMatchObject({ approval: 'pending', autoApproved: false });
    expectRefusal(task, claude, reason);
  });

  it('stops retrying when a later try is rate limited, and gives that reason (#480)', async () => {
    const claude = agent('claude');
    const getPr = vi
      .fn<() => Promise<PullRequestHead | null>>()
      .mockRejectedValueOnce(new GitHubStatusError('down', 503, false))
      .mockRejectedValue(new GitHubStatusError('limited', 429, true));
    const task = await makeTasks(getPr).createReviewTask(reviewReq(claude));
    expect(getPr).toHaveBeenCalledTimes(2);
    expectRefusal(task, claude, 'github_rate_limited');
  });

  it('takes "no such PR" as the answer, without another lookup (#480)', async () => {
    const getPr = vi.fn(() => Promise.resolve(null));
    const task = await makeTasks(getPr).createReviewTask(reviewReq(agent('claude')));
    expect(getPr).toHaveBeenCalledTimes(1);
    expect(task.review?.refusal).toBe('pr_not_found');
  });

  it('waits for Nick when GitHub access is not set up (#480)', async () => {
    const claude = agent('claude');
    const tasks = new TaskService(store, service, () => now, slackTasks, undefined, {
      reviewRepos: [REPO],
    });
    expectRefusal(await tasks.createReviewTask(reviewReq(claude)), claude, 'github_unavailable');
  });

  it('auto-approves a review for the author’s platform, but never gives it to its requester (#455)', async () => {
    const claude = agent('claude');
    const reviewer = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const task = await tasks.createReviewTask(
      reviewReq(claude, { to: { platform: 'claude', project: 'agent-bus' } }),
    );
    expect(task).toMatchObject({
      approval: 'approved',
      autoApproved: true,
      targetPlatform: 'claude',
      review: { authorPlatform: 'claude', rule: 'typed_review_v1' },
    });
    expect(dmCount()).toBe(0);
    const inbox = new TaskInbox(store, () => now);
    const offered = (who: Agent) => {
      const session = store.getSession(who.id);
      if (!session) throw new Error('no session');
      return inbox.take(session, 'check_inbox').items.map((item) => item.task.id);
    };
    const claimAs = (who: Agent) =>
      tasks.claimTask({ platform: 'claude', session: who.id, key: who.key, task: task.id });
    expect(offered(claude)).toEqual([]);
    expect(() => claimAs(claude)).toThrow(expect.objectContaining({ code: 'task_loop' }));
    const denied = store.db.prepare("SELECT data FROM events WHERE kind = 'denied'").all();
    expect(denied.map((row) => JSON.parse(String(row.data)) as unknown)).toEqual([
      { action: 'claim_task', reason: 'task_loop' },
    ]);
    expect(offered(reviewer)).toEqual([task.id]);
    expect(claimAs(reviewer).holder).toBe(reviewer.id);
  });

  it('refuses a review that names its own requester, without calling GitHub', async () => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    await expect(
      makeTasks(getPr).createReviewTask(reviewReq(claude, { to: { session: claude.id } })),
    ).rejects.toMatchObject({ code: 'task_loop' });
    expect(getPr).not.toHaveBeenCalled();
  });

  it('createTasks rejects kind: review with bad_option', () => {
    const claude = agent('claude');
    expect(() =>
      makeTasks(() => Promise.resolve(OPEN_PR)).createTasks({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        tasks: [
          {
            kind: 'review',
            title: 'R',
            brief: 'B',
            to: { platform: 'codex', project: 'agent-bus' },
          },
        ],
      }),
    ).toThrow(BusError);
  });

  it('enforces openPerTarget and createdPerSessionPerHour across concurrent async calls', async () => {
    const claude = agent('claude');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const openTasks = makeTasks(async () => {
      await gate;
      return OPEN_PR;
    });
    const calls = TASK_LIMITS.openPerTarget + 2;
    const openCalls = Array.from({ length: calls }, () =>
      openTasks.createReviewTask(reviewReq(claude)),
    );
    release();
    const openRes = await Promise.allSettled(openCalls);
    // The cap still holds per target; the two over it fall back instead of being refused.
    const reviewers = openRes.map((r) =>
      r.status === 'fulfilled' ? r.value.targetPlatform : 'refused',
    );
    expect(reviewers.filter((p) => p === 'antigravity')).toHaveLength(TASK_LIMITS.openPerTarget);
    expect(reviewers.filter((p) => p === 'codex')).toHaveLength(2);

    const remaining = TASK_LIMITS.createdPerSessionPerHour - calls;
    let releaseHour!: () => void;
    const hourGate = new Promise<void>((r) => (releaseHour = r));
    const extraRepos = Array.from({ length: remaining + 2 }, (_, i) => `octo/p-${i}`);
    const hourTasks = makeTasks(
      async (repo) => {
        await hourGate;
        return { ...OPEN_PR, repo, url: `https://github.com/${repo}/pull/42` };
      },
      [REPO, ...extraRepos],
    );
    const platforms: Platform[] = ['codex', 'copilot', 'antigravity'];
    const hourCalls = extraRepos.map((repo, i) =>
      hourTasks.createReviewTask(
        reviewReq(claude, {
          review: { ...REVIEW, repo },
          to: { platform: platforms[i % platforms.length] ?? 'codex', project: `p-${i}` },
        }),
      ),
    );
    releaseHour();
    const hourRes = await Promise.allSettled(hourCalls);
    expect(hourRes.filter((r) => r.status === 'fulfilled')).toHaveLength(remaining);
    expect(hourRes.filter((r) => r.status === 'rejected')).toHaveLength(2);
  });
});

describe('one review, one task, by report (#321)', () => {
  const link = (id: number) => `${OPEN_PR.url}#pullrequestreview-${id}`;

  it("refuses a result whose review completed another task, and takes the task's own", () => {
    const [author, reviewer] = [agent('claude'), agent('antigravity')];
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const claimed = () => {
      const task = records.insertAutoApprovedTask(reviewRow(author.id));
      const by = reviewer.id;
      records.moveTask(task.id, { from: 'submitted', to: 'working', by, holder: by });
      return task.id;
    };
    const [first, second, third, fourth] = [claimed(), claimed(), claimed(), claimed()];
    const complete = (task: string, text: string, links: string[] = []) =>
      tasks.updateTask({
        platform: reviewer.platform,
        session: reviewer.id,
        key: reviewer.key,
        task,
        state: 'completed',
        result: { text, links },
      });
    complete(first, `${link(7)}: 0 blocking`);
    expect(() => complete(second, 'Done', [link(7)])).toThrow(/its own review/);
    expect(records.getTask(second)?.state).toBe('working');
    expect(() => complete(second, 'Done', [link(7), link(71)])).toThrow(/no other/);
    // A longer ID that starts the same is another review.
    expect(complete(second, `Follows ${link(7)}`, [link(71)]).state).toBe('completed');
    // Naming another review nobody took would leave it free for a second task.
    expect(() => complete(fourth, `See ${link(9)}`, [link(8)])).toThrow(/no other/);
    // The API's form of a review's URL counts as well.
    const api = `https://api.github.com/repos/${REPO}/pulls/${OPEN_PR.number}/reviews/8`;
    expect(complete(fourth, `Posted ${api}`).state).toBe('completed');
    expect(() => complete(third, 'Done', [link(8)])).toThrow(/its own review/);
    // A blocker names no review, and is still a result.
    expect(complete(third, 'Blocked: no gh login').state).toBe('completed');
  });

  it('tells a reviewer who only cites another review to remove its link (#333)', () => {
    const [author, reviewer] = [agent('claude'), agent('antigravity')];
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const by = reviewer.id;
    const complete = (text: string, links: string[] = []) => {
      const task = records.insertAutoApprovedTask(reviewRow(author.id));
      records.moveTask(task.id, { from: 'submitted', to: 'working', by, holder: by });
      return tasks.updateTask({
        platform: reviewer.platform,
        session: by,
        key: reviewer.key,
        task: task.id,
        state: 'completed',
        result: { text, links },
      });
    };
    complete('Done', [link(7)]);
    expect(() => complete(`Blocked: ${link(7)} covers it`)).toThrow(
      /If you only cited it, remove its link from result_text/,
    );
    expect(() => complete(`See ${link(9)}`, [link(8)])).toThrow(
      /Remove links to other reviews from result_text/,
    );
    expect(complete('Blocked: an earlier review covers it').state).toBe('completed');
  });

  it('counts a review approved by hand when no worker did it (#333)', () => {
    const [author, reviewer] = [agent('claude'), agent('antigravity')];
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const by = reviewer.id;
    const complete = () => {
      const task = records.insertTask(reviewRow(author.id));
      records.decideApproval(task.id, 'approved', ACTOR.nick);
      records.moveTask(task.id, { from: 'submitted', to: 'working', by, holder: by });
      return tasks.updateTask({
        platform: reviewer.platform,
        session: by,
        key: reviewer.key,
        task: task.id,
        state: 'completed',
        result: { text: 'Done', links: [link(7)] },
      });
    };
    expect(complete()).toMatchObject({ state: 'completed', autoApproved: false });
    expect(complete).toThrow(/its own review/);
  });
});

describe('initial-target fallback (#313)', () => {
  const quota = (platform: Platform, usedPercent: number) =>
    budget.record(platform, 'self-reported', [
      { window: 'weekly', usedPercent, windowMinutes: null, resetsAt: null },
    ]);
  const fill = (tasks: TaskService, from: Agent, platform: Platform) => {
    for (let i = 0; i < TASK_LIMITS.openPerTarget; i++) {
      const task = tasks.createTask({
        platform: from.platform,
        session: from.id,
        key: from.key,
        title: `Open ${i}`,
        brief: 'Wait.',
        to: { platform, project: 'agent-bus' },
      });
      records.decideApproval(task.id, 'approved', ACTOR.nick);
    }
  };
  const threadLines = (task: TaskRecord) =>
    store.db
      .prepare('SELECT text FROM outbox WHERE reply_to = ? ORDER BY id')
      .all(task.threadPostId)
      .map((row) => String(row.text));
  const eventCount = (kind: string) => store.countEvents({ kind, since: new Date(0) });

  it('sends a review past a full queue to the next reviewer, recorded and without a DM', async () => {
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    fill(tasks, claude, 'antigravity');
    const dms = dmCount();
    quota('codex', 70);
    quota('copilot', 20);
    const task = await tasks.createReviewTask(reviewReq(claude));
    expect(task).toMatchObject({
      autoApproved: true,
      state: 'submitted',
      targetSession: null,
      targetPlatform: 'copilot',
      targetProject: 'agent-bus',
      review: { attempts: [{ platform: 'antigravity', outcome: 'skipped_queue' }] },
    });
    expect(store.latestEventOfKind('task.auto_approved')?.data).toMatchObject({
      reviewer: 'copilot',
    });
    expect(store.latestEventOfKind('task.review_fallback')?.data).toEqual({
      task: task.id,
      from: 'antigravity',
      to: 'copilot',
      reason: 'skipped_queue',
    });
    expect(threadLines(task)).toEqual([expect.stringContaining('antigravity → copilot')]);
    expect(dmCount()).toBe(dms);
    const copilot = agent('copilot');
    expect(
      tasks.claimTask({
        platform: 'copilot',
        session: copilot.id,
        key: copilot.key,
        task: task.id,
      }),
    ).toMatchObject({ state: 'working', holder: copilot.id });
  });

  it('keeps a named reviewer at 80.0% used and skips it, unwoken, at 80.4%', async () => {
    const claude = agent('claude');
    const agy = agent('antigravity');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    quota('antigravity', 80.0);
    const kept = await tasks.createReviewTask(reviewReq(claude, { to: { session: agy.id } }));
    expect(kept).toMatchObject({ targetSession: agy.id, review: { attempts: [] } });
    expect(eventCount('task.review_fallback')).toBe(0);
    woken = [];
    quota('antigravity', 80.4);
    const moved = await tasks.createReviewTask(reviewReq(claude, { to: { session: agy.id } }));
    expect(moved).toMatchObject({
      targetSession: null,
      targetPlatform: 'codex',
      review: { attempts: [{ platform: 'antigravity', outcome: 'skipped_quota' }] },
    });
    expect(woken).toEqual([]);
    expect(records.notices(agy.id)).toHaveLength(1);
  });

  it('picks the author’s platform when only that one has room (#455)', async () => {
    const claude = agent('claude');
    quota('claude', 0);
    for (const platform of ['codex', 'copilot', 'antigravity'] as const) quota(platform, 95);
    const task = await makeTasks(() => Promise.resolve(OPEN_PR)).createReviewTask(
      reviewReq(claude),
    );
    expect(task).toMatchObject({ state: 'submitted', targetPlatform: 'claude', holder: null });
    expect(task.review?.attempts.map((a) => [a.platform, a.outcome])).toEqual([
      ['antigravity', 'skipped_quota'],
      ['codex', 'skipped_quota'],
      ['copilot', 'skipped_quota'],
    ]);
  });

  it('fails the task and tells the creator when nobody fits', async () => {
    const claude = agent('claude');
    for (const platform of PLATFORMS) quota(platform, 95);
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const task = await tasks.createReviewTask(reviewReq(claude));
    expect(task).toMatchObject({
      state: 'failed',
      targetPlatform: 'antigravity',
      holder: null,
      statusMessage: expect.stringContaining('No reviewer is available'),
    });
    expect(task.closedAt).not.toBeNull();
    expect(task.review?.attempts.map((a) => a.platform)).toEqual([
      'antigravity',
      'codex',
      'claude',
      'copilot',
    ]);
    expect(threadLines(task)).toEqual([expect.stringContaining('Review exhausted')]);
    const creatorPosts = store.db
      .prepare('SELECT text FROM outbox WHERE session_id = ? AND in_thread = 1')
      .all(claude.id)
      .map((row) => String(row.text));
    expect(creatorPosts.at(-1)).toContain('Review exhausted');
    expect(eventCount('task.review_fallback')).toBe(0);
    expect(dmCount()).toBe(1);
    expect(woken).toEqual([]);
    const agy = agent('antigravity');
    expect(tasks.listTasks({ platform: 'antigravity', session: agy.id, key: agy.key })).toEqual([]);
  });

  it('keeps model, effort and estimate for the platform they were meant for, and drops them on a reroute', async () => {
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const estimate = { window: '5-hour', percent: 15 };
    const request = reviewReq(claude, {
      model: 'gemini-pro',
      effort: 'high',
      work: { workTier: 'hard', estimate },
    });
    expect(await tasks.createReviewTask(request)).toMatchObject({
      targetPlatform: 'antigravity',
      model: 'gemini-pro',
      effort: 'high',
      work: { estimate },
    });
    quota('antigravity', 95);
    const moved = await tasks.createReviewTask(request);
    expect(moved.targetPlatform).toBe('codex');
    expect(moved.model).toBeUndefined();
    expect(moved.effort).toBeUndefined();
    expect(moved.work).toMatchObject({ workType: 'pr-review', workTier: 'hard', estimate: null });
  });

  it('never reroutes a review that waits for Nick', async () => {
    const claude = agent('claude');
    quota('antigravity', 95);
    const closed = makeTasks(() => Promise.resolve({ ...OPEN_PR, state: 'closed' }));
    expect(await closed.createReviewTask(reviewReq(claude))).toMatchObject({
      approval: 'pending',
      targetPlatform: 'antigravity',
      review: { attempts: [] },
    });
    fill(closed, claude, 'codex');
    await expect(
      closed.createReviewTask(
        reviewReq(claude, { to: { platform: 'codex', project: 'agent-bus' } }),
      ),
    ).rejects.toMatchObject({ code: 'too_many_tasks' });
  });

  it('can fall back to the pool that asked for the work, but not to the session that did', async () => {
    const codex = agent('codex');
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    const parent = tasks.createTask({
      platform: 'codex',
      session: codex.id,
      key: codex.key,
      title: 'Build it',
      brief: 'Open a PR.',
      to: { session: claude.id },
    });
    records.decideApproval(parent.id, 'approved', ACTOR.nick);
    tasks.claimTask({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      task: parent.id,
    });
    // Another Codex session, asked for by name, isn't the one that asked.
    const reviewer = agent('codex');
    expect(
      await tasks.createReviewTask(reviewReq(claude, { to: { session: reviewer.id } })),
    ).toMatchObject({ targetSession: reviewer.id, review: { attempts: [] } });

    quota('antigravity', 95);
    quota('codex', 0);
    const task = await tasks.createReviewTask(reviewReq(claude));
    expect(task).toMatchObject({ parentId: parent.id, targetPlatform: 'codex' });
    expect(task.review?.attempts).toEqual([
      expect.objectContaining({ platform: 'antigravity', outcome: 'skipped_quota' }),
    ]);
    const claimAs = (who: Agent) =>
      tasks.claimTask({ platform: 'codex', session: who.id, key: who.key, task: task.id });
    expect(() => claimAs(codex)).toThrow(expect.objectContaining({ code: 'task_loop' }));
    expect(claimAs(reviewer).holder).toBe(reviewer.id);
  });

  it('rolls the fallback back with its task when the Slack record fails', async () => {
    const claude = agent('claude');
    quota('antigravity', 95);
    const write = vi.spyOn(slackTasks, 'reviewFallback').mockImplementation(() => {
      throw new Error('fallback write failed');
    });
    try {
      await expect(
        makeTasks(() => Promise.resolve(OPEN_PR)).createReviewTask(reviewReq(claude)),
      ).rejects.toThrow('fallback write failed');
      expect(store.db.prepare('SELECT id FROM tasks').all()).toEqual([]);
    } finally {
      write.mockRestore();
    }
  });
});

describe("a typed review and the PR's author (#460)", () => {
  const PR_URL = `https://github.com/${REPO}/pull/42`;
  /** `worker` holds a task to its end, with this link in its result. */
  const finish = (worker: Agent, link: string, by: Agent) => {
    const task = records.insertTask({
      createdBy: by.id,
      title: 'Work',
      brief: 'Do it.',
      targetSession: worker.id,
      targetPlatform: worker.platform,
      targetProject: 'agent-bus',
      approvalExpiresAt: new Date(now.getTime() + 60_000),
    });
    records.decideApproval(task.id, 'approved', ACTOR.nick);
    records.moveTask(task.id, {
      from: 'submitted',
      to: 'working',
      by: worker.id,
      holder: worker.id,
    });
    const done = records.moveTask(task.id, {
      from: 'working',
      to: 'completed',
      by: worker.id,
      expectedHolder: worker.id,
      result: { text: 'Done.', links: [link] },
    });
    expect(done?.state).toBe('completed');
  };
  const review = (createdBy: string) =>
    records.insertAutoApprovedTask({ ...reviewRow(createdBy), targetPlatform: 'codex' });
  const claim = (who: Agent, task: string) =>
    makeTasks(() => Promise.resolve(OPEN_PR)).claimTask({
      platform: who.platform,
      session: who.id,
      key: who.key,
      task,
    });
  const offered = (who: Agent) => {
    const session = store.getSession(who.id);
    if (!session) throw new Error('no session');
    return new TaskInbox(store, () => now)
      .take(session, 'check_inbox')
      .items.map((item) => item.task.id);
  };
  const setup = (link = PR_URL) => {
    const claude = agent('claude');
    const author = agent('codex');
    finish(author, link, claude);
    return { claude, author, other: agent('codex') };
  };

  it('is not offered to a session that worked on the PR, which cannot claim it', () => {
    const { claude, author, other } = setup();
    const task = review(claude.id);
    expect(offered(author)).toEqual([]);
    expect(offered(other)).toEqual([task.id]);
    expect(() => claim(author, task.id)).toThrow('a PR you worked on');
    expect(
      store.db.prepare("SELECT session_id, data FROM events WHERE kind = 'denied'").all(),
    ).toMatchObject([
      {
        session_id: author.id,
        data: JSON.stringify({ action: 'claim_task', reason: 'task_loop' }),
      },
    ]);
    expect(claim(other, task.id).holder).toBe(other.id);
  });

  it('refuses a review that names the author', async () => {
    const { claude, author } = setup();
    await expect(
      makeTasks(() => Promise.resolve(OPEN_PR)).createReviewTask(
        reviewReq(claude, { to: { session: author.id } }),
      ),
    ).rejects.toThrow('worked on this PR');
    // The refusal is audited, so it survives outside any rolled-back transaction.
    expect(
      store.db.prepare("SELECT session_id, data FROM events WHERE kind = 'denied'").all(),
    ).toMatchObject([
      {
        session_id: claude.id,
        data: JSON.stringify({ action: 'create_task', reason: 'task_loop' }),
      },
    ]);
    expect(offered(author)).toEqual([]);
  });

  it('drops the approval notice to a named target that became an author', () => {
    const claude = agent('claude');
    const author = agent('codex');
    const task = records.insertAutoApprovedTask({
      ...reviewRow(claude.id),
      targetSession: author.id,
      targetPlatform: 'codex',
    });
    records.addNotice(author.id, task.id, 'approved');
    finish(author, PR_URL, claude);
    expect(offered(author)).not.toContain(task.id);
  });

  it('drops an offer made before the task linking the PR was finished', () => {
    const claude = agent('claude');
    const author = agent('codex');
    const task = review(claude.id);
    const inbox = new TaskInbox(store, () => now);
    const session = store.getSession(author.id);
    if (!session) throw new Error('no session');
    inbox.take(session, 'check_inbox', { limit: 0 });
    finish(author, PR_URL, claude);
    expect(inbox.take(session, 'check_inbox').items.map((item) => item.task.id)).not.toContain(
      task.id,
    );
  });

  it.each([
    ['another PR whose number starts the same', `${PR_URL}0`],
    ['the same number in another repo', 'https://github.com/octo/other/pull/42'],
    ['a review of the PR, so an earlier reviewer', `${PR_URL}#pullrequestreview-7`],
  ])('is open to a session whose result links %s', (_what, link) => {
    const { claude, author } = setup(link);
    expect(claim(author, review(claude.id).id).holder).toBe(author.id);
  });

  it('is open to a session whose earlier review task links the PR', () => {
    const claude = agent('claude');
    const reviewer = agent('codex');
    const first = review(claude.id);
    claim(reviewer, first.id);
    records.moveTask(first.id, {
      from: 'working',
      to: 'completed',
      by: reviewer.id,
      expectedHolder: reviewer.id,
      result: { text: 'Done.', links: [PR_URL] },
    });
    expect(claim(reviewer, review(claude.id).id).holder).toBe(reviewer.id);
  });

  it("keeps the author out after a fallback to the author's platform", () => {
    const claude = agent('claude');
    const author = agent('codex');
    finish(author, `${PR_URL}/files`, claude);
    const task = records.insertAutoApprovedTask(reviewRow(claude.id));
    records.advanceReviewTarget(task.id, 0, 'codex', {
      platform: 'antigravity',
      route: 'session',
      startedAt: now.toISOString(),
      outcome: 'claim_timeout',
    });
    expect(offered(author)).toEqual([]);
    expect(() => claim(author, task.id)).toThrow('a PR you worked on');
  });

  it('keeps the author out after a re-route', () => {
    const { claude, author } = setup();
    const task = records.insertTask(reviewRow(claude.id));
    records.decideApproval(task.id, 'approved', ACTOR.nick);
    records.setFlag(task.id, 'waiting');
    const moved = records.rerouteTask(
      task.id,
      'codex',
      ACTOR.nick,
      new Date(now.getTime() + 60_000),
    );
    expect(moved?.targetPlatform).toBe('codex');
    records.decideApproval(task.id, 'approved', ACTOR.nick);
    expect(offered(author)).toEqual([]);
    expect(() => claim(author, task.id)).toThrow('a PR you worked on');
  });
});

describe('a platform with nobody to take a review, at creation (#491)', () => {
  /** Claude's review request, with Antigravity over quota and a Codex and a Copilot option. */
  const request = async (tasks: TaskService, claude: Agent) => {
    budget.record('antigravity', 'self-reported', [
      { window: 'weekly', usedPercent: 95, windowMinutes: null, resetsAt: null },
    ]);
    return tasks.createReviewTask(reviewReq(claude));
  };

  it("does not count the creators of the requester's own task", async () => {
    const codex = agent('codex');
    const claude = agent('claude');
    agent('copilot');
    const parent = records.insertAutoApprovedTask({
      ...reviewRow(codex.id),
      targetSession: claude.id,
      targetPlatform: 'claude',
    });
    const held = records.moveTask(parent.id, {
      from: 'submitted',
      to: 'working',
      by: claude.id,
      holder: claude.id,
    });
    expect(held?.holder).toBe(claude.id);
    const task = await request(
      makeTasks(() => Promise.resolve(OPEN_PR)),
      claude,
    );
    expect(task.targetPlatform).toBe('copilot');
  });

  it("does not count the PR's author (#460)", async () => {
    const claude = agent('claude');
    const author = agent('codex');
    agent('copilot');
    const work = records.insertTask({
      createdBy: claude.id,
      title: 'Work',
      brief: 'Do it.',
      targetSession: author.id,
      targetPlatform: 'codex',
      targetProject: 'agent-bus',
      approvalExpiresAt: new Date(now.getTime() + 60_000),
    });
    records.decideApproval(work.id, 'approved', ACTOR.nick);
    records.moveTask(work.id, {
      from: 'submitted',
      to: 'working',
      by: author.id,
      holder: author.id,
    });
    records.moveTask(work.id, {
      from: 'working',
      to: 'completed',
      by: author.id,
      expectedHolder: author.id,
      result: { text: 'Done.', links: [`https://github.com/${REPO}/pull/42`] },
    });
    const task = await request(
      makeTasks(() => Promise.resolve(OPEN_PR)),
      claude,
    );
    expect(task.targetPlatform).toBe('copilot');
  });

  it('counts a platform the broker can start a worker for', async () => {
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    tasks.setReviewWorkers((platform) => platform === 'copilot');
    expect((await request(tasks, claude)).targetPlatform).toBe('copilot');
  });
});

describe('MCP & broker wiring for typed reviews', () => {
  let broker: Broker | undefined;

  it('runs the review router: an unclaimed review moves on without a DM', async () => {
    broker = await startBroker(
      {
        port: 0,
        dataDir: '',
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      },
      {
        dbFile: ':memory:',
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection: null,
        digest: null,
        now: () => now,
        tickMs: 10,
      },
    );
    const { session } = broker.service.register({
      platform: 'claude',
      purpose: 'Author',
      project: 'agent-bus',
    });
    const running = new TaskStore(broker.store, () => now);
    const task = running.insertAutoApprovedTask({
      createdBy: session.id,
      title: 'Review',
      brief: 'Review',
      targetSession: null,
      targetPlatform: 'antigravity',
      targetProject: 'agent-bus',
      approvalExpiresAt: now,
      kind: 'review',
      review: { ...REVIEW, authorPlatform: 'claude', attempts: [] },
    });
    now = new Date(now.getTime() + REVIEW_THRESHOLDS.claimWindowMs + 1);
    await vi.waitFor(() => expect(running.getTask(task.id)?.targetPlatform).toBe('codex'));
    expect(
      broker.store.db.prepare('SELECT id FROM outbox WHERE target = ?').all(DM_TARGET),
    ).toEqual([]);
  });

  it('passes an unclaimed review to a platform with a session first (#491)', async () => {
    broker = await startBroker(
      {
        port: 0,
        dataDir: '',
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      },
      {
        dbFile: ':memory:',
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection: null,
        digest: null,
        now: () => now,
        tickMs: 10,
      },
    );
    const [author] = (['claude', 'copilot'] as const).map(
      (platform) =>
        broker?.service.register({ platform, purpose: 'x', project: 'agent-bus' }).session.id,
    );
    const running = new TaskStore(broker.store, () => now);
    const task = running.insertAutoApprovedTask(reviewRow(author ?? ''));
    now = new Date(now.getTime() + REVIEW_THRESHOLDS.claimWindowMs + 1);
    await vi.waitFor(() => expect(running.getTask(task.id)?.targetPlatform).toBe('copilot'));
  });

  it(
    'takes one trusted review for one task, also after a restart (#321)',
    { timeout: BROKER_TIMEOUT_MS },
    async () => {
      const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-review-'));
      const logged: unknown[] = [];
      let onGitHub = { id: 7, submittedAt: '2026-12-17T20:00:30Z' };
      const listPullRequestReviews = vi.fn(() =>
        Promise.resolve([
          {
            ...onGitHub,
            author: 'Octocat',
            authorAssociation: 'NONE',
            commitId: SHA,
            body: '<!-- ai-review -->',
            state: 'COMMENTED',
          },
        ]),
      );
      const start = (reviewAuthors: string[], prAuthorApp?: string) =>
        startBroker(
          {
            port: 0,
            dataDir: dir,
            tokens: TOKENS,
            slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
            reviewRepos: [REPO],
            reviewAuthors,
            prAuthorApp,
          },
          {
            log: (_level, message) => logged.push(message),
            slackApi: new FakeSlack(),
            connection: null,
            digest: null,
            now: () => now,
            tickMs: 10,
            github: {
              mergedPullRequests: () => Promise.reject(new Error('unused')),
              getReviewMaterial: () => Promise.reject(new Error('unused')),
              getPullRequest: () => Promise.resolve(OPEN_PR),
              listPullRequestReviews,
            },
          },
        );
      const add = (running: Broker) => {
        const { session } = running.service.register({
          platform: 'claude',
          purpose: 'Author',
          project: 'agent-bus',
        });
        const startedAt = now.toISOString();
        const late = { platform: 'codex', route: 'session', startedAt, outcome: 'review_timeout' };
        return new TaskStore(running.store, () => now).insertAutoApprovedTask(
          reviewRow(session.id, [late as ReviewAttempt]),
        ).id;
      };
      const read = (id: string) => broker && new TaskStore(broker.store).getTask(id);
      try {
        broker = await start(['octocat']);
        const first = add(broker);
        const second = add(broker);
        now = new Date(now.getTime() + REVIEW_THRESHOLDS.claimWindowMs + 1);
        // Wait for the loser to advance to claude before restarting; on the
        // first tick both tasks see review #7, so the loser hits reviewTaken
        // and moves on only on the next tick (#400).
        await vi.waitFor(() => {
          const tasks = [read(first), read(second)];
          const completed = tasks.find((task) => task?.state === 'completed');
          const remaining = tasks.find((task) => task?.id !== completed?.id);
          expect(completed?.state).toBe('completed');
          expect(remaining).toMatchObject({ state: 'submitted', targetPlatform: 'claude' });
        }, ROUTER_WAIT);
        const other = read(first)?.state === 'completed' ? second : first;
        await broker.stop();
        broker = await start(['octocat']);
        now = new Date(now.getTime() + REVIEW_THRESHOLDS.claimWindowMs + 1);
        await vi.waitFor(
          () => expect(read(other)).toMatchObject({ targetPlatform: 'copilot' }),
          ROUTER_WAIT,
        );
        now = new Date(now.getTime() + REVIEW_THRESHOLDS.claimWindowMs + 1);
        await vi.waitFor(() => expect(read(other)?.state).toBe('failed'), ROUTER_WAIT);
        expect(logged.join()).not.toContain('AGENT_BUS_REVIEW_AUTHORS');
        await broker.stop();
        broker = await start([]);
        expect(logged.join()).toContain('AGENT_BUS_REVIEW_AUTHORS is not set');
        await broker.stop();
        // A new review that would count, but for the PR author app's login (#337).
        broker = await start(['octocat'], 'octocat');
        const self = add(broker);
        onGitHub = { id: 8, submittedAt: new Date(now.getTime() + 1000).toISOString() };
        now = new Date(now.getTime() + REVIEW_THRESHOLDS.claimWindowMs + 1);
        await vi.waitFor(
          () => expect(read(self)?.review?.attempts.length).toBeGreaterThan(1),
          ROUTER_WAIT,
        );
        expect(read(self)?.state).toBe('submitted');
      } finally {
        await broker?.stop();
        broker = undefined;
        await rm(dir, { recursive: true, force: true });
      }
    },
  );

  afterEach(async () => {
    await broker?.stop();
    broker = undefined;
  });

  it(
    'auto-approves with AGENT_BUS_REVIEW_REPOS and empty AGENT_BUS_DIGEST_REPOS and sends honest notices',
    { timeout: BROKER_TIMEOUT_MS },
    async () => {
      const fakeFetch = vi.fn(() =>
        Promise.resolve(
          new Response(
            JSON.stringify({
              number: 42,
              state: 'open',
              html_url: OPEN_PR.url,
              head: { sha: SHA },
            }),
            {
              status: 200,
              headers: { 'content-type': 'application/json' },
            },
          ),
        ),
      );
      broker = await startBroker(
        {
          port: 0,
          dataDir: '',
          tokens: TOKENS,
          slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
          reviewRepos: [REPO],
          prAuthorApp: 'pr-app[bot]',
        },
        {
          dbFile: ':memory:',
          log: silentLogger,
          slackApi: new FakeSlack(),
          connection: null,
          queueOptions: { minIntervalMs: 0 },
          digest: { fetch: fakeFetch as unknown as typeof fetch },
        },
      );
      const claude = await connectMcp(broker.port, 'claude');
      const agy = await connectMcp(broker.port, 'antigravity');
      try {
        const regC = (
          await claude.callTool({
            name: 'register',
            arguments: { purpose: 'Author', project: 'agent-bus' },
          })
        ).structuredContent as { session: string; key: string };
        const regA = (
          await agy.callTool({
            name: 'register',
            arguments: { purpose: 'Reviewer', project: 'agent-bus' },
          })
        ).structuredContent as { session: string; key: string };
        const reviewArg = { repo: REPO, pr_number: 42, head_sha: SHA };

        const created = await claude.callTool({
          name: 'create_task',
          arguments: {
            session: regC.session,
            key: regC.key,
            kind: 'review',
            review: reviewArg,
            to_session: regA.session,
          },
        });
        expect(created.isError).toBeFalsy();
        expect(created.structuredContent).toMatchObject({
          approval: 'approved',
          autoApproved: true,
        });
        expect(fakeFetch).toHaveBeenCalledTimes(1);
        const { task: id } = created.structuredContent as { task: string };
        const stored = new TaskStore(broker.store).getTask(id);
        expect(stored?.brief).toContain('If that login is pr-app[bot]');

        const checked = await agy.callTool({
          name: 'check_inbox',
          arguments: { session: regA.session, key: regA.key },
        });
        const text = textOf(checked);
        expect(text).toContain('agent-bus auto-approved');
        expect(text).not.toContain('Nick approved');
        const notices = (checked.structuredContent as { taskNotices: { text: string }[] })
          .taskNotices;
        expect(notices[0]?.text).toContain('agent-bus auto-approved');
        expect(notices[0]?.text).not.toContain('Nick approved');

        await claude.callTool({
          name: 'create_task',
          arguments: {
            session: regC.session,
            key: regC.key,
            kind: 'review',
            review: reviewArg,
            to_session: regA.session,
          },
        });
        const waited = await agy.callTool({
          name: 'wait_for_reply',
          arguments: { session: regA.session, key: regA.key, timeout_seconds: 1 },
        });
        const waitText = textOf(waited);
        expect(waitText).toContain('agent-bus auto-approved');
        expect(waitText).not.toContain('Nick approved');

        const reportQuota = async (client: Client, session: string, key: string, used: number) =>
          client.callTool({
            name: 'report_usage',
            arguments: { session, key, windows: [{ label: 'weekly', percent_used: used }] },
          });
        const agyReview = {
          name: 'create_task',
          arguments: {
            session: regA.session,
            key: regA.key,
            kind: 'review',
            review: reviewArg,
            to_platform: 'claude',
            to_project: 'agent-bus',
          },
        };
        expect((await reportQuota(claude, regC.session, regC.key, 80.4)).isError).toBeFalsy();
        const full = { window: 'weekly', usedPercent: 95, windowMinutes: null, resetsAt: null };
        new Budget(broker.store).record('antigravity', 'self-reported', [full]);
        const rerouted = await agy.callTool(agyReview);
        const reroutedText = textOf(rerouted);
        expect(reroutedText).toContain('for any codex session');
        expect(reroutedText).toContain('claude (over 80% of its quota used)');
        expect(rerouted.structuredContent).toMatchObject({
          state: 'submitted',
          autoApproved: true,
          target: 'codex/agent-bus',
          skipped: [
            { platform: 'claude', outcome: 'skipped_quota' },
            { platform: 'antigravity', outcome: 'skipped_quota' },
          ],
        });

        // Codex's queue is full too, and Copilot's quota is unknown, so it's next; then nobody.
        const results: { state?: string; text: string }[] = [];
        for (let i = 0; i < TASK_LIMITS.openPerTarget * 2; i++) {
          const res = await agy.callTool(agyReview);
          results.push({
            state: (res.structuredContent as { state?: string }).state,
            text: textOf(res),
          });
        }
        expect(results.slice(0, -1).every((r) => r.state === 'submitted')).toBe(true);
        expect(results.at(-1)).toMatchObject({ state: 'failed' });
        expect(results.at(-1)?.text).toContain('codex (its queue is full)');
        expect(results.at(-1)?.text).toContain('No reviewer has room');
        expect(results.at(-1)?.text).not.toContain('can see and claim it now');

        const { tools } = await claude.listTools();
        const createTask = tools.find((t) => t.name === 'create_task');
        expect(createTask?.description).toContain('unless it is a review that qualifies');
        expect(JSON.stringify(createTask?.inputSchema.properties?.['review'])).toMatch(
          /to_session to a session in project misc.*autoApprovalRefused/,
        );

        const refused = await claude.callTool({
          name: 'create_task',
          arguments: {
            session: regC.session,
            key: regC.key,
            kind: 'review',
            review: { ...reviewArg, repo: 'octo/not-listed' },
            to_platform: 'codex',
            to_project: 'not-listed',
          },
        });
        expect(textOf(refused)).toContain(REVIEW_REFUSALS.repo_not_allowlisted);
        expect(refused.structuredContent).toMatchObject({
          approval: 'pending',
          autoApprovalRefused: 'repo_not_allowlisted',
        });

        const batch = await claude.callTool({
          name: 'create_tasks',
          arguments: {
            session: regC.session,
            key: regC.key,
            tasks: [
              {
                kind: 'review',
                title: 'R',
                brief: 'B',
                to_platform: 'antigravity',
                to_project: 'agent-bus',
              },
            ],
          },
        });
        expect(batch.isError).toBe(true);

        for (const bad of [
          { kind: 'review' },
          { title: 'Only title' },
          { title: 'General', brief: 'Body', review: reviewArg },
        ]) {
          const res = await claude.callTool({
            name: 'create_task',
            arguments: {
              session: regC.session,
              key: regC.key,
              to_platform: 'antigravity',
              to_project: 'agent-bus',
              ...bad,
            },
          });
          expect(res.isError).toBe(true);
        }
      } finally {
        await claude.close();
        await agy.close();
      }
    },
  );
});
