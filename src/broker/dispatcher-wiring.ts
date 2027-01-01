import type { DispatchMode } from '../shared/config.ts';
import type { Platform } from '../shared/platform.ts';
import { parseSessionId } from '../shared/session-id.ts';
import { TERMINAL_TASK_STATES } from '../shared/task-states.ts';
import type { Budget } from './budget.ts';
import type { DispatchTasks } from './dispatch-tasks.ts';
import {
  routeKey,
  scoreRoutes,
  type DispatchRoute,
  type OpenItemLoad,
  type RankedRoute,
  type ScoreRoutesResult,
  type TriedRoute,
} from './dispatcher-score.ts';
import {
  Dispatcher,
  type QueuedWorkItem,
  type RouteScoreResult,
  type ShadowDecision,
  type ShadowDecisionOutcome,
  type ShadowDecisionReasonCode,
  type ShadowDecisionStore,
} from './dispatcher.ts';
import { errorMessage, type Logger } from './log.ts';
import { AGENT_CARDS } from './service.ts';
import type { SessionRecord, Store } from './store.ts';
import { TaskAttempts } from './task-attempts.ts';
import type { TaskStore } from './task-store.ts';
import { summarizeTaskUsage, TaskUsage, type UsageGroup } from './task-usage.ts';
import {
  WORK_ITEM_OPEN_STATES,
  type WorkItem,
  type WorkItemDecision,
  type WorkQueue,
  type WorkRouteScore,
} from './work-queue.ts';
import type { SqliteWorkQueueStore } from './work-queue-store.ts';

/** Lookback window for `list_task_usage` history medians fed into `scoreRoutes`. */
const USAGE_LOOKBACK_DAYS = 30;
/** A quota reading older than this, or stale, is read again before scoring in `on` mode. */
const QUOTA_FRESH_MS = 15 * 60_000;
const SHADOW_REASON_CODES: ReadonlySet<string> = new Set([
  'route_selected',
  'own_platform',
  'no_eligible_route',
  'malformed_item',
  'evaluation_error',
  'internal_error',
]);

/** What `on` mode needs besides the shadow parts (#409). */
export interface LiveDispatchDeps {
  tasks: DispatchTasks;
  hasLiveLock: () => boolean;
  refreshQuota: (platform: Platform) => Promise<unknown>;
}

export interface ShadowDispatcherDeps {
  mode: DispatchMode;
  store: Store;
  workQueue: WorkQueue;
  workQueueStore: SqliteWorkQueueStore;
  taskStore: TaskStore;
  budget: Budget;
  now?: (() => Date) | undefined;
  tickMs?: number | undefined;
  log?: Logger | undefined;
  live?: LiveDispatchDeps | undefined;
}

interface TickContext {
  readonly itemsById: ReadonlyMap<string, WorkItem>;
  readonly openItems: readonly OpenItemLoad[];
  readonly snapshot: ReturnType<Budget['snapshot']>;
  readonly usageGroups: readonly UsageGroup[];
  readonly recentSessions: readonly SessionRecord[];
}

const isObj = (v: unknown): boolean => typeof v === 'object' && v !== null;

function outcomeForReasonCode(code: string): ShadowDecisionOutcome {
  if (code === 'route_selected') return 'would_dispatch';
  if (code === 'own_platform') return 'hold_own_platform';
  if (code === 'no_eligible_route') return 'wait';
  return 'error';
}

function formatRankedReason(entry: RankedRoute): string {
  const parts = entry.score !== null ? [`balance ${entry.score}`, ...entry.notes] : entry.notes;
  return parts.length > 0 ? parts.join('; ') : 'eligible';
}

function toWorkScores(result: ScoreRoutesResult): WorkRouteScore[] {
  return [
    ...result.ranked.map((e) => ({
      platform: e.route.platform,
      balance: e.score,
      reason: formatRankedReason(e),
    })),
    ...result.skipped.map((e) => ({
      platform: e.route.platform,
      balance: null,
      reason: `${e.reason}: ${e.detail}`,
    })),
  ];
}

function fallbackScores(d: ShadowDecision): WorkRouteScore[] {
  const ranked =
    d.chosenPlatform === null ? d.fallbackOrder : [d.chosenPlatform, ...d.fallbackOrder];
  return [
    ...ranked.map((platform) => ({ platform, balance: null, reason: null })),
    ...d.skipped.map((s) => ({
      platform: s.platform,
      balance: null,
      reason: `${s.reasonCode}: ${s.reason}`,
    })),
  ];
}

function toPersistedDecision(itemId: string, d: WorkItemDecision): ShadowDecision {
  const reasonCode = SHADOW_REASON_CODES.has(d.reasonCode)
    ? (d.reasonCode as ShadowDecisionReasonCode)
    : 'internal_error';
  return {
    id: `persisted:${itemId}:${d.at}`,
    itemId,
    mode: 'shadow',
    outcome: outcomeForReasonCode(d.reasonCode),
    chosenPlatform: d.selectedPlatform,
    chosenModel: null,
    chosenEffort: null,
    fallbackOrder: [],
    skipped: [],
    reasonCode,
    reason: d.reason,
    earliestResetAt: null,
    consecutiveErrors: 0,
    decidedAt: d.at,
  };
}

function toQueuedWorkItem(item: WorkItem, store: Store): QueuedWorkItem {
  const creatorPlatform = store.getSession(item.createdBy)?.platform;
  const routes = Array.isArray(item.routes)
    ? item.routes.map((r) =>
        isObj(r)
          ? {
              platform: r.platform,
              ...(r.model !== undefined && { model: r.model }),
              ...(r.effort !== undefined && { effort: r.effort }),
              ...(typeof r.estimate?.percent === 'number' && Number.isFinite(r.estimate.percent)
                ? { estimate: r.estimate.percent }
                : {}),
            }
          : r,
      )
    : (item.routes as unknown as QueuedWorkItem['routes']);
  return {
    id: item.id,
    project: item.project,
    priority: item.priority,
    ...(creatorPlatform !== undefined && { creatorPlatform }),
    ...(item.dependsOn !== undefined && {
      dependsOn: item.dependsOn as unknown as QueuedWorkItem['dependsOn'],
    }),
    routes,
  };
}

function toOpenLoad(
  item: WorkItem,
  platform: Platform,
  model?: string | null,
  effort?: string | null,
): OpenItemLoad {
  const route = (Array.isArray(item.routes) ? item.routes : []).find(
    (r) => isObj(r) && r.platform === platform,
  );
  // Nick can re-route to a platform the item doesn't list: its cost is unknown.
  const estimate = route && (route.estimate ?? item.work.estimate ?? undefined);
  return {
    platform,
    model: model ?? route?.model ?? null,
    effort: effort ?? route?.effort ?? null,
    workType: item.work.workType,
    tier: item.work.workTier,
    ...(estimate !== undefined && { estimate }),
  };
}

function buildOpenItemLoads(
  items: readonly WorkItem[],
  workQueueStore: SqliteWorkQueueStore,
  taskStore: TaskStore,
): OpenItemLoad[] {
  const loads: OpenItemLoad[] = [];
  for (const item of items) {
    if (!WORK_ITEM_OPEN_STATES.has(item.state) || item.outsideWork) continue;
    for (const link of workQueueStore.listTasks(item.id)) {
      const task = taskStore.getTask(link.taskId);
      if (!task || TERMINAL_TASK_STATES.has(task.state)) continue;
      loads.push(toOpenLoad(item, task.targetPlatform, link.model, link.effort));
    }
  }
  return loads;
}

/**
 * Wires the `Dispatcher` (#408 Part 2) to SQLite work items, `scoreRoutes`,
 * live `Budget`, `TaskUsage` history medians, and recent sessions. Tasks are
 * created only through `live`, in `on` mode; it can't approve one or start a
 * worker.
 */
export function createShadowDispatcher(deps: ShadowDispatcherDeps): Dispatcher {
  const now = deps.now ?? (() => new Date());
  const live = deps.mode === 'on' ? deps.live : undefined;
  const taskUsage = new TaskUsage({
    store: deps.store,
    budget: deps.budget,
    attempts: new TaskAttempts(deps.store),
    tasks: deps.taskStore,
    now,
  });

  // Per-tick state (ticks never overlap inside Dispatcher).
  let tickContext: TickContext | null = null;
  const pendingScores = new Map<string, WorkRouteScore[]>();
  const latestByItem = new Map<string, ShadowDecision>();

  const loadTickContext = (tickNow: Date, items: readonly WorkItem[]): TickContext => ({
    itemsById: new Map(items.map((item) => [item.id, item])),
    openItems: buildOpenItemLoads(items, deps.workQueueStore, deps.taskStore),
    snapshot: { ...deps.budget.snapshot(), now: tickNow },
    usageGroups: summarizeTaskUsage(taskUsage.recent({ days: USAGE_LOOKBACK_DAYS }).items),
    recentSessions: deps.store.sessionsSeenSince(
      new Date(tickNow.getTime() - AGENT_CARDS.seenWithinMs),
    ),
  });

  const decisionStore: ShadowDecisionStore = {
    record(decision) {
      const cached = pendingScores.get(decision.itemId);
      pendingScores.delete(decision.itemId);
      const scores = decision.outcome === 'error' ? [] : (cached ?? fallbackScores(decision));

      let persisted = false;
      if (decision.itemId !== 'unknown') {
        const current = deps.workQueueStore.getById(decision.itemId);
        if (current && WORK_ITEM_OPEN_STATES.has(current.state)) {
          deps.workQueue.recordDecision(decision.itemId, {
            at: decision.decidedAt,
            selectedPlatform: decision.chosenPlatform,
            reasonCode: decision.reasonCode,
            reason: decision.reason,
            scores,
          });
          // Three errors in a row: the Orchestrator looks at it before another try.
          if (live && decision.reasonCode === 'internal_error') {
            deps.workQueue.holdQueued(decision.itemId, 'internal_error', decision.reason);
          }
          persisted = true;
        }
        latestByItem.set(decision.itemId, decision);
      }

      // Metadata-only audit event: IDs, codes, platforms and scores, never text.
      deps.store.appendEvent({
        kind: live ? 'dispatcher.decision' : 'dispatcher.shadow_decision',
        data: {
          item: decision.itemId,
          outcome: decision.outcome,
          reasonCode: decision.reasonCode,
          selectedPlatform: decision.chosenPlatform,
          model: decision.chosenModel,
          effort: decision.chosenEffort,
          fallbackOrder: [...decision.fallbackOrder],
          scores: scores.map(({ platform, balance }) => ({ platform, balance })),
          skipped: decision.skipped.map(({ platform, reasonCode }) => ({ platform, reasonCode })),
          earliestResetAt: decision.earliestResetAt,
          consecutiveErrors: decision.consecutiveErrors,
          persisted,
        },
      });
    },
    listAll() {
      const out: ShadowDecision[] = [];
      for (const item of deps.workQueueStore.list()) {
        const d =
          latestByItem.get(item.id) ??
          (item.lastDecision ? toPersistedDecision(item.id, item.lastDecision) : undefined);
        if (d) out.push(d);
      }
      return out;
    },
    listForItem(itemId) {
      const latest = this.latestForItem(itemId);
      return latest ? [latest] : [];
    },
    latestForItem(itemId) {
      const inMem = latestByItem.get(itemId);
      if (inMem) return inMem;
      const persisted = deps.workQueueStore.getById(itemId)?.lastDecision;
      return persisted ? toPersistedDecision(itemId, persisted) : undefined;
    },
  };

  const readEligible = () => {
    const items = deps.workQueueStore.list();
    const byId = new Map(items.map((item) => [item.id, item]));
    const eligible = items.filter((item) => {
      if (item.state !== 'queued') return false;
      // Pass malformed dependency lists through so Dispatcher isolates the item.
      if (!Array.isArray(item.dependsOn)) return true;
      return item.dependsOn.every((depId) => byId.get(depId)?.state === 'accepted');
    });
    return { items, eligible };
  };

  const isReady = (item: WorkItem): boolean => {
    try {
      return live?.tasks.isReady(item) ?? true;
    } catch {
      return true; // Malformed: Dispatcher isolates it and counts the error.
    }
  };

  const refreshStaleQuota = async (items: readonly WorkItem[], at: Date): Promise<void> => {
    const listed = new Set(
      items.flatMap((item) =>
        (Array.isArray(item.routes) ? item.routes : []).map((r) => r.platform),
      ),
    );
    const fresh = new Set(
      deps.budget
        .snapshot()
        .platforms.filter(
          ({ windows }) =>
            windows.some((w) => Date.parse(w.observedAt) > at.getTime() - QUOTA_FRESH_MS) &&
            // `stale` also covers a window that has reset since the reading.
            !windows.some((w) => w.stale),
        )
        .map(({ platform }) => platform),
    );
    const stale = [...listed].filter((platform) => !fresh.has(platform));
    // A failed read isn't an error here: scoring treats an old reading as unknown.
    await Promise.allSettled(stale.map(async (platform) => live?.refreshQuota(platform)));
  };

  const scoreItem = (workItem: WorkItem, ctx: TickContext) => {
    const creatorPlatform = deps.store.getSession(workItem.createdBy)?.platform;
    const routes: DispatchRoute[] = workItem.routes.map((r) => {
      const estimate = r.estimate ?? workItem.work.estimate ?? undefined;
      return {
        platform: r.platform,
        ...(r.model !== undefined && { model: r.model }),
        ...(r.effort !== undefined && { effort: r.effort }),
        ...(estimate !== undefined && { estimate }),
      };
    });

    const openCounts: Partial<Record<Platform, number>> = {};
    const recentSessions: Partial<Record<Platform, boolean>> = {};
    for (const route of routes) {
      if (creatorPlatform !== undefined) {
        openCounts[route.platform] = deps.taskStore.countOpenForTarget(
          { platform: route.platform, project: workItem.project },
          creatorPlatform,
        );
      }
      recentSessions[route.platform] = ctx.recentSessions.some(
        (s) =>
          s.id !== workItem.createdBy &&
          s.surface !== 'worker' &&
          s.platform === route.platform &&
          (s.project === workItem.project || s.crossProject),
      );
    }

    const links = deps.workQueueStore.listTasks(workItem.id);
    const toTried = ({ platform, model, effort }: TriedRoute) => ({ platform, model, effort });
    // Only the last task's route may be used again: by a failed read, or once the
    // Orchestrator releases the item.
    const last = links.at(-1);
    const isRetry =
      workItem.mode === 'read_only' &&
      last !== undefined &&
      deps.taskStore.getTask(last.taskId)?.state === 'failed';
    const isReleased = deps.workQueueStore.releasedSinceLastTask(workItem.id);
    const reusable = last && (isRetry || isReleased) ? routeKey(last) : null;
    const tried = links.filter((link) => routeKey(link) === reusable).map(toTried);
    const barred: TriedRoute[] = links.filter((link) => routeKey(link) !== reusable).map(toTried);
    // Routes Nick moved a task away from. If the last task ended on one again, he moved
    // it back: a failed read or a release may use that platform, as the last route.
    for (const from of deps.workQueueStore.reroutedFrom(workItem.id)) {
      const platform = parseSessionId(from)?.platform ?? from;
      const movedBack = reusable !== null && platform === last?.platform;
      for (const route of routes.filter((r) => r.platform === platform)) {
        (movedBack ? tried : barred).push({
          platform: route.platform,
          model: route.model ?? null,
          effort: route.effort ?? null,
        });
      }
    }
    return scoreRoutes({
      mode: workItem.mode,
      workType: workItem.work.workType,
      tier: workItem.work.workTier,
      routes,
      snapshot: ctx.snapshot,
      openCounts,
      openItems: ctx.openItems,
      usageGroups: ctx.usageGroups,
      tried,
      isRetry,
      isReleased,
      barred,
      recentSessions,
    });
  };

  /** The items to score again since nobody claimed their task. One that throws is left out. */
  const endClaimWindows = (tickNow: Date, overdue: readonly WorkItem[]): Set<string> => {
    const moving = overdue.filter(({ id }) => {
      try {
        return live?.tasks.endClaimWindow(id, () => {
          const items = deps.workQueueStore.list();
          const item = items.find((found) => found.id === id);
          if (!item) return false;
          return scoreItem(item, loadTickContext(tickNow, items)).ranked.length > 0;
        });
      } catch (error) {
        const data = { itemId: id, error: errorMessage(error) };
        deps.log?.('error', 'could not end a claim window', data);
        return false;
      }
    });
    return new Set(moving.map(({ id }) => id));
  };

  return new Dispatcher({
    mode: deps.mode,
    tickMs: deps.tickMs,
    now,
    log: deps.log,
    store: decisionStore,
    dispatch:
      live &&
      ((decision) => {
        live.tasks.create(decision);
        // The next item is scored with this task counted.
        tickContext = null;
      }),
    queue: {
      async listEligible(tickNow) {
        pendingScores.clear();
        tickContext = null;
        let moving = new Set<string>();
        if (live) {
          live.tasks.followAll();
          if (!live.hasLiveLock()) return [];
          await live.tasks.checkClosedPrs();
          const overdue = live.tasks.checkClaimWindows();
          const ready = readEligible().eligible.filter(isReady);
          await refreshStaleQuota([...ready, ...overdue], tickNow);
          moving = endClaimWindows(tickNow, overdue);
        }
        const { items, eligible: waiting } = readEligible();
        const ready = new Set(waiting.filter(isReady));
        // Both kinds in the queue's order, so that priority decides who gets the last place.
        const eligible = items.filter((item) => ready.has(item) || moving.has(item.id));
        tickContext = eligible.length > 0 ? loadTickContext(tickNow, items) : null;
        return eligible.map((item) => toQueuedWorkItem(item, deps.store));
      },
    },
    scorer: {
      score(item, context): RouteScoreResult {
        pendingScores.delete(item.id);
        const ctx = tickContext ?? loadTickContext(context.now, deps.workQueueStore.list());
        const workItem = ctx.itemsById.get(item.id);
        if (!workItem) throw new Error(`Work item ${item.id} missing from tick snapshot.`);

        const scored = scoreItem(workItem, ctx);
        pendingScores.set(workItem.id, toWorkScores(scored));

        return {
          ranked: scored.ranked.map((e) => ({
            platform: e.route.platform,
            ...(e.route.model !== undefined && { model: e.route.model }),
            ...(e.route.effort !== undefined && { effort: e.route.effort }),
            score: e.score,
            reason: formatRankedReason(e),
          })),
          skipped: scored.skipped.map((e) => ({
            platform: e.route.platform,
            reasonCode: e.reason,
            reason: e.detail,
          })),
          earliestResetAt: scored.earliestResetAt,
        };
      },
    },
  });
}
