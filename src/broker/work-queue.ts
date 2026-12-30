import { randomBytes } from 'node:crypto';
import { REPO_PATTERN } from '../shared/config.ts';
import { PLATFORMS, type Platform } from '../shared/platform.ts';
import { PROJECT_PATTERN } from '../shared/session-id.ts';
import {
  MODEL_NAME,
  type TaskWork,
  type TaskWorkInput,
  type UsageEstimate,
} from '../shared/task-usage.ts';
import type { BusErrorCode } from './service.ts';
import { TASK_MODES, type TaskMode } from './task-store.ts';
import { checkedWork, holdsSecret, TASK_LIMITS } from './tasks.ts';

/**
 * Dispatcher Step 3 core (#407, docs/dispatcher.md): standalone work queue,
 * state machine, dependency/cycle checks, brief visibility, and lock-epoch
 * handover. SQLite storage and MCP wiring stay behind injected interfaces.
 */

export const WORK_ITEM_STATES = [
  'queued',
  'dispatched',
  'reported',
  'accepted',
  'held',
  'canceled',
] as const;
export type WorkItemState = (typeof WORK_ITEM_STATES)[number];
export const WORK_ITEM_OPEN_STATES: ReadonlySet<WorkItemState> = new Set([
  'queued',
  'dispatched',
  'reported',
  'held',
]);
/** Allowed moves (`docs/dispatcher.md`); `accepted` and `canceled` are terminal. */
export const WORK_ITEM_TRANSITIONS: Readonly<Record<WorkItemState, readonly WorkItemState[]>> = {
  queued: ['dispatched', 'held', 'canceled'],
  dispatched: ['reported', 'queued', 'held', 'canceled'],
  reported: ['accepted', 'held', 'canceled'],
  held: ['dispatched', 'queued', 'canceled'],
  accepted: [],
  canceled: [],
};
export const WORK_PRIORITIES = [1, 2, 3] as const;
export type WorkPriority = (typeof WORK_PRIORITIES)[number];
export const WORK_QUEUE_LIMITS = { maxRoutes: 4, requestIdMax: 120, listMax: 100 } as const;

export type WorkItemReasonCode =
  | 'waiting_dependency'
  | 'waiting_quota'
  | 'waiting_limit'
  | 'waiting_release'
  | 'own_platform'
  | 'held_by_orchestrator'
  | 'rejected_by_orchestrator'
  | 'dispatched_task'
  | 'outside_work'
  | 'outside_work_finished'
  | 'task_completed'
  | 'task_failed'
  | 'task_refused'
  | 'task_canceled'
  | 'task_expired'
  | 'rerouted_by_nick'
  | 'unclaimed'
  | 'pr_closed'
  | 'requeued'
  | 'claimed_late'
  | 'released_by_orchestrator'
  | 'accepted_by_orchestrator'
  | 'canceled_by_orchestrator'
  | 'route_selected'
  | 'no_eligible_route'
  | 'malformed_item'
  | 'evaluation_error'
  | 'internal_error';

export type WorkQueueErrorCode =
  | 'not_lock_holder'
  | 'not_found'
  | 'invalid_input'
  | 'too_long'
  | 'secret_in_text'
  | 'cycle'
  | 'bad_state'
  | 'task_claimed';

export class WorkQueueError extends Error {
  readonly code: WorkQueueErrorCode;
  constructor(code: WorkQueueErrorCode, message: string) {
    super(message);
    this.name = 'WorkQueueError';
    this.code = code;
  }
}

export interface WorkRoute {
  platform: Platform;
  model?: string | undefined;
  effort?: string | undefined;
  estimate?: UsageEstimate | undefined;
}
export interface WorkItemPr {
  repo: string;
  number: number;
}
export interface WorkRouteScore {
  platform: Platform;
  balance: number | null;
  reason: string | null;
}
export interface WorkItemDecision {
  at: string;
  selectedPlatform: Platform | null;
  reasonCode: WorkItemReasonCode;
  reason: string;
  scores: readonly WorkRouteScore[];
}
/** Links an item to one task; never copies task state (`docs/dispatcher.md`). */
export interface WorkItemTask {
  workItemId: string;
  taskId: string;
  platform: Platform;
  model: string | null;
  effort: string | null;
  scores: readonly WorkRouteScore[] | null;
  createdAt: string;
}
export interface WorkItem {
  id: string;
  requestId: string;
  createdBy: string;
  lockEpoch: number;
  title: string;
  brief: string;
  project: string;
  mode: TaskMode;
  work: TaskWork;
  routes: readonly WorkRoute[];
  priority: WorkPriority;
  dependsOn: readonly string[];
  pr: WorkItemPr | null;
  state: WorkItemState;
  reason: string | null;
  reasonCode: WorkItemReasonCode | null;
  outsideWork: boolean;
  lastDecision: WorkItemDecision | null;
  createdAt: string;
  updatedAt: string;
}
/** `brief` is omitted entirely when the caller may not see it. */
export interface WorkItemView extends Omit<WorkItem, 'brief'> {
  brief?: string;
  blockedBy: readonly string[];
  tasks: readonly WorkItemTask[];
}
export interface LockHolder {
  readonly session: string;
  readonly epoch: number;
}
export interface LockChecker {
  current(): LockHolder | null;
}
export interface LockCaller {
  readonly session: string;
  readonly epoch?: number | undefined;
}
export interface WorkTaskGateway {
  isOpen(taskId: string): boolean;
  withdrawUnclaimed(taskId: string): 'withdrawn' | 'claimed' | 'already_closed';
}
export interface WorkQueueStore {
  getById(id: string): WorkItem | undefined;
  getByRequestId(requestId: string): WorkItem | undefined;
  list(): WorkItem[];
  insert(item: WorkItem): void;
  update(item: WorkItem): void;
  listTasks(workItemId: string): WorkItemTask[];
  addTaskLink(link: WorkItemTask): void;
  /** Points a link at the platform its task moved to; model and effort were the old one's. */
  moveTaskLink(workItemId: string, taskId: string, platform: Platform): void;
  transaction<T>(fn: () => T): T;
}
export type QueueWorkInput = Pick<
  WorkItem,
  'requestId' | 'title' | 'brief' | 'project' | 'routes'
> &
  Partial<Pick<WorkItem, 'mode' | 'priority' | 'dependsOn'>> & {
    work?: TaskWorkInput | undefined;
    pr?: WorkItemPr | null | undefined;
  };
export type UpdateWorkInput =
  | {
      id: string;
      action: 'accept' | 'reject' | 'release' | 'cancel' | 'mark_outside' | 'report_outside_done';
    }
  | { id: string; action: 'hold'; reasonCode?: 'own_platform' | 'held_by_orchestrator' | undefined }
  | {
      id: string;
      action: 'update';
      priority?: WorkPriority | undefined;
      routes?: readonly WorkRoute[] | undefined;
      dependsOn?: readonly string[] | undefined;
    };
export interface ListWorkFilter {
  state?: WorkItemState | readonly WorkItemState[] | undefined;
  project?: string | undefined;
  limit?: number | undefined;
}
export interface WorkQueueOptions {
  store: WorkQueueStore;
  lock: LockChecker;
  tasks?: WorkTaskGateway | undefined;
  now?: (() => Date) | undefined;
  idGenerator?: (() => string) | undefined;
  /** Told after the lock holder queues or updates an item (#409). */
  onChange?: (() => void) | undefined;
}
export const canMoveWorkItem = (from: WorkItemState, to: WorkItemState): boolean =>
  WORK_ITEM_TRANSITIONS[from].includes(to);
export const newWorkItemId = (): string => `w-${randomBytes(3).toString('hex')}`;

/** Ends of a task that hold its item, with the reason each leaves. */
const HELD_OUTCOMES = {
  failed: 'task_failed',
  refused: 'task_refused',
  canceled: 'task_canceled',
  expired: 'task_expired',
  unclaimed: 'unclaimed',
} as const satisfies Record<string, WorkItemReasonCode>;

const REQUEST_ID_RE = /^[^\s\p{C}]{1,120}$/u;
const bad = (c: WorkQueueErrorCode, m: string) => new WorkQueueError(c, m);
const noSecret = (f: string, v: string | undefined) => {
  if (v !== undefined && holdsSecret(v)) throw bad('secret_in_text', `${f} holds a secret.`);
};
const refuseWork = (c: BusErrorCode, m: string): never => {
  throw bad(c === 'secret_in_text' ? 'secret_in_text' : 'invalid_input', m);
};
const transitionItem = (
  i: WorkItem,
  state: WorkItemState,
  reasonCode: WorkItemReasonCode,
  reason: string,
  outsideWork: boolean,
) => Object.assign(i, { state, reasonCode, reason, outsideWork });
const blockedBy = (s: WorkQueueStore, i: WorkItem) =>
  i.dependsOn.filter((d) => s.getById(d)?.state !== 'accepted');

/** In-memory reference `WorkQueueStore` with snapshot rollback for tests. */
export class InMemoryWorkQueueStore implements WorkQueueStore {
  private items = new Map<string, WorkItem>();
  private reqs = new Map<string, string>();
  private links = new Map<string, WorkItemTask[]>();
  getById(id: string) {
    const item = this.items.get(id);
    return item === undefined ? undefined : structuredClone(item);
  }
  getByRequestId(requestId: string) {
    const id = this.reqs.get(requestId);
    return id === undefined ? undefined : this.getById(id);
  }
  list() {
    return [...this.items.values()].map((i) => structuredClone(i));
  }
  insert(item: WorkItem) {
    if (this.items.has(item.id) || this.reqs.has(item.requestId))
      throw bad('invalid_input', 'Duplicate id or request_id.');
    this.items.set(item.id, structuredClone(item));
    this.reqs.set(item.requestId, item.id);
  }
  update(item: WorkItem) {
    const prev = this.items.get(item.id);
    if (!prev) throw bad('not_found', 'Unknown work item.');
    if (prev.requestId !== item.requestId) throw bad('invalid_input', 'request_id is immutable.');
    this.items.set(item.id, structuredClone(item));
  }
  listTasks(id: string) {
    return structuredClone(this.links.get(id) ?? []);
  }
  addTaskLink(link: WorkItemTask) {
    if (!this.items.has(link.workItemId)) throw bad('not_found', 'Unknown work item.');
    this.links.set(link.workItemId, [
      ...(this.links.get(link.workItemId) ?? []),
      structuredClone(link),
    ]);
  }
  moveTaskLink(id: string, taskId: string, platform: Platform) {
    const link = this.links.get(id)?.find((l) => l.taskId === taskId);
    if (!link) throw bad('not_found', 'Unknown task link.');
    Object.assign(link, { platform, model: null, effort: null });
  }
  transaction<T>(fn: () => T): T {
    const snap = structuredClone([this.items, this.reqs, this.links] as const);
    try {
      return fn();
    } catch (e) {
      [this.items, this.reqs, this.links] = snap;
      throw e;
    }
  }
}

const checkProject = (p: string) => {
  noSecret('project', p);
  if (!PROJECT_PATTERN.test(p)) throw bad('invalid_input', 'Invalid project slug.');
  return p;
};
const checkPriority = (p: WorkPriority) => {
  if (!WORK_PRIORITIES.includes(p)) throw bad('invalid_input', 'priority must be 1, 2 or 3.');
  return p;
};
function checkRoutes(routes: readonly WorkRoute[]): WorkRoute[] {
  if (routes.length < 1 || routes.length > WORK_QUEUE_LIMITS.maxRoutes)
    throw bad('invalid_input', 'Provide 1-4 routes.');
  const seen = new Set<Platform>();
  return routes.map((r) => {
    if (!PLATFORMS.includes(r.platform) || seen.has(r.platform))
      throw bad('invalid_input', 'Invalid/duplicate platform.');
    seen.add(r.platform);
    for (const [k, v] of [
      ['model', r.model],
      ['effort', r.effort],
    ] as const) {
      if (v === undefined) continue;
      noSecret(k, v);
      if (!MODEL_NAME.test(v)) throw bad('invalid_input', `Invalid ${k}.`);
    }
    const est = checkedWork({ estimate: r.estimate }, refuseWork).estimate;
    return {
      platform: r.platform,
      ...(r.model !== undefined && { model: r.model }),
      ...(r.effort !== undefined && { effort: r.effort }),
      ...(est !== null && { estimate: est }),
    };
  });
}
function checkDeps(store: WorkQueueStore, id: string, deps: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const dep of deps) {
    noSecret('dependency', dep);
    if (dep === id) throw bad('cycle', 'Self-dependency is not allowed.');
    if (seen.has(dep)) throw bad('invalid_input', 'Duplicate dependency.');
    if (!store.getById(dep)) throw bad('not_found', 'Unknown dependency.');
    const stack = [dep];
    const visited = new Set<string>();
    while (stack.length > 0) {
      const cur = stack.pop();
      if (cur === undefined || visited.has(cur)) continue;
      if (cur === id) throw bad('cycle', 'Dependency creates a cycle.');
      visited.add(cur);
      for (const next of store.getById(cur)?.dependsOn ?? []) stack.push(next);
    }
    seen.add(dep);
  }
  return [...deps];
}

export class WorkQueue {
  private readonly store: WorkQueueStore;
  private readonly lock: LockChecker;
  private readonly tasks: WorkTaskGateway | undefined;
  private readonly now: () => Date;
  private readonly idGen: () => string;
  private readonly customIdGen: boolean;
  private readonly onChange: (() => void) | undefined;

  constructor(opts: WorkQueueOptions) {
    this.store = opts.store;
    this.lock = opts.lock;
    this.tasks = opts.tasks;
    this.now = opts.now ?? (() => new Date());
    this.onChange = opts.onChange;
    this.customIdGen = opts.idGenerator !== undefined;
    this.idGen = opts.idGenerator ?? newWorkItemId;
  }
  private holderOf(caller: LockCaller) {
    const h = this.lock.current();
    return h &&
      h.session === caller.session &&
      (caller.epoch === undefined || h.epoch === caller.epoch)
      ? h
      : null;
  }
  private needLock(caller: LockCaller) {
    const h = this.holderOf(caller);
    if (!h) throw bad('not_lock_holder', 'Caller does not hold the live lock.');
    return h;
  }
  private owns = (i: WorkItem, h: LockHolder) =>
    i.createdBy === h.session && i.lockEpoch === h.epoch;
  private itemOrThrow(id: string) {
    noSecret('id', id);
    const i = this.store.getById(id);
    if (!i) throw bad('not_found', 'Unknown work item.');
    return i;
  }
  private hasOpenTask(id: string) {
    const links = this.store.listTasks(id);
    return (
      links.length > 0 && (!this.tasks || links.some((l) => this.tasks?.isOpen(l.taskId) ?? true))
    );
  }
  private assertReady(i: WorkItem) {
    const deps = blockedBy(this.store, i);
    if (deps.length > 0) throw bad('bad_state', `Unfinished deps: ${deps.join(', ')}.`);
  }
  private view(item: WorkItem, caller: LockCaller): WorkItemView {
    const { brief, ...rest } = structuredClone(item);
    const out: WorkItemView = {
      ...rest,
      blockedBy: blockedBy(this.store, item),
      tasks: this.store.listTasks(item.id),
    };
    if (
      this.holderOf(caller) &&
      (WORK_ITEM_OPEN_STATES.has(item.state) || item.createdBy === caller.session)
    )
      out.brief = brief;
    return out;
  }

  private touch(i: WorkItem): WorkItem {
    i.updatedAt = this.now().toISOString();
    this.store.update(i);
    return i;
  }
  private must(cond: boolean, code: WorkQueueErrorCode, msg: string): void {
    if (!cond) throw bad(code, msg);
  }
  queueWork(caller: LockCaller, input: QueueWorkInput): WorkItemView {
    const out = this.store.transaction(() => {
      const holder = this.needLock(caller);
      this.must(
        input.requestId.length <= WORK_QUEUE_LIMITS.requestIdMax,
        'too_long',
        'request_id too long.',
      );
      noSecret('request_id', input.requestId);
      this.must(REQUEST_ID_RE.test(input.requestId), 'invalid_input', 'Invalid request_id.');
      this.must(
        input.title.length <= TASK_LIMITS.titleMax && input.brief.length <= TASK_LIMITS.textMax,
        'too_long',
        'title or brief too long.',
      );
      noSecret('title', input.title);
      noSecret('brief', input.brief);
      const title = input.title.trim();
      const brief = input.brief.trim();
      this.must(Boolean(title && brief), 'invalid_input', 'title and brief required.');
      const project = checkProject(input.project);
      const mode = input.mode ?? 'read_only';
      this.must(TASK_MODES.includes(mode), 'invalid_input', 'Invalid mode.');
      const work = checkedWork(input.work, refuseWork);
      const routes = checkRoutes(input.routes);
      const priority = checkPriority(input.priority ?? 2);
      const pr = input.pr ?? null;
      if (pr) {
        noSecret('pr.repo', pr.repo);
        this.must(
          REPO_PATTERN.test(pr.repo) && Number.isSafeInteger(pr.number) && pr.number >= 1,
          'invalid_input',
          'Invalid pr.',
        );
      }
      const existing = this.store.getByRequestId(input.requestId);
      if (existing) return this.view(existing, holder);
      let id = this.idGen();
      if (!this.customIdGen) {
        while (this.store.getById(id) !== undefined) id = this.idGen();
      }
      const dependsOn = checkDeps(this.store, id, input.dependsOn ?? []);
      const stamp = this.now().toISOString();
      const wait = dependsOn.some((d) => this.store.getById(d)?.state !== 'accepted');
      const item: WorkItem = {
        id,
        requestId: input.requestId,
        createdBy: holder.session,
        lockEpoch: holder.epoch,
        title,
        brief,
        project,
        mode,
        work,
        routes,
        priority,
        dependsOn,
        pr: pr ? { ...pr } : null,
        state: 'queued',
        reasonCode: wait ? 'waiting_dependency' : 'waiting_quota',
        reason: wait ? 'Waiting for dependencies.' : 'Queued for dispatch.',
        outsideWork: false,
        lastDecision: null,
        createdAt: stamp,
        updatedAt: stamp,
      };
      this.store.insert(item);
      return this.view(item, holder);
    });
    this.onChange?.();
    return out;
  }

  updateWork(caller: LockCaller, input: UpdateWorkInput): WorkItemView {
    let conflict = false;
    const out = this.store.transaction(() => {
      const h = this.needLock(caller);
      const i = this.itemOrThrow(input.id);
      if (input.action === 'accept' && i.state === 'reported')
        transitionItem(i, 'accepted', 'accepted_by_orchestrator', 'Accepted.', false);
      else if (input.action === 'reject' && i.state === 'reported')
        transitionItem(i, 'held', 'rejected_by_orchestrator', 'Rejected.', false);
      else if (input.action === 'cancel' && canMoveWorkItem(i.state, 'canceled')) {
        // Stored first: the task's own change is followed at once, inside this transaction.
        this.touch(transitionItem(i, 'canceled', 'canceled_by_orchestrator', 'Canceled.', false));
        for (const { taskId } of this.store.listTasks(i.id)) this.tasks?.withdrawUnclaimed(taskId);
      } else if (
        input.action === 'report_outside_done' &&
        i.state === 'dispatched' &&
        i.outsideWork
      )
        transitionItem(i, 'reported', 'outside_work_finished', 'Outside work finished.', false);
      else if (input.action === 'hold' && i.state === 'queued') {
        const c = input.reasonCode ?? 'held_by_orchestrator';
        this.must(
          c === 'own_platform' || c === 'held_by_orchestrator',
          'invalid_input',
          'Invalid hold reason.',
        );
        transitionItem(
          i,
          'held',
          c,
          c === 'own_platform' ? 'Own platform scored highest.' : 'Held.',
          false,
        );
      } else if (input.action === 'release') conflict = this.release(i, h);
      else if (input.action === 'mark_outside') {
        this.must(
          canMoveWorkItem(i.state, 'dispatched'),
          'bad_state',
          `Cannot mark_outside while ${i.state}.`,
        );
        this.must(
          i.state !== 'queued' || (this.owns(i, h) && i.lastDecision !== null),
          'bad_state',
          'Release item and record a shadow decision first.',
        );
        this.must(!this.hasOpenTask(i.id), 'bad_state', 'Item has an open task.');
        this.assertReady(i);
        Object.assign(i, { createdBy: h.session, lockEpoch: h.epoch });
        transitionItem(i, 'dispatched', 'outside_work', 'Being done outside the bus.', true);
      } else if (input.action === 'update') {
        this.must(
          i.state === 'queued' || i.state === 'held' || i.state === 'dispatched',
          'bad_state',
          `Cannot update while ${i.state}.`,
        );
        if (input.priority !== undefined) i.priority = checkPriority(input.priority);
        if (input.routes !== undefined) {
          this.must(
            i.state !== 'dispatched',
            'bad_state',
            'Cannot change routes while dispatched.',
          );
          i.routes = checkRoutes(input.routes);
        }
        if (input.dependsOn !== undefined) {
          this.must(i.state !== 'dispatched', 'bad_state', 'Cannot change deps while dispatched.');
          i.dependsOn = checkDeps(this.store, i.id, input.dependsOn);
        }
      } else throw bad('bad_state', `Cannot ${input.action} while ${i.state}.`);
      return this.view(this.touch(i), h);
    });
    this.onChange?.();
    // Commit `held -> dispatched` before surfacing the refusal.
    if (conflict) throw bad('task_claimed', 'Cannot release: open task was already claimed.');
    return out;
  }

  private release(i: WorkItem, h: LockHolder): boolean {
    const waiting = blockedBy(this.store, i).length > 0;
    if (i.state === 'queued' || i.state === 'dispatched') {
      this.must(!this.owns(i, h), 'bad_state', `Already owned in ${i.state}.`);
      Object.assign(i, {
        createdBy: h.session,
        lockEpoch: h.epoch,
        reasonCode:
          i.state === 'queued' && waiting ? 'waiting_dependency' : 'released_by_orchestrator',
        reason: i.state === 'queued' && waiting ? 'Waiting for dependencies.' : 'Taken over.',
      });
      return false;
    }
    this.must(canMoveWorkItem(i.state, 'queued'), 'bad_state', `Cannot release while ${i.state}.`);
    const links = this.store.listTasks(i.id);
    this.must(
      links.length === 0 || this.tasks !== undefined,
      'bad_state',
      'Task gateway required.',
    );
    const open = links.filter((l) => this.tasks?.isOpen(l.taskId) === true);
    this.must(open.length <= 1, 'bad_state', 'Multiple open tasks found.');
    if (open[0] && this.tasks?.withdrawUnclaimed(open[0].taskId) === 'claimed') {
      transitionItem(i, 'dispatched', 'claimed_late', 'Task claimed before release.', false);
      return true;
    }
    Object.assign(i, { createdBy: h.session, lockEpoch: h.epoch });
    transitionItem(
      i,
      'queued',
      waiting ? 'waiting_dependency' : 'released_by_orchestrator',
      waiting ? 'Waiting for dependencies.' : 'Released.',
      false,
    );
    return false;
  }

  listWork(caller: LockCaller, filter: ListWorkFilter = {}): WorkItemView[] {
    if (filter.project !== undefined) checkProject(filter.project);
    const states =
      filter.state === undefined
        ? null
        : new Set(Array.isArray(filter.state) ? filter.state : [filter.state]);
    this.must(
      !states || [...states].every((s) => WORK_ITEM_STATES.includes(s)),
      'invalid_input',
      'Invalid state.',
    );
    const limit = filter.limit ?? WORK_QUEUE_LIMITS.listMax;
    this.must(
      Number.isSafeInteger(limit) && limit >= 1 && limit <= WORK_QUEUE_LIMITS.listMax,
      'invalid_input',
      'Invalid limit.',
    );
    return this.store
      .list()
      .filter(
        (i) =>
          (!states || states.has(i.state)) && (!filter.project || i.project === filter.project),
      )
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          a.createdAt.localeCompare(b.createdAt) ||
          a.id.localeCompare(b.id),
      )
      .slice(0, limit)
      .map((i) => this.view(i, caller));
  }

  recordDecision(itemId: string, decision: WorkItemDecision): WorkItem {
    return this.store.transaction(() => {
      const i = this.itemOrThrow(itemId);
      this.must(
        WORK_ITEM_OPEN_STATES.has(i.state),
        'bad_state',
        'Cannot record decision on closed item.',
      );
      i.lastDecision = structuredClone(decision);
      if (i.state === 'queued')
        Object.assign(i, { reasonCode: decision.reasonCode, reason: decision.reason });
      return this.touch(i);
    });
  }

  dispatchTask(
    itemId: string,
    input: Pick<WorkItemTask, 'taskId' | 'platform'> &
      Partial<Pick<WorkItemTask, 'model' | 'effort' | 'scores'>>,
  ): WorkItem {
    return this.store.transaction(() => {
      const h = this.lock.current();
      const i = this.itemOrThrow(itemId);
      this.must(h !== null && this.owns(i, h), 'not_lock_holder', 'Release item first.');
      this.must(i.state === 'queued', 'bad_state', 'Only queued items dispatch.');
      this.must(
        i.routes.some((r) => r.platform === input.platform),
        'invalid_input',
        'Unlisted platform.',
      );
      this.assertReady(i);
      this.must(!this.hasOpenTask(i.id), 'bad_state', 'Item has an open task.');
      const stamp = this.now().toISOString();
      this.store.addTaskLink({
        workItemId: i.id,
        taskId: input.taskId,
        platform: input.platform,
        model: input.model ?? null,
        effort: input.effort ?? null,
        scores: input.scores == null ? null : structuredClone(input.scores),
        createdAt: stamp,
      });
      transitionItem(i, 'dispatched', 'dispatched_task', 'Dispatched.', false);
      return this.touch(i);
    });
  }

  /** Says why a queued item waits; writes only when that changed. */
  noteWaiting(itemId: string, reasonCode: WorkItemReasonCode, reason: string): void {
    this.store.transaction(() => {
      const i = this.itemOrThrow(itemId);
      if (i.state !== 'queued' || (i.reasonCode === reasonCode && i.reason === reason)) return;
      this.touch(Object.assign(i, { reasonCode, reason }));
    });
  }

  /** Holds a queued item the dispatcher can't go on with. Needs no live lock. */
  holdQueued(itemId: string, reasonCode: WorkItemReasonCode, reason: string): void {
    this.store.transaction(() => {
      const i = this.itemOrThrow(itemId);
      if (i.state !== 'queued') return;
      this.touch(transitionItem(i, 'held', reasonCode, reason, false));
    });
  }

  /**
   * Nick moved an item's task to another platform: the link records it, and an
   * item held meanwhile follows its task again. Needs no live lock.
   */
  recordReroute(itemId: string, taskId: string, platform: Platform): void {
    this.store.transaction(() => {
      const i = this.itemOrThrow(itemId);
      this.store.moveTaskLink(itemId, taskId, platform);
      if (i.outsideWork || (i.state !== 'held' && i.state !== 'dispatched')) return;
      if (!this.tasks?.isOpen(taskId)) return;
      const reason = `Nick re-routed the task to ${platform}.`;
      this.touch(transitionItem(i, 'dispatched', 'rerouted_by_nick', reason, false));
    });
  }

  /**
   * Nobody claimed the item's task: withdraws it and queues the item again, in
   * one transaction. If a claim came first, throws and changes nothing. Call it
   * in the transaction that links the next task, so that the approval isn't lost.
   */
  withdrawAndRequeue(itemId: string, taskId: string): void {
    this.store.transaction(() => {
      const h = this.lock.current();
      const i = this.itemOrThrow(itemId);
      this.must(h !== null && this.owns(i, h), 'not_lock_holder', 'Requeue needs owning term.');
      this.must(i.state === 'dispatched' && !i.outsideWork, 'bad_state', 'Cannot requeue now.');
      // Stored first: following the withdrawn task must not hold the item.
      this.touch(transitionItem(i, 'queued', 'requeued', 'Nobody claimed its task.', false));
      if (this.tasks?.withdrawUnclaimed(taskId) !== 'withdrawn')
        throw bad('task_claimed', 'Cannot withdraw: the task was claimed or closed first.');
    });
  }

  /**
   * Holds an item and withdraws its task, if it has one, in one transaction. If
   * a claim came first, throws and changes nothing.
   */
  withdrawAndHold(
    itemId: string,
    taskId: string | null,
    reasonCode: WorkItemReasonCode,
    reason: string,
  ): void {
    this.store.transaction(() => {
      const h = this.lock.current();
      const i = this.itemOrThrow(itemId);
      this.must(h !== null && this.owns(i, h), 'not_lock_holder', 'Hold needs owning term.');
      const live = i.state === 'queued' || i.state === 'dispatched' || i.state === 'held';
      this.must(live && !i.outsideWork, 'bad_state', 'Cannot hold now.');
      // Stored first: following the withdrawn task must not change the reason.
      this.touch(transitionItem(i, 'held', reasonCode, reason, false));
      if (taskId !== null && this.tasks?.withdrawUnclaimed(taskId) !== 'withdrawn')
        throw bad('task_claimed', 'Cannot withdraw: the task was claimed or closed first.');
    });
  }

  /** Terminal/hold outcomes need no live lock; requeue requires the owning lock term. */
  recordTaskOutcome(
    itemId: string,
    kind: 'completed' | 'claimed_late' | 'requeue' | keyof typeof HELD_OUTCOMES,
  ): WorkItem {
    return this.store.transaction(() => {
      const i = this.itemOrThrow(itemId);
      this.must(!i.outsideWork, 'bad_state', 'Cannot record task outcome on outside work.');
      if (kind === 'completed' && i.state === 'dispatched')
        transitionItem(i, 'reported', 'task_completed', 'Task completed.', false);
      else if (kind === 'claimed_late' && i.state === 'held') {
        this.must(this.hasOpenTask(i.id), 'bad_state', 'No open task to claim.');
        transitionItem(i, 'dispatched', 'claimed_late', 'Task claimed late.', false);
      } else if (kind === 'requeue') {
        const h = this.lock.current();
        this.must(h !== null && this.owns(i, h), 'not_lock_holder', 'Requeue needs owning term.');
        this.must(
          i.state === 'dispatched' && !this.hasOpenTask(i.id),
          'bad_state',
          'Cannot requeue now.',
        );
        transitionItem(i, 'queued', 'requeued', 'Requeued.', false);
      } else if (kind in HELD_OUTCOMES && i.state === 'dispatched') {
        const code = HELD_OUTCOMES[kind as keyof typeof HELD_OUTCOMES];
        transitionItem(i, 'held', code, `Task ${kind}.`, false);
      } else throw bad('bad_state', `Cannot record ${kind} while ${i.state}.`);
      return this.touch(i);
    });
  }
}
