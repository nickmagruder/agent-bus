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
 * `AGENT_BUS_DISPATCH` (stays `off` by default).
 *
 * Never sets `auto_approved` or starts a worker; creates tasks only in
 * `'live'` mode (maps to `AGENT_BUS_DISPATCH=on` in Part 2) under a live
 * Orchestrator lock; hands own-platform winners back as `held` (Q3); never
 * double-creates open tasks; refuses secrets and invalid fields fail-closed.
 */

export const LIVE_DISPATCH_MODES = ['off', 'shadow', 'live'] as const;
export type LiveDispatchMode = (typeof LIVE_DISPATCH_MODES)[number];
export const DEFAULT_LIVE_DISPATCH_MODE: LiveDispatchMode = 'off';
export const LIVE_DISPATCH_LIMITS = {
  maxWriters: 3,
  maxAwaitingApproval: 3,
  maxErrorChars: 200,
  maxTaskIdChars: 64,
} as const;

export interface LiveDispatchLock {
  holderSessionId: string;
  holderPlatform: Platform;
  epoch: number;
  live: boolean;
}
export interface LiveDispatchWorkItem {
  id: string;
  title: string;
  brief: string;
  project: string;
  mode: TaskMode;
  createdBy: string;
  state?: 'queued' | 'dispatched' | 'reported' | 'accepted' | 'held' | 'canceled';
  lockEpoch?: number | null;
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
  maxWriters?: number;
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
type ErrorStage = 'create_task' | 'record_task' | 'hold_item';
type ErrorCode = 'creator_error' | 'invalid_task_id' | 'store_error';
type LockMeta = { platform: Platform; lockEpoch: number };
type Check<T> = { ok: true; value: T } | { ok: false; action: LiveDispatchAction };

export type LiveDispatchAction =
  | ({ readonly action: 'skip' } & Readonly<SkipData>)
  | ({ readonly action: 'hand_back' } & Readonly<HandBackData>)
  | ({ readonly action: 'refuse' } & Readonly<RefuseData>)
  | ({ readonly action: 'create_task'; readonly createdBy: string } & Readonly<CreatedData>);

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
  holdItem?(itemId: string, reason: 'own_platform', meta: LockMeta): Promise<void> | void;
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

const isPlatform = (v: string): v is Platform => (PLATFORMS as readonly string[]).includes(v);
const isLiveLock = (l: LiveDispatchLock | null | undefined): l is LiveDispatchLock =>
  l != null &&
  l.live &&
  typeof l.holderSessionId === 'string' &&
  l.holderSessionId.trim().length > 0 &&
  isPlatform(l.holderPlatform) &&
  Number.isSafeInteger(l.epoch) &&
  l.epoch >= 1;
const sameLock = (a: LiveDispatchLock, b: LiveDispatchLock | null | undefined): boolean =>
  isLiveLock(b) &&
  a.holderSessionId === b.holderSessionId &&
  a.holderPlatform === b.holderPlatform &&
  a.epoch === b.epoch;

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
): Check<never> => ({
  ok: false,
  action: { action: 'refuse', itemId, reason, message },
});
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

function checkLimits(
  item: LiveDispatchWorkItem,
  project: string,
  limits: LiveDispatchLimits | undefined,
): LiveDispatchSkipReason | undefined {
  if (!limits) return undefined;
  const maxA = limits.maxAwaitingApproval ?? LIVE_DISPATCH_LIMITS.maxAwaitingApproval;
  if (limits.awaitingApprovalCount !== undefined && limits.awaitingApprovalCount >= maxA) {
    return 'approval_limit_reached';
  }
  if (item.mode !== 'workspace_edit') return undefined;
  const maxW = limits.maxWriters ?? LIVE_DISPATCH_LIMITS.maxWriters;
  if (limits.activeWriters !== undefined && limits.activeWriters >= maxW)
    return 'writer_limit_reached';
  return limits.activeWriterProjects?.has(project) ? 'project_writer_busy' : undefined;
}

function validateEstimate(
  itemId: string,
  estimate: UsageEstimate | null | undefined,
): Check<Readonly<UsageEstimate> | undefined> {
  if (estimate == null) return { ok: true, value: undefined };
  if (estimate.window !== undefined && holdsSecret(estimate.window)) {
    return refuse(
      itemId,
      'secret_in_text',
      'The estimate holds something that looks like a token or key.',
    );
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
      tokens !== undefined && !(Number.isSafeInteger(tokens) && tokens >= 0),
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

function validatePayload(
  item: LiveDispatchWorkItem,
  route: LiveDispatchRoute,
  project: string,
): Check<LiveDispatchTaskPayload> {
  const texts = [item.title, item.brief, item.project, item.issueRef, route.model, route.effort];
  if (texts.some((v) => typeof v === 'string' && holdsSecret(v))) {
    return refuse(
      item.id,
      'secret_in_text',
      'The task holds something that looks like a token or key.',
    );
  }
  const issue = item.issueRef != null ? item.issueRef.toLowerCase() : undefined;
  const bad = firstBad(item.id, [
    [
      project === NO_PROJECT && item.project.trim().toLowerCase() !== NO_PROJECT,
      'Invalid target project name.',
    ],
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
    [
      route.model !== undefined && !MODEL_NAME.test(route.model),
      `model must match ${MODEL_NAME.source}.`,
    ],
    [
      route.effort !== undefined && !MODEL_NAME.test(route.effort),
      `effort must match ${MODEL_NAME.source}.`,
    ],
  ]);
  if (bad) return bad;
  const est = validateEstimate(item.id, route.estimate);
  if (!est.ok) return est;
  // Explicit allowlist: never spreads input, so auto_approved/spawn cannot leak in.
  return {
    ok: true,
    value: Object.freeze({
      to_platform: route.platform,
      to_project: project,
      title: item.title.trim(),
      brief: item.brief,
      mode: item.mode,
      ...(item.workType != null ? { work_type: item.workType } : {}),
      ...(item.workTier != null ? { tier: item.workTier } : {}),
      ...(issue !== undefined ? { issue } : {}),
      ...(route.model !== undefined ? { model: route.model } : {}),
      ...(route.effort !== undefined ? { effort: route.effort } : {}),
      ...(est.value !== undefined ? { estimate: est.value } : {}),
    }),
  };
}

/** Pure, deterministic planner for one ready work item and its ranked routes. */
export function planLiveDispatch(input: LiveDispatchPlanInput): LiveDispatchAction {
  const { mode, lock, item, rankedRoutes, limits } = input;
  if (mode !== 'live') return skip(item.id, 'mode_disabled');
  const existingTaskId = item.openTaskId?.trim();
  if (existingTaskId) return skip(item.id, 'already_has_open_task', existingTaskId);
  if (item.state !== undefined && item.state !== 'queued') return skip(item.id, 'item_not_queued');
  if (!isLiveLock(lock)) return skip(item.id, 'no_live_lock');
  if (item.lockEpoch != null && item.lockEpoch !== lock.epoch)
    return skip(item.id, 'lock_epoch_mismatch');
  const project = projectSlug(item.project);
  const limitReason = checkLimits(item, project, limits);
  if (limitReason) return skip(item.id, limitReason);
  const winner = rankedRoutes.find((r) => r.eligible);
  if (!winner) return skip(item.id, 'no_eligible_route');
  if (!isPlatform(winner.platform)) return skip(item.id, 'invalid_route');
  // Same-platform tasks remain refused (Nick's 2026-12-26 decision Q3).
  if (
    winner.platform === lock.holderPlatform ||
    parseSessionId(item.createdBy)?.platform === winner.platform
  ) {
    return {
      action: 'hand_back',
      itemId: item.id,
      reason: 'own_platform',
      platform: winner.platform,
      targetState: 'held',
    };
  }
  const validated = validatePayload(item, winner, project);
  return validated.ok
    ? {
        action: 'create_task',
        itemId: item.id,
        lockEpoch: lock.epoch,
        createdBy: item.createdBy,
        payload: validated.value,
      }
    : validated.action;
}

/** Plans and executes one live-dispatch step using injected creator and item store. */
export async function executeLiveDispatch(
  input: LiveDispatchPlanInput,
  deps: LiveDispatchExecuteDeps,
): Promise<LiveDispatchExecuteResult> {
  const plan = planLiveDispatch(input);
  const onErr = (
    stage: ErrorStage,
    errorCode: ErrorCode,
    fallback: string,
    err?: unknown,
    taskId?: string,
  ): LiveDispatchExecuteResult => ({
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
  if (plan.action === 'refuse')
    return { status: 'refused', itemId: plan.itemId, reason: plan.reason, message: plan.message };
  if (plan.action === 'hand_back') {
    const { itemId, reason, platform, targetState } = plan;
    if (deps.store.holdItem && isLiveLock(input.lock)) {
      try {
        await deps.store.holdItem(itemId, reason, { platform, lockEpoch: input.lock.epoch });
      } catch (err) {
        return onErr('hold_item', 'store_error', 'Failed to hold work item.', err);
      }
    }
    return { status: 'handed_back', itemId, reason, platform, targetState };
  }
  const openId = (await deps.store.getOpenTaskId?.(plan.itemId))?.trim();
  if (openId)
    return {
      status: 'skipped',
      itemId: plan.itemId,
      reason: 'already_has_open_task',
      existingTaskId: openId,
    };
  if (deps.readLock && isLiveLock(input.lock) && !sameLock(input.lock, await deps.readLock())) {
    return { status: 'skipped', itemId: plan.itemId, reason: 'lock_changed' };
  }
  let created: { readonly taskId: string };
  try {
    created = await deps.createTask(plan.payload, {
      itemId: plan.itemId,
      lockEpoch: plan.lockEpoch,
      createdBy: plan.createdBy,
    });
  } catch (err) {
    return onErr('create_task', 'creator_error', 'Task creator failed.', err);
  }
  if (!isValidTaskId(created.taskId))
    return onErr('create_task', 'invalid_task_id', 'Task creator returned an invalid task ID.');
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
