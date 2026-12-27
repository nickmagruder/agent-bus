import { PLATFORMS, PLATFORM_STYLE, type Platform } from '../shared/platform.ts';
import type { Store } from './store.ts';

/**
 * Each platform's remaining quota (#70), so the agent handing off work and
 * I, approving it, can see which platform has room. Platforms meter
 * differently, so what compares is the percent left in the tightest window
 * (the one most used) and when it resets. A reading replaces the platform's
 * last one and goes in the audit log. Only the reviewer
 * choice for auto-approved reviews routes by it (`review-router.ts`, #200);
 * I approve every other task anyway (D2).
 *
 * Sources: Codex from its own app-server (the broker asks, `codex-limits.ts`);
 * Claude Code from what its sessions report (self-reported, #70 part 2);
 * Copilot from GitHub's billing API when a token is set (`copilot-billing.ts`,
 * #121), else unknown; Antigravity from `agy usage --json` (`agy-limits.ts`,
 * #180).
 */
export const BUDGET = {
  /** A reading older than this is shown as stale. */
  staleMs: {
    'agy-usage': 2 * 60 * 60_000,
    'codex-app-server': 2 * 60 * 60_000,
    'github-billing': 2 * 60 * 60_000,
    'self-reported': 6 * 60 * 60_000,
  },
  /**
   * At this much used (95%) or more, agents start nothing new, so a task sent
   * there may just wait (#202). Compared with the rounded figure Slack shows.
   */
  hardStopPercentLeft: 5,
  /** At most this many windows per reading. */
  maxWindows: 6,
  /** Samples kept of each window's current period, for the exhaustion estimate (#271). */
  history: {
    maxAgeMs: 24 * 60 * 60_000,
    /** The least time between two samples of a window. */
    everyMs: 15 * 60_000,
    /** Most samples per platform: a day of every window. Names can vary, so age alone is no cap. */
    maxPerPlatform: 600,
    /** Two readings whose reset times differ by more are from different periods. */
    resetSlackMs: 5 * 60_000,
    /** A fall in percent used beyond this is a reset, not rounding. */
    dropPoints: 0.5,
  },
} as const;

export type BudgetSource = keyof typeof BUDGET.staleMs;

export interface BudgetWindow {
  /** The window's name, e.g. "5-hour", "weekly", "30-day". */
  window: string;
  /** 0-100. */
  usedPercent: number;
  /** The window's length, when the source gives it. */
  windowMinutes: number | null;
  /** When the window resets (ISO), when the source gives it. */
  resetsAt: string | null;
}

export type Headroom =
  | {
      platform: Platform;
      state: 'known';
      /** The tightest window: the one most used. */
      window: string;
      percentLeft: number;
      resetsAt: string | null;
      observedAt: string;
      source: BudgetSource;
      stale: boolean;
      /** At the storage cap, additional windows may have been omitted. */
      incomplete?: true;
    }
  | { platform: Platform; state: 'unknown' };

export interface QuotaWindow {
  window: string;
  usedPercent: number;
  windowMinutes: number | null;
  resetsAt: string | null;
  source: BudgetSource;
  observedAt: string;
  stale: boolean;
  /** At the storage cap, additional windows may have been omitted. */
  incomplete: boolean;
}

export interface PlatformQuota {
  platform: Platform;
  headroom: Headroom;
  windows: QuotaWindow[];
}

/** An earlier reading of a window, from its current period. */
export interface UsageSample {
  platform: Platform;
  window: string;
  usedPercent: number;
  resetsAt: string;
  observedAt: string;
}

/** One reading as the audit log keeps it (#273). */
export interface BudgetReading {
  at: string;
  /** When a polled read began, up to 20 s before `at`: use since then may be missing. */
  beganAt?: string;
  source: BudgetSource;
  windows: { window: string; usedPercent: number; resetsAt: string | null }[];
}

/** What the quota report is worked out from, all read at `now`. */
export interface QuotaSnapshot {
  now: Date;
  platforms: PlatformQuota[];
  /** Oldest first. */
  history: UsageSample[];
}

interface Row {
  window: string;
  used_percent: number;
  window_minutes: number | null;
  resets_at: string | null;
  source: string;
  observed_at: string;
}

export class Budget {
  private readonly store: Store;
  private readonly now: () => Date;

  constructor(store: Store, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  /**
   * Replaces the platform's reading with these windows, and audits it.
   * `sessionId`: the session that reported it, for a self-reported reading.
   * `beganAt`: when the read began, for a polled one.
   */
  record(
    platform: Platform,
    source: BudgetSource,
    windows: readonly BudgetWindow[],
    sessionId?: string,
    beganAt?: string,
  ): void {
    // Repeated names refer to the same window. Keep the more used reading.
    const byName = new Map<string, BudgetWindow>();
    for (const w of windows) {
      const seen = byName.get(w.window);
      if (!seen || w.usedPercent > seen.usedPercent) byName.set(w.window, w);
    }
    const unique = [...byName.values()];
    if (unique.length > BUDGET.maxWindows) {
      unique.sort((a, b) => b.usedPercent - a.usedPercent);
    }
    const kept = unique.slice(0, BUDGET.maxWindows);
    const observedAt = this.now().toISOString();
    this.store.transaction(() => {
      this.recordHistory(platform, kept, observedAt);
      this.store.db.prepare('DELETE FROM platform_budget WHERE platform = ?').run(platform);
      const insert = this.store.db.prepare(
        `INSERT INTO platform_budget
           (platform, window, used_percent, window_minutes, resets_at, source, observed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      );
      for (const w of kept) {
        insert.run(
          platform,
          w.window,
          clampPercent(w.usedPercent),
          w.windowMinutes,
          w.resetsAt,
          source,
          observedAt,
        );
      }
      this.store.appendEvent({
        kind: 'budget.reading',
        platform,
        sessionId: sessionId ?? null,
        data: {
          source,
          ...(beganAt ? { beganAt } : {}),
          windows: kept.map((w) => ({
            window: w.window,
            usedPercent: clampPercent(w.usedPercent),
            resetsAt: w.resetsAt,
          })),
        },
      });
    });
  }

  /**
   * Keeps a sample of each window, at most one per `everyMs`. A window that
   * has reset since its last reading starts over, so its samples never span
   * a reset. Runs before the last reading is replaced, to compare with it.
   */
  private recordHistory(
    platform: Platform,
    windows: readonly BudgetWindow[],
    observedAt: string,
  ): void {
    const { db } = this.store;
    const { maxAgeMs, everyMs, maxPerPlatform, resetSlackMs, dropPoints } = BUDGET.history;
    const nowMs = new Date(observedAt).getTime();
    // Samples from the future: the clock was set back.
    db.prepare(
      'DELETE FROM platform_budget_history WHERE platform = ? AND (observed_at < ? OR observed_at > ?)',
    ).run(platform, new Date(nowMs - maxAgeMs).toISOString(), observedAt);
    const last = new Map(this.rowsFor(platform).map((row) => [row.window, row.used_percent]));
    const history = this.history(platform);
    for (const w of windows) {
      const samples = history.filter((s) => s.window === w.window);
      const newest = samples.at(-1);
      const used = clampPercent(w.usedPercent);
      const before = Math.max(last.get(w.window) ?? 0, newest?.usedPercent ?? 0);
      const reset =
        !w.resetsAt ||
        used < before - dropPoints ||
        samples.some((s) => Math.abs(msBetween(s.resetsAt, w.resetsAt ?? '')) > resetSlackMs);
      if (reset) {
        db.prepare('DELETE FROM platform_budget_history WHERE platform = ? AND window = ?').run(
          platform,
          w.window,
        );
      }
      if (!w.resetsAt) continue;
      if (!reset && newest && msBetween(newest.observedAt, observedAt) < everyMs) continue;
      db.prepare(
        `INSERT INTO platform_budget_history (platform, window, used_percent, resets_at, observed_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(platform, w.window, used, w.resetsAt, observedAt);
    }
    db.prepare(
      `DELETE FROM platform_budget_history WHERE platform = ? AND rowid NOT IN (
         SELECT rowid FROM platform_budget_history WHERE platform = ?
         ORDER BY observed_at DESC LIMIT ?)`,
    ).run(platform, platform, maxPerPlatform);
  }

  private history(platform: Platform): UsageSample[] {
    return this.store.db
      .prepare(
        `SELECT platform, window, used_percent AS usedPercent, resets_at AS resetsAt,
           observed_at AS observedAt
         FROM platform_budget_history WHERE platform = ? ORDER BY observed_at`,
      )
      .all(platform) as unknown as UsageSample[];
  }

  /**
   * A platform's readings from `from` to `to`, both included, oldest first.
   * Skips one with an unknown source or a bad `beganAt`, and a window whose
   * numbers can't be read: a gap is better than a wrong number (#273).
   */
  readingsBetween(platform: Platform, from: Date, to: Date): BudgetReading[] {
    const rows = this.store.db
      .prepare(
        `SELECT at, data FROM events
         WHERE platform = ? AND kind = 'budget.reading' AND at >= ? AND at <= ?
         ORDER BY at, id`,
      )
      .all(platform, from.toISOString(), to.toISOString()) as { at: string; data: string }[];
    return rows.flatMap(({ at, data }) => {
      const { source, windows, beganAt } = JSON.parse(data) as Record<string, unknown>;
      if (typeof source !== 'string' || !isSource(source) || !Array.isArray(windows)) return [];
      if (beganAt === undefined) return [{ at, source, windows: windows.filter(isReadingWindow) }];
      if (typeof beganAt !== 'string' || Number.isNaN(Date.parse(beganAt))) return [];
      return [{ at, beganAt, source, windows: windows.filter(isReadingWindow) }];
    });
  }

  /** Whether a session has made `limit` readings in the last hour (the `report_usage` cap). */
  reportsSince(sessionId: string, limit: number): boolean {
    const since = new Date(this.now().getTime() - 60 * 60_000);
    return this.store.countEvents({ kind: 'budget.reading', since, sessionId }) >= limit;
  }

  /**
   * The platform's headroom: its tightest window that hasn't reset since it
   * was read. Unknown with no reading, or once every window has reset (the
   * old numbers no longer say anything).
   */
  headroom(platform: Platform): Headroom {
    return this.headroomFromRows(platform, this.rowsFor(platform), this.now().getTime());
  }

  /** All stored windows (and tightest live headroom) for one platform. */
  quota(platform: Platform): PlatformQuota {
    return this.quotaFromRows(platform, this.rowsFor(platform), this.now().getTime());
  }

  /** All stored windows across the requested platforms, even with no live sessions. */
  allQuota(platforms: readonly Platform[] = PLATFORMS): PlatformQuota[] {
    const nowMs = this.now().getTime();
    const byPlatform = new Map<Platform, Row[]>();
    const rows = this.store.db
      .prepare('SELECT * FROM platform_budget ORDER BY used_percent DESC, window ASC')
      .all() as unknown as (Row & { platform: Platform })[];
    for (const row of rows) {
      const list = byPlatform.get(row.platform);
      if (list) list.push(row);
      else byPlatform.set(row.platform, [row]);
    }
    return platforms.map((platform) =>
      this.quotaFromRows(platform, byPlatform.get(platform) ?? [], nowMs),
    );
  }

  /** The platforms' windows and samples, for `quotaReport`. */
  snapshot(platforms: readonly Platform[] = PLATFORMS): QuotaSnapshot {
    return {
      now: this.now(),
      platforms: this.allQuota(platforms),
      history: platforms.flatMap((platform) => this.history(platform)),
    };
  }

  /** Whether `platform` has no valid reading, or any window stale or reset since read. */
  needsRefresh(platform: Platform): boolean {
    const rows = this.rowsFor(platform);
    const nowMs = this.now().getTime();
    const windows = this.toWindows(rows, nowMs);
    return rows.length === 0 || windows.length < rows.length || windows.some((w) => w.stale);
  }

  private rowsFor(platform: Platform): Row[] {
    return this.store.db
      .prepare(
        'SELECT * FROM platform_budget WHERE platform = ? ORDER BY used_percent DESC, window ASC',
      )
      .all(platform) as unknown as Row[];
  }

  private toWindows(rows: readonly Row[], nowMs: number): QuotaWindow[] {
    const incomplete = rows.length === BUDGET.maxWindows;
    const windows: QuotaWindow[] = [];
    for (const row of rows) {
      if (!isSource(row.source)) continue;
      windows.push({
        window: row.window,
        usedPercent: row.used_percent,
        windowMinutes: row.window_minutes,
        resetsAt: row.resets_at,
        source: row.source,
        observedAt: row.observed_at,
        stale: isStaleRow(row, row.source, nowMs),
        incomplete,
      });
    }
    return windows;
  }

  private quotaFromRows(platform: Platform, rows: readonly Row[], nowMs: number): PlatformQuota {
    return {
      platform,
      headroom: this.headroomFromRows(platform, rows, nowMs),
      windows: this.toWindows(rows, nowMs),
    };
  }

  private headroomFromRows(platform: Platform, rows: readonly Row[], nowMs: number): Headroom {
    const live = rows.filter((row) => !hasResetSinceObserved(row, nowMs));
    const tightest = live.reduce<Row | undefined>(
      (most, row) => (!most || row.used_percent > most.used_percent ? row : most),
      undefined,
    );
    if (!tightest || !isSource(tightest.source)) return { platform, state: 'unknown' };
    const source = tightest.source;
    return {
      platform,
      state: 'known',
      window: tightest.window,
      percentLeft: Math.round(100 - tightest.used_percent),
      resetsAt: tightest.resets_at,
      observedAt: tightest.observed_at,
      source,
      stale: isAgeStale(tightest.observed_at, source, nowMs),
      ...(rows.length === BUDGET.maxWindows ? { incomplete: true } : {}),
    };
  }
}

/**
 * One line for Slack or an agent, e.g. "Codex: 76% left in its 30-day
 * window, resets Dec 30, 8:13 AM (read Dec 29, 8:13 AM)". `time` formats the times.
 */
export function headroomLine(headroom: Headroom, time: (iso: string) => string): string {
  const name = PLATFORM_STYLE[headroom.platform].label;
  if (headroom.state === 'unknown') return `${name}: quota left unknown`;
  const resets = headroom.resetsAt ? `, resets ${time(headroom.resetsAt)}` : '';
  const reported = headroom.source === 'self-reported';
  const self = reported ? ' (self-reported)' : '';
  const observed = headroom.stale
    ? ` (stale: read ${time(headroom.observedAt)})`
    : ` (read ${time(headroom.observedAt)})`;
  // A self-reported window name is an agent's words: quoted, like a card's purpose.
  const window = reported ? JSON.stringify(headroom.window) : headroom.window;
  const coverage = headroom.incomplete ? ' (incomplete coverage)' : '';
  return `${name}: ${headroom.percentLeft}% left in its ${window} window${resets}${self}${observed}${coverage}`;
}

/**
 * A warning when the platform a task goes to has a quota window at its hard
 * stop (#202), even if only one of its pools or models does:
 * undefined with room left, or when its quota isn't known. A stale reading
 * still counts, as usage only grows until its window resets. It never blocks.
 */
export function hardStopWarning(headroom: Headroom): string | undefined {
  if (headroom.state === 'unknown' || headroom.percentLeft > BUDGET.hardStopPercentLeft) {
    return undefined;
  }
  const used = 100 - BUDGET.hardStopPercentLeft;
  return (
    `${PLATFORM_STYLE[headroom.platform].label} has a quota window at its hard stop (${used}% or ` +
    'more used), so the task may wait unclaimed until it resets.'
  );
}

/** A short date and time in the broker's time zone, e.g. "Dec 30, 8:13 AM". */
export function shortTime(iso: string): string {
  return new Date(iso).toLocaleString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function clampPercent(value: number): number {
  return Math.min(100, Math.max(0, value));
}

function msBetween(from: string, to: string): number {
  return new Date(to).getTime() - new Date(from).getTime();
}

function isSource(value: string): value is BudgetSource {
  return Object.hasOwn(BUDGET.staleMs, value);
}

function isReadingWindow(value: unknown): value is BudgetReading['windows'][number] {
  if (typeof value !== 'object' || value === null) return false;
  const { window, usedPercent, resetsAt } = value as Record<string, unknown>;
  return (
    typeof window === 'string' &&
    typeof usedPercent === 'number' &&
    usedPercent >= 0 &&
    usedPercent <= 100 &&
    (resetsAt === null || typeof resetsAt === 'string')
  );
}

function isAgeStale(observedAt: string, source: BudgetSource, nowMs: number): boolean {
  const observedMs = new Date(observedAt).getTime();
  // A reading dated in the future (e.g. clock set back) is not fresh (#402).
  return (
    !Number.isFinite(observedMs) ||
    observedMs > nowMs ||
    nowMs - observedMs > BUDGET.staleMs[source]
  );
}

function hasResetSinceObserved(row: Row, nowMs: number): boolean {
  if (!row.resets_at) return false;
  const resetsMs = new Date(row.resets_at).getTime();
  const observedMs = new Date(row.observed_at).getTime();
  return Number.isFinite(resetsMs) && Number.isFinite(observedMs)
    ? resetsMs > observedMs && resetsMs <= nowMs
    : false;
}

function isStaleRow(row: Row, source: BudgetSource, nowMs: number): boolean {
  return isAgeStale(row.observed_at, source, nowMs) || hasResetSinceObserved(row, nowMs);
}
