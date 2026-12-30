import { parseSessionId } from '../shared/session-id.ts';
import { TERMINAL_TASK_STATES } from '../shared/task-states.ts';

import {
  planLiveDispatch,
  type LiveDispatchAction,
  type LiveDispatchLimits,
  type LiveDispatchRoute,
  type LiveDispatchSkipReason,
} from './dispatch-live.ts';
import type { ClosedPrs } from './closed-prs.ts';
import type { ShadowDecision } from './dispatcher.ts';
import { errorMessage, type Logger } from './log.ts';
import type { OrchestratorLock } from './orchestrator-lock.ts';
import { BusError, type BusErrorCode } from './service.ts';
import type { Store } from './store.ts';
import type { TaskRecord, TaskStore } from './task-store.ts';
import type { TaskService } from './tasks.ts';
import type { SqliteWorkQueueStore } from './work-queue-store.ts';
import type { WorkItem, WorkItemReasonCode, WorkQueue, WorkRoute } from './work-queue.ts';

/** Refusals that pass with time: the item stays `queued`. Any other holds it. */
const PASSING_REFUSALS: ReadonlySet<BusErrorCode> = new Set([
  'rate_limited',
  'too_many_tasks',
  'hop_limit',
  'task_loop',
  'which_task',
]);

const WAITS: Partial<Record<LiveDispatchSkipReason, [WorkItemReasonCode, string]>> = {
  writer_limit_reached: ['waiting_limit', 'Waiting: 3 items that edit code are in progress.'],
  project_writer_busy: ['waiting_limit', 'Waiting: another item is editing this project.'],
  approval_limit_reached: ['waiting_limit', 'Waiting: 3 dispatched tasks wait for Nick.'],
  lock_epoch_mismatch: ['waiting_release', 'Waiting for the Orchestrator to release it.'],
};

const BROKEN_ROUTES: ReadonlySet<LiveDispatchSkipReason> = new Set([
  'invalid_route',
  'no_eligible_route',
]);

/** Claim times and the cap on tries, all in one place (docs/dispatcher.md, "Timeouts and retries"). */
export const CLAIM_WINDOW = {
  noticeMs: 15 * 60_000,
  /** Longer than the longest gap between polls of a worker running `work-bus-tasks` (44 minutes). */
  withdrawMs: 45 * 60_000,
  /** So a failed read gets one retry. */
  maxClaimedTasks: 2,
} as const;

const isOpen = (task: TaskRecord): boolean => !TERMINAL_TASK_STATES.has(task.state);

export interface DispatchTasksDeps {
  store: Store;
  orchestrator: Pick<OrchestratorLock, 'current'>;
  workQueue: WorkQueue;
  workQueueStore: SqliteWorkQueueStore;
  taskStore: TaskStore;
  /** Only this method: nothing here can approve a task or start a worker. */
  tasks: Pick<TaskService, 'createDispatched'>;
  /** Undefined when the broker can read no repo: then no PR is checked. */
  closedPrs?: Pick<ClosedPrs, 'find'> | undefined;
  /** Whether dispatch is `on`: otherwise nothing would pick up a retry, so there is none. */
  on: boolean;
  /** When this broker started: time before it doesn't count as waiting for a claim. */
  startedAt: Date;
  now: () => Date;
  /** Tells a session it has something to read. */
  wake?: ((sessionId: string) => void) | undefined;
  log: Logger;
}

/**
 * Steps 5 to 7 of docs/dispatcher.md (#409, #410, #411): makes a recorded
 * choice a normal `pending` task, keeps each work item in step with its task,
 * follows up a task nobody claims or one that failed, and ends work on a PR
 * that is merged or closed.
 */
export class DispatchTasks {
  private readonly deps: DispatchTasksDeps;
  /** Notices sent for claim windows still running. A restart starts new windows. */
  private noticed = new Set<string>();

  constructor(deps: DispatchTasksDeps) {
    this.deps = deps;
  }

  /** Whether an item may be scored now; if not, says why on the item. */
  isReady(item: WorkItem): boolean {
    if (this.isUsedUp(item.id)) {
      const reason = 'Two of its tasks were claimed already. Queue new work to try again.';
      this.deps.workQueue.holdQueued(item.id, 'task_refused', reason);
      return false;
    }
    const plan = this.plan(item, item.routes);
    if (plan.action === 'create_task') return true;
    // Broken routes go on to the Dispatcher, which counts the error and then holds the item.
    if (plan.action === 'skip' && BROKEN_ROUTES.has(plan.reason)) return true;
    this.explain(item.id, plan);
    return false;
  }

  /**
   * Creates the chosen task and links it, in one transaction that reads the
   * lock, the item and the limits again. A refused task throws out of that
   * transaction, so nothing of it stays. The task nobody claimed is withdrawn
   * in the same transaction, so it stays open unless its replacement exists.
   */
  create(decision: ShadowDecision): void {
    const { workQueue, workQueueStore, store, tasks, log } = this.deps;
    const { itemId } = decision;
    try {
      const plan = store.transaction(() => {
        const item = workQueueStore.getById(itemId);
        if (!item?.dependsOn.every((id) => workQueueStore.getById(id)?.state === 'accepted')) {
          return undefined;
        }
        const unclaimed = this.overdueTask(item);
        if (item.state === 'dispatched' && !unclaimed) return undefined;
        // The routes may have changed since the scores: then the next tick scores again.
        const chosen = item.routes.filter(
          (route) =>
            route.platform === decision.chosenPlatform &&
            (route.model ?? null) === decision.chosenModel &&
            (route.effort ?? null) === decision.chosenEffort,
        );
        const planned = unclaimed ? this.planNext(item, chosen) : this.plan(item, chosen);
        if (planned.action !== 'create_task') return planned;
        const { payload } = planned;
        const task = tasks.createDispatched(planned.createdBy, {
          title: payload.title,
          brief: payload.brief,
          to: { platform: payload.to_platform, project: payload.to_project },
          mode: payload.mode,
          model: payload.model,
          effort: payload.effort,
          work: {
            workType: payload.work_type,
            workTier: payload.tier,
            issueRef: payload.issue,
            estimate: payload.estimate,
          },
        });
        if (unclaimed) workQueue.withdrawAndRequeue(itemId, unclaimed.id);
        workQueue.dispatchTask(itemId, {
          taskId: task.id,
          platform: payload.to_platform,
          model: payload.model ?? null,
          effort: payload.effort ?? null,
          scores: item.lastDecision?.scores ?? null,
        });
        return planned;
      });
      if (plan) this.explain(itemId, plan);
    } catch (error) {
      if (!(error instanceof BusError)) throw error;
      log('info', 'dispatched task refused', { itemId, code: error.code });
      if (PASSING_REFUSALS.has(error.code)) {
        workQueue.noteWaiting(itemId, 'waiting_limit', `Waiting: ${error.message}`);
      } else if (workQueueStore.getById(itemId)?.state === 'dispatched') {
        workQueue.recordTaskOutcome(itemId, 'unclaimed');
      } else {
        workQueue.holdQueued(itemId, 'task_refused', `Task refused: ${error.code}.`);
      }
    }
  }

  /** Follows one task's change. Needs no live lock, so no outcome is lost. */
  followTask(taskId: string): void {
    const itemId = this.deps.workQueueStore.itemOfTask(taskId);
    if (itemId !== undefined) this.follow(itemId);
  }

  /** Catches up on every item, for example after a restart. */
  followAll(): void {
    for (const { id, state } of this.deps.workQueueStore.list()) {
      if (state === 'accepted') continue;
      try {
        this.follow(id);
      } catch (error) {
        this.deps.log('error', 'could not follow a work item', {
          itemId: id,
          error: errorMessage(error),
        });
      }
    }
  }

  /**
   * Tells the lock holder once about each task that has waited 15 minutes for a
   * claim. Returns the items whose task has waited 45, for `endClaimWindow`.
   */
  checkClaimWindows(): WorkItem[] {
    const { store, orchestrator, workQueueStore, taskStore, wake, log } = this.deps;
    const { holder } = orchestrator.current();
    if (holder === null) return [];
    const running = new Set<string>();
    const overdue: WorkItem[] = [];
    for (const item of workQueueStore.list()) {
      try {
        const waiting = this.waitingForClaim(item);
        if (!waiting || waiting.ms < CLAIM_WINDOW.noticeMs) continue;
        const { task, since, ms } = waiting;
        const key = `${task.id} ${since} ${holder}`;
        if (ms >= CLAIM_WINDOW.withdrawMs) overdue.push(item);
        else if (!this.noticed.has(key)) {
          store.transaction(() => {
            taskStore.addNotice(holder, task.id, 'unclaimed');
          });
          wake?.(holder);
        }
        running.add(key);
      } catch (error) {
        const data = { itemId: item.id, error: errorMessage(error) };
        log('error', 'could not check a claim window', data);
      }
    }
    this.noticed = running;
    return overdue;
  }

  /**
   * After 45 minutes: whether the item may be scored for another route now, for
   * `create` to replace its task. If no other route fits, holds the item with
   * its task open for a late claim. At a limit the task stays open meanwhile.
   */
  endClaimWindow(itemId: string, anotherRouteFits: () => boolean): boolean {
    const { store, orchestrator, workQueue, workQueueStore } = this.deps;
    return store.transaction(() => {
      const item = workQueueStore.getById(itemId);
      if (!item || !this.overdueTask(item) || orchestrator.current().holder === null) return false;
      if (this.ownedByHolder(item) && !this.isUsedUp(itemId) && anotherRouteFits()) {
        const next = this.planNext(item, item.routes);
        if (next.action === 'create_task') return true;
        if (next.action === 'skip' && WAITS[next.reason]) return false;
      }
      workQueue.recordTaskOutcome(itemId, 'unclaimed');
      return false;
    });
  }

  /**
   * Step 7 (#411): ends the work items whose PR is merged or closed. An
   * unclaimed task is withdrawn and its item held; a claimed one goes on.
   */
  async checkClosedPrs(): Promise<void> {
    const { workQueueStore, closedPrs, log } = this.deps;
    if (!closedPrs) return;
    const items = workQueueStore.list().filter((item) => this.stepIfPrClosed(item) !== undefined);
    for (const item of await closedPrs.find(items)) {
      try {
        this.endForClosedPr(item.id);
      } catch (error) {
        const data = { itemId: item.id, error: errorMessage(error) };
        log('error', 'could not end work on a closed PR', data);
      }
    }
  }

  /** Reads the lock, the item and its task again: they may have changed during the PR read. */
  private endForClosedPr(itemId: string): void {
    const { store, orchestrator, workQueue, workQueueStore, taskStore, wake } = this.deps;
    const told = store.transaction(() => {
      const item = workQueueStore.getById(itemId);
      const { holder } = orchestrator.current();
      const step = item && this.stepIfPrClosed(item);
      if (!item?.pr || !step || holder === null) return undefined;
      if (step.action === 'hold') {
        const reason =
          `PR ${item.pr.repo}#${item.pr.number} is merged or closed. ` +
          'If the work is still needed, queue it again without the PR.';
        workQueue.withdrawAndHold(itemId, step.taskId, 'pr_closed', reason);
        return undefined;
      }
      taskStore.addNotice(holder, step.taskId, 'pr-closed');
      return holder;
    });
    if (told !== undefined) wake?.(told);
  }

  /**
   * What a merged or closed PR would change for an item; undefined if nothing,
   * so its PR needs no read. A claimed task, or one from an earlier lock term,
   * is left alone: each lock holder is told once.
   */
  private stepIfPrClosed(
    item: WorkItem,
  ): { action: 'hold'; taskId: string | null } | { action: 'tell'; taskId: string } | undefined {
    const { holder } = this.deps.orchestrator.current();
    if (!item.pr || item.outsideWork || holder === null) return undefined;
    if (item.state !== 'queued' && item.state !== 'dispatched' && item.state !== 'held') {
      return undefined;
    }
    const owned = this.ownedByHolder(item);
    const [task] = this.openTasks(item.id);
    if (!task) {
      return owned && item.state === 'queued' ? { action: 'hold', taskId: null } : undefined;
    }
    if (owned && task.state === 'submitted') return { action: 'hold', taskId: task.id };
    return this.deps.taskStore.hasNotice(holder, task.id, 'pr-closed')
      ? undefined
      : { action: 'tell', taskId: task.id };
  }

  /** The item's task if it has waited the whole claim window. */
  private overdueTask(item: WorkItem): TaskRecord | undefined {
    const waiting = this.waitingForClaim(item);
    return waiting && waiting.ms >= CLAIM_WINDOW.withdrawMs ? waiting.task : undefined;
  }

  /** The plan for an item as if its unclaimed task were withdrawn already. */
  private planNext(item: WorkItem, routes: readonly WorkRoute[]): LiveDispatchAction {
    return this.plan({ ...item, state: 'queued' }, routes, null);
  }

  /** The item's approved task that nobody holds, and how long this broker has seen it wait. */
  private waitingForClaim(
    item: WorkItem,
  ): { task: TaskRecord; since: string; ms: number } | undefined {
    if (item.state !== 'dispatched' || item.outsideWork) return undefined;
    const [task] = this.openTasks(item.id);
    if (task?.state !== 'submitted' || task.approval !== 'approved') return undefined;
    const open = Date.parse(task.openSince ?? task.approvedAt ?? task.updatedAt);
    const since = Math.max(open, this.deps.startedAt.getTime());
    return { task, since: new Date(since).toISOString(), ms: this.deps.now().getTime() - since };
  }

  private ownedByHolder(item: WorkItem): boolean {
    const { holder, epoch } = this.deps.orchestrator.current();
    return holder !== null && item.createdBy === holder && item.lockEpoch === epoch;
  }

  private isUsedUp(itemId: string): boolean {
    return this.deps.workQueueStore.countClaimedTasks(itemId) >= CLAIM_WINDOW.maxClaimedTasks;
  }

  /** Only a failed read, only once, and only while the term that owns the item is live. */
  private mayRetry(item: WorkItem): boolean {
    return (
      this.deps.on &&
      item.mode === 'read_only' &&
      this.ownedByHolder(item) &&
      !this.isUsedUp(item.id)
    );
  }

  private follow(itemId: string): void {
    const { store, workQueue, workQueueStore, taskStore } = this.deps;
    store.transaction(() => {
      const links = workQueueStore.listTasks(itemId).flatMap((link) => {
        const task = taskStore.getTask(link.taskId);
        return task ? [{ link, task }] : [];
      });
      const current = links.find(({ task }) => isOpen(task)) ?? links.at(-1);
      if (!current) return;
      const { link, task } = current;
      if (link.platform !== task.targetPlatform) {
        workQueue.recordReroute(itemId, task.id, task.targetPlatform);
      }
      const item = workQueueStore.getById(itemId);
      if (!item || item.outsideWork) return;
      if (item.state === 'held' && (task.state === 'working' || task.state === 'input-required')) {
        workQueue.recordTaskOutcome(itemId, 'claimed_late');
      }
      if (item.state !== 'dispatched') return;
      if (task.state === 'completed') workQueue.recordTaskOutcome(itemId, 'completed');
      else if (task.state === 'failed')
        workQueue.recordTaskOutcome(itemId, this.mayRetry(item) ? 'requeue' : 'failed');
      else if (task.state === 'rejected') workQueue.recordTaskOutcome(itemId, 'refused');
      else if (task.state === 'canceled') {
        const expired = task.approval === 'expired';
        workQueue.recordTaskOutcome(itemId, expired ? 'expired' : 'canceled');
      }
    });
  }

  private plan(
    item: WorkItem,
    routes: readonly WorkRoute[],
    openTaskId: string | null = this.openTasks(item.id)[0]?.id ?? null,
  ): LiveDispatchAction {
    const { holder, epoch } = this.deps.orchestrator.current();
    const platform = holder === null ? undefined : parseSessionId(holder)?.platform;
    return planLiveDispatch({
      mode: 'on',
      lock:
        holder === null || platform === undefined
          ? null
          : { holderSessionId: holder, holderPlatform: platform, epoch, live: true },
      item: {
        ...item,
        openTaskId,
        workType: item.work.workType,
        workTier: item.work.workTier,
        issueRef: item.work.issueRef,
      },
      rankedRoutes: routes.map((route): LiveDispatchRoute => ({
        platform: route.platform,
        eligible: true,
        ...(route.model !== undefined && { model: route.model }),
        ...(route.effort !== undefined && { effort: route.effort }),
        estimate: route.estimate ?? item.work.estimate,
      })),
      limits: this.limits(item.id),
    });
  }

  /**
   * An item that edits code counts while its task is open, whatever state the
   * item is in (a canceled item's claimed task goes on), while it waits for
   * the Orchestrator's check, and while it is done outside the bus.
   */
  private limits(itemId: string): LiveDispatchLimits {
    const projects: string[] = [];
    let awaitingApprovalCount = 0;
    for (const item of this.deps.workQueueStore.list()) {
      const open = this.openTasks(item.id);
      awaitingApprovalCount += open.filter((task) => task.approval === 'pending').length;
      if (item.id === itemId || item.mode !== 'workspace_edit') continue;
      if (open.length > 0 || item.state === 'dispatched' || item.state === 'reported') {
        projects.push(item.project);
      }
    }
    return {
      activeWriters: projects.length,
      activeWriterProjects: new Set(projects),
      awaitingApprovalCount,
    };
  }

  private openTasks(itemId: string): TaskRecord[] {
    return this.deps.workQueueStore.listTasks(itemId).flatMap(({ taskId }) => {
      const task = this.deps.taskStore.getTask(taskId);
      return task && isOpen(task) ? [task] : [];
    });
  }

  private explain(itemId: string, plan: LiveDispatchAction): void {
    if (plan.action === 'refuse') {
      this.deps.workQueue.holdQueued(itemId, 'task_refused', `Task refused: ${plan.reason}.`);
    } else if (plan.action === 'skip') {
      const wait = WAITS[plan.reason];
      if (wait) this.deps.workQueue.noteWaiting(itemId, ...wait);
    }
  }
}
