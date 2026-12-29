import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DISPATCH_DEFAULTS,
  DISPATCH_MODES,
  Dispatcher,
  InMemoryShadowDecisionStore,
  parseDispatchMode,
  type QueuedWorkItem,
  type RouteScoreResult,
  type RouteScorer,
  type ShadowDecision,
  type ShadowDecisionStore,
  type SkippedRouteDecision,
  type WorkQueueReader,
} from '../../src/broker/dispatcher.ts';
import type { Logger } from '../../src/broker/log.ts';

const item = (overrides: Partial<QueuedWorkItem> = {}): QueuedWorkItem => ({
  id: 'wi-1',
  project: 'agent-bus',
  priority: 1,
  creatorPlatform: 'claude',
  routes: [{ platform: 'codex' }, { platform: 'antigravity' }],
  ...overrides,
});

const score = (overrides: Partial<RouteScoreResult> = {}): RouteScoreResult => ({
  ranked: [{ platform: 'codex', model: 'gpt-5', effort: 'medium', score: 42 }],
  skipped: [],
  ...overrides,
});

const queueOf = (items: readonly unknown[]): WorkQueueReader => ({
  listEligible: () => items as readonly QueuedWorkItem[],
});

const scorerOf = (
  fn: (it: QueuedWorkItem) => RouteScoreResult | Promise<RouteScoreResult>,
): RouteScorer => ({ score: fn });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => (resolve = res));
  return { promise, resolve };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('parseDispatchMode', () => {
  it('defaults to off and accepts only off, shadow and on', () => {
    const warn = vi.fn();
    expect(DISPATCH_MODES).toEqual(['off', 'shadow', 'on']);
    expect([undefined, '', '   '].map((v) => parseDispatchMode(v, warn))).toEqual([
      'off',
      'off',
      'off',
    ]);
    expect(
      ['off', 'OFF', ' off ', 'shadow', 'Shadow', ' SHADOW ', 'on', ' On '].map((v) =>
        parseDispatchMode(v, warn),
      ),
    ).toEqual(['off', 'off', 'off', 'shadow', 'shadow', 'shadow', 'on', 'on']);
    expect(warn).not.toHaveBeenCalled();
  });

  it('fails closed to off without echoing invalid values', () => {
    const warn = vi.fn();
    for (const bad of ['yes', 'live', 'true', '1', 'abk_secret_sentinel']) {
      expect(parseDispatchMode(bad, warn)).toBe('off');
    }
    expect(warn).toHaveBeenCalledTimes(5);
    expect(String(warn.mock.calls[4]?.[0])).not.toContain('abk_secret_sentinel');
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(parseDispatchMode('live')).toBe('off');
    expect(spy).toHaveBeenCalledTimes(1);
  });
});

describe('Dispatcher config and off mode', () => {
  it('rejects invalid tickMs and maxConsecutiveErrors and does nothing in off mode', async () => {
    vi.useFakeTimers();
    const listEligible = vi.fn(() => [item()]);
    const scoreFn = vi.fn(() => score());
    const record = vi.fn();
    const store = new InMemoryShadowDecisionStore();
    const base = { mode: 'shadow' as const, queue: queueOf([]), scorer: scorerOf(scoreFn), store };
    expect(() => new Dispatcher({ ...base, tickMs: 0 })).toThrow(RangeError);
    expect(() => new Dispatcher({ ...base, tickMs: Number.NaN })).toThrow(RangeError);
    expect(() => new Dispatcher({ ...base, maxConsecutiveErrors: 1.5 })).toThrow(RangeError);

    const mockStore: ShadowDecisionStore = {
      record,
      listAll: () => [],
      listForItem: () => [],
      latestForItem: () => undefined,
    };
    const off = new Dispatcher({
      mode: 'off',
      queue: { listEligible },
      scorer: { score: scoreFn },
      store: mockStore,
    });
    expect(await off.tickOnce()).toMatchObject({ ran: false, mode: 'off', evaluated: 0 });
    off.start();
    await vi.advanceTimersByTimeAsync(DISPATCH_DEFAULTS.tickMs * 3);
    off.stop();
    expect(listEligible).not.toHaveBeenCalled();
    expect(scoreFn).not.toHaveBeenCalled();
    expect(record).not.toHaveBeenCalled();
  });
});

describe('Dispatcher shadow decisions and restart continuity', () => {
  it('never calls task-creation side effects and records decision, wait, and an own-platform winner', async () => {
    const createTask = vi.fn();
    const approveTask = vi.fn();
    const spawnWorker = vi.fn();
    const store = new InMemoryShadowDecisionStore();
    const skipped = [
      { platform: 'claude' as const, reasonCode: 'hard_stop', reason: 'Window at 96%' },
    ];
    const dispatcher = new Dispatcher({
      mode: 'shadow',
      queue: {
        listEligible: () => [
          item({ id: ' wi-1 ' }),
          item({ id: 'wi-wait' }),
          item({ id: 'wi-own', creatorPlatform: 'claude' }),
        ],
        createTask,
        approveTask,
        spawnWorker,
      } as WorkQueueReader,
      scorer: {
        score: (it: QueuedWorkItem) => {
          if (it.id === 'wi-wait') {
            return { ranked: [], skipped, earliestResetAt: '2026-12-28T00:00:00.000Z' };
          }
          if (it.id === 'wi-own') {
            return score({ ranked: [{ platform: 'claude' }, { platform: 'codex' }] });
          }
          return score({
            ranked: [
              { platform: 'codex', model: 'gpt-5', effort: 'high', score: 65 },
              { platform: 'antigravity', score: 30 },
              { platform: 'codex' },
              { platform: 'copilot', score: 5 },
            ],
            skipped,
          });
        },
        createTask,
        approveTask,
        spawnWorker,
      } as RouteScorer,
      store,
      now: () => new Date('2026-12-27T12:00:00.000Z'),
    });

    expect(await dispatcher.tickOnce()).toEqual({
      ran: true,
      mode: 'shadow',
      evaluated: 3,
      recorded: 3,
      errors: 0,
      skippedOverlap: false,
    });
    expect(createTask).not.toHaveBeenCalled();
    expect(approveTask).not.toHaveBeenCalled();
    expect(spawnWorker).not.toHaveBeenCalled();
    expect(dispatcher.latestDecision('wi-1')).toMatchObject({
      outcome: 'would_dispatch',
      chosenPlatform: 'codex',
      chosenModel: 'gpt-5',
      chosenEffort: 'high',
      fallbackOrder: ['antigravity', 'copilot'],
      skipped,
      reasonCode: 'route_selected',
      decidedAt: '2026-12-27T12:00:00.000Z',
    });
    expect(store.latestForItem('wi-wait')).toMatchObject({
      outcome: 'wait',
      chosenPlatform: null,
      fallbackOrder: [],
      reasonCode: 'no_eligible_route',
      earliestResetAt: '2026-12-28T00:00:00.000Z',
    });
    expect(store.latestForItem('wi-own')).toMatchObject({
      outcome: 'would_dispatch',
      chosenPlatform: 'claude',
      fallbackOrder: ['codex'],
      reasonCode: 'route_selected',
    });
  });

  it('freezes snapshots and preserves decisions across Dispatcher restarts', async () => {
    const store = new InMemoryShadowDecisionStore();
    const skipped: SkippedRouteDecision[] = [
      { platform: 'copilot', reasonCode: 'hard_stop', reason: 'Full' },
    ];
    let nowMs = Date.parse('2026-12-27T12:00:00.000Z');
    const first = new Dispatcher({
      mode: 'shadow',
      queue: queueOf([item({ id: 'wi-p' })]),
      scorer: scorerOf(() => score({ skipped })),
      store,
      now: () => new Date(nowMs),
    });
    await first.tickOnce();
    skipped.push({ platform: 'claude', reasonCode: 'queue_full', reason: 'Mutated' });
    first.stop();

    nowMs += DISPATCH_DEFAULTS.tickMs;
    const second = new Dispatcher({
      mode: 'shadow',
      queue: queueOf([item({ id: 'wi-p' }), item({ id: 'wi-n' })]),
      scorer: scorerOf((it) =>
        score({ ranked: [{ platform: it.id === 'wi-n' ? 'antigravity' : 'codex' }] }),
      ),
      store,
      now: () => new Date(nowMs),
    });
    await second.tickOnce();

    const all = second.listDecisions();
    expect(Object.isFrozen(all)).toBe(true);
    expect(Object.isFrozen(all[0]?.skipped)).toBe(true);
    expect(all[0]?.skipped).toHaveLength(1);
    expect(store.listForItem('wi-p').map((d) => d.decidedAt)).toEqual([
      '2026-12-27T12:00:00.000Z',
      '2026-12-27T12:00:30.000Z',
    ]);
    expect(second.latestDecision('wi-n')?.chosenPlatform).toBe('antigravity');
  });
});

describe('Dispatcher error isolation', () => {
  it('isolates malformed items and throwing scorers and escalates after 3 errors', async () => {
    const store = new InMemoryShadowDecisionStore();
    const log = vi.fn<Logger>();
    let fail = true;
    const badItems: unknown[] = [
      null,
      { id: 'wi-bad', project: 'agent-bus', priority: 1, routes: [] },
      item({ id: 'wi-bad-score' }),
      item({ id: 'wi-throws' }),
      item({ id: 'wi-good' }),
    ];
    const dispatcher = new Dispatcher({
      mode: 'shadow',
      queue: queueOf(badItems),
      scorer: scorerOf((it) => {
        if (it.id === 'wi-throws' && fail) throw new Error(`boom\n\t${'x'.repeat(300)}`);
        if (it.id === 'wi-bad-score') {
          return { ranked: [{ platform: 'bogus' as never }], skipped: [] };
        }
        return score();
      }),
      store,
      log,
    });

    expect(await dispatcher.tickOnce()).toMatchObject({ evaluated: 5, recorded: 5, errors: 4 });
    expect(store.latestForItem('unknown')).toMatchObject({ reasonCode: 'malformed_item' });
    expect(store.latestForItem('wi-bad')).toMatchObject({ reasonCode: 'malformed_item' });
    expect(store.latestForItem('wi-bad-score')).toMatchObject({ reasonCode: 'evaluation_error' });
    expect(store.latestForItem('wi-good')).toMatchObject({ outcome: 'would_dispatch' });
    const thrown = store.latestForItem('wi-throws');
    expect(thrown?.reason).not.toMatch(/[\n\t]/);
    expect(thrown?.reason.length).toBeLessThanOrEqual(240);

    await dispatcher.tickOnce();
    await dispatcher.tickOnce();
    expect(store.listForItem('wi-throws').map((d) => [d.reasonCode, d.consecutiveErrors])).toEqual([
      ['evaluation_error', 1],
      ['evaluation_error', 2],
      ['internal_error', 3],
    ]);
    fail = false;
    await dispatcher.tickOnce();
    expect(store.latestForItem('wi-throws')).toMatchObject({
      outcome: 'would_dispatch',
      consecutiveErrors: 0,
    });
    expect(log).toHaveBeenCalled();
  });

  it('survives queue read errors and per-item store write errors', async () => {
    const badQueue = new Dispatcher({
      mode: 'shadow',
      queue: {
        listEligible: () => {
          throw new Error('queue down');
        },
      },
      scorer: scorerOf(() => score()),
      store: new InMemoryShadowDecisionStore(),
    });
    expect(await badQueue.tickOnce()).toMatchObject({ ran: true, evaluated: 0, errors: 1 });

    const recorded: ShadowDecision[] = [];
    const flakyStore: ShadowDecisionStore = {
      record(d) {
        if (d.itemId === 'wi-1') throw new Error('disk full');
        recorded.push(d);
      },
      listAll: () => recorded,
      listForItem: (id) => recorded.filter((d) => d.itemId === id),
      latestForItem: (id) => recorded.filter((d) => d.itemId === id).at(-1),
    };
    const badStore = new Dispatcher({
      mode: 'shadow',
      queue: queueOf([item({ id: 'wi-1' }), item({ id: 'wi-2' })]),
      scorer: scorerOf(() => score()),
      store: flakyStore,
    });
    expect(await badStore.tickOnce()).toMatchObject({ evaluated: 2, recorded: 1, errors: 1 });
    expect(recorded.map((d) => d.itemId)).toEqual(['wi-2']);
  });
});

describe('Dispatcher timer lifecycle and overlap guard', () => {
  it('runs on a 30s interval, guards overlaps, and stops cleanly mid-tick', async () => {
    vi.useFakeTimers();
    const slow = deferred<RouteScoreResult>();
    const listEligible = vi.fn(() => [item({ id: 'wi-slow' })]);
    const scoreFn = vi.fn(() => slow.promise);
    const store = new InMemoryShadowDecisionStore();
    const dispatcher = new Dispatcher({
      mode: 'shadow',
      queue: { listEligible },
      scorer: { score: scoreFn },
      store,
    });

    dispatcher.start();
    dispatcher.start();
    await Promise.resolve();
    expect(listEligible).toHaveBeenCalledTimes(1);
    expect(await dispatcher.tickOnce()).toMatchObject({ ran: false, skippedOverlap: true });
    await vi.advanceTimersByTimeAsync(DISPATCH_DEFAULTS.tickMs * 2);
    expect(listEligible).toHaveBeenCalledTimes(1);
    slow.resolve(score());
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(DISPATCH_DEFAULTS.tickMs);
    expect(listEligible).toHaveBeenCalledTimes(2);
    dispatcher.stop();
    dispatcher.stop();
    await vi.advanceTimersByTimeAsync(DISPATCH_DEFAULTS.tickMs * 3);
    expect(listEligible).toHaveBeenCalledTimes(2);
    expect(store.listForItem('wi-slow')).toHaveLength(2);

    const mid = deferred<RouteScoreResult>();
    const midStore = new InMemoryShadowDecisionStore();
    const midScore = vi.fn((it: QueuedWorkItem) => (it.id === 'wi-1' ? mid.promise : score()));
    const midDispatcher = new Dispatcher({
      mode: 'shadow',
      queue: queueOf([item({ id: 'wi-1' }), item({ id: 'wi-2' })]),
      scorer: { score: midScore },
      store: midStore,
    });
    const pending = midDispatcher.tickOnce();
    await Promise.resolve();
    midDispatcher.stop();
    mid.resolve(score());
    expect((await pending).evaluated).toBe(0);
    expect(midStore.listAll()).toHaveLength(0);
    expect(midScore).toHaveBeenCalledTimes(1);
  });
});
