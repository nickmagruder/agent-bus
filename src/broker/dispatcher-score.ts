import type { Platform } from '../shared/platform.ts';
import type { TaskWork, UsageEstimate } from '../shared/task-usage.ts';
import type { AGY_POOLS } from './agy-limits.ts';
import {
  BUDGET,
  type BudgetSource,
  type PlatformQuota,
  type QuotaSnapshot,
  type QuotaWindow,
  type UsageSample,
} from './budget.ts';
import {
  QUOTA_REPORT,
  quotaReport,
  windowLength,
  withoutFloatNoise,
  type QuotaReportRow,
} from './quota-report.ts';
import type { TaskMode } from './task-store.ts';
import type { UsageGroup } from './task-usage.ts';
import { TASK_LIMITS } from './tasks.ts';

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;
const UNKNOWN = 'unknown';

type AgyPool = (typeof AGY_POOLS)[number];

const GEMINI_MODEL = /(?:^|[^a-z0-9])gemini(?:$|[^a-z])/i;
const CLAUDE_OR_GPT_MODEL = /(?:^|[^a-z0-9])(?:claude|chatgpt|gpt|sonnet|opus|haiku)(?:$|[^a-z])/i;

/** Thresholds for dispatcher route scoring (`docs/dispatcher.md` "Scoring"). */
export const DISPATCH_SCORING = {
  /** No new work once projected use hits this percent. */
  hardStopPercent: 95,
  /** Lower stop for a `hard` item whose window will not reset before it ends. */
  hardTierStopPercent: 90,
  /** Assumed duration of a `hard` item (stands in for clankers cost classes C3/C4). */
  hardTierDurationMs: 5 * HOUR_MS,
} as const;

export type WorkType = NonNullable<TaskWork['workType']>;
export type WorkTier = NonNullable<TaskWork['workTier']>;

export interface DispatchRoute {
  platform: Platform;
  model?: string | undefined;
  effort?: string | undefined;
  estimate?: UsageEstimate | undefined;
}

export interface TriedRoute {
  platform: Platform;
  model?: string | null | undefined;
  effort?: string | null | undefined;
}

/** Another open item on a platform whose estimate counts in full until it closes. */
export interface OpenItemLoad {
  platform: Platform;
  model?: string | null | undefined;
  effort?: string | null | undefined;
  workType?: WorkType | null | undefined;
  tier?: WorkTier | null | undefined;
  estimate?: UsageEstimate | undefined;
}

export interface ScoreRoutesInput {
  mode: TaskMode;
  workType?: WorkType | null | undefined;
  tier?: WorkTier | null | undefined;
  routes: readonly DispatchRoute[];
  snapshot: QuotaSnapshot;
  openCounts?: Readonly<Partial<Record<Platform, number>>> | undefined;
  maxOpenPerTarget?: number | undefined;
  /** Other open items (excluding the item being scored). */
  openItems?: readonly OpenItemLoad[] | undefined;
  usageGroups?: readonly UsageGroup[] | undefined;
  tried?: readonly TriedRoute[] | undefined;
  /** Enables reusing a tried route only when `mode === 'read_only'` and no untried route fits. */
  isRetry?: boolean | undefined;
  /** The same for either mode, once the Orchestrator released the item. */
  isReleased?: boolean | undefined;
  /** Routes that not even a retry or a release may use again. */
  barred?: readonly TriedRoute[] | undefined;
  /** Platforms with a session seen recently that can claim the task (tie-break only). */
  recentSessions?: Readonly<Partial<Record<Platform, boolean>>> | undefined;
}

export type SkipReason = 'queue_full' | 'already_tried' | 'hard_stop' | 'unknown_cost_conflict';

export type WindowUnknownReason = 'no_reading' | 'stale' | 'reset_since_observed' | 'no_balance';

export type CostSource = 'history' | 'estimate' | 'unknown';

export interface WindowEvaluation {
  window: string | null;
  source: BudgetSource | null;
  stale: boolean;
  usedPercent: number | null;
  hardStopPercent: number;
  burnToResetPercent: number;
  openEstimatePercent: number;
  costPercent: number;
  costSource: CostSource;
  projectedUsedPercent: number | null;
  balancePoints: number | null;
  resetsAt: string | null;
  unknownReason: WindowUnknownReason | null;
}

export interface RankedRoute {
  route: DispatchRoute;
  routeIndex: number;
  /** Lowest adjusted balance across all windows; null when any window lacks a known balance. */
  score: number | null;
  quotaUnknown: boolean;
  costUnknown: boolean;
  triedFallback: boolean;
  /** Earliest reset among binding window(s), used to break ties. */
  resetsAt: string | null;
  recentSession: boolean;
  windows: WindowEvaluation[];
  notes: string[];
}

export interface SkippedRoute {
  route: DispatchRoute;
  routeIndex: number;
  reason: SkipReason;
  detail: string;
  /** Latest reset among blocking windows for `hard_stop` (null if any blocker has no reset). */
  resetsAt: string | null;
  windows: WindowEvaluation[];
}

export interface ScoreRoutesResult {
  ranked: RankedRoute[];
  skipped: SkippedRoute[];
  /** Earliest reset across skipped `hard_stop` routes, for waiting queues. */
  earliestResetAt: string | null;
}

interface ResolvedCost {
  byWindow: Map<string, { percent: number; source: CostSource }>;
  costUnknown: boolean;
}

interface PlatformOpenLoad {
  byWindow: Map<string, number>;
  hasUnknownCost: boolean;
}

interface PlatformWindowState {
  rows: QuotaReportRow[];
  rawByName: Map<string, QuotaWindow>;
  windowNames: string[];
}

/**
 * Ranks an item's candidate routes by adjusted quota balance, returning skipped
 * routes with broker-authored reasons (`docs/dispatcher.md` "Scoring"). Pure:
 * reads its inputs without mutating them and makes no trust or approval changes.
 */
export function scoreRoutes(input: ScoreRoutesInput): ScoreRoutesResult {
  const {
    mode,
    workType = null,
    tier = null,
    routes,
    snapshot,
    openCounts = {},
    maxOpenPerTarget = TASK_LIMITS.openPerTarget,
    openItems = [],
    usageGroups = [],
    tried = [],
    isRetry = false,
    isReleased = false,
    barred = [],
    recentSessions = {},
  } = input;

  const nowMs = snapshot.now.getTime();
  const reportRows = quotaReport(snapshot).rows;
  const barredKeys = new Set(barred.map(routeKey));
  const triedKeys = new Set([...tried, ...barred].map(routeKey));
  const allowTriedFallback = isReleased || (mode === 'read_only' && isRetry);
  const windowStates = indexPlatformWindows(snapshot.platforms, reportRows);
  const openLoadCache = new Map<string, PlatformOpenLoad>();

  const ranked: RankedRoute[] = [];
  const skipped: SkippedRoute[] = [];

  routes.forEach((route, routeIndex) => {
    const agyPool = route.platform === 'antigravity' ? agyPoolForModel(route.model) : null;
    const platformState = windowStates.get(route.platform) ?? emptyState();
    const state = agyPool === null ? platformState : filterAgyPoolState(platformState, agyPool);
    const openCount = openCounts[route.platform] ?? 0;
    if (openCount >= maxOpenPerTarget) {
      skipped.push({
        route,
        routeIndex,
        reason: 'queue_full',
        detail: `${openCount} open tasks (limit ${maxOpenPerTarget})`,
        resetsAt: null,
        windows: [],
      });
      return;
    }

    const wasTried = triedKeys.has(routeKey(route));
    if (wasTried && (!allowTriedFallback || barredKeys.has(routeKey(route)))) {
      skipped.push({
        route,
        routeIndex,
        reason: 'already_tried',
        detail: 'route already tried',
        resetsAt: null,
        windows: [],
      });
      return;
    }

    const openLoadKey = `${route.platform}:${agyPool ?? 'all'}`;
    const openLoad =
      openLoadCache.get(openLoadKey) ??
      computeOpenLoad(route.platform, state.windowNames, openItems, usageGroups, agyPool);
    openLoadCache.set(openLoadKey, openLoad);

    const candidateCost = resolveCost(
      {
        platform: route.platform,
        model: route.model,
        effort: route.effort,
        workType,
        tier,
        estimate: route.estimate,
      },
      state.windowNames,
      usageGroups,
    );

    const evaluations = evaluateWindows(
      route.platform,
      state,
      snapshot.history,
      nowMs,
      tier,
      openLoad,
      candidateCost,
    );

    const blockers = evaluations.filter(
      (ev) => ev.projectedUsedPercent !== null && ev.projectedUsedPercent >= ev.hardStopPercent,
    );
    if (blockers.length > 0) {
      skipped.push({
        route,
        routeIndex,
        reason: 'hard_stop',
        detail: describeBlockers(blockers),
        resetsAt: routeBlockingReset(blockers),
        windows: evaluations,
      });
      return;
    }

    if (candidateCost.costUnknown && openLoad.hasUnknownCost) {
      skipped.push({
        route,
        routeIndex,
        reason: 'unknown_cost_conflict',
        detail: 'unknown cost cannot run beside another item of unknown cost on this platform',
        resetsAt: null,
        windows: evaluations,
      });
      return;
    }

    const balances = evaluations.flatMap((ev) =>
      ev.balancePoints === null ? [] : [ev.balancePoints],
    );
    const quotaUnknown =
      evaluations.some((ev) => ev.unknownReason !== null) || balances.length < evaluations.length;
    const score = quotaUnknown ? null : Math.min(...balances);

    const notes = buildNotes(
      evaluations,
      candidateCost.costUnknown,
      openLoad.hasUnknownCost,
      wasTried,
    );
    ranked.push({
      route,
      routeIndex,
      score,
      quotaUnknown,
      costUnknown: candidateCost.costUnknown,
      triedFallback: wasTried,
      resetsAt: bindingReset(evaluations, score, nowMs),
      recentSession: recentSessions[route.platform] === true,
      windows: evaluations,
      notes,
    });
  });

  const hasUntriedFit = ranked.some((entry) => !entry.triedFallback);
  const eligible: RankedRoute[] = [];
  let movedTried = false;
  for (const entry of ranked) {
    if (hasUntriedFit && entry.triedFallback) {
      skipped.push({
        route: entry.route,
        routeIndex: entry.routeIndex,
        reason: 'already_tried',
        detail: 'route already tried; untried route fits',
        resetsAt: null,
        windows: entry.windows,
      });
      movedTried = true;
    } else {
      eligible.push(entry);
    }
  }
  if (movedTried) {
    skipped.sort((a, b) => a.routeIndex - b.routeIndex);
  }
  eligible.sort(compareRanked);

  return {
    ranked: eligible,
    skipped,
    earliestResetAt: earliestReset(skipped),
  };
}

function emptyState(): PlatformWindowState {
  return { rows: [], rawByName: new Map(), windowNames: [] };
}

function agyPoolForModel(model: string | null | undefined): AgyPool | null {
  if (typeof model !== 'string' || model.trim() === '') return null;
  const isGemini = GEMINI_MODEL.test(model);
  const isClaudeOrGpt = CLAUDE_OR_GPT_MODEL.test(model);
  if (isGemini === isClaudeOrGpt) return null;
  return isGemini ? 'Gemini' : 'Claude and GPT';
}

function windowInAgyPool(window: string | null, pool: AgyPool): boolean {
  return window === pool || (window !== null && window.startsWith(`${pool} `));
}

function filterAgyPoolState(state: PlatformWindowState, pool: AgyPool): PlatformWindowState {
  const rawByName = new Map<string, QuotaWindow>();
  for (const [name, window] of state.rawByName) {
    if (windowInAgyPool(name, pool)) rawByName.set(name, window);
  }
  return {
    rows: state.rows.filter((row) => windowInAgyPool(row.window, pool)),
    rawByName,
    windowNames: state.windowNames.filter((name) => windowInAgyPool(name, pool)),
  };
}

function indexPlatformWindows(
  platforms: readonly PlatformQuota[],
  reportRows: readonly QuotaReportRow[],
): Map<Platform, PlatformWindowState> {
  const states = new Map<Platform, PlatformWindowState>();
  for (const entry of platforms) {
    const rawByName = new Map(entry.windows.map((w) => [w.window, w]));
    states.set(entry.platform, {
      rows: [],
      rawByName,
      windowNames: entry.windows.map((w) => w.window),
    });
  }
  for (const row of reportRows) {
    const state = states.get(row.platform) ?? emptyState();
    state.rows.push(row);
    states.set(row.platform, state);
  }
  return states;
}

function evaluateWindows(
  platform: Platform,
  state: PlatformWindowState,
  history: readonly UsageSample[],
  nowMs: number,
  tier: WorkTier | null,
  openLoad: PlatformOpenLoad,
  candidateCost: ResolvedCost,
): WindowEvaluation[] {
  if (state.rows.length === 0) {
    return [
      {
        window: null,
        source: null,
        stale: false,
        usedPercent: null,
        hardStopPercent: hardStopFor(tier, null, nowMs),
        burnToResetPercent: 0,
        openEstimatePercent: 0,
        costPercent: 0,
        costSource: 'unknown',
        projectedUsedPercent: null,
        balancePoints: null,
        resetsAt: null,
        unknownReason: 'no_reading',
      },
    ];
  }

  return state.rows.map((row) =>
    evaluateOneWindow(
      platform,
      row,
      state.rawByName,
      history,
      nowMs,
      tier,
      openLoad,
      candidateCost,
    ),
  );
}

function evaluateOneWindow(
  platform: Platform,
  row: QuotaReportRow,
  rawByName: ReadonlyMap<string, QuotaWindow>,
  history: readonly UsageSample[],
  nowMs: number,
  tier: WorkTier | null,
  openLoad: PlatformOpenLoad,
  candidateCost: ResolvedCost,
): WindowEvaluation {
  const raw = row.window === null ? undefined : rawByName.get(row.window);
  const resetsAt = row.resetsAt;
  const hardStopPercent = hardStopFor(tier, resetsAt, nowMs);
  const cost = row.window === null ? undefined : candidateCost.byWindow.get(row.window);
  const costPercent = cost?.percent ?? 0;
  const costSource = cost?.source ?? 'unknown';
  const openEstimatePercent = row.window === null ? 0 : (openLoad.byWindow.get(row.window) ?? 0);

  if (row.source === null || !raw) {
    return {
      window: row.window,
      source: null,
      stale: false,
      usedPercent: null,
      hardStopPercent,
      burnToResetPercent: 0,
      openEstimatePercent,
      costPercent,
      costSource,
      projectedUsedPercent: null,
      balancePoints: null,
      resetsAt,
      unknownReason: 'no_reading',
    };
  }

  const usedPercent = clampPercent(raw.usedPercent);
  const observedMs = Date.parse(raw.observedAt);
  const resetMs = parseTime(raw.resetsAt);
  const resetSinceObserved =
    resetMs !== null &&
    (resetMs <= nowMs || (Number.isFinite(observedMs) && resetMs <= observedMs));

  if (resetSinceObserved) {
    return {
      window: row.window,
      source: row.source,
      stale: true,
      usedPercent,
      hardStopPercent,
      burnToResetPercent: 0,
      openEstimatePercent,
      costPercent,
      costSource,
      projectedUsedPercent: null,
      balancePoints: null,
      resetsAt,
      unknownReason: 'reset_since_observed',
    };
  }

  if (row.stale) {
    // An old reading never proves room, but an unreset window already at the
    // stop stays blocked until it resets (standards/agent-comms.md).
    const knownAtStop =
      Number.isFinite(observedMs) &&
      observedMs <= nowMs &&
      resetMs !== null &&
      resetMs > nowMs &&
      usedPercent >= hardStopPercent;
    return {
      window: row.window,
      source: row.source,
      stale: true,
      usedPercent,
      hardStopPercent,
      burnToResetPercent: 0,
      openEstimatePercent,
      costPercent,
      costSource,
      projectedUsedPercent: knownAtStop ? usedPercent : null,
      balancePoints: null,
      resetsAt,
      unknownReason: 'stale',
    };
  }

  const burnToResetPercent = computeBurnToReset(platform, raw, history, observedMs, resetMs);
  const projectedUsedPercent = withoutFloatNoise(
    usedPercent + burnToResetPercent + openEstimatePercent + costPercent,
  );
  const balancePoints =
    row.balancePoints === null
      ? null
      : withoutFloatNoise(row.balancePoints - openEstimatePercent - costPercent);

  return {
    window: row.window,
    source: row.source,
    stale: false,
    usedPercent,
    hardStopPercent,
    burnToResetPercent,
    openEstimatePercent,
    costPercent,
    costSource,
    projectedUsedPercent,
    balancePoints,
    resetsAt,
    unknownReason: balancePoints === null ? 'no_balance' : null,
  };
}

function computeBurnToReset(
  platform: Platform,
  raw: QuotaWindow,
  history: readonly UsageSample[],
  observedMs: number,
  resetMs: number | null,
): number {
  if (!Number.isFinite(observedMs) || resetMs === null || resetMs <= observedMs) return 0;
  const lengthMs = windowLength(raw);
  const minSpan =
    lengthMs !== null && lengthMs < DAY_MS
      ? QUOTA_REPORT.minSpanMs.short
      : QUOTA_REPORT.minSpanMs.long;
  const used = clampPercent(raw.usedPercent);

  const samePeriod = history
    .filter((sample) => {
      if (sample.platform !== platform || sample.window !== raw.window) return false;
      const sampleMs = parseTime(sample.observedAt);
      const sampleResetMs = parseTime(sample.resetsAt);
      if (sampleMs === null || sampleResetMs === null) return false;
      return (
        sampleMs < observedMs &&
        Math.abs(sampleResetMs - resetMs) <= BUDGET.history.resetSlackMs &&
        sample.usedPercent <= used + BUDGET.history.dropPoints
      );
    })
    .sort((a, b) => Date.parse(a.observedAt) - Date.parse(b.observedAt));

  const recentIndex = samePeriod.findLastIndex(
    (sample) => observedMs - Date.parse(sample.observedAt) >= minSpan,
  );
  const recent = samePeriod[recentIndex];
  if (!recent) return 0;

  const rise = withoutFloatNoise(used - recent.usedPercent);
  if (rise < QUOTA_REPORT.minRisePoints) return 0;

  const spanHours = (observedMs - Date.parse(recent.observedAt)) / HOUR_MS;
  if (spanHours <= 0) return 0;

  const hoursToReset = (resetMs - observedMs) / HOUR_MS;
  return withoutFloatNoise((rise / spanHours) * hoursToReset);
}

function computeOpenLoad(
  platform: Platform,
  windowNames: readonly string[],
  openItems: readonly OpenItemLoad[],
  usageGroups: readonly UsageGroup[],
  agyPool: AgyPool | null,
): PlatformOpenLoad {
  const byWindow = new Map<string, number>();
  let hasUnknownCost = false;
  for (const item of openItems) {
    if (item.platform !== platform) continue;
    if (agyPool !== null) {
      const itemPool = agyPoolForModel(item.model);
      if (itemPool !== null && itemPool !== agyPool) continue;
    }
    const resolved = resolveCost(item, windowNames, usageGroups);
    if (resolved.costUnknown) hasUnknownCost = true;
    for (const [window, entry] of resolved.byWindow) {
      if (entry.percent <= 0) continue;
      byWindow.set(window, withoutFloatNoise((byWindow.get(window) ?? 0) + entry.percent));
    }
  }
  return { byWindow, hasUnknownCost };
}

function resolveCost(
  item: {
    platform: Platform;
    model?: string | null | undefined;
    effort?: string | null | undefined;
    workType?: WorkType | null | undefined;
    tier?: WorkTier | null | undefined;
    estimate?: UsageEstimate | undefined;
  },
  windowNames: readonly string[],
  usageGroups: readonly UsageGroup[],
): ResolvedCost {
  const model = item.model ?? UNKNOWN;
  const effort = item.effort ?? UNKNOWN;
  const workType = item.workType ?? UNKNOWN;
  const tier = item.tier ?? UNKNOWN;
  const group = usageGroups.find(
    (g) =>
      g.platform === item.platform &&
      g.model === model &&
      g.effort === effort &&
      g.workType === workType &&
      g.tier === tier,
  );
  const estimate = item.estimate;
  const estimatePercent =
    typeof estimate?.window === 'string' &&
    estimate.window.length > 0 &&
    isValidCost(estimate.percent)
      ? estimate.percent
      : null;
  const estimateWindow = estimatePercent === null ? null : (estimate?.window ?? null);

  const byWindow = new Map<string, { percent: number; source: CostSource }>();
  let hasKnownCost = false;

  for (const windowName of windowNames) {
    const median = group?.windows.find((w) => w.window === windowName)?.medianPoints;
    if (isValidCost(median)) {
      byWindow.set(windowName, { percent: median, source: 'history' });
      hasKnownCost = true;
    } else if (estimatePercent !== null && estimateWindow === windowName) {
      byWindow.set(windowName, { percent: estimatePercent, source: 'estimate' });
      hasKnownCost = true;
    } else {
      byWindow.set(windowName, { percent: 0, source: 'unknown' });
    }
  }

  // Without any stored windows on the platform, a valid estimate still counts as known cost.
  const costUnknown = windowNames.length === 0 ? estimatePercent === null : !hasKnownCost;
  return { byWindow, costUnknown };
}

function hardStopFor(tier: WorkTier | null, resetsAt: string | null, nowMs: number): number {
  if (tier !== 'hard') return DISPATCH_SCORING.hardStopPercent;
  const resetMs = parseTime(resetsAt);
  const resetsBeforeEnd = resetMs !== null && resetMs < nowMs + DISPATCH_SCORING.hardTierDurationMs;
  return resetsBeforeEnd ? DISPATCH_SCORING.hardStopPercent : DISPATCH_SCORING.hardTierStopPercent;
}

function buildNotes(
  evaluations: readonly WindowEvaluation[],
  costUnknown: boolean,
  openUnknownCost: boolean,
  triedFallback: boolean,
): string[] {
  const notes: string[] = [];
  const unknownReasons = [
    ...new Set(evaluations.flatMap((ev) => (ev.unknownReason ? [ev.unknownReason] : []))),
  ];
  for (const reason of unknownReasons) {
    notes.push(
      reason === 'no_reading'
        ? 'quota unknown (no reading)'
        : reason === 'stale'
          ? 'quota unknown (stale reading)'
          : reason === 'reset_since_observed'
            ? 'quota unknown (window reset since reading)'
            : 'quota balance unknown',
    );
  }
  if (costUnknown) notes.push('cost unknown');
  if (openUnknownCost) notes.push('another open item on this platform has unknown cost');
  if (triedFallback) notes.push('retrying previously tried read_only route');
  return notes;
}

function describeBlockers(blockers: readonly WindowEvaluation[]): string {
  return blockers
    .map((ev) => {
      const name = ev.window ?? 'window';
      const basis = ev.stale ? 'stale unreset reading' : 'projected';
      return `${name} ${basis} ${ev.projectedUsedPercent}% >= ${ev.hardStopPercent}%`;
    })
    .join('; ');
}

function routeBlockingReset(blockers: readonly WindowEvaluation[]): string | null {
  let latest: string | null = null;
  let latestMs = -Infinity;
  for (const ev of blockers) {
    const ms = parseTime(ev.resetsAt);
    if (ms === null) return null;
    if (ms > latestMs) {
      latestMs = ms;
      latest = ev.resetsAt;
    }
  }
  return latest;
}

function bindingReset(
  evaluations: readonly WindowEvaluation[],
  score: number | null,
  nowMs: number,
): string | null {
  const relevant =
    score === null ? evaluations : evaluations.filter((ev) => ev.balancePoints === score);
  let earliest: string | null = null;
  let earliestMs = Infinity;
  for (const ev of relevant) {
    if (ev.unknownReason === 'reset_since_observed') continue;
    const ms = parseTime(ev.resetsAt);
    if (ms !== null && ms > nowMs && ms < earliestMs) {
      earliestMs = ms;
      earliest = ev.resetsAt;
    }
  }
  return earliest;
}

function earliestReset(skipped: readonly SkippedRoute[]): string | null {
  let earliest: string | null = null;
  let earliestMs = Infinity;
  for (const item of skipped) {
    if (item.reason !== 'hard_stop') continue;
    const ms = parseTime(item.resetsAt);
    if (ms !== null && ms < earliestMs) {
      earliestMs = ms;
      earliest = item.resetsAt;
    }
  }
  return earliest;
}

function compareRanked(a: RankedRoute, b: RankedRoute): number {
  if (a.quotaUnknown !== b.quotaUnknown) return a.quotaUnknown ? 1 : -1;
  if (a.score !== b.score) {
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
  }
  const aReset = resetSortKey(a.resetsAt);
  const bReset = resetSortKey(b.resetsAt);
  if (aReset !== bReset) return aReset < bReset ? -1 : 1;
  if (a.recentSession !== b.recentSession) return a.recentSession ? -1 : 1;
  return a.routeIndex - b.routeIndex;
}

function resetSortKey(resetsAt: string | null): number {
  return parseTime(resetsAt) ?? Infinity;
}

export function routeKey(route: TriedRoute): string {
  return JSON.stringify([route.platform, route.model ?? null, route.effort ?? null]);
}

function clampPercent(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.min(100, Math.max(0, value));
}

function isValidCost(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function parseTime(iso: string | null | undefined): number | null {
  if (typeof iso !== 'string') return null;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? ms : null;
}
