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

/**
 * Always later than `before`: one reading never serves as both. A read that
 * began before the end may have missed the last use, whenever it was recorded.
 */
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
