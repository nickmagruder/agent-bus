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
  /** At most this many windows per reading. */
  maxWindows: 6,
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
   */
  record(
    platform: Platform,
    source: BudgetSource,
    windows: readonly BudgetWindow[],
    sessionId?: string,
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
          windows: kept.map((w) => ({
            window: w.window,
            usedPercent: clampPercent(w.usedPercent),
            resetsAt: w.resetsAt,
          })),
        },
      });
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

function isSource(value: string): value is BudgetSource {
  return Object.hasOwn(BUDGET.staleMs, value);
}

function isAgeStale(observedAt: string, source: BudgetSource, nowMs: number): boolean {
  const observedMs = new Date(observedAt).getTime();
  return !Number.isFinite(observedMs) || nowMs - observedMs > BUDGET.staleMs[source];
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
