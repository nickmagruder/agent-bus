import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Platform } from '../../src/shared/platform.ts';
import { Budget } from '../../src/broker/budget.ts';
import { DispatchTasks } from '../../src/broker/dispatch-tasks.ts';
import type { ShadowDecision } from '../../src/broker/dispatcher.ts';
import { createShadowDispatcher } from '../../src/broker/dispatcher-wiring.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { LEASE_IDLE_MS } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { TaskService } from '../../src/broker/tasks.ts';
import type { QueueWorkInput, WorkItem } from '../../src/broker/work-queue.ts';
import {
  createWorkQueue,
  createWorkTaskGateway,
  SqliteWorkQueueStore,
} from '../../src/broker/work-queue-store.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const undo of cleanup.splice(0).reverse()) await undo();
});

/** A broker with its own listeners, and the same parts over its database. */
async function setup(dispatchMode: 'off' | 'shadow' | 'on' = 'off') {
  let now = Date.parse('2026-12-29T12:00:00Z');
  const clock = () => new Date(now);
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-dispatch-tasks-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      dispatchMode,
    },
    {
      dbFile: ':memory:',
      now: clock,
      log: silentLogger,
      slackApi: new FakeSlack(),
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
    },
  );
  cleanup.push(() => broker.stop());
  const { store, service, dispatcher } = broker;
  const lock = service.orchestrator;
  const records = new TaskStore(store, clock);
  const tasks = new TaskService(store, service, clock);
  const items = new SqliteWorkQueueStore(store);
  const queue = createWorkQueue(store, lock, createWorkTaskGateway(store, records), clock);
  const live = new DispatchTasks({
    store,
    orchestrator: lock,
    workQueue: queue,
    workQueueStore: items,
    taskStore: records,
    tasks,
    log: silentLogger,
  });
  const agent = (platform: Platform, project = 'agent-bus') => {
    const { session, key } = service.register({ platform, purpose: 'Working', project });
    return { platform, session: session.id, key };
  };
  const takeLock = (session: string) => {
    const { epoch, status } = lock.take(session);
    if (status !== 'held') throw new Error(`Lock is ${status}`);
    return { session, epoch };
  };
  const boss = agent('claude');
  let term = takeLock(boss.session);
  let count = 0;
  const add = (extra: Partial<QueueWorkInput> = {}) =>
    queue.queueWork(term, {
      requestId: `r-${++count}`,
      title: `Item ${count}`,
      brief: 'Read docs/dispatcher.md on main.',
      project: 'agent-bus',
      routes: [{ platform: 'codex' }],
      ...extra,
    }).id;
  const item = (id: string): WorkItem => {
    const found = items.getById(id);
    if (!found) throw new Error(`No item ${id}`);
    return found;
  };
  const tasksOf = (id: string): TaskRecord[] =>
    items.listTasks(id).flatMap(({ taskId }) => records.getTask(taskId) ?? []);
  const create = (itemId: string, platform: Platform = 'codex'): void => {
    const chosen = { itemId, chosenPlatform: platform, chosenModel: null, chosenEffort: null };
    live.create(chosen as ShadowDecision);
  };
  const dispatch = (id: string, platform?: Platform): TaskRecord => {
    create(id, platform);
    const task = tasksOf(id).at(-1);
    if (!task) throw new Error(`Not dispatched: ${item(id).reason}`);
    return task;
  };
  const approve = (task: TaskRecord) => records.decideApproval(task.id, 'approved', ACTOR.nick);
  const claim = (task: TaskRecord, who: ReturnType<typeof agent>) => {
    approve(task);
    return tasks.claimTask({ ...who, task: task.id });
  };
  const finish = (task: TaskRecord, who: ReturnType<typeof agent>, state: 'completed' | 'failed') =>
    tasks.updateTask({
      ...who,
      task: task.id,
      state,
      note: 'Over.',
      ...(state === 'completed' && { result: { text: 'Over.', links: [] } }),
    });
  /** Puts an item in a state that a later step or an old row can leave it in. */
  const force = (id: string, state: WorkItem['state']) => items.update({ ...item(id), state });
  const handOver = () => {
    lock.release(term.session, term.epoch);
    const next = agent('copilot');
    term = takeLock(next.session);
    return next;
  };
  const inbox = new TaskInbox(store, clock, (task) => tasks.overseer(task));
  const inboxOf = (who: { session: string }): string => {
    const session = store.getSession(who.session);
    if (!session) throw new Error('No session');
    return JSON.stringify(inbox.take(session, 'check_inbox').items);
  };
  const tick = async () => {
    while (!(await dispatcher.tickOnce()).ran) await new Promise(setImmediate);
  };
  return {
    store,
    service,
    lock,
    records,
    tasks,
    items,
    queue,
    live,
    boss,
    term: () => term,
    agent,
    takeLock,
    add,
    item,
    tasksOf,
    create,
    dispatch,
    approve,
    claim,
    finish,
    force,
    handOver,
    inboxOf,
    tick,
    advance: (ms: number) => (now += ms),
    clock,
  };
}

describe('creating the task', () => {
  it('makes a pending task from the item, linked and audited, and never approves it', async () => {
    const t = await setup();
    const id = t.add({ mode: 'workspace_edit' });
    const task = t.dispatch(id);
    expect(task).toMatchObject({
      createdBy: t.boss.session,
      targetPlatform: 'codex',
      targetProject: 'agent-bus',
      mode: 'workspace_edit',
      state: 'submitted',
      approval: 'pending',
      autoApproved: false,
      hops: 0,
    });
    expect(t.item(id)).toMatchObject({ state: 'dispatched', reasonCode: 'dispatched_task' });
    const audit = t.store.db
      .prepare("SELECT data FROM events WHERE kind LIKE 'task.%' ORDER BY id")
      .all()
      .map((row) => String(row.data))
      .join('\n');
    expect(audit).toContain(ACTOR.dispatcher);
    expect(audit).not.toContain('Read docs/dispatcher.md');
  });

  it("creates a task for the Orchestrator's own platform like any other", async () => {
    const t = await setup();
    const task = t.dispatch(t.add({ routes: [{ platform: 'claude' }] }), 'claude');
    expect(task).toMatchObject({ targetPlatform: 'claude', approval: 'pending' });
    t.approve(task);
    expect(() => t.tasks.claimTask({ ...t.boss, task: task.id })).toThrow();
  });

  it('creates nothing without a live lock, or for a term that ended', async () => {
    const t = await setup();
    const id = t.add();
    t.advance(LEASE_IDLE_MS);
    t.create(id);
    expect(t.tasksOf(id)).toEqual([]);
    t.takeLock(t.agent('claude').session);
    t.create(id);
    expect(t.tasksOf(id)).toEqual([]);
    expect(t.item(id)).toMatchObject({ state: 'queued', reasonCode: 'waiting_release' });
  });

  it.each([
    ['its routes', { action: 'update', routes: [{ platform: 'copilot' }] }],
    ['the model', { action: 'update', routes: [{ platform: 'codex', model: 'gpt-5' }] }],
    ['its state to held', { action: 'hold' }],
    ['its state to canceled', { action: 'cancel' }],
  ] as const)('creates nothing when %s changed after the scores', async (_what, change) => {
    const t = await setup();
    const id = t.add();
    t.queue.updateWork(t.term(), { id, ...change } as never);
    t.create(id);
    expect(t.tasksOf(id)).toEqual([]);
  });

  it('creates nothing when a new dependency appeared after the scores', async () => {
    const t = await setup();
    const id = t.add();
    t.queue.updateWork(t.term(), { id, action: 'update', dependsOn: [t.add()] });
    t.create(id);
    expect(t.tasksOf(id)).toEqual([]);
    expect(t.item(id).state).toBe('queued');
  });

  it('never gives an item a second open task', async () => {
    const t = await setup();
    const id = t.add();
    t.dispatch(id);
    t.force(id, 'queued');
    t.create(id);
    expect(t.tasksOf(id)).toHaveLength(1);
  });

  it('keeps nothing of a task whose link fails', async () => {
    const t = await setup();
    const id = t.add();
    vi.spyOn(t.queue, 'dispatchTask').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => t.create(id)).toThrow('disk full');
    expect(t.store.db.prepare('SELECT id FROM tasks').all()).toEqual([]);
    expect(t.item(id).state).toBe('queued');
  });
});

describe('limits', () => {
  it('lets 3 of its tasks wait for Nick', async () => {
    const t = await setup();
    const ids = ['a', 'b', 'c', 'd'].map((project) => t.add({ project }));
    ids.forEach((id) => t.create(id));
    expect(ids.map((id) => t.tasksOf(id).length)).toEqual([1, 1, 1, 0]);
    expect(t.item(ids[3] ?? '')).toMatchObject({ state: 'queued', reasonCode: 'waiting_limit' });
  });

  it("queues an item that meets the task service's own limits, and holds a refused one", async () => {
    const t = await setup();
    const limited = t.add();
    for (let i = 0; i < 3; i++) {
      const to = { platform: 'codex', project: 'agent-bus' } as const;
      t.tasks.createTask({ ...t.boss, title: `Task ${i}`, brief: 'Read it.', to });
    }
    t.create(limited);
    expect(t.tasksOf(limited)).toEqual([]);
    expect(t.item(limited)).toMatchObject({ state: 'queued', reasonCode: 'waiting_limit' });
    const refused = t.add({ project: 'other' });
    t.items.update({ ...t.item(refused), createdBy: t.boss.session, title: 'x'.repeat(500) });
    t.create(refused);
    expect(t.tasksOf(refused)).toEqual([]);
    expect(t.item(refused)).toMatchObject({ state: 'held', reasonCode: 'task_refused' });
  });

  it('runs one writer per project and 3 in all, and frees the place when one is accepted', async () => {
    const t = await setup();
    const write = (project: string) => t.add({ project, mode: 'workspace_edit' });
    const claimed = (project: string) => {
      const id = write(project);
      const task = t.dispatch(id);
      const who = t.agent('codex', project);
      t.claim(task, who);
      return { id, task, who };
    };
    const first = claimed('a');
    claimed('b');
    claimed('c');
    const same = write('a');
    const fourth = write('d');
    [same, fourth].forEach((id) => t.create(id));
    expect([same, fourth].flatMap(t.tasksOf)).toEqual([]);
    // Work that only reads isn't limited by the writers.
    expect(t.dispatch(t.add({ project: 'a' })).mode).toBe('read_only');
    // Reported work isn't checked yet, so it still counts.
    t.finish(first.task, first.who, 'completed');
    t.create(fourth);
    expect(t.tasksOf(fourth)).toEqual([]);
    t.queue.updateWork(t.term(), { id: first.id, action: 'accept' });
    t.create(fourth);
    expect(t.tasksOf(fourth)).toHaveLength(1);
  });

  it('counts a writer claimed late, claimed work that is canceled, and outside work', async () => {
    const t = await setup();
    const codex = t.agent('codex');
    const late = t.add({ mode: 'workspace_edit' });
    const task = t.dispatch(late);
    t.force(late, 'held');
    const next = t.add({ mode: 'workspace_edit' });
    t.create(next);
    expect(t.tasksOf(next)).toEqual([]);
    t.claim(task, codex);
    expect(t.item(late)).toMatchObject({ state: 'dispatched', reasonCode: 'claimed_late' });
    t.queue.updateWork(t.term(), { id: late, action: 'cancel' });
    t.create(next);
    expect(t.tasksOf(next)).toEqual([]);
    expect(t.item(next).reasonCode).toBe('waiting_limit');
    t.finish(task, codex, 'completed');
    expect(t.item(late).state).toBe('canceled');
    t.create(next);
    expect(t.tasksOf(next)).toHaveLength(1);

    const outside = t.add({ project: 'b', mode: 'workspace_edit' });
    t.queue.recordDecision(outside, {
      at: t.clock().toISOString(),
      selectedPlatform: 'codex',
      reasonCode: 'route_selected',
      reason: 'Selected codex.',
      scores: [],
    });
    t.queue.updateWork(t.term(), { id: outside, action: 'mark_outside' });
    const blocked = t.add({ project: 'b', mode: 'workspace_edit' });
    t.create(blocked);
    expect(t.tasksOf(blocked)).toEqual([]);
  });
});

describe('outcomes', () => {
  it.each([
    ['completed', 'reported'],
    ['failed', 'held'],
  ] as const)('records a %s task after the lock lapsed: %s', async (state, expected) => {
    const t = await setup();
    const codex = t.agent('codex');
    const id = t.add();
    const task = t.dispatch(id);
    t.claim(task, codex);
    t.advance(LEASE_IDLE_MS);
    expect(t.lock.current().holder).toBeNull();
    t.finish(task, codex, state);
    expect(t.item(id).state).toBe(expected);
    expect(t.tasksOf(id)).toHaveLength(1);
  });

  it('holds the item when its task is refused', async () => {
    const t = await setup();
    const id = t.add();
    const task = t.dispatch(id);
    t.approve(task);
    const by = t.agent('codex').session;
    t.records.moveTask(task.id, { from: 'submitted', to: 'rejected', by });
    expect(t.item(id)).toMatchObject({ state: 'held', reasonCode: 'task_refused' });
  });

  it.each([
    ['canceled', 'task_canceled'],
    ['expired', 'task_expired'],
  ] as const)('holds the item when its approval is %s, without a retry', async (to, code) => {
    const t = await setup();
    const id = t.add();
    t.records.decideApproval(t.dispatch(id).id, to, ACTOR.nick);
    expect(t.item(id)).toMatchObject({ state: 'held', reasonCode: code });
    t.create(id);
    expect(t.tasksOf(id)).toHaveLength(1);
  });

  it('catches up on an outcome it missed, and goes on past an item that throws', async () => {
    const t = await setup();
    const [bad, id] = [t.add(), t.add()];
    const badTask = t.dispatch(bad);
    const task = t.dispatch(id);
    t.store.db.exec("UPDATE tasks SET state = 'canceled', approval = 'canceled'");
    const read = t.records.getTask.bind(t.records);
    vi.spyOn(t.records, 'getTask').mockImplementation((taskId) => {
      if (taskId === badTask.id) throw new Error('bad row');
      return read(taskId);
    });
    t.live.followAll();
    expect(t.item(bad).state).toBe('dispatched');
    expect(t.item(id)).toMatchObject({ state: 'held', reasonCode: 'task_canceled' });
    expect(read(task.id)?.state).toBe('canceled');
  });
});

describe('a release racing a claim', () => {
  it('withdraws an unclaimed task, so the next one is the only open task', async () => {
    const t = await setup();
    const id = t.add();
    const first = t.dispatch(id);
    t.approve(first);
    t.force(id, 'held');
    t.queue.updateWork(t.term(), { id, action: 'release' });
    expect(t.records.getTask(first.id)?.state).toBe('canceled');
    expect(t.item(id).state).toBe('queued');
    expect(() => t.tasks.claimTask({ ...t.agent('codex'), task: first.id })).toThrow();
    t.dispatch(id);
    expect(t.tasksOf(id).map((task) => task.state)).toEqual(['canceled', 'submitted']);
  });

  it('refuses the release when the claim came first, and follows that task', async () => {
    const t = await setup();
    const id = t.add();
    const task = t.dispatch(id);
    t.claim(task, t.agent('codex'));
    t.force(id, 'held');
    expect(() => t.queue.updateWork(t.term(), { id, action: 'release' })).toThrow(/claimed/);
    expect(t.item(id).state).toBe('dispatched');
    t.create(id);
    expect(t.tasksOf(id)).toHaveLength(1);
  });
});

describe('handover with open tasks', () => {
  it('gives the new holder the open tasks, their notices and a worker question', async () => {
    const t = await setup();
    const codex = t.agent('codex');
    const id = t.add();
    const queued = t.add();
    const task = t.dispatch(id);
    t.claim(task, codex);
    const next = t.handOver();
    expect(t.tasks.listTasks({ ...next }).map((found) => found.id)).toContain(task.id);
    expect(t.tasks.listTasks({ ...next, task: task.id })[0]?.brief).toContain('dispatcher.md');
    t.tasks.sendMessage({ ...codex, task: task.id, body: 'Which branch?' });
    expect(t.inboxOf(next)).toContain('Which branch?');
    expect(t.inboxOf(t.boss)).toContain('Which branch?');
    t.tasks.sendMessage({ ...next, task: task.id, body: 'Use main.' });
    expect(t.inboxOf(codex)).toContain('Use main.');

    // Queued work waits for the new holder; dispatched work goes on.
    t.create(queued);
    expect(t.item(queued).reasonCode).toBe('waiting_release');
    t.finish(task, codex, 'completed');
    expect(t.item(id)).toMatchObject({ state: 'reported', createdBy: t.boss.session });
    expect(t.inboxOf(next)).toContain(task.id);
    expect(t.inboxOf(t.boss)).toContain(task.id);
  });

  it('ends that access with the lock, and never opens a task outside the queue', async () => {
    const t = await setup();
    const codex = t.agent('codex');
    const task = t.dispatch(t.add());
    t.claim(task, codex);
    const to = { platform: 'codex', project: 'agent-bus' } as const;
    const own = t.tasks.createTask({ ...t.boss, title: 'Mine', brief: 'Read it.', to });
    const next = t.handOver();
    expect(t.tasks.listTasks({ ...next }).map((found) => found.id)).toEqual([task.id]);
    expect(() => t.tasks.listTasks({ ...next, task: own.id })).toThrow();
    t.tasks.sendMessage({ ...codex, task: task.id, body: 'Still there?' });
    t.lock.release(t.term().session, t.term().epoch);
    expect(t.tasks.listTasks({ ...next })).toEqual([]);
    expect(() => t.tasks.sendMessage({ ...next, task: task.id, body: 'Hello' })).toThrow();
    expect(t.inboxOf(next)).toBe('[]');
  });
});

describe("Nick's Re-route", () => {
  it.each(['dispatched', 'held'] as const)('is followed by a %s item', async (state) => {
    const t = await setup();
    const id = t.add();
    const task = t.dispatch(id);
    t.approve(task);
    t.records.setFlag(task.id, 'waiting');
    t.force(id, state);
    const until = new Date(t.clock().getTime() + 60_000);
    t.records.rerouteTask(task.id, 'antigravity', ACTOR.nick, until);
    expect(t.item(id)).toMatchObject({ state: 'dispatched', reasonCode: 'rerouted_by_nick' });
    expect(t.items.listTasks(id)).toMatchObject([{ taskId: task.id, platform: 'antigravity' }]);
    expect(t.items.reroutedFrom(id)).toEqual(['codex']);
    expect(t.tasksOf(id)).toMatchObject([{ approval: 'pending', targetPlatform: 'antigravity' }]);
    const worker = t.agent('antigravity');
    t.claim(task, worker);
    t.finish(task, worker, 'completed');
    expect(t.item(id).state).toBe('reported');
  });
});

describe('AGENT_BUS_DISPATCH', () => {
  it('on: dispatches queued work by itself, once, and waits for the lock', async () => {
    const t = await setup('on');
    const id = t.add();
    await t.tick();
    await t.tick();
    expect(t.tasksOf(id)).toMatchObject([{ approval: 'pending', createdBy: t.boss.session }]);
    const kinds = t.store.db.prepare('SELECT DISTINCT kind FROM events').all();
    expect(kinds).toContainEqual({ kind: 'dispatcher.decision' });
    const later = t.add({ project: 'b' });
    t.lock.release(t.term().session, t.term().epoch);
    await t.tick();
    expect(t.tasksOf(later)).toEqual([]);
    expect(t.item(later).lastDecision).toBeNull();
  });

  it('on: tries another route once the first task is over and the item is released', async () => {
    const t = await setup('on');
    const id = t.add({ routes: [{ platform: 'codex' }, { platform: 'antigravity' }] });
    await t.tick();
    const [first] = t.tasksOf(id);
    if (!first) throw new Error('Not dispatched');
    t.approve(first);
    t.records.setFlag(first.id, 'waiting');
    const until = new Date(t.clock().getTime() + 60_000);
    // Nick moves it to a platform the item doesn't list, then cancels it there.
    t.records.rerouteTask(first.id, 'copilot', ACTOR.nick, until);
    t.records.decideApproval(first.id, 'canceled', ACTOR.nick);
    await t.tick();
    expect(t.tasksOf(id)).toHaveLength(1);
    t.queue.updateWork(t.term(), { id, action: 'release' });
    await t.tick();
    const tried = [first.targetPlatform, 'copilot'];
    expect(t.tasksOf(id)).toHaveLength(2);
    expect(tried).not.toContain(t.tasksOf(id)[1]?.targetPlatform);
  });

  it('on: runs soon after a task closes, without waiting for the next tick', async () => {
    const t = await setup('on');
    const id = t.add({ mode: 'workspace_edit' });
    await t.tick();
    const waiting = t.add({ mode: 'workspace_edit' });
    await t.tick();
    expect(t.item(waiting).reasonCode).toBe('waiting_limit');
    for (const task of t.tasksOf(id)) t.records.decideApproval(task.id, 'canceled', ACTOR.nick);
    await vi.waitFor(() => {
      expect(t.tasksOf(waiting)).toHaveLength(1);
    });
  });

  it('on: holds an item that throws 3 ticks in a row, and goes on with the others', async () => {
    const t = await setup('on');
    const bad = t.add();
    t.store.db
      .prepare('UPDATE work_items SET routes_json = \'[{"platform":"nope"}]\' WHERE id = ?')
      .run(bad);
    const good = t.add({ project: 'b' });
    for (let i = 0; i < 3; i++) await t.tick();
    expect(t.tasksOf(good)).toHaveLength(1);
    expect(t.item(bad)).toMatchObject({ state: 'held', reasonCode: 'internal_error' });
  });

  describe('reading quota again before scoring (#286)', () => {
    const MIN = 60_000;
    /** An `on` dispatcher whose refresh is `refresh`; both platforms start with a 5-hour window. */
    async function quotaSetup(resetsInMin: number) {
      const t = await setup();
      const budget = new Budget(t.store, t.clock);
      const read = (platform: Platform, usedPercent: number, resetsIn = 280) => {
        const resetsAt = new Date(t.clock().getTime() + resetsIn * MIN).toISOString();
        const source = platform === 'codex' ? 'codex-app-server' : 'agy-usage';
        budget.record(platform, source, [
          { window: '5-hour', usedPercent, windowMinutes: 300, resetsAt },
        ]);
      };
      read('codex', 10, resetsInMin);
      const refreshQuota = vi.fn<(platform: Platform) => Promise<unknown>>(() =>
        Promise.resolve(false),
      );
      const dispatcher = createShadowDispatcher({
        mode: 'on',
        store: t.store,
        workQueue: t.queue,
        workQueueStore: t.items,
        taskStore: t.records,
        budget,
        now: t.clock,
        log: silentLogger,
        live: { tasks: t.live, hasLiveLock: () => t.lock.current().holder !== null, refreshQuota },
      });
      const id = t.add({ routes: [{ platform: 'codex' }, { platform: 'antigravity' }] });
      return { ...t, id, read, refreshQuota, tick: () => dispatcher.tickOnce() };
    }

    it('reads a reading over 15 minutes old again, and scores with the new one', async () => {
      const t = await quotaSetup(280);
      t.advance(16 * MIN);
      t.read('antigravity', 50);
      t.refreshQuota.mockImplementation((platform) => {
        t.read(platform, 97);
        return Promise.resolve(true);
      });
      await t.tick();
      expect(t.refreshQuota.mock.calls).toEqual([['codex']]);
      // At the old 10% used, Codex would have won.
      expect(t.tasksOf(t.id)).toMatchObject([{ targetPlatform: 'antigravity' }]);
    });

    it("doesn't read a fresh one again", async () => {
      const t = await quotaSetup(280);
      t.read('antigravity', 50);
      t.advance(14 * MIN);
      await t.tick();
      expect(t.refreshQuota).not.toHaveBeenCalled();
      expect(t.tasksOf(t.id)).toMatchObject([{ targetPlatform: 'codex' }]);
    });

    it('reads a recent one again when its window has reset since', async () => {
      const t = await quotaSetup(4);
      t.read('antigravity', 50);
      t.advance(6 * MIN);
      await t.tick();
      expect(t.refreshQuota.mock.calls).toEqual([['codex']]);
    });

    it('goes on with the tick when a read fails', async () => {
      const t = await quotaSetup(280);
      t.advance(16 * MIN);
      t.refreshQuota.mockRejectedValue(new Error('no answer'));
      await t.tick();
      expect(t.refreshQuota.mock.calls.flat().sort()).toEqual(['antigravity', 'codex']);
      expect(t.tasksOf(t.id)).toHaveLength(1);
    });
  });

  it.each(['off', 'shadow'] as const)('%s: creates no task', async (mode) => {
    const t = await setup(mode);
    const id = t.add();
    t.live.followAll();
    if (mode === 'shadow') await t.tick();
    expect(t.tasksOf(id)).toEqual([]);
    expect(t.item(id).state).toBe('queued');
  });
});
