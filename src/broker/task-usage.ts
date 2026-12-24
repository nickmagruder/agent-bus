import { z } from 'zod';
import { tokenTotalsSchema } from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';
import type { TaskWork, TokenTotals } from '../shared/task-usage.ts';
import type { Budget } from './budget.ts';
import type { Store } from './store.ts';
import type { AttemptOutcome, TaskAttempt, TaskAttempts } from './task-attempts.ts';
import {
  ATTRIBUTION,
  attributeTokens,
  awaitsAfterReading,
  pairReadings,
  TOKEN_FIELDS,
  type TokenReading,
  type TokenUsage,
  type UnknownReason,
} from './task-attribution.ts';
import type { TaskStore } from './task-store.ts';

/** What an attempt did to one quota window (#273). `window` is null with no reading at all. */
export type WindowUsage =
  | { window: string | null; status: 'unknown'; reason: UnknownReason }
  /** Nothing else was seen using the platform. */
  | { window: string; status: 'observed'; percentPoints: number; selfReported: boolean }
  /** Everyone's total, never split between them. */
  | {
      window: string;
      status: 'shared';
      totalPercentPoints: number;
      selfReported: boolean;
      otherTasks: number;
      /** Sessions seen active that held none of those tasks. */
      otherSessions: number;
    };

export interface AttemptUsage {
  attempt: TaskAttempt;
  work: TaskWork;
  windows: WindowUsage[];
  /** The attempt's own session's tokens (#360). */
  tokens: TokenUsage;
}

type ReadingPair = ReturnType<typeof pairReadings>[number];
/** The times of the two readings around an attempt. */
interface Span {
  before: string;
  after: string;
}
type SessionLookup = (platform: Platform, span: Span) => string[];

type TokenCounts = Omit<TokenTotals, 'model' | 'effort'>;

const sessionTokens = z.object({ totals: z.array(tokenTotalsSchema).nullable() });

/** Attempts alike in platform, model, effort, type and tier; a missing one is `unknown`. */
export interface UsageGroup {
  platform: Platform;
  model: string;
  effort: string;
  workType: string;
  tier: string;
  attempts: number;
  /** Attempts that weren't their task's first. */
  retries: number;
  open: number;
  outcomes: Record<AttemptOutcome, number>;
  /** Of the ended attempts. */
  medianMinutes: number | null;
  /** Points come from observed attempts only. An attempt with no reading counts under `unknown`. */
  windows: {
    window: string;
    observed: number;
    shared: number;
    unknown: number;
    medianPoints: number | null;
    maxPoints: number | null;
  }[];
  /** Estimates beside actual use, where the estimate's own window was observed. */
  estimates: {
    window: string;
    compared: number;
    medianEstimate: number | null;
    medianActual: number | null;
  }[];
  /** Over observed attempts, all of an attempt's models together (#360). */
  medianTokens: TokenCounts | null;
  /** Actual use is input, output and cache writes: cache reads are cheap, and would swamp them. */
  tokenEstimate: {
    compared: number;
    medianEstimate: number | null;
    medianActual: number | null;
  };
}

/** Fewer figures than this give no median: one or two say little. */
export const MIN_SAMPLES = 3;

/** The newest attempts a summary covers. */
export const MAX_ATTEMPTS = 200;

/**
 * Works out a task attempt's quota use when asked, from the readings and
 * activity already in the audit log (docs/task-usage.md "Attribution").
 */
export class TaskUsage {
  private readonly store: Store;
  private readonly budget: Budget;
  private readonly attempts: TaskAttempts;
  private readonly tasks: Pick<TaskStore, 'getTask'>;
  private readonly now: () => Date;

  constructor(deps: {
    store: Store;
    budget: Budget;
    attempts: TaskAttempts;
    tasks: Pick<TaskStore, 'getTask'>;
    now: () => Date;
  }) {
    this.store = deps.store;
    this.budget = deps.budget;
    this.attempts = deps.attempts;
    this.tasks = deps.tasks;
    this.now = deps.now;
  }

  /**
   * The attempts still open or ended in the last `days` days, newest first.
   * What else ran is looked up apart from the list, so neither limit can hide it.
   */
  recent(options: { days: number; platform?: Platform }): {
    items: AttemptUsage[];
    /** Older attempts in the range were left out. */
    truncated: boolean;
  } {
    const since = new Date(this.now().getTime() - options.days * 24 * 60 * 60_000);
    const found = this.attempts.since(since, MAX_ATTEMPTS + 1, options.platform);
    const sessions = new Map<string, ReturnType<TaskUsage['tokenHistory']>>();
    const listed = found.slice(0, MAX_ATTEMPTS);
    const windows = this.windowsForAll(listed);
    const items = listed.map((attempt, index) => {
      const task = this.tasks.getTask(attempt.taskId);
      if (!task) throw new Error(`Attempt at missing task ${attempt.taskId}`);
      const history = sessions.get(attempt.sessionId) ?? this.tokenHistory(attempt.sessionId);
      sessions.set(attempt.sessionId, history);
      const others = history.attempts.filter((other) => !sameAttempt(other, attempt));
      const tokens = attributeTokens(attempt, history.readings, others);
      return { attempt, work: task.work, windows: windows[index] ?? [], tokens };
    });
    return { items, truncated: found.length > MAX_ATTEMPTS };
  }

  windowsFor(attempt: TaskAttempt): WindowUsage[] {
    return this.windowsForAll([attempt])[0] ?? [];
  }

  private windowsForAll(attempts: readonly TaskAttempt[]): WindowUsage[][] {
    const now = this.now();
    const paired = attempts.map((attempt) => ({ attempt, pairs: this.pairsFor(attempt, now) }));
    const activeBetween = this.sessionLookup(paired);
    return paired.map(({ attempt, pairs }) => {
      if (pairs.length === 0) {
        const reason = awaitsAfterReading(attempt, now) ? 'open' : 'no_before';
        return [{ window: null, status: 'unknown', reason }];
      }
      // Windows read together share a span, and what else ran in it.
      const spans = new Map<string, ReturnType<TaskUsage['othersBetween']>>();
      return pairs.map((pair): WindowUsage => {
        if ('reason' in pair)
          return { window: pair.window, status: 'unknown', reason: pair.reason };
        const { window, percentPoints, selfReported } = pair;
        const span = spanKey(pair);
        const others = spans.get(span) ?? this.othersBetween(attempt, pair, activeBetween);
        spans.set(span, others);
        return others.otherTasks + others.otherSessions === 0
          ? { window, status: 'observed', percentPoints, selfReported }
          : {
              window,
              status: 'shared',
              totalPercentPoints: percentPoints,
              selfReported,
              ...others,
            };
      });
    });
  }

  private pairsFor(attempt: TaskAttempt, now: Date): ReadingPair[] {
    const end = attempt.endedAt === null ? now : new Date(attempt.endedAt);
    const readings = this.budget.readingsBetween(
      attempt.platform,
      new Date(new Date(attempt.startedAt).getTime() - ATTRIBUTION.beforeMs),
      new Date(end.getTime() + ATTRIBUTION.afterMs),
    );
    return pairReadings(attempt, readings, now);
  }

  /** Looks up every span's active sessions together: one at a time took too long (#365). */
  private sessionLookup(
    paired: readonly { attempt: TaskAttempt; pairs: readonly ReadingPair[] }[],
  ): SessionLookup {
    const platforms = new Map<Platform, Map<string, Span>>();
    for (const { attempt, pairs } of paired) {
      const spans = platforms.get(attempt.platform) ?? new Map<string, Span>();
      platforms.set(attempt.platform, spans);
      for (const pair of pairs) if (!('reason' in pair)) spans.set(spanKey(pair), pair);
    }
    const found = new Map<string, string[]>();
    for (const [platform, spans] of platforms) {
      const ranges = [...spans.values()].map(({ before, after }) => ({ from: before, to: after }));
      const active = this.store.activeSessionsIn(platform, ranges, ATTRIBUTION.openTurnMs);
      [...spans.keys()].forEach((key, index) =>
        found.set(`${platform} ${key}`, active[index] ?? []),
      );
    }
    return (platform, span) => found.get(`${platform} ${spanKey(span)}`) ?? [];
  }

  /** A session's token counts in the order recorded, and every task attempt it made. */
  private tokenHistory(sessionId: string): { readings: TokenReading[]; attempts: TaskAttempt[] } {
    const rows = this.store.db
      .prepare(
        `SELECT at, data FROM events
         WHERE session_id = ? AND kind = 'session.tokens' ORDER BY id`,
      )
      .all(sessionId) as { at: string; data: string }[];
    const readings = rows.flatMap(({ at, data }) => {
      const parsed = sessionTokens.safeParse(JSON.parse(data));
      return parsed.success ? [{ at, totals: parsed.data.totals }] : [];
    });
    return { readings, attempts: this.attempts.forSession(sessionId) };
  }

  /** What else used the attempt's platform between its two readings. */
  private othersBetween(attempt: TaskAttempt, span: Span, activeBetween: SessionLookup) {
    const { platform, sessionId } = attempt;
    // Another attempt at the same task counts too: it was a different claim.
    const tasks = this.attempts
      .overlapping(platform, span.before, span.after)
      .filter((other) => !sameAttempt(other, attempt));
    const counted = new Set([sessionId, ...tasks.map((other) => other.sessionId)]);
    const sessions = activeBetween(platform, span).filter((id) => !counted.has(id));
    return {
      otherTasks: new Set(tasks.map((other) => other.taskId)).size,
      otherSessions: sessions.length,
    };
  }
}

const spanKey = ({ before, after }: Span) => `${before} ${after}`;

const sameAttempt = (a: TaskAttempt, b: TaskAttempt) =>
  a.taskId === b.taskId && a.attempt === b.attempt;

const UNKNOWN = 'unknown';

/** Groups attempts for comparison, most attempts first. Nothing in a group names a task or session. */
export function summarizeTaskUsage(items: readonly AttemptUsage[]): UsageGroup[] {
  const groups = groupBy(items, ({ attempt, work }) =>
    JSON.stringify([
      attempt.platform,
      attempt.model ?? UNKNOWN,
      attempt.effort ?? UNKNOWN,
      work.workType ?? UNKNOWN,
      work.workTier ?? UNKNOWN,
    ]),
  );
  return [...groups]
    .sort(([a, x], [b, y]) => y.length - x.length || a.localeCompare(b))
    .map(([, members]) => summarizeGroup(members));
}

function summarizeGroup(items: readonly [AttemptUsage, ...AttemptUsage[]]): UsageGroup {
  const [{ attempt: first, work }] = items;
  const outcomes = { completed: 0, failed: 0, canceled: 0, released: 0 };
  const minutes: number[] = [];
  for (const { attempt } of items) {
    if (attempt.outcome !== null) outcomes[attempt.outcome] += 1;
    if (attempt.endedAt !== null) {
      minutes.push((Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt)) / 60_000);
    }
  }
  return {
    platform: first.platform,
    model: first.model ?? UNKNOWN,
    effort: first.effort ?? UNKNOWN,
    workType: work.workType ?? UNKNOWN,
    tier: work.workTier ?? UNKNOWN,
    attempts: items.length,
    retries: items.filter(({ attempt }) => attempt.attempt > 1).length,
    open: items.length - minutes.length,
    outcomes,
    medianMinutes: median(minutes),
    windows: summarizeWindows(items),
    estimates: compareEstimates(items),
    ...summarizeTokens(items),
  };
}

function summarizeTokens(
  items: readonly AttemptUsage[],
): Pick<UsageGroup, 'medianTokens' | 'tokenEstimate'> {
  const observed = items.flatMap(({ work, tokens }) => {
    if (tokens.status !== 'observed') return [];
    const used: TokenCounts = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, reasoning: 0 };
    for (const total of tokens.totals) {
      for (const field of TOKEN_FIELDS) used[field] += total[field];
    }
    return [{ used, estimate: work.estimate?.tokens }];
  });
  const middle = (field: keyof TokenCounts) => median(observed.map(({ used }) => used[field])) ?? 0;
  const compared = observed.flatMap(({ used, estimate }) =>
    estimate === undefined
      ? []
      : [{ estimate, actual: used.input + used.output + used.cacheWrite }],
  );
  return {
    medianTokens:
      observed.length < MIN_SAMPLES
        ? null
        : {
            input: middle('input'),
            output: middle('output'),
            cacheRead: middle('cacheRead'),
            cacheWrite: middle('cacheWrite'),
            reasoning: middle('reasoning'),
          },
    tokenEstimate: {
      compared: compared.length,
      medianEstimate: enough(compared.map((pair) => pair.estimate)),
      medianActual: enough(compared.map((pair) => pair.actual)),
    },
  };
}

function summarizeWindows(items: readonly AttemptUsage[]): UsageGroup['windows'] {
  const windows = groupBy(
    items.flatMap((item) => item.windows),
    (use) => use.window ?? UNKNOWN,
  );
  return byName(windows).map(([window, uses]) => {
    const points = uses.flatMap((use) => (use.status === 'observed' ? [use.percentPoints] : []));
    return {
      window,
      observed: points.length,
      shared: uses.filter((use) => use.status === 'shared').length,
      unknown: uses.filter((use) => use.status === 'unknown').length,
      medianPoints: enough(points),
      maxPoints: points.length === 0 ? null : Math.max(...points),
    };
  });
}

function compareEstimates(items: readonly AttemptUsage[]): UsageGroup['estimates'] {
  const compared = items.flatMap(({ work: { estimate }, windows }) =>
    windows.flatMap((use) =>
      use.status === 'observed' && estimate?.percent !== undefined && use.window === estimate.window
        ? [{ window: use.window, estimate: estimate.percent, actual: use.percentPoints }]
        : [],
    ),
  );
  return byName(groupBy(compared, (pair) => pair.window)).map(([window, pairs]) => ({
    window,
    compared: pairs.length,
    medianEstimate: enough(pairs.map((pair) => pair.estimate)),
    medianActual: enough(pairs.map((pair) => pair.actual)),
  }));
}

function groupBy<T>(items: readonly T[], keyOf: (item: T) => string): Map<string, [T, ...T[]]> {
  const groups = new Map<string, [T, ...T[]]>();
  for (const item of items) {
    const group = groups.get(keyOf(item));
    if (group) group.push(item);
    else groups.set(keyOf(item), [item]);
  }
  return groups;
}

function byName<T>(groups: Map<string, T>): [string, T][] {
  return [...groups].sort(([a], [b]) => a.localeCompare(b));
}

const enough = (values: readonly number[]) => (values.length < MIN_SAMPLES ? null : median(values));

/** To one decimal, like the readings; the mean of the middle two for an even count. */
function median(values: readonly number[]): number | null {
  const sorted = [...values].sort((a, b) => a - b);
  const upper = sorted[Math.floor(sorted.length / 2)];
  const lower = sorted[Math.floor((sorted.length - 1) / 2)];
  if (upper === undefined || lower === undefined) return null;
  return Math.round(((lower + upper) / 2) * 10) / 10;
}
