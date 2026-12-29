import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadBrokerConfig, type DispatchMode } from '../../src/shared/config.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { Budget } from '../../src/broker/budget.ts';
import { DISPATCH_DEFAULTS } from '../../src/broker/dispatcher.ts';
import { createShadowDispatcher } from '../../src/broker/dispatcher-wiring.ts';
import { silentLogger, type Logger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { OrchestratorLock } from '../../src/broker/orchestrator-lock.ts';
import { Store } from '../../src/broker/store.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import type { QueueWorkInput, WorkQueue } from '../../src/broker/work-queue.ts';
import {
  createWorkQueue,
  createWorkTaskGateway,
  SqliteWorkQueueStore,
} from '../../src/broker/work-queue-store.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

const BASE_TIME = Date.parse('2026-12-27T12:00:00.000Z');
const BRIEF_SECRET = 'UNIQUE-TOP-SECRET-BRIEF-TEXT';
const TITLE_SECRET = 'UNIQUE-TOP-SECRET-TITLE-TEXT';
const NOOP_QUEUE = { kick: () => undefined };
const validEnv = {
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_APP_TOKEN: 'xapp-test',
  SLACK_USER_ID: USER_ID,
  AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude,
  AGENT_BUS_TOKEN_CODEX: TOKENS.codex,
  AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot,
};

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-dispatch-'));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

const startTestBroker = async (
  dir: string,
  opts: {
    dbFile: string;
    dispatchMode?: DispatchMode;
    dispatchTickMs?: number;
    now?: () => Date;
    log?: Logger;
  },
): Promise<Broker> => {
  const broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      ...(opts.dispatchMode !== undefined && { dispatchMode: opts.dispatchMode }),
    },
    {
      dbFile: opts.dbFile,
      now: opts.now ?? (() => new Date(BASE_TIME)),
      dispatchTickMs: opts.dispatchTickMs,
      log: opts.log ?? silentLogger,
      slackApi: new FakeSlack(),
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
    },
  );
  cleanup.push(() => broker.stop());
  return broker;
};

const addSession = (store: Store, id: string, platform: Platform, project = 'agent-bus') =>
  store.insertSession({
    id,
    platform,
    project,
    branch: null,
    purpose: id,
    channel: 'proj-agent-bus',
  });

function seedLock(store: Store, lock: OrchestratorLock, platform: Platform = 'claude') {
  const id = `${platform}/agent-bus/0001`;
  addSession(store, id, platform);
  const taken = lock.take(id);
  if (taken.status !== 'held') throw new Error(`Expected lock held, got ${taken.status}`);
  return { session: id, epoch: taken.epoch };
}

const addWork = (
  wq: WorkQueue,
  caller: { session: string; epoch: number },
  requestId: string,
  extra: Partial<QueueWorkInput> = {},
) =>
  wq.queueWork(caller, {
    requestId,
    title: requestId,
    brief: `Brief for ${requestId}.`,
    project: 'agent-bus',
    routes: [{ platform: 'codex' }],
    ...extra,
  });

const makeQueue = (store: Store, lock: OrchestratorLock, now: () => Date) => {
  const taskStore = new TaskStore(store, now);
  return {
    taskStore,
    budget: new Budget(store, now),
    wqStore: new SqliteWorkQueueStore(store),
    wq: createWorkQueue(store, lock, createWorkTaskGateway(store, taskStore), now),
  };
};

const count = (store: Store, sql: string) =>
  Number((store.db.prepare(sql).get() as { n: number }).n);
const countTasks = (store: Store) => count(store, 'SELECT COUNT(*) AS n FROM tasks');
const countShadowEvents = (store: Store) =>
  count(store, "SELECT COUNT(*) AS n FROM events WHERE kind = 'dispatcher.shadow_decision'");

describe('loadBrokerConfig: AGENT_BUS_DISPATCH', () => {
  it('defaults to off and accepts off and shadow regardless of case or padding', () => {
    for (const value of [undefined, '', '   ', 'off', 'OFF', ' off ']) {
      expect(loadBrokerConfig({ ...validEnv, AGENT_BUS_DISPATCH: value }).dispatchMode).toBe('off');
    }
    for (const value of ['shadow', 'Shadow', ' SHADOW ']) {
      expect(loadBrokerConfig({ ...validEnv, AGENT_BUS_DISPATCH: value }).dispatchMode).toBe(
        'shadow',
      );
    }
  });

  it.each(['on', 'live', 'true', '1', 'abk_secret_sentinel'])(
    'rejects invalid value %j fail-closed without echoing it',
    (value) => {
      const load = () => loadBrokerConfig({ ...validEnv, AGENT_BUS_DISPATCH: value });
      expect(load).toThrow(
        'Invalid environment:\n✖ AGENT_BUS_DISPATCH must be "off" or "shadow" (live "on" is not enabled yet)\n  → at AGENT_BUS_DISPATCH',
      );
      expect(load).not.toThrow(/abk_secret_sentinel/);
    },
  );
});

describe('startBroker shadow dispatcher wiring', () => {
  it('does not run shadow scoring or record decisions in off mode or on invalid runtime mode', async () => {
    const dir = await makeTempDir();
    const log = vi.fn<Logger>();
    const broker = await startTestBroker(dir, {
      dbFile: path.join(dir, 'bus.db'),
      dispatchMode: 'on' as never,
      log,
    });
    const caller = seedLock(broker.store, broker.service.orchestrator);
    const { wq, wqStore } = makeQueue(
      broker.store,
      broker.service.orchestrator,
      () => new Date(BASE_TIME),
    );
    const item = addWork(wq, caller, 'off-1');

    expect(await broker.dispatcher.tickOnce()).toMatchObject({
      ran: false,
      mode: 'off',
      evaluated: 0,
      recorded: 0,
    });
    expect(wqStore.getById(item.id)?.lastDecision).toBeNull();
    expect(countShadowEvents(broker.store)).toBe(0);
    expect(countTasks(broker.store)).toBe(0);
    expect(log).toHaveBeenCalledWith('warn', expect.stringContaining('Invalid AGENT_BUS_DISPATCH'));
  });

  it('scores queued items with live quota, persists decisions across restart, isolates bad rows, and creates zero tasks', async () => {
    const dir = await makeTempDir();
    const dbFile = path.join(dir, 'bus.db');
    let nowMs = BASE_TIME;
    const now = () => new Date(nowMs);

    const setup = new Store(dbFile, { now });
    let setupOpen = true;
    const closeSetup = () => {
      if (setupOpen) {
        setupOpen = false;
        setup.close();
      }
    };
    cleanup.push(closeSetup);
    const setupLock = new OrchestratorLock(setup, NOOP_QUEUE, now);
    const caller = seedLock(setup, setupLock);
    const { budget: setupBudget, wq: setupWq } = makeQueue(setup, setupLock, now);
    const resetSoon = new Date(BASE_TIME + 4 * 60 * 60_000).toISOString();
    const resetLater = new Date(BASE_TIME + 20 * 60 * 60_000).toISOString();
    setupBudget.record('codex', 'codex-app-server', [
      { window: '5-hour', usedPercent: 20, windowMinutes: 300, resetsAt: resetSoon },
    ]);
    setupBudget.record('antigravity', 'agy-usage', [
      { window: '5-hour', usedPercent: 60, windowMinutes: 300, resetsAt: resetSoon },
    ]);
    setupBudget.record('copilot', 'github-billing', [
      { window: 'monthly', usedPercent: 98, windowMinutes: 43_200, resetsAt: resetLater },
    ]);
    setupBudget.record('claude', 'self-reported', [
      { window: '5-hour', usedPercent: 10, windowMinutes: 300, resetsAt: resetSoon },
    ]);
    addSession(setup, 'codex/agent-bus/live', 'codex');
    const wouldDispatch = addWork(setupWq, caller, 'req-dispatch', {
      title: TITLE_SECRET,
      brief: BRIEF_SECRET,
      priority: 1,
      routes: [
        { platform: 'codex', model: 'gpt-5', effort: 'medium' },
        { platform: 'antigravity', model: 'gemini-pro', effort: 'low' },
        { platform: 'copilot' },
      ],
    });
    const ownWins = addWork(setupWq, caller, 'req-own', {
      routes: [{ platform: 'claude' }, { platform: 'antigravity' }],
    });
    const waiting = addWork(setupWq, caller, 'req-wait', { routes: [{ platform: 'copilot' }] });
    const blockedByDep = addWork(setupWq, caller, 'req-dep', {
      priority: 3,
      dependsOn: [wouldDispatch.id],
    });
    const ts = now().toISOString();
    const badSql = `INSERT INTO work_items
      (id, request_id, created_by, lock_epoch, title, brief, project, mode,
       routes_json, priority, depends_on_json, state, reason, reason_code,
       outside_work, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'Bad row', 'Bad brief', 'agent-bus', 'read_only',
              ?, 1, ?, 'queued', 'Queued', 'waiting_quota', 0, ?, ?)`;
    for (const [id, rJson, dJson] of [
      ['w-bad', '[]', '[]'],
      ['w-bad-deps', '[{"platform":"codex"}]', '{}'],
      ['w-bad-null', '[{"platform":"codex"}]', 'null'],
    ] as const) {
      setup.db
        .prepare(badSql)
        .run(id, `req-${id}`, caller.session, caller.epoch, rJson, dJson, ts, ts);
    }
    closeSetup();
    cleanup.pop();

    const broker = await startTestBroker(dir, { dbFile, dispatchMode: 'shadow', now });
    const wqStore = new SqliteWorkQueueStore(broker.store);
    await vi.waitFor(() => {
      expect(wqStore.getById(wouldDispatch.id)?.lastDecision).not.toBeNull();
      expect(wqStore.getById(waiting.id)?.lastDecision).not.toBeNull();
      expect(wqStore.getById('w-bad')?.lastDecision).not.toBeNull();
    });

    expect(countTasks(broker.store)).toBe(0);
    expect(wqStore.getById(wouldDispatch.id)?.lastDecision).toMatchObject({
      selectedPlatform: 'codex',
      reasonCode: 'route_selected',
    });
    expect(wqStore.getById(wouldDispatch.id)?.lastDecision?.scores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ platform: 'codex', balance: 0 }),
        expect.objectContaining({
          platform: 'copilot',
          balance: null,
          reason: expect.stringContaining('hard_stop'),
        }),
      ]),
    );
    expect(wqStore.getById(ownWins.id)?.lastDecision).toMatchObject({
      selectedPlatform: 'claude',
      reasonCode: 'route_selected',
    });
    expect(wqStore.getById(waiting.id)?.lastDecision).toMatchObject({
      selectedPlatform: null,
      reasonCode: 'no_eligible_route',
    });
    expect(wqStore.getById(blockedByDep.id)?.lastDecision).toBeNull();
    for (const id of ['w-bad', 'w-bad-deps', 'w-bad-null']) {
      expect(wqStore.getById(id)?.lastDecision).toMatchObject({
        selectedPlatform: null,
        reasonCode: 'malformed_item',
      });
    }

    nowMs += DISPATCH_DEFAULTS.tickMs;
    await broker.dispatcher.tickOnce();
    nowMs += DISPATCH_DEFAULTS.tickMs;
    await broker.dispatcher.tickOnce();
    expect(wqStore.getById('w-bad')?.lastDecision?.reasonCode).toBe('internal_error');
    expect(countTasks(broker.store)).toBe(0);

    const auditEvents = broker.store.db
      .prepare("SELECT data FROM events WHERE kind = 'dispatcher.shadow_decision'")
      .all() as { data: string }[];
    expect(auditEvents.length).toBeGreaterThanOrEqual(4);
    const serialized = JSON.stringify(auditEvents);
    for (const forbidden of [BRIEF_SECRET, TITLE_SECRET, 'Bad row', 'Bad brief']) {
      expect(serialized).not.toContain(forbidden);
    }
    for (const row of auditEvents) {
      const parsed = JSON.parse(row.data) as Record<string, unknown>;
      expect(parsed).not.toHaveProperty('reason');
      expect(parsed).not.toHaveProperty('brief');
      expect(parsed).not.toHaveProperty('title');
    }

    await broker.stop();
    cleanup.pop();

    const reopened = new Store(dbFile, { now });
    cleanup.push(() => reopened.close());
    const rLock = new OrchestratorLock(reopened, NOOP_QUEUE, now);
    const rQueue = makeQueue(reopened, rLock, now);
    const reopenedDispatcher = createShadowDispatcher({
      mode: 'shadow',
      store: reopened,
      workQueue: rQueue.wq,
      workQueueStore: rQueue.wqStore,
      taskStore: rQueue.taskStore,
      budget: new Budget(reopened, now),
      now,
    });
    expect(countTasks(reopened)).toBe(0);
    expect(reopenedDispatcher.latestDecision(wouldDispatch.id)).toMatchObject({
      outcome: 'would_dispatch',
      chosenPlatform: 'codex',
      reasonCode: 'route_selected',
    });
    expect(reopenedDispatcher.latestDecision(ownWins.id)).toMatchObject({
      outcome: 'would_dispatch',
      chosenPlatform: 'claude',
      reasonCode: 'route_selected',
    });
    // A decision made before #455 still reads as the hold it was.
    reopened.db
      .prepare(
        `UPDATE work_items
         SET last_decision_json = json_set(last_decision_json, '$.reasonCode', 'own_platform')
         WHERE id = ?`,
      )
      .run(ownWins.id);
    expect(reopenedDispatcher.latestDecision(ownWins.id)).toMatchObject({
      outcome: 'hold_own_platform',
      chosenPlatform: 'claude',
      reasonCode: 'own_platform',
    });
    expect(reopenedDispatcher.latestDecision('w-bad')).toMatchObject({
      outcome: 'error',
      reasonCode: 'internal_error',
    });
  });

  it('feeds TaskUsage history medians and open item estimates into scoreRoutes', async () => {
    const dir = await makeTempDir();
    let nowMs = BASE_TIME;
    const now = () => new Date(nowMs);
    const store = new Store(path.join(dir, 'bus.db'), { now });
    cleanup.push(() => store.close());
    const lock = new OrchestratorLock(store, NOOP_QUEUE, now);
    const caller = seedLock(store, lock, 'claude');
    const { taskStore, budget, wqStore, wq } = makeQueue(store, lock, now);
    const resetsAt = new Date(BASE_TIME + 4 * 60 * 60_000).toISOString();
    addSession(store, 'codex/agent-bus/worker', 'codex');
    addSession(store, 'copilot/agent-bus/worker', 'copilot');

    // Seed 3 observed completed attempts on codex (each using 20 points in 5-hour window).
    for (let i = 0; i < 3; i++) {
      nowMs = BASE_TIME - (60 - i * 10) * 60_000;
      budget.record('codex', 'codex-app-server', [
        { window: '5-hour', usedPercent: i * 20, windowMinutes: 300, resetsAt },
      ]);
      const task = taskStore.insertTask({
        createdBy: caller.session,
        title: `History ${i}`,
        brief: 'Observed run.',
        targetSession: 'codex/agent-bus/worker',
        targetPlatform: 'codex',
        targetProject: 'agent-bus',
        work: { workType: 'bug-fix', workTier: 'standard', issueRef: null, estimate: null },
        approvalExpiresAt: new Date(nowMs + 8 * 60 * 60_000),
      });
      taskStore.decideApproval(task.id, 'approved', ACTOR.nick);
      nowMs += 60_000;
      taskStore.moveTask(task.id, {
        from: 'submitted',
        to: 'working',
        by: 'codex/agent-bus/worker',
        holder: 'codex/agent-bus/worker',
        settings: { model: 'gpt-5', effort: 'medium', source: 'self' },
      });
      nowMs += 60_000;
      taskStore.moveTask(task.id, {
        from: 'working',
        to: 'completed',
        by: 'codex/agent-bus/worker',
        expectedHolder: 'codex/agent-bus/worker',
        statusMessage: 'done',
      });
      nowMs += 60_000;
      budget.record('codex', 'codex-app-server', [
        { window: '5-hour', usedPercent: (i + 1) * 20, windowMinutes: 300, resetsAt },
      ]);
    }

    nowMs = BASE_TIME;
    budget.record('codex', 'codex-app-server', [
      { window: '5-hour', usedPercent: 20, windowMinutes: 300, resetsAt },
    ]);
    budget.record('copilot', 'github-billing', [
      { window: '5-hour', usedPercent: 20, windowMinutes: 300, resetsAt },
    ]);

    const openItem = addWork(wq, caller, 'open-copilot', {
      routes: [
        {
          platform: 'copilot',
          model: 'claude-sonnet',
          effort: 'low',
          estimate: { window: '5-hour', percent: 30 },
        },
      ],
    });
    const openTask = taskStore.insertTask({
      createdBy: caller.session,
      title: 'Open copilot task',
      brief: 'Running.',
      targetSession: null,
      targetPlatform: 'copilot',
      targetProject: 'agent-bus',
      approvalExpiresAt: new Date(BASE_TIME + 8 * 60 * 60_000),
    });
    wq.dispatchTask(openItem.id, { taskId: openTask.id, platform: 'copilot' });

    const candidate = addWork(wq, caller, 'candidate', {
      work: { workType: 'bug-fix', workTier: 'standard' },
      routes: [
        { platform: 'codex', model: 'gpt-5', effort: 'medium' },
        {
          platform: 'copilot',
          model: 'claude-sonnet',
          effort: 'low',
          estimate: { window: '5-hour', percent: 5 },
        },
      ],
    });

    const seededTasks = countTasks(store);
    await createShadowDispatcher({
      mode: 'shadow',
      store,
      workQueue: wq,
      workQueueStore: wqStore,
      taskStore,
      budget,
      now,
    }).tickOnce();

    // codex: balance 0 - history median 20 = -20; copilot: balance 0 - open 30 - estimate 5 = -35.
    const decision = wqStore.getById(candidate.id)?.lastDecision;
    expect(decision?.selectedPlatform).toBe('codex');
    expect(decision?.scores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ platform: 'codex', balance: -20 }),
        expect.objectContaining({ platform: 'copilot', balance: -35 }),
      ]),
    );
    expect(countTasks(store)).toBe(seededTasks);
  });

  it('runs on the configured interval and stops cleanly on broker shutdown', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const dir = await makeTempDir();
    const dbFile = path.join(dir, 'bus.db');
    const broker = await startTestBroker(dir, {
      dbFile,
      dispatchMode: 'shadow',
      dispatchTickMs: DISPATCH_DEFAULTS.tickMs,
    });
    const caller = seedLock(broker.store, broker.service.orchestrator);
    const { wq, wqStore } = makeQueue(
      broker.store,
      broker.service.orchestrator,
      () => new Date(BASE_TIME),
    );
    const item = addWork(wq, caller, 'timer-1');

    expect(countShadowEvents(broker.store)).toBe(0);
    await vi.advanceTimersByTimeAsync(DISPATCH_DEFAULTS.tickMs);
    await vi.waitFor(() => {
      expect(countShadowEvents(broker.store)).toBe(1);
    });
    expect(wqStore.getById(item.id)?.lastDecision).not.toBeNull();

    const tickSpy = vi.spyOn(broker.dispatcher, 'tickOnce');
    await broker.stop();
    cleanup.pop();
    const reopened = new Store(dbFile, { now: () => new Date(BASE_TIME) });
    cleanup.push(() => reopened.close());
    await vi.advanceTimersByTimeAsync(DISPATCH_DEFAULTS.tickMs * 3);
    expect(tickSpy).not.toHaveBeenCalled();
    expect(countShadowEvents(reopened)).toBe(1);
  });

  it('excludes mark_outside shadow items from active route reservations while keeping non-outside reservations intact (#446)', async () => {
    const dir = await makeTempDir();
    const now = () => new Date(BASE_TIME);
    const store = new Store(path.join(dir, 'bus.db'), { now });
    cleanup.push(() => store.close());
    const lock = new OrchestratorLock(store, NOOP_QUEUE, now);
    const caller = seedLock(store, lock, 'claude');
    const { taskStore, budget, wqStore, wq } = makeQueue(store, lock, now);
    // 5-hour window at 20% used, 4h left (80% time left) -> raw balance = 80 - 80 = 0 pp.
    const resetsAt = new Date(BASE_TIME + 4 * 60 * 60_000).toISOString();
    budget.record('codex', 'codex-app-server', [
      { window: '5-hour', usedPercent: 20, windowMinutes: 300, resetsAt },
    ]);
    budget.record('copilot', 'github-billing', [
      { window: '5-hour', usedPercent: 20, windowMinutes: 300, resetsAt },
    ]);

    const dispatcher = createShadowDispatcher({
      mode: 'shadow',
      store,
      workQueue: wq,
      workQueueStore: wqStore,
      taskStore,
      budget,
      now,
    });

    // Item 1: shadow selects codex, then Orchestrator marks it outside_work.
    const outsideItem = addWork(wq, caller, 'outside-item', {
      routes: [
        {
          platform: 'codex',
          model: 'gpt-5',
          effort: 'medium',
          estimate: { window: '5-hour', percent: 25 },
        },
      ],
    });
    await dispatcher.tickOnce();
    expect(wqStore.getById(outsideItem.id)?.lastDecision?.selectedPlatform).toBe('codex');
    wq.updateWork(caller, { id: outsideItem.id, action: 'mark_outside' });
    expect(wqStore.getById(outsideItem.id)).toMatchObject({
      state: 'dispatched',
      reasonCode: 'outside_work',
      outsideWork: true,
    });

    // Item 2: non-outside dispatched item with an open linked task on copilot (reserves 15%).
    const activeItem = addWork(wq, caller, 'active-copilot', {
      routes: [
        {
          platform: 'copilot',
          model: 'claude-sonnet',
          effort: 'low',
          estimate: { window: '5-hour', percent: 15 },
        },
      ],
    });
    const activeTask = taskStore.insertTask({
      createdBy: caller.session,
      title: 'Active copilot task',
      brief: 'Running.',
      targetSession: null,
      targetPlatform: 'copilot',
      targetProject: 'agent-bus',
      approvalExpiresAt: new Date(BASE_TIME + 8 * 60 * 60_000),
    });
    wq.dispatchTask(activeItem.id, { taskId: activeTask.id, platform: 'copilot' });

    // Item 3: subsequent queued item scored against codex and copilot (each 5% estimate).
    const laterItem = addWork(wq, caller, 'later-item', {
      routes: [
        { platform: 'codex', estimate: { window: '5-hour', percent: 5 } },
        { platform: 'copilot', estimate: { window: '5-hour', percent: 5 } },
      ],
    });
    await dispatcher.tickOnce();

    // codex must NOT carry outsideItem's 25% reservation: 0 - 5 = -5 pp.
    // copilot MUST still carry activeItem's 15% reservation: 0 - 15 - 5 = -20 pp.
    const decision = wqStore.getById(laterItem.id)?.lastDecision;
    expect(decision?.selectedPlatform).toBe('codex');
    expect(decision?.scores).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ platform: 'codex', balance: -5 }),
        expect.objectContaining({ platform: 'copilot', balance: -20 }),
      ]),
    );
  });
});
