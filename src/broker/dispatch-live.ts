import { PLATFORMS, type Platform } from '../shared/platform.ts';
import { NO_PROJECT, parseSessionId, projectSlug } from '../shared/session-id.ts';
import {
  ISSUE_REF,
  MODEL_NAME,
  WINDOW_LABEL,
  WORK_TIERS,
  WORK_TYPES,
  type UsageEstimate,
} from '../shared/task-usage.ts';
import { TASK_MODES, type TaskMode } from './task-store.ts';
import { holdsSecret, TASK_LIMITS } from './tasks.ts';

/**
 * Standalone Step 5 live-dispatch planner & safety guard (Part 1 of #409,
 * docs/dispatcher.md). Not wired into SQLite, the broker tick, or
 * `AGENT_BUS_DISPATCH` (stays `off`; Part 2 waits on #408, clankers#295, #312).
 * Never sets `auto_approved` or starts a worker; creates tasks only in `'on'`
 * mode under a snapshotted live lock; hands own-platform winners back as `held`
 * (Q3). Part 1 split: if `recordCreatedTask` fails after `createTask` succeeds,
 * callers must reconcile/hold using the returned `taskId` before retrying.
 * Part 2 must collapse both into one SQLite transaction and always supply
 * `getOpenTaskId`, `readLock`, and `limits`.
 */

export const LIVE_DISPATCH_MODES = ['off', 'shadow', 'on'] as const;
export type LiveDispatchMode = (typeof LIVE_DISPATCH_MODES)[number];
export const DEFAULT_LIVE_DISPATCH_MODE: LiveDispatchMode = 'off';
export const LIVE_DISPATCH_LIMITS = {
  maxWriters: 3,
  maxAwaitingApproval: 3,
  maxErrorChars: 200,
  maxTaskIdChars: 64,
} as const;

const REDACTED_ID = '[redacted]';
const SECRET_MSG = 'The task holds something that looks like a token or key.';

export interface LiveDispatchLock {
  holderSessionId: string;
  holderPlatform: Platform;
  epoch: number;
  live: boolean;
}
export type LockSnapshot = Readonly<{
  holderSessionId: string;
  holderPlatform: Platform;
  epoch: number;
}>;
export interface LiveDispatchWorkItem {
  id: string;
  title: string;
  brief: string;
  project: string;
  mode: TaskMode;
  createdBy: string;
  state: 'queued' | 'dispatched' | 'reported' | 'accepted' | 'held' | 'canceled';
  lockEpoch: number;
  openTaskId?: string | null;
  workType?: (typeof WORK_TYPES)[number] | null;
  workTier?: (typeof WORK_TIERS)[number] | null;
  issueRef?: string | null;
}
/** Route entry ordered best-first by `scoreRoutes` (#406). */
export interface LiveDispatchRoute {
  platform: Platform;
  eligible: boolean;
  model?: string;
  effort?: string;
  estimate?: UsageEstimate | null;
  score?: number;
  skipReason?: string;
}
export interface LiveDispatchLimits {
  activeWriters?: number;
  activeWriterProjects?: ReadonlySet<string>;
  awaitingApprovalCount?: number;
  /** Optional tightening cap; values above `LIVE_DISPATCH_LIMITS.maxWriters` are clamped to 3. */
  maxWriters?: number;
  /** Optional tightening cap; values above `LIVE_DISPATCH_LIMITS.maxAwaitingApproval` are clamped to 3. */
  maxAwaitingApproval?: number;
}
/** Frozen allowlisted payload: omits `auto_approved`, `to_session`, and worker-start fields. */
export interface LiveDispatchTaskPayload {
  readonly to_platform: Platform;
  readonly to_project: string;
  readonly title: string;
  readonly brief: string;
  readonly mode: TaskMode;
  readonly work_type?: (typeof WORK_TYPES)[number];
  readonly tier?: (typeof WORK_TIERS)[number];
  readonly issue?: string;
  readonly model?: string;
  readonly effort?: string;
  readonly estimate?: Readonly<UsageEstimate>;
}
export type LiveDispatchSkipReason =
  | 'mode_disabled'
  | 'already_has_open_task'
  | 'item_not_queued'
  | 'no_live_lock'
  | 'lock_epoch_mismatch'
  | 'lock_changed'
  | 'writer_limit_reached'
  | 'project_writer_busy'
  | 'approval_limit_reached'
  | 'no_eligible_route'
  | 'invalid_route';
export type LiveDispatchRefusalReason = 'secret_in_text' | 'invalid_payload';

type SkipData = { itemId: string; reason: LiveDispatchSkipReason; existingTaskId?: string };
type HandBackData = {
  itemId: string;
  reason: 'own_platform';
  platform: Platform;
  targetState: 'held';
};
type RefuseData = { itemId: string; reason: LiveDispatchRefusalReason; message: string };
type CreatedData = { itemId: string; lockEpoch: number; payload: LiveDispatchTaskPayload };
type ErrorStage = 'check_open_task' | 'check_lock' | 'create_task' | 'record_task' | 'hold_item';
type ErrorCode = 'creator_error' | 'invalid_task_id' | 'store_error' | 'lock_error';
type LockMeta = { platform: Platform; lockEpoch: number };
type Check<T> = { ok: true; value: T } | { ok: false; action: LiveDispatchAction };
type ItemFields = { creatorPlatform: Platform; project: string; issue: string | undefined };
type ErrBuilder = (
  stage: ErrorStage,
  errorCode: ErrorCode,
  fallback: string,
  err?: unknown,
  taskId?: string,
) => LiveDispatchExecuteResult;

export type LiveDispatchAction =
  | ({ readonly action: 'skip' } & Readonly<SkipData>)
  | ({ readonly action: 'hand_back'; readonly lock: LockSnapshot } & Readonly<HandBackData>)
  | ({ readonly action: 'refuse' } & Readonly<RefuseData>)
  | ({
      readonly action: 'create_task';
      readonly createdBy: string;
      readonly lock: LockSnapshot;
    } & Readonly<CreatedData>);

export interface LiveDispatchPlanInput {
  mode: LiveDispatchMode;
  lock: LiveDispatchLock | null | undefined;
  item: LiveDispatchWorkItem;
  rankedRoutes: readonly LiveDispatchRoute[];
  limits?: LiveDispatchLimits;
}
export type TaskCreator = (
  payload: LiveDispatchTaskPayload,
  context: { readonly itemId: string; readonly lockEpoch: number; readonly createdBy: string },
) => Promise<{ readonly taskId: string }> | { readonly taskId: string };
export interface LiveDispatchItemStore {
  getOpenTaskId?(itemId: string): Promise<string | null | undefined> | string | null | undefined;
  recordCreatedTask(itemId: string, taskId: string, meta: LockMeta): Promise<void> | void;
  holdItem(itemId: string, reason: 'own_platform', meta: LockMeta): Promise<void> | void;
}
export interface LiveDispatchExecuteDeps {
  createTask: TaskCreator;
  store: LiveDispatchItemStore;
  readLock?: () =>
    Promise<LiveDispatchLock | null | undefined> | LiveDispatchLock | null | undefined;
}
export type LiveDispatchExecuteResult =
  | ({ readonly status: 'skipped' } & Readonly<SkipData>)
  | ({ readonly status: 'handed_back' } & Readonly<HandBackData>)
  | ({ readonly status: 'refused' } & Readonly<RefuseData>)
  | ({ readonly status: 'created'; readonly taskId: string } & Readonly<CreatedData>)
  | {
      readonly status: 'error';
      readonly itemId: string;
      readonly stage: ErrorStage;
      readonly errorCode: ErrorCode;
      readonly errorMessage: string;
      readonly taskId?: string;
    };

const isPlatform = (v: unknown): v is Platform =>
  typeof v === 'string' && (PLATFORMS as readonly string[]).includes(v);
const isCount = (v: unknown): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isLiveLock = (l: LiveDispatchLock | null | undefined): l is LiveDispatchLock =>
  l != null &&
  l.live === true &&
  typeof l.holderSessionId === 'string' &&
  l.holderSessionId.trim().length > 0 &&
  !holdsSecret(l.holderSessionId) &&
  isPlatform(l.holderPlatform) &&
  parseSessionId(l.holderSessionId)?.platform === l.holderPlatform &&
  Number.isSafeInteger(l.epoch) &&
  l.epoch >= 1;
const sameLock = (snapshot: LockSnapshot, current: LiveDispatchLock | null | undefined): boolean =>
  isLiveLock(current) &&
  snapshot.holderSessionId === current.holderSessionId &&
  snapshot.holderPlatform === current.holderPlatform &&
  snapshot.epoch === current.epoch;

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

const isValidTaskId = (v: unknown): v is string =>
  typeof v === 'string' &&
  v.length > 0 &&
  v.length <= LIVE_DISPATCH_LIMITS.maxTaskIdChars &&
  v.trim() === v &&
  !/\s/.test(v) &&
  !hasControlChars(v) &&
  !holdsSecret(v);

function normalizeProject(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const slug = projectSlug(raw);
  return slug === NO_PROJECT && raw.trim().toLowerCase() !== NO_PROJECT ? undefined : slug;
}

function sanitizeError(err: unknown, fallback: string): string {
  const raw = err instanceof Error ? err.message : typeof err === 'string' ? err : fallback;
  const clean = raw.replace(/\s+/g, ' ').trim();
  return !clean || holdsSecret(clean)
    ? fallback
    : clean.slice(0, LIVE_DISPATCH_LIMITS.maxErrorChars);
}

const refuse = (
  itemId: string,
  reason: LiveDispatchRefusalReason,
  message: string,
): Check<never> => ({ ok: false, action: { action: 'refuse', itemId, reason, message } });
const skip = (
  itemId: string,
  reason: LiveDispatchSkipReason,
  existingTaskId?: string,
): LiveDispatchAction => ({
  action: 'skip',
  itemId,
  reason,
  ...(existingTaskId !== undefined ? { existingTaskId } : {}),
});
const firstBad = (
  itemId: string,
  checks: ReadonlyArray<[boolean, string]>,
): Check<never> | undefined => {
  const hit = checks.find(([bad]) => bad);
  return hit ? refuse(itemId, 'invalid_payload', hit[1]) : undefined;
};
const safeItemId = (id: unknown): string | undefined =>
  typeof id === 'string' && !holdsSecret(id) ? id : undefined;

function checkLimits(
  mode: TaskMode,
  project: string,
  limits: LiveDispatchLimits | undefined,
): LiveDispatchSkipReason | undefined {
  if (!limits) return undefined;
  const within = (n: number | undefined, rawMax: number | undefined, cap: number) => {
    if (rawMax !== undefined && !isCount(rawMax)) return false;
    const max = Math.min(rawMax ?? cap, cap);
    return n === undefined || (isCount(n) && n < max);
  };
  if (
    !within(
      limits.awaitingApprovalCount,
      limits.maxAwaitingApproval,
      LIVE_DISPATCH_LIMITS.maxAwaitingApproval,
    )
  ) {
    return 'approval_limit_reached';
  }
  if (mode !== 'workspace_edit') return undefined;
  if (!within(limits.activeWriters, limits.maxWriters, LIVE_DISPATCH_LIMITS.maxWriters)) {
    return 'writer_limit_reached';
  }
  if (limits.activeWriterProjects) {
    for (const entry of limits.activeWriterProjects) {
      const slug = normalizeProject(entry);
      if (slug === undefined || slug === project) return 'project_writer_busy';
    }
  }
  return undefined;
}

function validateEstimate(
  itemId: string,
  estimate: UsageEstimate | null | undefined,
): Check<Readonly<UsageEstimate> | undefined> {
  if (estimate == null) return { ok: true, value: undefined };
  if (typeof estimate.window === 'string' && holdsSecret(estimate.window)) {
    return refuse(itemId, 'secret_in_text', SECRET_MSG);
  }
  const window = estimate.window?.trim();
  const { percent, tokens } = estimate;
  const pre = firstBad(itemId, [
    [
      (window === undefined) !== (percent === undefined),
      'estimate.window and estimate.percent must be given together.',
    ],
    [window === undefined && tokens === undefined, 'estimate needs window and percent, or tokens.'],
    [
      tokens !== undefined && !isCount(tokens),
      'estimate.tokens must be a whole number, 0 or more.',
    ],
  ]);
  if (pre) return pre;
  if (window === undefined || percent === undefined)
    return { ok: true, value: Object.freeze({ tokens }) };
  const post = firstBad(itemId, [
    [
      window.length > WINDOW_LABEL.maxChars || !WINDOW_LABEL.pattern.test(window),
      `estimate.window must be 1..${WINDOW_LABEL.maxChars} chars: ${WINDOW_LABEL.rule}.`,
    ],
    [
      !(Number.isFinite(percent) && percent >= 0 && percent <= 100),
      'estimate.percent must be a number from 0 to 100.',
    ],
  ]);
  if (post) return post;
  return {
    ok: true,
    value: Object.freeze(tokens === undefined ? { window, percent } : { window, percent, tokens }),
  };
}

function validateItemFields(itemId: string, item: LiveDispatchWorkItem): Check<ItemFields> {
  const texts = [item.createdBy, item.title, item.brief, item.project, item.issueRef];
  if (texts.some((v) => typeof v === 'string' && holdsSecret(v))) {
    return refuse(itemId, 'secret_in_text', SECRET_MSG);
  }
  const creator = typeof item.createdBy === 'string' ? parseSessionId(item.createdBy) : undefined;
  const project = normalizeProject(item.project);
  const issue = item.issueRef != null ? item.issueRef.toLowerCase() : undefined;
  if (creator === undefined) {
    return refuse(itemId, 'invalid_payload', 'createdBy must be a valid session ID.');
  }
  if (project === undefined) {
    return refuse(itemId, 'invalid_payload', 'Invalid target project name.');
  }
  const bad = firstBad(itemId, [
    [
      item.title.length > TASK_LIMITS.titleMax || !item.title.trim() || hasControlChars(item.title),
      `title must be 1..${TASK_LIMITS.titleMax} single-line chars.`,
    ],
    [
      item.brief.length > TASK_LIMITS.textMax || !item.brief.trim(),
      `brief must be 1..${TASK_LIMITS.textMax} chars.`,
    ],
    [
      !(TASK_MODES as readonly string[]).includes(item.mode),
      `mode must be one of: ${TASK_MODES.join(', ')}.`,
    ],
    [
      item.workType != null && !(WORK_TYPES as readonly string[]).includes(item.workType),
      'Invalid work_type value.',
    ],
    [
      item.workTier != null && !(WORK_TIERS as readonly string[]).includes(item.workTier),
      'Invalid tier value.',
    ],
    [issue !== undefined && !ISSUE_REF.test(issue), 'issue must be owner/repo#12.'],
  ]);
  if (bad) return bad;
  return {
    ok: true,
    value: { creatorPlatform: creator.platform, project, issue },
  };
}

function validateRouteFields(
  itemId: string,
  route: LiveDispatchRoute,
): Check<Readonly<UsageEstimate> | undefined> {
  if ([route.model, route.effort].some((v) => typeof v === 'string' && holdsSecret(v))) {
    return refuse(itemId, 'secret_in_text', SECRET_MSG);
  }
  const bad = firstBad(itemId, [
    [
      route.model !== undefined && !MODEL_NAME.test(route.model),
      `model must match ${MODEL_NAME.source}.`,
    ],
    [
      route.effort !== undefined && !MODEL_NAME.test(route.effort),
      `effort must match ${MODEL_NAME.source}.`,
    ],
  ]);
  return bad ?? validateEstimate(itemId, route.estimate);
}

/** Pure, deterministic planner for one ready work item and its ranked routes. */
export function planLiveDispatch(input: LiveDispatchPlanInput): LiveDispatchAction {
  const { mode, lock, item, rankedRoutes, limits } = input;
  const itemId = safeItemId(item.id);
  if (mode !== 'on') return skip(itemId ?? REDACTED_ID, 'mode_disabled');
  if (itemId === undefined)
    return { action: 'refuse', itemId: REDACTED_ID, reason: 'secret_in_text', message: SECRET_MSG };
  const existingTaskId = typeof item.openTaskId === 'string' ? item.openTaskId.trim() : undefined;
  if (existingTaskId) {
    return holdsSecret(existingTaskId)
      ? { action: 'refuse', itemId, reason: 'secret_in_text', message: SECRET_MSG }
      : skip(itemId, 'already_has_open_task', existingTaskId);
  }
  if (item.state !== 'queued') return skip(itemId, 'item_not_queued');
  if (!isLiveLock(lock)) return skip(itemId, 'no_live_lock');
  if (!Number.isSafeInteger(item.lockEpoch) || item.lockEpoch !== lock.epoch) {
    return skip(itemId, 'lock_epoch_mismatch');
  }
  // Freeze a copy before any await so later mutations to input.lock cannot skip re-verification.
  const snapshot: LockSnapshot = Object.freeze({
    holderSessionId: lock.holderSessionId,
    holderPlatform: lock.holderPlatform,
    epoch: lock.epoch,
  });
  const fields = validateItemFields(itemId, item);
  if (!fields.ok) return fields.action;
  const limitReason = checkLimits(item.mode, fields.value.project, limits);
  if (limitReason) return skip(itemId, limitReason);
  const winner = rankedRoutes.find((r) => r.eligible);
  if (!winner) return skip(itemId, 'no_eligible_route');
  if (!isPlatform(winner.platform)) return skip(itemId, 'invalid_route');
  const routeCheck = validateRouteFields(itemId, winner);
  if (!routeCheck.ok) return routeCheck.action;
  // Same-platform tasks remain refused (Nick's 2026-12-26 decision Q3).
  if (
    winner.platform === snapshot.holderPlatform ||
    fields.value.creatorPlatform === winner.platform
  ) {
    return {
      action: 'hand_back',
      itemId,
      reason: 'own_platform',
      platform: winner.platform,
      targetState: 'held',
      lock: snapshot,
    };
  }
  // Explicit allowlist: never spreads input, so auto_approved/spawn cannot leak in.
  const payload: LiveDispatchTaskPayload = Object.freeze({
    to_platform: winner.platform,
    to_project: fields.value.project,
    title: item.title.trim(),
    brief: item.brief,
    mode: item.mode,
    ...(item.workType != null ? { work_type: item.workType } : {}),
    ...(item.workTier != null ? { tier: item.workTier } : {}),
    ...(fields.value.issue !== undefined ? { issue: fields.value.issue } : {}),
    ...(winner.model !== undefined ? { model: winner.model } : {}),
    ...(winner.effort !== undefined ? { effort: winner.effort } : {}),
    ...(routeCheck.value !== undefined ? { estimate: routeCheck.value } : {}),
  });
  return {
    action: 'create_task',
    itemId,
    lockEpoch: snapshot.epoch,
    createdBy: item.createdBy,
    lock: snapshot,
    payload,
  };
}

async function recheckBeforeMutate(
  itemId: string,
  snapshot: LockSnapshot,
  deps: LiveDispatchExecuteDeps,
  onErr: ErrBuilder,
): Promise<LiveDispatchExecuteResult | undefined> {
  if (deps.store.getOpenTaskId) {
    let rawOpenId: string | null | undefined;
    try {
      rawOpenId = await deps.store.getOpenTaskId(itemId);
    } catch (err) {
      return onErr('check_open_task', 'store_error', 'Failed to check existing open task.', err);
    }
    const openId = typeof rawOpenId === 'string' ? rawOpenId.trim() : undefined;
    if (openId) {
      return holdsSecret(openId)
        ? { status: 'refused', itemId, reason: 'secret_in_text', message: SECRET_MSG }
        : { status: 'skipped', itemId, reason: 'already_has_open_task', existingTaskId: openId };
    }
  }
  if (deps.readLock) {
    let current: LiveDispatchLock | null | undefined;
    try {
      current = await deps.readLock();
    } catch (err) {
      return onErr('check_lock', 'lock_error', 'Failed to read Orchestrator lock.', err);
    }
    if (!sameLock(snapshot, current)) return { status: 'skipped', itemId, reason: 'lock_changed' };
  }
  return undefined;
}

/** Plans and executes one live-dispatch step using injected creator and item store. */
export async function executeLiveDispatch(
  input: LiveDispatchPlanInput,
  deps: LiveDispatchExecuteDeps,
): Promise<LiveDispatchExecuteResult> {
  const plan = planLiveDispatch(input);
  const onErr: ErrBuilder = (stage, errorCode, fallback, err, taskId) => ({
    status: 'error',
    itemId: plan.itemId,
    stage,
    errorCode,
    errorMessage: err === undefined ? fallback : sanitizeError(err, fallback),
    ...(taskId !== undefined ? { taskId } : {}),
  });
  if (plan.action === 'skip') {
    const { itemId, reason, existingTaskId } = plan;
    return { status: 'skipped', itemId, reason, ...(existingTaskId ? { existingTaskId } : {}) };
  }
  if (plan.action === 'refuse') {
    return { status: 'refused', itemId: plan.itemId, reason: plan.reason, message: plan.message };
  }
  const raced = await recheckBeforeMutate(plan.itemId, plan.lock, deps, onErr);
  if (raced) return raced;
  if (plan.action === 'hand_back') {
    const { itemId, reason, platform, targetState } = plan;
    if (typeof deps.store.holdItem !== 'function') {
      return onErr('hold_item', 'store_error', 'Failed to hold work item.');
    }
    try {
      await deps.store.holdItem(itemId, reason, { platform, lockEpoch: plan.lock.epoch });
    } catch (err) {
      return onErr('hold_item', 'store_error', 'Failed to hold work item.', err);
    }
    return { status: 'handed_back', itemId, reason, platform, targetState };
  }
  let created: { readonly taskId: string } | null | undefined;
  try {
    created = await deps.createTask(plan.payload, {
      itemId: plan.itemId,
      lockEpoch: plan.lockEpoch,
      createdBy: plan.createdBy,
    });
  } catch (err) {
    return onErr('create_task', 'creator_error', 'Task creator failed.', err);
  }
  if (!isValidTaskId(created?.taskId)) {
    return onErr('create_task', 'invalid_task_id', 'Task creator returned an invalid task ID.');
  }
  try {
    await deps.store.recordCreatedTask(plan.itemId, created.taskId, {
      platform: plan.payload.to_platform,
      lockEpoch: plan.lockEpoch,
    });
  } catch (err) {
    return onErr(
      'record_task',
      'store_error',
      'Failed to record created task ID.',
      err,
      created.taskId,
    );
  }
  return {
    status: 'created',
    itemId: plan.itemId,
    taskId: created.taskId,
    lockEpoch: plan.lockEpoch,
    payload: plan.payload,
  };
}
