import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { Logger } from '../../src/broker/log.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskAttempts, type AttemptSettings } from '../../src/broker/task-attempts.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import type { TaskState } from '../../src/shared/task-states.ts';

let store: Store;
let tasks: TaskStore;
let attempts: TaskAttempts;
let now: Date;

const CLAUDE = 'claude/clankers/aaaa';
const CODEX = 'codex/clankers/bbbb';
const CODEX_2 = 'codex/clankers/cccc';

beforeEach(() => {
  now = new Date('2026-11-22T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  tasks = new TaskStore(store, () => now);
  attempts = new TaskAttempts(store);
  for (const [id, platform] of [
    [CLAUDE, 'claude'],
    [CODEX, 'codex'],
    [CODEX_2, 'codex'],
  ] as const) {
    store.insertSession({
      id,
      platform,
      project: 'clankers',
      branch: 'main',
      purpose: null,
      channel: 'proj-clankers',
    });
  }
});

afterEach(() => store.close());

function approvedTask(): TaskRecord {
  const task = tasks.insertTask({
    createdBy: CLAUDE,
    title: 'Implement the plan',
    brief: 'Plan in docs/plan.md; open a PR.',
    targetSession: null,
    targetPlatform: 'codex',
    targetProject: 'clankers',
    approvalExpiresAt: new Date('2026-11-23T04:00:00Z'),
  });
  tasks.decideApproval(task.id, 'approved', ACTOR.nick);
  return task;
}

function claim(id: string, holder = CODEX, settings?: AttemptSettings) {
  return tasks.moveTask(id, { from: 'submitted', to: 'working', by: holder, holder, settings });
}

function leave(id: string, to: TaskState, from: TaskState = 'working', holder = CODEX) {
  return tasks.moveTask(id, { from, to, by: holder, expectedHolder: holder });
}

function at(time: string): void {
  now = new Date(`2026-11-22T${time}:00Z`);
}

/** Every attempt, oldest first. */
function all() {
  return attempts.since(new Date(0), 100).reverse();
}

describe('task attempts (#273)', () => {
  it('records a claim and its close', () => {
    const task = approvedTask();
    claim(task.id);
    expect(all()).toEqual([
      {
        taskId: task.id,
        attempt: 1,
        sessionId: CODEX,
        platform: 'codex',
        model: null,
        effort: null,
        settingsSource: null,
        startedAt: '2026-11-22T20:00:00.000Z',
        endedAt: null,
        outcome: null,
      },
    ]);
    at('20:30');
    leave(task.id, 'completed');
    expect(all()).toMatchObject([
      {
        attempt: 1,
        startedAt: '2026-11-22T20:00:00.000Z',
        endedAt: '2026-11-22T20:30:00.000Z',
        outcome: 'completed',
      },
    ]);
  });

  it('keeps one attempt across input-required', () => {
    const task = approvedTask();
    claim(task.id);
    leave(task.id, 'input-required');
    expect(all()).toMatchObject([{ attempt: 1, endedAt: null }]);
    leave(task.id, 'working', 'input-required');
    expect(all()).toMatchObject([{ attempt: 1, endedAt: null }]);
    leave(task.id, 'completed');
    expect(all()).toMatchObject([{ attempt: 1, outcome: 'completed' }]);
  });

  it('starts a second attempt after a release', () => {
    const task = approvedTask();
    claim(task.id);
    at('20:10');
    leave(task.id, 'submitted');
    at('20:20');
    claim(task.id);
    expect(all().map((row) => row.outcome)).toEqual(['released', null]);
    expect(all().map((row) => row.attempt)).toEqual([1, 2]);
    expect(all().map((row) => row.sessionId)).toEqual([CODEX, CODEX]);
    at('20:40');
    leave(task.id, 'completed');
    expect(all().map((row) => row.endedAt)).toEqual([
      '2026-11-22T20:10:00.000Z',
      '2026-11-22T20:40:00.000Z',
    ]);
  });

  it('maps failed and canceled', () => {
    for (const outcome of ['failed', 'canceled'] as const) {
      const task = approvedTask();
      claim(task.id);
      leave(task.id, outcome);
      expect(all().find((row) => row.taskId === task.id)?.outcome).toBe(outcome);
    }
  });

  it('writes nothing for a task closed unclaimed', () => {
    const task = approvedTask();
    expect(
      tasks.moveTask(task.id, { from: 'submitted', to: 'canceled', by: ACTOR.nick }),
    ).toBeDefined();
    expect(all()).toEqual([]);
  });

  it('writes nothing when the claim is lost', () => {
    const task = approvedTask();
    claim(task.id);
    expect(claim(task.id, CODEX_2)).toBeUndefined();
    expect(all()).toMatchObject([{ sessionId: CODEX }]);
  });

  it("a missing row doesn't block a close", () => {
    const task = approvedTask();
    claim(task.id);
    store.db.exec('DELETE FROM task_attempts');
    expect(leave(task.id, 'completed')?.state).toBe('completed');
    expect(all()).toEqual([]);
  });

  it('rolls back with the move', () => {
    const task = approvedTask();
    expect(() =>
      store.transaction(() => {
        claim(task.id);
        throw new Error('undo');
      }),
    ).toThrow('undo');
    expect(tasks.getTask(task.id)?.state).toBe('submitted');
    expect(all()).toEqual([]);
  });

  it('records the settings of a claim', () => {
    const task = approvedTask();
    claim(task.id, CODEX, { model: 'gpt-x', effort: 'high', source: 'self' });
    expect(all()).toMatchObject([{ model: 'gpt-x', effort: 'high', settingsSource: 'self' }]);
  });

  it('sets a worker model on the open attempt only', () => {
    const task = approvedTask();
    claim(task.id);
    leave(task.id, 'submitted');
    claim(task.id);
    attempts.setWorkerModel(task.id, CODEX, 'opus-x');
    expect(all()).toMatchObject([
      { attempt: 1, model: null, settingsSource: null },
      { attempt: 2, model: 'opus-x', settingsSource: 'worker' },
    ]);
  });

  it('since keeps open attempts and those ended at or after, newest first', () => {
    const early = approvedTask();
    claim(early.id);
    at('20:10');
    leave(early.id, 'completed');
    const open = approvedTask();
    claim(open.id);
    at('20:20');
    const late = approvedTask();
    claim(late.id);
    at('20:30');
    leave(late.id, 'completed');

    const ids = (from: string, limit = 10, platform?: 'claude' | 'codex') =>
      attempts.since(new Date(`2026-11-22T${from}:00Z`), limit, platform).map((row) => row.taskId);
    expect(ids('20:10')).toEqual([late.id, open.id, early.id]);
    expect(ids('20:11')).toEqual([late.id, open.id]);
    expect(ids('20:31')).toEqual([open.id]);
    expect(ids('20:10', 1)).toEqual([late.id]);
    expect(ids('20:10', 10, 'codex')).toHaveLength(3);
    expect(ids('20:10', 10, 'claude')).toEqual([]);
  });

  it('overlapping counts open attempts and touching ends', () => {
    const closed = approvedTask();
    claim(closed.id);
    at('20:10');
    leave(closed.id, 'completed');
    at('20:20');
    const open = approvedTask();
    claim(open.id);

    const ids = (from: string, to: string, platform: 'claude' | 'codex' = 'codex') =>
      attempts
        .overlapping(platform, `2026-11-22T${from}:00.000Z`, `2026-11-22T${to}:00.000Z`)
        .map((row) => row.taskId);
    expect(ids('20:10', '20:15')).toEqual([closed.id]);
    expect(ids('20:11', '20:19')).toEqual([]);
    expect(ids('20:11', '20:20')).toEqual([open.id]);
    expect(ids('21:00', '21:10')).toEqual([open.id]);
    expect(ids('19:00', '22:00')).toEqual([closed.id, open.id]);
    expect(ids('19:00', '22:00', 'claude')).toEqual([]);
  });
});

describe('telling a listener about attempts (#273)', () => {
  let told: string[];
  const quiet: Logger = () => undefined;

  beforeEach(() => {
    told = [];
    tasks.onAttempt((platform) => told.push(platform), quiet);
  });

  it.each(['submitted', 'completed'] as const)(
    'tells it once at the claim and once at the move to %s',
    (to) => {
      const { id } = approvedTask();
      expect(told).toEqual([]);
      claim(id);
      expect(told).toEqual(['codex']);
      leave(id, to);
      expect(told).toEqual(['codex', 'codex']);
    },
  );

  it('hears of moves made through another TaskStore on the same database', () => {
    const { id } = approvedTask();
    const elsewhere = new TaskStore(store, () => now);
    elsewhere.moveTask(id, { from: 'submitted', to: 'working', by: CODEX, holder: CODEX });
    expect(told).toEqual(['codex']);
  });

  it('says nothing for a question to me, or a lost move', () => {
    const { id } = approvedTask();
    claim(id);
    told = [];
    leave(id, 'input-required');
    leave(id, 'working', 'input-required');
    expect(claim(id, CODEX_2)).toBeUndefined();
    expect(told).toEqual([]);
  });

  it('keeps the move when a listener throws, and logs no task text', () => {
    const lines: unknown[][] = [];
    tasks.onAttempt(
      () => {
        throw new Error('boom');
      },
      (...line) => lines.push(line),
    );
    const task = approvedTask();
    expect(claim(task.id)?.state).toBe('working');
    expect(tasks.getTask(task.id)?.state).toBe('working');
    expect(lines).toEqual([
      ['warn', 'could not follow up a task attempt', { platform: 'codex', error: 'boom' }],
    ]);
  });
});
