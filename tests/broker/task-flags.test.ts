import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { digestText } from '../../src/broker/digest.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { BusError, BusService } from '../../src/broker/service.ts';
import { ChannelDirectory } from '../../src/broker/slack/directory.ts';
import { toFlagClick } from '../../src/broker/slack/inbound.ts';
import { PostQueue } from '../../src/broker/slack/queue.ts';
import { DM_TARGET, Store, type OutboxRecord } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import {
  FLAG_CLICK_REPLIES,
  TASK_CLICK_REPLIES,
  TASK_SLACK,
  TaskSlack,
} from '../../src/broker/task-slack.ts';
import { TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { TASK_LIMITS, TaskService, type TaskTarget } from '../../src/broker/tasks.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, USER_ID } from './fakes.ts';

/** #61 part 2b: stuck (Q8) and unclaimed (Q23) flags, with Cancel and Release on a DM. */

const HOUR = 60 * 60_000;
let store: Store;
let service: BusService;
let slackTasks: TaskSlack;
let tasks: TaskService;
let records: TaskStore;
let edits: { ts: string; text: string; blocks: unknown[] }[];
let woken: string[];
let now: Date;

beforeEach(() => {
  now = new Date('2026-11-23T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  edits = [];
  woken = [];
  slackTasks = new TaskSlack({
    store,
    service,
    queue: { kick: () => undefined },
    editor: { update: (_channel, ts, text, blocks) => edits.push({ ts, text, blocks }) },
    humanUserId: USER_ID,
    log: silentLogger,
    now: () => now,
    wake: (id) => woken.push(id),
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

function approved(from: Agent, to: TaskTarget): TaskRecord {
  const task = tasks.createTask({
    platform: from.platform,
    session: from.id,
    key: from.key,
    title: 'Implement the plan',
    brief: 'Plan in docs/plan.md.',
    to,
  });
  slackTasks.decideByButton(task.id, 'approve', USER_ID);
  return fresh(task);
}

function claimed(from: Agent, by: Agent): TaskRecord {
  const task = approved(from, { session: by.id });
  tasks.claimTask({ platform: by.platform, session: by.id, key: by.key, task: task.id });
  return fresh(task);
}

function fresh(task: TaskRecord): TaskRecord {
  const found = records.getTask(task.id);
  if (!found) throw new Error('no task');
  return found;
}

/** Moves the clock on; sessions keep the last-seen time they had. */
function later(ms: number): void {
  now = new Date(now.getTime() + ms);
}

/** A tool call or hook from the session now. */
function touch(who: Agent): void {
  store.db
    .prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
    .run(now.toISOString(), who.id);
}

function flagDm(task: TaskRecord): OutboxRecord {
  const id = fresh(task).flagPostId;
  const post = id === null ? undefined : store.getPost(id);
  if (!post) throw new Error('no flag DM');
  return post;
}

function buttons(post: { blocks?: unknown[] | null }): string[] {
  const actions = (post.blocks ?? []).find(
    (block) => (block as { type: string }).type === 'actions',
  ) as { elements: { action_id: string }[] } | undefined;
  return actions?.elements.map((element) => element.action_id) ?? [];
}

function blockText(post: { blocks?: unknown[] | null }): string {
  return JSON.stringify(post.blocks ?? []);
}

function threadLines(task: TaskRecord): string[] {
  const root = fresh(task).threadPostId;
  const rows = store.db.prepare('SELECT id FROM outbox ORDER BY id').all() as { id: number }[];
  return rows
    .map((row) => store.getPost(row.id))
    .filter((post) => post?.replyTo === root)
    .map((post) => post?.text ?? '');
}

function events(kind: string): Record<string, unknown>[] {
  const rows = store.db.prepare('SELECT data FROM events WHERE kind = ? ORDER BY id').all(kind) as {
    data: string;
  }[];
  return rows.map((row) => JSON.parse(row.data) as Record<string, unknown>);
}

function noticesFor(who: Agent) {
  return records.notices(who.id).map((n) => [n.taskId, n.notice]);
}

describe('the stuck flag (Q8)', () => {
  it('flags a held task once its holder is silent for 4 h: a DM with Cancel and Release, a thread line', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(TASK_SLACK.stuckAfterMs - 60_000);
    touch(claude); // the creator's activity doesn't count
    slackTasks.tick();
    expect(fresh(task).stuckAt).toBeNull();

    later(2 * 60_000);
    slackTasks.tick();
    expect(fresh(task)).toMatchObject({ flagKind: 'stuck', stuckAt: now.toISOString() });
    const message = flagDm(task);
    expect(message.target).toBe(DM_TARGET);
    // Sent to codex by name: only that session could take it again, so no Release.
    expect(buttons(message)).toEqual(['agentbus_flag_cancel']);
    expect(blockText(message)).toContain('No Release: it was sent to');
    expect(blockText(message)).toContain(`held by \`${codex.id}\`, looks stuck`);
    expect(threadLines(task).at(-1)).toContain(':warning: Flagged as stuck');
    expect(events('task.flagged')).toEqual([{ task: task.id, flag: 'stuck' }]);

    // Once per flag.
    later(HOUR);
    slackTasks.tick();
    expect(events('task.flagged')).toHaveLength(1);
  });

  it('counts the holder’s session activity, not only its task activity', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(3 * HOUR);
    touch(codex); // busy coding, no notes
    later(2 * HOUR);
    slackTasks.tick();
    expect(fresh(task).stuckAt).toBeNull();
  });

  it('counts a note as a sign of life', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(3 * HOUR);
    tasks.updateTask({
      platform: 'codex',
      session: codex.id,
      key: codex.key,
      task: task.id,
      note: 'Halfway',
    });
    store.db // the call itself touched the session: undo that, keep the note
      .prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
      .run(new Date(now.getTime() - 3 * HOUR).toISOString(), codex.id);
    later(2 * HOUR);
    slackTasks.tick();
    expect(fresh(task).stuckAt).toBeNull();
  });

  it('drops the flag when the holder comes back, and the DM says so', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(5 * HOUR);
    slackTasks.tick();
    expect(fresh(task).stuckAt).not.toBeNull();
    touch(codex);
    slackTasks.tick();
    expect(fresh(task).stuckAt).toBeNull();
    expect(buttons(flagDm(task))).toEqual([]);
    expect(blockText(flagDm(task))).toContain('is active again: nothing to do');
    expect(threadLines(task).at(-1)).toContain('is active again');
    expect(events('task.unflagged')).toEqual([{ task: task.id, flag: 'stuck' }]);
  });

  it('Release takes a pool task from the holder and opens it to the pool again', () => {
    const claude = agent('claude');
    const first = agent('codex');
    const second = agent('codex');
    const task = approved(claude, { platform: 'codex', project: 'clankers' });
    tasks.claimTask({ platform: 'codex', session: first.id, key: first.key, task: task.id });
    later(5 * HOUR);
    slackTasks.tick();
    expect(buttons(flagDm(task))).toEqual(['agentbus_flag_cancel', 'agentbus_flag_release']);
    expect(slackTasks.flagByButton(task.id, 'release', USER_ID)).toBe('released');
    expect(fresh(task)).toMatchObject({
      state: 'submitted',
      holder: null,
      stuckAt: null,
      openSince: now.toISOString(),
    });
    expect(blockText(flagDm(task))).toContain('Released: open to claim again');
    expect(threadLines(task).at(-1)).toContain('Given back by `nick`');
    expect(events('task.state').at(-1)).toMatchObject({
      from: 'working',
      to: 'submitted',
      by: 'nick',
    });
    // The old holder's late call can't close it (ABA).
    expectBusError(
      () =>
        tasks.updateTask({
          platform: 'codex',
          session: first.id,
          key: first.key,
          task: task.id,
          state: 'completed',
          result: { text: 'done', links: [] },
        }),
      'not_allowed',
    );
    // Another session in the pool takes it.
    tasks.claimTask({ platform: 'codex', session: second.id, key: second.key, task: task.id });
    expect(fresh(task)).toMatchObject({ state: 'working', holder: second.id });
  });

  it('offers no Release on a task sent to one session by name, and refuses a forged click', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(5 * HOUR);
    slackTasks.tick();
    expect(slackTasks.flagByButton(task.id, 'release', USER_ID)).toBe('unflagged');
    expect(fresh(task)).toMatchObject({ state: 'working', holder: codex.id });
  });

  it('won’t release a holder that came back before the tick noticed', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = approved(claude, { platform: 'codex', project: 'clankers' });
    tasks.claimTask({ platform: 'codex', session: codex.id, key: codex.key, task: task.id });
    later(5 * HOUR);
    slackTasks.tick();
    touch(codex); // back, and no tick since
    expect(slackTasks.flagByButton(task.id, 'release', USER_ID)).toBe('unflagged');
    expect(fresh(task)).toMatchObject({ state: 'working', holder: codex.id, stuckAt: null });
    expect(blockText(flagDm(task))).toContain('is active again: nothing to do');
  });

  it('flags again, with a new DM, if a revived holder goes quiet again', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(5 * HOUR);
    slackTasks.tick();
    const firstDm = flagDm(task);
    touch(codex);
    slackTasks.tick();
    later(5 * HOUR);
    slackTasks.tick();
    const secondDm = flagDm(task);
    expect(secondDm.id).not.toBe(firstDm.id);
    expect(buttons(secondDm)).toEqual(['agentbus_flag_cancel']);
    expect(blockText(store.getPost(firstDm.id) ?? {})).toContain('is active again');
    expect(events('task.flagged')).toHaveLength(2);
  });

  it('Cancel ends it for both sides, with the fixed notice to each', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(5 * HOUR);
    slackTasks.tick();
    expect(slackTasks.flagByButton(task.id, 'cancel', USER_ID)).toBe('canceled');
    expect(fresh(task)).toMatchObject({ state: 'canceled', stuckAt: null });
    expect(noticesFor(claude)).toEqual([[task.id, 'canceled']]);
    expect(noticesFor(codex)).toEqual([
      [task.id, 'approved'],
      [task.id, 'canceled'],
    ]);
    expect(woken.slice(-2).sort()).toEqual([claude.id, codex.id].sort());
    expect(blockText(flagDm(task))).toContain('Canceled.');
    expect(buttons(flagDm(task))).toEqual([]);
  });
});

describe('the waiting flag (Q23)', () => {
  it('flags an approved task nobody claimed in 24 h: a DM with Cancel and Re-route', () => {
    const claude = agent('claude');
    const task = approved(claude, { platform: 'copilot', project: 'clankers' });
    later(TASK_SLACK.waitingAfterMs - 60_000);
    slackTasks.tick();
    expect(fresh(task).waitingAt).toBeNull();
    later(2 * 60_000);
    slackTasks.tick();
    expect(fresh(task)).toMatchObject({ flagKind: 'waiting' });
    // To every platform, its creator's too (#455), but the pool it waits in.
    expect(buttons(flagDm(task))).toEqual([
      'agentbus_flag_cancel',
      'agentbus_flag_reroute_claude',
      'agentbus_flag_reroute_codex',
      'agentbus_flag_reroute_antigravity',
    ]);
    expect(blockText(flagDm(task))).toContain('nobody has claimed it');
    expect(blockText(flagDm(task))).toContain('once you approve it there');
    expect(threadLines(task).at(-1)).toContain(':hourglass: Flagged');
  });

  it('runs the clock from approval: messages and my replies don’t reset it', () => {
    const claude = agent('claude');
    const task = approved(claude, { platform: 'copilot', project: 'clankers' });
    const openedAt = fresh(task).openSince;
    later(20 * HOUR);
    records.addTaskMessage({
      taskId: task.id,
      sender: 'human',
      slackUser: USER_ID,
      role: 'user',
      body: 'Anyone?',
      slackChannelId: 'C1',
      slackTs: '1800000000.000001',
    });
    later(5 * HOUR);
    slackTasks.tick();
    expect(fresh(task).flagKind).toBe('waiting');
    expect(fresh(task).openSince).toBe(openedAt);
    expect(blockText(flagDm(task))).toContain('has been open to claim since');
  });

  it('shows as flagged in the digest', () => {
    const claude = agent('claude');
    const task = approved(claude, { platform: 'copilot', project: 'clankers' });
    later(25 * HOUR);
    slackTasks.tick();
    const text =
      digestText({
        since: new Date(0),
        timeZone: 'America/Los_Angeles',
        items: [],
        questions: [],
        sessions: [],
        tasks: [fresh(task)],
        sessionById: () => undefined,
      }) ?? '';
    expect(text).toContain(`\`${task.id}\``);
    expect(text).toContain('flagged, unclaimed since');
  });

  it('never flags a task still awaiting my approval (that one expires instead)', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = tasks.createTask({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      title: 't',
      brief: 'b',
      to: { session: codex.id },
    });
    later(TASK_SLACK.waitingAfterMs + HOUR);
    slackTasks.tick();
    expect(fresh(task)).toMatchObject({ waitingAt: null, approval: 'expired' });
  });

  it('a claim ends the flag, and its DM shows who claimed it', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = approved(claude, { session: codex.id });
    later(25 * HOUR);
    slackTasks.tick();
    tasks.claimTask({ platform: 'codex', session: codex.id, key: codex.key, task: task.id });
    expect(fresh(task).waitingAt).toBeNull();
    expect(blockText(flagDm(task))).toContain(`Claimed by \`${codex.id}\``);
    expect(slackTasks.flagByButton(task.id, 'cancel', USER_ID)).toBe('unflagged');
    expect(fresh(task).state).toBe('working');
  });

  it('Cancel tells the creator and a named target; Release does nothing here', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = approved(claude, { session: codex.id });
    later(25 * HOUR);
    slackTasks.tick();
    expect(slackTasks.flagByButton(task.id, 'release', USER_ID)).toBe('unflagged');
    expect(fresh(task).state).toBe('submitted');
    expect(slackTasks.flagByButton(task.id, 'cancel', USER_ID)).toBe('canceled');
    expect(noticesFor(claude)).toEqual([[task.id, 'canceled']]);
    expect(noticesFor(codex)).toEqual([
      [task.id, 'approved'],
      [task.id, 'canceled'],
    ]);
  });
});

describe('re-routing a waiting task (#202)', () => {
  const pool = (platform: Platform) => ({ platform, project: 'clankers' });

  /** Approved for the target, then unclaimed long enough to be flagged. */
  function waiting(from: Agent, to: TaskTarget): TaskRecord {
    const task = approved(from, to);
    later(25 * HOUR);
    slackTasks.tick();
    expect(fresh(task).flagKind).toBe('waiting');
    return fresh(task);
  }

  function approvalDm(task: TaskRecord): OutboxRecord {
    const post = store.getPost(fresh(task).approvalPostId ?? -1);
    if (!post) throw new Error('no approval DM');
    return post;
  }

  function offers(who: Agent): string[] {
    const inbox = new TaskInbox(store, () => now);
    const session = store.getSession(who.id);
    if (!session) throw new Error('no session');
    return inbox.take(session, 'check_inbox').items.map((item) => `${item.kind} ${item.task.id}`);
  }

  it('sends it to the other pool only once I approve it there', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = waiting(claude, pool('copilot'));
    expect(slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID)).toBe('rerouted');
    expect(fresh(task)).toMatchObject({
      targetPlatform: 'codex',
      targetSession: null,
      targetProject: 'clankers',
      state: 'submitted',
      approval: 'pending',
      approvedAt: null,
      waitingAt: null,
      threadPostId: task.threadPostId,
      approvalExpiresAt: new Date(now.getTime() + TASK_LIMITS.approvalTtlMs).toISOString(),
    });
    expect(offers(codex)).toEqual([]);
    const claim = () =>
      tasks.claimTask({ platform: 'codex', session: codex.id, key: codex.key, task: task.id });
    expectBusError(claim, 'unknown_task');
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID)).toBe('approved');
    expect(offers(codex)).toEqual([`offer ${task.id}`]);
    expect(claim().state).toBe('working');
  });

  it('asks on a new DM, and the old DMs and the thread say where it went', () => {
    const claude = agent('claude');
    const task = waiting(claude, pool('copilot'));
    const oldApproval = task.approvalPostId ?? -1;
    const oldFlag = task.flagPostId ?? -1;
    slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID);
    expect(fresh(task).approvalPostId).not.toBe(oldApproval);
    expect(approvalDm(task)).toMatchObject({ target: DM_TARGET });
    expect(buttons(approvalDm(task))).toContain('agentbus_task_approve');
    expect(blockText(approvalDm(task))).not.toContain('"confirm"');
    for (const id of [oldApproval, oldFlag]) {
      const post = store.getPost(id);
      expect(buttons(post ?? {})).toEqual([]);
      expect(blockText(post ?? {})).toContain('Re-routed to `any codex session in clankers`');
    }
    expect(threadLines(task).at(-1)).toContain('waits for approval again');
    expect(events('task.rerouted')).toEqual([
      { task: task.id, from: 'copilot', to: 'codex', by: 'nick' },
    ]);
  });

  it('reminds me and expires like any other approval', () => {
    const from = agent('claude');
    const created = tasks.createTask({
      platform: from.platform,
      session: from.id,
      key: from.key,
      title: 'Implement the plan',
      brief: 'Plan in docs/plan.md.',
      to: pool('copilot'),
    });
    // The first approval had its reminder already: the new one gets its own.
    later(TASK_SLACK.remindAfterMs + 1);
    slackTasks.tick();
    expect(records.dueApprovalReminders(now)).toEqual([]);
    slackTasks.decideByButton(created.id, 'approve', USER_ID);
    later(25 * HOUR);
    slackTasks.tick();
    const task = fresh(created);
    slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID);
    later(TASK_SLACK.remindAfterMs + 1);
    expect(records.dueApprovalReminders(now).map((due) => due.id)).toEqual([task.id]);
    later(TASK_LIMITS.approvalTtlMs);
    slackTasks.tick();
    expect(fresh(task)).toMatchObject({ approval: 'expired', state: 'canceled' });
  });

  it('refuses a click on any DM but the current one, so an old Approve can’t approve the new target', () => {
    const task = waiting(agent('claude'), pool('copilot'));
    const on = (ts: string) => ({ channel: 'D_NICK', ts });
    store.markSent(task.approvalPostId ?? -1, 'D_NICK', '1.1');
    store.markSent(task.flagPostId ?? -1, 'D_NICK', '1.2');
    expect(slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID, on('1.1'))).toBe('stale');
    expect(slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID, on('1.2'))).toBe('rerouted');
    // The new DM isn't in Slack yet, so no message can approve it.
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID, on('1.1'))).toBe('stale');
    store.markSent(approvalDm(task).id, 'D_NICK', '1.3');
    for (const action of ['approve', 'cancel', 'spawn_ro'] as const) {
      expect(slackTasks.decideByButton(task.id, action, USER_ID, on('1.1'))).toBe('stale');
    }
    const elsewhere = { channel: 'D_OTHER', ts: '1.3' };
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID, elsewhere)).toBe('stale');
    expect(fresh(task)).toMatchObject({ approval: 'pending', state: 'submitted' });
    expect(slackTasks.decideByButton(task.id, 'approve', USER_ID, on('1.3'))).toBe('approved');
  });

  it('refuses a task not flagged, and an auto-approved review', () => {
    const expiry = new Date(now.getTime() + HOUR);
    const unflagged = approved(agent('claude'), pool('copilot'));
    expect(records.rerouteTask(unflagged.id, 'codex', 'nick', expiry)).toBeUndefined();
    const review = waiting(agent('claude'), pool('copilot'));
    store.db.prepare('UPDATE tasks SET auto_approved = 1 WHERE id = ?').run(review.id);
    expect(records.rerouteTask(review.id, 'codex', 'nick', expiry)).toBeUndefined();
    expect(fresh(review)).toMatchObject({ targetPlatform: 'copilot', approval: 'approved' });
  });

  it('takes unread messages back from the old target, not from the creator', () => {
    const claude = agent('claude');
    const named = agent('codex');
    const task = waiting(claude, { session: named.id });
    store.linkTaskThread(task.threadPostId ?? -1, 'C_AGENTS', '2.1');
    const routed = new TaskInbox(store, () => now).routeNickReply({
      slackChannelId: 'C_AGENTS',
      threadTs: '2.1',
      slackTs: '2.2',
      slackUser: USER_ID,
      body: 'Any news?',
    });
    expect(routed?.recipients).toEqual([claude.id, named.id]);
    slackTasks.flagByButton(task.id, 'reroute_copilot', USER_ID);
    expect(offers(named)).toEqual([]);
    expect(offers(claude)).toContain(`message ${task.id}`);
  });

  /** A task sent to `named`, flagged as waiting, with a reply of mine it took on its Stop hook. */
  function replyTakenByStop(claude: Agent, named: Agent) {
    const task = waiting(claude, { session: named.id });
    store.linkTaskThread(task.threadPostId ?? -1, 'C_AGENTS', '2.1');
    const inbox = new TaskInbox(store, () => now);
    inbox.routeNickReply({
      slackChannelId: 'C_AGENTS',
      threadTs: '2.1',
      slackTs: '2.2',
      slackUser: USER_ID,
      body: 'Any news?',
    });
    const session = store.getSession(named.id);
    if (!session) throw new Error('no session');
    const { items } = inbox.take(session, 'stop_hook', { stopSafe: true });
    expect(items.map((item) => item.kind)).toEqual(['notice', 'message']);
    return { task, inbox, session, ids: items.map((item) => item.id) };
  }

  it('never shows the old target a message its Stop hook puts back after the re-route (#382)', () => {
    const claude = agent('claude');
    const named = agent('codex');
    const { task, inbox, session, ids } = replyTakenByStop(claude, named);
    later(1000);
    slackTasks.flagByButton(task.id, 'reroute_copilot', USER_ID);
    inbox.untakeIds(session, ids, 'stop_hook');
    // Dropped on a Stop hook, where nothing would confirm the delivery.
    expect(inbox.take(session, 'stop_hook', { stopSafe: true }).items).toEqual([]);
    expect(offers(named)).toEqual([]);
    const creator = store.getSession(claude.id);
    if (!creator) throw new Error('no session');
    const { items } = inbox.take(creator, 'check_inbox');
    expect(items.map((item) => item.kind)).toEqual(['message']);
    expect(inbox.fullyDeliveredReplies(items)).toMatchObject([{ body: 'Any news?' }]);
  });

  it('shows a put-back message again while the task still waits for that session', () => {
    const claude = agent('claude');
    const named = agent('codex');
    const { task, inbox, session, ids } = replyTakenByStop(claude, named);
    inbox.untakeIds(session, ids, 'stop_hook');
    expect(offers(named)).toContain(`message ${task.id}`);
  });

  it('shows the old target its messages once it holds the task again', () => {
    const claude = agent('claude');
    const named = agent('codex');
    const { task, inbox, session, ids } = replyTakenByStop(claude, named);
    later(1000);
    slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID);
    slackTasks.decideByButton(task.id, 'approve', USER_ID);
    tasks.claimTask({ platform: 'codex', session: named.id, key: named.key, task: task.id });
    inbox.untakeIds(session, ids, 'stop_hook');
    expect(offers(named)).toContain(`message ${task.id}`);
  });

  it('keeps a message the old target already took, so its ✅ waits for the Stop hook (#382)', () => {
    const claude = agent('claude');
    const named = agent('codex');
    const { task, inbox, ids } = replyTakenByStop(claude, named);
    slackTasks.flagByButton(task.id, 'reroute_copilot', USER_ID);
    const creator = store.getSession(claude.id);
    if (!creator) throw new Error('no session');
    const { items } = inbox.take(creator, 'check_inbox');
    expect(items.map((item) => item.kind)).toEqual(['message']);
    expect(inbox.fullyDeliveredReplies(items)).toEqual([]);
    inbox.confirmStop(ids);
    expect(inbox.fullyDeliveredRepliesByPointer(ids)).toMatchObject([{ body: 'Any news?' }]);
  });

  /** Sends a post for real, with the write that records it failing. */
  async function sendUnrecorded(postId: number): Promise<void> {
    const slack = new FakeSlack();
    const markSent = store.markSent.bind(store);
    store.markSent = (id, channel, ts) => {
      if (id === postId) throw new Error('SQLITE_BUSY');
      return markSent(id, channel, ts);
    };
    const queue = new PostQueue(store, slack, new ChannelDirectory(slack, USER_ID), {
      log: silentLogger,
      now: () => now.getTime(),
      minIntervalMs: 0,
    });
    queue.kick();
    await queue.idle();
    store.markSent = markSent;
    expect(store.getPost(postId)).toMatchObject({ state: 'failed', slackTs: null });
  }

  it('says what to do when Slack has the newest DM but recording it failed (#382)', async () => {
    const task = waiting(agent('claude'), pool('copilot'));
    const on = { channel: 'D_NICK', ts: '9.9' };
    await sendUnrecorded(task.flagPostId ?? -1);
    for (const action of ['cancel', 'reroute_codex'] as const) {
      expect(slackTasks.flagByButton(task.id, action, USER_ID, on)).toBe('unrecorded');
    }
    expect(fresh(task)).toMatchObject({ flagKind: 'waiting', state: 'submitted' });

    slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID);
    await sendUnrecorded(approvalDm(task).id);
    for (const action of ['approve', 'cancel', 'spawn_ro'] as const) {
      expect(slackTasks.decideByButton(task.id, action, USER_ID, on)).toBe('unrecorded');
    }
    expect(fresh(task)).toMatchObject({ approval: 'pending', state: 'submitted' });
    for (const replies of [TASK_CLICK_REPLIES, FLAG_CLICK_REPLIES]) {
      expect(replies.unrecorded).toContain('cancel it');
      expect(replies.unrecorded).not.toContain('newest one');
    }
  });

  it.each(['canceled', 'claimed'] as const)(
    'says a %s task is closed on an approval DM that was never recorded (#382)',
    async (how) => {
      const claude = agent('claude');
      const codex = agent('codex');
      const task = tasks.createTask({
        platform: 'claude',
        session: claude.id,
        key: claude.key,
        title: 't',
        brief: 'b',
        to: { session: codex.id },
      });
      const on = { channel: 'D_NICK', ts: '9.9' };
      await sendUnrecorded(approvalDm(task).id);
      expect(slackTasks.decideByButton(task.id, 'approve', USER_ID, on)).toBe('unrecorded');

      slackTasks.decideByButton(task.id, how === 'canceled' ? 'cancel' : 'approve', USER_ID);
      if (how === 'claimed') {
        expect(slackTasks.decideByButton(task.id, 'cancel', USER_ID, on)).toBe('unrecorded');
        tasks.claimTask({ platform: 'codex', session: codex.id, key: codex.key, task: task.id });
      }
      const before = fresh(task);
      for (const action of ['approve', 'cancel', 'spawn_ro'] as const) {
        expect(slackTasks.decideByButton(task.id, action, USER_ID, on)).toBe('closed');
      }
      expect(fresh(task)).toEqual(before);
    },
  );

  it('leaves the rest of a batch on the old approval DM', () => {
    const claude = agent('claude');
    const batch = tasks.createTasks({
      platform: 'claude',
      session: claude.id,
      key: claude.key,
      tasks: ['One', 'Two'].map((title) => ({ title, brief: title, to: pool('copilot') })),
    });
    const [first, second] = batch;
    if (!first || !second) throw new Error('no tasks');
    for (const task of batch) slackTasks.decideByButton(task.id, 'approve', USER_ID);
    later(25 * HOUR);
    slackTasks.tick();
    slackTasks.flagByButton(first.id, 'reroute_codex', USER_ID);
    expect(blockText(approvalDm(second))).toContain(second.id);
    expect(blockText(approvalDm(second))).not.toContain(first.id);
    expect(buttons(approvalDm(second))).toEqual(['agentbus_task_cancel']);
  });

  it('opens a task sent to one session to its platform’s pool, and drops its unread notice', () => {
    const claude = agent('claude');
    const named = agent('codex');
    const task = waiting(claude, { session: named.id });
    expect(buttons(flagDm(task))).toContain('agentbus_flag_reroute_codex');
    expect(noticesFor(named)).toEqual([[task.id, 'approved']]);
    slackTasks.flagByButton(task.id, 'reroute_codex', USER_ID);
    expect(fresh(task)).toMatchObject({ targetPlatform: 'codex', targetSession: null });
    expect(offers(named)).toEqual([]);
  });

  it('keeps the model and effort on the same platform, and drops them on another', () => {
    const settings = { model: 'gpt-5', effort: 'high' };
    const setTo = (task: TaskRecord) =>
      store.db
        .prepare('UPDATE tasks SET model = ?, effort = ? WHERE id = ?')
        .run(settings.model, settings.effort, task.id);
    const claude = agent('claude');
    const same = waiting(claude, { session: agent('codex').id });
    setTo(same);
    slackTasks.flagByButton(same.id, 'reroute_codex', USER_ID);
    expect(fresh(same)).toMatchObject(settings);
    const other = waiting(claude, pool('codex'));
    setTo(other);
    expect(slackTasks.flagByButton(other.id, 'reroute_copilot', USER_ID)).toBe('rerouted');
    expect(fresh(other)).not.toHaveProperty('model');
    expect(fresh(other)).not.toHaveProperty('effort');
  });

  it('offers it again to a pool it left and came back to', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = waiting(claude, pool('codex'));
    expect(offers(codex)).toEqual([`offer ${task.id}`]);
    for (const to of ['copilot', 'codex'] as const) {
      slackTasks.flagByButton(task.id, `reroute_${to}`, USER_ID);
      slackTasks.decideByButton(task.id, 'approve', USER_ID);
      later(25 * HOUR);
      slackTasks.tick();
    }
    expect(offers(codex)).toEqual([`offer ${task.id}`]);
  });

  it('can go to a pool that holds a creator up its chain, but never to that creator (Q18)', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    claimed(claude, codex);
    const sub = waiting(codex, pool('copilot'));
    expect(sub.parentId).not.toBeNull();
    expect(buttons(flagDm(sub))).toEqual([
      'agentbus_flag_cancel',
      'agentbus_flag_reroute_claude',
      'agentbus_flag_reroute_codex',
      'agentbus_flag_reroute_antigravity',
    ]);
    expect(slackTasks.flagByButton(sub.id, 'reroute_claude', USER_ID)).toBe('rerouted');
    // It waits for Nick again, like any re-route.
    expect(fresh(sub)).toMatchObject({ targetPlatform: 'claude', approval: 'pending' });
    slackTasks.decideByButton(sub.id, 'approve', USER_ID);
    const other = agent('claude');
    expect(offers(claude)).toEqual([]);
    expect(offers(other)).toEqual([`offer ${sub.id}`]);
    const claimAs = (by: typeof claude) =>
      tasks.claimTask({ platform: 'claude', session: by.id, key: by.key, task: sub.id });
    expect(() => claimAs(claude)).toThrow(/chain|yourself|created|loop/i);
    expect(claimAs(other).holder).toBe(other.id);
  });

  it('does nothing on a stuck task, a claimed one, or another user’s click', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const stuck = claimed(claude, codex);
    later(5 * HOUR);
    slackTasks.tick();
    expect(slackTasks.flagByButton(stuck.id, 'reroute_copilot', USER_ID)).toBe('unflagged');
    const task = waiting(claude, pool('codex'));
    expect(slackTasks.flagByButton(task.id, 'reroute_copilot', 'U0OTHER')).toBe('not_human');
    tasks.claimTask({ platform: 'codex', session: codex.id, key: codex.key, task: task.id });
    expect(slackTasks.flagByButton(task.id, 'reroute_copilot', USER_ID)).toBe('unflagged');
    expect(records.rerouteTask(task.id, 'copilot', 'nick', now)).toBeUndefined();
    expect(events('task.rerouted')).toEqual([]);
  });

  it('frees its place under the per-target cap once flagged', () => {
    const claude = agent('claude');
    const open = Array.from({ length: TASK_LIMITS.openPerTarget }, () =>
      approved(claude, pool('codex')),
    );
    expectBusError(() => approved(claude, pool('codex')), 'too_many_tasks');
    later(25 * HOUR);
    slackTasks.tick();
    expect(approved(claude, pool('codex')).state).toBe('submitted');
    // Claimed after all, they count again.
    const codex = agent('codex');
    for (const task of open.slice(0, 2)) {
      tasks.claimTask({ platform: 'codex', session: codex.id, key: codex.key, task: task.id });
    }
    expectBusError(() => approved(claude, pool('codex')), 'too_many_tasks');
  });
});

describe('Cancel on the approval DM of an unclaimed task (#202)', () => {
  function approvalDm(task: TaskRecord): OutboxRecord {
    const post = store.getPost(fresh(task).approvalPostId ?? -1);
    if (!post) throw new Error('no approval DM');
    return post;
  }

  it('ends it right after approval, asking first, without waiting for a flag', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = approved(claude, { session: codex.id });
    expect(buttons(approvalDm(task))).toEqual(['agentbus_task_cancel']);
    expect(blockText(approvalDm(task))).toContain('"confirm":{"title"');
    woken = [];
    expect(slackTasks.decideByButton(task.id, 'cancel', USER_ID)).toBe('canceled');
    expect(fresh(task)).toMatchObject({ state: 'canceled', approval: 'approved' });
    expect(noticesFor(claude)).toContainEqual([task.id, 'canceled']);
    expect(noticesFor(codex)).toContainEqual([task.id, 'canceled']);
    expect(woken.toSorted()).toEqual([claude.id, codex.id].toSorted());
    expect(buttons(approvalDm(task))).toEqual([]);
    expect(blockText(approvalDm(task))).toContain('Approved, then canceled');
  });

  it('doesn’t cover an auto-approved review', () => {
    const task = approved(agent('claude'), { platform: 'codex', project: 'clankers' });
    store.db.prepare('UPDATE tasks SET auto_approved = 1 WHERE id = ?').run(task.id);
    expect(slackTasks.decideByButton(task.id, 'cancel', USER_ID)).toBe('closed');
    expect(fresh(task).state).toBe('submitted');
  });

  it('goes away once someone claims it, and comes back if they release it', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = approved(claude, { platform: 'codex', project: 'clankers' });
    tasks.claimTask({ platform: 'codex', session: codex.id, key: codex.key, task: task.id });
    expect(buttons(approvalDm(task))).toEqual([]);
    expect(blockText(approvalDm(task))).toContain(`claimed by \`${codex.id}\``);
    expect(slackTasks.decideByButton(task.id, 'cancel', USER_ID)).toBe('closed');
    expect(fresh(task).state).toBe('working');
    later(5 * HOUR);
    slackTasks.tick();
    slackTasks.flagByButton(task.id, 'release', USER_ID);
    expect(buttons(approvalDm(task))).toEqual(['agentbus_task_cancel']);
  });

  it('counts only my click', () => {
    const task = approved(agent('claude'), { platform: 'codex', project: 'clankers' });
    expect(slackTasks.decideByButton(task.id, 'cancel', 'U0OTHER')).toBe('not_human');
    expect(fresh(task).state).toBe('submitted');
  });
});

describe('flag clicks', () => {
  it('only count when I click: another user’s or a bot’s is dropped and audited (T5)', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(5 * HOUR);
    slackTasks.tick();
    expect(slackTasks.flagByButton(task.id, 'cancel', 'U_OTHER')).toBe('not_human');
    expect(slackTasks.flagByButton(task.id, 'release', 'B_BOT')).toBe('not_human');
    expect(fresh(task).state).toBe('working');
    expect(events('inbound.dropped')).toEqual([
      { reason: 'not_human', user: 'U_OTHER', task: task.id, via: 'flag_button' },
      { reason: 'not_human', user: 'B_BOT', task: task.id, via: 'flag_button' },
    ]);
  });

  it('change nothing once the task closed, or on a task never flagged', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    expect(slackTasks.flagByButton(task.id, 'cancel', USER_ID)).toBe('unflagged');
    expect(slackTasks.flagByButton('t-000000', 'cancel', USER_ID)).toBe('unknown');
    later(5 * HOUR);
    slackTasks.tick();
    tasks.updateTask({
      platform: 'codex',
      session: codex.id,
      key: codex.key,
      task: task.id,
      state: 'completed',
      result: { text: 'done', links: [] },
    });
    expect(slackTasks.flagByButton(task.id, 'release', USER_ID)).toBe('unflagged');
    expect(fresh(task).state).toBe('completed');
    expect(blockText(flagDm(task))).toContain('Now completed: nothing to do');
  });

  it('edit a flag DM already sent to Slack', () => {
    const claude = agent('claude');
    const codex = agent('codex');
    const task = claimed(claude, codex);
    later(5 * HOUR);
    slackTasks.tick();
    const post = flagDm(task);
    store.markSent(post.id, 'D_NICK', '1800000000.000100');
    slackTasks.flagByButton(task.id, 'cancel', USER_ID);
    expect(edits.at(-1)).toMatchObject({ ts: '1800000000.000100' });
    expect(JSON.stringify(edits.at(-1)?.blocks)).toContain('Canceled.');
  });

  it('read the task from the block ID and the action from the action ID', () => {
    const message = { channel: 'D_NICK', ts: '1.1' };
    const body = { user: { id: USER_ID }, container: { channel_id: 'D_NICK', message_ts: '1.1' } };
    expect(
      toFlagClick(body, {
        type: 'button',
        action_id: 'agentbus_flag_release',
        block_id: 't-abc123',
      }),
    ).toEqual({ taskId: 't-abc123', action: 'release', userId: USER_ID, message });
    expect(
      toFlagClick(body, {
        type: 'button',
        action_id: 'agentbus_flag_cancel',
        block_id: 't-abc123',
        value: 'release',
      }),
    ).toMatchObject({ action: 'cancel' });
    expect(
      toFlagClick(body, {
        type: 'button',
        action_id: 'agentbus_flag_reroute_codex',
        block_id: 't-abc123',
      }),
    ).toEqual({ taskId: 't-abc123', action: 'reroute_codex', userId: USER_ID, message });
    expect(
      toFlagClick(body, {
        type: 'button',
        action_id: 'agentbus_flag_reroute_nowhere',
        block_id: 't-1',
      }),
    ).toBeUndefined();
    expect(
      toFlagClick(body, { type: 'button', action_id: 'agentbus_task_approve', block_id: 't-1' }),
    ).toBeUndefined();
    expect(
      toFlagClick(
        { user: { id: USER_ID } },
        { type: 'button', action_id: 'agentbus_flag_cancel', block_id: 't-1' },
      ),
    ).toBeUndefined();
    expect(
      toFlagClick({}, { type: 'button', action_id: 'agentbus_flag_cancel', block_id: 't-1' }),
    ).toBeUndefined();
  });
});

function expectBusError(work: () => unknown, code: BusError['code']): void {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(BusError);
    expect((error as BusError).code).toBe(code);
    return;
  }
  expect.unreachable();
}

describe('a released pool task', () => {
  it('is open to the pool again', () => {
    const claude = agent('claude');
    const first = agent('codex');
    const second = agent('codex');
    const task = approved(claude, { platform: 'codex', project: 'clankers' });
    tasks.claimTask({ platform: 'codex', session: first.id, key: first.key, task: task.id });
    later(5 * HOUR);
    slackTasks.tick();
    slackTasks.flagByButton(task.id, 'release', USER_ID);
    const session = store.getSession(second.id);
    if (!session) throw new Error('no session');
    const offers = new TaskInbox(store, () => now).take(session, 'check_inbox').items;
    expect(offers.map((i) => [i.kind, i.task.id])).toEqual([['offer', task.id]]);
  });
});
