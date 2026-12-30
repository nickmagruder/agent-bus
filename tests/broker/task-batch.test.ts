import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { BusService } from '../../src/broker/service.ts';
import { toBatchClick } from '../../src/broker/slack/inbound.ts';
import { DM_TARGET, Store, type OutboxRecord } from '../../src/broker/store.ts';
import { batchClickReply, TASK_SLACK, TaskSlack } from '../../src/broker/task-slack.ts';
import { TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import {
  TASK_LIMITS,
  TaskService,
  type TaskDraft,
  type TaskTarget,
} from '../../src/broker/tasks.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { USER_ID } from './fakes.ts';

// Batched approval DMs (#188): display only. Each task keeps its own approval
// record, expiry and audit; Approve all never touches a task that is decided
// or expired.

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

function agent(platform: Platform, project = 'clankers'): Agent {
  const result = service.register({ platform, purpose: 'Working', project });
  if (!result.key) throw new Error('no key');
  return { id: result.session.id, key: result.key, platform };
}

/** A pool task for `codex` in `project` (a different project per task keeps the per-target cap out of the way). */
function draft(project: string, extra: Partial<TaskDraft> = {}): TaskDraft {
  return {
    title: `Work on ${project}`,
    brief: `Do ${project}.`,
    to: { platform: 'codex', project } satisfies TaskTarget,
    ...extra,
  };
}

function create(from: Agent, project: string): TaskRecord {
  return tasks.createTask({
    platform: from.platform,
    session: from.id,
    key: from.key,
    ...draft(project),
  });
}

/** One create_tasks call: a task per project. */
function createMany(from: Agent, projects: string[]): TaskRecord[] {
  return tasks.createTasks({
    platform: from.platform,
    session: from.id,
    key: from.key,
    tasks: projects.map((project) => draft(project)),
  });
}

function fresh(task: TaskRecord): TaskRecord {
  const found = records.getTask(task.id);
  if (!found) throw new Error('no task');
  return found;
}

function dmPosts(): OutboxRecord[] {
  const rows = store.db
    .prepare('SELECT id FROM outbox WHERE target = ? ORDER BY id')
    .all(DM_TARGET) as {
    id: number;
  }[];
  return rows.flatMap((row) => store.getPost(row.id) ?? []);
}

interface Block {
  type: string;
  block_id?: string;
  elements?: { action_id?: string; text?: { text: string } }[];
}

function blocksOf(task: TaskRecord): Block[] {
  const id = fresh(task).approvalPostId;
  const post = id === null ? undefined : store.getPost(id);
  return (post?.blocks ?? []) as Block[];
}

function actionBlocks(task: TaskRecord): Block[] {
  return blocksOf(task).filter((block) => block.type === 'actions');
}

function threadLines(task: TaskRecord): string[] {
  const root = fresh(task).threadPostId;
  const rows = store.db.prepare('SELECT id FROM outbox ORDER BY id').all() as { id: number }[];
  return rows.flatMap((row) => {
    const post = store.getPost(row.id);
    return post && post.replyTo === root ? [post.text] : [];
  });
}

function approvalEvents(task: TaskRecord): unknown[] {
  const rows = store.db
    .prepare("SELECT data FROM events WHERE kind = 'task.approval' ORDER BY id")
    .all() as { data: string }[];
  return rows
    .map((row) => JSON.parse(row.data) as { task: string })
    .filter((d) => d.task === task.id);
}

function batchBlockId(task: TaskRecord): string {
  return `batch-${fresh(task).approvalPostId ?? -1}`;
}

it("create_tasks stores each draft's own values (#273)", () => {
  const claude = agent('claude');
  const created = tasks.createTasks({
    platform: claude.platform,
    session: claude.id,
    key: claude.key,
    tasks: [
      draft('alpha', { work: { workType: 'tests', issueRef: 'octo/alpha#1' } }),
      draft('beta', { work: { workTier: 'hard', estimate: { window: 'Weekly', percent: 2 } } }),
      draft('gamma'),
    ],
  });
  const none = { workType: null, workTier: null, issueRef: null, estimate: null };
  expect(created.map((task) => task.work)).toEqual([
    { ...none, workType: 'tests', issueRef: 'octo/alpha#1' },
    { ...none, workTier: 'hard', estimate: { window: 'Weekly', percent: 2 } },
    none,
  ]);
  expect(created.map((task) => task.approval)).toEqual(['pending', 'pending', 'pending']);
});

describe('create_tasks', () => {
  it('warns only on the rows whose platform is at its hard stop (#202)', () => {
    const reading = { state: 'known', window: 'weekly', resetsAt: null, stale: false } as const;
    const slack = new TaskSlack({
      store,
      service,
      queue: { kick: () => undefined },
      editor: { update: () => undefined },
      humanUserId: USER_ID,
      log: silentLogger,
      now: () => now,
      budget: {
        headroom: (platform) => ({
          ...reading,
          platform,
          percentLeft: platform === 'codex' ? 3 : 60,
          observedAt: now.toISOString(),
          source: 'self-reported',
        }),
        refresh: () => Promise.resolve(false),
      },
    });
    const claude = agent('claude');
    const [full] = new TaskService(store, service, () => now, slack).createTasks({
      platform: claude.platform,
      session: claude.id,
      key: claude.key,
      tasks: [draft('alpha'), draft('beta', { to: { platform: 'copilot', project: 'beta' } })],
    });
    if (!full) throw new Error('no tasks');
    const lines =
      JSON.stringify(blocksOf(full)).match(/\w+ has a quota window at its hard stop|Quota: \w+/g) ??
      [];
    expect(lines).toEqual([
      'Codex has a quota window at its hard stop',
      'Quota: Codex',
      'Quota: Copilot',
    ]);
  });

  it('puts the tasks in one DM, written once, a row each with its own buttons', () => {
    const claude = agent('claude');
    const [a, b, c] = createMany(claude, ['alpha', 'beta', 'gamma']);
    if (!a || !b || !c) throw new Error('no tasks');

    expect(dmPosts()).toHaveLength(1);
    expect(fresh(b).approvalPostId).toBe(fresh(a).approvalPostId);
    expect(fresh(c).approvalPostId).toBe(fresh(a).approvalPostId);
    // Each task still has its own thread and its own record.
    expect(new Set([a, b, c].map((t) => fresh(t).threadPostId)).size).toBe(3);
    // The DM was never edited to add a task.
    expect(edits).toEqual([]);

    const actions = actionBlocks(a);
    expect(actions.map((block) => block.block_id)).toEqual([a.id, b.id, c.id, batchBlockId(a)]);
    for (const row of actions.slice(0, 3)) {
      expect(row.elements?.map((e) => e.action_id)).toEqual([
        'agentbus_task_approve',
        'agentbus_task_cancel',
      ]);
    }
    expect(actions[3]?.elements?.map((e) => e.action_id)).toEqual([
      'agentbus_batch_approve',
      'agentbus_batch_cancel',
    ]);
    expect(actions[3]?.elements?.map((e) => e.text?.text)).toEqual(['Approve all', 'Cancel all']);
    // The creator hears about each one.
    const lines = store.db
      .prepare("SELECT text FROM outbox WHERE session_id = ? AND text LIKE '%Opened task%'")
      .all(claude.id) as { text: string }[];
    expect(lines).toHaveLength(3);
  });

  it('keeps one task in the usual shape, and create_task as it was', () => {
    const claude = agent('claude');
    const [only] = createMany(claude, ['alpha']);
    const a = create(claude, 'beta');
    const b = create(claude, 'gamma');
    if (!only) throw new Error('no task');
    expect(dmPosts()).toHaveLength(3);
    expect(fresh(a).approvalPostId).not.toBe(fresh(b).approvalPostId);
    for (const task of [only, a, b]) {
      expect(actionBlocks(task)).toHaveLength(1);
      expect(actionBlocks(task)[0]?.block_id).toBe(task.id);
    }
  });

  it('does not share a DM between calls', () => {
    const claude = agent('claude');
    const [a] = createMany(claude, ['alpha', 'beta']);
    const [b] = createMany(claude, ['gamma', 'delta']);
    if (!a || !b) throw new Error('no tasks');
    expect(fresh(a).approvalPostId).not.toBe(fresh(b).approvalPostId);
    expect(dmPosts()).toHaveLength(2);
  });

  it('shows the quota and a no-session hint on each row', () => {
    const claude = agent('claude');
    const [a] = createMany(claude, ['alpha', 'beta']);
    if (!a) throw new Error('no task');
    const text = JSON.stringify(blocksOf(a));
    expect(text).toContain('No Codex session in `alpha` was seen');
    expect(text).toContain('No Codex session in `beta` was seen');
  });

  it('refuses all of them when one is refused, creating nothing', () => {
    const claude = agent('claude');
    const base = { platform: claude.platform, session: claude.id, key: claude.key };
    const bad: TaskDraft[][] = [
      [draft('alpha'), draft('beta', { title: 'x'.repeat(TASK_LIMITS.titleMax + 1) })],
      [draft('alpha'), draft('beta', { brief: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' })],
      [draft('alpha'), draft('beta', { to: { session: claude.id } })],
      [draft('alpha'), draft('beta', { to: { session: 'codex/none/0000' } })],
      [],
      Array.from({ length: TASK_LIMITS.batchMax + 1 }, (_, i) => draft(`p${i}`)),
    ];
    for (const list of bad) {
      expect(() => tasks.createTasks({ ...base, tasks: list })).toThrow();
    }
    expect(store.db.prepare('SELECT id FROM tasks').all()).toHaveLength(0);
    expect(dmPosts()).toHaveLength(0);
  });

  it('counts the tasks before it against the caps', () => {
    const claude = agent('claude');
    const base = { platform: claude.platform, session: claude.id, key: claude.key };
    // The per-target cap: one more than fits for one pool.
    const same = Array.from({ length: TASK_LIMITS.openPerTarget + 1 }, () => draft('alpha'));
    expect(() => tasks.createTasks({ ...base, tasks: same })).toThrow(/open tasks for that target/);
    expect(store.db.prepare('SELECT id FROM tasks').all()).toHaveLength(0);
    // The waiting cap: two already wait, so four more would pass 5.
    createMany(claude, ['one', 'two']);
    expect(() =>
      tasks.createTasks({ ...base, tasks: ['a', 'b', 'c', 'd'].map((p) => draft(p)) }),
    ).toThrow(/wait for Nick's approval/);
    expect(store.db.prepare('SELECT id FROM tasks').all()).toHaveLength(2);
    // Exactly what fits is created.
    expect(createMany(claude, ['a', 'b', 'c'])).toHaveLength(3);
  });

  it('counts the call against the hourly cap', () => {
    const claude = agent('claude');
    for (let i = 0; i < TASK_LIMITS.createdPerSessionPerHour - 1; i += 1) {
      const task = create(claude, `p${i}`);
      slackTasks.decideByButton(task.id, 'cancel', USER_ID);
    }
    expect(() => createMany(claude, ['x', 'y'])).toThrow(/this hour/);
    expect(createMany(claude, ['x'])).toHaveLength(1);
  });

  it('needs the session key', () => {
    const claude = agent('claude');
    expect(() =>
      tasks.createTasks({
        platform: 'claude',
        session: claude.id,
        key: 'abk_wrong',
        tasks: [draft('alpha')],
      }),
    ).toThrow();
    expect(store.db.prepare('SELECT id FROM tasks').all()).toHaveLength(0);
  });

  it('escapes agent text in the rows (T9)', () => {
    const claude = agent('claude');
    const [, b] = tasks.createTasks({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      tasks: [
        draft('alpha'),
        draft('beta', {
          title: '<!channel> *bold*',
          brief: '<@U999> <https://evil.example|click>',
        }),
      ],
    });
    if (!b) throw new Error('no task');
    const text = JSON.stringify(blocksOf(b));
    expect(text).not.toMatch(/<!channel>|<@U999>|<https:/);
    expect(text).toContain('&lt;!channel&gt;');
  });

  it('sends one reminder for the DM, not one per task', () => {
    const claude = agent('claude');
    const [a] = createMany(claude, ['alpha', 'beta', 'gamma']);
    if (!a) throw new Error('no task');
    now = new Date(now.getTime() + TASK_SLACK.remindAfterMs + 1);
    slackTasks.tick();
    const reminders = dmPosts().filter((post) => post.text.includes('Reminder'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.text).toContain('3 tasks');
    expect(reminders[0]?.replyTo).toBe(fresh(a).approvalPostId);
    slackTasks.tick();
    expect(dmPosts().filter((post) => post.text.includes('Reminder'))).toHaveLength(1);
  });
});

describe('a task’s own buttons', () => {
  it('do not approve a task past its expiry, before the tick marks it (also unbatched)', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    const alone = create(claude, 'gamma');
    if (!a || !b) throw new Error('no tasks');
    now = new Date(now.getTime() + TASK_LIMITS.approvalTtlMs + 1);
    expect(slackTasks.decideByButton(a.id, 'approve', USER_ID)).toBe('closed');
    expect(slackTasks.decideByButton(alone.id, 'approve', USER_ID)).toBe('closed');
    expect(slackTasks.decideBatchByButton(batchBlockId(b), 'approve', USER_ID)).toEqual({
      outcome: 'done',
      approved: 0,
      canceled: 0,
      skipped: 2,
    });
    slackTasks.tick();
    for (const task of [a, b, alone]) expect(fresh(task).approval).toBe('expired');
  });
});

describe('each task in a batch on its own', () => {
  it('approves one task from its own button and leaves the rest waiting', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    expect(slackTasks.decideByButton(a.id, 'approve', USER_ID)).toBe('approved');
    expect(fresh(a).approval).toBe('approved');
    expect(fresh(b).approval).toBe('pending');
    // The DM now shows a's outcome with a Cancel (#202), and keeps b's buttons and the footer.
    expect(actionBlocks(a).map((block) => block.block_id)).toEqual([a.id, b.id, batchBlockId(a)]);
    expect(JSON.stringify(blocksOf(a))).toContain('Approved: the target can see it now');
  });

  it('shows no footer once every task is decided', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    slackTasks.decideByButton(a.id, 'approve', USER_ID);
    slackTasks.decideByButton(b.id, 'cancel', USER_ID);
    // Only the approved one keeps a button: its Cancel, until someone claims it (#202).
    expect(actionBlocks(a).map((block) => block.block_id)).toEqual([a.id]);
    expect(JSON.stringify(actionBlocks(a))).not.toContain('agentbus_task_approve');
    expect(JSON.stringify(blocksOf(a))).toContain('all decided');
    expect(slackTasks.decideByButton(a.id, 'cancel', USER_ID)).toBe('canceled');
    expect(actionBlocks(a)).toEqual([]);
    expect(JSON.stringify(blocksOf(a))).toContain('Approved, then canceled');
  });
});

describe('Approve all and Cancel all', () => {
  it('approve every task still waiting, each on its own approval record and audit', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    const result = slackTasks.decideBatchByButton(batchBlockId(a), 'approve', USER_ID);
    expect(result).toEqual({ outcome: 'done', approved: 2, canceled: 0, skipped: 0 });
    for (const task of [a, b]) {
      expect(fresh(task).approval).toBe('approved');
      expect(approvalEvents(task)).toEqual([
        { task: task.id, from: 'pending', to: 'approved', by: 'nick' },
      ]);
      expect(threadLines(task)).toContainEqual(expect.stringContaining('Approved by Nick'));
    }
    expect(actionBlocks(a).map((block) => block.block_id)).toEqual([a.id, b.id]);
  });

  it('cancel every task still waiting, and tell each creator', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    const result = slackTasks.decideBatchByButton(batchBlockId(a), 'cancel', USER_ID);
    expect(result).toEqual({ outcome: 'done', approved: 0, canceled: 2, skipped: 0 });
    for (const task of [a, b]) {
      expect(fresh(task)).toMatchObject({ approval: 'canceled', state: 'canceled' });
    }
  });

  it('handle mixed outcomes: approved, canceled and expired', () => {
    const claude = agent('claude');
    const [approvedAlone, canceledAlone, expiring, waiting] = createMany(claude, [
      'alpha',
      'beta',
      'gamma',
      'delta',
    ]);
    if (!approvedAlone || !canceledAlone || !expiring || !waiting) throw new Error('no tasks');

    slackTasks.decideByButton(approvedAlone.id, 'approve', USER_ID);
    slackTasks.decideByButton(canceledAlone.id, 'cancel', USER_ID);
    // `expiring` runs out of time; the tick hasn't marked it yet.
    store.db
      .prepare('UPDATE tasks SET approval_expires_at = ? WHERE id = ?')
      .run(new Date(now.getTime() - 1000).toISOString(), expiring.id);

    // `expiring` is past its expiry but the tick hasn't marked it yet.
    expect(fresh(expiring).approval).toBe('pending');
    const result = slackTasks.decideBatchByButton(batchBlockId(waiting), 'approve', USER_ID);
    expect(result).toEqual({ outcome: 'done', approved: 1, canceled: 0, skipped: 3 });
    expect(fresh(waiting).approval).toBe('approved');
    expect(fresh(approvedAlone).approval).toBe('approved');
    expect(fresh(canceledAlone).approval).toBe('canceled');
    // Never approved: still pending until the tick expires it.
    expect(fresh(expiring).approval).toBe('pending');
    slackTasks.tick();
    expect(fresh(expiring)).toMatchObject({ approval: 'expired', state: 'canceled' });
  });

  it('do nothing the second time', () => {
    const claude = agent('claude');
    const [a] = createMany(claude, ['alpha', 'beta']);
    if (!a) throw new Error('no task');
    slackTasks.decideBatchByButton(batchBlockId(a), 'approve', USER_ID);
    const again = slackTasks.decideBatchByButton(batchBlockId(a), 'cancel', USER_ID);
    expect(again).toEqual({ outcome: 'done', approved: 0, canceled: 0, skipped: 2 });
    expect(fresh(a).approval).toBe('approved');
    expect(approvalEvents(a)).toHaveLength(1);
  });

  it('count only my clicks: anyone else’s or a bot’s is dropped and audited (T5)', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    for (const user of ['U_SOMEONE_ELSE', 'B_A_BOT']) {
      expect(slackTasks.decideBatchByButton(batchBlockId(a), 'approve', user).outcome).toBe(
        'not_human',
      );
    }
    expect(fresh(a).approval).toBe('pending');
    expect(fresh(b).approval).toBe('pending');
    const dropped = store.db
      .prepare("SELECT data FROM events WHERE kind = 'inbound.dropped'")
      .all() as { data: string }[];
    expect(dropped.map((row) => JSON.parse(row.data) as unknown)).toEqual([
      {
        reason: 'not_human',
        user: 'U_SOMEONE_ELSE',
        post: String(fresh(a).approvalPostId),
        via: 'batch_button',
      },
      {
        reason: 'not_human',
        user: 'B_A_BOT',
        post: String(fresh(a).approvalPostId),
        via: 'batch_button',
      },
    ]);
  });

  it('take the tasks from the broker’s records, not from the click', () => {
    const claude = agent('claude');
    const [a] = createMany(claude, ['alpha', 'beta']);
    if (!a) throw new Error('no task');
    const loner = create(claude, 'beta');
    for (const blockId of ['batch-999999', 'nonsense', 'batch-1; DROP', loner.id, '']) {
      expect(slackTasks.decideBatchByButton(blockId, 'approve', USER_ID).outcome).toBe('unknown');
    }
    expect(fresh(a).approval).toBe('pending');
    expect(fresh(loner).approval).toBe('pending');
  });

  it('read the block ID and decision from the payload, not its value', () => {
    const body = { user: { id: USER_ID } };
    expect(
      toBatchClick(body, {
        type: 'button',
        action_id: 'agentbus_batch_cancel',
        block_id: 'batch-7',
        value: 'batch-8',
      }),
    ).toEqual({ blockId: 'batch-7', action: 'cancel', userId: USER_ID });
    expect(
      toBatchClick(body, { type: 'button', action_id: 'agentbus_task_cancel', block_id: 't-1' }),
    ).toBeUndefined();
    expect(batchClickReply({ outcome: 'done', approved: 2, canceled: 0, skipped: 1 })).toBe(
      'Done: 2 approved, 0 canceled, 1 left as they were (already decided or expired).',
    );
  });

  it('give each approved task without a live session its own paste-ready line (#192)', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    slackTasks.decideBatchByButton(batchBlockId(a), 'approve', USER_ID);
    for (const task of [a, b]) {
      const lines = threadLines(task).filter((line) => line.includes('no live session'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(`Check agent-bus for task ${task.id} and claim it`);
    }
  });

  it('wake a named target and leave it a notice for its own task', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const woken: string[] = [];
    const wakingSlack = new TaskSlack({
      store,
      service,
      queue: { kick: () => undefined },
      editor: { update: () => undefined },
      humanUserId: USER_ID,
      log: silentLogger,
      now: () => now,
      wake: (id) => woken.push(id),
    });
    const wakingTasks = new TaskService(store, service, () => now, wakingSlack);
    const [a] = wakingTasks.createTasks({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      tasks: ['One', 'Two'].map((title) => ({
        title,
        brief: 'Do it.',
        to: { session: codex.id },
      })),
    });
    if (!a) throw new Error('no task');
    const result = wakingSlack.decideBatchByButton(
      `batch-${fresh(a).approvalPostId ?? -1}`,
      'approve',
      USER_ID,
    );
    expect(result.approved).toBe(2);
    expect(woken).toEqual([codex.id]);
  });
});

describe('a batched task canceled while its approval is pending (#473)', () => {
  function cancelAs(creator: Agent, task: TaskRecord): void {
    tasks.updateTask({
      platform: creator.platform,
      session: creator.id,
      key: creator.key,
      task: task.id,
      state: 'canceled',
    });
  }

  it('shows Canceled on its row and no longer counts as waiting', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    cancelAs(claude, a);
    expect(actionBlocks(a).map((block) => block.block_id)).toEqual([b.id, batchBlockId(b)]);
    const blocks = JSON.stringify(blocksOf(a));
    expect(blocks).toContain(':no_entry_sign: Canceled.');
    expect(blocks).toContain('1 wait for your approval');
  });

  it('drops Approve all and Cancel all once nothing is waiting', () => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    cancelAs(claude, a);
    cancelAs(claude, b);
    expect(actionBlocks(a)).toEqual([]);
    expect(JSON.stringify(blocksOf(a))).toContain('all decided');
  });

  it.each(['row', 'batch'] as const)('redraws an old DM on a late %s click', (button) => {
    const claude = agent('claude');
    const [a, b] = createMany(claude, ['alpha', 'beta']);
    if (!a || !b) throw new Error('no tasks');
    const sent = { channel: 'D_NICK', ts: '1800000000.000001' };
    store.markSent(fresh(a).approvalPostId ?? -1, sent.channel, sent.ts);
    cancelAs(claude, a);
    cancelAs(claude, b);
    edits.length = 0;
    if (button === 'row') {
      expect(slackTasks.decideByButton(a.id, 'approve', USER_ID, sent)).toBe('closed');
    } else {
      expect(slackTasks.decideBatchByButton(batchBlockId(a), 'approve', USER_ID)).toMatchObject({
        approved: 0,
        skipped: 2,
      });
    }
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject(sent);
    expect(JSON.stringify(edits[0]?.blocks)).not.toContain('"actions"');
  });

  it('is left out of the reminder', () => {
    const claude = agent('claude');
    const [a] = createMany(claude, ['alpha', 'beta', 'gamma']);
    if (!a) throw new Error('no task');
    cancelAs(claude, a);
    now = new Date(now.getTime() + TASK_SLACK.remindAfterMs + 1);
    slackTasks.tick();
    const reminders = dmPosts().filter((post) => post.text.includes('Reminder'));
    expect(reminders).toHaveLength(1);
    expect(reminders[0]?.text).toContain('2 tasks');
  });
});
