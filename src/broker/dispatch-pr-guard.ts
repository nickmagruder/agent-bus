import { z } from 'zod';
import { REPO_PATTERN } from '../shared/config.ts';
import { TERMINAL_TASK_STATES, type TaskState } from '../shared/task-states.ts';
import { errorMessage, silentLogger, type Logger } from './log.ts';

/**
 * Dispatcher Step 7 core (#411 Part 1, docs/dispatcher.md): standalone closed-PR
 * reconciliation guard. Uses injected PR reader, store actions and notice store
 * with no SQLite migration, Slack wiring, approval methods, or worker starts.
 */

const MAX_DETAIL_LENGTH = 240;
const nonEmpty = z.string().refine((v) => v.trim().length > 0);
const prRefSchema = z.object({
  repo: z.string().regex(REPO_PATTERN),
  number: z.number().int().positive().safe(),
});
const prStateSchema = z.discriminatedUnion('state', [
  z.object({ state: z.literal('open') }),
  z.object({ state: z.literal('closed') }),
  z.object({ state: z.literal('merged') }),
  z.object({ state: z.literal('unreadable'), reason: z.string() }),
]);
const withdrawResultSchema = z.object({
  outcome: z.enum(['withdrawn_and_held', 'claimed_race', 'already_closed', 'ownership_mismatch']),
});

export type GuardWorkItemState =
  'queued' | 'dispatched' | 'reported' | 'accepted' | 'held' | 'canceled';
export type ClosedPrState = 'closed' | 'merged';
export type ClosedPrReasonCode = 'pr_closed' | 'pr_merged';
export type WorkItemPrRef = z.infer<typeof prRefSchema>;
export type PrStateResult = z.infer<typeof prStateSchema>;
export type WithdrawAndHoldResult = z.infer<typeof withdrawResultSchema>;

export interface GuardLinkedTask {
  readonly taskId: string;
  readonly state: TaskState;
  readonly createdBy: string;
  readonly dispatcherOwned: boolean;
  readonly workItemId: string;
}

export interface GuardWorkItem {
  readonly id: string;
  readonly state: GuardWorkItemState;
  readonly ownerSession: string;
  readonly pr: WorkItemPrRef | null;
  readonly task: GuardLinkedTask | null;
}

export interface PrStateReader {
  readState(pr: WorkItemPrRef): Promise<PrStateResult> | PrStateResult;
}

export interface ClosedPrActionPayload {
  readonly itemId: string;
  readonly taskId: string;
  readonly ownerSession: string;
  readonly pr: WorkItemPrRef;
  readonly prState: ClosedPrState;
  readonly reasonCode: ClosedPrReasonCode;
  readonly reason: string;
}

export type WithdrawAndHoldRequest = ClosedPrActionPayload;
export type ClaimedTaskNotice = ClosedPrActionPayload;

export interface ClosedPrNoticeStore {
  has(taskId: string, prState: ClosedPrState): boolean;
  record(taskId: string, prState: ClosedPrState, recordedAt: string): void;
}

export interface ClosedPrGuardActions {
  listWorkItems(): Promise<readonly GuardWorkItem[]> | readonly GuardWorkItem[];
  withdrawTaskAndHoldItem(
    request: WithdrawAndHoldRequest,
  ): Promise<WithdrawAndHoldResult> | WithdrawAndHoldResult;
  notifyClaimedTask(notice: ClaimedTaskNotice): Promise<void> | void;
}

export interface ClosedPrGuardDeps {
  readonly allowedRepos: readonly string[];
  readonly prReader: PrStateReader;
  readonly actions: ClosedPrGuardActions;
  readonly notices: ClosedPrNoticeStore;
  readonly now?: () => Date;
  readonly log?: Logger;
}

export type ClosedPrItemOutcome =
  | 'withdrawn'
  | 'notified_claimed'
  | 'already_notified'
  | 'open_untouched'
  | 'unreadable'
  | 'skipped_inactive_item'
  | 'skipped_no_pr'
  | 'skipped_invalid_pr'
  | 'skipped_repo_not_allowed'
  | 'skipped_no_task'
  | 'skipped_terminal_task'
  | 'skipped_not_dispatcher_owned'
  | 'skipped_ownership_mismatch'
  | 'error';

export interface ClosedPrItemResult {
  readonly itemId: string;
  readonly taskId: string | null;
  readonly pr: string | null;
  readonly outcome: ClosedPrItemOutcome;
  readonly reasonCode?: ClosedPrReasonCode;
  readonly detail?: string;
}

export interface ClosedPrCounts {
  readonly inspected: number;
  readonly withdrawn: number;
  readonly notified: number;
  readonly alreadyNotified: number;
  readonly open: number;
  readonly unreadable: number;
  readonly skipped: number;
  readonly errors: number;
}

export interface ClosedPrReconcileResult {
  readonly outcomes: readonly ClosedPrItemResult[];
  readonly counts: ClosedPrCounts;
  readonly listError?: string;
}

export const formatPrRef = (pr: WorkItemPrRef): string => `${pr.repo}#${pr.number}`;

/** Reference in-memory notice tracker, keyed by `(prState, taskId)` so keys never collide. */
export class InMemoryClosedPrNoticeStore implements ClosedPrNoticeStore {
  private readonly sent = new Map<string, string>();
  has(taskId: string, prState: ClosedPrState): boolean {
    return this.sent.has(`${prState}:${taskId}`);
  }
  record(taskId: string, prState: ClosedPrState, recordedAt: string): void {
    this.sent.set(`${prState}:${taskId}`, recordedAt);
  }
}

const OUTCOME_BUCKETS: Partial<Record<ClosedPrItemOutcome, keyof ClosedPrCounts>> = {
  withdrawn: 'withdrawn',
  notified_claimed: 'notified',
  already_notified: 'alreadyNotified',
  open_untouched: 'open',
  unreadable: 'unreadable',
  error: 'errors',
};

const resultOf = (
  itemId: string,
  taskId: string | null,
  pr: string | null,
  outcome: ClosedPrItemOutcome,
  extra?: { reasonCode?: ClosedPrReasonCode; detail?: string },
): ClosedPrItemResult => ({ itemId, taskId, pr, outcome, ...extra });

function sanitizeText(raw: string): string {
  let cleaned = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    cleaned += code < 32 || code === 127 ? ' ' : raw[i];
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  return collapsed.length <= MAX_DETAIL_LENGTH
    ? collapsed
    : `${collapsed.slice(0, MAX_DETAIL_LENGTH - 3)}...`;
}

function buildAllowedRepoSet(allowedRepos: readonly string[]): ReadonlySet<string> {
  const allowed = new Set<string>();
  for (const raw of allowedRepos) {
    const trimmed = raw.trim();
    if (REPO_PATTERN.test(trimmed)) allowed.add(trimmed.toLowerCase());
  }
  return allowed;
}

const isNonEmpty = (value: string): boolean => nonEmpty.safeParse(value).success;
const reasonCodeFor = (prState: ClosedPrState): ClosedPrReasonCode =>
  prState === 'merged' ? 'pr_merged' : 'pr_closed';

async function readPrStateCached(
  pr: WorkItemPrRef,
  cache: Map<string, PrStateResult>,
  prReader: PrStateReader,
): Promise<PrStateResult> {
  const key = `${pr.repo.toLowerCase()}#${pr.number}`;
  const cached = cache.get(key);
  if (cached) return cached;

  let resolved: PrStateResult;
  try {
    const parsed = prStateSchema.safeParse(await prReader.readState(pr));
    resolved = parsed.success
      ? parsed.data.state === 'unreadable'
        ? { state: 'unreadable', reason: sanitizeText(parsed.data.reason) || 'unreadable PR' }
        : parsed.data
      : { state: 'unreadable', reason: 'PR reader returned an invalid state.' };
  } catch (error) {
    resolved = {
      state: 'unreadable',
      reason: sanitizeText(errorMessage(error)) || 'unreadable PR',
    };
  }
  cache.set(key, resolved);
  return resolved;
}

async function notifyClaimedOnce(
  item: GuardWorkItem,
  task: GuardLinkedTask,
  pr: WorkItemPrRef,
  prState: ClosedPrState,
  deps: Pick<ClosedPrGuardDeps, 'actions' | 'notices'>,
  now: () => Date,
  log: Logger,
): Promise<ClosedPrItemResult> {
  const prRef = formatPrRef(pr);
  const reasonCode = reasonCodeFor(prState);
  if (deps.notices.has(task.taskId, prState)) {
    return resultOf(item.id, task.taskId, prRef, 'already_notified', { reasonCode });
  }
  const reason = `PR ${prRef} is ${prState} while task ${sanitizeText(task.taskId)} is claimed; left untouched.`;
  try {
    await deps.actions.notifyClaimedTask({
      itemId: item.id,
      taskId: task.taskId,
      ownerSession: item.ownerSession,
      pr,
      prState,
      reasonCode,
      reason,
    });
    // Record only after delivery succeeds so a transient failure retries next tick.
    deps.notices.record(task.taskId, prState, now().toISOString());
    return resultOf(item.id, task.taskId, prRef, 'notified_claimed', {
      reasonCode,
      detail: reason,
    });
  } catch (error) {
    const detail = sanitizeText(errorMessage(error));
    log('error', 'dispatch PR guard failed to notify claimed task', {
      itemId: item.id,
      taskId: task.taskId,
      pr: prRef,
      reasonCode,
      error: detail,
    });
    return resultOf(item.id, task.taskId, prRef, 'error', { reasonCode, detail });
  }
}

async function handleClosedPr(
  item: GuardWorkItem,
  task: GuardLinkedTask,
  pr: WorkItemPrRef,
  prState: ClosedPrState,
  deps: Pick<ClosedPrGuardDeps, 'actions' | 'notices'>,
  now: () => Date,
  log: Logger,
): Promise<ClosedPrItemResult> {
  const prRef = formatPrRef(pr);
  const reasonCode = reasonCodeFor(prState);

  if (task.state === 'working' || task.state === 'input-required') {
    return notifyClaimedOnce(item, task, pr, prState, deps, now, log);
  }
  if (task.state !== 'submitted') {
    const stateText = sanitizeText(String(task.state));
    log('warn', 'dispatch PR guard skipped task with unrecognized state', {
      itemId: item.id,
      taskId: task.taskId,
      pr: prRef,
      state: stateText,
    });
    return resultOf(item.id, task.taskId, prRef, 'error', {
      detail: `Unexpected task state: ${stateText}.`,
    });
  }

  const reason = `PR ${prRef} is ${prState}; unclaimed task ${sanitizeText(task.taskId)} withdrawn.`;
  let outcome: WithdrawAndHoldResult['outcome'];
  try {
    const parsed = withdrawResultSchema.safeParse(
      await deps.actions.withdrawTaskAndHoldItem({
        itemId: item.id,
        taskId: task.taskId,
        ownerSession: item.ownerSession,
        pr,
        prState,
        reasonCode,
        reason,
      }),
    );
    if (!parsed.success) throw new Error('withdrawTaskAndHoldItem returned an invalid outcome.');
    outcome = parsed.data.outcome;
  } catch (error) {
    const detail = sanitizeText(errorMessage(error));
    log('error', 'dispatch PR guard failed to withdraw unclaimed task', {
      itemId: item.id,
      taskId: task.taskId,
      pr: prRef,
      reasonCode,
      error: detail,
    });
    return resultOf(item.id, task.taskId, prRef, 'error', { reasonCode, detail });
  }

  if (outcome === 'withdrawn_and_held') {
    return resultOf(item.id, task.taskId, prRef, 'withdrawn', { reasonCode, detail: reason });
  }
  if (outcome === 'claimed_race') {
    return notifyClaimedOnce(item, task, pr, prState, deps, now, log);
  }
  if (outcome === 'already_closed') {
    return resultOf(item.id, task.taskId, prRef, 'skipped_terminal_task');
  }
  log('warn', 'dispatch PR guard refused ownership mismatch on withdraw', {
    itemId: item.id,
    taskId: task.taskId,
    pr: prRef,
  });
  return resultOf(item.id, task.taskId, prRef, 'skipped_ownership_mismatch');
}

async function reconcileItem(
  item: GuardWorkItem,
  allowedRepos: ReadonlySet<string>,
  cache: Map<string, PrStateResult>,
  deps: ClosedPrGuardDeps,
  now: () => Date,
  log: Logger,
): Promise<ClosedPrItemResult> {
  if (item.state !== 'dispatched' && item.state !== 'held') {
    return resultOf(item.id, item.task?.taskId ?? null, null, 'skipped_inactive_item');
  }
  const task = item.task;
  if (!task) return resultOf(item.id, null, null, 'skipped_no_task');
  // Enforce strict ownership boundary before any external GitHub request.
  if (task.dispatcherOwned !== true) {
    return resultOf(item.id, task.taskId, null, 'skipped_not_dispatcher_owned');
  }
  if (
    !isNonEmpty(item.id) ||
    !isNonEmpty(item.ownerSession) ||
    !isNonEmpty(task.taskId) ||
    !isNonEmpty(task.createdBy) ||
    !isNonEmpty(task.workItemId) ||
    task.workItemId !== item.id ||
    task.createdBy !== item.ownerSession
  ) {
    return resultOf(item.id, task.taskId, null, 'skipped_ownership_mismatch');
  }
  if (TERMINAL_TASK_STATES.has(task.state)) {
    return resultOf(item.id, task.taskId, null, 'skipped_terminal_task');
  }
  if (item.pr === null) return resultOf(item.id, task.taskId, null, 'skipped_no_pr');
  const parsedPr = prRefSchema.safeParse(item.pr);
  if (!parsedPr.success) return resultOf(item.id, task.taskId, null, 'skipped_invalid_pr');

  const pr = parsedPr.data;
  const prRef = formatPrRef(pr);
  if (!allowedRepos.has(pr.repo.toLowerCase())) {
    return resultOf(item.id, task.taskId, prRef, 'skipped_repo_not_allowed');
  }

  const prResult = await readPrStateCached(pr, cache, deps.prReader);
  if (prResult.state === 'open') return resultOf(item.id, task.taskId, prRef, 'open_untouched');
  if (prResult.state === 'unreadable') {
    log('warn', 'dispatch PR guard could not read PR state', {
      itemId: item.id,
      taskId: task.taskId,
      pr: prRef,
      reason: prResult.reason,
    });
    return resultOf(item.id, task.taskId, prRef, 'unreadable', { detail: prResult.reason });
  }
  return handleClosedPr(item, task, pr, prResult.state, deps, now, log);
}

/**
 * Reconciles active dispatcher-owned work items against structured PR state
 * once. Never parses PR refs from text fields, never touches foreign or
 * non-dispatcher tasks, and isolates per-item failures cleanly.
 */
export async function reconcileClosedPrs(
  deps: ClosedPrGuardDeps,
): Promise<ClosedPrReconcileResult> {
  const now = deps.now ?? (() => new Date());
  const log = deps.log ?? silentLogger;
  const counts: Record<keyof ClosedPrCounts, number> = {
    inspected: 0,
    withdrawn: 0,
    notified: 0,
    alreadyNotified: 0,
    open: 0,
    unreadable: 0,
    skipped: 0,
    errors: 0,
  };

  let items: readonly GuardWorkItem[];
  try {
    items = await deps.actions.listWorkItems();
  } catch (error) {
    const listError = sanitizeText(errorMessage(error));
    log('error', 'dispatch PR guard failed to list work items', { error: listError });
    counts.errors += 1;
    return { outcomes: [], counts, listError };
  }

  const allowedRepos = buildAllowedRepoSet(deps.allowedRepos);
  const cache = new Map<string, PrStateResult>();
  const outcomes: ClosedPrItemResult[] = [];
  for (const item of items) {
    const outcome = await reconcileItem(item, allowedRepos, cache, deps, now, log);
    outcomes.push(outcome);
    counts.inspected += 1;
    counts[OUTCOME_BUCKETS[outcome.outcome] ?? 'skipped'] += 1;
  }
  return { outcomes, counts };
}
