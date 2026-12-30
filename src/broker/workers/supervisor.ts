import { realpathSync } from 'node:fs';
import { brokerSecrets, type BrokerConfig } from '../../shared/config.ts';
import type { Platform, WorkerPlatform } from '../../shared/platform.ts';
import { WINDOWS_DRIVE } from '../../shared/repo-root.ts';
import { classifyAcpApproval } from '../approval-tier.ts';
import type { Inbox, InboxTake } from '../inbox.ts';
import { errorMessage, type Logger } from '../log.ts';
import type { Notifier, Questions } from '../questions.ts';
import type { BusService } from '../service.ts';
import type {
  NewWorktreeLock,
  QuestionRecord,
  SessionRecord,
  Store,
  WorktreeLockRecord,
} from '../store.ts';
import type { TaskInbox, TaskInboxItem } from '../task-inbox.ts';
import {
  agentText,
  VERIFIED_EDIT_PLATFORMS,
  type TaskSlack,
  type WorkerExpiryAction,
  type WorkerExpiryOutcome,
} from '../task-slack.ts';
import type { ReviewPoster } from '../review-poster.ts';
import { buildWorkerReviewBrief } from '../review-tasks.ts';
import { TaskStore, type TaskMode, type TaskRecord, type TaskResult } from '../task-store.ts';
import { holdsSecret, TASK_LIMITS, type ReviewPosting, type TaskService } from '../tasks.ts';
import {
  formatWorkerTakeoverNotice,
  type WorkerApprovalDecision,
  type WorkerApprovalRequest,
} from '../worker-approvals.ts';
import { agentBusMcpServer } from './acp-adapter.ts';
import { isVerifiedWorker, WorkerExecutableError, type AdapterFactory } from './factory.ts';
import { ManagedPolicyError } from './managed-policy.ts';
import type { WorkerRepo, WorkerRepos } from './repos.ts';
import {
  isCheckoutRun,
  type WorkerRunPatch,
  type WorkerRunRecord,
  type WorkerRunState,
  type WorkerRunStore,
} from './run-store.ts';
import {
  WORKER_CAPS,
  WORKER_LIMITS,
  WORKER_MILESTONES,
  WorkerFailure,
  type CliWorkerAdapter,
  type WorkerInput,
  type WorkerBrief,
  type WorkerPermissionRequest,
  type WorkerTurnResult,
  type WorkerUpdate,
} from './types.ts';
import {
  ensureWorktree,
  inspectWorktree,
  removeWorktree,
  resolveDataDirPrefix,
  resolveWorktreePath,
} from './worktree.ts';
import { ReviewCheckouts } from './review-checkout.ts';

/** Why a task can't get a worker now (D-J: a click spawns or refuses, never queues). */
export type SpawnRefusal =
  | 'not_verified'
  | 'not_pool'
  | 'no_repo'
  | 'repo_busy'
  | 'global_cap'
  | 'hourly_cap'
  | 'not_pending'
  | 'unavailable'
  // Only for a review started without a click (#315):
  | 'not_review'
  | 'already_ran';

/** Why a Wave 3 edit worker can't start now (fail-closed, #179). */
export type EditSpawnRefusal = SpawnRefusal | 'read_only_only' | 'worktree_locked';
/** Worktree operations injected for Wave 3 edit workers (#179). */
export interface WorktreeManager {
  resolvePath: typeof resolveWorktreePath;
  ensure: typeof ensureWorktree;
  remove: typeof removeWorktree;
  inspect: typeof inspectWorktree;
}
/** v24 `worktree_locks` operations (satisfied directly by `Store`). */
export interface WorktreeLockStore {
  acquireWorktreeLock(lock: NewWorktreeLock): WorktreeLockRecord | undefined;
  releaseWorktreeLock(worktreePath: string, workerRunId: string): boolean;
  getActiveWorktreeLock(worktreePath: string): WorktreeLockRecord | undefined;
}
/** Headless approval gate (satisfied directly by `WorkerApprovals`). */
export interface WorkerApprovalGate {
  request(req: WorkerApprovalRequest): Promise<WorkerApprovalDecision>;
  cancelForRun(workerRunId: string, reason?: string): number;
}
const DEFAULT_WORKTREE_MANAGER: WorktreeManager = {
  resolvePath: resolveWorktreePath,
  ensure: ensureWorktree,
  remove: removeWorktree,
  inspect: inspectWorktree,
};

/** What a worker's ask_human or input-required returns, at once (D-P). */
export const WORKER_HIBERNATE_TEXT =
  "agent-bus: your question is with Nick. End your turn now: don't call wait_for_reply or keep " +
  'working on anything that depends on the answer. This session resumes with his answer when it comes.';

/** What a Resume click on the expiry DM tells the worker, as Nick's word (D-K, Task 8). */
const CARRY_ON_TEXT = 'Nick asks you to carry on without an answer';

export class SpawnRefusedError extends Error {
  readonly refusal: SpawnRefusal;

  constructor(refusal: SpawnRefusal) {
    super(`The worker can't start: ${refusal}.`);
    this.name = 'SpawnRefusedError';
    this.refusal = refusal;
  }
}

export class EditSpawnRefusedError extends Error {
  readonly refusal: EditSpawnRefusal;

  constructor(refusal: EditSpawnRefusal) {
    super(`The edit worker can't start: ${refusal}.`);
    this.name = 'EditSpawnRefusedError';
    this.refusal = refusal;
  }
}

export interface SupervisorDeps {
  store: Store;
  runs: WorkerRunStore;
  tasks: TaskService;
  taskSlack: TaskSlack;
  service: BusService;
  repos: WorkerRepos;
  config: BrokerConfig;
  /** Production: `createWorkerAdapter` with the Job Object spawn; tests inject a fake. */
  factory: AdapterFactory;
  checkPolicy: (platform: WorkerPlatform) => Promise<void>;
  now: () => Date;
  /** The stdio bridge the worker's `agent-bus` item starts, and the broker's port. */
  bridgeEntry: string;
  port: number;
  log: Logger;
  /** Where a hibernated worker's inputs wait, and the wakes that say they arrived (Task 7a). */
  inbox: Inbox;
  taskInbox: TaskInbox;
  notifier: Notifier;
  /** Closes a worker's open questions with its run (#306). */
  questions: Questions;
  /** Supplies the PR to a review worker and posts its review (#326). Unset, none is started. */
  reviews?: Pick<ReviewPoster, 'postedUrl' | 'material' | 'post'> | undefined;
  /** Makes and removes a review worker's checkout (#485). Defaults to `review-checkout.ts`. */
  reviewCheckouts?:
    Pick<ReviewCheckouts, 'allocate' | 'create' | 'exists' | 'remove' | 'sweep'> | undefined;
  /** Resolves a repo root before each start (default: `realpathSync.native`); tests inject one. */
  realpath?: (p: string) => string;
  /** Wave 3 worktree manager (#179). Defaults to `worktree.ts`. */
  worktreeManager?: WorktreeManager;
  /** Wave 3 v24 lock store (#179). Defaults to `deps.store`. */
  worktreeLocks?: WorktreeLockStore;
  /** Wave 3 headless approval gate (#179). Required before any `workspace_edit` worker starts. */
  workerApprovals?: WorkerApprovalGate;
  /** Test seam for edit verification; defaults to `VERIFIED_EDIT_PLATFORMS` (empty). */
  verifiedEditPlatforms?: readonly Platform[];
}

/** Inputs taken for a worker's turn (`via: 'worker_resume'`), confirmed or untaken once (Task 7a). */
interface Taken {
  session: SessionRecord;
  take: InboxTake;
  items: TaskInboxItem[];
  inputs: WorkerInput[];
}

/** What a review worker starts with: the PR's text, its base branch's rules and its files (#485). */
export interface ReviewInput {
  text: string;
  rules: string;
  checkout: string;
}

const HOUR_MS = 60 * 60_000;
const MAX_RESULT_LINKS = 20;

/** A run with a process (or one being made) in this broker. */
interface LiveRun {
  runId: string;
  taskId: string;
  sessionId: string;
  platform: WorkerPlatform;
  mode: TaskMode;
  project: string;
  repoRoot: string;
  /** An edit worker's worktree, or a review worker's checkout (#485). */
  worktreePath: string | undefined;
  branch: string | undefined;
  startedAt: number;
  turns: number;
  usage: { used: number; size: number } | undefined;
  milestoneAt: number | undefined;
  result: TaskResult | undefined;
  /** The model its CLI reports, named on the review it writes (#326). */
  model: string | undefined;
  secrets: string[];
  adapter: CliWorkerAdapter | undefined;
  permissionAborts: Set<AbortController>;
  /**
   * The run's one teardown, set by whatever ends it first; everything else
   * that ends it awaits the same promise. Once set, the run's own turn
   * moves nothing.
   */
  finishing: Promise<void> | undefined;
  closed: Promise<void> | undefined;
  /** Inputs this stretch's turn holds, until it ends (D-Q, Task 7a). */
  taken: Taken | undefined;
}

/**
 * Owns every worker run (#177, Tasks 4a–b): admits a task against the caps
 * (D-M), registers the worker's bus session (D-H), claims the task for it,
 * starts the adapter read-only in the task's repo, runs the first turn, and
 * ends the run (adapter closed, key revoked, task result and usage recorded).
 * A worker that asks hibernates at its turn's end (Task 6, D-P) and
 * resumes its exact CLI session when input arrives (Task 7a). One that waited
 * 24 h gets Nick a DM to decide it, and runs a dead broker left behind are
 * failed at the next start (Task 8).
 */
export class WorkerSupervisor {
  private readonly deps: SupervisorDeps;
  private readonly records: TaskStore;
  private readonly live = new Map<string, LiveRun>();
  /** Sessions with a wake queued for the next microtask (coalesced, Task 7a). */
  private readonly waking = new Set<string>();
  private readonly unsubscribe: () => void;
  /** Runs a dead broker left that `reconcile` couldn't fail yet, with their session's ID. */
  private readonly orphans = new Map<string, string>();
  /** Runs that ended here but whose end the store refused: the tick ends them (#306, #329). */
  private readonly unended = new Map<string, Unended>();
  /** Async worktree cleanups triggered by ending hibernated edit runs. */
  private readonly cleanups = new Set<Promise<void>>();
  private readonly checkouts: NonNullable<SupervisorDeps['reviewCheckouts']>;
  private stopping = false;

  constructor(deps: SupervisorDeps) {
    this.deps = deps;
    this.checkouts = deps.reviewCheckouts ?? new ReviewCheckouts(deps.config.dataDir);
    this.records = new TaskStore(deps.store, deps.now);
    deps.service.setWorkerTextGuard((sessionId, text) =>
      sensitive(text, this.privateValues(sessionId)),
    );
    deps.tasks.setPostReview((task, text, held) => this.postReview(task, text, held));
    deps.service.setWorkerHibernate((sessionId, trigger) => this.hibernate(sessionId, trigger));
    deps.runs.setOnEnd((run) => deps.questions.closeForEndedWorker(run.sessionId));
    deps.inbox.setEndedWorkerTask((sessionId) => this.endedTask(sessionId));
    this.unsubscribe = deps.notifier.onNotify((sessionId) => this.onWake(sessionId));
  }

  /**
   * What a worker's text must never hold (D-S): its live run's secrets, and
   * its stored CLI session ID. The stored ID covers a run that isn't live or
   * hasn't finished starting: a `hibernated` run's key still works.
   */
  private privateValues(sessionId: string): string[] {
    const live = [...this.live.values()].find((run) => run.sessionId === sessionId);
    const run = this.deps.runs.bySession(sessionId);
    const cliSessionId = run && this.deps.runs.cliSessionId(run.id);
    return [
      ...(live?.secrets ?? brokerSecrets(this.deps.config)),
      ...(cliSessionId === undefined ? [] : [cliSessionId]),
    ];
  }

  /**
   * A worker asked (D-P): `running → hibernating` with the trigger; true
   * with nothing to move when already `hibernating`. False in any other
   * state, and the tool is refused (never held).
   */
  hibernate(sessionId: string, trigger: 'question' | 'input_required'): boolean {
    const run = this.deps.runs.bySession(sessionId);
    if (run?.state === 'hibernating') return true;
    if (run?.state !== 'running') return false;
    const moved = this.deps.runs.move(run.id, 'running', 'hibernating', {
      resumeTrigger: trigger,
      reason: trigger,
    });
    return moved !== undefined;
  }

  /** Why `task` can't get a worker at click time (its approval still pending), if it can't. */
  canSpawn(task: TaskRecord): SpawnRefusal | undefined {
    return this.stopping ? 'unavailable' : this.refusal(task, 'pending');
  }

  /** Why `task` can't spawn a Wave 3 edit worker at click time (#179), if it can't. */
  canSpawnEdit(task: TaskRecord): EditSpawnRefusal | undefined {
    return this.editRefusal(task, 'pending');
  }

  /**
   * Why an unclaimed auto-approved review can't get a worker now, if it
   * can't (#315). No click stands behind it, so it must be a typed review
   * the broker approved itself, and each platform's worker gets one try. The
   * author's platform counts too (#455): a worker is never the requester. A
   * named session it was sent to doesn't count: its claim window is over.
   */
  canSpawnApproved(task: TaskRecord): SpawnRefusal | undefined {
    // With no GitHub App, nothing could post its review (#326).
    if (this.stopping || !this.deps.reviews) return 'unavailable';
    if (!task.autoApproved || !task.review) return 'not_review';
    if (this.deps.runs.forTask(task.id).some((run) => run.platform === task.targetPlatform)) {
      return 'already_ran';
    }
    return this.refusal({ ...task, targetSession: null }, 'approved');
  }

  /**
   * Starts a read-only worker for a review `canSpawnApproved` allows (#315),
   * opening it to the pool first. Throws SpawnRefusedError, changing nothing,
   * if it's refused or the review was claimed, closed or passed on since
   * `task` was read.
   */
  spawnApprovedReadOnly(task: TaskRecord, input: ReviewInput): { runId: string } {
    // Before the store, which may already be closed.
    if (this.stopping) throw new SpawnRefusedError('unavailable');
    return this.deps.store.transaction(() => {
      const current = this.records.getTask(task.id);
      if (current?.targetPlatform !== task.targetPlatform || current.openSince !== task.openSince) {
        throw new SpawnRefusedError('not_pending');
      }
      const refusal = this.canSpawnApproved(current);
      if (refusal) throw new SpawnRefusedError(refusal);
      return this.spawn(this.records.openReviewToPool(current.id) ?? current, input);
    });
  }

  /**
   * `ReviewRouter`'s `onClaimTimeout` (#315): true once a worker has the
   * review, else why not, so the router passes it on at once. Nothing is
   * queued or retried, and nobody is asked.
   */
  async takeUnclaimedReview(
    task: TaskRecord,
  ): Promise<true | 'skipped_unavailable' | 'worker_failed'> {
    try {
      const refusal = this.canSpawnApproved(task);
      if (refusal) throw new SpawnRefusedError(refusal);
      if (await this.preflight(task)) return 'worker_failed';
      const input = await this.reviewInput(task);
      if (input === undefined) return 'worker_failed';
      try {
        this.spawnApprovedReadOnly(task, input);
      } catch (error) {
        await this.removeCheckout(task.id, input.checkout);
        throw error;
      }
      return true;
    } catch (error) {
      if (!(error instanceof SpawnRefusedError)) throw error;
      const { refusal } = error;
      this.deps.log('info', 'no worker for an unclaimed review', { taskId: task.id, refusal });
      return 'skipped_unavailable';
    }
  }

  /**
   * The PR's text, rules and files for its reviewer, or undefined, with why
   * recorded, if any can't be supplied: a review never runs on other files
   * (#485). `slot` is a checkout path the run already recorded.
   */
  private async reviewInput(task: TaskRecord, slot?: string): Promise<ReviewInput | undefined> {
    try {
      if (!this.deps.reviews || !task.review) return undefined;
      const { text, baseRef } = await this.deps.reviews.material(task);
      const checkout = slot ?? this.checkouts.allocate(task.id);
      try {
        const rules = await this.checkouts.create(checkout, task.review, baseRef);
        return { text, rules, checkout };
      } catch (error) {
        // `create` removes it too; this tries again and logs one that stays.
        await this.removeCheckout(task.id, checkout);
        throw error;
      }
    } catch (error) {
      if (!this.stopping) this.reviewProblem('worker.review_refused', task, errorMessage(error));
      return undefined;
    }
  }

  /** Never rejects: a checkout that can't be removed now goes with the next one made, or at broker start. */
  private async removeCheckout(taskId: string, checkout: string): Promise<void> {
    try {
      await this.checkouts.remove(checkout);
    } catch (error) {
      this.deps.log('warn', 'review checkout not removed', { taskId, error: nameOf(error) });
    }
  }

  /** Where a review started by a click gets its files; undefined for any other task. */
  private clickedReviewSlot(task: TaskRecord): string | undefined {
    if (!task.review || !this.deps.reviews) return undefined;
    try {
      return this.checkouts.allocate(task.id);
    } catch {
      throw new SpawnRefusedError('unavailable');
    }
  }

  /** `TaskService`'s `PostReview` (#326): a failure is recorded, then shown to the worker. */
  private async postReview(
    task: TaskRecord,
    text: string,
    held: () => boolean,
  ): Promise<ReviewPosting> {
    const live = [...this.live.values()].find((run) => run.sessionId === task.holder);
    if (!live || !this.deps.reviews) return { posted: false, reason: 'the run is over' };
    const writer = { platform: live.platform, model: live.model };
    const outcome = await this.deps.reviews.post(task, text, writer, held);
    if (!outcome.posted) this.reviewProblem('worker.review_not_posted', task, outcome.reason);
    return outcome;
  }

  private reviewProblem(kind: string, task: TaskRecord, reason: string): void {
    const data = { taskId: task.id, reason };
    this.deps.store.appendEvent({ kind, data });
    this.deps.log('warn', kind, data);
  }

  /** Whether `sessionId` is a worker whose run is over: it does nothing more with its task. */
  hasEnded(sessionId: string): boolean {
    const run = this.deps.runs.bySession(sessionId);
    return run !== undefined && !LIVE_STATES.has(run.state) && run.state !== 'hibernated';
  }

  /** The task of a worker whose run is over: a reply to its session reaches nobody (#306). */
  private endedTask(sessionId: string): TaskRecord | undefined {
    if (!this.hasEnded(sessionId)) return undefined;
    const run = this.deps.runs.bySession(sessionId);
    return run && this.records.getTask(run.taskId);
  }

  /** Before approval: only the ephemeral reply may carry details from the typed refusal. */
  async preflight(
    task: TaskRecord,
  ): Promise<{ kind: 'managed_policy' | 'worker_executable'; refused: string } | undefined> {
    if (this.stopping || !isVerifiedWorker(task.targetPlatform)) return undefined;
    try {
      await this.deps.checkPolicy(task.targetPlatform);
    } catch (error) {
      if (this.stopping) return undefined; // The store may already be closed.
      if (error instanceof WorkerExecutableError) {
        this.spawnRefused(task, 'worker executable unavailable', error.code);
        return { kind: 'worker_executable', refused: error.message };
      }
      const policy = error instanceof ManagedPolicyError ? error : undefined;
      const reason =
        policy?.kind === 'present' ? 'managed policy present' : 'managed policy unreadable';
      this.spawnRefused(task, reason, policy?.code);
      return { kind: 'managed_policy', refused: policy?.message ?? reason };
    }
    return undefined;
  }

  /** `cause` is a fixed code, never an error's message, which may name paths or settings. */
  private spawnRefused(task: TaskRecord, reason: string, cause: string | undefined): void {
    const data = { taskId: task.id, reason, ...(cause !== undefined && { cause }) };
    this.deps.store.appendEvent({ kind: 'worker.spawn_refused', data });
    this.deps.log('warn', 'worker spawn refused', data);
  }

  /**
   * Starts a worker for a task just approved (Task 5 calls it inside the
   * click's transaction): registers its session, records the run, claims
   * the task for it, then starts the adapter once that has committed: a
   * click transaction that rolls back after this returns starts nothing.
   * Throws SpawnRefusedError, changing nothing, if the task or caps refuse.
   */
  spawn(task: TaskRecord, input?: ReviewInput): { runId: string } {
    if (this.stopping) throw new SpawnRefusedError('unavailable');
    const current = this.records.getTask(task.id) ?? task;
    const refusal = this.refusal(current, 'approved');
    if (refusal) throw new SpawnRefusedError(refusal);
    const platform = current.targetPlatform as WorkerPlatform;
    const repo = this.deps.repos.forProject(current.targetProject) as WorkerRepo;
    const checkout = input?.checkout ?? this.clickedReviewSlot(current);
    const made = this.deps.store.transaction(() => {
      const { session, key } = this.deps.service.registerWorker({
        platform,
        project: current.targetProject,
        taskId: current.id,
      });
      const run = this.deps.runs.insert({
        taskId: current.id,
        sessionId: session.id,
        platform,
        mode: 'read_only',
        model: current.model ?? null,
        effort: current.effort ?? null,
        repoRoot: repo.root,
        ...(checkout === undefined ? {} : { worktreePath: checkout }),
      });
      // The model is what the app reports once it starts (recordWorkerModel).
      const settings = { effort: current.effort };
      if (!this.deps.tasks.claimForWorker(current.id, session.id, settings)) {
        throw new SpawnRefusedError('not_pending');
      }
      return { run, key };
    });
    const live = this.newLive(made.run.id, current.id, made.run.sessionId, platform, made.key, {
      mode: 'read_only',
      project: current.targetProject,
      repoRoot: repo.root,
      ...(checkout === undefined ? {} : { worktreePath: checkout }),
    });
    this.run(live, current, checkout ?? repo.root, made.key, { kind: 'spawn', input });
    return { runId: made.run.id };
  }

  /**
   * Starts a Wave 3 edit worker (#179) for an approved task: validates
   * fail-closed edit prerequisites, registers the worker session, inserts the
   * `workspace_edit` run, acquires the exclusive v24 `worktree_locks` row, and
   * claims the task atomically before creating the worktree in `drive()`.
   */
  spawnEdit(task: TaskRecord): { runId: string; worktreePath: string; branch: string } {
    if (this.stopping) throw new EditSpawnRefusedError('unavailable');
    const branch = `worker/${task.id}`;
    const made = this.deps.store.transaction(() => {
      const fresh = this.records.getTask(task.id) ?? task;
      const refusal = this.editRefusal(fresh, 'approved');
      if (refusal) throw new EditSpawnRefusedError(refusal);
      const platform = fresh.targetPlatform as WorkerPlatform;
      const repo = this.deps.repos.forProject(fresh.targetProject) as WorkerRepo;
      const worktreePath = this.worktreeSlot(fresh.targetProject, fresh.id);
      if (!worktreePath) throw new EditSpawnRefusedError('unavailable');
      const { session, key } = this.deps.service.registerWorker({
        platform,
        project: fresh.targetProject,
        taskId: fresh.id,
      });
      const run = this.deps.runs.insert({
        taskId: fresh.id,
        sessionId: session.id,
        platform,
        mode: 'workspace_edit',
        model: fresh.model ?? null,
        effort: fresh.effort ?? null,
        repoRoot: repo.root,
        worktreePath,
      });
      const lock = this.locks().acquireWorktreeLock({
        worktreePath,
        repoRoot: repo.root,
        taskId: fresh.id,
        workerRunId: run.id,
        branch,
      });
      if (!lock) throw new EditSpawnRefusedError('worktree_locked');
      if (!this.deps.tasks.claimForWorker(fresh.id, session.id, { effort: fresh.effort })) {
        throw new EditSpawnRefusedError('not_pending');
      }
      return { run, key, fresh, platform, repoRoot: repo.root, worktreePath };
    });
    const live = this.newLive(
      made.run.id,
      made.fresh.id,
      made.run.sessionId,
      made.platform,
      made.key,
      {
        mode: 'workspace_edit',
        project: made.fresh.targetProject,
        repoRoot: made.repoRoot,
        worktreePath: made.worktreePath,
        branch,
      },
    );
    this.run(live, made.fresh, made.worktreePath, made.key, { kind: 'spawn', input: undefined });
    return { runId: made.run.id, worktreePath: made.worktreePath, branch };
  }

  private newLive(
    runId: string,
    taskId: string,
    sessionId: string,
    platform: WorkerPlatform,
    key: string,
    opts: {
      mode: TaskMode;
      project: string;
      repoRoot: string;
      worktreePath?: string;
      branch?: string;
    },
  ): LiveRun {
    const live: LiveRun = {
      runId,
      taskId,
      sessionId,
      platform,
      mode: opts.mode,
      project: opts.project,
      repoRoot: opts.repoRoot,
      worktreePath: opts.worktreePath,
      branch: opts.branch,
      startedAt: this.deps.now().getTime(),
      turns: 0,
      usage: undefined,
      milestoneAt: undefined,
      result: undefined,
      model: undefined,
      secrets: [...brokerSecrets(this.deps.config), key],
      adapter: undefined,
      permissionAborts: new Set(),
      finishing: undefined,
      closed: undefined,
      taken: undefined,
    };
    this.live.set(runId, live);
    return live;
  }

  private run(live: LiveRun, task: TaskRecord, cwd: string, key: string, opening: Opening): void {
    this.drive(live, task, live.platform, cwd, key, opening).catch((error: unknown) => {
      // Only a store read can get here: end the run fail-closed.
      this.deps.log('error', 'worker run failed', { runId: live.runId, error: nameOf(error) });
      void this.finish(live, 'failed', 'worker failed: store error');
    });
  }

  /** A notify for a session (Task 7a): handled on the next microtask, once per burst. */
  private onWake(sessionId: string): void {
    if (this.stopping || this.waking.has(sessionId)) return;
    this.waking.add(sessionId);
    queueMicrotask(() => {
      this.waking.delete(sessionId);
      try {
        this.wake(sessionId);
      } catch (error) {
        this.deps.log('error', 'worker wake failed', { error: nameOf(error) });
      }
    });
  }

  /**
   * Input may have arrived for a worker session (Task 7a). A live run takes
   * it when its turn ends (D-Q); a `hibernated` run resumes, caps allowing
   * (D-M), once its take finds input (D-P). A run whose task was canceled
   * or taken back while it slept ends canceled, and one whose repo is no longer the
   * project's allowlisted repo (D-I) ends failed, before anything is taken.
   */
  private wake(sessionId: string): void {
    if (this.stopping) return;
    // A live run takes its input when its turn ends; one closing to
    // hibernate wakes itself once `hibernated`.
    if ([...this.live.values()].some((l) => l.sessionId === sessionId)) return;
    const run = this.deps.runs.bySession(sessionId);
    if (run?.state !== 'hibernated') return;
    const task = this.records.getTask(run.taskId);
    const lost = lostTask(task, sessionId);
    if (lost) return this.endHibernated(run, 'canceled', lost);
    if (!heldBy(task, sessionId)) return;
    const repo = this.deps.repos.forProject(task.targetProject);
    if (repo?.root.toLowerCase() !== run.repoRoot.toLowerCase()) {
      return this.endHibernated(run, 'failed', 'worker repo not allowed', task.targetProject);
    }
    let branch: string | undefined;
    if (run.mode === 'workspace_edit') {
      if (!this.isEditAllowed(run.platform as WorkerPlatform)) {
        return this.endHibernated(run, 'failed', 'edit workers not allowed', task.targetProject);
      }
      const lock = run.worktreePath
        ? this.locks().getActiveWorktreeLock(run.worktreePath)
        : undefined;
      if (!run.worktreePath || lock?.workerRunId !== run.id) {
        return this.endHibernated(run, 'failed', 'worktree lock lost', task.targetProject);
      }
      branch = lock.branch;
    }
    // A blocked resume takes nothing; the tick tries again (D-M).
    if (this.capRefusal(run.repoRoot)) return;
    const session = this.deps.store.getSession(sessionId);
    if (!session) return;
    // The take, the move and the new key commit together: a crash can't
    // leave inputs taken for a run that never left `hibernated`.
    let made: { taken: Taken; key: string } | undefined;
    try {
      made = this.deps.store.transaction(() => {
        const taken = this.take(session, run.taskId);
        if (!taken) return undefined;
        // Moved meanwhile: throw so the take rolls back.
        if (!this.deps.runs.move(run.id, 'hibernated', 'resuming', { reason: 'input arrived' })) {
          throw new ResumeRaced();
        }
        return { taken, key: this.deps.service.reissueWorkerKey(sessionId) };
      });
    } catch (error) {
      if (error instanceof ResumeRaced) return;
      throw error;
    }
    if (!made) return;
    this.showExpiry(run.id);
    const { taken, key } = made;
    // A review resumes in its checkout (#485), an edit in its worktree.
    const cwd = run.worktreePath ?? run.repoRoot;
    const live2 = this.newLive(run.id, task.id, sessionId, run.platform as WorkerPlatform, key, {
      mode: run.mode,
      project: task.targetProject,
      repoRoot: run.repoRoot,
      ...(run.worktreePath === null ? {} : { worktreePath: run.worktreePath }),
      ...(branch === undefined ? {} : { branch }),
    });
    live2.taken = taken;
    this.run(live2, task, cwd, key, {
      kind: 'resume',
      cliSessionId: this.deps.runs.cliSessionId(run.id),
      resend: this.deps.runs.needsResend(run.id),
    });
  }

  /**
   * Ends a `hibernated` run that must not resume: its key revoked, its task
   * failed if still held. An end that throws is rolled back, so the run
   * stays `hibernated` and its next wake (at the latest the tick's) tries
   * again; its key is revoked now, and a resume would issue a new one.
   */
  private endHibernated(
    run: WorkerRunRecord,
    to: 'canceled' | 'failed',
    reason: string,
    project?: string,
  ): void {
    const patch = {
      resumeTrigger: null,
      ...(to === 'failed' ? { lastError: reason } : {}),
      reason,
    };
    try {
      const ended = this.endWhole(run, to, patch, () => {
        if (to !== 'failed') return;
        const note = this.withUnfinished(run.sessionId, reason);
        this.deps.tasks.failForWorker(run.taskId, run.sessionId, note);
      });
      if (ended) {
        this.cancelApprovals(run.id, to);
        this.showExpiry(run.id);
        this.cleanupRunWorktree(run, to, project);
      }
    } catch (error) {
      this.deps.log('error', 'worker end failed', { runId: run.id, error: nameOf(error) });
      this.revokeLostKey(run.id, run.sessionId);
    }
  }

  /** A failure notice's reason, pointing to any answer of Nick's the worker never used (#306). */
  private withUnfinished(sessionId: string, reason: string): string {
    try {
      const note = this.deps.questions.unfinishedNote(sessionId);
      return note ? `${reason}; ${note}` : reason;
    } catch (error) {
      // The pointer is extra: the task must still fail.
      this.deps.log('error', 'worker answer check failed', { error: nameOf(error) });
      return reason;
    }
  }

  /**
   * Broker start (D-R): a run with a process belongs to the broker that
   * died, so it fails, `hibernating` ones too (the worker may outlive its
   * broker and still hold the CLI session). Its key is revoked, the inputs
   * its turn never finished with go back, and its task fails with the local
   * takeover command. `hibernated` runs stay. Call it once, before any
   * request or click, and only once this broker owns the port. The tick
   * tries again any run it couldn't fail.
   */
  reconcile(): { failed: number; kept: number } {
    // Only this broker's predecessors' runs: it has started none of its own yet.
    for (const run of this.deps.runs.active()) this.orphans.set(run.id, run.sessionId);
    const failed = this.failOrphans();
    this.trackCleanup(this.sweepCheckouts());
    return { failed, kept: this.deps.runs.hibernated().length };
  }

  /** Removes the review checkouts a crash left (#485), except those a run can still use. */
  private async sweepCheckouts(): Promise<void> {
    try {
      const unfailed = [...this.orphans.keys()].map((id) => this.deps.runs.get(id));
      const runs = [...unfailed, ...this.deps.runs.hibernated()];
      // After the ended runs' own removals, so no folder is deleted twice at once.
      await Promise.all(this.cleanups);
      await this.checkouts.sweep(runs.flatMap((run) => run?.worktreePath ?? []));
    } catch (error) {
      this.deps.log('warn', 'review checkout sweep failed', { error: nameOf(error) });
    }
  }

  /** Fails every orphan left; one that throws is rolled back, its key revoked, and kept to retry. */
  private failOrphans(): number {
    let failed = 0;
    for (const [runId, sessionId] of this.orphans) {
      try {
        const run = this.deps.runs.get(runId);
        if (run && LIVE_STATES.has(run.state) && this.failOrphan(run)) {
          failed++;
          if (run.mode === 'read_only') this.cleanupRunWorktree(run, 'failed');
        }
        this.orphans.delete(runId);
        this.showExpiry(runId);
      } catch (error) {
        this.deps.log('error', 'worker reconcile failed', { runId, error: nameOf(error) });
        this.revokeLostKey(runId, sessionId);
      }
    }
    return failed;
  }

  /**
   * Ends the runs whose end the store refused: it was rolled back, so every
   * step runs again. One that throws again is kept, its key revoked.
   */
  private endUnended(): void {
    for (const [runId, left] of this.unended) {
      try {
        const run = this.deps.runs.get(runId);
        const ended =
          run !== undefined &&
          LIVE_STATES.has(run.state) &&
          this.endWhole(run, left.to, left.patch, left.closeTask);
        this.unended.delete(runId);
        this.showExpiry(runId);
        if (ended && run) {
          this.cancelApprovals(runId, left.to);
          this.cleanupRunWorktree(run, left.to, left.project);
        }
      } catch (error) {
        this.deps.log('error', 'worker end failed', { runId, error: nameOf(error) });
        this.revokeLostKey(runId, left.sessionId);
      }
    }
  }

  /** A lost worker's key must not outlive it, even while its run can't be ended. */
  private revokeLostKey(runId: string, sessionId: string): void {
    try {
      this.revokeOnce(sessionId);
    } catch (error) {
      this.deps.log('error', 'worker key revoke failed', { runId, error: nameOf(error) });
    }
  }

  /** Revokes a session's key unless it has none left, so each key's revoke is audited once. */
  private revokeOnce(sessionId: string): void {
    if (this.deps.store.sessionKeyHash(sessionId) === undefined) return;
    this.deps.service.revokeKey(sessionId);
  }

  private failOrphan(run: WorkerRunRecord): boolean {
    const reason = 'broker restarted';
    const patch = { lastError: reason, resumeTrigger: null, reason };
    return this.endWhole(run, 'failed', patch, () => {
      this.deps.tasks.failForWorker(
        run.taskId,
        run.sessionId,
        `${this.withUnfinished(run.sessionId, 'The broker restarted while the worker was running')}. ` +
          (isCheckoutRun(run)
            ? 'Its temporary review checkout is gone, so ask for a new review.'
            : `Take it over locally: node scripts/resume-worker.ts ${run.taskId}`),
      );
    });
  }

  /**
   * The only way a worker's run ends by itself, in one transaction: moved,
   * its key revoked, the inputs its turn never finished with put back, its
   * task closed. Nothing looks at a final run again, so a step that throws
   * leaves the run as it was, to be ended again (#329). False when the run
   * moved meanwhile.
   */
  private endWhole(
    run: WorkerRunRecord,
    to: FinalState,
    patch: WorkerRunPatch,
    closeTask: () => void,
  ): boolean {
    const { store, runs, inbox, taskInbox } = this.deps;
    return store.transaction(() => {
      if (!runs.move(run.id, run.state, to, patch)) return false;
      this.revokeOnce(run.sessionId);
      const session = store.getSession(run.sessionId);
      if (session) {
        const { messageIds, questionIds } = store.deliveredVia(session.id, 'worker_resume');
        inbox.untakeIds(session, messageIds, questionIds, 'worker_resume');
        const pointers = taskInbox.deliveredVia(session.id, 'worker_resume');
        taskInbox.untakeIds(session, pointers, 'worker_resume');
      }
      closeTask();
      return true;
    });
  }

  /** Whether input waits for a hibernated run: it resumes with it as soon as the caps allow. */
  private hasInput(run: WorkerRunRecord): boolean {
    return (
      this.deps.store.countUndelivered(run.sessionId) > 0 ||
      this.deps.store.undeliveredOutcomes(run.sessionId).length > 0 ||
      this.deps.taskInbox.hasMessages(run.sessionId, run.taskId)
    );
  }

  /**
   * A hibernated run's 24 h passed: one DM to Nick for this wait, recorded
   * with it. None when input already waits (it's about to resume), or when
   * the task isn't the worker's any more.
   */
  private expire(run: WorkerRunRecord): void {
    this.deps.store.transaction(() => {
      if (this.deps.runs.expiryPost(run) !== undefined || this.hasInput(run)) return;
      const task = this.records.getTask(run.taskId);
      if (!heldBy(task, run.sessionId)) return;
      this.deps.runs.recordExpiryDm(run, this.deps.taskSlack.workerExpired(task, run));
    });
  }

  /** Redraws the expiry DM of a run's current wait, if it got one. A DM never fails a move. */
  private showExpiry(runId: string): void {
    try {
      const run = this.deps.runs.get(runId);
      const post = run && this.deps.runs.expiryPost(run);
      const task = run && this.records.getTask(run.taskId);
      if (!run || post === undefined || !task) return;
      const queued = run.state === 'hibernated' && this.hasInput(run);
      this.deps.taskSlack.showWorkerExpiry(post, task, run, queued);
    } catch (error) {
      this.deps.log('error', 'worker expiry DM failed', { runId, error: nameOf(error) });
    }
  }

  /**
   * A click on a hibernated worker's expiry DM (Task 8). Only Nick's counts
   * (T5), and only while the run still waits past the expiry the DM was
   * about (`wait`, from its button) with its task (`closed` otherwise: an
   * old DM never decides a later wait), checked in the transaction that acts. Resume
   * leaves the worker an input, so a resume the caps block, a retry or a
   * restart keeps it; Release ends the run and reopens the task to its pool;
   * Cancel ends both.
   */
  decideExpiry(
    runId: string,
    action: WorkerExpiryAction,
    userId: string,
    wait: string,
  ): WorkerExpiryOutcome {
    const { store, runs, service, taskSlack } = this.deps;
    if (userId !== this.deps.config.slack.userId) {
      const run = runs.get(runId);
      store.appendEvent({
        kind: 'inbound.dropped',
        sessionId: run?.sessionId ?? null,
        // The block ID comes from the clicker's payload: audit a real run or a cut string.
        data: {
          reason: 'not_human',
          user: userId.slice(0, 40),
          run: run?.id ?? runId.slice(0, 20),
          via: 'worker_button',
        },
      });
      return 'not_human';
    }
    const decided = store.transaction(() => {
      const run = runs.get(runId);
      const waits = run?.state === 'hibernated' && run.hibernateExpiresAt === wait;
      const post = waits ? runs.expiryPost(run) : undefined;
      const task = run && this.records.getTask(run.taskId);
      if (!run || post === undefined || !heldBy(task, run.sessionId)) return undefined;
      store.appendEvent({
        kind: 'worker.expiry_decided',
        platform: run.platform,
        sessionId: run.sessionId,
        data: { runId, taskId: task.id, action },
      });
      if (action === 'resume') {
        // One per DM, however often it's clicked; not a Slack message, so it gets no ✅.
        if (!this.hasInput(run)) {
          store.addToInbox({
            sessionId: run.sessionId,
            slackUser: userId,
            body: CARRY_ON_TEXT,
            slackChannelId: '',
            slackTs: `worker-expiry-${post}`,
          });
        }
        return { sessionId: run.sessionId, woken: [] };
      }
      const reason = action === 'release' ? 'released by Nick' : 'canceled by Nick';
      const ended = runs.move(runId, 'hibernated', 'canceled', { resumeTrigger: null, reason });
      service.revokeKey(run.sessionId);
      const woken = taskSlack.moveByNick(task, action === 'release' ? 'submitted' : 'canceled');
      // Can't happen inside this transaction; if it does, nothing changes.
      if (!ended || !woken) throw new Error('worker run changed while deciding its expiry');
      return { sessionId: run.sessionId, woken, run, project: task.targetProject };
    });
    if (!decided) {
      this.showExpiry(runId);
      return 'closed';
    }
    if (action !== 'resume') {
      for (const sessionId of decided.woken) this.deps.notifier.notify(sessionId);
      this.cancelApprovals(runId, 'canceled');
      this.showExpiry(runId);
      if (decided.run) this.cleanupRunWorktree(decided.run, 'canceled', decided.project);
      return action === 'release' ? 'released' : 'canceled';
    }
    try {
      this.wake(decided.sessionId);
    } catch (error) {
      // The input is stored: the tick tries again.
      this.deps.log('error', 'worker wake failed', { error: nameOf(error) });
    }
    const state = runs.get(runId)?.state;
    if (state === 'resuming') return 'resumed';
    if (state !== 'hibernated') return 'closed';
    this.showExpiry(runId);
    return 'resumed';
  }

  /**
   * Takes every pending input for a worker session, oldest first: question
   * outcomes and Nick's replies, and the messages on its task. Undefined
   * (and nothing marked) when there are none.
   */
  private take(session: SessionRecord, taskId: string): Taken | undefined {
    const { take, items } = this.deps.store.transaction(() => ({
      take: this.deps.inbox.take(session, 'worker_resume', undefined, { react: false }),
      items: this.deps.taskInbox.take(session, 'worker_resume', {
        task: taskId,
        messagesOnly: true,
      }).items,
    }));
    const timed: { at: string; input: WorkerInput }[] = [
      ...take.outcomes.map((q) => ({ at: q.closedAt ?? q.createdAt, input: outcomeInput(q) })),
      ...take.messages.map((m) => ({
        at: m.createdAt,
        input: { from: 'verified-human', kind: 'reply', text: m.body } as const,
      })),
      ...items.flatMap((item) => {
        const m = item.message;
        if (!m) return [];
        const input: WorkerInput =
          m.sender === 'human'
            ? { from: 'verified-human', kind: 'reply', text: m.body }
            : { from: 'agent', session: m.fromSession ?? 'unknown', text: m.body };
        return [{ at: m.createdAt, input }];
      }),
    ];
    if (timed.length === 0) return undefined;
    // A stable sort: ties keep the order above.
    timed.sort((a, b) => a.at.localeCompare(b.at));
    return { session, take, items, inputs: timed.map((t) => t.input) };
  }

  /** Puts a take back as undelivered: its turn failed, never started, or was canceled. */
  private untake(taken: Taken): void {
    this.deps.store.transaction(() => {
      this.deps.inbox.untake(taken.session, taken.take, 'worker_resume');
      this.deps.taskInbox.untakeIds(
        taken.session,
        taken.items.map((item) => item.id),
        'worker_resume',
      );
    });
  }

  /**
   * The live run's inputs reached the end of their turn: marked read for
   * good (D-R puts back only unconfirmed ones), then ✅ on Nick's replies.
   */
  private confirmTaken(live: LiveRun): void {
    const taken = live.taken;
    live.taken = undefined;
    if (!taken) return;
    this.deps.store.transaction(() => {
      this.deps.store.confirmWorkerResume(
        taken.take.messages.map((m) => m.id),
        taken.take.outcomes.map((q) => q.id),
      );
      this.deps.taskInbox.confirmWorkerResume(taken.items.map((item) => item.id));
    });
    this.deps.inbox.confirm(taken.take);
    this.deps.inbox.reactDelivered(this.deps.taskInbox.fullyDeliveredReplies(taken.items));
  }

  private untakeLive(live: LiveRun): void {
    const taken = live.taken;
    live.taken = undefined;
    if (taken) this.untake(taken);
  }

  /** Ends a task's live run as canceled: the turn canceled, the process closed, the key revoked. */
  async cancelForTask(taskId: string, reason: string): Promise<void> {
    for (const live of [...this.live.values()]) {
      if (live.taskId === taskId) await this.finish(live, 'canceled', reason, true);
    }
  }

  /**
   * Fails what `reconcile` couldn't, ends what `end` couldn't, cancels a live run whose task was
   * canceled (by Nick or its creator) or taken back meanwhile (a review past
   * its deadline, #315), DMs Nick once about each `hibernated` run past its expiry
   * (Task 8), and wakes every `hibernated` run: a resume a cap blocked, or
   * a canceled task's run, is handled here (D-M, Task 7a).
   */
  tick(): void {
    this.failOrphans();
    this.endUnended();
    for (const live of [...this.live.values()]) {
      if (live.finishing) continue;
      const lost = lostTask(this.records.getTask(live.taskId), live.sessionId);
      if (!lost) continue;
      this.finish(live, 'canceled', lost, true).catch((error: unknown) => {
        this.deps.log('error', 'worker cancel failed', { runId: live.runId, error: nameOf(error) });
      });
    }
    for (const run of this.deps.runs.hibernatedDue(this.deps.now())) {
      try {
        this.expire(run);
      } catch (error) {
        this.deps.log('error', 'worker expiry failed', { runId: run.id, error: nameOf(error) });
      }
    }
    for (const run of this.deps.runs.hibernated()) this.onWake(run.sessionId);
  }

  /**
   * Broker shutdown: every live run fails as `broker stopped`, and this
   * resolves only once every process is closed, a teardown already under
   * way included.
   */
  async stopAll(): Promise<void> {
    this.stopping = true;
    this.unsubscribe();
    await Promise.all(
      [...this.live.values()].map((live) => this.finish(live, 'failed', 'broker stopped', false)),
    );
    await Promise.all([...this.cleanups]);
  }

  private worktrees(): WorktreeManager {
    return this.deps.worktreeManager ?? DEFAULT_WORKTREE_MANAGER;
  }
  private locks(): WorktreeLockStore {
    return this.deps.worktreeLocks ?? this.deps.store;
  }
  private isEditAllowed(platform: Platform): boolean {
    if (!this.deps.workerApprovals || !isVerifiedWorker(platform)) return false;
    return (this.deps.verifiedEditPlatforms ?? VERIFIED_EDIT_PLATFORMS).includes(platform);
  }
  private worktreeSlot(project: string, taskId: string): string | undefined {
    try {
      const resolve = this.deps.realpath ?? ((p: string) => realpathSync.native(p));
      return this.worktrees().resolvePath(
        resolveDataDirPrefix(this.deps.config.dataDir, resolve),
        project,
        taskId,
      );
    } catch {
      return undefined;
    }
  }
  private editRefusal(
    task: TaskRecord,
    approval: 'pending' | 'approved',
  ): EditSpawnRefusal | undefined {
    if (this.stopping || !this.deps.workerApprovals) return 'unavailable';
    const allowed = this.deps.verifiedEditPlatforms ?? VERIFIED_EDIT_PLATFORMS;
    if (!isVerifiedWorker(task.targetPlatform) || !allowed.includes(task.targetPlatform)) {
      return 'not_verified';
    }
    if (task.kind === 'review') return 'read_only_only';
    const base = this.refusal(task, approval);
    if (base) return base;
    if (approval === 'pending' && task.approvalExpiresAt <= this.deps.now().toISOString()) {
      return 'not_pending';
    }
    const worktreePath = this.worktreeSlot(task.targetProject, task.id);
    if (!worktreePath) return 'unavailable';
    return this.locks().getActiveWorktreeLock(worktreePath) ? 'worktree_locked' : undefined;
  }

  private refusal(task: TaskRecord, approval: 'pending' | 'approved'): SpawnRefusal | undefined {
    if (!isVerifiedWorker(task.targetPlatform)) return 'not_verified';
    if (task.targetSession !== null) return 'not_pool';
    const repo = this.deps.repos.forProject(task.targetProject);
    if (!repo) return 'no_repo';
    if (task.approval !== approval || task.state !== 'submitted' || task.holder !== null) {
      return 'not_pending';
    }
    return this.capRefusal(repo.root);
  }

  /** The cap (D-M) a new process start in `repoRoot` would break, if any. */
  private capRefusal(repoRoot: string): SpawnRefusal | undefined {
    const active = this.deps.runs.active();
    const root = repoRoot.toLowerCase();
    const inRepo = active.filter((run) => run.repoRoot.toLowerCase() === root).length;
    if (inRepo >= WORKER_CAPS.perRepo) return 'repo_busy';
    if (active.length >= WORKER_CAPS.global) return 'global_cap';
    if (this.startsThisHour() >= WORKER_CAPS.startsPerHour) return 'hourly_cap';
    return undefined;
  }

  /** Process starts in the last hour: spawns (`worker.starting`) and resumes (`worker.resuming`). */
  private startsThisHour(): number {
    const since = new Date(this.deps.now().getTime() - HOUR_MS);
    return ['worker.starting', 'worker.resuming'].reduce(
      (sum, kind) => sum + this.deps.store.countEvents({ kind, since }),
      0,
    );
  }

  /**
   * Starts the adapter and runs the first turn; whatever ends it goes
   * through `finish`. After every await it checks that nothing ended the
   * run meanwhile, and that the task wasn't canceled before the tick saw it.
   */
  private async drive(
    live: LiveRun,
    task: TaskRecord,
    platform: WorkerPlatform,
    cwd: string,
    key: string,
    opening: Opening,
  ): Promise<void> {
    // `spawn` may run inside the click's transaction: by the first await it
    // has committed or rolled back. A rolled-back run never starts.
    await Promise.resolve();
    if (live.finishing) return;
    const from = opening.kind === 'spawn' ? 'starting' : 'resuming';
    let input = opening.kind === 'spawn' ? opening.input : undefined;
    if (this.deps.runs.get(live.runId)?.state !== from) return this.abandon(live);
    let adapter: CliWorkerAdapter;
    try {
      const ownToken = this.deps.config.tokens[platform];
      if (!ownToken) throw new WorkerFailure('refused', `No bus token for ${platform}.`);
      if (opening.kind === 'resume' && opening.cliSessionId === undefined) {
        throw new WorkerFailure('refused', 'No CLI session to resume.');
      }
      // The folder must still resolve to the allowlisted root (D-I): a
      // junction swapped since broker start is refused.
      const resolve = this.deps.realpath ?? ((p: string) => realpathSync.native(p));
      if (resolve(live.repoRoot).toLowerCase() !== live.repoRoot.toLowerCase()) {
        throw new WorkerFailure('refused', 'The worker repo no longer resolves to its root.');
      }
      let startCwd = cwd;
      let onPermission:
        ((req: WorkerPermissionRequest) => Promise<'allow_once' | 'reject_once'>) | undefined;
      if (live.mode === 'workspace_edit') {
        if (!this.isEditAllowed(platform) || !live.worktreePath) {
          throw new WorkerFailure('refused', 'Edit worker prerequisites are unavailable.');
        }
        const activeLock = this.locks().getActiveWorktreeLock(live.worktreePath);
        if (activeLock?.workerRunId !== live.runId) {
          throw new WorkerFailure('refused', 'The worker worktree lock is no longer held.');
        }
        const wt = await this.worktrees().ensure({
          dataDir: this.deps.config.dataDir,
          repoRoot: live.repoRoot,
          project: live.project,
          taskId: task.id,
          ...(live.branch ? { branch: live.branch } : {}),
        });
        if (!samePath(wt.path, live.worktreePath)) {
          throw new WorkerFailure('refused', 'The worker worktree path does not match its lock.');
        }
        if (this.stopped(live)) return;
        startCwd = wt.path;
        onPermission = (req) => this.handleEditPermission(live, wt.path, req);
      } else if (live.worktreePath) {
        if (opening.kind === 'resume') {
          // Never in the allowlisted folder instead: its files are another commit's.
          if (!(await this.checkouts.exists(live.worktreePath))) {
            throw new ReviewFilesError('the review checkout is gone');
          }
        } else {
          input ??= await this.reviewInput(task, live.worktreePath);
          if (!input) throw new ReviewFilesError('the review files could not be supplied');
        }
        if (this.stopped(live)) return await this.dropCheckout(live);
      }
      adapter = await this.deps.factory(platform);
      live.adapter = adapter;
      if (this.stopped(live)) return await this.close(live);
      const { sessionId, model } = await adapter.start({
        cwd: startCwd,
        mode: live.mode,
        ...(onPermission ? { onPermission } : {}),
        mcpServers: [
          agentBusMcpServer(platform, ownToken, this.deps.bridgeEntry, this.deps.port, {
            session: live.sessionId,
            key,
          }),
        ],
        ...(task.model === undefined ? {} : { model: task.model }),
        ...(task.effort === undefined ? {} : { effort: task.effort }),
        ...(opening.kind === 'resume' ? { resumeSessionId: opening.cliSessionId } : {}),
        ownToken,
        secrets: [...brokerSecrets(this.deps.config), key],
      });
      if (this.stopped(live)) return;
      if (opening.kind === 'spawn') this.deps.runs.setCliSessionId(live.runId, sessionId);
      live.secrets.push(sessionId);
      live.model = model;
      this.deps.tasks.recordWorkerModel(task.id, live.sessionId, model);
      // A resume answers what the worker asked: its task is `working` again (D-O).
      if (opening.kind === 'resume') this.deps.tasks.resumeForWorker(task.id, live.sessionId);
      const patch = opening.kind === 'resume' ? { resumeTrigger: null, reason: 'resumed' } : {};
      if (!this.deps.runs.move(live.runId, from, 'running', patch)) return this.abandon(live);
    } catch (error) {
      if (!this.stopped(live)) {
        const reason = startFailureReason(error);
        if (opening.kind === 'resume') {
          const skipRetry =
            error instanceof ReviewFilesError ||
            (error instanceof WorkerFailure &&
              error.reason === 'refused' &&
              error.refusal !== undefined);
          await this.failResume(live, 'resuming', reason, skipRetry);
        } else {
          await this.finish(live, 'failed', reason);
        }
      }
      return;
    }
    const onUpdate = (update: WorkerUpdate) => this.onUpdate(live, update);
    let turn = (): Promise<WorkerTurnResult> =>
      opening.kind === 'resume'
        ? adapter.resume(
            live.taken?.inputs ?? [],
            onUpdate,
            opening.resend ? { resend: true } : undefined,
          )
        : adapter.prompt(
            {
              taskId: task.id,
              fromSession: task.createdBy,
              title: task.title,
              ...workerBrief(task, input),
            },
            onUpdate,
          );
    try {
      for (;;) {
        live.turns++;
        const result = await turn();
        if (this.stopped(live)) return;
        if (result.stopReason !== 'end_turn') {
          return await this.finish(live, 'failed', `worker stopped: ${result.stopReason}`);
        }
        this.confirmTaken(live);
        const state = this.records.getTask(task.id)?.state;
        const asked = this.deps.runs.get(live.runId)?.state === 'hibernating';
        if (asked && (state === 'working' || state === 'input-required')) {
          return await this.sleep(live);
        }
        if (state === 'input-required') {
          return await this.finish(live, 'failed', 'worker ended its turn without a result');
        }
        // Input that came during the turn, or that one take couldn't hold,
        // gets one more turn in this stretch before the run ends (D-Q).
        const queued = state === 'working' ? this.takeQueued(live) : undefined;
        if (queued) {
          turn = () => adapter.resume(queued, onUpdate);
          continue;
        }
        if (state === 'working') {
          const recorded = workerResult(result.text, result.truncated);
          if ([result.text, ...recorded.links].some((text) => sensitive(text, live.secrets))) {
            return await this.finish(live, 'failed', 'worker result contained sensitive data');
          }
          if (task.autoApproved) {
            const review = await this.postedReview(task);
            if (this.stopped(live)) return;
            if ('missing' in review) return await this.finish(live, 'failed', review.missing);
            // The review that counted, not the worker's word for it (#321).
            live.result = { text: `Review posted: ${review.url}`, links: [review.url] };
          } else {
            live.result = recorded;
          }
        }
        return await this.finish(live, 'completed', 'turn ended');
      }
    } catch (error) {
      if (!this.stopped(live)) {
        const reason = `worker failed: ${reasonOf(error)}`;
        if (opening.kind === 'resume' && live.turns === 1) {
          await this.failResume(live, 'running', reason, false);
        } else {
          await this.finish(live, 'failed', reason);
        }
      }
    }
  }

  /** The review of a worker that ended its turn (#315), or why there is none. */
  private async postedReview(task: TaskRecord): Promise<{ url: string } | { missing: string }> {
    try {
      const url = await this.deps.reviews?.postedUrl(task);
      return url === undefined ? { missing: 'worker posted no review' } : { url };
    } catch (error) {
      this.deps.log('warn', 'could not check a review', { taskId: task.id, error: nameOf(error) });
      return { missing: 'could not check GitHub for the review' };
    }
  }

  /**
   * The turn ended after the worker asked (D-P): close the process, then
   * `hibernating → hibernated` until the answer or the 24 h expiry. The key
   * stays for the resume. A CLI whose exit wasn't seen may still hold the
   * session, so its run fails instead.
   */
  private sleep(live: LiveRun): Promise<void> {
    this.abortPermissions(live, 'hibernated');
    live.finishing ??= this.hibernateClosed(live).finally(() => {
      this.live.delete(live.runId);
      // Input that came meanwhile resumes it now (Review Focus 1); none, and nothing happens.
      this.onWake(live.sessionId);
    });
    return live.finishing;
  }

  /** Input still pending once a turn ends (D-Q): taken for one more turn, or undefined. */
  private takeQueued(live: LiveRun): WorkerInput[] | undefined {
    const session = this.deps.store.getSession(live.sessionId);
    const taken = session && this.take(session, live.taskId);
    if (!taken) return undefined;
    live.taken = taken;
    return taken.inputs;
  }

  private async closeForExit(live: LiveRun): Promise<number | null> {
    const exit = (live.adapter?.close() ?? Promise.resolve({ code: null })).then(
      ({ code }) => code,
      (error: unknown) => {
        this.deps.log('warn', 'worker close failed', { runId: live.runId, error: nameOf(error) });
        return null;
      },
    );
    live.closed = exit.then(() => undefined);
    return exit;
  }

  private async hibernateClosed(live: LiveRun): Promise<void> {
    const code = await this.closeForExit(live);
    if (code === null) return this.end(live, 'failed', 'worker close failed', false);
    const now = this.deps.now();
    try {
      // A cancel that came during the close ends the run, key and all.
      const lost = lostTask(this.records.getTask(live.taskId), live.sessionId);
      if (lost) return await this.end(live, 'canceled', lost, false);
      const moved = this.deps.runs.move(live.runId, 'hibernating', 'hibernated', {
        hibernatedAt: now,
        hibernateExpiresAt: new Date(now.getTime() + WORKER_CAPS.hibernateTtlMs),
        ...(code === 0 ? {} : { lastError: String(code) }),
        reason: 'turn ended',
      });
      if (moved) return;
    } catch (error) {
      this.deps.log('error', 'worker move failed', { runId: live.runId, error: nameOf(error) });
    }
    await this.end(live, 'failed', 'worker hibernation failed', false);
  }

  private onUpdate(live: LiveRun, update: WorkerUpdate): void {
    if (live.finishing) return;
    if (update.kind === 'usage') {
      live.usage = { used: update.used, size: update.size };
      return;
    }
    if (update.kind !== 'denied' && (update.kind !== 'tool' || update.status !== 'completed'))
      return;
    const now = this.deps.now().getTime();
    if (live.milestoneAt !== undefined && now - live.milestoneAt < WORKER_MILESTONES.minGapMs)
      return;
    if (sensitive(update.title, live.secrets)) return;
    const task = this.records.getTask(live.taskId);
    if (task?.state !== 'working' || task.holder !== live.sessionId) return;
    live.milestoneAt = now;
    const prefix = update.kind === 'denied' ? ':no_entry: denied:' : ':gear:';
    this.deps.taskSlack.workerLine(task, prefix + agentText(update.title, 80));
  }

  /**
   * True when the run's own turn must stop here: something already ends
   * it, or its task was canceled or taken back (which this starts ending as canceled).
   */
  private stopped(live: LiveRun): boolean {
    if (live.finishing) return true;
    let lost: string | undefined;
    try {
      lost = lostTask(this.records.getTask(live.taskId), live.sessionId);
    } catch (error) {
      // Fail closed: a task that can't be read ends the run.
      this.deps.log('error', 'worker task read failed', {
        runId: live.runId,
        error: nameOf(error),
      });
      void this.finish(live, 'failed', 'worker failed: store error');
      return true;
    }
    if (!lost) return false;
    void this.finish(live, 'canceled', lost, true);
    return true;
  }

  /** Drops a run the store no longer has in `starting` (its spawn rolled back): closed, forgotten. */
  private abandon(live: LiveRun): Promise<void> {
    this.abortPermissions(live, 'abandoned');
    this.guard(live, 'input untake', () => this.untakeLive(live));
    live.finishing ??= this.close(live)
      .then(async () => {
        // A run that hibernates again still needs its checkout.
        if (!this.deps.runs.get(live.runId) || this.hasEnded(live.sessionId)) {
          await this.dropCheckout(live);
        }
      })
      .finally(() => this.live.delete(live.runId));
    return live.finishing;
  }

  /**
   * A failed resume start or first turn (Task 7b): skips retries on a typed
   * refusal kind (D-T) leaving `resume_attempts` unchanged; otherwise retries
   * up to `WORKER_CAPS.maxResumeAttempts` on subsequent ticks.
   */
  private async failResume(
    live: LiveRun,
    from: 'resuming' | 'running',
    reason: string,
    skipRetry: boolean,
  ): Promise<void> {
    let current;
    try {
      current = this.deps.runs.get(live.runId);
    } catch (error) {
      this.deps.log('error', 'worker read failed', { runId: live.runId, error: nameOf(error) });
      await this.finish(live, 'failed', 'worker failed: store error', false, {
        resumeFailed: true,
      });
      return;
    }
    if (current?.state !== from) {
      await this.finish(live, 'failed', reason, false, {
        resumeFailed: current?.state === 'hibernating',
      });
      return;
    }
    if (skipRetry) {
      await this.finish(live, 'failed', reason, false, { resumeFailed: true });
      return;
    }
    const nextAttempts = current.resumeAttempts + 1;
    if (current.resumeAttempts < WORKER_CAPS.maxResumeAttempts) {
      await this.retryResume(live, from, reason, nextAttempts, current.hibernateExpiresAt);
      return;
    }
    await this.finish(live, 'failed', reason, false, {
      resumeFailed: true,
      resumeAttempts: nextAttempts,
    });
  }

  /** Closes the failed resume's process, then returns to `hibernated` for the next tick's retry. */
  private retryResume(
    live: LiveRun,
    from: 'resuming' | 'running',
    reason: string,
    nextAttempts: number,
    hibernateExpiresAt: string | null,
  ): Promise<void> {
    this.abortPermissions(live, 'retry');
    live.finishing ??= this.retryAndClose(
      live,
      from,
      reason,
      nextAttempts,
      hibernateExpiresAt,
    ).finally(() => this.live.delete(live.runId));
    return live.finishing;
  }

  private async retryAndClose(
    live: LiveRun,
    from: 'resuming' | 'running',
    reason: string,
    nextAttempts: number,
    hibernateExpiresAt: string | null,
  ): Promise<void> {
    const code = live.adapter ? await this.closeForExit(live) : 0;
    // An unseen exit may still hold the CLI session: fail instead of retrying concurrently.
    if (code === null) {
      return this.end(live, 'failed', 'worker close failed', false, {
        resumeFailed: true,
        resumeAttempts: nextAttempts,
      });
    }
    try {
      const task = this.records.getTask(live.taskId);
      if (task?.state === 'canceled') {
        return await this.end(live, 'canceled', 'task canceled', false);
      }
      // A worker that closed or released its task before crashing must not
      // strand the run in `hibernated` where `wake()` would ignore it.
      if (!heldBy(task, live.sessionId)) {
        return await this.end(live, 'failed', reason, false);
      }
    } catch (error) {
      this.deps.log('error', 'worker task read failed', {
        runId: live.runId,
        error: nameOf(error),
      });
      return this.end(live, 'failed', 'worker failed: store error', false, {
        resumeFailed: true,
        resumeAttempts: nextAttempts,
      });
    }
    const expiresAt = hibernateExpiresAt
      ? new Date(hibernateExpiresAt)
      : new Date(this.deps.now().getTime() + WORKER_CAPS.hibernateTtlMs);
    let moved = false;
    try {
      moved = this.deps.store.transaction(() => {
        const after = this.deps.runs.move(live.runId, from, 'hibernated', {
          resumeAttempts: nextAttempts,
          lastError: reason,
          hibernateExpiresAt: expiresAt,
          reason,
        });
        if (!after) return false;
        if (live.taken) this.untake(live.taken);
        this.deps.service.revokeKey(live.sessionId);
        return true;
      });
    } catch (error) {
      this.deps.log('error', 'worker retry failed', { runId: live.runId, error: nameOf(error) });
    }
    if (moved) {
      live.taken = undefined;
      this.showExpiry(live.runId);
      return;
    }
    await this.end(live, 'failed', 'worker hibernation failed', false, {
      resumeFailed: true,
      resumeAttempts: nextAttempts,
    });
  }

  /**
   * Ends a run once (D-O); a second caller gets the same promise. `reason`
   * is a broker label, never adapter or worker text.
   */
  private finish(
    live: LiveRun,
    to: FinalState,
    reason: string,
    cancelTurn = false,
    opts: EndOptions = {},
  ): Promise<void> {
    live.finishing ??= this.end(live, to, reason, cancelTurn, opts).finally(() =>
      this.live.delete(live.runId),
    );
    return live.finishing;
  }

  /**
   * Ends the run whole (`endWhole`), records its usage, then cancels the
   * turn (when asked and running) and closes the process. If the store
   * refuses the end, the key is revoked on its own, the process still
   * closes, and the tick ends the run.
   */
  private async end(
    live: LiveRun,
    to: FinalState,
    reason: string,
    cancelTurn: boolean,
    opts: EndOptions = {},
  ): Promise<void> {
    this.abortPermissions(live, to);
    // Only a task the worker still holds, so doing it again changes nothing.
    const closeTask = () => {
      if (to === 'completed') {
        if (live.result)
          this.deps.tasks.completeForWorker(live.taskId, live.sessionId, live.result);
        return;
      }
      const notice = to === 'failed' ? this.withUnfinished(live.sessionId, reason) : reason;
      const failed = this.deps.tasks.failForWorker(live.taskId, live.sessionId, notice);
      if (!opts.resumeFailed || !failed) return;
      // Not guarded: a notice saved in part must undo the end, so the tick sends it whole.
      this.deps.taskSlack.resumeFailed(failed, notice);
    };
    const { from, owned } = this.tryEnd(live, {
      to,
      patch: {
        ...(to === 'failed' ? { lastError: reason } : {}),
        ...(opts.resumeAttempts === undefined ? {} : { resumeAttempts: opts.resumeAttempts }),
        // A worker that finished after asking waits for nothing now.
        resumeTrigger: null,
        reason,
      },
      closeTask,
      sessionId: live.sessionId,
      project: live.project,
    });
    if (owned) {
      this.guard(live, 'usage audit', () => {
        this.deps.store.appendEvent({
          kind: 'worker.usage',
          platform: live.platform,
          data: {
            runId: live.runId,
            taskId: live.taskId,
            platform: live.platform,
            turns: live.turns,
            used: live.usage?.used ?? null,
            size: live.usage?.size ?? null,
            durationMs: Math.max(0, this.deps.now().getTime() - live.startedAt),
          },
        });
      });
    }
    // A resume that ended badly mustn't leave its expiry DM saying it resumed.
    if (to !== 'completed') this.showExpiry(live.runId);
    if (to === 'failed') this.deps.log('warn', 'worker run failed', { runId: live.runId, reason });
    // An unreadable state may be running: cancel its turn too (fail closed).
    if (cancelTurn && from !== 'starting' && from !== 'resuming' && live.adapter) {
      await live.adapter.cancel().catch((error: unknown) => {
        this.deps.log('warn', 'worker cancel failed', { runId: live.runId, error: nameOf(error) });
      });
    }
    await this.close(live);
    if (!this.unended.has(live.runId)) await this.dropCheckout(live);
    if (
      owned &&
      !this.unended.has(live.runId) &&
      live.mode === 'workspace_edit' &&
      live.worktreePath
    ) {
      await this.cleanupWorktree(
        live.runId,
        live.taskId,
        live.project,
        live.repoRoot,
        live.worktreePath,
        to,
      );
    }
  }

  private async handleEditPermission(
    live: LiveRun,
    worktreeRoot: string,
    req: WorkerPermissionRequest,
  ): Promise<'allow_once' | 'reject_once'> {
    const gate = this.deps.workerApprovals;
    if (!gate || live.finishing) return 'reject_once';
    const tier = classifyAcpApproval(live.platform, req.toolCall, {
      worktreeRoot,
      ...(this.deps.realpath ? { realpath: this.deps.realpath } : {}),
    });
    const { toolName, summary } = describePermission(req.toolCall);
    const controller = new AbortController();
    live.permissionAborts.add(controller);
    try {
      const decision = await gate.request({
        workerRunId: live.runId,
        taskId: live.taskId,
        sessionId: live.sessionId,
        platform: live.platform,
        toolName,
        summary,
        tier,
        worktreePath: worktreeRoot,
        signal: controller.signal,
        secrets: live.secrets,
      });
      return !live.finishing && decision.outcome === 'allow_once' ? 'allow_once' : 'reject_once';
    } catch (error) {
      this.deps.log('warn', 'worker permission gate failed', {
        runId: live.runId,
        error: nameOf(error),
      });
      return 'reject_once';
    } finally {
      live.permissionAborts.delete(controller);
    }
  }
  private abortPermissions(live: LiveRun, reason: string): void {
    for (const controller of live.permissionAborts) controller.abort();
    live.permissionAborts.clear();
    this.cancelApprovals(live.runId, reason);
  }
  private cancelApprovals(runId: string, reason: string): void {
    try {
      this.deps.workerApprovals?.cancelForRun(runId, reason);
    } catch (error) {
      this.deps.log('warn', 'worker approval cancel failed', { runId, error: nameOf(error) });
    }
  }
  /** Removes a review worker's checkout (#485) once nothing runs in it. */
  private async dropCheckout(live: LiveRun): Promise<void> {
    if (live.mode !== 'read_only' || !live.worktreePath) return;
    await this.removeCheckout(live.taskId, live.worktreePath);
  }
  private trackCleanup(promise: Promise<void>): void {
    this.cleanups.add(promise);
    void promise.finally(() => this.cleanups.delete(promise));
  }
  private cleanupRunWorktree(
    run: Pick<WorkerRunRecord, 'id' | 'taskId' | 'mode' | 'repoRoot' | 'worktreePath'>,
    outcome: FinalState,
    project?: string | null,
  ): void {
    if (!run.worktreePath) return;
    if (run.mode === 'read_only') {
      this.trackCleanup(this.removeCheckout(run.taskId, run.worktreePath));
      return;
    }
    const targetProject = project ?? this.records.getTask(run.taskId)?.targetProject;
    if (!targetProject) return;
    this.trackCleanup(
      this.cleanupWorktree(
        run.id,
        run.taskId,
        targetProject,
        run.repoRoot,
        run.worktreePath,
        outcome,
      ),
    );
  }
  private async cleanupWorktree(
    runId: string,
    taskId: string,
    project: string,
    repoRoot: string,
    worktreePath: string,
    outcome: FinalState,
  ): Promise<void> {
    const audit = (kind: string, reason: string): void => {
      this.deps.store.appendEvent({ kind, data: { runId, taskId, outcome, reason } });
    };
    try {
      const removed = await this.worktrees().remove({
        dataDir: this.deps.config.dataDir,
        repoRoot,
        project,
        taskId,
        force: false,
      });
      if (removed.removed || removed.reason === 'missing') {
        this.locks().releaseWorktreeLock(worktreePath, runId);
        return audit('worker.worktree_removed', removed.reason);
      }
      audit('worker.worktree_preserved', 'dirty');
      const task = this.records.getTask(taskId);
      if (task) {
        this.deps.taskSlack.workerLine(
          task,
          formatWorkerTakeoverNotice(taskId, removed.path, 'dirty worktree preserved'),
        );
      }
    } catch (error) {
      this.deps.log('warn', 'worker worktree cleanup failed', { runId, error: nameOf(error) });
      try {
        audit('worker.worktree_preserved', 'error');
      } catch {
        // Store may already be closed during teardown.
      }
    }
  }

  /**
   * The first try at ending a live run, kept for the tick if it throws.
   * `from` is undefined when the run's state can't be read. `owned` is false
   * when the run isn't this broker's to end: already final, or gone.
   */
  private tryEnd(live: LiveRun, left: Unended): { from?: WorkerRunState; owned: boolean } {
    let from: WorkerRunState | undefined;
    let owned = true;
    try {
      const run = this.readTwice(live.runId);
      from = run?.state;
      owned =
        run !== undefined &&
        LIVE_STATES.has(run.state) &&
        this.endWhole(run, left.to, left.patch, left.closeTask);
    } catch (error) {
      this.unended.set(live.runId, left);
      this.deps.log('error', 'worker end failed', { runId: live.runId, error: nameOf(error) });
      this.revokeLostKey(live.runId, live.sessionId);
    }
    // The end put the worker's inputs back, or its retry will.
    if (owned) live.taken = undefined;
    else this.guard(live, 'input untake', () => this.untakeLive(live));
    return { from, owned };
  }

  /** A read may fail only once: a second try saves a dead run from holding a cap slot (D-M). */
  private readTwice(runId: string): WorkerRunRecord | undefined {
    try {
      return this.deps.runs.get(runId);
    } catch (error) {
      this.deps.log('error', 'worker read failed', { runId, error: nameOf(error) });
      return this.deps.runs.get(runId);
    }
  }

  /** Runs one teardown step, logging (by error name only) instead of throwing. */
  private guard(live: LiveRun, step: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      this.deps.log('error', `worker ${step} failed`, { runId: live.runId, error: nameOf(error) });
    }
  }

  /** Closes the run's process once it has one (stdin, grace, then the tree). */
  private async close(live: LiveRun): Promise<void> {
    const adapter = live.adapter;
    if (!adapter) return;
    live.closed ??= adapter.close().then(
      () => undefined,
      (error: unknown) => {
        this.deps.log('warn', 'worker close failed', { runId: live.runId, error: nameOf(error) });
      },
    );
    await live.closed;
  }
}

/** Thrown inside the resume transaction when the run moved meanwhile, so its take rolls back. */
class ResumeRaced extends Error {}

/** A review without the files of its commit, so it can't start or go on (#485). */
class ReviewFilesError extends Error {}

const LOCAL_FILES_NOTE =
  'The files on disk are the local folder as it is now, perhaps at another commit than the pull ' +
  "request's: say so in your review, and never present them as the pull request's files.";

/** The first prompt's brief, and a review's material and rules. */
function workerBrief(
  task: TaskRecord,
  input: ReviewInput | undefined,
): Pick<WorkerBrief, 'brief' | 'material' | 'rules'> {
  if (!task.review) return { brief: task.brief };
  // Only without a GitHub App: the files may be another commit's, so the review must say so.
  if (!input) return { brief: `${task.brief}\n\n${LOCAL_FILES_NOTE}` };
  const brief = buildWorkerReviewBrief(task.review, task.autoApproved);
  return { brief, material: input.text, rules: input.rules };
}

/** Extra options for a final resume failure (Task 7b). */
interface EndOptions {
  resumeFailed?: boolean;
  resumeAttempts?: number;
}

/** How a stretch opens: a fresh spawn, or a resume of the stored CLI session (Task 7a). */
type Opening =
  | { kind: 'spawn'; input: ReviewInput | undefined }
  | { kind: 'resume'; cliSessionId: string | undefined; resend: boolean };

type FinalState = Extract<WorkerRunState, 'completed' | 'failed' | 'canceled'>;

/** How a run ends, kept while the store refuses it (#306, #329). */
interface Unended {
  to: FinalState;
  patch: WorkerRunPatch;
  closeTask: () => void;
  sessionId: string;
  project: string;
}

/** Run states with a process (or one being made) in this broker. */
const LIVE_STATES: ReadonlySet<WorkerRunState> = new Set([
  'starting',
  'running',
  'hibernating',
  'resuming',
]);

/** A closed question as a resume input (D-K): Nick's answer, or its expiry with the question. */
function outcomeInput(q: QuestionRecord): WorkerInput {
  return q.state === 'answered'
    ? { from: 'verified-human', kind: 'answer', text: q.answer ?? '' }
    : { from: 'verified-human', kind: 'expired', text: q.text };
}

/** Whether the worker's session still holds the task, so its run may go on. */
function heldBy(task: TaskRecord | undefined, sessionId: string): task is TaskRecord {
  return (
    task?.holder === sessionId && (task.state === 'working' || task.state === 'input-required')
  );
}

/**
 * Why a run must stop, if its task is no longer its to work on: canceled, or
 * taken back (nobody or someone else holds it). A task the worker closed
 * itself keeps its holder.
 */
function lostTask(task: TaskRecord | undefined, sessionId: string): string | undefined {
  if (task?.state === 'canceled') return 'task canceled';
  return task && task.holder !== sessionId ? 'task taken back' : undefined;
}

/** A failure's reason word, never its message (which may name paths or settings, D-T). */
function reasonOf(error: unknown): string {
  return error instanceof WorkerFailure ? error.reason : 'error';
}

function startFailureReason(error: unknown): string {
  if (error instanceof ReviewFilesError) return error.message;
  if (error instanceof WorkerExecutableError) {
    return `worker executable unavailable${error.code === undefined ? '' : ` (${error.code})`}`;
  }
  if (!(error instanceof WorkerFailure) || error.reason !== 'refused') {
    return `worker start failed: ${reasonOf(error)}`;
  }
  if (error.refusal === 'policy_present') return 'managed policy present';
  if (error.refusal === 'policy_unreadable') return 'managed policy unreadable';
  return 'worker start refused';
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function samePath(a: string, b: string): boolean {
  return WINDOWS_DRIVE.test(a) || process.platform === 'win32'
    ? a.toLowerCase() === b.toLowerCase()
    : a === b;
}

function describePermission(toolCall: unknown): { toolName: string; summary: string } {
  if (!isRecord(toolCall)) return { toolName: 'unknown_tool', summary: 'unknown_tool' };
  const toolName =
    typeof toolCall.name === 'string' && toolCall.name.length > 0 ? toolCall.name : 'unknown_tool';
  const raw = isRecord(toolCall.rawInput) ? toolCall.rawInput : undefined;
  if (!raw) return { toolName, summary: toolName };
  if (Object.hasOwn(raw, 'file_path')) {
    return {
      toolName,
      summary:
        typeof raw.file_path === 'string' && raw.file_path.length > 0 ? raw.file_path : toolName,
    };
  }
  if (toolName === 'Write' && typeof raw.path === 'string' && raw.path.length > 0) {
    return { toolName, summary: raw.path };
  }
  if (typeof raw.command === 'string' && raw.command.length > 0) {
    return { toolName, summary: raw.command };
  }
  return { toolName, summary: toolName };
}

/**
 * Whether worker text holds a secret or the CLI session ID. In any case: a
 * UUID in capitals still names the session.
 */
function sensitive(text: string, secrets: readonly string[]): boolean {
  const lower = text.toLowerCase();
  return (
    holdsSecret(text) ||
    secrets.some((secret) => secret !== '' && lower.includes(secret.toLowerCase()))
  );
}

/** Apply the worker's D-O result bounds without changing the attended-task limits. */
function workerResult(text: string, truncated: boolean): TaskResult {
  const bounded = text.slice(0, WORKER_LIMITS.maxResultChars);
  const links: string[] = [];
  const clipped = truncated || text.length > bounded.length;
  for (const match of bounded.matchAll(/https:\/\/[^\s<>"'`]+/g)) {
    if (clipped && match.index + match[0].length === bounded.length) break;
    let candidate = match[0].replace(/[.,;!?]+$/, '');
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['{', '}'],
    ] as const) {
      while (
        candidate.endsWith(close) &&
        candidate.split(close).length > candidate.split(open).length
      ) {
        candidate = candidate.slice(0, -1);
      }
    }
    const plain = [...candidate].every((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    });
    if (candidate.length > TASK_LIMITS.linkMax || !plain) continue;
    const url = URL.parse(candidate);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.href.length > TASK_LIMITS.linkMax
    )
      continue;
    links.push(url.href);
    if (links.length === MAX_RESULT_LINKS) break;
  }
  return { text: bounded, links };
}
