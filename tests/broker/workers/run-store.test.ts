import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../../../src/broker/store.ts';
import { TaskStore } from '../../../src/broker/task-store.ts';
import {
  RESUME_TRIGGERS,
  WORKER_RUN_MOVES,
  WORKER_RUN_STATES,
  WorkerRunMoveError,
  WorkerRunStore,
  type WorkerRunRecord,
  type WorkerRunState,
} from '../../../src/broker/workers/run-store.ts';

let store: Store;
let runs: WorkerRunStore;
let now: Date;
let taskId: string;

const CREATOR = 'claude/clankers/aaaa';
const WORKER = 'claude/clankers/bbbb';
const WORKER_2 = 'claude/clankers/cccc';
const REPO = 'C:\\repos\\example';
const FINAL: readonly WorkerRunState[] = ['completed', 'failed', 'canceled'];

/** A path from `starting` to each state, through allowed moves only. */
const PATH: Record<WorkerRunState, readonly WorkerRunState[]> = {
  starting: [],
  running: ['running'],
  hibernating: ['running', 'hibernating'],
  hibernated: ['running', 'hibernating', 'hibernated'],
  resuming: ['running', 'hibernating', 'hibernated', 'resuming'],
  completed: ['running', 'completed'],
  failed: ['failed'],
  canceled: ['canceled'],
};

beforeEach(() => {
  now = new Date('2026-12-12T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  runs = new WorkerRunStore(store, () => now);
  for (const id of [CREATOR, WORKER, WORKER_2]) {
    store.insertSession({
      id,
      platform: 'claude',
      project: 'clankers',
      branch: 'main',
      purpose: null,
      channel: 'proj-clankers',
    });
  }
  taskId = new TaskStore(store, () => now).insertTask({
    createdBy: CREATOR,
    title: 'Read the plan',
    brief: 'Summarize docs/plan.md.',
    targetSession: null,
    targetPlatform: 'claude',
    targetProject: 'clankers',
    approvalExpiresAt: new Date('2026-12-13T04:00:00Z'),
  }).id;
});

afterEach(() => store.close());

function newRun(sessionId = WORKER, repoRoot = REPO): WorkerRunRecord {
  return runs.insert({
    taskId,
    sessionId,
    platform: 'claude',
    mode: 'read_only',
    model: 'opus',
    effort: 'high',
    repoRoot,
  });
}

const EXPIRES = new Date('2026-12-13T20:00:00Z');

/** A move's patch: a move to hibernated must carry its expiry. */
function patchFor(to: WorkerRunState): { hibernateExpiresAt?: Date } {
  return to === 'hibernated' ? { hibernateExpiresAt: EXPIRES } : {};
}

/** A new run walked to `state` through allowed moves. */
function runIn(state: WorkerRunState, sessionId = WORKER, repoRoot = REPO): WorkerRunRecord {
  let run = newRun(sessionId, repoRoot);
  for (const to of PATH[state]) {
    run = runs.move(run.id, run.state, to, patchFor(to)) ?? expect.fail(`${run.state} → ${to}`);
  }
  return run;
}

function workerEvents(): { kind: string; sessionId: string | null; data: unknown }[] {
  const rows = store.db
    .prepare("SELECT kind, session_id, data FROM events WHERE kind LIKE 'worker.%' ORDER BY id")
    .all() as { kind: string; session_id: string | null; data: string }[];
  return rows.map((row) => ({
    kind: row.kind,
    sessionId: row.session_id,
    data: JSON.parse(row.data) as unknown,
  }));
}

describe('WorkerRunStore', () => {
  it('lists the eight states and the four resume triggers', () => {
    expect(WORKER_RUN_STATES).toHaveLength(8);
    expect(RESUME_TRIGGERS).toEqual([
      'question',
      'input_required',
      'human_reply',
      'creator_message',
    ]);
    for (const state of FINAL) expect(WORKER_RUN_MOVES[state]).toEqual([]);
  });

  it('insert starts a run in starting and appends worker.starting', () => {
    const run = newRun();
    expect(run).toMatchObject({
      taskId,
      sessionId: WORKER,
      platform: 'claude',
      mode: 'read_only',
      model: 'opus',
      effort: 'high',
      repoRoot: REPO,
      worktreePath: null,
      state: 'starting',
      resumeAttempts: 0,
      startedAt: now.toISOString(),
      endedAt: null,
    });
    expect(run.id).toMatch(/^w-[0-9a-f]{8}$/);
    expect(runs.get(run.id)).toEqual(run);
    expect(workerEvents()).toEqual([
      {
        kind: 'worker.starting',
        sessionId: WORKER,
        data: { runId: run.id, taskId, platform: 'claude', from: null, reason: null },
      },
    ]);
  });

  const pairs = WORKER_RUN_STATES.flatMap((from) =>
    WORKER_RUN_STATES.map((to) => ({ from, to, allowed: WORKER_RUN_MOVES[from].includes(to) })),
  );

  it('covers all 64 pairs, 19 of them allowed', () => {
    expect(pairs).toHaveLength(64);
    expect(pairs.filter((pair) => pair.allowed)).toHaveLength(19);
  });

  it.each(pairs.filter((pair) => pair.allowed))('moves $from → $to', ({ from, to }) => {
    const run = runIn(from);
    const before = workerEvents().length;
    const moved = runs.move(run.id, from, to, { ...patchFor(to), reason: 'test' });
    expect(moved?.state).toBe(to);
    expect(moved?.endedAt).toBe(FINAL.includes(to) ? now.toISOString() : null);
    expect(workerEvents().slice(before)).toEqual([
      {
        kind: `worker.${to}`,
        sessionId: WORKER,
        data: { runId: run.id, taskId, platform: 'claude', from, reason: 'test' },
      },
    ]);
  });

  it.each(pairs.filter((pair) => !pair.allowed))(
    'move throws on $from → $to, which WORKER_RUN_MOVES does not list',
    ({ from, to }) => {
      const run = runIn(from);
      const before = workerEvents().length;
      expect(() => runs.move(run.id, from, to)).toThrow(WorkerRunMoveError);
      expect(runs.get(run.id)).toEqual(run);
      expect(workerEvents()).toHaveLength(before);
    },
  );

  it('move is a compare-and-swap: a stale from returns undefined and changes nothing', () => {
    const run = runIn('running');
    const before = workerEvents().length;
    expect(runs.move(run.id, 'starting', 'failed')).toBeUndefined();
    expect(runs.get(run.id)).toEqual(run);
    expect(workerEvents()).toHaveLength(before);
    expect(runs.move('w-00000000', 'starting', 'running')).toBeUndefined();
  });

  it('a final move sets ended_at, and a patch sets its fields', () => {
    const run = runIn('running');
    now = new Date('2026-12-12T20:05:00Z');
    const failed = runs.move(run.id, 'running', 'failed', {
      lastError: 'idle limit',
      usageJson: '{"turns":1}',
      reason: 'idle',
    });
    expect(failed).toMatchObject({
      state: 'failed',
      endedAt: now.toISOString(),
      lastError: 'idle limit',
      usageJson: '{"turns":1}',
    });
  });

  it('a hibernating move records its trigger; hibernated records its expiry', () => {
    const run = runIn('running');
    const hibernating = runs.move(run.id, 'running', 'hibernating', { resumeTrigger: 'question' });
    expect(hibernating).toMatchObject({ resumeTrigger: 'question', endedAt: null });
    const expires = new Date('2026-12-13T20:00:00Z');
    const hibernated = runs.move(run.id, 'hibernating', 'hibernated', {
      hibernatedAt: now,
      hibernateExpiresAt: expires,
    });
    expect(hibernated).toMatchObject({
      hibernatedAt: now.toISOString(),
      hibernateExpiresAt: expires.toISOString(),
      resumeTrigger: 'question',
    });
    const resuming = runs.move(run.id, 'hibernated', 'resuming', {
      resumeTrigger: null,
      resumeAttempts: 1,
    });
    expect(resuming).toMatchObject({ resumeTrigger: null, resumeAttempts: 1 });
  });

  it('active lists starting, running, hibernating and resuming only', () => {
    const states: WorkerRunState[] = [...WORKER_RUN_STATES];
    const byState = new Map(states.map((state) => [state, runIn(state).id]));
    const active = runs.active().map((run) => run.id);
    expect(active.toSorted()).toEqual(
      (['starting', 'running', 'hibernating', 'resuming'] as const)
        .map((state) => byState.get(state))
        .toSorted(),
    );
  });

  it('forTask and bySession find a task’s runs and a session’s run', () => {
    const first = runIn('failed');
    const second = newRun(WORKER_2);
    expect(runs.forTask(taskId).map((run) => run.id)).toEqual([first.id, second.id]);
    expect(runs.forTask('t-000000')).toEqual([]);
    expect(runs.bySession(WORKER_2)?.id).toBe(second.id);
    expect(runs.bySession(CREATOR)).toBeUndefined();
    expect(runs.get('w-00000000')).toBeUndefined();
  });

  it('hibernatedDue returns runs past hibernate_expires_at', () => {
    const due = runIn('hibernating');
    runs.move(due.id, 'hibernating', 'hibernated', {
      hibernateExpiresAt: new Date('2026-12-13T19:00:00Z'),
    });
    const later = runIn('hibernating', WORKER_2);
    runs.move(later.id, 'hibernating', 'hibernated', {
      hibernateExpiresAt: new Date('2026-12-13T21:00:00Z'),
    });
    runIn('running');
    const at = (iso: string) => runs.hibernatedDue(new Date(iso)).map((run) => run.id);
    expect(at('2026-12-13T18:59:59Z')).toEqual([]);
    expect(at('2026-12-13T19:00:00Z')).toEqual([due.id]);
    expect(at('2026-12-13T22:00:00Z')).toEqual([due.id, later.id]);
  });

  it('no WorkerRunRecord and no event carries cli_session_id', () => {
    const canary = 'cli-session-canary-5f1e';
    const run = runIn('running');
    expect(runs.setCliSessionId(run.id, canary)).toBe(true);
    expect(runs.cliSessionId(run.id)).toBe(canary);
    expect(runs.cliSessionId('w-00000000')).toBeUndefined();
    runs.move(run.id, 'running', 'hibernating', { resumeTrigger: 'human_reply' });
    const failed = runs.move(run.id, 'hibernating', 'failed', {
      lastError: `session/load ${canary} failed`,
    });
    expect(failed?.lastError).toBe('session/load [cli session] failed');
    const records = [
      runs.get(run.id),
      ...runs.forTask(taskId),
      runs.bySession(WORKER),
      ...runs.active(),
      ...runs.hibernatedDue(new Date('2099-01-01T00:00:00Z')),
    ];
    for (const record of records) {
      expect(JSON.stringify(record ?? null)).not.toContain(canary);
      expect(Object.keys(record ?? {})).not.toContain('cliSessionId');
    }
    const events = store.db.prepare('SELECT * FROM events').all();
    expect(JSON.stringify(events)).not.toContain(canary);
  });

  it('setCliSessionId is false for an unknown or ended run', () => {
    expect(runs.setCliSessionId('w-00000000', 'cli-x')).toBe(false);
    const run = runIn('canceled');
    expect(runs.setCliSessionId(run.id, 'cli-x')).toBe(false);
    expect(runs.cliSessionId(run.id)).toBeUndefined();
  });

  it('a move to hibernated without hibernateExpiresAt throws and writes nothing', () => {
    const run = runIn('hibernating');
    const before = workerEvents().length;
    expect(() => runs.move(run.id, 'hibernating', 'hibernated')).toThrow(/hibernateExpiresAt/);
    expect(runs.get(run.id)).toEqual(run);
    expect(workerEvents()).toHaveLength(before);
  });

  it('needsResend tracks whether the latest non-start hibernation followed a failed resumed turn', () => {
    const expires = new Date('2026-12-13T20:00:00Z');
    const run = runIn('hibernating');
    runs.move(run.id, 'hibernating', 'hibernated', { hibernateExpiresAt: expires });
    expect(runs.needsResend(run.id)).toBe(false);

    // A start failure does not mark inputs as already sent.
    runs.move(run.id, 'hibernated', 'resuming');
    runs.move(run.id, 'resuming', 'hibernated', { hibernateExpiresAt: expires });
    expect(runs.needsResend(run.id)).toBe(false);

    // A mid-turn failure marks inputs for re-send, even across a later start failure.
    runs.move(run.id, 'hibernated', 'resuming');
    runs.move(run.id, 'resuming', 'running');
    runs.move(run.id, 'running', 'hibernated', { hibernateExpiresAt: expires });
    expect(runs.needsResend(run.id)).toBe(true);
    runs.move(run.id, 'hibernated', 'resuming');
    runs.move(run.id, 'resuming', 'hibernated', { hibernateExpiresAt: expires });
    expect(runs.needsResend(run.id)).toBe(true);

    // A normal turn-end hibernation clears the re-send flag for future inputs.
    runs.move(run.id, 'hibernated', 'resuming');
    runs.move(run.id, 'resuming', 'running');
    runs.move(run.id, 'running', 'hibernating', { resumeTrigger: 'question' });
    runs.move(run.id, 'hibernating', 'hibernated', { hibernateExpiresAt: expires });
    expect(runs.needsResend(run.id)).toBe(false);
  });
});
