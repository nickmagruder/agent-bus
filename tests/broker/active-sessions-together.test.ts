import { afterEach, beforeEach, expect, it } from 'vitest';
import { Budget } from '../../src/broker/budget.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskAttempts } from '../../src/broker/task-attempts.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import { TaskUsage } from '../../src/broker/task-usage.ts';
import type { Platform } from '../../src/shared/platform.ts';

const MINUTE = 60_000;
const OPEN_TURN_MS = 6 * 60 * MINUTE;
const START = Date.parse('2026-11-22T00:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();

let store: Store;
let now: number;

beforeEach(() => {
  now = START;
  store = new Store(':memory:', { now: () => new Date(now) });
});
afterEach(() => store.close());

function session(id: string): string {
  const platform = id.split('/')[0] as Platform;
  const place = { project: 'clankers', branch: 'main', channel: 'proj-clankers' };
  store.insertSession({ id, platform, purpose: null, ...place });
  return id;
}

function add(at: number, sessionId: string, kind: string, data: Record<string, unknown>): void {
  now = at;
  store.appendEvent({ kind, platform: sessionId.split('/')[0] as Platform, sessionId, data });
}

/** Records task attempts and quota readings at set times, for `TaskUsage`. */
function tracker() {
  const clock = () => new Date(now);
  const tasks = new TaskStore(store, clock);
  const attempts = new TaskAttempts(store);
  const usage = new TaskUsage({
    store,
    budget: new Budget(store, clock),
    attempts,
    tasks,
    now: clock,
  });
  return {
    usage,
    read(at: number, platform: Platform, usedPercent: number) {
      now = at;
      const windows = [{ window: '5-hour', usedPercent, resetsAt: iso(START + OPEN_TURN_MS) }];
      const data = { source: 'codex-app-server', windows };
      store.appendEvent({ kind: 'budget.reading', platform, sessionId: null, data });
    },
    claim(at: number, by: string): string {
      now = at;
      const { id } = tasks.insertTask({
        createdBy: by,
        title: 'Implement the plan',
        brief: 'Plan in docs/plan.md; open a PR.',
        targetSession: null,
        targetPlatform: by.split('/')[0] as Platform,
        targetProject: 'clankers',
        approvalExpiresAt: new Date(START + OPEN_TURN_MS),
      });
      tasks.decideApproval(id, 'approved', ACTOR.nick);
      tasks.moveTask(id, { from: 'submitted', to: 'working', by, holder: by });
      return id;
    },
    finish(at: number, id: string, by: string) {
      now = at;
      tasks.moveTask(id, { from: 'working', to: 'completed', by, expectedHolder: by });
    },
  };
}

// `active-sessions.test.ts` checks one span at a time against a plain query.
it('finds the same sessions for spans looked up together as one at a time (#365)', () => {
  let seed = 365;
  const pick = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
  const ids = Array.from({ length: 30 }, (_, i) => session(`codex/p/${String(i)}`));
  const events = ['UserPromptSubmit', 'PostToolUse', 'Stop', 'Stop', 'SessionEnd'];
  // 24 hours of events, sessions falling quiet in turn, the clock 2 minutes behind for a fifth.
  for (let i = 0; i < 3_000; i += 1) {
    const at = START + i * 28_800 - (i % 50 < 10 ? 2 * MINUTE : 0);
    const id = ids[(Math.floor(i / 300) * 4 + pick(8)) % ids.length];
    if (id) add(at, id, 'hook', { event: events[pick(events.length)], action: 'none' });
  }
  // Unsorted, overlapping, some repeated, some starting or ending on an event, some empty.
  const spans = Array.from({ length: 80 }, (_, i) => {
    const from = START + pick(3_000) * 28_800 + (i % 2) * 7;
    return { from: iso(from), to: iso(from + pick(60) * 28_800) };
  });
  spans.push(...spans.slice(0, 5));
  const alone = spans.map(({ from, to }) => store.activeSessions('codex', from, to, OPEN_TURN_MS));
  expect(store.activeSessionsIn('codex', spans, OPEN_TURN_MS)).toEqual(alone);
  expect(new Set(alone.map((found) => found.join())).size).toBeGreaterThan(40);
  expect(store.activeSessionsIn('codex', [], OPEN_TURN_MS)).toEqual([]);
});

it('takes the last event by ID when another span puts an edge between two (#365)', () => {
  const id = session('codex/clankers/aaaa');
  const from = START + 60 * MINUTE;
  add(from - 1, id, 'hook', { event: 'Stop', action: 'none' });
  // The clock stepped back, so the later event has the earlier time.
  add(from - 8_001, id, 'hook', { event: 'UserPromptSubmit' });
  const spans = [
    { from: iso(from), to: iso(from) },
    { from: iso(from - 4_000), to: iso(from - 3_000) },
  ];
  expect(store.activeSessionsIn('codex', spans, OPEN_TURN_MS)).toEqual([[id], [id]]);
});

it('keeps platforms apart when their attempts share the same times (#365)', () => {
  const { usage, read, claim, finish } = tracker();
  const platforms = ['codex', 'claude'] as const;
  const holders = platforms.map((platform) => session(`${platform}/clankers/aaaa`));
  for (const platform of platforms) read(START + MINUTE, platform, 10);
  const held = holders.map((by) => ({ by, id: claim(START + 2 * MINUTE, by) }));
  // Only Codex has another session at work.
  add(START + 5 * MINUTE, session('codex/clankers/bbbb'), 'hook', { event: 'PostToolUse' });
  for (const { id, by } of held) finish(START + 10 * MINUTE, id, by);
  for (const platform of platforms) read(START + 11 * MINUTE, platform, 14);

  const status = usage
    .recent({ days: 1 })
    .items.map(({ attempt, windows }) => [attempt.platform, windows.map((use) => use.status)]);
  expect(Object.fromEntries(status)).toEqual({ codex: ['shared'], claude: ['observed'] });
});

it('keeps attempts apart when they share only the reading before them (#365)', () => {
  const { usage, read, claim, finish } = tracker();
  const long = session('codex/clankers/aaaa');
  const short = session('codex/clankers/cccc');
  read(START + MINUTE, 'codex', 10);
  const longTask = claim(START + 2 * MINUTE, long);
  const shortTask = claim(START + 3 * MINUTE, short);
  finish(START + 5 * MINUTE, shortTask, short);
  read(START + 6 * MINUTE, 'codex', 12);
  // At work only between the two readings after.
  add(START + 8 * MINUTE, session('codex/clankers/bbbb'), 'hook', { event: 'PostToolUse' });
  finish(START + 10 * MINUTE, longTask, long);
  read(START + 11 * MINUTE, 'codex', 14);

  const windows = new Map(
    usage.recent({ days: 1 }).items.map((item) => [item.attempt.taskId, item.windows]),
  );
  expect(windows.get(longTask)).toMatchObject([{ otherTasks: 1, otherSessions: 1 }]);
  expect(windows.get(shortTask)).toMatchObject([{ otherTasks: 1, otherSessions: 0 }]);
});
