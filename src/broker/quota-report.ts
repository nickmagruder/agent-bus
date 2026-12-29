import { PLATFORM_STYLE, PLATFORMS, type Platform } from '../shared/platform.ts';
import { AGY_POOLS } from './agy-limits.ts';
import type { BudgetSource, QuotaSnapshot, QuotaWindow, UsageSample } from './budget.ts';

/**
 * The quota report (#271): one row per window, with every figure worked out
 * here, so agents (`list_quota`) and any other reader show the same numbers.
 * The rules are those of clankers `standards/agent-comms.md` "Quota left".
 * Anything the readings don't support is unknown, never a guess.
 */
export const QUOTA_REPORT = {
  timeZone: 'America/Los_Angeles',
  /** Quota left below this is flagged, even when ahead of pace. */
  lowPercent: 20,
  /** The least time the readings must span for an exhaustion estimate. */
  minSpanMs: { short: 30 * 60_000, long: 6 * 60 * 60_000 },
  /** The least rise, in points: between whole percents, less may be only rounding. */
  minRisePoints: 2,
  /** The workload changed when the recent rate is this many times the average, or the reverse. */
  maxRateChange: 2,
} as const;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
/** How far past its full length a window's reset may lie (clock differences). */
const LENGTH_SLACK_MS = 5 * 60_000;

export type QuotaStatus = 'green' | 'yellow' | 'orange' | 'red' | 'unknown';

export type Exhaustion =
  | { state: 'estimated'; at: string }
  | { state: 'reset_first' }
  | { state: 'used_up' }
  | { state: 'unknown' };

export interface QuotaReportRow {
  platform: Platform;
  /** The window's name; for a platform or pool with no reading, the pool or null. */
  window: string | null;
  /** From the unrounded balance; unknown when there is none. */
  status: QuotaStatus;
  quotaLeftPercent: number | null;
  /** Quota left is under 20%. */
  low: boolean;
  timeLeftPercent: number | null;
  /** Quota left minus time left, in percentage points. */
  balancePoints: number | null;
  resetsAt: string | null;
  /** "17 days", "4 h", "under 1 h", "not started" or "unknown", from the reading's time. */
  resetsIn: string;
  exhaustion: Exhaustion;
  source: BudgetSource | null;
  observedAt: string | null;
  stale: boolean;
  /** More windows may exist than the broker stores. */
  incomplete: boolean;
}

export interface QuotaReport {
  rows: QuotaReportRow[];
  /** The rows as Markdown, ready to paste, with when each platform was read. */
  table: string;
}

export function quotaReport(snapshot: QuotaSnapshot): QuotaReport {
  const entries: { row: QuotaReportRow; lengthMs: number | null }[] = [];
  for (const { platform, windows } of snapshot.platforms) {
    for (const w of windows) {
      const samples = snapshot.history.filter(
        (s) => s.platform === platform && s.window === w.window,
      );
      const lengthMs = windowLength(w);
      entries.push({ row: windowRow(platform, w, lengthMs, samples, snapshot.now), lengthMs });
    }
    for (const window of missing(platform, windows)) {
      entries.push({ row: emptyRow(platform, window), lengthMs: null });
    }
  }
  // Weekly and monthly windows, and platforms or pools with no reading; then
  // shorter ones; then windows of unknown length. In each group the most quota
  // left goes first and unknown or stale last. Ties go by platform then length
  // (by length then platform for shorter windows), then by name.
  const group = ({ row, lengthMs }: (typeof entries)[number]) => {
    if (row.source === null || /^monthly\b/i.test(row.window ?? '')) return 0;
    if (lengthMs === null) return 2;
    return lengthMs >= DAY_MS ? 0 : 1;
  };
  const left = ({ row }: (typeof entries)[number]) => row.quotaLeftPercent ?? -Infinity;
  entries.sort((a, b) => {
    const byLength = (a.lengthMs ?? 0) - (b.lengthMs ?? 0);
    const byPlatform = PLATFORMS.indexOf(a.row.platform) - PLATFORMS.indexOf(b.row.platform);
    return (
      group(a) - group(b) ||
      // Two unknowns give NaN, which falls through to the tie-breaks.
      left(b) - left(a) ||
      (group(a) === 1 ? byLength || byPlatform : byPlatform || byLength) ||
      (a.row.window ?? '').localeCompare(b.row.window ?? '')
    );
  });
  const rows = entries.map((entry) => entry.row);
  return { rows, table: reportTable(rows) };
}

function windowRow(
  platform: Platform,
  w: QuotaWindow,
  lengthMs: number | null,
  samples: readonly UsageSample[],
  now: Date,
): QuotaReportRow {
  // A reading that came with a reset already past is as old as a stale one.
  const stale = w.stale || (w.resetsAt !== null && msBetween(w.observedAt, w.resetsAt) <= 0);
  // Quota and time are compared at the instant of the reading. A stale
  // reading has no quota to compare, so its time left runs from now.
  const atMs = stale ? now.getTime() : new Date(w.observedAt).getTime();
  const unstarted = !stale && w.usedPercent === 0 && w.resetsAt === null;
  const untilReset = w.resetsAt === null ? null : new Date(w.resetsAt).getTime() - atMs;
  const remainingMs = untilReset !== null && untilReset > 0 ? untilReset : null;

  const quotaLeft = stale ? null : withoutFloatNoise(100 - w.usedPercent);
  let timeLeft: number | null = unstarted ? 100 : null;
  if (remainingMs !== null && lengthMs !== null && remainingMs <= lengthMs + LENGTH_SLACK_MS) {
    timeLeft = Math.min(100, (100 * remainingMs) / lengthMs);
  }
  const balance =
    quotaLeft === null || timeLeft === null ? null : withoutFloatNoise(quotaLeft - timeLeft);
  return {
    platform,
    window: w.window,
    status: balance === null ? 'unknown' : statusOf(balance),
    quotaLeftPercent: quotaLeft,
    low: quotaLeft !== null && isLow(quotaLeft),
    timeLeftPercent: timeLeft,
    balancePoints: balance,
    resetsAt: w.resetsAt,
    resetsIn: unstarted ? 'not started' : remainingMs === null ? 'unknown' : countdown(remainingMs),
    exhaustion: stale ? { state: 'unknown' } : exhaustion(w, lengthMs, remainingMs, samples),
    source: w.source,
    observedAt: w.observedAt,
    stale,
    incomplete: w.incomplete,
  };
}

function emptyRow(platform: Platform, window: string | null): QuotaReportRow {
  return {
    platform,
    window,
    status: 'unknown',
    quotaLeftPercent: null,
    low: false,
    timeLeftPercent: null,
    balancePoints: null,
    resetsAt: null,
    resetsIn: 'unknown',
    exhaustion: { state: 'unknown' },
    source: null,
    observedAt: null,
    stale: false,
    incomplete: false,
  };
}

/** What has no reading at all: the platform (null), or one of Antigravity's pools. */
function missing(platform: Platform, windows: readonly QuotaWindow[]): (string | null)[] {
  if (platform !== 'antigravity') return windows.length === 0 ? [null] : [];
  return AGY_POOLS.filter((pool) => !windows.some((w) => w.window.startsWith(`${pool} `)));
}

/**
 * The window's full length: from its source, else from its name (Claude Code
 * and Copilot give none). A month is the calendar month that ends at the
 * reset, and only when the reset is a UTC month's start, as in GitHub billing.
 */
export function windowLength(w: QuotaWindow): number | null {
  if (w.windowMinutes !== null) return w.windowMinutes > 0 ? w.windowMinutes * 60_000 : null;
  const counted = /^([1-9]\d{0,2})[- ](hour|day)\b/i.exec(w.window);
  if (counted) return Number(counted[1]) * (counted[2]?.toLowerCase() === 'day' ? DAY_MS : HOUR_MS);
  if (/^weekly\b/i.test(w.window)) return 7 * DAY_MS;
  if (!/^monthly\b/i.test(w.window) || w.resetsAt === null) return null;
  const end = new Date(w.resetsAt);
  const monthStart = (offset: number) => Date.UTC(end.getUTCFullYear(), end.getUTCMonth() + offset);
  return end.getTime() === monthStart(0) ? monthStart(0) - monthStart(-1) : null;
}

/**
 * When the quota runs out at the average rate since the oldest sample, or
 * unknown if the recent rate tells a different story: the workload changed.
 * The samples are all from the window's current period (`Budget.record`
 * drops them when the window resets).
 */
function exhaustion(
  w: QuotaWindow,
  lengthMs: number | null,
  remainingMs: number | null,
  samples: readonly UsageSample[],
): Exhaustion {
  if (w.usedPercent >= 100) return { state: 'used_up' };
  const first = samples[0];
  if (!first || lengthMs === null || remainingMs === null) return { state: 'unknown' };
  const { minSpanMs, minRisePoints, maxRateChange } = QUOTA_REPORT;
  const minSpan = lengthMs < DAY_MS ? minSpanMs.short : minSpanMs.long;
  const recent = samples.findLastIndex((s) => msBetween(s.observedAt, w.observedAt) >= minSpan);
  if (recent < 0 || withoutFloatNoise(w.usedPercent - first.usedPercent) < minRisePoints) {
    return { state: 'unknown' };
  }
  /**
   * How long the rest lasts at the average rate since `sample`. A newer
   * sample's rise is spread over the least span, so its rate is a lower bound.
   */
  const lastsMs = (sample: UsageSample) => {
    const rise = withoutFloatNoise(w.usedPercent - sample.usedPercent);
    const spanMs = Math.max(msBetween(sample.observedAt, w.observedAt), minSpan);
    return rise > 0 ? ((100 - w.usedPercent) * spanMs) / rise : Infinity;
  };
  const average = lastsMs(first);
  const latest = Math.min(...samples.slice(recent).map(lastsMs));
  if (average >= remainingMs && latest >= remainingMs) return { state: 'reset_first' };
  const change = Math.max(average / latest, latest / average);
  if (average >= remainingMs || latest >= remainingMs || change > maxRateChange) {
    return { state: 'unknown' };
  }
  const at = new Date(new Date(w.observedAt).getTime() + average).toISOString();
  return { state: 'estimated', at };
}

function statusOf(balance: number): QuotaStatus {
  if (balance >= 0) return 'green';
  if (balance > -10) return 'yellow';
  return balance > -25 ? 'orange' : 'red';
}

function isLow(quotaLeft: number): boolean {
  return quotaLeft < QUOTA_REPORT.lowPercent;
}

/** Whole days from one day out, whole hours below that, rounded down. */
function countdown(ms: number): string {
  if (ms < HOUR_MS) return 'under 1 h';
  if (ms < DAY_MS) return `${Math.floor(ms / HOUR_MS)} h`;
  const days = Math.floor(ms / DAY_MS);
  return days === 1 ? '1 day' : `${days} days`;
}

function msBetween(from: string, to: string): number {
  return new Date(to).getTime() - new Date(from).getTime();
}

/** Drops binary rounding noise, so 100 − 35 − 90 is exactly −25. */
export function withoutFloatNoise(value: number): number {
  return Number(value.toFixed(9));
}

export const STATUS_ICON: Record<QuotaStatus, string> = {
  green: '🟢',
  yellow: '🟡',
  orange: '🟠',
  red: '🔴',
  unknown: '⚪',
};

function reportTable(rows: readonly QuotaReportRow[]): string {
  // One reading covers all of a platform's windows.
  const readTimes = PLATFORMS.flatMap((platform) => {
    const own = rows.filter((row) => row.platform === platform);
    if (own.length === 0) return [];
    const read = own.find((row) => row.observedAt !== null)?.observedAt;
    const label = PLATFORM_STYLE[platform].label;
    if (!read) return [`${label} no reading`];
    const stale = own.every((row) => row.stale || row.source === null);
    return [`${label} ${localTime(read)}${stale ? ' (stale)' : ''}`];
  });
  const partial = PLATFORMS.filter((p) => rows.some((r) => r.platform === p && r.incomplete));
  const lines = [
    '| Platform and window | Quota left | Time left | Balance | Reset | Estimated exhaustion |',
    '| --- | ---: | ---: | ---: | --- | --- |',
    ...rows.map(tableRow),
    '',
    `Read (${QUOTA_REPORT.timeZone}): ${readTimes.join('; ')}.`,
  ];
  if (partial.length > 0) {
    const names = partial.map((p) => PLATFORM_STYLE[p].label).join(', ');
    lines.push('', `Some windows may be missing: ${names}.`);
  }
  return lines.join('\n');
}

/** A row's figures as people read them, in `list_quota`'s table and on the dashboard (#272). */
export interface QuotaRowText {
  name: string;
  quotaLeft: string;
  timeLeft: string;
  balance: string;
  reset: string;
  exhaustion: string;
}

export function rowText(row: QuotaReportRow): QuotaRowText {
  const { quotaLeftPercent: left, timeLeftPercent: time, balancePoints: balance } = row;
  return {
    name: rowName(row),
    quotaLeft: left === null ? 'Unknown' : `${rounded(left, isLow)}%${row.low ? ' (low)' : ''}`,
    timeLeft: time === null ? 'Unknown' : `${rounded(time)}%`,
    balance: balance === null ? 'Unknown' : `${signed(rounded(balance, statusOf))} pp`,
    reset:
      row.resetsIn === 'unknown' || row.resetsIn === 'not started'
        ? capitalized(row.resetsIn)
        : row.resetsIn,
    exhaustion: exhaustionText(row.exhaustion),
  };
}

function tableRow(row: QuotaReportRow): string {
  const text = rowText(row);
  const cells = [
    `${STATUS_ICON[row.status]} ${text.name}`,
    text.quotaLeft,
    text.timeLeft,
    text.balance,
    text.reset,
    text.exhaustion,
  ];
  return `| ${cells.join(' | ')} |`;
}

/** The platform and window; a self-reported name is an agent's words, so it's quoted. */
function rowName(row: QuotaReportRow): string {
  const label = PLATFORM_STYLE[row.platform].label;
  if (row.window === null) return label;
  // `report_usage` limits a name's characters; this keeps any other source from breaking the table.
  const window = row.window.replace(/[^\p{L}\p{N} ·\-/.]/gu, ' ');
  return `${label}, ${row.source === 'self-reported' ? `"${window}"` : window}`;
}

function exhaustionText(value: Exhaustion): string {
  if (value.state === 'estimated') return localTime(value.at);
  if (value.state === 'reset_first') return 'Reset first';
  return value.state === 'used_up' ? 'Used up' : 'Unknown';
}

/** Rounded to whole numbers, or as many decimals as it takes to stay on its side of a cutoff. */
function rounded(value: number, side: (value: number) => unknown = () => true): string {
  let digits = 0;
  while (digits < 9 && side(Number(value.toFixed(digits))) !== side(value)) digits += 1;
  return value.toFixed(digits);
}

function signed(value: string): string {
  if (Number(value) === 0) return '0';
  return value.startsWith('-') ? `−${value.slice(1)}` : `+${value}`;
}

function capitalized(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

/** "2026-12-23 14:05" in the report's time zone. */
export function localTime(iso: string): string {
  return new Date(iso).toLocaleString('sv-SE', {
    timeZone: QUOTA_REPORT.timeZone,
    dateStyle: 'short',
    timeStyle: 'short',
  });
}
