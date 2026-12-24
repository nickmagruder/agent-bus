import type { TokenTotals } from '../shared/task-usage.ts';
import type { BudgetReading } from './budget.ts';

/**
 * What a task attempt did to each quota window (#273, docs/task-usage.md
 * "Attribution"), from the readings either side of it. A number that can't be
 * trusted becomes a reason: never a guess, and never 0.
 */
export const ATTRIBUTION = {
  /** The before reading is the last one this long up to the start. */
  beforeMs: 10 * 60_000,
  /** The after reading is the first one this long from the end. */
  afterMs: 10 * 60_000,
  /** Failing those, a reading this far inside the attempt will do: the smaller of the two. */
  edgeMs: 2 * 60_000,
  edgeShare: 0.1,
  /** Reset times further apart are from different periods. */
  resetToleranceMs: 5 * 60_000,
  /** How far back a session's turn may have begun and still be running. */
  openTurnMs: 6 * 3_600_000,
} as const;

export type UnknownReason =
  | 'open'
  | 'source_unconfirmed'
  | 'no_before'
  | 'no_after'
  | 'source_changed'
  | 'no_reset_time'
  | 'reset'
  | 'limit_reached';

export type ReadingPair =
  | { window: string; reason: UnknownReason }
  | {
      window: string;
      /** When the first reading began and the second was recorded: other use between them counts. */
      before: string;
      after: string;
      percentPoints: number;
      selfReported: boolean;
    };

export interface AttemptSpan {
  startedAt: string;
  endedAt: string | null;
}

/** One of a session's running token counts (#360). */
export interface TokenReading {
  at: string;
  /** Null when the hook couldn't count: the session may have used tokens since the last count. */
  totals: TokenTotals[] | null;
}

export type TokenUsage =
  | { status: 'unknown'; reason: 'open' | 'no_before' | 'no_after' | 'not_counted' | 'total_fell' }
  /** `shared`: the session held another task between the two counts, so the total is for both. */
  | { status: 'observed' | 'shared'; totals: TokenTotals[] };

export const TOKEN_FIELDS = ['input', 'output', 'cacheRead', 'cacheWrite', 'reasoning'] as const;

/**
 * What a session used between its last count at or before the attempt and its
 * first at or after it. If either wasn't counted, a further one would take in
 * turns outside the attempt. `readings` are that session's, in the order recorded;
 * they have no age limit, since only the session itself adds to them.
 * `otherAttempts` are the same session's.
 */
export function attributeTokens(
  { startedAt, endedAt }: AttemptSpan,
  readings: readonly TokenReading[],
  otherAttempts: readonly AttemptSpan[],
): TokenUsage {
  if (endedAt === null) return { status: 'unknown', reason: 'open' };
  const from = readings.findLastIndex((r) => ms(r.at) <= ms(startedAt));
  const before = readings[from];
  if (!before) return { status: 'unknown', reason: 'no_before' };
  const to = readings.findIndex((r, i) => i > from && ms(r.at) >= ms(endedAt));
  const after = readings[to];
  if (!after) return { status: 'unknown', reason: 'no_after' };
  if (!before.totals || !after.totals) return { status: 'unknown', reason: 'not_counted' };
  const start = before.totals;
  const between = readings.slice(from, to + 1).flatMap(({ totals }) => (totals ? [totals] : []));
  if (between.some((totals, i) => i > 0 && totalFell(between[i - 1] ?? [], totals))) {
    return { status: 'unknown', reason: 'total_fell' };
  }
  const shared = otherAttempts.some(
    (other) =>
      ms(other.startedAt) <= ms(after.at) &&
      (other.endedAt === null || ms(other.endedAt) >= ms(before.at)),
  );
  return {
    status: shared ? 'shared' : 'observed',
    totals: after.totals
      .map((total) => {
        const earlier = sameSettings(start, total);
        const used = { ...total };
        for (const field of TOKEN_FIELDS) used[field] -= earlier?.[field] ?? 0;
        return used;
      })
      .filter((used) => TOKEN_FIELDS.some((field) => used[field] > 0)),
  };
}

/** A running total only grows, so one that fell or went missing isn't the same count. */
function totalFell(earlier: readonly TokenTotals[], later: readonly TokenTotals[]): boolean {
  return earlier.some((total) => {
    const next = sameSettings(later, total);
    return !next || TOKEN_FIELDS.some((field) => next[field] < total[field]);
  });
}

function sameSettings(totals: readonly TokenTotals[], { model, effort }: TokenTotals) {
  return totals.find((total) => total.model === model && total.effort === effort);
}

/** Whether an after reading may still come: the attempt runs on, or ended too recently. */
export function awaitsAfterReading({ endedAt }: AttemptSpan, now: Date): boolean {
  return endedAt === null || now.getTime() < ms(endedAt) + ATTRIBUTION.afterMs;
}

/**
 * One entry per window named in either chosen reading, sorted by name; none
 * when there is neither reading. `readings` are one platform's, oldest first,
 * and must cover `beforeMs` before the attempt to `afterMs` after it.
 */
export function pairReadings(
  span: AttemptSpan,
  readings: readonly BudgetReading[],
  now: Date,
): ReadingPair[] {
  const before = beforeReading(span, readings, now);
  const after = afterReading(span, readings, now, before);
  const names = new Set([before, after].flatMap((r) => r?.windows.map((w) => w.window) ?? []));
  const open = span.endedAt === null || (!after && awaitsAfterReading(span, now));
  return [...names].sort().map((window) => {
    if (open) return { window, reason: 'open' };
    return pairWindow(window, before, after, readings);
  });
}

function beforeReading(
  { startedAt, endedAt }: AttemptSpan,
  readings: readonly BudgetReading[],
  now: Date,
): BudgetReading | undefined {
  const start = ms(startedAt);
  const edge = edgeOf(start, endedAt === null ? now.getTime() : ms(endedAt));
  return (
    readings.findLast((r) => ms(r.at) <= start && ms(r.at) >= start - ATTRIBUTION.beforeMs) ??
    readings.find((r) => ms(r.at) > start && ms(r.at) <= start + edge)
  );
}

/** Later than `before`, never the same one. A read that began before the end may miss some use. */
function afterReading(
  span: AttemptSpan,
  readings: readonly BudgetReading[],
  now: Date,
  before: BudgetReading | undefined,
): BudgetReading | undefined {
  if (span.endedAt === null) return undefined;
  const end = ms(span.endedAt);
  const later = before ? readings.filter((r) => ms(r.at) > ms(before.at)) : readings;
  const first = later.find(
    (r) => ms(r.beganAt ?? r.at) >= end && ms(r.at) <= end + ATTRIBUTION.afterMs,
  );
  if (first || awaitsAfterReading(span, now)) return first;
  const edge = edgeOf(ms(span.startedAt), end);
  return later.findLast((r) => ms(r.at) < end && ms(r.at) >= end - edge);
}

/** The first reason that fits decides, in the order of the design's table. */
function pairWindow(
  window: string,
  before: BudgetReading | undefined,
  after: BudgetReading | undefined,
  readings: readonly BudgetReading[],
): ReadingPair {
  if (before?.source === 'github-billing' || after?.source === 'github-billing') {
    return { window, reason: 'source_unconfirmed' };
  }
  const first = windowIn(before, window);
  if (!before || !first) return { window, reason: 'no_before' };
  const last = windowIn(after, window);
  if (!after || !last) return { window, reason: 'no_after' };
  if (before.source !== after.source) return { window, reason: 'source_changed' };
  const resets = [first, last].map((w) => (w.resetsAt === null ? NaN : ms(w.resetsAt)));
  if (resets.some(Number.isNaN)) return { window, reason: 'no_reset_time' };
  const between = readings.filter((r) => ms(r.at) >= ms(before.at) && ms(r.at) <= ms(after.at));
  if (
    Math.max(...resets) - Math.min(...resets) > ATTRIBUTION.resetToleranceMs ||
    Math.min(...resets) <= ms(after.at) ||
    fell(between.flatMap((r) => windowIn(r, window)?.usedPercent ?? []))
  ) {
    return { window, reason: 'reset' };
  }
  if (last.usedPercent >= 100) return { window, reason: 'limit_reached' };
  return {
    window,
    before: before.beganAt ?? before.at,
    after: after.at,
    percentPoints: Math.round((last.usedPercent - first.usedPercent) * 10) / 10,
    selfReported: before.source === 'self-reported',
  };
}

function windowIn(reading: BudgetReading | undefined, window: string) {
  return reading?.windows.find((w) => w.window === window);
}

function fell(percents: readonly number[]): boolean {
  return percents.some((percent, i) => i > 0 && percent < (percents[i - 1] ?? 0));
}

function edgeOf(startMs: number, endMs: number): number {
  return Math.min(ATTRIBUTION.edgeMs, (endMs - startMs) * ATTRIBUTION.edgeShare);
}

function ms(iso: string): number {
  return new Date(iso).getTime();
}
