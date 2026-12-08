import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { BusService } from '../../src/broker/service.ts';
import { toBatchClick } from '../../src/broker/slack/inbound.ts';
import { DM_TARGET, Store, type OutboxRecord } from '../../src/broker/store.ts';
import { batchClickReply, TaskSlack } from '../../src/broker/task-slack.ts';
import { TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { TASK_LIMITS, TaskService, type TaskTarget } from '../../src/broker/tasks.ts';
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
function create(from: Agent, project: string, batch?: string): TaskRecord {
  return tasks.createTask({
    platform: from.platform,
    session: from.id,
    key: from.key,
    title: `Work on ${project}`,
    brief: `Do ${project}.`,
    to: { platform: 'codex', project } satisfies TaskTarget,
    batch,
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

describe('opting in with a batch key', () => {
  it('puts a session’s tasks with one key in one DM, a row each with its own buttons', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-1');
    const c = create(claude, 'gamma', 'round-1');

    expect(dmPosts()).toHaveLength(1);
    expect(fresh(b).approvalPostId).toBe(fresh(a).approvalPostId);
    expect(fresh(c).approvalPostId).toBe(fresh(a).approvalPostId);
    // Each task still has its own thread and its own record.
    expect(new Set([a, b, c].map((t) => fresh(t).threadPostId)).size).toBe(3);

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
  });

  it('changes nothing without a key: one DM per task, in the usual shape', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha');
    const b = create(claude, 'beta');
    expect(dmPosts()).toHaveLength(2);
    expect(fresh(a).approvalPostId).not.toBe(fresh(b).approvalPostId);
    expect(actionBlocks(a)).toHaveLength(1);
    expect(actionBlocks(a)[0]?.block_id).toBe(a.id);
  });

  it('keeps a lone keyed task in the usual shape', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    expect(actionBlocks(a)).toHaveLength(1);
    expect(actionBlocks(a)[0]?.block_id).toBe(a.id);
  });

  it('does not mix keys, or sessions that share a key', () => {
    const claude = agent('claude');
    const other = agent('claude', 'other');
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-2');
    const c = create(other, 'gamma', 'round-1');
    expect(dmPosts()).toHaveLength(3);
    expect(new Set([a, b, c].map((t) => fresh(t).approvalPostId)).size).toBe(3);
  });

  it('starts a new DM once the earlier one is decided or expired', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    slackTasks.decideByButton(a.id, 'approve', USER_ID);
    const b = create(claude, 'beta', 'round-1');
    expect(fresh(b).approvalPostId).not.toBe(fresh(a).approvalPostId);

    now = new Date(now.getTime() + TASK_LIMITS.approvalTtlMs + 1);
    const c = create(claude, 'gamma', 'round-1');
    expect(fresh(c).approvalPostId).not.toBe(fresh(b).approvalPostId);
  });

  it('edits the sent DM in Slack when a task joins it', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    store.markSent(fresh(a).approvalPostId ?? -1, 'D_NICK', '1800000000.000001');
    const b = create(claude, 'beta', 'round-1');
    expect(dmPosts()).toHaveLength(1);
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel: 'D_NICK', ts: '1800000000.000001' });
    expect(JSON.stringify(edits[0]?.blocks)).toContain(b.id);
  });

  it('refuses a malformed key and creates nothing', () => {
    const claude = agent('claude');
    for (const batch of ['', 'has space', 'x'.repeat(TASK_LIMITS.batchKeyMax + 1), '<!channel>']) {
      expect(() => create(claude, 'alpha', batch)).toThrow();
    }
    expect(store.db.prepare('SELECT id FROM tasks').all()).toHaveLength(0);
  });

  it('escapes agent text in the rows (T9)', () => {
    const claude = agent('claude');
    create(claude, 'alpha', 'round-1');
    const b = tasks.createTask({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      title: '<!channel> *bold*',
      brief: '<@U999> <https://evil.example|click>',
      to: { platform: 'codex', project: 'beta' },
      batch: 'round-1',
    });
    const text = JSON.stringify(blocksOf(b));
    expect(text).not.toMatch(/<!channel>|<@U999>|<https:/);
    expect(text).toContain('&lt;!channel&gt;');
  });
});

describe('each task in a batch on its own', () => {
  it('approves one task from its own button and leaves the rest waiting', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-1');
    expect(slackTasks.decideByButton(a.id, 'approve', USER_ID)).toBe('approved');
    expect(fresh(a).approval).toBe('approved');
    expect(fresh(b).approval).toBe('pending');
    // The DM now shows a's outcome and keeps b's buttons and the footer.
    expect(actionBlocks(a).map((block) => block.block_id)).toEqual([b.id, batchBlockId(a)]);
    expect(JSON.stringify(blocksOf(a))).toContain('Approved: the target can see it now');
  });

  it('shows no footer once every task is decided', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-1');
    slackTasks.decideByButton(a.id, 'approve', USER_ID);
    slackTasks.decideByButton(b.id, 'cancel', USER_ID);
    expect(actionBlocks(a)).toEqual([]);
    expect(JSON.stringify(blocksOf(a))).toContain('all decided');
  });
});

describe('Approve all and Cancel all', () => {
  it('approve every task still waiting, each on its own approval record and audit', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-1');
    const result = slackTasks.decideBatchByButton(batchBlockId(a), 'approve', USER_ID);
    expect(result).toEqual({ outcome: 'done', approved: 2, canceled: 0, skipped: 0 });
    for (const task of [a, b]) {
      expect(fresh(task).approval).toBe('approved');
      expect(approvalEvents(task)).toEqual([
        { task: task.id, from: 'pending', to: 'approved', by: 'nick' },
      ]);
      expect(threadLines(task)).toContainEqual(expect.stringContaining('Approved by Nick'));
    }
    expect(actionBlocks(a)).toEqual([]);
  });

  it('cancel every task still waiting, and tell each creator', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-1');
    const result = slackTasks.decideBatchByButton(batchBlockId(a), 'cancel', USER_ID);
    expect(result).toEqual({ outcome: 'done', approved: 0, canceled: 2, skipped: 0 });
    for (const task of [a, b]) {
      expect(fresh(task)).toMatchObject({ approval: 'canceled', state: 'canceled' });
    }
  });

  it('handle mixed outcomes: approved, canceled and expired', () => {
    const claude = agent('claude');
    const approvedAlone = create(claude, 'alpha', 'round-1');
    const canceledAlone = create(claude, 'beta', 'round-1');
    const expiring = create(claude, 'gamma', 'round-1');
    const waiting = create(claude, 'delta', 'round-1');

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
    const a = create(claude, 'alpha', 'round-1');
    create(claude, 'beta', 'round-1');
    slackTasks.decideBatchByButton(batchBlockId(a), 'approve', USER_ID);
    const again = slackTasks.decideBatchByButton(batchBlockId(a), 'cancel', USER_ID);
    expect(again).toEqual({ outcome: 'done', approved: 0, canceled: 0, skipped: 2 });
    expect(fresh(a).approval).toBe('approved');
    expect(approvalEvents(a)).toHaveLength(1);
  });

  it('count only my clicks: anyone else’s or a bot’s is dropped and audited (T5)', () => {
    const claude = agent('claude');
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-1');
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
    const a = create(claude, 'alpha', 'round-1');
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
    const a = create(claude, 'alpha', 'round-1');
    const b = create(claude, 'beta', 'round-1');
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
      queue: { kick: () => undefined },
      editor: { update: () => undefined },
      humanUserId: USER_ID,
      log: silentLogger,
      now: () => now,
      wake: (id) => woken.push(id),
    });
    const wakingTasks = new TaskService(store, service, () => now, wakingSlack);
    const make = (title: string) =>
      wakingTasks.createTask({
        platform: 'claude',
        session: claude.id,
        key: claude.key,
        title,
        brief: 'Do it.',
        to: { session: codex.id },
        batch: 'round-1',
      });
    const a = make('One');
    make('Two');
    const result = wakingSlack.decideBatchByButton(
      `batch-${fresh(a).approvalPostId ?? -1}`,
      'approve',
      USER_ID,
    );
    expect(result.approved).toBe(2);
    expect(woken).toEqual([codex.id, codex.id]);
  });
});
