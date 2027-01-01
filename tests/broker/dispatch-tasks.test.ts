import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BrokerConfig } from '../../src/shared/config.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { Budget } from '../../src/broker/budget.ts';
import { ClosedPrs, PR_RECHECK_MS } from '../../src/broker/closed-prs.ts';
import { CLAIM_WINDOW, DispatchTasks } from '../../src/broker/dispatch-tasks.ts';
import type { ShadowDecision } from '../../src/broker/dispatcher.ts';
import { createShadowDispatcher } from '../../src/broker/dispatcher-wiring.ts';
import { createGitHubApi } from '../../src/broker/github.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { LEASE_IDLE_MS } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { TASK_LIMITS, TaskService } from '../../src/broker/tasks.ts';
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

const choice = (itemId: string, chosenPlatform: Platform) =>
  ({ itemId, chosenPlatform, chosenModel: null, chosenEffort: null }) as ShadowDecision;

const REPO = 'octo/app';
/** What GitHub says about each PR of `octo/app`; one that isn't listed gets a 404. */
type Pulls = Map<number, 'open' | 'closed' | 'merged' | 'fails'>;

/** GitHub with only these PRs. Lists every address it was asked for. */
function fakeGitHub(pulls: Pulls) {
  const reads: string[] = [];
  const github = createGitHubApi({
    fetch: (input) => {
      const url = input instanceof Request ? input.url : String(input);
      reads.push(url);
      const number = Number(url.split('/').at(-1));
      const pull = pulls.get(number);
      if (!pull) return Promise.resolve(new Response('{}', { status: 404 }));
      if (pull === 'fails') return Promise.resolve(new Response('{}', { status: 500 }));
      return Promise.resolve(
        Response.json({
          number,
          state: pull === 'open' ? 'open' : 'closed',
          merged: pull === 'merged',
          head: { sha: 'a'.repeat(40) },
          html_url: `https://github.com/${REPO}/pull/${number}`,
          user: { login: 'octocat' },
        }),
      );
    },
  });
  return { github, reads };
}

/** A broker with its own listeners, and the same parts over its database. */
async function setup(
  dispatchMode: 'off' | 'shadow' | 'on' = 'off',
  pulls: Pulls = new Map(),
  repos: Pick<BrokerConfig, 'github' | 'reviewRepos'> = { reviewRepos: [REPO] },
) {
  const { github, reads } = fakeGitHub(pulls);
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
      ...repos,
      reviewAuthors: ['octocat'],
    },
    {
      dbFile: ':memory:',
      now: clock,
      log: silentLogger,
      slackApi: new FakeSlack(),
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
      github,
    },
  );
  cleanup.push(() => broker.stop());
  const { store, service, dispatcher } = broker;
  const lock = service.orchestrator;
  const records = new TaskStore(store, clock);
  const tasks = new TaskService(store, service, clock);
  const items = new SqliteWorkQueueStore(store);
  const queue = createWorkQueue(store, lock, createWorkTaskGateway(store, records), clock);
  /** The dispatcher's task side as a broker that starts now would build it. */
  const start = (wake?: (sessionId: string) => void) =>
    new DispatchTasks({
      store,
      orchestrator: lock,
      workQueue: queue,
      workQueueStore: items,
      taskStore: records,
      tasks,
      closedPrs: new ClosedPrs({ github, repos: [REPO], now: clock, log: silentLogger }),
      on: dispatchMode === 'on',
      startedAt: clock(),
      now: clock,
      wake,
      log: silentLogger,
    });
  const live = start();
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
  const create = (itemId: string, platform: Platform = 'codex'): void =>
    live.create(choice(itemId, platform));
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
    start,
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
    reads,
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

  it('reads the limits again when it creates, after an item was found ready', async () => {
    const t = await setup();
    const write = () => t.add({ mode: 'workspace_edit' });
    const first = write();
    const second = write();
    expect(t.live.isReady(t.item(second))).toBe(true);
    t.create(first);
    t.create(second);
    expect(t.tasksOf(second)).toEqual([]);
    expect(t.item(second)).toMatchObject({ state: 'queued', reasonCode: 'waiting_limit' });
  });

  it('reads nothing for each finished item in a tick', async () => {
    const t = await setup('on');
    const codex = t.agent('codex');
    const accepted = t.add();
    const task = t.dispatch(accepted);
    t.claim(task, codex);
    t.finish(task, codex, 'completed');
    t.queue.updateWork(t.term(), { id: accepted, action: 'accept' });
    const canceled = t.add();
    t.dispatch(canceled);
    t.queue.updateWork(t.term(), { id: canceled, action: 'cancel' });
    const queued = t.add();
    const reads = vi.spyOn(SqliteWorkQueueStore.prototype, 'listTasks');
    cleanup.push(() => reads.mockRestore());
    await t.tick();
    expect(t.tasksOf(queued)).toHaveLength(1);
    const read = reads.mock.calls.map(([id]) => id);
    expect(read).toContain(queued);
    expect(read).not.toContain(accepted);
    expect(read).not.toContain(canceled);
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
    const bad = t.add();
    // Later than the first item, so that the one that throws is always handled first.
    t.advance(1);
    const id = t.add();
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
    // Released again, it may go back to the last route, never to one Nick moved it from.
    for (const task of t.tasksOf(id)) t.records.decideApproval(task.id, 'canceled', ACTOR.nick);
    t.queue.updateWork(t.term(), { id, action: 'release' });
    await t.tick();
    expect(t.tasksOf(id)).toHaveLength(3);
    expect(tried).not.toContain(t.tasksOf(id)[2]?.targetPlatform);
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

describe('a release after Nick moved a task (#472)', () => {
  /** An `on` broker, and Nick re-routing the item's open task through each platform. */
  async function moved(routes: QueueWorkInput['routes'], ...path: Platform[]) {
    const t = await setup('on');
    const id = t.add({ routes });
    await t.tick();
    const [first] = t.tasksOf(id);
    if (!first) throw new Error(`Not dispatched: ${t.item(id).reason}`);
    for (const platform of path) {
      // A re-route asks Nick again, and only an approved task waits for a claim.
      t.approve(first);
      t.records.setFlag(first.id, 'waiting');
      const until = new Date(t.clock().getTime() + 60_000);
      t.records.rerouteTask(first.id, platform, ACTOR.nick, until);
      await t.tick();
    }
    const release = async () => {
      t.records.decideApproval(first.id, 'canceled', ACTOR.nick);
      await t.tick();
      t.queue.updateWork(t.term(), { id, action: 'release' });
      await t.tick();
    };
    const platforms = () => t.tasksOf(id).map((task) => task.targetPlatform);
    return { ...t, id, first, release, platforms };
  }

  it.each([undefined, 'a-model'])(
    'asks again on the platform he moved it back to (model %s)',
    async (model) => {
      const codex = { platform: 'codex', ...(model && { model }) } as const;
      const routes = [codex, { platform: 'antigravity' }] as const;
      const t = await moved(routes, 'antigravity', 'codex');
      await t.release();
      expect(t.platforms()).toEqual(['codex', 'codex']);
    },
  );

  it('retries a failed read there too', async () => {
    const t = await moved([{ platform: 'codex' }], 'antigravity', 'codex');
    const worker = t.agent('codex');
    t.claim(t.first, worker);
    t.finish(t.first, worker, 'failed');
    await t.tick();
    expect(t.platforms()).toEqual(['codex', 'codex']);
  });

  it('never asks on one he moved it from and not back to', async () => {
    const routes = [{ platform: 'antigravity' }, { platform: 'codex' }] as const;
    // Listed first, so the item starts there; he moves it to codex for good.
    const t = await moved(routes, 'codex');
    await t.release();
    expect(t.platforms()).toEqual(['codex', 'codex']);
  });

  it('still never follows an unclaimed task back there when its window ends', async () => {
    const t = await moved([{ platform: 'codex', model: 'a-model' }], 'antigravity', 'codex');
    t.approve(t.first);
    t.advance(CLAIM_WINDOW.withdrawMs);
    await t.tick();
    expect(t.platforms()).toEqual(['codex']);
    expect(t.item(t.id).state).toBe('held');
  });

  it('needs an unlisted platform added to the routes first', async () => {
    const t = await moved([{ platform: 'codex' }], 'copilot');
    await t.release();
    expect(t.platforms()).toEqual(['copilot']);
    expect(t.item(t.id)).toMatchObject({ state: 'queued', reasonCode: 'no_eligible_route' });
    const routes = [{ platform: 'codex' }, { platform: 'copilot' }] as const;
    t.queue.updateWork(t.term(), { id: t.id, action: 'update', routes });
    await t.tick();
    expect(t.platforms()).toEqual(['copilot', 'copilot']);
  });
});

describe('a task nobody claims (#410)', () => {
  const { noticeMs, withdrawMs } = CLAIM_WINDOW;
  const BOTH = { routes: [{ platform: 'codex' }, { platform: 'antigravity' }] } as const;
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** An `on` broker with one item, its task approved and waiting for a claim. */
  async function waiting(extra: Partial<QueueWorkInput> = BOTH) {
    const t = await setup('on');
    const id = t.add(extra);
    await t.tick();
    const [task] = t.tasksOf(id);
    if (!task) throw new Error(`Not dispatched: ${t.item(id).reason}`);
    t.approve(task);
    return { ...t, id, task };
  }
  const states = (t: Setup, id: string) => t.tasksOf(id).map((task) => task.state);
  const otherRoute = (task: TaskRecord): Platform =>
    task.targetPlatform === 'codex' ? 'antigravity' : 'codex';
  const readQuota = (t: Setup, platform: Platform, usedPercent: number) => {
    const resetsAt = new Date(t.clock().getTime() + 200 * 60_000).toISOString();
    const source = platform === 'codex' ? 'codex-app-server' : 'agy-usage';
    new Budget(t.store, t.clock).record(platform, source, [
      { window: '5-hour', usedPercent, windowMinutes: 300, resetsAt },
    ]);
  };
  const noticesOf = (t: Setup, session: string) =>
    t.records.notices(session).filter(({ notice }) => notice === 'unclaimed');

  it('tells the Orchestrator once after 15 minutes, and leaves the task open', async () => {
    const t = await waiting();
    t.advance(noticeMs - 1);
    await t.tick();
    expect(noticesOf(t, t.boss.session)).toEqual([]);
    t.advance(1);
    await t.tick();
    await t.tick();
    expect(noticesOf(t, t.boss.session)).toEqual([{ taskId: t.task.id, notice: 'unclaimed' }]);
    expect(t.inboxOf(t.boss)).toContain('"notice":"unclaimed"');
    expect(states(t, t.id)).toEqual(['submitted']);
  });

  it('drops the notice when the task is claimed before the Orchestrator reads it', async () => {
    const t = await waiting();
    t.advance(noticeMs);
    await t.tick();
    t.claim(t.task, t.agent(t.task.targetPlatform));
    expect(t.inboxOf(t.boss)).not.toContain('unclaimed');
  });

  it('withdraws it after 45 minutes and asks Nick again on another route', async () => {
    const t = await waiting();
    t.advance(withdrawMs - 1);
    await t.tick();
    expect(states(t, t.id)).toEqual(['submitted']);
    t.advance(1);
    await t.tick();
    const [first, second] = t.tasksOf(t.id);
    expect(first).toMatchObject({ id: t.task.id, state: 'canceled' });
    expect(second).toMatchObject({ state: 'submitted', approval: 'pending' });
    expect(second?.targetPlatform).not.toBe(first?.targetPlatform);
    expect(t.item(t.id).state).toBe('dispatched');
    const late = t.agent(t.task.targetPlatform);
    expect(() => t.tasks.claimTask({ ...late, task: t.task.id })).toThrow(/canceled/);
  });

  it('holds the item when no other route fits, and follows a late claim', async () => {
    // With a known cost, only the rule on tried routes keeps the item off its own route.
    const t = await waiting({ work: { estimate: { window: '5-hour', percent: 1 } } });
    readQuota(t, 'codex', 5);
    t.advance(withdrawMs);
    await t.tick();
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'unclaimed' });
    expect(states(t, t.id)).toEqual(['submitted']);
    const codex = t.agent('codex');
    t.claim(t.task, codex);
    expect(t.item(t.id)).toMatchObject({ state: 'dispatched', reasonCode: 'claimed_late' });
    t.finish(t.task, codex, 'completed');
    expect(t.item(t.id).state).toBe('reported');
  });

  it('leaves a claimed task alone, however late the claim', async () => {
    const t = await waiting();
    t.advance(withdrawMs);
    t.claim(t.task, t.agent(t.task.targetPlatform));
    await t.tick();
    expect(states(t, t.id)).toEqual(['working']);
    // A withdrawal that lost the race changes nothing.
    expect(() => t.queue.withdrawAndRequeue(t.id, t.task.id)).toThrow(/claimed/);
    expect(t.item(t.id).state).toBe('dispatched');
    expect(states(t, t.id)).toEqual(['working']);
  });

  it('gives a task that was given back a full window', async () => {
    const t = await waiting();
    const worker = t.agent(t.task.targetPlatform);
    t.claim(t.task, worker);
    t.advance(withdrawMs);
    t.tasks.updateTask({ ...worker, task: t.task.id, state: 'submitted', note: 'Not mine.' });
    t.advance(withdrawMs - 1);
    await t.tick();
    expect(states(t, t.id)).toEqual(['submitted']);
    t.advance(1);
    await t.tick();
    expect(states(t, t.id)).toEqual(['canceled', 'submitted']);
  });

  it('sends a second notice for a task that was given back', async () => {
    const t = await waiting();
    t.advance(noticeMs);
    await t.tick();
    expect(t.inboxOf(t.boss)).toContain('"notice":"unclaimed"');
    const worker = t.agent(t.task.targetPlatform);
    t.claim(t.task, worker);
    t.tasks.updateTask({ ...worker, task: t.task.id, state: 'submitted', note: 'Not mine.' });
    t.advance(noticeMs - 1);
    await t.tick();
    expect(noticesOf(t, t.boss.session)).toHaveLength(1);
    t.advance(1);
    await t.tick();
    expect(noticesOf(t, t.boss.session)).toHaveLength(2);
    expect(t.inboxOf(t.boss)).toContain('"notice":"unclaimed"');
  });

  it("doesn't count time before the broker started", async () => {
    const t = await waiting();
    t.advance(withdrawMs);
    const restarted = t.start();
    expect(restarted.checkClaimWindows()).toEqual([]);
    t.advance(withdrawMs - 1);
    expect(restarted.checkClaimWindows()).toEqual([]);
    expect(restarted.endClaimWindow(t.id, () => true)).toBe(false);
    restarted.create(choice(t.id, otherRoute(t.task)));
    expect(states(t, t.id)).toEqual(['submitted']);
    t.advance(1);
    expect(restarted.checkClaimWindows().map(({ id }) => id)).toEqual([t.id]);
    expect(restarted.endClaimWindow(t.id, () => true)).toBe(true);
    expect(states(t, t.id)).toEqual(['submitted']);
    restarted.create(choice(t.id, otherRoute(t.task)));
    expect(states(t, t.id)).toEqual(['canceled', 'submitted']);
    expect(t.item(t.id).state).toBe('dispatched');
  });

  it('does nothing without a live lock, and only holds an item of an earlier term', async () => {
    const t = await waiting();
    t.advance(withdrawMs);
    t.lock.release(t.term().session, t.term().epoch);
    await t.tick();
    t.live.endClaimWindow(t.id, () => true);
    expect(t.item(t.id).state).toBe('dispatched');
    t.takeLock(t.boss.session);
    await t.tick();
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'unclaimed' });
    expect(states(t, t.id)).toEqual(['submitted']);
  });

  it('keeps the task open while 3 others wait for approval', async () => {
    const t = await waiting();
    for (const project of ['b', 'c', 'd']) t.create(t.add({ project }));
    t.advance(withdrawMs);
    await t.tick();
    expect(states(t, t.id)).toEqual(['submitted']);
    expect(t.item(t.id).state).toBe('dispatched');
  });

  it('moves only as many overdue items as there is room for', async () => {
    const t = await waiting();
    const edit = t.add({
      project: 'b',
      priority: 3,
      mode: 'workspace_edit',
      routes: [{ platform: 'copilot' }, { platform: 'claude' }],
    });
    await t.tick();
    for (const task of t.tasksOf(edit)) t.approve(task);
    for (const project of ['c', 'd']) t.create(t.add({ project }));
    t.advance(withdrawMs);
    await t.tick();
    expect(states(t, t.id)).toEqual(['canceled', 'submitted']);
    // The other keeps its approved task until there is room.
    expect(t.tasksOf(edit)).toMatchObject([{ state: 'submitted', approval: 'approved' }]);
    expect(t.item(edit).state).toBe('dispatched');
    for (const task of t.tasksOf(t.id).slice(1)) t.approve(task);
    await t.tick();
    expect(states(t, edit)).toEqual(['canceled', 'submitted']);
  });

  it('keeps the approved task when a more urgent item takes the last place', async () => {
    const t = await waiting();
    for (const project of ['c', 'd']) t.create(t.add({ project }));
    t.advance(withdrawMs);
    const urgent = t.add({ project: 'e', priority: 1, routes: [{ platform: 'claude' }] });
    await t.tick();
    expect(states(t, urgent)).toEqual(['submitted']);
    expect(t.tasksOf(t.id)).toMatchObject([{ state: 'submitted', approval: 'approved' }]);
    expect(t.item(t.id).state).toBe('dispatched');
  });

  it('keeps the approved task while the hourly task limit refuses the next one', async () => {
    const t = await waiting();
    t.advance(withdrawMs);
    for (let i = 1; i < TASK_LIMITS.createdPerSessionPerHour; i++) {
      const to = { platform: 'copilot', project: `p${i}` } as const;
      t.approve(t.tasks.createTask({ ...t.boss, title: `Task ${i}`, brief: 'Read it.', to }));
    }
    await t.tick();
    expect(t.tasksOf(t.id)).toMatchObject([{ state: 'submitted', approval: 'approved' }]);
    expect(t.item(t.id).state).toBe('dispatched');
    t.advance(15 * 60_000 + 1);
    await t.tick();
    expect(states(t, t.id)).toEqual(['canceled', 'submitted']);
  });

  it('holds the item with its task open when the next task is refused for good', async () => {
    const t = await waiting();
    t.items.update({ ...t.item(t.id), title: 'x'.repeat(TASK_LIMITS.titleMax + 1) });
    t.advance(withdrawMs);
    await t.tick();
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'unclaimed' });
    expect(states(t, t.id)).toEqual(['submitted']);
  });

  it("allows only the last task's route again after a release", async () => {
    const t = await waiting();
    const last = otherRoute(t.task);
    t.advance(withdrawMs);
    await t.tick();
    for (const task of t.tasksOf(t.id).slice(1)) t.approve(task);
    t.advance(withdrawMs);
    await t.tick();
    expect(states(t, t.id)).toEqual(['canceled', 'submitted']);
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'unclaimed' });
    // The first route has more room, so only the rule keeps the item off it.
    readQuota(t, t.task.targetPlatform, 5);
    readQuota(t, last, 60);
    t.queue.updateWork(t.term(), { id: t.id, action: 'release' });
    await t.tick();
    const platforms = t.tasksOf(t.id).map((task) => task.targetPlatform);
    expect(platforms).toEqual([t.task.targetPlatform, last, last]);
  });

  it.each([
    ['canceled', 'read_only'],
    ['expired', 'workspace_edit'],
  ] as const)('asks again on the only route at each release: %s %s', async (how, mode) => {
    const t = await setup('on');
    const id = t.add({ mode });
    await t.tick();
    for (const count of [1, 2]) {
      for (const task of t.tasksOf(id)) t.records.decideApproval(task.id, how, ACTOR.nick);
      await t.tick();
      expect(t.item(id).state).toBe('held');
      expect(t.tasksOf(id)).toHaveLength(count);
      t.queue.updateWork(t.term(), { id, action: 'release' });
      await t.tick();
      expect(t.tasksOf(id)[count]).toMatchObject({ state: 'submitted', approval: 'pending' });
    }
  });

  it('holds the item when the other route runs out of quota while it waits for room', async () => {
    const t = await waiting();
    for (const project of ['b', 'c', 'd']) t.create(t.add({ project }));
    t.advance(withdrawMs);
    await t.tick();
    readQuota(t, otherRoute(t.task), 99);
    for (const { id } of t.items.list()) for (const task of t.tasksOf(id)) t.approve(task);
    await t.tick();
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'unclaimed' });
    expect(states(t, t.id)).toEqual(['submitted']);
  });

  it('goes on past a notice that throws, and sends it on a later tick', async () => {
    const t = await waiting();
    // Later than the first item, so that the one that throws is always handled first.
    t.advance(1);
    const other = t.add({ project: 'b', routes: [{ platform: 'copilot' }] });
    await t.tick();
    for (const task of t.tasksOf(other)) t.approve(task);
    t.store.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON task_inbox
      WHEN NEW.task_id = '${t.task.id}' BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    t.advance(noticeMs);
    const next = t.add({ project: 'c', routes: [{ platform: 'claude' }] });
    await t.tick();
    const [otherTask] = t.tasksOf(other);
    expect(noticesOf(t, t.boss.session)).toEqual([{ taskId: otherTask?.id, notice: 'unclaimed' }]);
    expect(states(t, next)).toEqual(['submitted']);
    t.store.db.exec('DROP TRIGGER broken');
    await t.tick();
    expect(noticesOf(t, t.boss.session)).toHaveLength(2);
  });

  it('goes on past an item that throws', async () => {
    const t = await waiting();
    // Later than the first item, so that the one that throws is always handled first.
    t.advance(1);
    const other = t.add({
      project: 'b',
      routes: [{ platform: 'copilot' }, { platform: 'claude' }],
    });
    await t.tick();
    for (const task of t.tasksOf(other)) t.approve(task);
    t.store.db.exec(`CREATE TRIGGER broken BEFORE UPDATE ON tasks WHEN OLD.id = '${t.task.id}'
      BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    t.advance(withdrawMs);
    await t.tick();
    expect(states(t, t.id)).toEqual(['submitted']);
    expect(t.item(t.id).state).toBe('dispatched');
    expect(states(t, other)).toEqual(['canceled', 'submitted']);
  });

  describe('a failed task', () => {
    const fail = async (t: Setup, id: string) => {
      const task = t.tasksOf(id).at(-1);
      if (!task) throw new Error('No task');
      const worker = t.agent(task.targetPlatform);
      t.claim(task, worker);
      t.finish(task, worker, 'failed');
      await t.tick();
    };

    it('tries failed read-only work once more, on another route if one fits', async () => {
      const t = await waiting();
      await fail(t, t.id);
      const [first, second] = t.tasksOf(t.id);
      expect(second).toMatchObject({ state: 'submitted', approval: 'pending' });
      expect(second?.targetPlatform).not.toBe(first?.targetPlatform);
      await fail(t, t.id);
      expect(states(t, t.id)).toEqual(['failed', 'failed']);
      expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'task_failed' });
      // A release can't give it a third claimed task.
      t.queue.updateWork(t.term(), { id: t.id, action: 'release' });
      await t.tick();
      expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'task_refused' });
      expect(t.tasksOf(t.id)).toHaveLength(2);
    });

    it('tries the same route again when it is the only one', async () => {
      const t = await waiting({});
      await fail(t, t.id);
      expect(t.tasksOf(t.id).map((task) => task.targetPlatform)).toEqual(['codex', 'codex']);
    });

    it('never retries on a route Nick moved the task away from', async () => {
      const t = await waiting();
      const moved = otherRoute(t.task);
      t.records.setFlag(t.task.id, 'waiting');
      const until = new Date(t.clock().getTime() + 60_000);
      t.records.rerouteTask(t.task.id, moved, ACTOR.nick, until);
      // The route it left has more room, so only the rule keeps the retry off it.
      readQuota(t, t.task.targetPlatform, 5);
      readQuota(t, moved, 60);
      await fail(t, t.id);
      expect(t.tasksOf(t.id).map((task) => task.targetPlatform)).toEqual([moved, moved]);
    });

    it('holds failed work that edits code', async () => {
      const t = await waiting({ ...BOTH, mode: 'workspace_edit' });
      await fail(t, t.id);
      expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'task_failed' });
      expect(t.tasksOf(t.id)).toHaveLength(1);
    });

    it.each(['lapsed', 'changed hands'])('holds it when the lock has %s', async (how) => {
      const t = await waiting();
      const worker = t.agent(t.task.targetPlatform);
      t.claim(t.task, worker);
      if (how === 'lapsed') t.advance(LEASE_IDLE_MS);
      else t.handOver();
      t.finish(t.task, worker, 'failed');
      await t.tick();
      expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'task_failed' });
      expect(t.tasksOf(t.id)).toHaveLength(1);
    });

    it("doesn't count a task withdrawn unclaimed as a try", async () => {
      const t = await waiting();
      t.advance(withdrawMs);
      await t.tick();
      await fail(t, t.id);
      expect(states(t, t.id)).toEqual(['canceled', 'failed', 'submitted']);
      await fail(t, t.id);
      expect(states(t, t.id)).toEqual(['canceled', 'failed', 'failed']);
      expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'task_failed' });
    });

    it('counts a task that was given back and claimed again as one try', async () => {
      const t = await waiting();
      const worker = t.agent(t.task.targetPlatform);
      t.claim(t.task, worker);
      t.tasks.updateTask({ ...worker, task: t.task.id, state: 'submitted', note: 'Not mine.' });
      await fail(t, t.id);
      expect(states(t, t.id)).toEqual(['failed', 'submitted']);
    });

    it('never retries failed work of an item that was canceled', async () => {
      const t = await waiting();
      const worker = t.agent(t.task.targetPlatform);
      t.claim(t.task, worker);
      t.queue.updateWork(t.term(), { id: t.id, action: 'cancel' });
      t.finish(t.task, worker, 'failed');
      await t.tick();
      expect(t.item(t.id).state).toBe('canceled');
      expect(states(t, t.id)).toEqual(['failed']);
    });

    it('holds the item when the second claimed task is given back and nobody takes it', async () => {
      const t = await waiting();
      await fail(t, t.id);
      const task = t.tasksOf(t.id)[1];
      if (!task) throw new Error('No retry');
      const worker = t.agent(task.targetPlatform);
      t.claim(task, worker);
      t.tasks.updateTask({ ...worker, task: task.id, state: 'submitted', note: 'Not mine.' });
      t.advance(withdrawMs);
      await t.tick();
      expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'unclaimed' });
      expect(states(t, t.id)).toEqual(['failed', 'submitted']);
    });
  });

  it.each(['pending', 'approved'])('never retries a task Nick cancels while %s', async (when) => {
    const t = await setup('on');
    const id = t.add(BOTH);
    await t.tick();
    for (const task of t.tasksOf(id)) {
      if (when === 'approved') t.approve(task);
      if (when === 'pending') t.records.decideApproval(task.id, 'canceled', ACTOR.nick);
      else t.records.moveTask(task.id, { from: 'submitted', to: 'canceled', by: ACTOR.nick });
    }
    t.advance(withdrawMs);
    await t.tick();
    expect(t.item(id)).toMatchObject({ state: 'held', reasonCode: 'task_canceled' });
    expect(t.tasksOf(id)).toHaveLength(1);
  });

  it.each(['pending', 'approved', 'working'])(
    'canceling the item withdraws its %s task only if nobody claimed it',
    async (state) => {
      const t = await setup();
      const id = t.add();
      const task = t.dispatch(id);
      if (state === 'approved') t.approve(task);
      if (state === 'working') t.claim(task, t.agent('codex'));
      t.queue.updateWork(t.term(), { id, action: 'cancel' });
      expect(t.item(id)).toMatchObject({
        state: 'canceled',
        reasonCode: 'canceled_by_orchestrator',
      });
      expect(t.records.getTask(task.id)?.state).toBe(state === 'working' ? 'working' : 'canceled');
    },
  );
});

describe('a PR that is merged or closed (#411)', () => {
  const PR = { repo: REPO, number: 7 };
  type Setup = Awaited<ReturnType<typeof setup>>;

  /** An `on` broker with one item on an open PR, its task waiting for approval. */
  async function onPr(extra: Partial<QueueWorkInput> = {}) {
    const pulls: Pulls = new Map([[PR.number, 'open']]);
    const t = await setup('on', pulls);
    const id = t.add({ pr: PR, ...extra });
    await t.tick();
    const [task] = t.tasksOf(id);
    if (!task) throw new Error(`Not dispatched: ${t.item(id).reason}`);
    /** Ticks with GitHub's new answer, once the PR is due for another read. */
    const nowReads = async (state: 'open' | 'closed' | 'merged' | 'fails') => {
      pulls.set(PR.number, state);
      t.advance(PR_RECHECK_MS);
      await t.tick();
    };
    return { ...t, pulls, id, task, nowReads };
  }
  const stateOf = (t: Setup, task: TaskRecord) => t.records.getTask(task.id)?.state;
  const noticesOf = (t: Setup, session: string) =>
    t.records.notices(session).filter(({ notice }) => notice === 'pr-closed');

  it.each(['merged', 'closed'] as const)(
    '%s: withdraws an unclaimed task and holds the item, approved or not',
    async (state) => {
      for (const approved of [false, true]) {
        const t = await onPr();
        if (approved) t.approve(t.task);
        await t.nowReads(state);
        expect(stateOf(t, t.task)).toBe('canceled');
        expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
        expect(t.item(t.id).reason).toContain('PR octo/app#7 is merged or closed.');
        await t.tick();
        expect(t.tasksOf(t.id)).toHaveLength(1);
        expect(noticesOf(t, t.boss.session)).toEqual([]);
      }
    },
  );

  it.each(['open', 'fails', 'missing'] as const)('%s: changes nothing', async (state) => {
    const t = await onPr();
    const before = t.item(t.id);
    if (state === 'missing') {
      t.pulls.clear();
      t.advance(PR_RECHECK_MS);
      await t.tick();
    } else await t.nowReads(state);
    expect(t.reads).toHaveLength(2);
    t.advance(PR_RECHECK_MS - 1);
    await t.tick();
    expect(t.reads).toHaveLength(2);
    expect(stateOf(t, t.task)).toBe('submitted');
    expect(t.item(t.id)).toEqual(before);
    expect(noticesOf(t, t.boss.session)).toEqual([]);
  });

  it('goes on past a PR it cannot read', async () => {
    const t = await onPr();
    const other = t.add({ pr: { ...PR, number: 8 }, project: 'b' });
    t.pulls.set(8, 'open');
    await t.tick();
    t.pulls.set(8, 'merged');
    await t.nowReads('fails');
    expect(stateOf(t, t.task)).toBe('submitted');
    expect(t.item(other)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
  });

  it('reads no PR for work that is over', async () => {
    const t = await onPr();
    const worker = t.agent('codex');
    t.claim(t.task, worker);
    t.finish(t.task, worker, 'completed');
    for (const state of ['reported', 'held', 'accepted', 'canceled'] as const) {
      t.force(t.id, state);
      await t.nowReads('merged');
      expect(t.item(t.id).state).toBe(state);
    }
    expect(t.reads).toHaveLength(1);
    expect(noticesOf(t, t.boss.session)).toEqual([]);
  });

  it('never looks up a PR in a repo the broker may not read', async () => {
    const t = await setup('on', new Map([[7, 'closed']]));
    const id = t.add({ pr: { repo: 'octo/other', number: 7 } });
    await t.tick();
    await t.tick();
    expect(t.reads).toEqual([]);
    expect(t.tasksOf(id)).toMatchObject([{ state: 'submitted' }]);
  });

  it('also reads the repos the daily digest lists', async () => {
    const t = await setup('on', new Map([[7, 'merged']]), { github: { repos: [REPO] } });
    const id = t.add({ pr: PR });
    await t.tick();
    expect(t.item(id)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
  });

  it('leaves a claimed task alone and tells the Orchestrator once, also after a restart', async () => {
    const t = await onPr();
    const worker = t.agent('codex');
    t.claim(t.task, worker);
    await t.nowReads('merged');
    await t.nowReads('merged');
    const restarted = t.start();
    await restarted.checkClosedPrs();
    expect(noticesOf(t, t.boss.session)).toEqual([{ taskId: t.task.id, notice: 'pr-closed' }]);
    expect(noticesOf(t, worker.session)).toEqual([]);
    expect(t.inboxOf(t.boss)).toContain('"notice":"pr-closed"');
    expect(stateOf(t, t.task)).toBe('working');
    expect(t.item(t.id).state).toBe('dispatched');
  });

  it('does the same for a claimed task that waits for an answer', async () => {
    const t = await onPr();
    const worker = t.agent('codex');
    t.claim(t.task, worker);
    t.tasks.updateTask({
      ...worker,
      task: t.task.id,
      state: 'input-required',
      note: 'Which branch?',
    });
    await t.nowReads('merged');
    await t.nowReads('merged');
    expect(noticesOf(t, t.boss.session)).toHaveLength(1);
    expect(stateOf(t, t.task)).toBe('input-required');
    expect(t.item(t.id).state).toBe('dispatched');
  });

  it('goes on past a notice that throws, and sends it on the next tick', async () => {
    const t = await onPr();
    t.claim(t.task, t.agent('codex'));
    // Later than the first item, so that the one that throws is always handled first.
    t.advance(1);
    const other = t.add({ pr: { ...PR, number: 8 }, project: 'b' });
    t.pulls.set(8, 'open');
    await t.tick();
    t.pulls.set(8, 'merged');
    t.store.db.exec(`CREATE TRIGGER broken BEFORE INSERT ON task_inbox
      WHEN NEW.task_id = '${t.task.id}' BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    await t.nowReads('merged');
    expect(noticesOf(t, t.boss.session)).toEqual([]);
    expect(t.item(other)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
    t.store.db.exec('DROP TRIGGER broken');
    await t.tick();
    expect(noticesOf(t, t.boss.session)).toHaveLength(1);
  });

  it('goes on past a withdrawal that throws, and withdraws on the next tick', async () => {
    const t = await onPr();
    // Later than the first item, so that the one that throws is always handled first.
    t.advance(1);
    const other = t.add({ pr: { ...PR, number: 8 }, project: 'b' });
    t.pulls.set(8, 'open');
    await t.tick();
    t.pulls.set(8, 'merged');
    t.store.db.exec(`CREATE TRIGGER broken BEFORE UPDATE ON tasks WHEN OLD.id = '${t.task.id}'
      BEGIN SELECT RAISE(ABORT, 'broken'); END`);
    await t.nowReads('merged');
    expect(stateOf(t, t.task)).toBe('submitted');
    expect(t.item(t.id).state).toBe('dispatched');
    expect(t.item(other)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
    t.store.db.exec('DROP TRIGGER broken');
    await t.tick();
    expect(stateOf(t, t.task)).toBe('canceled');
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
  });

  it('wakes the Orchestrator for its notice, but not for a withdrawn task', async () => {
    for (const claimed of [true, false]) {
      const t = await onPr();
      if (claimed) t.claim(t.task, t.agent('codex'));
      t.pulls.set(PR.number, 'merged');
      const wake = vi.fn();
      await t.start(wake).checkClosedPrs();
      expect(stateOf(t, t.task)).toBe(claimed ? 'working' : 'canceled');
      expect(wake.mock.calls).toEqual(claimed ? [[t.boss.session]] : []);
    }
  });

  it('drops the notice when the task ends before the Orchestrator reads it', async () => {
    const t = await onPr();
    const worker = t.agent('codex');
    t.claim(t.task, worker);
    await t.nowReads('closed');
    t.finish(t.task, worker, 'completed');
    expect(t.inboxOf(t.boss)).not.toContain('pr-closed');
  });

  it('leaves a task alone that is claimed while GitHub is read', async () => {
    const t = await onPr();
    t.pulls.set(PR.number, 'merged');
    const check = t.start().checkClosedPrs();
    t.claim(t.task, t.agent('codex'));
    await check;
    expect(stateOf(t, t.task)).toBe('working');
    expect(noticesOf(t, t.boss.session)).toHaveLength(1);
  });

  it('leaves an item alone whose task Nick cancels while GitHub is read', async () => {
    const t = await onPr();
    t.pulls.set(PR.number, 'merged');
    const check = t.start().checkClosedPrs();
    t.records.decideApproval(t.task.id, 'canceled', ACTOR.nick);
    const before = t.item(t.id);
    expect(before).toMatchObject({ state: 'held', reasonCode: 'task_canceled' });
    await check;
    expect(t.item(t.id)).toEqual(before);
  });

  it('does nothing once the lock is released while GitHub is read', async () => {
    const t = await onPr();
    t.pulls.set(PR.number, 'merged');
    const check = t.start().checkClosedPrs();
    t.lock.release(t.term().session, t.term().epoch);
    await check;
    expect(stateOf(t, t.task)).toBe('submitted');
    expect(t.item(t.id).state).toBe('dispatched');
  });

  it("only tells the next Orchestrator about an earlier term's task, until it is released", async () => {
    const t = await onPr();
    const next = t.handOver();
    await t.nowReads('closed');
    await t.tick();
    expect(noticesOf(t, next.session)).toHaveLength(1);
    expect(stateOf(t, t.task)).toBe('submitted');
    t.queue.updateWork(t.term(), { id: t.id, action: 'release' });
    await t.tick();
    expect(stateOf(t, t.task)).toBe('canceled');
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
  });

  it("never touches another session's task on the same PR", async () => {
    const t = await onPr();
    const other = t.agent('claude');
    const task = t.tasks.createTask({
      ...other,
      title: 'Look at octo/app#7',
      brief: 'Read octo/app#7.',
      to: { platform: 'copilot', project: 'agent-bus' },
    });
    const before = t.records.getTask(task.id);
    await t.nowReads('merged');
    expect(stateOf(t, t.task)).toBe('canceled');
    expect(t.records.getTask(task.id)).toEqual(before);
    expect(noticesOf(t, other.session)).toEqual([]);
  });

  it('holds queued work before it becomes a task, and again when released', async () => {
    const pulls: Pulls = new Map([[7, 'merged']]);
    const t = await setup('on', pulls);
    const id = t.add({ pr: PR });
    const plain = t.add({ project: 'b', routes: [{ platform: 'antigravity' }] });
    await t.tick();
    expect(t.item(id)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
    expect(t.tasksOf(plain)).toHaveLength(1);
    t.queue.updateWork(t.term(), { id, action: 'release' });
    await t.tick();
    expect(t.item(id).state).toBe('held');
    expect(t.tasksOf(id)).toEqual([]);
    // Reopened: the next release reads it again.
    pulls.set(7, 'open');
    t.queue.updateWork(t.term(), { id, action: 'release' });
    await t.tick();
    expect(t.tasksOf(id)).toHaveLength(1);
  });

  it('withdraws the task that a held item left open for a late claim', async () => {
    const t = await onPr();
    t.queue.recordTaskOutcome(t.id, 'unclaimed');
    expect(t.item(t.id).state).toBe('held');
    await t.nowReads('closed');
    expect(stateOf(t, t.task)).toBe('canceled');
    expect(t.item(t.id)).toMatchObject({ state: 'held', reasonCode: 'pr_closed' });
  });

  it('reads a PR once for all its items, and again only after 10 minutes', async () => {
    const t = await onPr();
    t.add({ pr: { repo: 'Octo/App', number: 7 }, project: 'b' });
    await t.tick();
    expect(t.reads).toHaveLength(1);
    t.advance(PR_RECHECK_MS - 1);
    await t.tick();
    expect(t.reads).toHaveLength(1);
    t.advance(1);
    await t.tick();
    expect(t.reads).toHaveLength(2);
  });

  it.each(['off', 'shadow'] as const)('%s: reads no PR and changes no task', async (mode) => {
    const t = await setup(mode, new Map([[7, 'merged']]));
    const id = t.add({ pr: PR });
    // A task from a time when dispatch was on.
    const task = t.dispatch(id);
    const queued = t.add({ pr: PR, project: 'b' });
    const before = t.records.getTask(task.id);
    if (mode === 'shadow') await t.tick();
    t.advance(PR_RECHECK_MS);
    if (mode === 'shadow') await t.tick();
    expect(t.reads).toEqual([]);
    expect(t.records.getTask(task.id)).toEqual(before);
    expect(t.item(id).state).toBe('dispatched');
    expect(t.item(queued).state).toBe('queued');
    expect(t.tasksOf(queued)).toEqual([]);
    expect(noticesOf(t, t.boss.session)).toEqual([]);
  });
});
