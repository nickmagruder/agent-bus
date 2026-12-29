import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BusError, BusService, type SessionScope } from '../../src/broker/service.ts';
import { Store, type SessionRecord } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { canSee, TaskService, type TaskTarget } from '../../src/broker/tasks.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { countWaiting } from './fakes.ts';

/** Sessions that take their platform's pool tasks in every project (#301). */

let store: Store;
let service: BusService;
let tasks: TaskService;
let records: TaskStore;
let taskInbox: TaskInbox;
let now: Date;

beforeEach(() => {
  now = new Date('2026-12-24T20:00:00Z');
  const clock = () => now;
  store = new Store(':memory:', { now: clock });
  service = new BusService(store, { kick: () => undefined }, clock);
  tasks = new TaskService(store, service, clock);
  records = new TaskStore(store, clock);
  taskInbox = new TaskInbox(store, clock);
});

afterEach(() => store.close());

interface Agent {
  id: string;
  key: string;
  platform: Platform;
}

function agent(platform: Platform, project?: string, scope?: SessionScope): Agent {
  const { session, key } = service.register({ platform, purpose: 'Working', project, scope });
  return { id: session.id, key, platform };
}

/** Registers the session again, keeping its new key. */
function refresh(who: Agent, scope?: SessionScope, purpose = 'Working'): void {
  const { platform, id, key } = who;
  who.key = service.register({ platform, purpose, session: id, key, scope }).key;
}

function as(who: Agent) {
  return { platform: who.platform, session: who.id, key: who.key };
}

function create(from: Agent, to: TaskTarget): TaskRecord {
  return tasks.createTask({ ...as(from), title: 'A task', brief: 'Do the thing.', to });
}

function approved(from: Agent, to: TaskTarget): TaskRecord {
  const task = create(from, to);
  records.decideApproval(task.id, 'approved', ACTOR.nick);
  return task;
}

const pool = (project: string, platform: Platform = 'codex'): TaskTarget => ({ platform, project });

const claim = (who: Agent, task: TaskRecord) => tasks.claimTask({ ...as(who), task: task.id });

const listed = (who: Agent) => tasks.listTasks(as(who)).map((task) => task.id);

function record(who: Agent): SessionRecord {
  const session = store.getSession(who.id);
  if (!session) throw new Error('no session');
  return session;
}

function offers(who: Agent): string[] {
  return taskInbox.take(record(who), 'check_inbox').items.map((item) => item.task.id);
}

/** Makes the offers without taking any. */
function offerOnly(who: Agent): void {
  taskInbox.take(record(who), 'check_inbox', { limit: 0 });
}

function expectBusError(work: () => unknown, code: BusError['code']): BusError {
  try {
    work();
  } catch (error) {
    expect(error).toBeInstanceOf(BusError);
    expect((error as BusError).code).toBe(code);
    return error as BusError;
  }
  return expect.unreachable();
}

function posts(channel: string): string[] {
  const rows = store.db
    .prepare('SELECT text FROM outbox WHERE target = ? ORDER BY id')
    .all(channel) as { text: string }[];
  return rows.map((row) => row.text);
}

function eventData(kind: string, sessionId: string): Record<string, unknown>[] {
  const rows = store.db
    .prepare('SELECT data FROM events WHERE kind = ? AND session_id = ? ORDER BY id')
    .all(kind, sessionId) as { data: string }[];
  return rows.map((row) => JSON.parse(row.data) as Record<string, unknown>);
}

describe('a session registered with scope "all"', () => {
  it('sees, is offered and claims pool tasks in two projects', () => {
    const claude = agent('claude', 'clankers');
    const first = approved(claude, pool('clankers'));
    const second = approved(claude, pool('crashmap'));
    const root = agent('codex', undefined, 'all');
    expect(listed(root).sort()).toEqual([first.id, second.id].sort());
    expect(offers(root).sort()).toEqual([first.id, second.id].sort());
    for (const task of [first, second]) {
      expect(claim(root, task)).toMatchObject({ holder: root.id, state: 'working' });
    }
  });

  it('gets nothing from another platform, unapproved or named for another session', () => {
    const claude = agent('claude', 'clankers');
    const mate = agent('codex', 'clankers');
    const root = agent('codex', undefined, 'all');
    const hidden = [
      approved(claude, pool('clankers', 'copilot')),
      approved(claude, { session: mate.id }),
      create(claude, pool('clankers')),
    ];
    expect(listed(root)).toEqual([]);
    expect(offers(root)).toEqual([]);
    for (const task of hidden) expectBusError(() => claim(root, task), 'unknown_task');
  });

  it('by default a session keeps to its own project', () => {
    const task = approved(agent('claude', 'clankers'), pool('crashmap'));
    const codex = agent('codex', 'clankers');
    expect(listed(codex)).toEqual([]);
    expect(offers(codex)).toEqual([]);
    expectBusError(() => claim(codex, task), 'unknown_task');
  });

  it('of two claims exactly one wins; the loser hears who, but cannot list the task', () => {
    const task = approved(agent('claude', 'clankers'), pool('crashmap'));
    const root = agent('codex', undefined, 'all');
    const local = agent('codex', 'crashmap');
    claim(local, task);
    expect(expectBusError(() => claim(root, task), 'task_taken').message).toContain(local.id);
    expectBusError(() => tasks.listTasks({ ...as(root), task: task.id }), 'unknown_task');
    expect(records.getTask(task.id)?.holder).toBe(local.id);
  });

  it('canSee agrees with the list for every task and session', () => {
    const claude = agent('claude', 'clankers');
    const root = agent('codex', undefined, 'all');
    const local = agent('codex', 'crashmap');
    const copilot = agent('copilot', undefined, 'all');
    const all = [
      approved(claude, pool('crashmap')),
      approved(claude, pool('clankers')),
      approved(claude, pool('crashmap')),
      approved(claude, { session: local.id }),
      create(claude, pool('other')),
    ];
    claim(local, all[2] as TaskRecord);
    for (const who of [claude, root, local, copilot]) {
      const session = store.getSession(who.id);
      if (!session) throw new Error('no session');
      const visible = new Set(listed(who));
      for (const { id } of all) {
        expect(visible.has(id)).toBe(canSee(records.getTask(id) as TaskRecord, session));
      }
    }
  });

  it('lists an open task before 50 newer closed ones', () => {
    const claude = agent('claude', 'clankers');
    const root = agent('codex', undefined, 'all');
    const open = approved(claude, pool('crashmap'));
    const newTask = {
      createdBy: claude.id,
      title: 'Old',
      brief: 'Done.',
      targetSession: null,
      targetPlatform: 'codex' as const,
      targetProject: 'clankers',
      approvalExpiresAt: new Date('2026-12-26T00:00:00Z'),
    };
    for (let i = 0; i < 50; i++) {
      now = new Date(now.getTime() + 1000);
      const { id } = records.insertTask(newTask);
      records.decideApproval(id, 'approved', ACTOR.nick);
      records.moveTask(id, { from: 'submitted', to: 'working', by: root.id, holder: root.id });
      records.moveTask(id, {
        from: 'working',
        to: 'completed',
        by: root.id,
        expectedHolder: root.id,
      });
    }
    const ids = listed(root);
    expect(ids).toHaveLength(50);
    expect(ids[0]).toBe(open.id);
  });
});

describe('turning the scope on and off', () => {
  it('stays as it is when left out, and the result carries it', () => {
    const root = agent('codex', undefined, 'all');
    refresh(root);
    expect(store.getSession(root.id)?.crossProject).toBe(true);
    refresh(root, 'project');
    expect(store.getSession(root.id)?.crossProject).toBe(false);
    refresh(root);
    expect(store.getSession(root.id)?.crossProject).toBe(false);
  });

  it('drops waiting offers when turned off, and makes them again when back on', () => {
    const task = approved(agent('claude', 'clankers'), pool('crashmap'));
    const root = agent('codex', undefined, 'all');
    offerOnly(root);
    expect(countWaiting(store, root.id)).toBe(1);
    refresh(root, 'project');
    expect(countWaiting(store, root.id)).toBe(0);
    expect(offers(root)).toEqual([]);
    refresh(root, 'all');
    expect(offers(root)).toEqual([task.id]);
    // Delivered offers stay delivered: once each.
    refresh(root, 'project');
    refresh(root, 'all');
    expect(offers(root)).toEqual([]);
  });

  it('a held take follows the scope as it is now, both ways', () => {
    const root = agent('codex', undefined, 'all');
    const held = record(root);
    refresh(root, 'project');
    const task = approved(agent('claude', 'clankers'), pool('crashmap'));
    expect(taskInbox.take(held, 'wait_for_reply').items).toEqual([]);
    refresh(root, 'all');
    expect(offers(root)).toEqual([task.id]);
  });

  it('a take held since before the scope went on sees other projects too', () => {
    const task = approved(agent('claude', 'clankers'), pool('crashmap'));
    const root = agent('codex', 'clankers');
    const held = record(root);
    refresh(root, 'all');
    const items = taskInbox.take(held, 'wait_for_reply').items;
    expect(items.map((item) => item.task.id)).toEqual([task.id]);
  });

  it('an offer put back after the scope went off is offered again when it is on', () => {
    const task = approved(agent('claude', 'clankers'), pool('crashmap'));
    const root = agent('codex', undefined, 'all');
    const held = record(root);
    const taken = taskInbox.take(held, 'wait_for_reply').items;
    refresh(root, 'project');
    taskInbox.untakeIds(
      held,
      taken.map((item) => item.id),
      'wait_for_reply',
    );
    expect(offers(root)).toEqual([]);
    refresh(root, 'all');
    expect(offers(root)).toEqual([task.id]);
  });

  it('an offer from its own project survives a cancelled wait (#376)', () => {
    const task = approved(agent('claude', 'clankers'), pool('clankers'));
    const codex = agent('codex', 'clankers');
    const taken = taskInbox.take(record(codex), 'wait_for_reply').items;
    taskInbox.untakeIds(
      record(codex),
      taken.map((item) => item.id),
      'wait_for_reply',
    );
    // A wait for one task makes no offers, so it needs the one put back.
    const again = taskInbox.take(record(codex), 'wait_for_reply', { task: task.id }).items;
    expect(again.map((item) => item.task.id)).toEqual([task.id]);
  });

  it("turning it off keeps its own project's waiting offers (#376)", () => {
    const claude = agent('claude', 'clankers');
    const own = approved(claude, pool('clankers'));
    approved(claude, pool('crashmap'));
    const root = agent('codex', 'clankers', 'all');
    offerOnly(root);
    expect(countWaiting(store, root.id)).toBe(2);
    refresh(root, 'project');
    expect(countWaiting(store, root.id)).toBe(1);
    expect(offers(root)).toEqual([own.id]);
  });

  it('turning it off keeps waiting messages', () => {
    const claude = agent('claude', 'clankers');
    const task = approved(claude, pool('crashmap'));
    const root = agent('codex', undefined, 'all');
    claim(root, task);
    tasks.sendMessage({ ...as(claude), task: task.id, body: 'One more thing' });
    refresh(root, 'project');
    expect(offers(root)).toEqual([task.id]);
  });

  it('a hook-made session starts with its own project and can turn it on', () => {
    const { session: id, context } = service.hook('codex', {
      event: 'SessionStart',
      appSessionId: 'app-root',
      project: 'clankers',
    });
    expect(store.getSession(id)).toMatchObject({ crossProject: false, announcedAt: null });
    const key = /abk_[\w-]{43}/.exec(context ?? '')?.[0] ?? '';
    refresh({ platform: 'codex', id, key }, 'all');
    expect(store.getSession(id)?.crossProject).toBe(true);
  });

  it('a held task can still be updated, messaged on and completed after it is off', () => {
    const claude = agent('claude', 'clankers');
    const task = approved(claude, pool('crashmap'));
    const root = agent('codex', undefined, 'all');
    claim(root, task);
    refresh(root, 'project');
    expect(listed(root)).toEqual([task.id]);
    tasks.updateTask({ ...as(root), task: task.id, note: 'Halfway' });
    tasks.sendMessage({ ...as(root), task: task.id, body: 'Nearly there' });
    const done = tasks.updateTask({
      ...as(root),
      task: task.id,
      state: 'completed',
      result: { text: 'Done', links: [] },
    });
    expect(done.state).toBe('completed');
  });

  it('shows in the start post, and a change posts one line in the thread', () => {
    const root = agent('codex', 'clankers', 'all');
    const plain = agent('codex', 'crashmap');
    expect(posts('proj-clankers')).toEqual([expect.stringContaining('*Scope:*')]);
    expect(posts('proj-crashmap')).toEqual([expect.not.stringContaining('*Scope:*')]);
    refresh(root);
    refresh(root, 'all');
    refresh(plain, 'project');
    expect(posts('proj-clankers')).toHaveLength(1);
    expect(posts('proj-crashmap')).toHaveLength(1);
    refresh(root, 'project');
    refresh(plain, 'all');
    expect(posts('proj-clankers').slice(1)).toEqual([expect.stringContaining('own project only')]);
    expect(posts('proj-crashmap').slice(1)).toEqual([expect.stringContaining('every project')]);
    refresh(root, 'all', 'New purpose');
    expect(posts('proj-clankers').slice(2)).toEqual([
      expect.stringContaining('*Purpose:*'),
      expect.stringContaining('*Scope:*'),
    ]);
  });

  it('is audited when a session is made and at every refresh', () => {
    const root = agent('codex', undefined, 'all');
    refresh(root, 'project');
    refresh(root);
    expect(eventData('session.created', root.id)).toEqual([
      expect.objectContaining({ scope: 'all' }),
    ]);
    expect(eventData('session.registered', root.id)).toEqual([
      expect.objectContaining({ scope: 'project', previousScope: 'all' }),
      expect.objectContaining({ scope: 'project', previousScope: 'project' }),
    ]);
  });

  it('a wrong key changes nothing', () => {
    const codex = agent('codex', 'clankers');
    const other = agent('codex', 'clankers');
    expectBusError(() => refresh({ ...codex, key: other.key }, 'all'), 'bad_key');
    expect(store.getSession(codex.id)?.crossProject).toBe(false);
    expect(eventData('session.registered', codex.id)).toEqual([]);
  });

  it('a worker is refused', () => {
    const { session, key } = service.registerWorker({
      platform: 'claude',
      project: 'clankers',
      taskId: 't-0a1b2c',
    });
    expectBusError(
      () => refresh({ id: session.id, key, platform: 'claude' }, 'all'),
      'worker_refused',
    );
    expect(store.getSession(session.id)?.crossProject).toBe(false);
  });
});

describe('the name its posts carry', () => {
  function postedAs(who: Agent): string | null {
    service.notify({ ...as(who), text: 'Hello', urgency: 'normal' });
    const row = store.db.prepare('SELECT username FROM outbox ORDER BY id DESC LIMIT 1').get();
    return (row as { username: string | null }).username;
  }

  function complete(who: Agent, task: TaskRecord): void {
    const result = { text: 'Done', links: [] };
    tasks.updateTask({ ...as(who), task: task.id, state: 'completed', result });
  }

  it("is the held task's project, and its own before and after", () => {
    const claude = agent('claude', 'clankers');
    const root = agent('codex', 'clankers', 'all');
    const [first, second] = [
      approved(claude, pool('crashmap')),
      approved(claude, pool('other')),
    ] as const;
    expect(postedAs(root)).toBe('Codex · clankers');
    claim(root, first);
    expect(postedAs(root)).toBe('Codex · crashmap');
    // With two open tasks there is no one project to name.
    claim(root, second);
    expect(postedAs(root)).toBe('Codex · clankers');
    complete(root, first);
    expect(postedAs(root)).toBe('Codex · other');
    complete(root, second);
    expect(postedAs(root)).toBe('Codex · clankers');
  });

  it('stays its own while the task is only offered, or held by another session', () => {
    const task = approved(agent('claude', 'clankers'), pool('crashmap'));
    const root = agent('codex', 'clankers', 'all');
    offerOnly(root);
    claim(agent('codex', 'crashmap'), task);
    expect(postedAs(root)).toBe('Codex · clankers');
  });
});

describe('work that comes back to the session that handed it out (task_loop)', () => {
  /** A task from `root` to Claude, whose holder hands a sub-task to Codex in another project. */
  function subTaskOf(root: Agent): TaskRecord {
    const claude = agent('claude', 'clankers');
    const parent = approved(root, { session: claude.id });
    claim(claude, parent);
    const child = approved(claude, pool('crashmap'));
    expect(child.parentId).toBe(parent.id);
    return child;
  }

  it('is refused at claim, while another cross-project session can take it', () => {
    const root = agent('codex', undefined, 'all');
    const child = subTaskOf(root);
    // It stays listed, but it's never offered, and claiming it is refused.
    expect(listed(root)).toContain(child.id);
    expect(offers(root).join()).not.toContain(child.id);
    expectBusError(() => claim(root, child), 'task_loop');
    expect(records.getTask(child.id)).toMatchObject({ state: 'submitted', holder: null });
    expect(eventData('denied', root.id)).toEqual([{ action: 'claim_task', reason: 'task_loop' }]);
    const other = agent('codex', undefined, 'all');
    expect(claim(other, child).holder).toBe(other.id);
    // Once taken, the creator up the chain hears that instead.
    expectBusError(() => claim(root, child), 'task_taken');
  });

  it('is refused when the scope was turned on after the sub-task was made', () => {
    const codex = agent('codex', 'clankers');
    const child = subTaskOf(codex);
    expectBusError(() => claim(codex, child), 'unknown_task');
    refresh(codex, 'all');
    expectBusError(() => claim(codex, child), 'task_loop');
  });

  it('is found more than one level up', () => {
    const root = agent('codex', undefined, 'all');
    const middle = subTaskOf(root);
    const copilot = agent('copilot', 'crashmap');
    // Deeper than create_task allows (D5), so made in the store.
    const deep = records.insertTask({
      createdBy: copilot.id,
      title: 'Deep',
      brief: 'Do it.',
      targetSession: null,
      targetPlatform: 'codex',
      targetProject: 'other',
      parentId: middle.id,
      approvalExpiresAt: new Date('2026-12-26T00:00:00Z'),
    });
    records.decideApproval(deep.id, 'approved', ACTOR.nick);
    expectBusError(() => claim(root, deep), 'task_loop');
    const other = agent('codex', undefined, 'all');
    expect(claim(other, deep).holder).toBe(other.id);
  });
});
