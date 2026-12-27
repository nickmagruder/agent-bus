import type { Platform } from '../shared/platform.ts';

/**
 * Standalone claim-window and retry follow-up engine (Part 1 of #410,
 * `docs/dispatcher.md` "Timeouts and retries"). Pure policy over injected
 * store, clock, CAS, route, and lock interfaces; SQLite wiring follows #409.
 */
export const DISPATCH_FOLLOWUP_THRESHOLDS = {
  claimNoticeMs: 15 * 60_000,
  /** Longer than `work-bus-tasks`' 44-min max poll gap. */
  claimWithdrawMs: 45 * 60_000,
  approvalWaitMs: 8 * 60 * 60_000,
  silentHolderMs: 4 * 60 * 60_000,
  orchestratorIdleMs: 2 * 60 * 60_000,
  maxClaimedTasks: 2,
  maxReadOnlyRetries: 1,
} as const;

type HoldReason =
  | 'task_failed'
  | 'task_refused'
  | 'retry_exhausted'
  | 'canceled_by_nick'
  | 'approval_expired'
  | 'lock_missing';
type ReasonCode = HoldReason | 'unclaimed' | 'task_completed' | 'claimed_late' | 'requeued';
export type FollowupErrorCode =
  'invalid_input' | 'not_found' | 'duplicate' | 'final_hold' | 'conflict';
export class DispatchFollowupError extends Error {
  readonly code: FollowupErrorCode;
  constructor(code: FollowupErrorCode, message: string) {
    super(message);
    this.name = 'DispatchFollowupError';
    this.code = code;
  }
}

export interface ClaimWindowRecord {
  taskId: string;
  workItemId: string;
  openSinceMs: number;
  activeElapsedMs: number;
  segmentStartedAtMs: number | null;
  noticeSent: boolean;
  windowHandled: boolean;
  status: 'open' | 'claimed' | 'withdrawn' | 'closed';
  version: number;
  claimedBy: string | null;
  claimedAtMs: number | null;
  withdrawnAtMs: number | null;
}

export interface FollowupItemRecord {
  workItemId: string;
  mode: 'read_only' | 'workspace_edit';
  state: 'queued' | 'dispatched' | 'reported' | 'held' | 'accepted' | 'canceled';
  reasonCode: ReasonCode | null;
  finalHold: boolean;
  activeTaskId: string | null;
  claimedTaskIds: readonly string[];
  retryCount: number;
  triedPlatforms: readonly Platform[];
  lockEpoch: number;
  createdBy: string;
}

export type ClaimOrWithdrawRequest =
  | { action: 'claim'; taskId: string; expectedVersion: number; claimer: string; atMs: number }
  | { action: 'withdraw'; taskId: string; expectedVersion: number; atMs: number };
export type ClaimOrWithdrawRejection =
  'not_found' | 'already_claimed' | 'canceled' | 'closed' | 'version_mismatch';
export type ClaimOrWithdrawResult =
  | { won: true; winner: 'claim' | 'withdraw'; window: ClaimWindowRecord }
  | { won: false; reason: ClaimOrWithdrawRejection; current: ClaimWindowRecord | null };
type OpenPatch = Partial<
  Pick<ClaimWindowRecord, 'activeElapsedMs' | 'segmentStartedAtMs' | 'noticeSent' | 'windowHandled'>
>;

/** Synchronous persistence + CAS contract matching the broker's `node:sqlite` model. */
export interface FollowupStore {
  getWindow(taskId: string): ClaimWindowRecord | undefined;
  listOpenWindows(): ClaimWindowRecord[];
  insertWindow(window: ClaimWindowRecord): void;
  tryClaimOrWithdraw(request: ClaimOrWithdrawRequest): ClaimOrWithdrawResult;
  compareAndSwapWindow(
    taskId: string,
    expectedVersion: number,
    next: Omit<ClaimWindowRecord, 'version'>,
  ): ClaimWindowRecord | undefined;
  /** Updates open-window bookkeeping without bumping `version` for in-flight claims. */
  patchOpenWindowMetadata(taskId: string, expectedVersion: number, patch: OpenPatch): boolean;
  getItem(workItemId: string): FollowupItemRecord | undefined;
  insertItem(item: FollowupItemRecord): void;
  saveItem(item: FollowupItemRecord): void;
}

type FollowupEvent =
  | {
      kind: 'claim_notice' | 'withdrawn_for_reroute' | 'held_no_route';
      taskId: string;
      workItemId: string;
      elapsedMs: number;
    }
  | {
      kind: 'withdraw_lost_race';
      taskId: string;
      workItemId: string;
      reason: ClaimOrWithdrawRejection;
    };
type TaskOutcomeInput = {
  taskId: string;
  wasClaimed?: boolean | undefined;
  atMs?: number | undefined;
} & (
  | { outcome: 'canceled'; canceledBy: 'nick' | 'creator' }
  | { outcome: 'completed' | 'failed' | 'rejected' | 'approval_expired' }
);
type OutcomeResult =
  | { action: 'ignored'; reason: 'not_found' | 'stale_task' }
  | { action: 'report'; state: 'reported'; reasonCode: 'task_completed'; retryAllowed: false }
  | {
      action: 'retry';
      state: 'queued';
      reasonCode: 'requeued';
      retryAllowed: true;
      allowSameRouteFallback: true;
      final: false;
    }
  | { action: 'hold'; state: 'held'; reasonCode: HoldReason; retryAllowed: false; final: boolean };

const reqText = (v: string, f: string) => {
  if (!v.trim()) throw new DispatchFollowupError('invalid_input', `${f} must not be empty`);
};
const reqMs = (v: number, f: string) => {
  if (!Number.isFinite(v)) throw new DispatchFollowupError('invalid_input', `${f} must be finite`);
};
const cloneW = (w: ClaimWindowRecord): ClaimWindowRecord => ({ ...w });
const cloneI = (i: FollowupItemRecord): FollowupItemRecord => ({
  ...i,
  claimedTaskIds: [...i.claimedTaskIds],
  triedPlatforms: [...i.triedPlatforms],
});
const elapsedAt = (w: ClaimWindowRecord, atMs: number) =>
  w.segmentStartedAtMs === null
    ? w.activeElapsedMs
    : w.activeElapsedMs + Math.max(0, atMs - w.segmentStartedAtMs);
const freshWindow = (
  taskId: string,
  workItemId: string,
  openSinceMs: number,
  seg: number | null,
) => ({
  taskId,
  workItemId,
  openSinceMs,
  activeElapsedMs: 0,
  segmentStartedAtMs: seg,
  noticeSent: false,
  windowHandled: false,
  status: 'open' as const,
  claimedBy: null,
  claimedAtMs: null,
  withdrawnAtMs: null,
});

/** In-memory reference store returning defensive clones on every read/write. */
export class InMemoryFollowupStore implements FollowupStore {
  private readonly windows = new Map<string, ClaimWindowRecord>();
  private readonly items = new Map<string, FollowupItemRecord>();
  getWindow(id: string) {
    const w = this.windows.get(id);
    return w ? cloneW(w) : undefined;
  }
  listOpenWindows() {
    return [...this.windows.values()].filter((w) => w.status === 'open').map(cloneW);
  }
  insertWindow(w: ClaimWindowRecord) {
    if (this.windows.has(w.taskId))
      throw new DispatchFollowupError('duplicate', `Duplicate ${w.taskId}`);
    this.windows.set(w.taskId, cloneW(w));
  }
  tryClaimOrWithdraw(req: ClaimOrWithdrawRequest): ClaimOrWithdrawResult {
    reqText(req.taskId, 'taskId');
    reqMs(req.atMs, 'atMs');
    if (req.action === 'claim') reqText(req.claimer, 'claimer');
    const cur = this.windows.get(req.taskId);
    if (!cur) return { won: false, reason: 'not_found', current: null };
    if (cur.status !== 'open') {
      // Map withdrawn to `canceled` so a worker losing the race gets the normal canceled answer.
      const reason =
        cur.status === 'withdrawn'
          ? 'canceled'
          : cur.status === 'claimed'
            ? 'already_claimed'
            : 'closed';
      return { won: false, reason, current: cloneW(cur) };
    }
    if (cur.version !== req.expectedVersion)
      return { won: false, reason: 'version_mismatch', current: cloneW(cur) };
    const base = {
      ...cur,
      activeElapsedMs: elapsedAt(cur, req.atMs),
      segmentStartedAtMs: null,
      version: cur.version + 1,
    };
    const next: ClaimWindowRecord =
      req.action === 'claim'
        ? { ...base, status: 'claimed', claimedBy: req.claimer, claimedAtMs: req.atMs }
        : { ...base, windowHandled: true, status: 'withdrawn', withdrawnAtMs: req.atMs };
    this.windows.set(req.taskId, next);
    return { won: true, winner: req.action, window: cloneW(next) };
  }
  compareAndSwapWindow(id: string, ver: number, next: Omit<ClaimWindowRecord, 'version'>) {
    const cur = this.windows.get(id);
    if (!cur || cur.version !== ver) return undefined;
    const updated: ClaimWindowRecord = { ...next, version: cur.version + 1 };
    this.windows.set(id, updated);
    return cloneW(updated);
  }
  patchOpenWindowMetadata(id: string, ver: number, patch: OpenPatch) {
    const cur = this.windows.get(id);
    if (!cur || cur.status !== 'open' || cur.version !== ver) return false;
    this.windows.set(id, { ...cur, ...patch });
    return true;
  }
  getItem(id: string) {
    const item = this.items.get(id);
    return item ? cloneI(item) : undefined;
  }
  insertItem(item: FollowupItemRecord) {
    if (this.items.has(item.workItemId))
      throw new DispatchFollowupError('duplicate', `Duplicate ${item.workItemId}`);
    this.items.set(item.workItemId, cloneI(item));
  }
  saveItem(item: FollowupItemRecord) {
    this.items.set(item.workItemId, cloneI(item));
  }
}

export class DispatchFollowup {
  private readonly store: FollowupStore;
  private readonly clock: () => number;
  private readonly hasAlternateRoute: (item: FollowupItemRecord) => boolean;
  private readonly hasLockAuthority: (item: FollowupItemRecord) => boolean;
  private readonly onNotice:
    ((n: { taskId: string; workItemId: string; elapsedMs: number }) => void) | undefined;
  private brokerOnline: boolean;
  private brokerStartedAtMs: number;

  constructor(opts: {
    store: FollowupStore;
    clock: () => number;
    hasAlternateRoute: (item: FollowupItemRecord) => boolean;
    hasLockAuthority: (item: FollowupItemRecord) => boolean;
    onNotice?: ((n: { taskId: string; workItemId: string; elapsedMs: number }) => void) | undefined;
    brokerOnline?: boolean | undefined;
    brokerStartedAtMs?: number | undefined;
  }) {
    this.store = opts.store;
    this.clock = opts.clock;
    this.hasAlternateRoute = opts.hasAlternateRoute;
    this.hasLockAuthority = opts.hasLockAuthority;
    this.onNotice = opts.onNotice;
    this.brokerOnline = opts.brokerOnline ?? true;
    this.brokerStartedAtMs = opts.brokerStartedAtMs ?? this.clock();
    reqMs(this.brokerStartedAtMs, 'brokerStartedAtMs');
  }

  registerItem(input: Pick<FollowupItemRecord, 'workItemId' | 'mode' | 'lockEpoch' | 'createdBy'>) {
    reqText(input.workItemId, 'workItemId');
    reqText(input.createdBy, 'createdBy');
    const item: FollowupItemRecord = {
      ...input,
      state: 'queued',
      reasonCode: null,
      finalHold: false,
      activeTaskId: null,
      claimedTaskIds: [],
      retryCount: 0,
      triedPlatforms: [],
    };
    this.store.insertItem(item);
    return item;
  }

  openTask(input: { workItemId: string; taskId: string; platform: Platform; openSinceMs: number }) {
    reqText(input.workItemId, 'workItemId');
    reqText(input.taskId, 'taskId');
    reqMs(input.openSinceMs, 'openSinceMs');
    const item = this.store.getItem(input.workItemId);
    if (!item) throw new DispatchFollowupError('not_found', `Missing ${input.workItemId}`);
    if (item.finalHold) throw new DispatchFollowupError('final_hold', 'Canceled by Nick');
    if (item.state !== 'queued')
      throw new DispatchFollowupError('invalid_input', `Item state is ${item.state}, not queued`);
    if (item.activeTaskId !== null)
      throw new DispatchFollowupError('invalid_input', 'Active task exists');
    const seg = this.brokerOnline ? Math.max(input.openSinceMs, this.brokerStartedAtMs) : null;
    const w: ClaimWindowRecord = {
      ...freshWindow(input.taskId, input.workItemId, input.openSinceMs, seg),
      version: 1,
    };
    this.store.insertWindow(w);
    const triedPlatforms = item.triedPlatforms.includes(input.platform)
      ? item.triedPlatforms
      : [...item.triedPlatforms, input.platform];
    this.store.saveItem({
      ...item,
      state: 'dispatched',
      reasonCode: null,
      activeTaskId: input.taskId,
      triedPlatforms,
    });
    return w;
  }

  markBrokerOffline(atMs = this.clock()) {
    reqMs(atMs, 'atMs');
    if (!this.brokerOnline) return;
    for (const w of this.store.listOpenWindows()) {
      this.store.patchOpenWindowMetadata(w.taskId, w.version, {
        activeElapsedMs: elapsedAt(w, atMs),
        segmentStartedAtMs: null,
      });
    }
    this.brokerOnline = false;
  }
  markBrokerOnline(atMs = this.clock()) {
    this.resumeOnline(atMs, true);
  }
  /** Resumes after a clean or ungraceful restart, dropping any uncheckpointed gap. */
  onBrokerRestart(startedAtMs = this.clock()) {
    this.resumeOnline(startedAtMs, false);
  }

  attemptClaim(taskId: string, claimer: string, expectedVersion: number, atMs = this.clock()) {
    const res = this.store.tryClaimOrWithdraw({
      action: 'claim',
      taskId,
      expectedVersion,
      claimer,
      atMs,
    });
    if (!res.won) return res;
    const item = this.store.getItem(res.window.workItemId);
    if (item) {
      const next = this.withClaimedTask(item, taskId);
      const late = item.state === 'held' && !item.finalHold && item.activeTaskId === taskId;
      this.store.saveItem(
        late ? { ...next, state: 'dispatched', reasonCode: 'claimed_late' } : next,
      );
    }
    return res;
  }

  handleTaskGivenBack(taskId: string, expectedVersion: number, atMs = this.clock()) {
    reqText(taskId, 'taskId');
    reqMs(atMs, 'atMs');
    const cur = this.store.getWindow(taskId);
    if (!cur) return { ok: false as const, reason: 'not_found' as const };
    if (cur.status !== 'claimed') return { ok: false as const, reason: 'not_claimed' as const };
    if (cur.version !== expectedVersion)
      return { ok: false as const, reason: 'version_mismatch' as const };
    const seg = this.brokerOnline ? atMs : null;
    const updated = this.store.compareAndSwapWindow(
      taskId,
      expectedVersion,
      freshWindow(cur.taskId, cur.workItemId, atMs, seg),
    );
    return updated
      ? { ok: true as const, window: updated }
      : { ok: false as const, reason: 'version_mismatch' as const };
  }

  tick(nowMs = this.clock()): { events: FollowupEvent[] } {
    reqMs(nowMs, 'nowMs');
    if (!this.brokerOnline) return { events: [] };
    const events: FollowupEvent[] = [];
    for (const w of this.store.listOpenWindows()) {
      const elapsedMs = elapsedAt(w, nowMs);
      const meta = {
        activeElapsedMs: elapsedMs,
        segmentStartedAtMs: Math.max(w.openSinceMs, w.segmentStartedAtMs ?? nowMs, nowMs),
      };
      if (!this.store.patchOpenWindowMetadata(w.taskId, w.version, meta)) continue;
      if (!w.noticeSent && elapsedMs >= DISPATCH_FOLLOWUP_THRESHOLDS.claimNoticeMs) {
        if (!this.store.patchOpenWindowMetadata(w.taskId, w.version, { noticeSent: true }))
          continue;
        const notice = { taskId: w.taskId, workItemId: w.workItemId, elapsedMs };
        events.push({ kind: 'claim_notice', ...notice });
        this.onNotice?.(notice);
      }
      if (w.windowHandled || elapsedMs < DISPATCH_FOLLOWUP_THRESHOLDS.claimWithdrawMs) continue;
      const evt = this.resolveExpiredWindow(w, elapsedMs, nowMs);
      if (evt) events.push(evt);
    }
    return { events };
  }

  handleTaskOutcome(input: TaskOutcomeInput): OutcomeResult {
    reqText(input.taskId, 'taskId');
    if (
      input.outcome === 'canceled' &&
      input.canceledBy !== 'nick' &&
      input.canceledBy !== 'creator'
    )
      throw new DispatchFollowupError('invalid_input', 'canceledBy must be nick or creator');
    const atMs = input.atMs ?? this.clock();
    reqMs(atMs, 'atMs');
    const w = this.store.getWindow(input.taskId);
    if (!w) return { action: 'ignored', reason: 'not_found' };
    const item = this.store.getItem(w.workItemId);
    if (!item || item.activeTaskId !== input.taskId)
      return { action: 'ignored', reason: 'stale_task' };
    const closed = this.closeWindowIfOpen(w, atMs);
    if (!closed) return { action: 'ignored', reason: 'not_found' };
    if (
      closed.status === 'withdrawn' ||
      item.state === 'canceled' ||
      item.state === 'accepted' ||
      item.state === 'reported'
    )
      return { action: 'ignored', reason: 'stale_task' };
    const claimed =
      input.wasClaimed === true ||
      w.status === 'claimed' ||
      w.claimedAtMs !== null ||
      closed.claimedAtMs !== null;
    const tracked = claimed ? this.withClaimedTask(item, input.taskId) : item;
    if (tracked.finalHold) return this.hold(tracked, 'canceled_by_nick', true);
    if (input.outcome === 'completed') return this.finish(tracked, 'reported', 'task_completed');
    if (input.outcome === 'canceled' && input.canceledBy === 'nick')
      return this.hold(tracked, 'canceled_by_nick', true);
    if (input.outcome === 'canceled' || input.outcome === 'rejected')
      return this.hold(tracked, 'task_refused');
    if (input.outcome === 'approval_expired') return this.hold(tracked, 'approval_expired');
    if (tracked.mode === 'workspace_edit') return this.hold(tracked, 'task_failed');
    if (
      tracked.retryCount >= DISPATCH_FOLLOWUP_THRESHOLDS.maxReadOnlyRetries ||
      tracked.claimedTaskIds.length >= DISPATCH_FOLLOWUP_THRESHOLDS.maxClaimedTasks
    )
      return this.hold(tracked, 'retry_exhausted');
    if (!this.hasLockAuthority(tracked)) return this.hold(tracked, 'lock_missing');
    return this.finish(tracked, 'queued', 'requeued');
  }

  private resolveExpiredWindow(
    w: ClaimWindowRecord,
    elapsedMs: number,
    nowMs: number,
  ): FollowupEvent | null {
    const item = this.store.getItem(w.workItemId);
    if (!item || item.state !== 'dispatched' || item.activeTaskId !== w.taskId || item.finalHold) {
      this.store.patchOpenWindowMetadata(w.taskId, w.version, { windowHandled: true });
      return null;
    }
    if (!this.hasLockAuthority(item)) return null;
    if (!this.hasAlternateRoute(item)) {
      if (!this.store.patchOpenWindowMetadata(w.taskId, w.version, { windowHandled: true }))
        return null;
      this.store.saveItem({ ...item, state: 'held', reasonCode: 'unclaimed' });
      return { kind: 'held_no_route', taskId: w.taskId, workItemId: w.workItemId, elapsedMs };
    }
    const cas = this.store.tryClaimOrWithdraw({
      action: 'withdraw',
      taskId: w.taskId,
      expectedVersion: w.version,
      atMs: nowMs,
    });
    if (!cas.won)
      return {
        kind: 'withdraw_lost_race',
        taskId: w.taskId,
        workItemId: w.workItemId,
        reason: cas.reason,
      };
    this.store.saveItem({ ...item, state: 'queued', reasonCode: 'requeued', activeTaskId: null });
    return { kind: 'withdrawn_for_reroute', taskId: w.taskId, workItemId: w.workItemId, elapsedMs };
  }

  private resumeOnline(atMs: number, onlyIfPaused: boolean) {
    reqMs(atMs, 'atMs');
    this.brokerStartedAtMs = atMs;
    this.brokerOnline = true;
    for (const w of this.store.listOpenWindows()) {
      if (onlyIfPaused && w.segmentStartedAtMs !== null) continue;
      this.store.patchOpenWindowMetadata(w.taskId, w.version, {
        segmentStartedAtMs: Math.max(w.openSinceMs, atMs),
      });
    }
  }
  private finish(
    item: FollowupItemRecord,
    state: 'reported',
    code: 'task_completed',
  ): OutcomeResult;
  private finish(item: FollowupItemRecord, state: 'queued', code: 'requeued'): OutcomeResult;
  private finish(
    item: FollowupItemRecord,
    state: 'reported' | 'queued',
    reasonCode: 'task_completed' | 'requeued',
  ): OutcomeResult {
    const retryCount = state === 'queued' ? item.retryCount + 1 : item.retryCount;
    this.store.saveItem({ ...item, state, reasonCode, retryCount, activeTaskId: null });
    return state === 'reported'
      ? { action: 'report', state, reasonCode: 'task_completed', retryAllowed: false }
      : {
          action: 'retry',
          state,
          reasonCode: 'requeued',
          retryAllowed: true,
          allowSameRouteFallback: true,
          final: false,
        };
  }
  private hold(item: FollowupItemRecord, reasonCode: HoldReason, final = false): OutcomeResult {
    this.store.saveItem({
      ...item,
      state: 'held',
      reasonCode,
      finalHold: final || item.finalHold,
      activeTaskId: null,
    });
    return { action: 'hold', state: 'held', reasonCode, retryAllowed: false, final };
  }
  private withClaimedTask(item: FollowupItemRecord, taskId: string): FollowupItemRecord {
    return item.claimedTaskIds.includes(taskId)
      ? item
      : { ...item, claimedTaskIds: [...item.claimedTaskIds, taskId] };
  }
  private closeWindowIfOpen(initial: ClaimWindowRecord, atMs: number) {
    let cur = initial;
    for (let i = 0; i < 2; i += 1) {
      if (cur.status === 'closed' || cur.status === 'withdrawn') return cur;
      const closed = this.store.compareAndSwapWindow(cur.taskId, cur.version, {
        ...cur,
        activeElapsedMs: elapsedAt(cur, atMs),
        segmentStartedAtMs: null,
        windowHandled: true,
        status: 'closed',
      });
      if (closed) return closed;
      const latest = this.store.getWindow(cur.taskId);
      if (!latest) return undefined;
      cur = latest;
    }
    if (cur.status === 'closed' || cur.status === 'withdrawn') return cur;
    throw new DispatchFollowupError('conflict', `Could not close window ${initial.taskId}`);
  }
}
