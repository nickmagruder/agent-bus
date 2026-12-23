import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Budget, type BudgetWindow } from '../../src/broker/budget.ts';
import { BudgetPoller } from '../../src/broker/budget-poller.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskAttempts } from '../../src/broker/task-attempts.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import { TaskUsage, type WindowUsage } from '../../src/broker/task-usage.ts';

let store: Store;
let budget: Budget;
let tasks: TaskStore;
let attempts: TaskAttempts;
let usage: TaskUsage;
let now: Date;

const CODEX = 'codex/clankers/aaaa';
const OTHER = 'codex/clankers/bbbb';
const CLAUDE = 'claude/clankers/cccc';

beforeEach(() => {
  now = new Date('2026-11-22T18:00:00Z');
  store = new Store(':memory:', { now: () => now });
  tasks = new TaskStore(store, () => now);
  attempts = new TaskAttempts(store);
  budget = new Budget(store, () => now);
  usage = new TaskUsage({ store, budget, attempts, now: () => now });
  for (const id of [CODEX, OTHER, CLAUDE]) {
    store.insertSession({
      id,
      platform: id === CLAUDE ? 'claude' : 'codex',
      project: 'clankers',
      branch: 'main',
      purpose: null,
      channel: 'proj-clankers',
    });
  }
});

afterEach(() => store.close());

type Step = [clock: string, step: () => void];

/** Runs each step at its time, in time order: the audit log is append-only. */
function timeline(...steps: Step[]): void {
  for (const [clock, step] of steps.sort(([a], [b]) => a.localeCompare(b))) {
    now = new Date(`2026-11-22T${clock}:00Z`);
    step();
  }
}

/** The polled reading, which no session reported. */
function read(usedPercent: number, sessionId: string | null = null): () => void {
  return () => {
    const windows = [{ window: '5-hour', usedPercent, resetsAt: '2026-11-22T23:00:00.000Z' }];
    store.appendEvent({
      kind: 'budget.reading',
      platform: 'codex',
      sessionId,
      data: { source: 'codex-app-server', windows },
    });
  };
}

function event(kind: string, sessionId: string, data: Record<string, unknown> = {}): () => void {
  return () =>
    store.appendEvent({
      kind,
      platform: sessionId === CLAUDE ? 'claude' : 'codex',
      sessionId,
      data,
    });
}

const hook = (name: string, sessionId = OTHER, data: Record<string, unknown> = {}) =>
  event('hook', sessionId, { event: name, action: 'none', ...data });

function newTask(): string {
  const { id } = tasks.insertTask({
    createdBy: CLAUDE,
    title: 'Implement the plan',
    brief: 'Plan in docs/plan.md; open a PR.',
    targetSession: null,
    targetPlatform: 'codex',
    targetProject: 'clankers',
    approvalExpiresAt: new Date('2026-11-23T04:00:00Z'),
  });
  tasks.decideApproval(id, 'approved', ACTOR.nick);
  return id;
}

const claim = (id: string, holder: string) => () => {
  expect(
    tasks.moveTask(id, { from: 'submitted', to: 'working', by: holder, holder }),
  ).toBeDefined();
};
const finish = (id: string, holder: string) => () => {
  const move = { from: 'working', to: 'completed', by: holder, expectedHolder: holder } as const;
  expect(tasks.moveTask(id, move)).toBeDefined();
};

function worker(sessionId: string, state: string, startedAt: string, endedAt: string | null) {
  const taskId = newTask();
  store.db
    .prepare(
      `INSERT INTO worker_runs (id, task_id, session_id, platform, mode, repo_root, worktree_path,
         state, started_at, ended_at)
       VALUES (?, ?, ?, 'codex', 'workspace_edit', 'repo', 'worktree', ?, ?, ?)`,
    )
    .run(`run-${taskId}`, taskId, sessionId, state, startedAt, endedAt);
}

/** What a 20:00-20:30 attempt by CODEX used, 10% to 22%, with `steps` going on around it. */
function usedWith(...steps: Step[]): WindowUsage[] {
  const id = newTask();
  timeline(
    ['19:55', read(10)],
    ['20:00', claim(id, CODEX)],
    ['20:30', finish(id, CODEX)],
    ['20:31', read(22)],
    ...steps,
  );
  now = new Date('2026-11-22T22:00:00Z');
  const attempt = attempts.since(new Date(0), 100).find((a) => a.taskId === id);
  if (!attempt) throw new Error('no attempt');
  return usage.windowsFor(attempt);
}

const OBSERVED = [{ window: '5-hour', status: 'observed', percentPoints: 12, selfReported: false }];
const shared = (otherTasks: number, otherSessions: number) => [
  {
    window: '5-hour',
    status: 'shared',
    totalPercentPoints: 12,
    selfReported: false,
    otherTasks,
    otherSessions,
  },
];

describe("a task attempt's quota use (#273)", () => {
  it('is observed when nothing else ran', () => {
    expect(usedWith()).toEqual(OBSERVED);
  });

  it("ignores its own session's events and other platforms", () => {
    expect(
      usedWith(
        ['19:50', hook('UserPromptSubmit', CODEX)],
        ['20:10', hook('PostToolUse', CODEX)],
        ['20:11', event('session.used', CODEX)],
        ['20:12', hook('UserPromptSubmit', CLAUDE)],
      ),
    ).toEqual(OBSERVED);
  });

  it.each([
    ['during it', '20:10', '20:20'],
    ['between the before reading and its start', '19:56', '19:58'],
    ['across the before reading', '19:00', '19:56'],
  ])('is shared, never split, with another attempt %s', (_when, from, to) => {
    const other = newTask();
    expect(usedWith([from, claim(other, OTHER)], [to, finish(other, OTHER)])).toEqual(shared(1, 0));
  });

  it('is shared when its own session held another task', () => {
    const other = newTask();
    expect(usedWith(['20:10', claim(other, CODEX)], ['20:20', finish(other, CODEX)])).toEqual(
      shared(1, 0),
    );
  });

  it("isn't shared with an attempt that ended before the first reading", () => {
    const other = newTask();
    const steps: Step[] = [
      ['19:00', claim(other, OTHER)],
      ['19:50', finish(other, OTHER)],
    ];
    expect(usedWith(...steps)).toEqual(OBSERVED);
  });

  it("doesn't count another task's holder again as a session", () => {
    const other = newTask();
    const steps: Step[] = [
      ['20:10', claim(other, OTHER)],
      ['20:11', hook('PostToolUse')],
      ['20:20', finish(other, OTHER)],
    ];
    expect(usedWith(...steps)).toEqual(shared(1, 0));
  });

  it.each([
    ['a hook event', hook('PostToolUse')],
    ['a tool call', event('session.used', OTHER)],
    ['a quota report', read(15, OTHER)],
    ["a subagent's compaction", event('hook.subagent_start', OTHER)],
  ])('is shared with a session seen between the readings by %s', (_what, step) => {
    expect(usedWith(['20:10', step])).toEqual(shared(0, 1));
  });

  it.each([
    ['an unfinished turn', hook('UserPromptSubmit'), true],
    ['a blocked Stop', hook('Stop', OTHER, { action: 'blocked' }), true],
    ['a compaction', hook('SessionStart', OTHER, { source: 'compact' }), true],
    ["a subagent's Stop", hook('Stop', OTHER, { subagent: true }), true],
    ["a subagent's compaction", event('hook.subagent_start', OTHER), true],
    ['a Stop', hook('Stop'), false],
    ['a SessionEnd', hook('SessionEnd'), false],
    ['a SessionStart', hook('SessionStart', OTHER, { source: 'startup' }), false],
  ])('looks at what a session did last before the readings: %s', (_what, step, isShared) => {
    expect(usedWith(['18:30', hook('PostToolUse')], ['19:00', step])).toEqual(
      isShared ? shared(0, 1) : OBSERVED,
    );
  });

  it('forgets a turn that began over 6 hours before', () => {
    expect(usedWith(['13:54', hook('UserPromptSubmit')])).toEqual(OBSERVED);
  });

  it.each(['running', 'hibernated'])('is shared with a live %s worker without hooks', (state) => {
    worker(OTHER, state, '2026-11-22T19:00:00.000Z', null);
    expect(usedWith()).toEqual(shared(0, 1));
  });

  it("isn't shared with a worker that had ended, or its own", () => {
    worker(OTHER, 'completed', '2026-11-22T19:00:00.000Z', '2026-11-22T19:54:00.000Z');
    worker(CODEX, 'running', '2026-11-22T19:00:00.000Z', null);
    expect(usedWith()).toEqual(OBSERVED);
  });

  // A known gap (docs/task-usage.md): without hooks, a turn that called a tool
  // before the readings and nothing during them can't be seen.
  it("can't see a hook-less session that only called a tool earlier", () => {
    expect(usedWith(['19:50', event('session.used', OTHER)])).toEqual(OBSERVED);
  });

  it('is unknown, not 0, without readings', () => {
    const id = newTask();
    timeline(['20:00', claim(id, CODEX)]);
    const used = () => attempts.since(new Date(0), 1).flatMap((a) => usage.windowsFor(a));
    expect(used()).toEqual([{ window: null, status: 'unknown', reason: 'open' }]);
    timeline(['20:30', finish(id, CODEX)], ['20:39', () => undefined]);
    expect(used()).toEqual([{ window: null, status: 'unknown', reason: 'open' }]);
    timeline(['20:40', () => undefined]);
    expect(used()).toEqual([{ window: null, status: 'unknown', reason: 'no_before' }]);
  });

  it('is unknown, not 0, when the only reading is in the middle', () => {
    const id = newTask();
    timeline(['20:00', claim(id, CODEX)], ['20:15', read(10)], ['20:30', finish(id, CODEX)]);
    timeline(['22:00', () => undefined]);
    expect(attempts.since(new Date(0), 1).flatMap((a) => usage.windowsFor(a))).toEqual([
      { window: null, status: 'unknown', reason: 'no_before' },
    ]);
  });

  it.each([
    ['a read still running at the end', '20:30', 'no_after'],
    ['a read that began at the end', '20:29', 'number'],
  ])('dates a polled reading from when it began: %s', async (_what, end, expected) => {
    const id = newTask();
    const answers: ((windows: BudgetWindow[]) => void)[] = [];
    const reader = { read: () => new Promise<BudgetWindow[]>((done) => answers.push(done)) };
    const what = 'Codex rate limits';
    const source = 'codex-app-server';
    const log = silentLogger;
    const clock = () => now;
    const poller = new BudgetPoller({
      platform: 'codex',
      source,
      what,
      budget,
      reader,
      log,
      now: clock,
    });
    let done: Promise<boolean> | undefined;
    timeline(['19:55', read(10)], ['20:00', claim(id, CODEX)]);
    timeline(['20:29', () => (done = poller.refresh())], [end, finish(id, CODEX)]);
    now = new Date('2026-11-22T20:31:00Z');
    const resetsAt = '2026-11-22T23:00:00.000Z';
    answers[0]?.([{ window: '5-hour', usedPercent: 10, windowMinutes: 300, resetsAt }]);
    expect(await done).toBe(true);
    now = new Date('2026-11-22T22:00:00Z');
    const [used] = attempts.since(new Date(0), 1).flatMap((a) => usage.windowsFor(a));
    expect(used && 'reason' in used ? used.reason : 'number').toBe(expected);
  });

  it("passes on a window's reason", () => {
    const id = newTask();
    timeline(['19:55', read(10)], ['20:00', claim(id, CODEX)]);
    expect(attempts.since(new Date(0), 1).flatMap((a) => usage.windowsFor(a))).toEqual([
      { window: '5-hour', status: 'unknown', reason: 'open' },
    ]);
  });
});
