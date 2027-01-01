import { PLATFORMS, PLATFORM_STYLE, type Platform } from '../shared/platform.ts';
import { escapeSlackText } from '../shared/slack-text.ts';
import type { TaskState } from '../shared/task-states.ts';
import { hardStopWarning, headroomLine, shortTime, type Headroom } from './budget.ts';
import { errorMessage, type Logger } from './log.ts';
import type { MessageEditor } from './questions.ts';
import { AGENT_CARDS, type BusService } from './service.ts';
import { sessionStyle } from './session-style.ts';
import { FALLBACK_CHANNEL } from './slack/directory.ts';
import { DM_TARGET, type Store } from './store.ts';
import {
  ACTOR,
  TaskStore,
  barredClaimers,
  type ReviewAttempt,
  type TaskFlag,
  type TaskMessageRecord,
  type TaskRecord,
} from './task-store.ts';
import { refusalText } from './review-tasks.ts';
import { TASK_LIMITS } from './tasks.ts';
import { isVerifiedWorker } from './workers/factory.ts';
import type { WorkerRepos } from './workers/repos.ts';
import {
  SpawnRefusedError,
  type SpawnRefusal,
  type WorkerSupervisor,
} from './workers/supervisor.ts';
import type { WorkerRunRecord } from './workers/run-store.ts';
import { WORKER_CAPS } from './workers/types.ts';

/**
 * Tasks in Slack (#61, part 1). Each new task gets a thread in #agents
 * (Q16) and an approval DM to me with Approve and Cancel (D2, Q15): one
 * reminder, then it expires after 8 h. Only my clicks count (T5). Every
 * move is mirrored into the thread, with agent text escaped and cut (T9)
 * and a cap per task (Q17). Approve means "deliver this", not "Nick
 * endorses it" (Q5).
 */
export const TASK_SLACK = {
  /** The one approval reminder, this long after the task was created. */
  remindAfterMs: 2 * 60 * 60_000,
  /** A Block Kit section's text limit; the approval DM's brief is cut to fit it once rendered. */
  sectionChars: 3000,
  /** Lines mirrored into one task's thread, after its root (Q17). */
  mirrorPerTask: 40,
  /** Of those, the last ones are kept for state changes: notes and messages stop earlier. */
  reservedForStates: 4,
  /** The brief shown on each row of a batched approval DM; the thread has it whole. */
  batchRowChars: 600,
  /** How often reminders, expiries and flags are checked. */
  tickMs: 30_000,
  /** A holder silent this long flags its task as stuck (Q8). */
  stuckAfterMs: 4 * 60 * 60_000,
  /** An approved task nobody claims this long is flagged as waiting (Q23). */
  waitingAfterMs: 24 * 60 * 60_000,
} as const;

/** Button `action_id`s on the approval DM; the block ID is the task ID. */
export const TASK_ACTION = /^agentbus_task_(approve|spawn_ro|spawn_edit|cancel)$/;

/**
 * Button `action_id`s on the footer of a batched approval DM (#188); the
 * block ID is `batch-<approval post ID>`. They name no task: the tasks come
 * from the broker's own records of that DM, and only those still waiting.
 */
export const BATCH_ACTION = /^agentbus_batch_(approve|cancel)$/;
const BATCH_BLOCK = /^batch-(\d{1,12})$/;

export interface BatchClickResult {
  outcome: 'done' | 'not_human' | 'unknown';
  approved: number;
  canceled: number;
  /** Already decided, expired, or changed by another click meanwhile: left as they are. */
  skipped: number;
}

export type TaskClickOutcome =
  'approved' | 'canceled' | 'closed' | 'stale' | 'unrecorded' | 'not_human' | 'unknown';
export type TaskClickAction = 'approve' | 'spawn_ro' | 'spawn_edit' | 'cancel';

/**
 * Platforms with verified Wave 3 edit-worker permission/sandbox profiles (#178/#179).
 * Intentionally empty until Wave 3 live checks pass and profiles are enabled;
 * fail-closed so unverified platforms never get a Spawn Edit Worker button.
 */
export const VERIFIED_EDIT_PLATFORMS: readonly Platform[] = [];

/** Why a task can't spawn a Wave 3 edit worker (fail-closed). */
export type SpawnEditRefusal =
  'disabled' | 'not_verified' | 'not_pool' | 'read_only_only' | 'no_repo' | 'not_pending';

export type SpawnEditCallbackResult =
  | 'approved'
  | `spawn_refused:${SpawnRefusal}`
  | { outcome: 'spawn_refused:managed_policy' | 'spawn_refused:worker_executable'; text: string };

/**
 * Optional Wave 3 edit-worker hook injected into `TaskSlack`.
 * Unset in production until the Wave 3 edit supervisor (#179) is wired;
 * while unset (or `enabled !== true`), the Spawn Edit Worker button stays
 * hidden and any click is refused and audited.
 */
export interface SpawnEditOptions {
  /** Explicit opt-in flag for Wave 3 edit workers (must be `true`). */
  enabled: boolean;
  /** Exact allowlisted repos from `AGENT_BUS_WORKER_REPOS` (never lease repos). */
  repos: WorkerRepos;
  /**
   * Platforms verified for Wave 3 edit workers. Defaults to
   * `VERIFIED_EDIT_PLATFORMS` (empty until Wave 3 verification lands).
   * Still gated on `isVerifiedWorker()` so unverified profiles never pass.
   * Test seam only: production callers should leave this unset so
   * `VERIFIED_EDIT_PLATFORMS` stays the single gate.
   */
  verifiedPlatforms?: readonly Platform[];
  /**
   * Invoked only after human-user, non-stale message, pending state, pool,
   * read-only-only, repo allowlist, and verified-platform checks pass.
   * Must not commit approval or spawn after shutdown or rewiring; if it
   * already committed before resolving `'approved'`, `spawnEditByButton`
   * returns `'approved'` rather than claiming the task is unchanged.
   */
  onSpawnEdit: (task: TaskRecord) => Promise<SpawnEditCallbackResult> | SpawnEditCallbackResult;
}

/**
 * Fail-closed gate for Wave 3 Spawn Edit Worker (#179).
 * Returns undefined only when every gate passes; otherwise the refusal reason.
 */
export function spawnEditRefusal(
  task: TaskRecord,
  options: SpawnEditOptions | undefined,
  now: Date,
): SpawnEditRefusal | undefined {
  if (!options || !options.enabled) return 'disabled';
  const allowed = options.verifiedPlatforms ?? VERIFIED_EDIT_PLATFORMS;
  if (!isVerifiedWorker(task.targetPlatform) || !allowed.includes(task.targetPlatform)) {
    return 'not_verified';
  }
  if (task.targetSession !== null) return 'not_pool';
  // P5-7: `task.mode` is advisory (the button is the binding authority), while
  // review tasks are strictly read-only and never eligible for edit workers.
  if (task.kind === 'review') return 'read_only_only';
  if (!options.repos.forProject(task.targetProject)) return 'no_repo';
  if (
    !awaitsApproval(task) ||
    task.holder !== null ||
    task.approvalExpiresAt <= now.toISOString()
  ) {
    return 'not_pending';
  }
  return undefined;
}

type SpawnClickOutcome =
  | TaskClickOutcome
  | `spawn_refused:${SpawnRefusal}`
  | `spawn_edit_refused:${SpawnEditRefusal}`
  | { outcome: 'spawn_refused:managed_policy' | 'spawn_refused:worker_executable'; text: string };

/**
 * Button `action_id`s on a flag DM (stuck: Cancel and Release; waiting:
 * Cancel and a Re-route per platform); the block ID is the task ID.
 */
export const FLAG_ACTION = new RegExp(
  `^agentbus_flag_(cancel|release|${PLATFORMS.map((platform) => `reroute_${platform}`).join('|')})$`,
);

export type FlagClickAction = 'cancel' | 'release' | `reroute_${Platform}`;
export type FlagClickOutcome =
  | 'canceled'
  | 'released'
  | 'rerouted'
  | 'not_offered'
  | 'unflagged'
  | 'stale'
  | 'unrecorded'
  | 'not_human'
  | 'unknown';

/** The Slack message a click came from, as Slack names it in the payload. */
export interface ClickedMessage {
  channel: string;
  ts: string;
}

/** Button `action_id`s on a hibernated worker's expiry DM (#177, Task 8); the block ID is the run ID. */
export const WORKER_ACTION = /^agentbus_worker_(resume|release|cancel)$/;

export type WorkerExpiryAction = 'resume' | 'release' | 'cancel';
export type WorkerExpiryOutcome = 'resumed' | 'released' | 'canceled' | 'closed' | 'not_human';

/** What the task rules tell Slack about, inside the same transaction as the change. */
export interface TaskEvents {
  created(task: TaskRecord): void;
  autoApproved(task: TaskRecord, rule: string): void;
  reviewFallback(
    task: TaskRecord,
    from: Platform,
    to: Platform,
    reason: NonNullable<ReviewAttempt['outcome']>,
  ): void;
  reviewExhausted(task: TaskRecord): void;
  /** Tasks opened together by create_tasks (#188): one approval DM for the set. */
  createdMany(tasks: TaskRecord[]): void;
  /** `note`: the note given with this move, if any (the task keeps older ones). */
  moved(task: TaskRecord, from: TaskState, by: string, note?: string): void;
  noted(task: TaskRecord, by: string): void;
  messaged(task: TaskRecord, message: TaskMessageRecord): void;
}

/** What the approval DM needs from the quota readings (#70). */
export interface TaskBudget {
  headroom(platform: Platform): Headroom;
  /** A fresh reading where the broker can make one; true when it got one. */
  refresh(platform: Platform): Promise<boolean>;
}

export class TaskSlack implements TaskEvents {
  private readonly store: Store;
  private readonly service: BusService;
  private readonly tasks: TaskStore;
  private readonly queue: { kick(): void };
  private readonly editor: MessageEditor;
  private readonly humanUserId: string;
  private readonly log: Logger;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  private readonly wake: ((sessionId: string) => void) | undefined;
  private readonly budget: TaskBudget | undefined;
  private workers: WorkerSupervisor | undefined;
  private spawnEdit: SpawnEditOptions | undefined;

  constructor(options: {
    store: Store;
    service: BusService;
    queue: { kick(): void };
    editor: MessageEditor;
    humanUserId: string;
    log: Logger;
    now?: () => Date;
    /** Wakes a session's held wait_for_reply when a notice arrives for it (#60). */
    wake?: (sessionId: string) => void;
    /** The target platform's quota left, on my approval DM (#70). */
    budget?: TaskBudget;
  }) {
    this.wake = options.wake;
    this.budget = options.budget;
    this.store = options.store;
    this.service = options.service;
    this.queue = options.queue;
    this.editor = options.editor;
    this.humanUserId = options.humanUserId;
    this.log = options.log;
    this.now = options.now ?? (() => new Date());
    this.tasks = new TaskStore(options.store, this.now);
  }

  /** Connect the supervisor once the broker has constructed it. */
  useWorkers(workers: WorkerSupervisor): void {
    this.workers = workers;
  }

  /** Connect (or clear) the optional Wave 3 edit-worker handler (#179). */
  useSpawnEdit(options: SpawnEditOptions | undefined): void {
    this.spawnEdit = options;
  }

  /** Runs a tick now (reminders and expiries missed while the broker was off) and then every `tickMs`. */
  start(tickMs: number = TASK_SLACK.tickMs): void {
    this.safeTick();
    this.timer = setInterval(() => this.safeTick(), tickMs);
    this.timer.unref();
  }

  stop(): void {
    this.workers = undefined;
    this.spawnEdit = undefined;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** A new task: its thread root in #agents, my approval DM, and a line in the creator's thread. */
  created(task: TaskRecord): void {
    this.createdMany([task]);
  }

  /** Auto-approval is broker-owned and visible without an approval DM. */
  autoApproved(task: TaskRecord, rule: string): void {
    const review = task.review;
    if (!task.autoApproved || !review) throw new Error('Expected an auto-approved review');
    const line = `Auto-approved review ${review.repo}#${review.prNumber} at ${review.headSha.slice(0, 7)} for ${task.targetPlatform} (\`${task.id}\`).`;
    this.store.transaction(() => {
      const root = this.store.enqueue({ target: FALLBACK_CHANNEL, text: `:clipboard: ${line}` });
      this.tasks.setThreadPost(task.id, root.id);
      this.store.appendEvent({
        kind: 'task.auto_approved',
        sessionId: task.createdBy,
        data: {
          task: task.id,
          rule,
          repo: review.repo,
          pr: review.prNumber,
          headSha: review.headSha,
          reviewer: task.targetPlatform,
          authorPlatform: review.authorPlatform,
        },
      });
      this.store.addDigestItem(task.createdBy, line);
    });
    this.kickAfterCommit();
  }

  reviewFallback(
    task: TaskRecord,
    from: Platform,
    to: Platform,
    reason: NonNullable<ReviewAttempt['outcome']>,
  ): void {
    const review = task.review;
    if (!task.autoApproved || !review) throw new Error('Expected an auto-approved review');
    const line = `Review fallback ${review.repo}#${review.prNumber} (\`${task.id}\`): ${from} → ${to} (${reason}).`;
    this.store.transaction(() => {
      this.store.appendEvent({
        kind: 'task.review_fallback',
        sessionId: task.createdBy,
        data: { task: task.id, from, to, reason },
      });
      this.mirror(task, line, 'state');
      this.store.addDigestItem(task.createdBy, line);
    });
    this.kickAfterCommit();
  }

  reviewExhausted(task: TaskRecord): void {
    const review = task.review;
    if (!task.autoApproved || !review) throw new Error('Expected an auto-approved review');
    const pr = `${review.repo}#${review.prNumber}`;
    const line = `:x: Review exhausted for ${pr} (\`${task.id}\`): no reviewer completed it.`;
    // One DM per task (#480): it's failed by now, and a failed task never moves again.
    const dm =
      `:x: No reviewer completed <https://github.com/${review.repo}/pull/${review.prNumber}|${pr}> ` +
      `(task \`${task.id}\`, asked by \`${task.createdBy}\`). It needs a review another way.`;
    this.store.transaction(() => {
      this.mirror(task, line, 'state');
      this.service.postToSessionThread(task.createdBy, line);
      this.store.enqueue({ target: DM_TARGET, text: dm });
    });
    this.kickAfterCommit();
  }

  /**
   * Tasks opened together (#188): each gets its own thread root and creator
   * line, and they share one approval DM, written once with every task in
   * it (never edited to add one). A single task's DM is the usual one.
   */
  createdMany(tasks: TaskRecord[]): void {
    const [first] = tasks;
    if (!first) return;
    this.store.transaction(() => {
      const roots = tasks.map(
        (task) => this.store.enqueue({ target: FALLBACK_CHANNEL, text: threadRootText(task) }).id,
      );
      // Queued with a placeholder, then written from the tasks' records once
      // they point at it: the batch's footer buttons carry the post's ID.
      const dm = this.store.enqueue({ target: DM_TARGET, text: approvalFallback(first) });
      tasks.forEach((task, index) => {
        this.tasks.setSlackPosts(task.id, {
          threadPostId: roots[index] ?? -1,
          approvalPostId: dm.id,
          approvalRemindAt: new Date(new Date(task.createdAt).getTime() + TASK_SLACK.remindAfterMs),
        });
        this.sessionLine(
          task.createdBy,
          `:outbox_tray: Opened task \`${task.id}\` for \`${targetName(task)}\`: ` +
            `*${title(task)}*. It waits for Nick's approval; its thread is in #${FALLBACK_CHANNEL}.` +
            refusalLines(task)
              .map((line) => ` ${line}`)
              .join(''),
        );
      });
      this.showApprovalPost(dm.id);
    });
    this.kickAfterCommit();
    for (const task of tasks) this.refreshBudget(task);
  }

  /** A state change, mirrored into the task's thread (and the holder's thread when it claims). */
  moved(task: TaskRecord, from: TaskState, by: string, note?: string): void {
    const workerCompletion =
      task.state === 'completed' &&
      task.holder !== null &&
      this.store.getSession(task.holder)?.surface === 'worker';
    this.mirror(task, moveLine(task, from, by, note, workerCompletion), 'state');
    if (from === 'submitted' && task.state === 'working' && task.holder) {
      this.sessionLine(
        task.holder,
        `:inbox_tray: Claimed task \`${task.id}\` from \`${task.createdBy}\`: ` +
          `*${title(task)}*. Its thread is in #${FALLBACK_CHANNEL}.`,
      );
    }
    this.refreshFlag(task);
    // Its approval DM offers Cancel only while nobody has it (#202).
    if (from === 'submitted' || task.state === 'submitted') this.refreshApproval(task);
    this.kickAfterCommit();
  }

  /** A message between creator and holder, mirrored into the task's thread (#60). */
  messaged(task: TaskRecord, message: TaskMessageRecord): void {
    this.mirror(
      task,
      `:speech_balloon: \`${message.fromSession ?? 'Nick'}\` on \`${task.id}\`:${agentText(message.body)}`,
      'note',
    );
    this.kickAfterCommit();
  }

  /** A broker-formatted worker milestone, subject to the ordinary note budget. */
  workerLine(task: TaskRecord, text: string): void {
    this.store.transaction(() => this.mirror(task, text, 'note'));
    this.kickAfterCommit();
  }

  /**
   * Tells the task thread and Nick's DM that a worker couldn't resume, with
   * the local takeover command (Task 7b); never a session ID. A review's
   * checkout is gone by then, so it has none (#485).
   */
  resumeFailed(task: TaskRecord, reason: string): void {
    const line =
      `:warning: The worker for \`${title(task)}\` couldn't resume. ` +
      (task.review
        ? 'Ask for a new review '
        : `Take it over locally: \`node scripts/resume-worker.ts ${task.id}\` `) +
      `(${escapeSlackText(reason)}).`;
    this.store.transaction(() => {
      this.mirror(task, line, 'state');
      this.store.enqueue({ target: DM_TARGET, text: line });
    });
    this.kickAfterCommit();
  }

  /** My DM that a hibernated worker's 24 h passed (Task 8); returns its outbox post. */
  workerExpired(task: TaskRecord, run: WorkerRunRecord): number {
    const message = workerExpiryMessage(task, run);
    const dm = this.store.enqueue({
      target: DM_TARGET,
      // My reply under this DM goes to the worker (`Inbox` routes by the post's session).
      sessionId: run.sessionId,
      text: message.text,
      blocks: message.blocks,
    });
    this.kickAfterCommit();
    return dm.id;
  }

  /** Shows where a worker's run stands on its expiry DM. */
  showWorkerExpiry(
    postId: number,
    task: TaskRecord,
    run: WorkerRunRecord,
    resumeQueued: boolean,
  ): void {
    this.showPost(postId, workerExpiryMessage(task, run, resumeQueued));
    this.kickAfterCommit();
  }

  /** A progress note, mirrored into the task's thread. */
  noted(task: TaskRecord, by: string): void {
    this.mirror(task, `:memo: Note from \`${by}\`:${agentText(task.statusMessage ?? '')}`, 'note');
    // A note clears the stuck flag (noteTask): the DM says so.
    this.refreshFlag(task);
    this.kickAfterCommit();
  }

  /**
   * An Approve, Spawn Read-Only, Spawn Edit Worker or Cancel click on the approval DM. Only my
   * clicks count; any other user's (or a bot's) is dropped and audited (T5). Approving tells a
   * named target (its fixed notice, D3); canceling cancels the task.
   *
   * `on` is the message clicked, and every click from Slack has one: a
   * re-routed task (#202) has a new DM, and an old one whose edit never
   * reached Slack must not approve it for a target it doesn't name.
   */
  decideByButton(
    taskId: string,
    action: 'approve' | 'cancel',
    userId: string,
    on?: ClickedMessage,
  ): TaskClickOutcome;
  decideByButton(
    taskId: string,
    action: TaskClickAction,
    userId: string,
    on?: ClickedMessage,
  ): Promise<SpawnClickOutcome> | SpawnClickOutcome;
  decideByButton(
    taskId: string,
    action: TaskClickAction,
    userId: string,
    on?: ClickedMessage,
  ): Promise<SpawnClickOutcome> | SpawnClickOutcome {
    const task = this.tasks.getTask(taskId);
    if (userId !== this.humanUserId) {
      this.store.appendEvent({
        kind: 'inbound.dropped',
        sessionId: task?.createdBy ?? null,
        // The block ID comes from the clicker's payload: audit a real task or a cut string.
        data: {
          reason: 'not_human',
          user: userId.slice(0, 40),
          task: task?.id ?? taskId.slice(0, 20),
          via: 'task_button',
        },
      });
      return 'not_human';
    }
    if (!task) {
      if (action === 'spawn_edit') this.auditSpawnEditRefused(undefined, taskId, 'unknown');
      return 'unknown';
    }
    if (on && !this.isPost(task.approvalPostId, on)) {
      const refused = this.wrongPost(task.approvalPostId);
      // The DM can't be edited, so its buttons outlive the decision: once
      // there's nothing left to decide, don't say to cancel the task.
      const undecided = this.isPending(task) || cancelableByNick(task);
      const outcome = refused === 'unrecorded' && !undecided ? 'closed' : refused;
      if (action === 'spawn_edit') this.auditSpawnEditRefused(task, task.id, outcome);
      return outcome;
    }
    // Nothing here for me to decide: the message still showing this button was
    // drawn before the task closed (or by an older version, #473), so redraw it.
    if (!awaitsApproval(task) && !(action === 'cancel' && cancelableByNick(task)))
      this.refreshApproval(task);
    if (action === 'spawn_ro') return this.spawnByButton(task);
    if (action === 'spawn_edit') return this.spawnEditByButton(task);
    if (action === 'cancel' && cancelableByNick(task)) return this.cancelUnclaimed(task);
    const decided = this.applyDecision(task, action);
    if (!decided) return 'closed';
    if (decided.approval === 'approved' && decided.targetSession)
      this.wake?.(decided.targetSession);
    this.refreshApproval(decided);
    this.queue.kick();
    return decided.approval === 'approved' ? 'approved' : 'canceled';
  }

  /** My Cancel on the approval DM of a task approved but not claimed yet (#202). */
  private cancelUnclaimed(task: TaskRecord): 'canceled' | 'closed' {
    const woken = this.moveByNick(task, 'canceled');
    for (const sessionId of woken ?? []) this.wake?.(sessionId);
    this.queue.kick();
    return woken ? 'canceled' : 'closed';
  }

  /** Whether a clicked Slack message is this post. One not yet sent is no message at all. */
  private isPost(postId: number | null, on: ClickedMessage): boolean {
    const post = postId === null ? undefined : this.store.getPost(postId);
    return post?.slackChannelId === on.channel && post.slackTs === on.ts;
  }

  /**
   * Why a click on any message but `postId` is refused. When that post failed,
   * the queue won't send it again: it never reached Slack, or it did and
   * recording it failed. No button matched to that post can work then, so the
   * reply mustn't point to a newer message (#382).
   */
  private wrongPost(postId: number | null): 'stale' | 'unrecorded' {
    const post = postId === null ? undefined : this.store.getPost(postId);
    return post?.state === 'failed' ? 'unrecorded' : 'stale';
  }

  private isPending(task: TaskRecord): boolean {
    return awaitsApproval(task) && task.approvalExpiresAt > this.now().toISOString();
  }

  private async spawnByButton(task: TaskRecord): Promise<SpawnClickOutcome> {
    const workers = this.workers;
    if (!this.isPending(task)) return 'closed';
    if (!workers) return 'spawn_refused:unavailable';

    // The policy check can take up to 30 seconds. Never hold the database
    // transaction across it, and re-read the task and caps after it returns.
    const preflight = await workers.preflight(task);
    if (this.workers !== workers) return 'spawn_refused:unavailable';
    if (preflight) {
      return {
        outcome:
          preflight.kind === 'worker_executable'
            ? 'spawn_refused:worker_executable'
            : 'spawn_refused:managed_policy',
        text: preflight.refused,
      };
    }
    try {
      const outcome = this.store.transaction((): SpawnClickOutcome => {
        const current = this.tasks.getTask(task.id);
        if (!current || !this.isPending(current)) return 'closed';
        // Re-routed during the check: this click was for the old target.
        if (current.approvalPostId !== task.approvalPostId) return 'stale';
        const refusal = workers.canSpawn(current);
        if (refusal) return `spawn_refused:${refusal}`;
        const approved = this.tasks.decideApproval(current.id, 'approved', ACTOR.nick);
        if (!approved) return 'closed';
        workers.spawn(approved);
        this.mirror(approved, ':robot_face: Nick spawned a read-only worker.', 'state');
        this.refreshApproval(approved);
        return 'approved';
      });
      if (outcome === 'approved') this.queue.kick();
      return outcome;
    } catch (error) {
      if (error instanceof SpawnRefusedError) return `spawn_refused:${error.refusal}`;
      throw error;
    }
  }

  /** The caps can clear while a pending approval DM is visible. */
  private spawnable(task: TaskRecord): boolean {
    if (!this.workers || !this.isPending(task)) return false;
    const refusal = this.workers.canSpawn(task);
    return (
      refusal === undefined ||
      refusal === 'repo_busy' ||
      refusal === 'global_cap' ||
      refusal === 'hourly_cap'
    );
  }

  private spawnEditable(task: TaskRecord): boolean {
    return spawnEditRefusal(task, this.spawnEdit, this.now()) === undefined;
  }

  private async spawnEditByButton(task: TaskRecord): Promise<SpawnClickOutcome> {
    const options = this.spawnEdit;
    const refusal = spawnEditRefusal(task, options, this.now());
    if (refusal || !options) {
      const reason = refusal ?? 'disabled';
      this.auditSpawnEditRefused(task, task.id, reason);
      return `spawn_edit_refused:${reason}`;
    }
    const outcome = await options.onSpawnEdit(task);
    if (this.spawnEdit !== options) {
      // Do not audit against a store that stop() may have closed, and do not
      // report the task as unchanged if onSpawnEdit already committed.
      if (outcome === 'approved') {
        if (this.spawnEdit) this.queue.kick();
        return 'approved';
      }
      return 'spawn_edit_refused:disabled';
    }
    if (outcome === 'approved') this.queue.kick();
    return outcome;
  }

  private auditSpawnEditRefused(
    task: TaskRecord | undefined,
    taskId: string,
    reason: SpawnEditRefusal | 'unknown' | 'stale' | 'unrecorded' | 'closed',
  ): void {
    this.store.appendEvent({
      kind: 'worker.spawn_edit_refused',
      sessionId: task?.createdBy ?? null,
      data: { reason, task: task?.id ?? taskId.slice(0, 20), via: 'task_button' },
    });
  }

  /**
   * The one place an approval is decided by a click, for a single task's
   * buttons and a batch's alike: the compare and swap on the task's own
   * approval record (a task already decided or expired changes nothing), its
   * notices and thread lines, in one transaction. Undefined when it lost.
   */
  private applyDecision(task: TaskRecord, action: 'approve' | 'cancel'): TaskRecord | undefined {
    // Past its expiry the tick marks it expired; a click in the gap must not
    // approve it (single buttons and batches alike).
    if (task.approvalExpiresAt <= this.now().toISOString()) return undefined;
    return this.store.transaction(() => {
      const after = this.tasks.decideApproval(
        task.id,
        action === 'approve' ? 'approved' : 'canceled',
        ACTOR.nick,
      );
      if (!after) return undefined;
      if (after.approval === 'approved') {
        if (after.targetSession) this.tasks.addNotice(after.targetSession, after.id, 'approved');
        this.mirror(
          after,
          ':white_check_mark: Approved by Nick: the target can see it now.',
          'state',
        );
        // Only the click that wins the approval gets here, so a retried
        // click or a restart posts nothing twice (#192).
        const gap = this.noRecipientGap(after);
        if (gap) this.mirror(after, noRecipientFollowUp(after, gap), 'state');
      } else {
        this.mirror(after, ':no_entry_sign: Canceled by Nick before approval.', 'state');
        this.sessionLine(
          after.createdBy,
          `:no_entry_sign: Nick canceled task \`${after.id}\` before approving it: *${title(after)}*.`,
        );
      }
      return after;
    });
  }

  /**
   * An Approve all or Cancel all click on a batched approval DM (#188). Only
   * my clicks count (T5). The tasks come from the broker's records of that
   * DM, never from the click: each one still waiting and not yet expired is
   * decided on its own approval record, exactly as its own button would; a
   * task already decided, expired (the tick marks it) or lost to a racing
   * click is left alone. Each task is its own transaction: if one throws, the
   * ones before it stay decided and the DM is redrawn from the records.
   */
  decideBatchByButton(
    blockId: string,
    action: 'approve' | 'cancel',
    userId: string,
  ): BatchClickResult {
    const result: BatchClickResult = { outcome: 'done', approved: 0, canceled: 0, skipped: 0 };
    const postId = BATCH_BLOCK.exec(blockId)?.[1];
    const members = postId ? this.tasks.tasksOnApprovalPost(Number(postId)) : [];
    if (userId !== this.humanUserId) {
      this.store.appendEvent({
        kind: 'inbound.dropped',
        sessionId: members[0]?.createdBy ?? null,
        data: {
          reason: 'not_human',
          user: userId.slice(0, 40),
          post: postId ?? 'none',
          via: 'batch_button',
        },
      });
      return { ...result, outcome: 'not_human' };
    }
    if (members.length === 0) return { ...result, outcome: 'unknown' };
    const woken = new Set<string>();
    try {
      for (const member of members) {
        const decided = this.applyDecision(member, action);
        if (!decided) {
          result.skipped += 1;
        } else if (decided.approval === 'approved') {
          result.approved += 1;
          if (decided.targetSession) woken.add(decided.targetSession);
        } else {
          result.canceled += 1;
        }
      }
    } finally {
      this.store.appendEvent({
        kind: 'task.batch_decided',
        sessionId: members[0]?.createdBy ?? null,
        data: { post: Number(postId), action, ...result },
      });
      this.store.transaction(() => this.showApprovalPost(members[0]?.approvalPostId ?? null));
      this.queue.kick();
      for (const sessionId of woken) this.wake?.(sessionId);
    }
    return result;
  }

  tick(): void {
    const now = this.now();
    for (const task of this.tasks.dueApprovalExpiries(now)) {
      const expired = this.store.transaction(() => {
        const after = this.tasks.decideApproval(task.id, 'expired', ACTOR.broker);
        if (after) {
          const hours = TASK_LIMITS.approvalTtlMs / 3_600_000;
          this.mirror(
            after,
            `:hourglass: Expired: Nick didn't approve it within ${hours} hours.`,
            'state',
          );
          this.sessionLine(
            after.createdBy,
            `:hourglass: Task \`${after.id}\` expired before Nick approved it: *${title(after)}*.`,
          );
        }
        return after;
      });
      if (expired) this.refreshApproval(expired);
    }
    this.flagTick(now);
    // One reminder per approval DM, however many of its tasks are due (#188).
    const reminded = new Set<number>();
    for (const task of this.tasks.dueApprovalReminders(now)) {
      this.store.transaction(() => {
        if (!this.tasks.markApprovalReminded(task.id)) return;
        this.store.appendEvent({
          kind: 'task.reminded',
          sessionId: task.createdBy,
          data: { task: task.id },
        });
        if (task.approvalPostId !== null) {
          if (reminded.has(task.approvalPostId)) return;
          reminded.add(task.approvalPostId);
        }
        const waiting =
          task.approvalPostId === null
            ? [task]
            : this.tasks.tasksOnApprovalPost(task.approvalPostId).filter(awaitsApproval);
        this.store.enqueue({
          target: DM_TARGET,
          text:
            waiting.length > 1
              ? `:alarm_clock: Reminder: ${waiting.length} tasks from \`${task.createdBy}\` still ` +
                `wait for your approval, in the message above. The first expires ` +
                `${localTime(task.approvalExpiresAt)}.`
              : `:alarm_clock: Reminder: task \`${task.id}\` from \`${task.createdBy}\` still waits ` +
                `for your approval: *${title(task)}*. ` +
                `It expires ${localTime(task.approvalExpiresAt)}.`,
          replyTo: task.approvalPostId,
        });
      });
    }
    this.queue.kick();
  }

  /**
   * A click on a flag DM's Cancel, Release or Re-route. Only my clicks count (T5).
   * The flag must still stand: a holder that came back, or a task claimed or
   * closed meanwhile, changes nothing. Cancel ends the task for both sides;
   * Release takes a stuck task from its holder and opens it to claim again;
   * Re-route sends a waiting one to another pool, once I approve it there.
   * `on` is the message clicked, as in `decideByButton`: an earlier flag's DM
   * decides nothing.
   */
  flagByButton(
    taskId: string,
    action: FlagClickAction,
    userId: string,
    on?: ClickedMessage,
  ): FlagClickOutcome {
    const task = this.tasks.getTask(taskId);
    if (userId !== this.humanUserId) {
      this.store.appendEvent({
        kind: 'inbound.dropped',
        sessionId: task?.createdBy ?? null,
        data: {
          reason: 'not_human',
          user: userId.slice(0, 40),
          task: task?.id ?? taskId.slice(0, 20),
          via: 'flag_button',
        },
      });
      return 'not_human';
    }
    if (!task) return 'unknown';
    const flag = activeFlag(task);
    if (flag && on && !this.isPost(task.flagPostId, on)) return this.wrongPost(task.flagPostId);
    const platform = PLATFORMS.find((candidate) => action === `reroute_${candidate}`);
    const releasable = flag === 'stuck' && task.targetSession === null;
    if (
      !flag ||
      (action === 'release' && !releasable) ||
      (platform !== undefined && flag !== 'waiting')
    ) {
      this.refreshFlag(task);
      this.queue.kick();
      return 'unflagged';
    }
    if (flag === 'stuck' && this.holderSeenAt(task) >= this.stuckCutoff().toISOString()) {
      // The holder came back since the last tick: the flag no longer stands.
      this.store.transaction(() => {
        const cleared = this.tasks.clearStuck(task.id);
        if (cleared) this.revived(cleared);
      });
      this.queue.kick();
      return 'unflagged';
    }
    if (platform !== undefined && !this.reroutes(task).includes(platform)) return 'not_offered';
    const to = action === 'release' ? 'submitted' : 'canceled';
    const woken =
      platform === undefined ? this.moveByNick(task, to) : this.rerouteByNick(task, platform);
    if (!woken) {
      const current = this.tasks.getTask(task.id);
      if (current) this.refreshFlag(current);
      this.queue.kick();
      return 'unflagged';
    }
    for (const sessionId of woken) this.wake?.(sessionId);
    this.queue.kick();
    if (platform !== undefined) return 'rerouted';
    return to === 'canceled' ? 'canceled' : 'released';
  }

  /**
   * The platforms whose pool a waiting task may go to (#202), its creator's
   * included (#455): nobody who handed it out can claim it there. The one it
   * waits on now only when that's for a named session: then the pool there is
   * somewhere new.
   */
  private reroutes(task: TaskRecord): Platform[] {
    return PLATFORMS.filter(
      (platform) => platform !== task.targetPlatform || task.targetSession !== null,
    );
  }

  /**
   * My Re-route of a waiting task (#202): it waits for my approval again, on
   * a new DM with its own reminder and expiry, and keeps its ID and thread.
   * The old DMs say so and lose their buttons. Nobody to wake: the new target
   * hears once I approve it. Undefined, with nothing changed, when the task
   * moved on meanwhile.
   */
  private rerouteByNick(task: TaskRecord, platform: Platform): string[] | undefined {
    const now = this.now().getTime();
    const moved = this.store.transaction(() => {
      const after = this.tasks.rerouteTask(
        task.id,
        platform,
        ACTOR.nick,
        new Date(now + TASK_LIMITS.approvalTtlMs),
      );
      if (!after) return undefined;
      const dm = this.store.enqueue({ target: DM_TARGET, text: approvalFallback(after) });
      this.tasks.setSlackPosts(after.id, {
        threadPostId: after.threadPostId,
        approvalPostId: dm.id,
        approvalRemindAt: new Date(now + TASK_SLACK.remindAfterMs),
      });
      this.showApprovalPost(dm.id);
      const line = `:twisted_rightwards_arrows: Re-routed to \`${targetName(after)}\``;
      this.retireApprovalPost(task, `${line}: a newer message asks for your approval.`);
      if (task.flagPostId !== null) {
        this.showPost(
          task.flagPostId,
          closedFlagMessage(task, `${line}: it waits for your approval again.`),
        );
      }
      this.mirror(after, `${line} by Nick: it waits for approval again.`, 'state');
      this.sessionLine(
        after.createdBy,
        `${line} by Nick, as nobody claimed it: task \`${after.id}\`, *${title(after)}*. ` +
          'It waits for approval again.',
      );
      return after;
    });
    if (!moved) return undefined;
    this.refreshBudget(moved);
    return [];
  }

  /** The DM a re-routed task was approved on: any other tasks on it stay, or it says where the task went. */
  private retireApprovalPost(task: TaskRecord, outcome: string): void {
    if (task.approvalPostId === null) return;
    if (this.tasks.tasksOnApprovalPost(task.approvalPostId).length > 0) {
      this.showApprovalPost(task.approvalPostId);
    } else {
      this.showPost(task.approvalPostId, decidedApprovalMessage(task, outcome));
    }
  }

  /**
   * My Cancel or Release of a task (a flag DM's, or a worker's expiry DM's):
   * the move, the notices and the thread lines, in one transaction. Returns
   * the sessions to wake once it commits; undefined, with nothing changed,
   * when the task moved on meanwhile.
   */
  moveByNick(task: TaskRecord, to: 'submitted' | 'canceled'): string[] | undefined {
    const woken: string[] = [];
    return this.store.transaction(() => {
      const held = task.state === 'working' || task.state === 'input-required';
      const moved = this.tasks.moveTask(task.id, {
        from: task.state,
        to,
        by: ACTOR.nick,
        ...(held ? { expectedHolder: task.holder ?? '' } : {}),
      });
      if (!moved) return undefined;
      if (to === 'canceled') {
        // Both sides hear, in the broker's fixed words (D3): the creator, and
        // whoever held it (or the named target it waited for).
        const other = task.holder ?? task.targetSession;
        for (const sessionId of new Set([task.createdBy, ...(other ? [other] : [])])) {
          this.tasks.addNotice(sessionId, task.id, 'canceled');
          woken.push(sessionId);
        }
        this.sessionLine(
          task.createdBy,
          `:no_entry_sign: Nick canceled task \`${task.id}\`: *${title(task)}*.`,
        );
      }
      this.moved(moved, task.state, ACTOR.nick);
      return woken;
    });
  }

  /**
   * Flags held tasks whose holder went quiet (Q8) and approved tasks nobody
   * claimed (Q23): a DM to me with buttons and a line in the task's thread,
   * once per flag. A stuck task whose holder came back loses its flag, and
   * its DM says so.
   */
  private flagTick(now: Date): void {
    const stuckCutoff = this.stuckCutoff(now);
    for (const task of this.tasks.revivedStuckFlags(stuckCutoff)) {
      this.store.transaction(() => {
        const cleared = this.tasks.clearStuck(task.id);
        if (cleared) this.revived(cleared);
      });
    }
    for (const task of this.tasks.dueStuckFlags(stuckCutoff)) this.raiseFlag(task.id, 'stuck');
    const waitingCutoff = new Date(now.getTime() - TASK_SLACK.waitingAfterMs);
    for (const task of this.tasks.dueWaitingFlags(waitingCutoff)) {
      this.raiseFlag(task.id, 'waiting');
    }
  }

  private stuckCutoff(now: Date = this.now()): Date {
    return new Date(now.getTime() - TASK_SLACK.stuckAfterMs);
  }

  /** A stuck task's holder came back: a thread line, and the DM says so. */
  private revived(task: TaskRecord): void {
    this.mirror(task, `:arrow_forward: \`${task.holder ?? ''}\` is active again.`, 'state');
    this.refreshFlag(task);
  }

  private raiseFlag(taskId: string, flag: TaskFlag): void {
    this.store.transaction(() => {
      const task = this.tasks.setFlag(taskId, flag);
      if (!task) return;
      const seen = flag === 'stuck' ? this.holderSeenAt(task) : undefined;
      const hint = flag === 'waiting' ? this.noSessionHint(task) : undefined;
      const reroutes = flag === 'waiting' ? this.reroutes(task) : [];
      const message = flagMessage(task, seen, hint, reroutes);
      const dm = this.store.enqueue({
        target: DM_TARGET,
        text: message.text,
        blocks: message.blocks,
      });
      this.tasks.setFlagPost(task.id, dm.id);
      this.mirror(
        task,
        flag === 'stuck'
          ? `:warning: Flagged as stuck: no sign of \`${task.holder ?? ''}\` since ` +
              `${localTime(seen ?? task.updatedAt).slice(3)}. Nick can cancel or release it.`
          : `:hourglass: Flagged: open to claim since ${localTime(openSince(task)).slice(3)} ` +
              'and not claimed yet. Nick can cancel or re-route it.',
        'state',
      );
    });
  }

  /** When the holder last showed life: on the task, or its session's last call or hook. */
  private holderSeenAt(task: TaskRecord): string {
    const session = task.holder ? this.store.getSession(task.holder) : undefined;
    const onTask = task.holderSeenAt ?? task.updatedAt;
    return session && session.lastSeenAt > onTask ? session.lastSeenAt : onTask;
  }

  /** Shows where a flagged task stands on its flag DM: rewrites it if still queued, or edits it. */
  private refreshFlag(task: TaskRecord): void {
    if (task.flagPostId === null || task.flagKind === null) return;
    const seen = task.flagKind === 'stuck' ? this.holderSeenAt(task) : undefined;
    const reroutes = task.flagKind === 'waiting' ? this.reroutes(task) : [];
    this.showPost(task.flagPostId, flagMessage(task, seen, undefined, reroutes));
  }

  /** Rewrites a post of ours: in the queue if it's still there, or by an edit in Slack. */
  private showPost(postId: number, message: { text: string; blocks: unknown[] }): void {
    if (this.store.updateQueuedPost(postId, message.text, message.blocks)) return;
    const post = this.store.getPost(postId);
    if (post?.state === 'sent' && post.slackChannelId && post.slackTs) {
      this.editor.update(post.slackChannelId, post.slackTs, message.text, message.blocks);
    }
  }

  /**
   * One line in a task's thread, within the cap (Q17). Notes and messages
   * stop short of it, so the last lines stay free for state changes
   * (completed, failed, canceled); the first one turned away says so.
   */
  private mirror(task: TaskRecord, text: string, kind: 'state' | 'note'): void {
    if (task.threadPostId === null) return;
    const noteCap = TASK_SLACK.mirrorPerTask - TASK_SLACK.reservedForStates;
    const cap = kind === 'state' ? TASK_SLACK.mirrorPerTask : noteCap;
    let line = text;
    if (!this.tasks.countMirrored(task.id, cap)) {
      if (kind === 'state' || !this.tasks.countMirroredAt(task.id, noteCap)) return;
      line = ":information_source: Further notes and messages on this task aren't mirrored here.";
    }
    this.store.enqueue({ target: FALLBACK_CHANNEL, text: line, replyTo: task.threadPostId });
  }

  /**
   * Kicks the post queue once the caller's transaction has committed: the
   * hooks run inside the task change's transaction, and a rollback must not
   * leave a kick for posts that never existed.
   */
  private kickAfterCommit(): void {
    queueMicrotask(() => this.queue.kick());
  }

  /** A link line in a session's own thread, when that thread exists (announced sessions only). */
  private sessionLine(sessionId: string, text: string): void {
    const session = this.store.getSession(sessionId);
    if (!session?.announcedAt) return;
    this.store.enqueue({
      target: session.channel,
      sessionId: session.id,
      inThread: true,
      text,
      ...sessionStyle(this.store, session),
    });
  }

  /**
   * Q9: when no session that could take the task was seen in the last
   * 2 hours, the approval DM says so and how to start one.
   */
  private noSessionHint(task: TaskRecord): string | undefined {
    const gap = this.noRecipientGap(task);
    if (!gap) return undefined;
    const app = PLATFORM_STYLE[task.targetPlatform].label;
    return (
      `:warning: ${gap} Start ${app} in \`${task.targetProject}\` and ask it to call ` +
      '`list_tasks` with its session key.'
    );
  }

  /**
   * Why no live session can take the task now, or undefined when one can: a
   * named target seen in the last 2 hours, or any session seen in that time
   * (the window `list_agents` uses) that takes the pool's tasks. A session that
   * created it, or a task up its chain, or worked on a review's PR, doesn't count: its
   * claim is refused (#301, #455, #460).
   */
  private noRecipientGap(task: TaskRecord): string | undefined {
    const since = new Date(this.now().getTime() - AGENT_CARDS.seenWithinMs);
    const hours = AGENT_CARDS.seenWithinMs / 3_600_000;
    if (task.targetSession) {
      if (barredClaimers(this.tasks, task).has(task.targetSession)) {
        return `\`${task.targetSession}\` worked on this PR, so it can't review it.`;
      }
      const target = this.store.getSession(task.targetSession);
      if (target && target.lastSeenAt >= since.toISOString()) return undefined;
      return `\`${task.targetSession}\` hasn't been seen in ${hours} hours.`;
    }
    const pool = this.store.sessionsSeenFiltered({
      since,
      excludeIds: [...barredClaimers(this.tasks, task)],
      project: task.targetProject,
      platform: task.targetPlatform,
      limit: 1,
    });
    if (pool.length > 0) return undefined;
    const app = PLATFORM_STYLE[task.targetPlatform].label;
    return `No ${app} session in \`${task.targetProject}\` was seen in ${hours} hours.`;
  }

  /** The target platform's quota left, for the approval DM. */
  private budgetLine(task: TaskRecord): string | undefined {
    if (!this.budget) return undefined;
    const headroom = this.budget.headroom(task.targetPlatform);
    const warning = hardStopWarning(headroom);
    // A self-reported window name is an agent's text: escaped like any other.
    const line = `Quota: ${escapeSlackText(headroomLine(headroom, shortTime))}.`;
    return warning ? `:warning: ${warning}\n${line}` : line;
  }

  /**
   * Asks for a fresh reading of the target platform's quota (#70) and, if
   * one came in while the task still waits for me, shows it on the DM.
   */
  private refreshBudget(task: TaskRecord): void {
    if (!this.budget) return;
    this.budget
      .refresh(task.targetPlatform)
      .then((changed) => {
        if (!changed) return;
        const current = this.tasks.getTask(task.id);
        if (!current || !awaitsApproval(current)) return;
        this.store.transaction(() => this.showApprovalPost(current.approvalPostId));
        this.kickAfterCommit();
      })
      .catch((error: unknown) => {
        this.log('warn', 'could not refresh the quota on an approval DM', {
          task: task.id,
          error: errorMessage(error),
        });
      });
  }

  /** Shows the decision on the approval DM: rewrites it if still queued, or edits it in Slack. */
  private refreshApproval(task: TaskRecord): void {
    this.showApprovalPost(task.approvalPostId);
  }

  /**
   * Renders an approval DM from the broker's records of the tasks on it (one,
   * or a batch's), so every task's row shows its own state: rewrites it if
   * still queued, or edits it in Slack.
   */
  private showApprovalPost(postId: number | null): void {
    if (postId === null) return;
    const members = this.tasks.tasksOnApprovalPost(postId);
    const [only] = members;
    if (!only) return;
    const hints = (task: TaskRecord) => ({
      hint: awaitsApproval(task) ? this.noSessionHint(task) : undefined,
      budget: awaitsApproval(task) ? this.budgetLine(task) : undefined,
    });
    const message =
      members.length === 1
        ? approvalMessage(only, hints(only).hint, hints(only).budget, {
            spawnable: this.spawnable(only),
            spawnEditable: this.spawnEditable(only),
          })
        : batchApprovalMessage(
            postId,
            members.map((task) => ({ task, ...hints(task) })),
          );
    this.showPost(postId, message);
  }

  private safeTick(): void {
    try {
      this.tick();
    } catch (error) {
      this.log('error', 'task tick failed', { error: errorMessage(error) });
    }
  }
}

// Rendering. Agent text goes through agentText (escaped, quoted, cut once
// rendered) and titles through title() (one line, no formatting): no
// @channel, user mentions, disguised links or forged lines (T9).

function cut(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

/** Cuts rendered Slack text to `max` characters, never inside an escape (`&amp;`). */
function fitRendered(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/&[a-z]*$/, '')}…`;
}

/**
 * Agent-written text for Slack: code fences neutralised (an unclosed one
 * would swallow what follows), escaped, every line quoted so none can pass
 * as a heading or a broker line, and then cut to `max` rendered characters.
 * Escaping grows text (`&` becomes `&amp;`), so the cut comes last.
 */
export function agentText(text: string, max: number = Number.POSITIVE_INFINITY): string {
  const quoted = escapeSlackText(text.trim().replaceAll('```', "'''"))
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
  return `\n${fitRendered(quoted, max)}`;
}

/**
 * A task's title for Slack: one line (newlines and runs of spaces become
 * one space), without the characters that format (`*`, `_`, `~`, backtick),
 * cut and escaped. Shown bold, so it must not end the bold or start a line.
 */
export function title(task: TaskRecord): string {
  const plain = task.title.replace(/\s+/g, ' ').replace(/[*_~`]/g, '');
  return escapeSlackText(cut(plain, 120));
}

/** A day and time ("Mon 3:05 AM"): an 8 h wait can end past midnight. */
function localTime(iso: string): string {
  return `on ${new Date(iso).toLocaleString('en-US', {
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })}`;
}

/**
 * The thread line after an approval nobody can pick up yet (#192): why it
 * waits and the line to paste into a live session. It holds only the task
 * ID, never the brief, a key or a token.
 */
export function noRecipientFollowUp(task: TaskRecord, gap: string): string {
  const app = PLATFORM_STYLE[task.targetPlatform].label;
  const stale = task.targetSession
    ? ` If \`${task.targetSession}\` is gone, cancel the task and have it re-issued to the pool.`
    : '';
  return (
    `:warning: Approved, but no live session can take it yet: ${gap}\n` +
    `Paste this into a ${app} session in \`${task.targetProject}\`:\n` +
    `\`\`\`
Check agent-bus for task ${task.id} and claim it, then follow its brief.
\`\`\`` +
    stale
  );
}

function targetName(task: TaskRecord): string {
  return task.targetSession ?? `any ${task.targetPlatform} session in ${task.targetProject}`;
}

function threadRootText(task: TaskRecord): string {
  const parent = task.parentId ? ` (sub-task of \`${task.parentId}\`)` : '';
  return (
    `:clipboard: Task \`${task.id}\` from \`${task.createdBy}\` to \`${targetName(task)}\`${parent}: ` +
    `*${title(task)}*\nBrief (the agent's words, whole):${agentText(task.brief)}`
  );
}

function moveLine(
  task: TaskRecord,
  from: TaskState,
  by: string,
  given?: string,
  workerCompletion = false,
): string {
  // Only the note given with this move: the task keeps older notes.
  const note = given ? agentText(given, workerCompletion ? 5_000 : undefined) : '';
  switch (task.state) {
    case 'working':
      return from === 'submitted'
        ? `:arrow_forward: Claimed by \`${by}\`.`
        : `:arrow_forward: \`${by}\` is working on it again.${note}`;
    case 'input-required':
      return `:question: \`${by}\` needs input from \`${task.createdBy}\`:${note}`;
    case 'completed': {
      // Links stay unquoted so Slack makes them clickable: they are https only,
      // checked and parsed by update_task (T12), and escaped here.
      let links = '';
      for (const link of task.result?.links ?? []) {
        const line = `\n• ${escapeSlackText(link)}`;
        if (workerCompletion && links.length + line.length > 10_000) break;
        links += line;
      }
      const takeover =
        workerCompletion && !task.review
          ? `\nLocal takeover: \`node scripts/resume-worker.ts ${task.id}\`.`
          : '';
      const text = agentText(task.result?.text ?? '', workerCompletion ? 20_000 : undefined);
      return `:white_check_mark: Completed by \`${by}\`:${takeover}${text}${links}${note}`;
    }
    case 'failed':
      return `:x: Failed (\`${by}\`):${note}`;
    case 'canceled':
      return `:no_entry_sign: Canceled by \`${by}\`.${note}`;
    case 'rejected':
      return `:leftwards_arrow_with_hook: Rejected by \`${by}\`:${note}`;
    case 'submitted':
      // Only a give-back (from working or input-required) reaches submitted.
      return `:arrows_counterclockwise: Given back by \`${by}\`; open to claim again.${note}`;
  }
}

/** My approval DM: Approve and Cancel while pending, the decision once made. */
export function approvalMessage(
  task: TaskRecord,
  hint: string | undefined,
  budget: string | undefined,
  options: { spawnable: boolean; spawnEditable?: boolean } = { spawnable: false },
): { text: string; blocks: unknown[] } {
  if (awaitsApproval(task)) {
    const context = [
      `Approve delivers it to the target; it doesn't mean you endorse it. ` +
        `No answer by ${localTime(task.approvalExpiresAt).slice(3)}: it expires.`,
      ...refusalLines(task),
      ...(hint ? [hint] : []),
      ...(budget ? [budget] : []),
    ].join('\n');
    return {
      text: approvalFallback(task),
      blocks: [
        approvalSection(task),
        approvalButtons(task, options.spawnable, options.spawnEditable ?? false),
        { type: 'context', elements: [{ type: 'mrkdwn', text: context }] },
      ],
    };
  }
  return decidedApprovalMessage(task, approvalOutcome(task), cancelableByNick(task));
}

/** Why a typed review waits for me instead of being auto-approved (#480), if that's recorded. */
function refusalLines(task: TaskRecord): string[] {
  const text = refusalText(task.review?.refusal);
  return text === undefined ? [] : [text];
}

/** An approval DM with nothing left to approve: Cancel alone while nobody has claimed the task (#202). */
function decidedApprovalMessage(
  task: TaskRecord,
  outcome: string,
  cancelable = false,
): { text: string; blocks: unknown[] } {
  // Canceled before I decided: its approval stays pending, so its state says it.
  const decision = task.approval === 'pending' ? task.state : task.approval;
  return {
    text: `${approvalFallback(task)} (${decision})`,
    blocks: [
      approvalSection(task),
      ...(cancelable ? [cancelButtons(task)] : []),
      { type: 'context', elements: [{ type: 'mrkdwn', text: outcome }] },
    ],
  };
}

function approvalSection(task: TaskRecord): unknown {
  const head =
    `:inbox_tray: Task \`${task.id}\` from \`${task.createdBy}\` to \`${targetName(task)}\`` +
    `${task.parentId ? ` (sub-task of \`${task.parentId}\`)` : ''}:\n*${title(task)}*`;
  // The brief gets what's left of the section's limit once rendered; the
  // thread has it whole.
  const room = TASK_SLACK.sectionChars - head.length - 1;
  return {
    type: 'section',
    text: { type: 'mrkdwn', text: `${head}${agentText(task.brief, room)}` },
  };
}

/** Where a decided task stands, on its approval DM. */
function approvalOutcome(task: TaskRecord): string {
  if (task.approval === 'expired') {
    return `:hourglass: Expired ${localTime(task.approvalExpiresAt)}.`;
  }
  if (task.approval !== 'approved') return ':no_entry_sign: Canceled.';
  switch (task.state) {
    case 'submitted':
      return ':white_check_mark: Approved: the target can see it now. Cancel ends it until someone claims it.';
    case 'canceled':
      return ':no_entry_sign: Approved, then canceled.';
    case 'working':
    case 'input-required':
      return `:white_check_mark: Approved, and claimed by \`${task.holder ?? ''}\`.`;
    default:
      return `:white_check_mark: Approved; now ${task.state}.`;
  }
}

/**
 * Still waiting for my decision. A task its creator cancels first keeps
 * `approval: 'pending'`, so the approval alone doesn't say so (#473).
 */
function awaitsApproval(task: TaskRecord): boolean {
  return task.approval === 'pending' && task.state === 'submitted';
}

/** Approved, and nobody has claimed it: I can still cancel it from its approval DM (#202). */
function cancelableByNick(task: TaskRecord): boolean {
  return task.approval === 'approved' && task.state === 'submitted' && !task.autoApproved;
}

function approvalFallback(task: TaskRecord): string {
  return `:inbox_tray: Task ${task.id} from ${task.createdBy} waits for your approval`;
}

function approvalButtons(task: TaskRecord, spawnable = false, spawnEditable = false): unknown {
  return {
    type: 'actions',
    block_id: task.id,
    elements: [
      {
        type: 'button',
        action_id: 'agentbus_task_approve',
        style: 'primary',
        text: { type: 'plain_text', text: 'Approve', emoji: false },
        value: task.id,
      },
      ...(spawnable
        ? [
            {
              type: 'button',
              action_id: 'agentbus_task_spawn_ro',
              text: { type: 'plain_text', text: 'Spawn Read-Only', emoji: false },
              value: task.id,
            },
          ]
        : []),
      ...(spawnEditable
        ? [
            {
              type: 'button',
              action_id: 'agentbus_task_spawn_edit',
              text: { type: 'plain_text', text: 'Spawn Edit Worker', emoji: false },
              value: task.id,
            },
          ]
        : []),
      cancelButton(task),
    ],
  };
}

/**
 * Cancel alone, on an approved task. It appears where Approve just was, so it
 * asks first: a double click on Approve would otherwise end the task for good.
 */
function cancelButtons(task: TaskRecord): unknown {
  const plain = (text: string) => ({ type: 'plain_text', text, emoji: false });
  const confirm = {
    title: plain('Cancel this task?'),
    text: plain("You approved it. Canceling ends it for good; it can't be reopened."),
    confirm: plain('Cancel task'),
    deny: plain('Keep it'),
    style: 'danger',
  };
  const button = { ...cancelButton(task), confirm };
  return { type: 'actions', block_id: task.id, elements: [button] };
}

function cancelButton(task: TaskRecord): object {
  return {
    type: 'button',
    action_id: 'agentbus_task_cancel',
    style: 'danger',
    text: { type: 'plain_text', text: 'Cancel', emoji: false },
    value: task.id,
  };
}

/**
 * A batched approval DM (#188): one row per task with its own Approve and
 * Cancel (the same buttons, and block ID, as an unbatched DM), then Approve
 * all and Cancel all while any task waits. Display only: each task keeps its
 * own approval record, and every button decides through its own action ID.
 */
export function batchApprovalMessage(
  postId: number,
  rows: { task: TaskRecord; hint: string | undefined; budget: string | undefined }[],
): { text: string; blocks: unknown[] } {
  const creator = rows[0]?.task.createdBy ?? '';
  const waiting = rows.filter(({ task }) => awaitsApproval(task)).length;
  const blocks: unknown[] = [
    {
      type: 'section',
      text: {
        type: 'mrkdwn',
        text:
          `:inbox_tray: ${rows.length} tasks from \`${creator}\`: ` +
          `${waiting === 0 ? 'all decided' : `${waiting} wait for your approval`}.`,
      },
    },
  ];
  for (const { task, hint, budget } of rows) {
    const head =
      `\`${task.id}\` to \`${targetName(task)}\`` +
      `${task.parentId ? ` (sub-task of \`${task.parentId}\`)` : ''}:\n*${title(task)}*`;
    const room = TASK_SLACK.batchRowChars - head.length - 1;
    blocks.push({
      type: 'section',
      text: { type: 'mrkdwn', text: `${head}${agentText(task.brief, room)}` },
    });
    if (awaitsApproval(task)) {
      blocks.push(approvalButtons(task));
      const lines = [...(hint ? [hint] : []), ...(budget ? [budget] : [])];
      if (lines.length > 0) {
        blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: lines.join('\n') }] });
      }
    } else {
      if (cancelableByNick(task)) blocks.push(cancelButtons(task));
      const outcome = approvalOutcome(task);
      blocks.push({ type: 'context', elements: [{ type: 'mrkdwn', text: outcome }] });
    }
  }
  if (waiting > 0) {
    blocks.push(
      {
        type: 'actions',
        block_id: `batch-${postId}`,
        elements: [
          {
            type: 'button',
            action_id: 'agentbus_batch_approve',
            style: 'primary',
            text: { type: 'plain_text', text: 'Approve all', emoji: false },
            value: `batch-${postId}`,
          },
          {
            type: 'button',
            action_id: 'agentbus_batch_cancel',
            style: 'danger',
            text: { type: 'plain_text', text: 'Cancel all', emoji: false },
            value: `batch-${postId}`,
          },
        ],
      },
      {
        type: 'context',
        elements: [
          {
            type: 'mrkdwn',
            text:
              "Approve delivers a task to its target; it doesn't mean you endorse it. " +
              'Approve all and Cancel all act only on the tasks still waiting here; each ' +
              `expires on its own, ${TASK_LIMITS.approvalTtlMs / 3_600_000} hours after it was created.`,
          },
        ],
      },
    );
  }
  return {
    text: `:inbox_tray: ${rows.length} tasks from ${creator} (${waiting} waiting for your approval)`,
    blocks,
  };
}

/** The flag that still stands on a task: stuck while held, waiting while unclaimed. */
export function activeFlag(task: TaskRecord): TaskFlag | undefined {
  const held = task.state === 'working' || task.state === 'input-required';
  if (task.stuckAt && held) return 'stuck';
  if (task.waitingAt && task.state === 'submitted' && task.approval === 'approved')
    return 'waiting';
  return undefined;
}

/**
 * A flag DM: what's wrong and the buttons while the flag stands (stuck:
 * Cancel and Release; waiting: Cancel, and Re-route to each of `reroutes`),
 * then where the task went once it doesn't. `seen`: when a stuck task's
 * holder last showed life.
 */
export function flagMessage(
  task: TaskRecord,
  seen: string | undefined,
  hint: string | undefined,
  reroutes: readonly Platform[],
): { text: string; blocks: unknown[] } {
  const kind = task.flagKind ?? 'stuck';
  const holder = task.holder ? `\`${task.holder}\`` : 'its holder';
  const flag = activeFlag(task);
  if (flag === kind) {
    const buttons = [
      {
        type: 'button',
        action_id: 'agentbus_flag_cancel',
        style: 'danger',
        text: { type: 'plain_text', text: 'Cancel', emoji: false },
        value: task.id,
      },
      ...(kind === 'stuck' && task.targetSession === null
        ? [
            {
              type: 'button',
              action_id: 'agentbus_flag_release',
              text: { type: 'plain_text', text: 'Release', emoji: false },
              value: task.id,
            },
          ]
        : []),
      ...reroutes.map((platform) => ({
        type: 'button',
        action_id: `agentbus_flag_reroute_${platform}`,
        text: {
          type: 'plain_text',
          text: `Re-route to ${PLATFORM_STYLE[platform].label}`,
          emoji: false,
        },
        value: task.id,
      })),
    ];
    const context = [
      kind === 'stuck' && task.targetSession === null
        ? `Cancel ends it for both sides. Release takes it from ${holder} and opens it to ` +
          'its pool again. Or leave it: the flag goes when the holder shows life.'
        : kind === 'stuck'
          ? `Cancel ends it for both sides. (No Release: it was sent to ${holder} by name, so ` +
            'only that session could take it again.) Or leave it: the flag goes when the ' +
            'holder shows life.'
          : 'Cancel ends it. ' +
            (reroutes.length > 0
              ? `Re-route sends it to that platform's sessions in \`${task.targetProject}\`, ` +
                'once you approve it there. '
              : '') +
            'Or leave it: it waits, and shows in the digest.',
      ...(hint ? [hint] : []),
    ].join('\n');
    return {
      text: flagFallback(task),
      blocks: [
        flagSection(task, seen),
        { type: 'actions', block_id: task.id, elements: buttons },
        { type: 'context', elements: [{ type: 'mrkdwn', text: context }] },
      ],
    };
  }
  return closedFlagMessage(task, flagOutcome(task), seen);
}

/** A flag DM once its flag no longer stands: where the task went, without buttons. */
function closedFlagMessage(
  task: TaskRecord,
  outcome: string,
  seen?: string,
): { text: string; blocks: unknown[] } {
  return {
    text: `${flagFallback(task)} (no longer)`,
    blocks: [
      flagSection(task, seen),
      { type: 'context', elements: [{ type: 'mrkdwn', text: outcome }] },
    ],
  };
}

function flagFallback(task: TaskRecord): string {
  return `Task ${task.id} ${task.flagKind === 'waiting' ? 'waits unclaimed' : 'looks stuck'}`;
}

function flagSection(task: TaskRecord, seen: string | undefined): unknown {
  const holder = task.holder ? `\`${task.holder}\`` : 'its holder';
  const head =
    task.flagKind === 'waiting'
      ? `:hourglass: Task \`${task.id}\` from \`${task.createdBy}\` to \`${targetName(task)}\` ` +
        `has been open to claim since ${localTime(openSince(task)).slice(3)} and nobody has ` +
        'claimed it.'
      : `:warning: Task \`${task.id}\` from \`${task.createdBy}\`, held by ${holder}, looks ` +
        `stuck: no sign of ${holder} since ${localTime(seen ?? task.updatedAt).slice(3)}.`;
  return {
    type: 'section',
    text: { type: 'mrkdwn', text: `${head}\n*${title(task)}*` },
  };
}

/**
 * A hibernated worker's expiry DM (#177, Task 8): Resume, Release and Cancel
 * while its run still waits (no Resume once one is queued behind the worker
 * caps), then what became of it.
 */
export function workerExpiryMessage(
  task: TaskRecord,
  run: WorkerRunRecord,
  resumeQueued = false,
): { text: string; blocks: unknown[] } {
  const hours = WORKER_CAPS.hibernateTtlMs / 3_600_000;
  const text = `:hourglass: The worker for \`${title(task)}\` has waited ${hours} h for an answer.`;
  const section = { type: 'section', text: { type: 'mrkdwn', text } };
  const context = (line: string) => ({
    type: 'context',
    elements: [{ type: 'mrkdwn', text: line }],
  });
  if (run.state !== 'hibernated') {
    return { text, blocks: [section, context(workerExpiryOutcome(task, run))] };
  }
  const button = (action: WorkerExpiryAction, label: string, style?: 'primary' | 'danger') => ({
    type: 'button',
    action_id: `agentbus_worker_${action}`,
    ...(style ? { style } : {}),
    text: { type: 'plain_text', text: label, emoji: false },
    // The wait this DM is about: a click decides no later one.
    value: run.hibernateExpiresAt ?? '',
  });
  return {
    text,
    blocks: [
      section,
      {
        type: 'actions',
        block_id: run.id,
        elements: [
          ...(resumeQueued ? [] : [button('resume', 'Resume', 'primary')]),
          button('release', 'Release'),
          button('cancel', 'Cancel', 'danger'),
        ],
      },
      context(
        (resumeQueued
          ? 'Resume is queued: the worker starts when the worker limits allow. '
          : 'Resume tells the worker to carry on without an answer. ') +
          'Release ends the worker and opens the task to its pool again. Cancel ends both. ' +
          'Or leave it: a late answer still resumes the worker.',
      ),
    ],
  };
}

/** Where a worker's run went once its expiry DM stopped standing. */
function workerExpiryOutcome(task: TaskRecord, run: WorkerRunRecord): string {
  if (run.state === 'failed') return ":x: The worker's run failed: see the task's thread.";
  if (run.state !== 'canceled') return ':arrow_forward: The worker resumed.';
  return task.state === 'canceled'
    ? ':no_entry_sign: Canceled.'
    : ':arrows_counterclockwise: Released: open to claim again.';
}

/** When a task last became open to claim: approved, or given back. */
function openSince(task: TaskRecord): string {
  return task.openSince ?? task.approvedAt ?? task.updatedAt;
}

/** Where a task went once its flag stopped standing. */
function flagOutcome(task: TaskRecord): string {
  switch (task.state) {
    case 'canceled':
      return ':no_entry_sign: Canceled.';
    case 'submitted':
      return task.flagKind === 'stuck'
        ? ':arrows_counterclockwise: Released: open to claim again.'
        : ':information_source: No longer flagged.';
    case 'working':
    case 'input-required':
      return task.flagKind === 'stuck'
        ? `:arrow_forward: \`${task.holder ?? ''}\` is active again: nothing to do.`
        : `:arrow_forward: Claimed by \`${task.holder ?? ''}\`.`;
    default:
      return `:information_source: Now ${task.state}: nothing to do.`;
  }
}

/** Feedback for a click that didn't decide anything, shown only to the clicker. */
export const TASK_CLICK_REPLIES: Partial<
  Record<
    TaskClickOutcome | `spawn_refused:${SpawnRefusal}` | `spawn_edit_refused:${SpawnEditRefusal}`,
    string
  >
> = {
  closed: 'This task was already decided or claimed, or has expired.',
  stale: 'This message is out of date: use the newest one about this task. Nothing changed.',
  unrecorded:
    "agent-bus has no record of this task's newest approval message, so this button can't " +
    'decide it. Ask the agent that created the task to cancel it and create it again. ' +
    'Nothing changed.',
  not_human: 'Only Nick can approve or cancel agent tasks.',
  unknown: 'agent-bus no longer knows this task.',
  'spawn_refused:not_verified':
    'Read-only workers are not verified for this platform. The task is unchanged.',
  'spawn_refused:not_pool': 'Only pool tasks can spawn workers. The task is unchanged.',
  'spawn_refused:no_repo': 'No worker repo is configured for this project. The task is unchanged.',
  'spawn_refused:repo_busy':
    'A worker is already running in that repo; try again when it is done. The task is unchanged.',
  'spawn_refused:global_cap':
    'The active worker limit is reached; try again when a worker finishes. The task is unchanged.',
  'spawn_refused:hourly_cap':
    'The hourly worker start limit is reached; try again later. The task is unchanged.',
  'spawn_refused:not_pending': 'This task is no longer pending. The task is unchanged.',
  'spawn_refused:unavailable': 'Worker admission is unavailable. The task is unchanged.',
  'spawn_edit_refused:disabled': 'Edit workers are not enabled yet. The task is unchanged.',
  'spawn_edit_refused:not_verified':
    'Edit workers are not verified for this platform. The task is unchanged.',
  'spawn_edit_refused:not_pool': 'Only pool tasks can spawn edit workers. The task is unchanged.',
  'spawn_edit_refused:read_only_only':
    'Review tasks are read-only and cannot spawn edit workers. The task is unchanged.',
  'spawn_edit_refused:no_repo':
    'No worker repo is configured for this project. The task is unchanged.',
  'spawn_edit_refused:not_pending': 'This task is no longer pending. The task is unchanged.',
};

/** The reply to a batch click, shown only to the clicker. */
export function batchClickReply(result: BatchClickResult): string {
  if (result.outcome === 'not_human') return 'Only Nick can approve or cancel agent tasks.';
  if (result.outcome === 'unknown') return 'agent-bus no longer knows these tasks.';
  const parts = [
    `${result.approved} approved`,
    `${result.canceled} canceled`,
    `${result.skipped} left as they were (already decided or expired)`,
  ];
  return `Done: ${parts.join(', ')}.`;
}

/** Feedback for a flag click that changed nothing, shown only to the clicker. */
export const FLAG_CLICK_REPLIES: Partial<Record<FlagClickOutcome, string>> = {
  unflagged: 'This task no longer needs you: it was claimed, closed, or its holder came back.',
  stale: 'This message is out of date: use the newest one about this task. Nothing changed.',
  unrecorded:
    "agent-bus has no record of the newest message about this flag, so this button can't act " +
    "on it. If nobody has claimed the task, use Cancel on the task's approval message. If an " +
    'agent holds it, that agent may still come back. Or ask the agent that created the task to ' +
    'cancel it. Nothing changed.',
  not_offered: "That task can't be re-routed there. The task is unchanged.",
  not_human: 'Only Nick can cancel, release or re-route agent tasks.',
  unknown: 'agent-bus no longer knows this task.',
};

/** Feedback for an expiry DM click that changed nothing, shown only to the clicker. */
export const WORKER_CLICK_REPLIES: Partial<Record<WorkerExpiryOutcome, string>> = {
  closed: "The worker isn't waiting on this message any more: see its task's thread.",
  not_human: 'Only Nick can resume, release or cancel a worker.',
};
