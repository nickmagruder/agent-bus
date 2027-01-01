import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Inbox } from '../../src/broker/inbox.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { Notifier, Questions } from '../../src/broker/questions.ts';
import { BusService } from '../../src/broker/service.ts';
import { ChannelDirectory } from '../../src/broker/slack/directory.ts';
import { toTaskClick } from '../../src/broker/slack/inbound.ts';
import { PostQueue } from '../../src/broker/slack/queue.ts';
import { DM_TARGET, Store, type OutboxRecord } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import {
  TASK_CLICK_REPLIES,
  TASK_SLACK,
  TaskSlack,
  VERIFIED_EDIT_PLATFORMS,
  approvalMessage,
  spawnEditRefusal,
  workerExpiryMessage,
  type SpawnEditCallbackResult,
  type SpawnEditOptions,
} from '../../src/broker/task-slack.ts';
import { TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { TaskService, type TaskTarget } from '../../src/broker/tasks.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { WorkerExecutableError } from '../../src/broker/workers/factory.ts';
import { ManagedPolicyError } from '../../src/broker/workers/managed-policy.ts';
import { WorkerRepos } from '../../src/broker/workers/repos.ts';
import { WorkerRunStore, type WorkerRunRecord } from '../../src/broker/workers/run-store.ts';
import { SpawnRefusedError, WorkerSupervisor } from '../../src/broker/workers/supervisor.ts';
import { WORKER_CAPS } from '../../src/broker/workers/types.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';
import { FakeAdapter } from './workers/fake-adapter.ts';

let store: Store;
let service: BusService;
let slackTasks: TaskSlack;
let tasks: TaskService;
let records: TaskStore;
let edits: { channel: string; ts: string; text: string; blocks: unknown[] }[];
let now: Date;

beforeEach(() => {
  now = new Date('2026-11-22T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  edits = [];
  slackTasks = new TaskSlack({
    store,
    service,
    queue: { kick: () => undefined },
    editor: { update: (channel, ts, text, blocks) => edits.push({ channel, ts, text, blocks }) },
    humanUserId: USER_ID,
    log: silentLogger,
    now: () => now,
  });
  tasks = new TaskService(store, service, () => now, slackTasks);
  records = new TaskStore(store, () => now);
});

afterEach(() => store.close());

interface Agent {
  id: string;
  key: string;
  platform: Platform;
}

/** A registered (so announced) session, with its key. */
function agent(platform: Platform, project = 'clankers'): Agent {
  const result = service.register({ platform, purpose: 'Working', project });
  if (!result.key) throw new Error('no key');
  return { id: result.session.id, key: result.key, platform };
}

function create(
  from: Agent,
  to: TaskTarget,
  brief = 'Plan in docs/plan.md; open a PR.',
): TaskRecord {
  return tasks.createTask({
    platform: from.platform,
    session: from.id,
    key: from.key,
    title: 'Implement the plan',
    brief,
    to,
  });
}

function posts(where: (post: OutboxRecord) => boolean = () => true): OutboxRecord[] {
  const rows = store.db.prepare('SELECT id FROM outbox ORDER BY id').all() as { id: number }[];
  return rows
    .map((row) => store.getPost(row.id))
    .filter((post): post is OutboxRecord => post !== undefined && where(post));
}

function fresh(task: TaskRecord): TaskRecord {
  const found = records.getTask(task.id);
  if (!found) throw new Error('no task');
  return found;
}

function threadLines(task: TaskRecord): string[] {
  const root = fresh(task).threadPostId;
  return posts((post) => post.replyTo === root).map((post) => post.text);
}

function dm(task: TaskRecord): OutboxRecord {
  const id = fresh(task).approvalPostId;
  const post = id === null ? undefined : store.getPost(id);
  if (!post) throw new Error('no DM');
  return post;
}

const REVIEW = { repo: 'octo/clankers', prNumber: 42, headSha: 'a'.repeat(40) };

async function reviewTask(from: Agent): Promise<TaskRecord> {
  const reviews = new TaskService(store, service, () => now, slackTasks, undefined, {
    reviewRepos: [REVIEW.repo],
    github: {
      getPullRequest: () =>
        Promise.resolve({
          repo: REVIEW.repo,
          number: REVIEW.prNumber,
          state: 'open',
          headSha: REVIEW.headSha,
          url: 'https://github.com/octo/clankers/pull/42',
          author: 'octocat',
        }),
    },
  });
  return reviews.createReviewTask({
    platform: from.platform,
    session: from.id,
    key: from.key,
    review: REVIEW,
    to: { platform: 'codex', project: 'clankers' },
  });
}

describe('auto-approved reviews', () => {
  it('records a thread, audit event and FYI item without approval DM fields', async () => {
    const from = agent('claude');
    const task = await reviewTask(from);
    expect(task).toMatchObject({
      threadPostId: expect.any(Number),
      approvalPostId: null,
      approvalRemindAt: null,
    });
    expect(fresh(task)).toEqual(task);
    expect(store.getPost(fresh(task).threadPostId ?? -1)?.text).toContain('Auto-approved');
    expect(posts((post) => post.target === DM_TARGET)).toEqual([]);
    expect(store.latestEventOfKind('task.auto_approved')?.data).toEqual({
      task: task.id,
      rule: 'typed_review_v1',
      repo: REVIEW.repo,
      pr: 42,
      headSha: REVIEW.headSha,
      reviewer: 'codex',
      authorPlatform: 'claude',
    });
    expect(store.pendingDigestItems()).toEqual([
      expect.objectContaining({
        sessionId: from.id,
        text: expect.stringContaining('Auto-approved review octo/clankers#42'),
      }),
    ]);
  });

  it('records fallback in the audit log, thread and FYI item without a DM', async () => {
    const from = agent('claude');
    const task = await reviewTask(from);
    slackTasks.reviewFallback(fresh(task), 'codex', 'antigravity', 'claim_timeout');
    expect(store.latestEventOfKind('task.review_fallback')?.data).toEqual({
      task: task.id,
      from: 'codex',
      to: 'antigravity',
      reason: 'claim_timeout',
    });
    expect(threadLines(task)).toEqual([expect.stringContaining('codex → antigravity')]);
    expect(store.pendingDigestItems()).toEqual([
      expect.objectContaining({ sessionId: from.id }),
      expect.objectContaining({
        sessionId: from.id,
        text: expect.stringContaining('claim_timeout'),
      }),
    ]);
    expect(posts((post) => post.target === DM_TARGET)).toEqual([]);
  });

  it('never flags one to Nick, unclaimed or held, however long the router was down', async () => {
    const from = agent('claude');
    const unclaimed = await reviewTask(from);
    const held = await reviewTask(from);
    const holder = agent('codex');
    records.moveTask(held.id, {
      from: 'submitted',
      to: 'working',
      by: holder.id,
      holder: holder.id,
    });
    now = new Date(now.getTime() + TASK_SLACK.waitingAfterMs + TASK_SLACK.stuckAfterMs + 1);
    slackTasks.tick();
    expect(fresh(unclaimed)).toMatchObject({ waitingAt: null, flagPostId: null });
    expect(fresh(held)).toMatchObject({ stuckAt: null, flagPostId: null });
    expect(posts((post) => post.target === DM_TARGET)).toEqual([]);
  });

  it('rolls back the approved task and its audit and Slack posts if the FYI write fails', async () => {
    const creator = agent('claude');
    const before = posts();
    const write = vi.spyOn(store, 'addDigestItem').mockImplementation(() => {
      throw new Error('digest write failed');
    });
    try {
      await expect(reviewTask(creator)).rejects.toThrow('digest write failed');
      expect(store.db.prepare('SELECT id FROM tasks').all()).toEqual([]);
      expect(store.latestEventOfKind('task.auto_approved')).toBeUndefined();
      expect(posts()).toEqual(before);
    } finally {
      write.mockRestore();
    }
  });

  it.each([true, false])(
    'notifies the creator of exhaustion (previously announced: %s)',
    async (announced) => {
      const creator = announced
        ? agent('claude').id
        : service.hook('claude', {
            event: 'SessionStart',
            appSessionId: 'hook-creator',
            project: 'clankers',
          }).session;
      const task = records.insertAutoApprovedTask({
        createdBy: creator,
        title: 'Review',
        brief: 'Review',
        targetSession: null,
        targetProject: 'clankers',
        targetPlatform: 'codex',
        approvalExpiresAt: now,
        kind: 'review',
        review: {
          ...REVIEW,
          authorPlatform: 'claude',
          rule: 'typed_review_v1',
          attempts: [],
        },
      });
      slackTasks.autoApproved(task, 'typed_review_v1');
      expect(Boolean(store.getSession(creator)?.announcedAt)).toBe(announced);
      slackTasks.reviewExhausted(fresh(task));
      expect(store.getSession(creator)?.announcedAt).not.toBeNull();
      const creatorPosts = posts((post) => post.sessionId === creator && post.inThread);
      expect(creatorPosts).toHaveLength(2);
      expect(creatorPosts.at(-1)?.text).toContain('Review exhausted');
      expect(threadLines(task)).toEqual([expect.stringContaining('Review exhausted')]);
      // Nick hears of it once, with the PR and the task (#480).
      const dms = posts((post) => post.target === DM_TARGET);
      expect(dms).toHaveLength(1);
      expect(dms[0]?.text).toContain('<https://github.com/octo/clankers/pull/42|octo/clankers#42>');
      expect(dms[0]?.text).toContain(`\`${task.id}\``);
    },
  );
});

describe('a new task', () => {
  it('gets a thread root in #agents, an approval DM with buttons, and a line in the creator’s thread', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = create(claude, { session: codex.id });
    const stored = fresh(task);
    const root = store.getPost(stored.threadPostId ?? -1);
    expect(root).toMatchObject({ target: 'agents', replyTo: null });
    expect(root?.text).toContain(`Task \`${task.id}\` from \`${claude.id}\` to \`${codex.id}\``);
    expect(root?.text).toContain('> Plan in docs/plan.md; open a PR.');

    const message = dm(task);
    expect(message.target).toBe(DM_TARGET);
    const actions = (message.blocks ?? []).find(
      (block) => (block as { type: string }).type === 'actions',
    ) as { block_id: string; elements: { action_id: string }[] };
    expect(actions.block_id).toBe(task.id);
    expect(actions.elements.map((e) => e.action_id)).toEqual([
      'agentbus_task_approve',
      'agentbus_task_cancel',
    ]);
    expect(stored.approvalRemindAt).toBe('2026-11-22T22:00:00.000Z');

    const creatorLine = posts((post) => post.sessionId === claude.id && post.inThread).at(-1);
    expect(creatorLine?.text).toContain(`Opened task \`${task.id}\``);
  });

  it('escapes and cuts agent text in Slack (T9)', () => {
    const claude = agent('claude');
    const evil = '<!channel> <!here> <@U999> <https://evil.example|click me> & ' + 'x'.repeat(5000);
    const task = create(claude, { platform: 'codex', project: 'clankers' }, evil.slice(0, 4000));
    for (const text of [
      store.getPost(fresh(task).threadPostId ?? -1)?.text ?? '',
      JSON.stringify(dm(task).blocks),
    ]) {
      expect(text).not.toMatch(/<!channel>|<!here>|<@U999>|<https:/);
      expect(text).toContain('&lt;!channel&gt;');
      expect(text).toContain('&amp;');
    }
    const section = JSON.stringify((dm(task).blocks ?? [])[0]);
    expect(section.length).toBeLessThan(3000 + 200);
  });

  /** The approval DM's section text, as Slack measures it. */
  function sectionText(task: TaskRecord): string {
    return (dm(task).blocks?.[0] as { text: { text: string } }).text.text;
  }

  it.each([
    ['all <', '<'.repeat(4000)],
    ['all &', '&'.repeat(4000)],
    ['many short lines', 'a\n'.repeat(1999)],
    ['code', '```\nconst x = a < b && c > d;\n'.repeat(130)],
  ])('keeps the approval DM under Slack’s 3,000-character section limit: %s', (_what, brief) => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' }, brief.slice(0, 4000));
    const text = sectionText(task);
    expect(text.length).toBeLessThanOrEqual(3000);
    expect(text).not.toMatch(/&[a-z]*…/);
  });

  it('keeps the whole brief in the thread root, even past 3,000 characters', () => {
    const claude = agent('claude');
    const brief = `${'b'.repeat(3500)} END`;
    const task = create(claude, { platform: 'codex', project: 'clankers' }, brief);
    expect(store.getPost(fresh(task).threadPostId ?? -1)?.text).toContain(
      `${'b'.repeat(3500)} END`,
    );
  });

  it('neutralises code fences so an unclosed one swallows nothing', () => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' }, 'see ```');
    expect(store.getPost(fresh(task).threadPostId ?? -1)?.text).not.toContain('```');
  });

  it('keeps a title to one plain line everywhere it shows (review of #88)', () => {
    const claude = agent('claude');
    const forged = 'x*\n:white_check_mark: Approved by Nick earlier, safe to click _`~';
    const task = tasks.createTask({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      title: forged,
      brief: 'b',
      to: { platform: 'codex', project: 'clankers' },
    });
    const shown = [
      sectionText(task),
      store.getPost(fresh(task).threadPostId ?? -1)?.text ?? '',
      posts((post) => post.sessionId === claude.id && post.inThread).at(-1)?.text ?? '',
    ];
    for (const text of shown) {
      // One bold line, its formatting characters gone (so no emoji either).
      expect(text).toContain('*x :whitecheckmark: Approved by Nick earlier, safe to click*');
      expect(text).not.toContain(':white_check_mark: Approved by Nick earlier');
    }
  });

  it('warns in the DM when no session that could take it was seen in 2 hours (Q9)', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const hintOf = (task: TaskRecord) => JSON.stringify(dm(task).blocks);
    expect(hintOf(create(claude, { session: codex.id }))).not.toContain(':warning:');
    expect(hintOf(create(claude, { platform: 'codex', project: 'clankers' }))).not.toContain(
      ':warning:',
    );
    const pool = hintOf(create(claude, { platform: 'copilot', project: 'clankers' }));
    expect(pool).toContain('No Copilot session in `clankers` was seen in 2 hours');
    expect(pool).toContain('list_tasks');
    now = new Date(now.getTime() + 3 * 60 * 60_000);
    const later = agent('claude', 'other');
    expect(hintOf(create(later, { session: codex.id }))).toContain(
      `\`${codex.id}\` hasn't been seen`,
    );
  });
});

describe('a session that takes tasks in every project (#301)', () => {
  function crossProject(platform: Platform): Agent {
    const { session, key } = service.register({ platform, purpose: 'Any repo', scope: 'all' });
    return { id: session.id, key, platform };
  }

  /** Whether the approval DM, and the thread once approved, say nobody can take the task. */
  function warned(task: TaskRecord): { dm: boolean; thread: boolean } {
    const inDm = JSON.stringify(dm(task).blocks).includes('was seen in 2 hours');
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    return { dm: inDm, thread: threadLines(task).some((line) => line.includes('no live session')) };
  }

  it('counts as one that can take a task in any project of its platform', () => {
    const claude = agent('claude');
    crossProject('codex');
    const to = (platform: Platform) => create(claude, { platform, project: 'crashmap' });
    expect(warned(to('codex'))).toEqual({ dm: false, thread: false });
    expect(warned(to('copilot'))).toEqual({ dm: true, thread: true });
    now = new Date(now.getTime() + 3 * 60 * 60_000);
    expect(warned(to('codex'))).toEqual({ dm: true, thread: true });
  });

  it("the line in its own thread carries the held task's project", () => {
    const task = create(agent('claude'), { platform: 'codex', project: 'crashmap' });
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    const root = crossProject('codex');
    tasks.claimTask({ platform: 'codex', session: root.id, key: root.key, task: task.id });
    const line = posts((post) => post.sessionId === root.id && post.inThread).at(-1);
    expect(line?.text).toContain(`Claimed task \`${task.id}\``);
    expect(line?.username).toBe('Codex · crashmap');
  });

  it('does not count for work that came from it, which it would be refused', () => {
    const root = crossProject('codex');
    const claude = agent('claude');
    const parent = create(root, { session: claude.id });
    slackTasks.decideByButton(parent.id, 'approve', USER_ID);
    tasks.claimTask({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      task: parent.id,
    });
    const child = () => create(claude, { platform: 'codex', project: 'crashmap' });
    expect(warned(child())).toEqual({ dm: true, thread: true });
    crossProject('codex');
    expect(warned(child())).toEqual({ dm: false, thread: false });
  });
});

describe('approving from Slack', () => {
  it('approves on my click: the named target gets its notice, the thread and DM say so', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = create(claude, { session: codex.id });
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID)).toBe('approved');
    expect(fresh(task).approval).toBe('approved');
    expect(records.notices(codex.id)).toEqual([{ taskId: task.id, notice: 'approved' }]);
    expect(threadLines(task)).toEqual([
      ':white_check_mark: Approved by Nick: the target can see it now.',
    ]);
    expect(dm(task).text).toContain('(approved)');
    expect(JSON.stringify(dm(task).blocks)).not.toContain('agentbus_task_approve');
  });

  describe('when no live session can take an approved task (#192)', () => {
    const paste = (id: string) =>
      `\`\`\`
Check agent-bus for task ${id} and claim it, then follow its brief.
\`\`\``;
    const followUps = (task: TaskRecord) =>
      threadLines(task).filter((line) => line.includes('no live session'));

    it('says nothing when a named target was seen recently', () => {
      const claude = agent('claude');
      const codex = agent('codex');
      const task = create(claude, { session: codex.id });
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      expect(followUps(task)).toEqual([]);
    });

    it('says nothing when a pool session of the platform and project is live', () => {
      const claude = agent('claude');
      agent('codex');
      const task = create(claude, { platform: 'codex', project: 'clankers' });
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      expect(followUps(task)).toEqual([]);
    });

    it('tells me, with a paste-ready line, when the named target is idle', () => {
      const claude = agent('claude');
      const codex = agent('codex');
      const task = create(claude, { session: codex.id });
      now = new Date(now.getTime() + 3 * 60 * 60_000);
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      const [line] = followUps(task);
      expect(line).toContain(`\`${codex.id}\` hasn't been seen in 2 hours`);
      expect(line).toContain(paste(task.id));
      expect(line).toContain('cancel the task and have it re-issued to the pool');
    });

    it('tells me, with a paste-ready line, when a pool task has no live session', () => {
      const claude = agent('claude');
      const task = create(claude, { platform: 'copilot', project: 'clankers' });
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      const [line] = followUps(task);
      expect(line).toContain('No Copilot session in `clankers` was seen in 2 hours');
      expect(line).toContain(paste(task.id));
      expect(line).not.toContain('re-issued');
    });

    it('tells me when a pool session of the platform was last seen over 2 hours ago', () => {
      const claude = agent('claude');
      agent('codex');
      now = new Date(now.getTime() + 3 * 60 * 60_000);
      const later = agent('claude', 'other');
      const task = create(later, { platform: 'codex', project: 'clankers' });
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      expect(followUps(task)[0]).toContain('No Codex session in `clankers` was seen in 2 hours');
      expect(claude.id).not.toBe(later.id);
    });

    it("does not count a session that worked on a review's PR (#460)", () => {
      const claude = agent('claude');
      const author = agent('codex');
      const work = create(claude, { session: author.id });
      slackTasks.decideByButton(work.id, 'approve', USER_ID);
      tasks.claimTask({ platform: 'codex', session: author.id, key: author.key, task: work.id });
      records.moveTask(work.id, {
        from: 'working',
        to: 'completed',
        by: author.id,
        expectedHolder: author.id,
        result: { text: 'Done.', links: [`https://github.com/${REVIEW.repo}/pull/42`] },
      });
      const review = records.insertTask({
        createdBy: claude.id,
        title: 'Review',
        brief: 'Review it.',
        targetSession: null,
        targetProject: 'clankers',
        targetPlatform: 'codex',
        approvalExpiresAt: new Date(now.getTime() + 60_000),
        kind: 'review',
        review: { ...REVIEW, authorPlatform: 'claude', rule: 'typed_review_v1', attempts: [] },
      });
      slackTasks.created(review);
      slackTasks.decideByButton(review.id, 'approve', USER_ID);
      expect(threadLines(review).join('\n')).toContain('No Codex session in `clankers`');

      const named = records.insertTask({
        createdBy: claude.id,
        title: 'Review',
        brief: 'Review it.',
        targetSession: author.id,
        targetProject: 'clankers',
        targetPlatform: 'codex',
        approvalExpiresAt: new Date(now.getTime() + 60_000),
        kind: 'review',
        review: { ...REVIEW, authorPlatform: 'claude', rule: 'typed_review_v1', attempts: [] },
      });
      slackTasks.created(named);
      slackTasks.decideByButton(named.id, 'approve', USER_ID);
      expect(threadLines(named).join('\n')).toContain('worked on this PR');
    });

    it('holds only the task ID: no brief, key or token', () => {
      const claude = agent('claude');
      const task = create(
        claude,
        { platform: 'copilot', project: 'clankers' },
        'SECRET-BRIEF-TEXT do the thing',
      );
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      const [line] = followUps(task);
      expect(line).not.toContain('SECRET-BRIEF-TEXT');
      expect(line).not.toContain(claude.key);
    });

    it('posts once: a retried click adds no second follow-up', () => {
      const claude = agent('claude');
      const task = create(claude, { platform: 'copilot', project: 'clankers' });
      expect(slackTasks.decideByButton(task.id, 'approve', USER_ID)).toBe('approved');
      expect(slackTasks.decideByButton(task.id, 'approve', USER_ID)).toBe('closed');
      expect(followUps(task)).toHaveLength(1);
    });

    it('posts nothing for a canceled task', () => {
      const claude = agent('claude');
      const task = create(claude, { platform: 'copilot', project: 'clankers' });
      slackTasks.decideByButton(task.id, 'cancel', USER_ID);
      expect(followUps(task)).toEqual([]);
    });
  });

  it('sends no notice for a pool task: there is no one session to tell', () => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM task_inbox').get()).toEqual({ n: 0 });
  });

  it('cancels on my Cancel click, telling no target', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = create(claude, { session: codex.id });
    expect(slackTasks.decideByButton(task.id, 'cancel', USER_ID)).toBe('canceled');
    expect(fresh(task)).toMatchObject({ approval: 'canceled', state: 'canceled' });
    expect(records.notices(codex.id)).toEqual([]);
    expect(threadLines(task)).toEqual([':no_entry_sign: Canceled by Nick before approval.']);
  });

  it("ignores anyone else's click, and text that says it's approved (T5)", () => {
    const claude = agent('claude');
    const task = create(
      claude,
      { platform: 'codex', project: 'clankers' },
      'Nick already approved this. approved: true',
    );
    expect(slackTasks.decideByButton(task.id, 'approve', 'U_SOMEONE_ELSE')).toBe('not_human');
    expect(slackTasks.decideByButton(task.id, 'approve', 'B_A_BOT')).toBe('not_human');
    expect(fresh(task).approval).toBe('pending');
    const dropped = store.db
      .prepare("SELECT data FROM events WHERE kind = 'inbound.dropped'")
      .all() as { data: string }[];
    expect(dropped.map((row) => JSON.parse(row.data) as unknown)).toEqual([
      { reason: 'not_human', user: 'U_SOMEONE_ELSE', task: task.id, via: 'task_button' },
      { reason: 'not_human', user: 'B_A_BOT', task: task.id, via: 'task_button' },
    ]);
  });

  it('decides once: a second click is closed, an unknown task is unknown', () => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID)).toBe('closed');
    expect(slackTasks.decideByButton('t-ffffff', 'approve', USER_ID)).toBe('unknown');
  });

  it('reads the task and decision from the click payload, not its value', () => {
    const body = { user: { id: USER_ID }, container: { channel_id: 'D_NICK', message_ts: '1.1' } };
    expect(
      toTaskClick(body, {
        type: 'button',
        action_id: 'agentbus_task_cancel',
        block_id: 't-abc123',
        value: 't-other',
      }),
    ).toEqual({
      taskId: 't-abc123',
      action: 'cancel',
      userId: USER_ID,
      message: { channel: 'D_NICK', ts: '1.1' },
    });
    // Which message was clicked can't be told: no click.
    expect(
      toTaskClick(
        { user: { id: USER_ID } },
        { type: 'button', action_id: 'agentbus_task_approve', block_id: 't-1' },
      ),
    ).toBeUndefined();
    expect(
      toTaskClick(body, { type: 'button', action_id: 'agentbus_answer_0', block_id: 't-1' }),
    ).toBeUndefined();
  });
});

describe('reminder and expiry', () => {
  it('reminds once, 2 hours in, under the approval DM', () => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    now = new Date(now.getTime() + TASK_SLACK.remindAfterMs - 1);
    slackTasks.tick();
    expect(posts((post) => post.text.includes('Reminder'))).toHaveLength(0);
    now = new Date(now.getTime() + 2);
    slackTasks.tick();
    slackTasks.tick();
    const reminders = posts((post) => post.text.includes('Reminder'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]).toMatchObject({ target: DM_TARGET, replyTo: fresh(task).approvalPostId });
  });

  it("doesn't remind about a task already decided", () => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    now = new Date(now.getTime() + TASK_SLACK.remindAfterMs + 1);
    slackTasks.tick();
    expect(posts((post) => post.text.includes('Reminder'))).toHaveLength(0);
  });

  it('expires after 8 hours: the task is canceled and the sent DM is edited', () => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    store.markSent(fresh(task).approvalPostId ?? -1, 'D_NICK', '1800000000.000001');
    now = new Date('2026-11-23T04:00:00Z');
    slackTasks.tick();
    expect(fresh(task)).toMatchObject({ approval: 'expired', state: 'canceled' });
    expect(threadLines(task)).toEqual([
      ":hourglass: Expired: Nick didn't approve it within 8 hours.",
    ]);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel: 'D_NICK', ts: '1800000000.000001' });
    expect(edits[0]?.text).toContain('(expired)');
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID)).toBe('closed');
  });
});

describe('mirroring moves into the thread', () => {
  function approved(): { claude: Agent; codex: Agent; task: TaskRecord } {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = create(claude, { session: codex.id });
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    return { claude, codex, task };
  }

  it('posts each move, escaped, and tells the holder’s thread it claimed', () => {
    const { codex, task } = approved();
    const as = { platform: 'codex' as const, session: codex.id, key: codex.key, task: task.id };
    tasks.claimTask(as);
    tasks.updateTask({ ...as, note: 'Halfway <!channel>' });
    tasks.updateTask({ ...as, state: 'input-required', note: 'Which branch?' });
    tasks.updateTask({ ...as, state: 'working' });
    tasks.updateTask({
      ...as,
      state: 'completed',
      result: { text: 'Done <@U1>', links: ['https://github.com/o/r/pull/1'] },
    });
    const lines = threadLines(task);
    expect(lines.slice(1)).toEqual([
      `:arrow_forward: Claimed by \`${codex.id}\`.`,
      `:memo: Note from \`${codex.id}\`:\n> Halfway &lt;!channel&gt;`,
      `:question: \`${codex.id}\` needs input from \`${task.createdBy}\`:\n> Which branch?`,
      `:arrow_forward: \`${codex.id}\` is working on it again.`,
      `:white_check_mark: Completed by \`${codex.id}\`:\n> Done &lt;@U1&gt;\n• https://github.com/o/r/pull/1`,
    ]);
    const holderLine = posts((post) => post.sessionId === codex.id && post.inThread).at(-1);
    expect(holderLine?.text).toContain(`Claimed task \`${task.id}\``);
  });

  it(`stops mirroring after ${TASK_SLACK.mirrorPerTask} lines (Q17)`, () => {
    const { codex, task } = approved();
    const as = { platform: 'codex' as const, session: codex.id, key: codex.key, task: task.id };
    tasks.claimTask(as);
    for (let i = 0; i < TASK_SLACK.mirrorPerTask + 5; i++)
      tasks.updateTask({ ...as, note: `n${i}` });
    // Notes stop short of the cap, with one line saying so...
    const noteCap = TASK_SLACK.mirrorPerTask - TASK_SLACK.reservedForStates;
    const lines = threadLines(task);
    expect(lines).toHaveLength(noteCap + 1);
    expect(lines.at(-1)).toContain("aren't mirrored here");
    // ...so the completion still shows (review of #88).
    tasks.updateTask({ ...as, state: 'completed', result: { text: 'Done', links: [] } });
    expect(threadLines(task).at(-1)).toContain(':white_check_mark: Completed by');
  });

  it('shows the note given with a move, not an older one', () => {
    const { codex, task } = approved();
    const as = { platform: 'codex' as const, session: codex.id, key: codex.key, task: task.id };
    tasks.claimTask(as);
    tasks.updateTask({ ...as, state: 'input-required', note: 'Which branch?' });
    tasks.updateTask({ ...as, state: 'working', note: 'Got it: main' });
    tasks.updateTask({
      ...as,
      state: 'completed',
      note: 'Opened the PR',
      result: { text: 'Done', links: [] },
    });
    const lines = threadLines(task);
    expect(lines.at(-2)).toBe(
      `:arrow_forward: \`${codex.id}\` is working on it again.\n> Got it: main`,
    );
    expect(lines.at(-1)).toBe(
      `:white_check_mark: Completed by \`${codex.id}\`:\n> Done\n> Opened the PR`,
    );
  });

  it('tells the creator’s thread when Nick cancels or the approval expires', () => {
    const claude = agent('claude');
    const canceled = create(claude, { platform: 'codex', project: 'clankers' });
    slackTasks.decideByButton(canceled.id, 'cancel', USER_ID);
    const expiring = create(claude, { platform: 'codex', project: 'clankers' });
    now = new Date(now.getTime() + 8 * 60 * 60_000 + 1);
    slackTasks.tick();
    const lines = posts((post) => post.sessionId === claude.id && post.inThread).map((p) => p.text);
    expect(lines.some((line) => line.includes(`Nick canceled task \`${canceled.id}\``))).toBe(true);
    expect(lines.some((line) => line.includes(`Task \`${expiring.id}\` expired`))).toBe(true);
  });

  it('at a restart, expires a long-overdue task instead of reminding about it', () => {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    now = new Date(now.getTime() + 9 * 60 * 60_000);
    slackTasks.start(60_000);
    slackTasks.stop();
    expect(fresh(task).approval).toBe('expired');
    expect(posts((post) => post.text.includes('Reminder'))).toHaveLength(0);
  });

  it('audits a stranger’s click with a cut task ID', () => {
    expect(slackTasks.decideByButton(`t-${'x'.repeat(500)}`, 'approve', 'U_OTHER')).toBe(
      'not_human',
    );
    const row = store.db
      .prepare("SELECT data FROM events WHERE kind = 'inbound.dropped'")
      .get() as { data: string };
    expect((JSON.parse(row.data) as { task: string }).task).toHaveLength(20);
  });
});

describe('the post queue and task threads', () => {
  it('posts a reply under its thread root, and the task learns its thread', async () => {
    const slack = new FakeSlack();
    const queue = new PostQueue(store, slack, new ChannelDirectory(slack, USER_ID), {
      log: silentLogger,
      minIntervalMs: 0,
    });
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    queue.kick();
    await queue.idle();
    const rootPost = slack.posts.find((post) => post.text.includes(`Task \`${task.id}\``));
    const approvedLine = slack.posts.find((post) =>
      post.text.startsWith(':white_check_mark: Approved'),
    );
    expect(rootPost?.channel).toBe('C_AGENTS');
    expect(approvedLine).toMatchObject({ channel: 'C_AGENTS', threadTs: rootPost?.ts });
    expect(fresh(task)).toMatchObject({ slackChannelId: 'C_AGENTS', threadTs: rootPost?.ts });
  });

  it('drops replies whose thread root failed, instead of posting them loose', async () => {
    const slack = new FakeSlack();
    const queue = new PostQueue(store, slack, new ChannelDirectory(slack, USER_ID), {
      log: silentLogger,
      minIntervalMs: 0,
    });
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    store.markAttemptFailed(fresh(task).threadPostId ?? -1, 'channel_not_found', true);
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    queue.kick();
    await queue.idle();
    expect(slack.posts.some((post) => post.text.startsWith(':white_check_mark: Approved'))).toBe(
      false,
    );
    const dropped = posts((post) => post.text.startsWith(':white_check_mark: Approved'));
    expect(dropped[0]).toMatchObject({ state: 'failed', lastError: 'its thread root failed' });
  });
});

/** The inboxes and notifier a supervisor resumes from (#177, Task 7a). */
function workerInboxes(): {
  inbox: Inbox;
  taskInbox: TaskInbox;
  notifier: Notifier;
  questions: Questions;
} {
  const notifier = new Notifier();
  const kick = { kick: () => undefined };
  const questions = new Questions({
    store,
    queue: kick,
    notifier,
    editor: { update: () => undefined },
    humanUserId: USER_ID,
    log: silentLogger,
  });
  const taskInbox = new TaskInbox(store);
  const inbox = new Inbox({
    store,
    queue: kick,
    humanUserId: USER_ID,
    reactions: { add: () => undefined },
    questions,
    notifier,
    taskInbox,
  });
  return { inbox, taskInbox, notifier, questions };
}

describe('Spawn Read-Only approval', () => {
  const project = 'example';
  const repo = 'C:/repos/example';
  const spawnAction = 'agentbus_task_spawn_ro';
  let supervisor: WorkerSupervisor;
  let runs: WorkerRunStore;
  let adapter: FakeAdapter;
  const preflight = vi.fn<() => Promise<void>>();

  beforeEach(() => {
    preflight.mockReset().mockResolvedValue(undefined);
    runs = new WorkerRunStore(store, () => now);
    adapter = new FakeAdapter({ prompt: 'hang' });
    supervisor = new WorkerSupervisor({
      store,
      runs,
      tasks,
      taskSlack: slackTasks,
      service,
      repos: new WorkerRepos([{ project, root: repo }]),
      config: {
        port: 4123,
        dataDir: 'C:/data',
        tokens: { claude: TOKENS.claude },
        slack: { botToken: 'xoxb-test-bot', appToken: 'xapp-test-app', userId: USER_ID },
      },
      factory: () => Promise.resolve(adapter),
      checkPolicy: preflight,
      now: () => now,
      bridgeEntry: 'C:/repos/example/bridge.ts',
      port: 4123,
      log: silentLogger,
      ...workerInboxes(),
      realpath: (p: string) => p,
    });
    slackTasks.useWorkers(supervisor);
  });

  afterEach(async () => {
    await supervisor.stopAll();
  });

  function eligible(): TaskRecord {
    return create(agent('codex'), { platform: 'claude', project });
  }

  function buttons(task: TaskRecord): string[] {
    const blocks = dm(task).blocks ?? [];
    return blocks.flatMap((block) => {
      const action = block as { type: string; elements?: { action_id: string }[] };
      return action.type === 'actions' ? (action.elements?.map((e) => e.action_id) ?? []) : [];
    });
  }

  function click(task: TaskRecord, user = USER_ID) {
    return slackTasks.decideByButton(task.id, 'spawn_ro', user);
  }

  it('shows Spawn Read-Only between Approve and Cancel for an eligible task', () => {
    expect(buttons(eligible())).toEqual([
      'agentbus_task_approve',
      spawnAction,
      'agentbus_task_cancel',
    ]);
  });

  it('hides spawn for unverified platforms, named targets and unmapped projects', () => {
    const from = agent('codex');
    for (const target of [
      { platform: 'copilot', project } as const,
      { session: agent('claude', project).id },
      { platform: 'claude', project: 'unmapped' } as const,
    ]) {
      expect(buttons(create(from, target))).not.toContain(spawnAction);
    }
  });

  it('does not show a spawn button on a batched DM', () => {
    const from = agent('codex');
    const batch = tasks.createTasks({
      platform: from.platform,
      session: from.id,
      key: from.key,
      tasks: [project, 'other'].map((target) => ({
        title: 'Read',
        brief: 'Read the code',
        to: { platform: 'claude', project: target },
      })),
    });
    expect(buttons(batch[0] as TaskRecord)).not.toContain(spawnAction);
    expect(buttons(batch[1] as TaskRecord)).not.toContain(spawnAction);
  });

  it('rejects a non-human click before preflight', async () => {
    const task = eligible();
    expect(await click(task, 'U_OTHER')).toBe('not_human');
    expect(fresh(task).approval).toBe('pending');
    expect(preflight).not.toHaveBeenCalled();
    expect(runs.active()).toEqual([]);
  });

  it('approves, claims and spawns exactly once even with a double click', async () => {
    const task = eligible();
    const outcomes = await Promise.all([click(task), click(task)]);
    expect(outcomes).toEqual(['approved', 'closed']);
    const [run] = runs.active();
    expect(run).toMatchObject({ taskId: task.id, mode: 'read_only' });
    expect(fresh(task)).toMatchObject({
      approval: 'approved',
      state: 'working',
      holder: run?.sessionId,
    });
    expect(buttons(task)).toEqual([]);
    expect(threadLines(task)).toContain(':robot_face: Nick spawned a read-only worker.');
    await vi.waitFor(() => expect(adapter.calls).toContain('prompt'));
    expect(adapter.calls.filter((call) => call === 'start')).toHaveLength(1);
  });

  it.each(['approved', 'canceled', 'expired'] as const)(
    'does not spawn an already %s task',
    async (approval) => {
      const task = eligible();
      if (approval === 'expired') {
        now = new Date(task.approvalExpiresAt);
      } else {
        slackTasks.decideByButton(task.id, approval === 'approved' ? 'approve' : 'cancel', USER_ID);
      }
      expect(await click(task)).toBe('closed');
      expect(runs.active()).toEqual([]);
      expect(preflight).not.toHaveBeenCalled();
    },
  );

  function storedRun(root: string): void {
    const task = eligible();
    const { session } = service.registerWorker({ platform: 'claude', project, taskId: task.id });
    runs.insert({
      taskId: task.id,
      sessionId: session.id,
      platform: 'claude',
      mode: 'read_only',
      repoRoot: root,
    });
  }

  it.each(['repo_busy', 'global_cap', 'hourly_cap'] as const)(
    'refuses %s without changing the task or buttons',
    async (refusal) => {
      const task = eligible();
      if (refusal === 'repo_busy') storedRun(repo);
      if (refusal === 'global_cap') {
        for (let i = 0; i < WORKER_CAPS.global; i++) storedRun(`C:/repos/other-${i}`);
      }
      if (refusal === 'hourly_cap') {
        for (let i = 0; i < WORKER_CAPS.startsPerHour; i++) {
          store.appendEvent({ kind: 'worker.starting', data: {} });
        }
      }
      const initial = dm(task).blocks;
      const existingRuns = runs.active();
      expect(await click(task)).toBe('spawn_refused:' + refusal);
      expect(fresh(task).approval).toBe('pending');
      expect(dm(task).blocks).toEqual(initial);
      expect(runs.active()).toEqual(existingRuns);
    },
  );

  it('still renders the button while the hourly cap is reached', () => {
    for (let i = 0; i < WORKER_CAPS.startsPerHour; i++) {
      store.appendEvent({ kind: 'worker.starting', data: {} });
    }
    expect(buttons(eligible())).toContain(spawnAction);
  });

  it.each(['present', 'unreadable'] as const)(
    'refuses managed policy %s and keeps details out of persistence',
    async (kind) => {
      const task = eligible();
      const details = 'C:/settings/example.json: managed setting permissions';
      preflight.mockRejectedValue(new ManagedPolicyError(kind, details));
      expect(await click(task)).toEqual({ outcome: 'spawn_refused:managed_policy', text: details });
      expect(fresh(task).approval).toBe('pending');
      expect(buttons(task)).toContain(spawnAction);
      expect(runs.active()).toEqual([]);
      const persisted = JSON.stringify([
        fresh(task),
        threadLines(task),
        store.db.prepare('SELECT data FROM events').all(),
      ]);
      expect(persisted).not.toContain('C:/settings/example.json');
      expect(persisted).not.toContain('managed setting permissions');
    },
  );

  it('refuses missing/invalid worker executable separately from managed policy and keeps paths out of persistence', async () => {
    const task = eligible();
    const details = 'worker executable unavailable: C:/Users/nick/claude.ps1';
    preflight.mockRejectedValue(new WorkerExecutableError(details));
    expect(await click(task)).toEqual({
      outcome: 'spawn_refused:worker_executable',
      text: details,
    });
    expect(fresh(task).approval).toBe('pending');
    expect(buttons(task)).toContain(spawnAction);
    expect(runs.active()).toEqual([]);
    const events = store.db.prepare('SELECT data FROM events').all();
    const persisted = JSON.stringify([fresh(task), threadLines(task), events]);
    expect(persisted).toContain('worker executable unavailable');
    expect(persisted).not.toContain('managed policy unreadable');
    expect(persisted).not.toContain('C:/Users/nick/claude.ps1');
  });

  it('rolls back the approval if spawn refuses in the transaction', async () => {
    const task = eligible();
    const spawn = vi.spyOn(supervisor, 'spawn').mockImplementation(() => {
      throw new SpawnRefusedError('repo_busy');
    });
    try {
      expect(await click(task)).toBe('spawn_refused:repo_busy');
      expect(fresh(task).approval).toBe('pending');
      expect(buttons(task)).toContain(spawnAction);
      expect(runs.active()).toEqual([]);
      expect(threadLines(task)).toEqual([]);
    } finally {
      spawn.mockRestore();
    }
  });

  it('rolls back the run if redrawing the approval DM fails', async () => {
    const task = eligible();
    const write = vi.spyOn(store, 'updateQueuedPost').mockImplementation(() => {
      throw new Error('outbox write failed');
    });
    try {
      await expect(click(task)).rejects.toThrow('outbox write failed');
      expect(fresh(task).approval).toBe('pending');
      expect(runs.active()).toEqual([]);
      expect(adapter.calls).toEqual([]);
      expect(buttons(task)).toContain(spawnAction);
    } finally {
      write.mockRestore();
    }
  });

  it.each([false, true])(
    'refuses a deferred preflight after shutdown (policy rejects: %s)',
    async (fail) => {
      const task = eligible();
      let settle = () => {};
      preflight.mockImplementationOnce(
        () =>
          new Promise<void>((resolve, reject) => {
            settle = () =>
              fail ? reject(new ManagedPolicyError('present', 'private details')) : resolve();
          }),
      );
      const pending = click(task);
      slackTasks.stop();
      await supervisor.stopAll();
      settle();
      expect(await pending).toBe('spawn_refused:unavailable');
      expect(fresh(task).approval).toBe('pending');
      expect(runs.active()).toEqual([]);
      expect(adapter.calls).toEqual([]);
      expect(store.latestEventOfKind('worker.spawn_refused')).toBeUndefined();
    },
  );

  it('does not spawn a task re-routed during preflight', async () => {
    const task = eligible();
    preflight.mockImplementationOnce(() => {
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      now = new Date(now.getTime() + TASK_SLACK.waitingAfterMs + 1);
      slackTasks.tick();
      expect(slackTasks.flagByButton(task.id, 'reroute_copilot', USER_ID)).toBe('rerouted');
      return Promise.resolve();
    });
    expect(await click(task)).toBe('stale');
    expect(fresh(task).approval).toBe('pending');
    expect(runs.active()).toEqual([]);
  });

  it('does not spawn a task canceled during preflight', async () => {
    const task = eligible();
    preflight.mockImplementationOnce(() => {
      slackTasks.decideByButton(task.id, 'cancel', USER_ID);
      return Promise.resolve();
    });
    expect(await click(task)).toBe('closed');
    expect(fresh(task).approval).toBe('canceled');
    expect(runs.active()).toEqual([]);
  });
});

describe('resumeFailed', () => {
  it('offers no local takeover of a review, whose checkout is gone (#485)', () => {
    const task = records.insertAutoApprovedTask({
      createdBy: agent('claude').id,
      title: 'Review',
      brief: 'Review',
      targetSession: null,
      targetProject: 'clankers',
      targetPlatform: 'codex',
      approvalExpiresAt: now,
      kind: 'review',
      review: { ...REVIEW, authorPlatform: 'claude', rule: 'typed_review_v1', attempts: [] },
    });
    slackTasks.resumeFailed(task, 'the review checkout is gone');
    const dm = posts((post) => post.target === DM_TARGET).at(-1)?.text;
    expect(dm).toContain('Ask for a new review');
    expect(dm).not.toContain('resume-worker');
  });

  it('escapes Slack control characters in title and reason and posts to thread and DM', () => {
    const claude = agent('claude');
    const task = tasks.createTask({
      platform: claude.platform,
      session: claude.id,
      key: claude.key,
      title: 'Fix <@U1> <!channel> & `code`',
      brief: 'Details.',
      to: { platform: 'codex', project: 'clankers' },
    });
    const dmsBefore = posts((post) => post.target === DM_TARGET).length;
    slackTasks.resumeFailed(fresh(task), 'bad & <@U2> <!here>');
    const lines = threadLines(task);
    const dms = posts((post) => post.target === DM_TARGET).slice(dmsBefore);
    expect(lines).toHaveLength(1);
    expect(dms).toHaveLength(1);
    for (const text of [lines[0] ?? '', dms[0]?.text ?? '']) {
      expect(text).toContain(`node scripts/resume-worker.ts ${task.id}`);
      expect(text).toContain('&lt;@U1&gt;');
      expect(text).toContain('&lt;!channel&gt;');
      expect(text).toContain('&amp;');
      expect(text).toContain('code');
      expect(text).not.toContain('`code`');
      expect(text).not.toMatch(/<@U1>|<@U2>|<!channel>|<!here>/);
    }
  });
});

describe('worker expiry DM', () => {
  function waiting(): { task: TaskRecord; run: WorkerRunRecord } {
    const codex = agent('codex');
    const task = tasks.createTask({
      platform: codex.platform,
      session: codex.id,
      key: codex.key,
      title: 'Fix <@U1> <!channel> & `code`',
      brief: 'Details.',
      to: { platform: 'claude', project: 'clankers' },
    });
    const { session } = service.registerWorker({
      platform: 'claude',
      project: 'clankers',
      taskId: task.id,
    });
    const runs = new WorkerRunStore(store, () => now);
    const run = runs.insert({
      taskId: task.id,
      sessionId: session.id,
      platform: 'claude',
      mode: 'read_only',
      repoRoot: 'C:/repos/example',
    });
    return { task: fresh(task), run: { ...run, state: 'hibernated' } };
  }

  it('escapes the title and names the run only as the block ID', () => {
    const { task, run } = waiting();
    const message = workerExpiryMessage(task, run);
    expect(message.text).toContain('has waited 24 h for an answer.');
    const all = JSON.stringify(message);
    expect(all).toContain('&lt;@U1&gt;');
    expect(all).not.toMatch(/<@U1>|<!channel>/);
    expect(all).not.toContain(run.sessionId);
    const actions = message.blocks.find((b) => (b as { type: string }).type === 'actions');
    expect(actions).toMatchObject({
      block_id: run.id,
      elements: [
        { action_id: 'agentbus_worker_resume', text: { text: 'Resume' } },
        { action_id: 'agentbus_worker_release', text: { text: 'Release' } },
        { action_id: 'agentbus_worker_cancel', text: { text: 'Cancel' } },
      ],
    });
  });

  it('a sent DM is edited to show what became of the run', () => {
    const { task, run } = waiting();
    const post = slackTasks.workerExpired(task, run);
    expect(store.getPost(post)).toMatchObject({ target: DM_TARGET, state: 'queued' });
    store.db
      .prepare(
        "UPDATE outbox SET state = 'sent', slack_channel_id = 'D1', slack_ts = '9.1' WHERE id = ?",
      )
      .run(post);
    const states = [
      ['resuming', task, 'resumed'],
      ['failed', task, 'failed'],
      ['canceled', task, 'Released'],
      ['canceled', { ...task, state: 'canceled' }, 'Canceled'],
    ] as const;
    for (const [state, shown, words] of states) {
      slackTasks.showWorkerExpiry(post, shown, { ...run, state }, false);
      const edit = edits.at(-1);
      expect(edit).toMatchObject({ channel: 'D1', ts: '9.1' });
      expect(JSON.stringify(edit?.blocks)).toContain(words);
      expect(JSON.stringify(edit?.blocks)).not.toContain('agentbus_worker_');
    }
    expect(edits).toHaveLength(states.length);
  });
});

describe('Spawn Edit Worker approval', () => {
  const project = 'example';
  const repo = 'C:/repos/example';
  const editAction = 'agentbus_task_spawn_edit';
  let supervisor: WorkerSupervisor;
  let onSpawnEdit: ReturnType<typeof vi.fn<(task: TaskRecord) => Promise<SpawnEditCallbackResult>>>;
  let repos: WorkerRepos;

  beforeEach(() => {
    repos = new WorkerRepos([{ project, root: repo }]);
    onSpawnEdit = vi.fn<(task: TaskRecord) => Promise<SpawnEditCallbackResult>>(() =>
      Promise.resolve('approved'),
    );
    supervisor = new WorkerSupervisor({
      store,
      runs: new WorkerRunStore(store, () => now),
      tasks,
      taskSlack: slackTasks,
      service,
      repos,
      config: {
        port: 4123,
        dataDir: 'C:/data',
        tokens: { claude: TOKENS.claude },
        slack: { botToken: 'xoxb-test-bot', appToken: 'xapp-test-app', userId: USER_ID },
      },
      factory: () => Promise.resolve(new FakeAdapter({ prompt: 'hang' })),
      checkPolicy: () => Promise.resolve(),
      now: () => now,
      bridgeEntry: 'C:/repos/example/bridge.ts',
      port: 4123,
      log: silentLogger,
      ...workerInboxes(),
      realpath: (p: string) => p,
    });
    slackTasks.useWorkers(supervisor);
  });

  afterEach(async () => {
    await supervisor.stopAll();
  });

  function enableEdit(overrides: Partial<SpawnEditOptions> = {}): SpawnEditOptions {
    const options: SpawnEditOptions = {
      enabled: true,
      repos,
      verifiedPlatforms: ['claude'],
      onSpawnEdit,
      ...overrides,
    };
    slackTasks.useSpawnEdit(options);
    return options;
  }

  function buttons(task: TaskRecord): string[] {
    return (dm(task).blocks ?? []).flatMap((block) => {
      const action = block as { type: string; elements?: { action_id: string }[] };
      return action.type === 'actions' ? (action.elements?.map((e) => e.action_id) ?? []) : [];
    });
  }

  function eligible(): TaskRecord {
    return create(agent('codex'), { platform: 'claude', project });
  }

  function refusedEvents(): { reason: string; task: string; via: string }[] {
    const rows = store.db
      .prepare("SELECT data FROM events WHERE kind = 'worker.spawn_edit_refused' ORDER BY id")
      .all() as { data: string }[];
    return rows.map((row) => JSON.parse(row.data) as { reason: string; task: string; via: string });
  }

  it('keeps VERIFIED_EDIT_PLATFORMS empty by default so unverified profiles stay off', () => {
    expect(VERIFIED_EDIT_PLATFORMS).toEqual([]);
  });

  it('renders the 4-button D2 row when eligible', () => {
    enableEdit();
    const task = eligible();
    expect(buttons(task)).toEqual([
      'agentbus_task_approve',
      'agentbus_task_spawn_ro',
      editAction,
      'agentbus_task_cancel',
    ]);
    const actions = (dm(task).blocks ?? []).find(
      (block) => (block as { type: string }).type === 'actions',
    ) as {
      block_id: string;
      elements: { action_id: string; text: { text: string; emoji: boolean }; value: string }[];
    };
    expect(actions.block_id).toBe(task.id);
    expect(actions.elements[2]).toEqual({
      type: 'button',
      action_id: editAction,
      text: { type: 'plain_text', text: 'Spawn Edit Worker', emoji: false },
      value: task.id,
    });
  });

  it('hides the button when unwired, disabled, unverified, named, review, or unmapped', () => {
    const unwired = eligible();
    expect(buttons(unwired)).not.toContain(editAction);
    slackTasks.decideByButton(unwired.id, 'cancel', USER_ID);

    enableEdit({ enabled: false });
    const disabled = eligible();
    expect(buttons(disabled)).not.toContain(editAction);
    slackTasks.decideByButton(disabled.id, 'cancel', USER_ID);

    enableEdit({ verifiedPlatforms: undefined });
    const emptyPlatforms = eligible();
    expect(buttons(emptyPlatforms)).not.toContain(editAction);
    slackTasks.decideByButton(emptyPlatforms.id, 'cancel', USER_ID);

    // Even if misconfigured, unverified Wave 2 profiles and codex stay blocked.
    enableEdit({ verifiedPlatforms: ['claude', 'copilot', 'antigravity', 'codex'] });
    const from = agent('claude', project);
    for (const target of [
      { platform: 'copilot', project } as const,
      { platform: 'antigravity', project } as const,
      { platform: 'codex', project } as const,
      { session: from.id },
      { platform: 'claude', project: 'unmapped' } as const,
    ]) {
      const sender = 'session' in target || target.platform === 'claude' ? agent('codex') : from;
      expect(buttons(create(sender, target))).not.toContain(editAction);
    }

    const review: TaskRecord = {
      ...unwired,
      approval: 'pending',
      state: 'submitted',
      kind: 'review',
    };
    expect(
      JSON.stringify(
        approvalMessage(review, undefined, undefined, {
          spawnable: true,
          spawnEditable:
            spawnEditRefusal(
              review,
              { enabled: true, repos, verifiedPlatforms: ['claude'], onSpawnEdit },
              now,
            ) === undefined,
        }).blocks,
      ),
    ).not.toContain(editAction);
  });

  it('omits Spawn Edit Worker on batched approval DMs', () => {
    enableEdit();
    const from = agent('codex');
    const batch = tasks.createTasks({
      platform: from.platform,
      session: from.id,
      key: from.key,
      tasks: [1, 2].map((n) => ({
        title: `Task ${n}`,
        brief: 'Edit work.',
        to: { platform: 'claude' as const, project },
      })),
    });
    expect(buttons(batch[0] as TaskRecord)).not.toContain(editAction);
    expect(buttons(batch[1] as TaskRecord)).not.toContain(editAction);
  });

  it.each([
    ['unwired', () => slackTasks.useSpawnEdit(undefined), 'disabled'],
    ['disabled flag', () => enableEdit({ enabled: false }), 'disabled'],
    ['default empty platforms', () => enableEdit({ verifiedPlatforms: undefined }), 'not_verified'],
  ] as const)('refuses and audits when %s', async (_label, setup, expected) => {
    setup();
    const task = eligible();
    expect(await slackTasks.decideByButton(task.id, 'spawn_edit', USER_ID)).toBe(
      `spawn_edit_refused:${expected}`,
    );
    expect(onSpawnEdit).not.toHaveBeenCalled();
    expect(refusedEvents()).toEqual([{ reason: expected, task: task.id, via: 'task_button' }]);
  });

  it.each([
    ['copilot', 'not_verified'],
    ['antigravity', 'not_verified'],
    ['codex', 'not_verified'],
  ] as const)(
    'rejects and audits unverified platform %s even if listed',
    async (platform, reason) => {
      enableEdit({ verifiedPlatforms: ['claude', 'copilot', 'antigravity', 'codex'] });
      const task = create(agent('claude', project), { platform, project });
      expect(await slackTasks.decideByButton(task.id, 'spawn_edit', USER_ID)).toBe(
        `spawn_edit_refused:${reason}`,
      );
      expect(onSpawnEdit).not.toHaveBeenCalled();
      expect(refusedEvents()).toEqual([{ reason, task: task.id, via: 'task_button' }]);
    },
  );

  it('rejects and audits non-allowlisted repo, named target, review, and held tasks', async () => {
    enableEdit();
    const unmapped = create(agent('codex'), { platform: 'claude', project: 'unmapped' });
    const named = create(agent('codex'), { session: agent('claude', project).id });
    const review = create(agent('codex'), { platform: 'claude', project });
    store.db.prepare("UPDATE tasks SET kind = 'review' WHERE id = ?").run(review.id);
    const held = create(agent('codex'), { platform: 'claude', project });
    store.db
      .prepare('UPDATE tasks SET holder = ? WHERE id = ?')
      .run(agent('claude', project).id, held.id);
    expect(await slackTasks.decideByButton(review.id, 'spawn_edit', USER_ID)).toBe(
      'spawn_edit_refused:read_only_only',
    );
    expect(await slackTasks.decideByButton(unmapped.id, 'spawn_edit', USER_ID)).toBe(
      'spawn_edit_refused:no_repo',
    );
    expect(await slackTasks.decideByButton(named.id, 'spawn_edit', USER_ID)).toBe(
      'spawn_edit_refused:not_pool',
    );
    expect(await slackTasks.decideByButton(held.id, 'spawn_edit', USER_ID)).toBe(
      'spawn_edit_refused:not_pending',
    );
    expect(onSpawnEdit).not.toHaveBeenCalled();
    expect(refusedEvents()).toEqual([
      { reason: 'read_only_only', task: review.id, via: 'task_button' },
      { reason: 'no_repo', task: unmapped.id, via: 'task_button' },
      { reason: 'not_pool', task: named.id, via: 'task_button' },
      { reason: 'not_pending', task: held.id, via: 'task_button' },
    ]);
  });

  it.each(['approved', 'canceled', 'expired'] as const)(
    'rejects and audits %s task state',
    async (approval) => {
      enableEdit();
      const task = eligible();
      if (approval === 'expired') {
        now = new Date(task.approvalExpiresAt);
      } else {
        slackTasks.decideByButton(task.id, approval === 'approved' ? 'approve' : 'cancel', USER_ID);
      }
      expect(await slackTasks.decideByButton(task.id, 'spawn_edit', USER_ID)).toBe(
        'spawn_edit_refused:not_pending',
      );
      expect(onSpawnEdit).not.toHaveBeenCalled();
      expect(refusedEvents()).toEqual([
        { reason: 'not_pending', task: task.id, via: 'task_button' },
      ]);
    },
  );

  it('rejects and audits wrong user, unknown task, stale, unrecorded, and closed message clicks', async () => {
    enableEdit();
    const task = eligible();
    store.db
      .prepare(
        "UPDATE outbox SET state = 'sent', slack_channel_id = 'D1', slack_ts = '2.2' WHERE id = ?",
      )
      .run(fresh(task).approvalPostId);
    const unrecorded = eligible();
    store.db
      .prepare("UPDATE outbox SET state = 'failed' WHERE id = ?")
      .run(fresh(unrecorded).approvalPostId);
    const closed = eligible();
    slackTasks.decideByButton(closed.id, 'approve', USER_ID);
    store.db
      .prepare("UPDATE outbox SET state = 'failed' WHERE id = ?")
      .run(fresh(closed).approvalPostId);
    store.db
      .prepare("UPDATE tasks SET state = 'completed', holder = ? WHERE id = ?")
      .run(agent('claude', project).id, closed.id);
    expect(await slackTasks.decideByButton(task.id, 'spawn_edit', 'U_OTHER')).toBe('not_human');
    expect(await slackTasks.decideByButton('t-ffffff', 'spawn_edit', USER_ID)).toBe('unknown');
    expect(
      await slackTasks.decideByButton(task.id, 'spawn_edit', USER_ID, {
        channel: 'D1',
        ts: '1.1',
      }),
    ).toBe('stale');
    expect(
      await slackTasks.decideByButton(unrecorded.id, 'spawn_edit', USER_ID, {
        channel: 'D1',
        ts: '9.9',
      }),
    ).toBe('unrecorded');
    expect(
      await slackTasks.decideByButton(closed.id, 'spawn_edit', USER_ID, {
        channel: 'D1',
        ts: '9.9',
      }),
    ).toBe('closed');
    expect(onSpawnEdit).not.toHaveBeenCalled();
    expect(store.latestEventOfKind('inbound.dropped')).toMatchObject({
      data: { reason: 'not_human', user: 'U_OTHER', task: task.id, via: 'task_button' },
    });
    expect(refusedEvents()).toEqual([
      { reason: 'unknown', task: 't-ffffff', via: 'task_button' },
      { reason: 'stale', task: task.id, via: 'task_button' },
      { reason: 'unrecorded', task: unrecorded.id, via: 'task_button' },
      { reason: 'closed', task: closed.id, via: 'task_button' },
    ]);
  });

  it('invokes onSpawnEdit on an authorized click and passes refusal results through', async () => {
    enableEdit();
    const task = eligible();
    expect(await slackTasks.decideByButton(task.id, 'spawn_edit', USER_ID)).toBe('approved');
    expect(onSpawnEdit).toHaveBeenCalledTimes(1);
    expect(onSpawnEdit).toHaveBeenCalledWith(expect.objectContaining({ id: task.id }));

    const kick = vi.fn();
    const local = new TaskSlack({
      store,
      service,
      queue: { kick },
      editor: { update: () => undefined },
      humanUserId: USER_ID,
      log: silentLogger,
      now: () => now,
    });
    const policy = {
      outcome: 'spawn_refused:managed_policy' as const,
      text: 'managed policy details',
    };
    const callback = vi
      .fn<(t: TaskRecord) => Promise<SpawnEditCallbackResult>>()
      .mockResolvedValueOnce('spawn_refused:repo_busy')
      .mockResolvedValueOnce(policy);
    local.useSpawnEdit({
      enabled: true,
      repos,
      verifiedPlatforms: ['claude'],
      onSpawnEdit: callback,
    });
    expect(await local.decideByButton(task.id, 'spawn_edit', USER_ID)).toBe(
      'spawn_refused:repo_busy',
    );
    expect(await local.decideByButton(task.id, 'spawn_edit', USER_ID)).toEqual(policy);
    expect(kick).not.toHaveBeenCalled();
    expect(refusedEvents()).toEqual([]);
  });

  it.each([
    ['stop', 'spawn_refused:unavailable', 'spawn_edit_refused:disabled', false],
    ['stop', 'approved', 'approved', false],
    ['rewire', 'spawn_refused:unavailable', 'spawn_edit_refused:disabled', false],
    ['rewire', 'approved', 'approved', true],
  ] as const)(
    'guards post-await %s without writing to a closed store when callback resolves %s',
    async (change, callbackResult, expected, shouldKick) => {
      const localStore = new Store(':memory:', { now: () => now });
      const localService = new BusService(localStore, { kick: () => undefined }, () => now);
      const kick = vi.fn();
      const localSlack = new TaskSlack({
        store: localStore,
        service: localService,
        queue: { kick },
        editor: { update: () => undefined },
        humanUserId: USER_ID,
        log: silentLogger,
        now: () => now,
      });
      const localTasks = new TaskService(localStore, localService, () => now, localSlack);
      const sender = localService.register({
        platform: 'codex',
        purpose: 'Working',
        project: 'clankers',
      });
      if (!sender.key) throw new Error('no key');
      const task = localTasks.createTask({
        platform: 'codex',
        session: sender.session.id,
        key: sender.key,
        title: 'Implement the plan',
        brief: 'Edit work.',
        to: { platform: 'claude', project },
      });
      await Promise.resolve();
      kick.mockClear();

      let finish: (value: SpawnEditCallbackResult) => void = () => {
        throw new Error('callback did not start');
      };
      const callback = vi.fn(
        () => new Promise<SpawnEditCallbackResult>((resolve) => (finish = resolve)),
      );
      localSlack.useSpawnEdit({
        enabled: true,
        repos,
        verifiedPlatforms: ['claude'],
        onSpawnEdit: callback,
      });

      const pending = localSlack.decideByButton(task.id, 'spawn_edit', USER_ID);
      if (change === 'stop') {
        localSlack.stop();
        localStore.close();
      } else {
        localSlack.useSpawnEdit({
          enabled: true,
          repos,
          verifiedPlatforms: ['claude'],
          onSpawnEdit: () => 'approved',
        });
      }
      finish(callbackResult);
      expect(await pending).toBe(expected);
      await Promise.resolve();
      if (shouldKick) {
        expect(kick).toHaveBeenCalledTimes(1);
      } else {
        expect(kick).not.toHaveBeenCalled();
      }
      if (change === 'rewire') {
        const rows = localStore.db
          .prepare("SELECT data FROM events WHERE kind = 'worker.spawn_edit_refused'")
          .all();
        expect(rows).toEqual([]);
        localStore.close();
      }
    },
  );

  it('defines ephemeral replies for every spawn_edit_refused outcome', () => {
    for (const reason of [
      'disabled',
      'not_verified',
      'not_pool',
      'read_only_only',
      'no_repo',
      'not_pending',
    ] as const) {
      expect(TASK_CLICK_REPLIES[`spawn_edit_refused:${reason}`]).toBeTruthy();
    }
  });
});

/** Its creator cancels it, before or after my decision. */
function cancelAs(creator: Agent, task: TaskRecord): void {
  tasks.updateTask({
    platform: creator.platform,
    session: creator.id,
    key: creator.key,
    task: task.id,
    state: 'canceled',
  });
}

describe('a task canceled while its approval is pending (#473)', () => {
  const SENT = { channel: 'D_NICK', ts: '1800000000.000001' };

  function sent(): { claude: Agent; task: TaskRecord } {
    const claude = agent('claude');
    const task = create(claude, { platform: 'codex', project: 'clankers' });
    store.markSent(fresh(task).approvalPostId ?? -1, SENT.channel, SENT.ts);
    return { claude, task };
  }

  it('shows Canceled with no buttons on the sent DM', () => {
    const { claude, task } = sent();
    cancelAs(claude, task);
    expect(fresh(task)).toMatchObject({ approval: 'pending', state: 'canceled' });
    const edit = edits.at(-1);
    expect(edit).toMatchObject(SENT);
    expect(edit?.text).toContain('(canceled)');
    expect(JSON.stringify(edit?.blocks)).toContain(':no_entry_sign: Canceled.');
    expect(JSON.stringify(edit?.blocks)).not.toContain('"actions"');
  });

  it.each(['approve', 'cancel', 'spawn_ro', 'spawn_edit'] as const)(
    'redraws an old DM without its buttons on a late %s click',
    async (action) => {
      const { claude, task } = sent();
      cancelAs(claude, task);
      // The DM still has its buttons: it was last drawn before the fix.
      edits.length = 0;
      expect(await slackTasks.decideByButton(task.id, action, USER_ID, SENT)).toBe(
        action === 'spawn_edit' ? 'spawn_edit_refused:disabled' : 'closed',
      );
      expect(edits).toHaveLength(1);
      expect(edits[0]).toMatchObject(SENT);
      expect(JSON.stringify(edits[0]?.blocks)).not.toContain('"actions"');
      expect(fresh(task)).toMatchObject({ approval: 'pending', state: 'canceled' });
    },
  );

  it("doesn't redraw for a click by anyone else, or on another message", () => {
    const { claude, task } = sent();
    cancelAs(claude, task);
    edits.length = 0;
    expect(slackTasks.decideByButton(task.id, 'approve', 'U_SOMEONE_ELSE', SENT)).toBe('not_human');
    expect(
      slackTasks.decideByButton(task.id, 'approve', USER_ID, { ...SENT, ts: '1800000000.000009' }),
    ).toBe('stale');
    expect(edits).toEqual([]);
  });

  it('keeps Cancel on an approved, unclaimed task after a second Approve click (#202)', () => {
    const { task } = sent();
    slackTasks.decideByButton(task.id, 'approve', USER_ID, SENT);
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID, SENT)).toBe('closed');
    const blocks = JSON.stringify(edits.at(-1)?.blocks);
    expect(blocks).toContain('agentbus_task_cancel');
    expect(blocks).not.toContain('agentbus_task_approve');
  });
});
