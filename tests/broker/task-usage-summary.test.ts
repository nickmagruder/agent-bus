import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Budget } from '../../src/broker/budget.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskAttempts, type TaskAttempt } from '../../src/broker/task-attempts.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import {
  MAX_ATTEMPTS,
  summarizeTaskUsage,
  TaskUsage,
  type AttemptUsage,
  type WindowUsage,
} from '../../src/broker/task-usage.ts';
import type { TokenUsage } from '../../src/broker/task-attribution.ts';
import type { TaskWork, TokenTotals } from '../../src/shared/task-usage.ts';

const NO_WORK: TaskWork = { workType: null, workTier: null, issueRef: null, estimate: null };

function item(
  attempt: Partial<TaskAttempt> = {},
  work: Partial<TaskWork> = {},
  windows: WindowUsage[] = [],
  tokens: TokenUsage = { status: 'unknown', reason: 'no_before' },
): AttemptUsage {
  return {
    attempt: {
      taskId: 't-1',
      attempt: 1,
      sessionId: 'codex/clankers/aaaa',
      platform: 'codex',
      model: 'gpt-6',
      effort: 'high',
      settingsSource: 'self',
      startedAt: '2026-11-22T20:00:00.000Z',
      endedAt: '2026-11-22T20:30:00.000Z',
      outcome: 'completed',
      ...attempt,
    },
    work: { ...NO_WORK, ...work },
    windows,
    tokens,
  };
}

/** Tokens of one model: 1 read from the cache per 1 of input. */
const spent = (input: number, output = 0, cacheWrite = 0): TokenTotals => ({
  model: 'gpt-6',
  effort: 'high',
  input,
  output,
  cacheRead: input,
  cacheWrite,
  reasoning: output,
});

const observed = (percentPoints: number, window = '5-hour'): WindowUsage => ({
  window,
  status: 'observed',
  percentPoints,
  selfReported: false,
});
const shared = (totalPercentPoints: number): WindowUsage => ({
  window: '5-hour',
  status: 'shared',
  totalPercentPoints,
  selfReported: false,
  otherTasks: 1,
  otherSessions: 0,
});
const unknown = (window: string | null = '5-hour'): WindowUsage => ({
  window,
  status: 'unknown',
  reason: 'no_before',
});
const used = (...points: number[]) => points.map((p) => item({}, {}, [observed(p)]));

describe('summarizeTaskUsage (#273)', () => {
  it('an empty list gives an empty list', () => {
    expect(summarizeTaskUsage([])).toEqual([]);
  });

  it('groups by platform, model, effort, type and tier', () => {
    const work = { workType: 'tests', workTier: 'hard' } as const;
    const groups = summarizeTaskUsage([
      item({ platform: 'claude' }, work),
      item({ model: 'gpt-7' }, work),
      item({ effort: 'low' }, work),
      item({}, { ...work, workType: 'research' }),
      item({}, { ...work, workTier: 'trivial' }),
      item({}, work),
      item({}, work),
    ]);
    expect(groups).toHaveLength(6);
    expect(groups[0]).toMatchObject({
      platform: 'codex',
      model: 'gpt-6',
      effort: 'high',
      workType: 'tests',
      tier: 'hard',
      attempts: 2,
    });
    expect(groups.slice(1).map((g) => g.attempts)).toEqual([1, 1, 1, 1, 1]);
  });

  it('shows a missing model, effort, type and tier as unknown', () => {
    expect(summarizeTaskUsage([item({ model: null, effort: null })])).toMatchObject([
      { model: 'unknown', effort: 'unknown', workType: 'unknown', tier: 'unknown' },
    ]);
  });

  it('counts outcomes and open attempts, and times only the ended ones', () => {
    const [group] = summarizeTaskUsage([
      item({ endedAt: '2026-11-22T20:10:00.000Z' }),
      item({ endedAt: '2026-11-22T20:20:00.000Z', outcome: 'failed' }),
      item({ endedAt: '2026-11-22T20:50:00.000Z', outcome: 'released' }),
      item({ endedAt: null, outcome: null }),
    ]);
    expect(group).toMatchObject({
      attempts: 4,
      open: 1,
      outcomes: { completed: 1, failed: 1, canceled: 0, released: 1 },
      medianMinutes: 20,
    });
    expect(
      summarizeTaskUsage([item({ endedAt: null, outcome: null })])[0]?.medianMinutes,
    ).toBeNull();
  });

  it('counts attempts above 1 as retries', () => {
    const [group] = summarizeTaskUsage([item(), item({ attempt: 2 }), item({ attempt: 3 })]);
    expect(group).toMatchObject({ attempts: 3, retries: 2 });
  });

  it('medians use observed attempts only', () => {
    const [group] = summarizeTaskUsage([...used(4, 6, 20), item({}, {}, [shared(50)])]);
    expect(group?.windows).toEqual([
      { window: '5-hour', observed: 3, shared: 1, unknown: 0, medianPoints: 6, maxPoints: 20 },
    ]);
  });

  it('fewer than 3 observed gives a null median', () => {
    expect(summarizeTaskUsage(used(4, 6))[0]?.windows).toEqual([
      { window: '5-hour', observed: 2, shared: 0, unknown: 0, medianPoints: null, maxPoints: 6 },
    ]);
  });

  it('an even count takes the mean of the middle two', () => {
    expect(summarizeTaskUsage(used(20, 4, 8, 6))[0]?.windows[0]?.medianPoints).toBe(7);
  });

  it('never turns unknown into 0, and counts an attempt with no reading at all', () => {
    const [group] = summarizeTaskUsage([item({}, {}, [unknown()]), item({}, {}, [unknown(null)])]);
    const none = { observed: 0, shared: 0, unknown: 1, medianPoints: null, maxPoints: null };
    expect(group?.windows).toEqual([
      { window: '5-hour', ...none },
      { window: 'unknown', ...none },
    ]);
  });

  it('compares estimates only where the same window was observed', () => {
    const estimate = (percent: number, window = '5-hour') => ({ estimate: { window, percent } });
    const compared = [
      item({}, estimate(5), [observed(4), observed(1, 'weekly')]),
      item({}, estimate(10), [observed(6)]),
    ];
    const notCompared = [
      item({}, estimate(90), [unknown()]),
      item({}, estimate(90), [shared(50)]),
      item({}, estimate(90, 'weekly'), [observed(2)]),
      item({}, {}, [observed(2)]),
    ];
    expect(summarizeTaskUsage([...compared, ...notCompared])[0]?.estimates).toEqual([
      { window: '5-hour', compared: 2, medianEstimate: null, medianActual: null },
    ]);
    const third = item({}, estimate(30), [observed(20)]);
    expect(summarizeTaskUsage([...compared, ...notCompared, third])[0]?.estimates).toEqual([
      { window: '5-hour', compared: 3, medianEstimate: 10, medianActual: 6 },
    ]);
  });
});

const CODEX = 'codex/clankers/aaaa';
const OTHER = 'codex/clankers/bbbb';
const TITLE = 'Implement the secret plan';
const ISSUE = 'nickmagruder/agent-bus#359';

describe('tokens in summarizeTaskUsage (#360)', () => {
  const counted = (totals: TokenTotals[], tokens?: number) =>
    item({}, tokens === undefined ? {} : { estimate: { tokens } }, [], {
      status: 'observed',
      totals,
    });

  it("a group's median needs 3 observed attempts", () => {
    const two = [counted([spent(10, 4)]), counted([spent(20, 5), spent(10, 1, 6)])];
    const rest = [item({}, {}, [], { status: 'shared', totals: [spent(9000)] }), item()];
    expect(summarizeTaskUsage([...two, ...rest])[0]?.medianTokens).toBeNull();
    expect(summarizeTaskUsage([...two, ...rest, counted([spent(50, 9)])])[0]).toMatchObject({
      medianTokens: { input: 30, output: 6, cacheRead: 30, cacheWrite: 0, reasoning: 6 },
    });
  });

  it('compares a token estimate with input, output and cache writes', () => {
    const [group] = summarizeTaskUsage([
      counted([spent(100, 20, 3)], 100),
      counted([spent(200), spent(50)], 300),
      counted([spent(900)], 500),
      counted([spent(7)]),
      item({}, { estimate: { tokens: 1 } }, [], { status: 'shared', totals: [spent(1)] }),
      item({}, { estimate: { window: '5-hour', percent: 5 } }),
    ]);
    expect(group?.tokenEstimate).toEqual({ compared: 3, medianEstimate: 300, medianActual: 250 });
    expect(group?.estimates).toEqual([]);
    expect(summarizeTaskUsage([counted([spent(5)], 5)])[0]?.tokenEstimate).toEqual({
      compared: 1,
      medianEstimate: null,
      medianActual: null,
    });
  });
});

describe('TaskUsage.recent (#273)', () => {
  let store: Store;
  let tasks: TaskStore;
  let usage: TaskUsage;
  let now: Date;

  beforeEach(() => {
    now = new Date('2026-11-20T18:00:00Z');
    store = new Store(':memory:', { now: () => now });
    tasks = new TaskStore(store, () => now);
    const attempts = new TaskAttempts(store);
    const budget = new Budget(store, () => now);
    usage = new TaskUsage({ store, budget, attempts, tasks, now: () => now });
    for (const id of [CODEX, OTHER]) {
      store.insertSession({
        id,
        platform: 'codex',
        project: 'clankers',
        branch: 'main',
        purpose: null,
        channel: 'proj-clankers',
      });
    }
  });

  afterEach(() => store.close());

  const at = (time: string) => (now = new Date(time));

  function newTask(): string {
    const { id } = tasks.insertTask({
      createdBy: OTHER,
      title: TITLE,
      brief: 'Plan in docs/plan.md.',
      targetSession: null,
      targetPlatform: 'codex',
      targetProject: 'clankers',
      approvalExpiresAt: new Date('2027-01-01T00:00:00Z'),
      model: 'opus',
      work: { ...NO_WORK, workType: 'tests', issueRef: ISSUE },
    });
    tasks.decideApproval(id, 'approved', ACTOR.nick);
    return id;
  }

  function claim(id: string, holder: string): void {
    expect(
      tasks.moveTask(id, { from: 'submitted', to: 'working', by: holder, holder }),
    ).toBeDefined();
  }

  function finish(id: string, holder: string): void {
    const move = { from: 'working', to: 'completed', by: holder, expectedHolder: holder } as const;
    expect(tasks.moveTask(id, move)).toBeDefined();
  }

  function read(usedPercent: number): void {
    const windows = [{ window: '5-hour', usedPercent, resetsAt: '2026-11-22T23:00:00.000Z' }];
    store.appendEvent({
      kind: 'budget.reading',
      platform: 'codex',
      sessionId: null,
      data: { source: 'codex-app-server', windows },
    });
  }

  /** A 20:05-20:30 attempt by CODEX, seen from 24 hours after 20:00: it all falls after the cutoff. */
  function runAfterCutoff(during?: () => void): string {
    const id = newTask();
    at('2026-11-22T20:03:00Z');
    read(10);
    at('2026-11-22T20:05:00Z');
    claim(id, CODEX);
    at('2026-11-22T20:20:00Z');
    during?.();
    at('2026-11-22T20:30:00Z');
    finish(id, CODEX);
    at('2026-11-22T20:31:00Z');
    read(22);
    at('2026-11-23T20:00:00Z');
    return id;
  }

  const windowsOf = (id: string) =>
    usage.recent({ days: 1 }).items.find((i) => i.attempt.taskId === id)?.windows;

  it('gives each attempt with its work and windows, newest first', () => {
    const first = runAfterCutoff();
    const second = newTask();
    claim(second, CODEX);
    const { items, truncated } = usage.recent({ days: 1 });
    expect(items.map((i) => i.attempt.taskId)).toEqual([second, first]);
    expect(items[1]).toMatchObject({
      work: { workType: 'tests', issueRef: ISSUE },
      windows: [{ window: '5-hour', status: 'observed', percentPoints: 12 }],
    });
    expect(truncated).toBe(false);
  });

  /** The session's running total, as its hook sends it. */
  function countTokens(sessionId: string, input: number): void {
    const data = { totals: [spent(input)] };
    store.appendEvent({ kind: 'session.tokens', platform: 'codex', sessionId, data });
  }

  const tokensOf = (id: string) =>
    usage.recent({ days: 1 }).items.find((i) => i.attempt.taskId === id)?.tokens;

  it("another session's work doesn't make its tokens shared", () => {
    at('2026-11-22T12:00:00Z');
    countTokens(CODEX, 5000);
    const other = newTask();
    claim(other, OTHER);
    const id = runAfterCutoff(() => countTokens(OTHER, 90_000));
    countTokens(CODEX, 7000);
    expect(windowsOf(id)).toMatchObject([{ status: 'shared' }]);
    expect(tokensOf(id)).toEqual({ status: 'observed', totals: [spent(2000)] });
    expect(tokensOf(other)).toEqual({ status: 'unknown', reason: 'open' });
  });

  it('two attempts at one task by the same session share their tokens', () => {
    at('2026-11-22T20:00:00Z');
    countTokens(CODEX, 5000);
    const id = newTask();
    claim(id, CODEX);
    const release = { from: 'working', to: 'submitted', by: CODEX, expectedHolder: CODEX } as const;
    expect(tasks.moveTask(id, release)).toBeDefined();
    at('2026-11-22T20:10:00Z');
    claim(id, CODEX);
    at('2026-11-22T20:20:00Z');
    finish(id, CODEX);
    countTokens(CODEX, 7000);
    expect(usage.recent({ days: 5 }).items.map((i) => i.tokens)).toEqual([
      { status: 'shared', totals: [spent(2000)] },
      { status: 'shared', totals: [spent(2000)] },
    ]);
  });

  it('leaves out attempts that ended before the range, and other platforms', () => {
    runAfterCutoff();
    expect(usage.recent({ days: 1, platform: 'codex' }).items).toHaveLength(1);
    expect(usage.recent({ days: 1, platform: 'claude' }).items).toEqual([]);
    at('2026-11-23T20:31:00Z');
    expect(usage.recent({ days: 1 }).items).toEqual([]);
  });

  it.each(['open', 'ended inside the range'])(
    'an attempt that began before the cutoff still marks others shared: %s',
    (state) => {
      const other = newTask();
      at('2026-11-22T19:00:00Z');
      claim(other, OTHER);
      const id = runAfterCutoff(state === 'open' ? undefined : () => finish(other, OTHER));
      expect(windowsOf(id)).toMatchObject([
        { status: 'shared', totalPercentPoints: 12, otherTasks: 1 },
      ]);
    },
  );

  it('a mid-turn hook event before the cutoff still marks others shared', () => {
    at('2026-11-22T19:00:00Z');
    store.appendEvent({
      kind: 'hook',
      platform: 'codex',
      sessionId: OTHER,
      data: { event: 'UserPromptSubmit', action: 'none' },
    });
    expect(windowsOf(runAfterCutoff())).toMatchObject([{ status: 'shared', otherSessions: 1 }]);
  });

  it('a turn begun after the clock stepped back still marks others shared', () => {
    const hook = (time: string, event: string) => {
      at(time);
      const data = { event, action: 'none' };
      store.appendEvent({ kind: 'hook', platform: 'codex', sessionId: OTHER, data });
    };
    hook('2026-11-22T20:00:00Z', 'Stop');
    hook('2026-11-22T19:59:52Z', 'UserPromptSubmit');
    expect(windowsOf(runAfterCutoff())).toMatchObject([{ status: 'shared', otherSessions: 1 }]);
  });

  it('recent stops at 200 attempts and says so', () => {
    for (let i = 0; i < MAX_ATTEMPTS; i += 1) claim(newTask(), CODEX);
    expect(usage.recent({ days: 1 })).toMatchObject({ truncated: false });
    claim(newTask(), CODEX);
    const { items, truncated } = usage.recent({ days: 1 });
    expect(items).toHaveLength(200);
    expect(truncated).toBe(true);
  });

  it('never uses the requested model', () => {
    runAfterCutoff();
    expect(summarizeTaskUsage(usage.recent({ days: 1 }).items)[0]?.model).toBe('unknown');
  });

  it('groups carry no task ID, title, session or issue', () => {
    const id = runAfterCutoff();
    const groups = summarizeTaskUsage(usage.recent({ days: 1 }).items);
    expect(groups).toHaveLength(1);
    for (const value of [id, TITLE, CODEX, OTHER, ISSUE]) {
      expect(JSON.stringify(groups)).not.toContain(value);
    }
  });
});
