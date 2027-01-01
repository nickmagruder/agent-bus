import { setTimeout as delay } from 'node:timers/promises';
import { REPO_PATTERN } from '../shared/config.ts';
import type { Platform } from '../shared/platform.ts';
import { NO_PROJECT, projectSlug } from '../shared/session-id.ts';
import { Budget } from './budget.ts';
import { GitHubStatusError, type GitHubApi, type PullRequestHead } from './github.ts';
import { ReviewRouter, servesReview } from './review-router.ts';
import {
  buildReviewBrief,
  buildReviewTitle,
  evaluateReviewAutoApproval,
  HEAD_SHA_PATTERN,
  type ReviewRef,
  REVIEW_MAX,
  type LookupFailure,
  refusalBeforeLookup,
  reviewProject,
  type ReviewRequestParams,
} from './review-tasks.ts';
import { BusError, WORKER_NOT_RUNNING, type BusErrorCode, type BusService } from './service.ts';
import type { SessionRecord, Store } from './store.ts';
import { TaskAttempts } from './task-attempts.ts';
import type { TaskEvents } from './task-slack.ts';
import {
  ACTOR,
  reviewIdsIn,
  TASK_MODES,
  TaskStore,
  barredClaimers,
  chainCreators,
  inPool,
  type NewTask,
  type ReviewMetadata,
  type TaskKind,
  type TaskMessageRecord,
  type TaskMode,
  type TaskRecord,
  type TaskResult,
} from './task-store.ts';
import { summarizeTaskUsage, TaskUsage, type AttemptUsage, type UsageGroup } from './task-usage.ts';
import { canMoveTask, type TaskState } from '../shared/task-states.ts';
import {
  MODEL_NAME,
  ISSUE_REF,
  WINDOW_LABEL,
  WORK_TIERS,
  WORK_TYPES,
  type TaskWork,
  type TaskWorkInput,
} from '../shared/task-usage.ts';

/**
 * Phase 3 task rules (#59): create, list, claim and update. Decisions D1,
 * D2, D5, D7 and grilling Q4, Q13, Q14, Q17, Q18, Q20, Q21 in docs/phase-3.md. Every call needs
 * the caller's session key; sender, time and parent come from the broker,
 * never from arguments (D4, T3). Refusals are audited without the text.
 */
export const TASK_LIMITS = {
  /** A task may spawn one sub-task: hops 0 and 1, never 2 (D5). */
  maxHops: 1,
  /** New tasks one session may create in an hour (D5). */
  createdPerSessionPerHour: 10,
  /** Open tasks for one target: a named session, or one pool (D5). */
  openPerTarget: 3,
  /** Tasks awaiting my approval, counted on the creator's platform (Q17). */
  awaitingApprovalPerPlatform: 5,
  /** Characters in a title. */
  titleMax: 120,
  /** Characters in a brief, a note, a result or a message (Q17). */
  textMax: 4000,
  /** How long a task waits for my approval before it expires (Q15). */
  approvalTtlMs: 8 * 60 * 60_000,
  /** Tasks in one list_tasks result. */
  listMax: 50,
  /** Attempts in one list_task_usage result (#359). */
  usageAttempts: 20,
  /** Links in one result, each at most `linkMax` characters, `https:` only (T12). */
  resultLinks: 10,
  linkMax: 500,
  /** Tasks in one `create_tasks` call (#188): the cap on waiting tasks, so one call can fill it. */
  batchMax: 5,
  /** Messages on one task, both sides together (Q17). */
  messagesPerTask: 20,
} as const;

const HOUR_MS = 60 * 60_000;

/**
 * Token-shaped strings a task must never carry (T10): agent-bus platform
 * tokens and session keys, Slack tokens, GitHub tokens. A match refuses the
 * whole call; nothing is stored, posted or audited with it.
 */
const SECRET_PATTERNS: readonly RegExp[] = [
  // A value assigned to an agent-bus token; the variable's name alone is fine.
  /AGENT_BUS_TOKEN_[A-Z]+\s*[=:]\s*\S{16,}/,
  // A session key, even glued to a word (no \b).
  /abk_[A-Za-z0-9_-]{20,}/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  // The same, in base64: how the GitHub App's key is stored (#326).
  /LS0tLS1CRUdJTi[A-Za-z0-9+/=]{20,}/,
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
  /\bsk-(?:ant-)?[A-Za-z0-9_-]{20,}/,
  /\bxoxe[.-][A-Za-z0-9.-]{10,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  /\bxapp-[A-Za-z0-9-]{10,}/,
  // GitHub's newer installation tokens are a JWT after the prefix: dots, hyphens, underscores.
  /\bgh[pousr]_[A-Za-z0-9_.-]{30,}/,
  /\bgithub_pat_[A-Za-z0-9_]{30,}/,
];

export function holdsSecret(text: string): boolean {
  return SECRET_PATTERNS.some((pattern) => pattern.test(text));
}

/** What became of a worker's review: on GitHub, or why not (`reason` is safe to log and show). */
export type ReviewPosting = { posted: true; url: string } | { posted: false; reason: string };

/** `held`: whether the worker still has the task, asked again right before posting. */
type PostReview = (task: TaskRecord, text: string, held: () => boolean) => Promise<ReviewPosting>;

/** Where a task goes: a named session, or any session of a platform in a project. */
export type TaskTarget = { session: string } | { platform: Platform; project: string };

export interface CreateTaskInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  title: string;
  brief: string;
  to: TaskTarget;
  /**
   * Which held task this is a sub-task of. Needed when the caller holds more
   * than one; with exactly one held task, that one is the parent (Q4).
   */
  forTask?: string | undefined;
  /** Advisory (#177): a spawned worker runs read-only whatever this says. */
  mode?: TaskMode | undefined;
  /** For a spawned worker (#177); each must match `MODEL_NAME`. */
  model?: string | undefined;
  effort?: string | undefined;
  /** What kind of work it is (#273): for usage statistics only, never for approval. */
  work?: TaskWorkInput | undefined;
}

/** One task of a `create_tasks` call (#188): what `create_task` takes, bar the caller. */
export type TaskDraft = Pick<
  CreateTaskInput,
  'title' | 'brief' | 'to' | 'forTask' | 'mode' | 'model' | 'effort' | 'work'
> & { kind?: TaskKind | undefined };

export interface CreateReviewTaskInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  review: ReviewRef;
  /** Caller-supplied title; presence forces pending Nick approval. */
  title?: string | undefined;
  /** Caller-supplied brief; presence forces pending Nick approval. */
  brief?: string | undefined;
  to: TaskTarget;
  forTask?: string | undefined;
  mode?: TaskMode | undefined;
  model?: string | undefined;
  effort?: string | undefined;
  /** The type and issue are always the broker's: `pr-review` and the PR. */
  work?: TaskWorkInput | undefined;
}

export interface ReviewTaskOptions {
  github?: Pick<GitHubApi, 'getPullRequest'> | undefined;
  reviewRepos?: readonly string[] | undefined;
  /** The app that opens agents' PRs (#337), which reviewers are told not to post as. */
  prAuthorApp?: string | undefined;
  /** Waits between PR lookups; tests pass their own. */
  sleep?: ((ms: number) => Promise<unknown>) | undefined;
}

/**
 * How a typed review's PR is looked up (#480). A read that got no usable
 * answer is tried again, but none starts after `newTryWithinMs`, so with
 * GitHub's 10 s timeout the caller waits 25 s at most.
 */
export const REVIEW_LOOKUP = { tries: 3, delayMs: 500, newTryWithinMs: 15_000 } as const;

interface PullRequestLookup {
  pr: PullRequestHead | null;
  lookupFailure?: LookupFailure;
}

function lookupFailureOf(error: unknown): LookupFailure {
  if (!(error instanceof GitHubStatusError)) return 'github_unavailable';
  if (error.rateLimited) return 'github_rate_limited';
  return error.status === 401 || error.status === 403 ? 'github_no_access' : 'github_unavailable';
}

type ResolvedTarget =
  | { session: string; platform: Platform; project: string }
  | { platform: Platform; project: string };

/** A task that passed every check, not yet stored. */
interface PreparedTask {
  title: string;
  brief: string;
  target: ResolvedTarget;
  parentId: string | null;
  mode: TaskMode;
  model: string | undefined;
  effort: string | undefined;
  work: TaskWork;
}

function targetKey(target: ResolvedTarget): string {
  return 'session' in target ? target.session : `${target.platform}/${target.project}`;
}

/** Refuses a model or effort that isn't a plain name. Never echoes it: it may be anything the agent sent. */
function checkSettings(
  { model, effort }: { model?: string | undefined; effort?: string | undefined },
  refuse: (code: BusErrorCode, message: string) => never,
): void {
  for (const [field, value] of [
    ['model', model],
    ['effort', effort],
  ] as const) {
    if (value === undefined) continue;
    if (!MODEL_NAME.test(value)) {
      refuse(
        'bad_option',
        `${field} must be 1 to 40 lower-case letters, digits, dots or hyphens, ` +
          'starting with a letter or digit (for example opus or high).',
      );
    }
    if (holdsSecret(value)) {
      refuse('secret_in_text', `${field} holds something that looks like a token or key.`);
    }
  }
}

/**
 * What a creator said about the work (#273), checked and in its stored form.
 * No refusal echoes a value: it may be anything the agent sent.
 */
export function checkedWork(
  work: TaskWorkInput = {},
  refuse: (code: BusErrorCode, message: string) => never,
): TaskWork {
  const { workType = null, workTier = null, issueRef = null, estimate = null } = work;
  if (workType !== null && !WORK_TYPES.includes(workType)) {
    refuse('bad_option', `work_type must be one of: ${WORK_TYPES.join(', ')}.`);
  }
  if (workTier !== null && !WORK_TIERS.includes(workTier)) {
    refuse('bad_option', `tier must be one of: ${WORK_TIERS.join(', ')}.`);
  }
  // Before lower-casing, which would hide a token's pattern.
  if (holdsSecret(issueRef ?? '') || holdsSecret(estimate?.window ?? '')) {
    refuse(
      'secret_in_text',
      'The issue or estimate holds something that looks like a token or key.',
    );
  }
  const issue = issueRef?.toLowerCase() ?? null;
  if (issue !== null && !ISSUE_REF.test(issue)) {
    refuse('bad_option', 'issue must be a GitHub issue or PR as owner/repo#12.');
  }
  if (estimate === null) return { workType, workTier, issueRef: issue, estimate };
  const { percent, tokens } = estimate;
  const window = estimate.window?.trim();
  if ((window === undefined) !== (percent === undefined)) {
    refuse('bad_option', 'estimate.window and estimate.percent must be given together.');
  }
  if (window === undefined && tokens === undefined) {
    refuse('bad_option', 'estimate needs window and percent, tokens, or both.');
  }
  if (tokens !== undefined && !(Number.isSafeInteger(tokens) && tokens >= 0)) {
    refuse('bad_option', 'estimate.tokens must be a whole number, 0 or more.');
  }
  if (window === undefined || percent === undefined) {
    return { workType, workTier, issueRef: issue, estimate: { tokens } };
  }
  if (window.length > WINDOW_LABEL.maxChars || !WINDOW_LABEL.pattern.test(window)) {
    refuse(
      'bad_option',
      `estimate.window must be 1 to ${WINDOW_LABEL.maxChars} characters: ${WINDOW_LABEL.rule}.`,
    );
  }
  if (!(percent >= 0 && percent <= 100)) {
    refuse('bad_option', 'estimate.percent must be a number from 0 to 100.');
  }
  const share = { window, percent };
  return {
    workType,
    workTier,
    issueRef: issue,
    estimate: tokens === undefined ? share : { ...share, tokens },
  };
}

export interface CreateTasksInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  tasks: TaskDraft[];
}

export interface ClaimTaskInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  task: string;
  /** What the claimer runs on, by its own word (#273); unknown when left out. */
  model?: string | undefined;
  effort?: string | undefined;
}

/**
 * update_task's moves, by who may make them:
 * - the holder: input-required (with a note: the question), working (back
 *   from input-required), completed (with a result), failed (with a note),
 *   submitted (gives it back), or a note alone (no state);
 * - a named target: rejected, while the task is approved and unclaimed;
 * - the creator: canceled, any time before it ends.
 */
export interface UpdateTaskInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  task: string;
  state?: TaskState | undefined;
  note?: string | undefined;
  result?: TaskResult | undefined;
}

export interface ListTasksInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  /** One task by ID; refused like an unknown ID when the caller can't see it (T7). */
  task?: string | undefined;
}

export interface TaskUsageInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  /** Only attempts that ran on this platform. */
  onPlatform?: Platform | undefined;
  days: number;
}

export interface TaskUsageResult {
  groups: UsageGroup[];
  /** Newest first, only on tasks the caller can see. */
  attempts: AttemptUsage[];
  /** The caller can see more of the attempts than `attempts` holds. */
  capped: boolean;
  /** Older attempts in the range were left out of both. */
  truncated: boolean;
}

export class TaskService {
  private readonly store: Store;
  private readonly service: BusService;
  private readonly tasks: TaskStore;
  private readonly attempts: TaskAttempts;
  private readonly taskUsage: TaskUsage;
  private readonly now: () => Date;
  /** Wakes a session's held wait_for_reply when something arrives for it (#60). */
  private readonly wake: ((sessionId: string) => void) | undefined;
  /** Slack's side of each change (#61), run in the same transaction; none in some tests. */
  private readonly events: TaskEvents | undefined;
  private readonly github: Pick<GitHubApi, 'getPullRequest'> | undefined;
  private readonly reviewRepos: readonly string[];
  private readonly prAuthorApp: string | undefined;
  private readonly reviewRouter: ReviewRouter;
  private postReview?: PostReview;
  private reviewWorkers?: (platform: Platform, project: string) => boolean;
  private readonly sleep: (ms: number) => Promise<unknown>;

  constructor(
    store: Store,
    service: BusService,
    now: () => Date = service.clock,
    events?: TaskEvents,
    wake?: (sessionId: string) => void,
    review?: ReviewTaskOptions,
  ) {
    this.wake = wake;
    this.store = store;
    this.service = service;
    this.tasks = new TaskStore(store, now);
    this.attempts = new TaskAttempts(store);
    this.now = now;
    this.events = events;
    this.github = review?.github;
    this.reviewRepos = review?.reviewRepos ?? [];
    this.prAuthorApp = review?.prAuthorApp;
    this.sleep = review?.sleep ?? ((ms) => delay(ms));
    const budget = new Budget(store, now);
    this.reviewRouter = new ReviewRouter({
      tasks: this.tasks,
      budget,
      now,
      serves: servesReview(
        store,
        now,
        (platform, project) => this.reviewWorkers?.(platform, project) ?? false,
      ),
    });
    this.taskUsage = new TaskUsage({
      store,
      budget,
      attempts: this.attempts,
      tasks: this.tasks,
      now,
    });
  }

  /** Tells review routing which platforms the broker can start a review worker for (#491). */
  setReviewWorkers(canReview: (platform: Platform, project: string) => boolean): void {
    this.reviewWorkers = canReview;
  }

  /** Posts a worker's auto-approved review: it's completed only once that's on GitHub (#326). */
  setPostReview(post: PostReview): void {
    this.postReview = post;
  }

  private lockHolder(): string | null {
    return this.service.orchestrator.current().holder;
  }

  /**
   * The lock holder, when `task` belongs to an open work item: it may read and
   * message on the task and hears what becomes of it, until its lock ends
   * (docs/dispatcher.md "Handover"). Never a right to claim or change the task.
   */
  overseer(task: TaskRecord): string | null {
    const holder = this.lockHolder();
    return holder !== null && this.tasks.hasOpenWorkItem(task.id) ? holder : null;
  }

  /**
   * The dispatcher's only way to a task (#409): opened in `createdBy`'s name
   * with every check and limit of create_task, always waiting for my approval.
   * Runs in the caller's transaction; a refusal throws BusError out of it.
   */
  createDispatched(createdBy: string, input: TaskDraft): TaskRecord {
    const caller = this.store.getSession(createdBy);
    if (!caller) throw new BusError('unknown_session', 'The item has no known creator.');
    const refuse = (code: BusErrorCode, message: string): never => {
      throw new BusError(code, message);
    };
    const task = this.insert(caller, this.prepare(caller, input, refuse, []), {
      dispatched: true,
    });
    this.events?.created(task);
    return task;
  }

  /**
   * Opens a task for another session or a pool, on any platform, the
   * caller's own included (#455). It waits for my approval (D2) before the
   * target can see or claim it. The parent is the task the caller holds (Q4);
   * a third hop or a loop back to an earlier creator is refused (D5, Q18).
   */
  createTask(input: CreateTaskInput): TaskRecord {
    const caller = this.service.requireKeyedSession(
      input.platform,
      input.session,
      input.key,
      'create_task',
    );
    const refuse = (code: BusErrorCode, message: string): never => {
      this.deny(caller, code, 'create_task');
      throw new BusError(code, message);
    };
    const draft = this.prepare(caller, input, refuse, []);
    return this.store.transaction(() => {
      const task = this.insert(caller, draft);
      this.events?.created(task);
      return task;
    });
  }

  /**
   * Opens a typed PR review task (#200). Fetches the live PR outside SQLite,
   * then re-runs target, parent and cap checks inside one transaction. When
   * every auto-approval rule passes, the task opens approved without DMing
   * Nick; any failed rule falls back to pending Nick approval. An approved
   * review whose reviewer has a full queue or too little quota goes to the
   * next one instead (Task 4a); with none left, the task opens `failed`.
   */
  async createReviewTask(input: CreateReviewTaskInput): Promise<TaskRecord> {
    const caller = this.service.requireKeyedSession(
      input.platform,
      input.session,
      input.key,
      'create_task',
    );
    const refuse = this.refuser(caller, 'create_task');
    const repo = input.review.repo.toLowerCase();
    if (
      !REPO_PATTERN.test(input.review.repo) ||
      !Number.isSafeInteger(input.review.prNumber) ||
      input.review.prNumber < 1 ||
      !HEAD_SHA_PATTERN.test(input.review.headSha)
    ) {
      refuse(
        'bad_option',
        'review requires repo (owner/name), positive integer pr_number, and 40-char lowercase hex head_sha.',
      );
    }
    const reviewRef: ReviewRef = {
      repo,
      prNumber: input.review.prNumber,
      headSha: input.review.headSha,
    };
    const hasFreeTextTitle = input.title !== undefined;
    const hasFreeTextBrief = input.brief !== undefined;
    const title = input.title ?? buildReviewTitle(reviewRef);
    const brief = input.brief ?? buildReviewBrief(reviewRef, this.prAuthorApp);
    const work: TaskWorkInput = {
      ...input.work,
      workType: 'pr-review',
      issueRef: `${repo}#${reviewRef.prNumber}`,
    };
    // Only a review that may be auto-approved can fall back past a full queue.
    const preDraft = this.prepare(caller, { ...input, title, brief, work }, refuse, [], {
      awaitingApproval: false,
      openPerTarget: false,
    });
    const project = reviewProject(repo);
    const rulesFor = (target: ResolvedTarget): ReviewRequestParams => ({
      targetSession: 'session' in target ? target.session : null,
      targetProject: target.project,
      requester: caller.id,
      mode: preDraft.mode,
      review: reviewRef,
      hasFreeTextTitle,
      hasFreeTextBrief,
      allowlist: this.reviewRepos,
    });
    // Outside the transaction below, which would roll the refusal's audit back.
    const named = 'session' in preDraft.target ? preDraft.target.session : undefined;
    if (named && this.tasks.prWorkers(reviewRef).includes(named)) {
      refuse(
        'task_loop',
        `${named} worked on this PR, so it can't review it. Name another session, ` +
          'or send the review to a platform.',
      );
    }
    const shouldFetch = refusalBeforeLookup(rulesFor(preDraft.target)) === undefined;
    if (!shouldFetch) this.checkOpenPerTarget(caller, preDraft.target, refuse, []);
    const lookup: PullRequestLookup = shouldFetch
      ? await this.lookUpPullRequest(reviewRef)
      : { pr: null };

    let wakeTarget: string | undefined;
    const task = this.store.transaction(() => {
      const target = this.resolveTarget(caller, input.to, refuse);
      const decision = evaluateReviewAutoApproval({ ...rulesFor(target), ...lookup });
      // Who may not claim it: the requester, the PR's authors and, for a sub-task,
      // its parent's chain.
      const choose = () => {
        const parent = this.parentFor(caller, input.forTask, refuse);
        const chain = parent ? chainCreators(this.tasks, parent) : [];
        return this.reviewRouter.selectInitialTarget(
          target,
          caller.platform,
          project,
          new Set([caller.id, ...chain, ...this.tasks.prWorkers(reviewRef)]),
        );
      };
      const choice = decision.approved ? choose() : { target, attempts: [] };
      const prepared = this.prepare(
        caller,
        {
          ...input,
          title,
          brief,
          work,
          to: choice.target ?? target,
          // The model, effort and estimate were for the platform it leaves.
          ...(choice.target && choice.target.platform !== target.platform
            ? { model: undefined, effort: undefined, work: { ...work, estimate: null } }
            : {}),
        },
        refuse,
        [],
        // The router checked the queue of the target it chose.
        { awaitingApproval: !decision.approved, openPerTarget: !decision.approved },
      );
      // The task belongs to the PR's repo even when it names a session at the
      // root: fallbacks and workers go by its project, a named session doesn't.
      const draft = decision.approved
        ? { ...prepared, target: { ...prepared.target, project } }
        : prepared;
      const review: ReviewMetadata = {
        ...reviewRef,
        authorPlatform: caller.platform,
        ...(decision.approved ? { rule: decision.rule } : { refusal: decision.reason }),
        attempts: choice.attempts,
      };
      const created = this.insert(caller, draft, { kind: 'review', review }, decision.approved);
      if (decision.approved) {
        this.events?.autoApproved(created, decision.rule);
        if (!choice.target) return this.failExhausted(created);
        const [first] = choice.attempts;
        if (first?.outcome) {
          // Read again: its thread, which this line goes in, was just recorded.
          this.events?.reviewFallback(
            this.tasks.getTask(created.id) ?? created,
            first.platform,
            created.targetPlatform,
            first.outcome,
          );
        }
        if (created.targetSession !== null) {
          this.tasks.addNotice(created.targetSession, created.id, 'approved');
          wakeTarget = created.targetSession;
        }
      } else {
        this.store.appendEvent({
          kind: 'task.auto_approval_refused',
          platform: caller.platform,
          sessionId: caller.id,
          data: { task: created.id, reason: decision.reason },
        });
        this.events?.created(created);
      }
      // The Slack event records the review's thread root in this transaction.
      return this.tasks.getTask(created.id) ?? created;
    });
    if (wakeTarget) this.wake?.(wakeTarget);
    return task;
  }

  /**
   * Reads the review's PR, trying again (REVIEW_LOOKUP) only when GitHub gave
   * no usable answer: a refusal, above all for the rate limit, would only be
   * repeated. Never call it inside a transaction. "No such PR" is an answer.
   */
  private async lookUpPullRequest(ref: ReviewRef): Promise<PullRequestLookup> {
    if (!this.github) return { pr: null, lookupFailure: 'github_unavailable' };
    const lastStart = this.now().getTime() + REVIEW_LOOKUP.newTryWithinMs;
    for (let tries = 1; ; tries++) {
      let lookupFailure: LookupFailure;
      try {
        return { pr: await this.github.getPullRequest(ref.repo, ref.prNumber) };
      } catch (error) {
        lookupFailure = lookupFailureOf(error);
      }
      const failed = { pr: null, lookupFailure };
      if (lookupFailure !== 'github_unavailable' || tries >= REVIEW_LOOKUP.tries) return failed;
      await this.sleep(REVIEW_LOOKUP.delayMs);
      if (this.now().getTime() > lastStart) return failed;
    }
  }

  /**
   * Closes a review no reviewer had room for (#200). It was never open to
   * claim: it's inserted and failed in one transaction.
   */
  private failExhausted(created: TaskRecord): TaskRecord {
    const failed = this.tasks.moveTask(created.id, {
      from: 'submitted',
      to: 'failed',
      by: ACTOR.broker,
      statusMessage: 'No reviewer is available: every platform is full or low on quota.',
    });
    if (!failed) throw new Error(`Could not fail exhausted review ${created.id}`);
    this.events?.reviewExhausted(failed);
    return failed;
  }

  /**
   * Opens several tasks at once (#188), so Nick gets one approval DM for the
   * set (display only: each task has its own approval record, expiry and
   * audit). Every task passes the checks `create_task` runs, counting the
   * ones before it in the call against the caps; if any fails, none is
   * created.
   */
  createTasks(input: CreateTasksInput): TaskRecord[] {
    const caller = this.service.requireKeyedSession(
      input.platform,
      input.session,
      input.key,
      'create_tasks',
    );
    const refuse = (code: BusErrorCode, message: string): never => {
      this.deny(caller, code, 'create_tasks');
      throw new BusError(code, message);
    };
    if (input.tasks.length < 1 || input.tasks.length > TASK_LIMITS.batchMax) {
      refuse('too_many_tasks', `Send 1 to ${TASK_LIMITS.batchMax} tasks in one create_tasks call.`);
    }
    const drafts: PreparedTask[] = [];
    for (const task of input.tasks) {
      if (task.kind === 'review') {
        refuse('bad_option', 'Typed review tasks must use create_task, not create_tasks.');
      }
      drafts.push(this.prepare(caller, task, refuse, drafts));
    }
    return this.store.transaction(() => {
      const created = drafts.map((draft) => this.insert(caller, draft));
      this.events?.createdMany(created);
      return created;
    });
  }

  /**
   * The checks every new task passes, for `create_task` and each task of
   * `create_tasks`. `earlier`: the call's tasks already checked, which count
   * against the per-hour, per-target and awaiting-approval caps like created ones.
   * `caps`: which of the last two to check here.
   */
  private prepare(
    caller: SessionRecord,
    input: TaskDraft,
    refuse: (code: BusErrorCode, message: string) => never,
    earlier: readonly PreparedTask[],
    caps = { awaitingApproval: true, openPerTarget: true },
  ): PreparedTask {
    if (input.title.length > TASK_LIMITS.titleMax || input.brief.length > TASK_LIMITS.textMax) {
      refuse(
        'too_long',
        `Keep the title under ${TASK_LIMITS.titleMax} and the brief under ${TASK_LIMITS.textMax} characters.`,
      );
    }
    if (holdsSecret(input.title) || holdsSecret(input.brief)) {
      refuse(
        'secret_in_text',
        'The task holds something that looks like a token or key. Tasks never carry secrets: ' +
          'remove it and describe where the other agent can find what it needs.',
      );
    }
    const mode = input.mode ?? 'read_only';
    if (!TASK_MODES.includes(mode)) {
      refuse('bad_option', `mode must be one of: ${TASK_MODES.join(', ')}.`);
    }
    checkSettings(input, refuse);
    const work = checkedWork(input.work, refuse);

    const target = this.resolveTarget(caller, input.to, refuse);

    const parent = this.parentFor(caller, input.forTask, refuse);
    if (parent) {
      if (parent.hops + 1 > TASK_LIMITS.maxHops) {
        refuse(
          'hop_limit',
          `You're working on ${parent.id}, which is already a sub-task: a task may spawn only one ` +
            'level of sub-task. Finish it, or set it to input-required and ask its creator.',
        );
      }
      if ('session' in target && chainCreators(this.tasks, parent).has(target.session)) {
        refuse(
          'task_loop',
          `That would hand work back to a session earlier in ${parent.id}'s chain. ` +
            'Use update_task with state input-required to ask its creator instead.',
        );
      }
    }

    const since = new Date(this.now().getTime() - HOUR_MS);
    if (
      this.store.countEvents({ kind: 'task.created', sessionId: caller.id, since }) +
        earlier.length >=
      TASK_LIMITS.createdPerSessionPerHour
    ) {
      refuse('too_many_tasks', 'Too many new tasks from this session this hour; try again later.');
    }
    if (caps.openPerTarget) this.checkOpenPerTarget(caller, target, refuse, earlier);
    if (
      caps.awaitingApproval &&
      this.tasks.countAwaitingApproval(caller.platform) + earlier.length >=
        TASK_LIMITS.awaitingApprovalPerPlatform
    ) {
      refuse(
        'too_many_tasks',
        `Too many tasks from ${caller.platform} already wait for Nick's approval; ` +
          'try again once he has answered some.',
      );
    }
    return {
      title: input.title,
      brief: input.brief,
      target,
      parentId: parent?.id ?? null,
      mode,
      model: input.model,
      effort: input.effort,
      work,
    };
  }

  private checkOpenPerTarget(
    caller: SessionRecord,
    target: ResolvedTarget,
    refuse: (code: BusErrorCode, message: string) => never,
    earlier: readonly PreparedTask[],
  ): void {
    const sameTarget = earlier.filter((other) => targetKey(other.target) === targetKey(target));
    if (
      this.tasks.countOpenForTarget(target, caller.platform) + sameTarget.length >=
      TASK_LIMITS.openPerTarget
    ) {
      refuse('too_many_tasks', 'Too many open tasks for that target; wait for some to finish.');
    }
  }

  private insert(
    caller: SessionRecord,
    draft: PreparedTask,
    extra: Partial<Pick<NewTask, 'kind' | 'review' | 'dispatched'>> = {},
    autoApproved = false,
  ): TaskRecord {
    const { target } = draft;
    const row = {
      createdBy: caller.id,
      title: draft.title,
      brief: draft.brief,
      targetSession: 'session' in target ? target.session : null,
      targetPlatform: target.platform,
      targetProject: target.project,
      parentId: draft.parentId,
      approvalExpiresAt: new Date(this.now().getTime() + TASK_LIMITS.approvalTtlMs),
      mode: draft.mode,
      ...(draft.model !== undefined && { model: draft.model }),
      ...(draft.effort !== undefined && { effort: draft.effort }),
      work: draft.work,
      ...extra,
    };
    return autoApproved ? this.tasks.insertAutoApprovedTask(row) : this.tasks.insertTask(row);
  }

  /**
   * The tasks the caller may see (TaskStore.visibleTasks), or one of them by
   * ID. A task it can't see gets the same answer as an ID that doesn't exist
   * (T7), so nobody can probe for other sessions' tasks.
   */
  listTasks(input: ListTasksInput): TaskRecord[] {
    const caller = this.service.requireKeyedSession(
      input.platform,
      input.session,
      input.key,
      'list_tasks',
    );
    if (input.task === undefined) {
      const overseer = this.lockHolder() === caller.id;
      return this.tasks.visibleTasks(caller, TASK_LIMITS.listMax, overseer);
    }
    const task = this.tasks.getTask(input.task);
    if (!task || !(canSee(task, caller) || this.overseer(task) === caller.id)) {
      this.deny(caller, 'unknown_task', 'list_tasks');
      throw new BusError('unknown_task', `Unknown task "${input.task.slice(0, 20)}".`);
    }
    return [task];
  }

  /**
   * What recent task attempts used (#359). Any session gets the groups, which
   * name no task; single attempts only where it can already see the task (Q3
   * in docs/task-usage.md).
   */
  usage(input: TaskUsageInput): TaskUsageResult {
    const { platform, session, key, onPlatform, days } = input;
    const caller = this.service.requireKeyedSession(platform, session, key, 'list_task_usage');
    const { items, truncated } = this.taskUsage.recent({
      days,
      ...(onPlatform ? { platform: onPlatform } : {}),
    });
    const visible = items.filter(({ attempt }) => {
      const task = this.tasks.getTask(attempt.taskId);
      return task !== undefined && (canSee(task, caller) || this.overseer(task) === caller.id);
    });
    return {
      groups: summarizeTaskUsage(items),
      attempts: visible.slice(0, TASK_LIMITS.usageAttempts),
      capped: visible.length > TASK_LIMITS.usageAttempts,
      truncated,
    };
  }

  /**
   * Claims an approved, unclaimed task: a named target its own task, or a
   * pool member (`inPool`) a pool task. Of two racing claims exactly one
   * wins; the other is told who has it (T13). A session never claims a task
   * it created itself (#455), nor work that came from one (#301): `task_loop`.
   */
  claimTask(input: ClaimTaskInput): TaskRecord {
    // An approved task aimed at the caller stays visible to claim_task once
    // claimed, so a session that lost the race hears who won (T13).
    const { caller, task } = this.visibleTask(input, 'claim_task', {
      also: (found, who) => found.approval === 'approved' && aimedAt(found, who),
    });
    const refuse = this.refuser(caller, 'claim_task');
    if (!aimedAt(task, caller)) refuse('not_allowed', `${task.id} isn't for you to claim.`);
    if (task.approval !== 'approved') {
      refuse('bad_state', `${task.id} still waits for Nick's approval.`);
    }
    checkSettings(input, refuse);
    // A pool may hold the task's own creators, so the claimer itself is
    // checked here: this is what keeps a review from its requester (#455).
    if (task.state === 'submitted' && chainCreators(this.tasks, task).has(caller.id)) {
      refuse(
        'task_loop',
        `${task.id} is work you handed out yourself, or part of it, so you can't take it. ` +
          'Leave it for another session and go on to other tasks.',
      );
    }
    if (task.state === 'submitted' && barredClaimers(this.tasks, task).has(caller.id)) {
      refuse(
        'task_loop',
        `${task.id} reviews a PR you worked on, so you can't take it. ` +
          'Leave it for another session and go on to other tasks.',
      );
    }
    const claimed = this.store.transaction(() => {
      const after = this.tasks.moveTask(task.id, {
        from: 'submitted',
        to: 'working',
        by: caller.id,
        holder: caller.id,
        settings: { model: input.model, effort: input.effort, source: 'self' },
      });
      if (after) this.events?.moved(after, 'submitted', caller.id);
      return after;
    });
    if (claimed) return claimed;
    const now = this.tasks.getTask(task.id);
    return refuse(
      'task_taken',
      now?.holder
        ? `${task.id} was already claimed by ${now.holder}.`
        : `${task.id} can't be claimed: it's ${now?.state ?? 'gone'}.`,
    );
  }

  /**
   * Claims an approved pool task for the worker session the broker just
   * registered for it (#177, Task 4a). Broker-only: a worker's tool policy
   * refuses claim_task (D-N). Undefined when it's no longer open to claim.
   * `settings`: what the run starts with (#273).
   */
  claimForWorker(
    taskId: string,
    sessionId: string,
    settings: { model?: string | undefined; effort?: string | undefined } = {},
  ): TaskRecord | undefined {
    return this.store.transaction(() => {
      const after = this.tasks.moveTask(taskId, {
        from: 'submitted',
        to: 'working',
        by: sessionId,
        holder: sessionId,
        settings: { ...settings, source: 'worker' },
      });
      if (after) this.events?.moved(after, 'submitted', sessionId);
      return after;
    });
  }

  /**
   * Records the model a worker's app reports once it starts (#273). Its words
   * end up in statistics, so anything but a plain model name stays unknown.
   */
  recordWorkerModel(taskId: string, sessionId: string, model: string | undefined): void {
    if (model === undefined || !MODEL_NAME.test(model) || holdsSecret(model)) return;
    this.attempts.setWorkerModel(taskId, sessionId, model);
  }

  /**
   * Fails a task its worker still holds when the worker's run ends (#177,
   * D-O), by the broker, with a broker reason: never the worker's text.
   * Undefined when the worker no longer holds it (it closed the task itself),
   * and for an auto-approved review, which stays held: `ReviewRouter` sees
   * its worker has ended, then completes it or passes it on (#315).
   */
  failForWorker(taskId: string, sessionId: string, reason: string): TaskRecord | undefined {
    if (this.tasks.getTask(taskId)?.autoApproved) return undefined;
    return this.closeForWorker(taskId, sessionId, 'failed', reason);
  }

  /**
   * A worker resumes with input (#177, Task 7a): its `input-required` task
   * goes back to `working`, holder unchanged, by the worker. Undefined when
   * the task isn't `input-required` under this worker.
   */
  resumeForWorker(taskId: string, sessionId: string): TaskRecord | undefined {
    return this.store.transaction(() => {
      const after = this.tasks.moveTask(taskId, {
        from: 'input-required',
        to: 'working',
        by: sessionId,
        expectedHolder: sessionId,
      });
      if (after) this.events?.moved(after, 'input-required', sessionId);
      return after;
    });
  }

  /**
   * Records a broker result only while the worker still holds a working task
   * (D-O). A review another task took meanwhile doesn't complete an
   * auto-approved one (#321): it stays held, and `ReviewRouter` follows it up
   * as its worker has ended. Nothing would follow up a review approved by
   * hand, whose result is the worker's text and may cite other reviews.
   */
  completeForWorker(taskId: string, sessionId: string, result: TaskResult): TaskRecord | undefined {
    return this.closeForWorker(
      taskId,
      sessionId,
      'completed',
      'Result recorded by the broker.',
      result,
    );
  }

  private closeForWorker(
    taskId: string,
    sessionId: string,
    to: 'failed' | 'completed',
    note: string,
    result?: TaskResult,
  ): TaskRecord | undefined {
    const task = this.tasks.getTask(taskId);
    if (!task || task.holder !== sessionId) return undefined;
    if (task.state !== 'working' && (to === 'completed' || task.state !== 'input-required')) {
      return undefined;
    }
    let recipients: string[] = [];
    const moved = this.store.transaction(() => {
      if (
        result &&
        task.autoApproved &&
        reviewIdsIn(result).some((id) => this.tasks.reviewTaken(task, id))
      ) {
        return undefined;
      }
      const after = this.tasks.moveTask(taskId, {
        from: task.state,
        to,
        by: ACTOR.broker,
        expectedHolder: sessionId,
        statusMessage: note,
        ...(result ? { result } : {}),
      });
      if (after) {
        recipients = this.notify(after, to, sessionId);
        this.events?.moved(after, task.state, ACTOR.broker, note);
      }
      return after;
    });
    if (moved) for (const recipient of recipients) this.wake?.(recipient);
    return moved;
  }

  /**
   * `updateTask`, for callers that can wait: a worker completing an
   * auto-approved review gives its text, which is checked, then posted
   * (#326). The task keeps only the review's link. The move re-checks
   * everything else, as the task may have changed meanwhile.
   */
  async updateTaskChecked(input: UpdateTaskInput): Promise<TaskRecord> {
    const { result } = input;
    const isReview = (who: SessionRecord, on: TaskRecord): boolean =>
      input.state === 'completed' &&
      who.surface === 'worker' &&
      on.autoApproved &&
      on.holder === who.id &&
      on.state === 'working';
    const { caller, task } = this.visibleTask(input, 'update_task', {
      workerText: (who, on) => {
        if (result && isReview(who, on)) this.checkReviewText(who, input.note, result);
        else this.checkUpdateText(who, input);
      },
    });
    if (!result || !isReview(caller, task)) return this.applyUpdate(input, false);
    const refuse = this.refuser(caller, 'update_task');
    const held = () => {
      const now = this.tasks.getTask(task.id);
      return now?.state === 'working' && now.holder === caller.id;
    };
    const failed = { posted: false, reason: 'the post failed' } as const;
    const outcome =
      (await this.postReview?.(task, result.text, held).catch(() => failed)) ?? failed;
    if (!outcome.posted) {
      return refuse(
        'bad_state',
        `agent-bus has no review that counts for this task: ${outcome.reason}. If you can't fix that, end your ` +
          'turn: agent-bus gives it to the next reviewer.',
      );
    }
    const { url } = outcome;
    return this.applyUpdate(
      { ...input, result: { text: `Review posted: ${url}`, links: [url] } },
      true,
    );
  }

  /** Moves or annotates a task, by the rules on UpdateTaskInput. */
  updateTask(input: UpdateTaskInput): TaskRecord {
    return this.applyUpdate(input, false);
  }

  /** `reviewPosted`: this worker's auto-approved review is on GitHub. */
  private applyUpdate(input: UpdateTaskInput, reviewPosted: boolean): TaskRecord {
    const { caller, task } = this.visibleTask(input, 'update_task', {
      workerText: (who) => this.checkUpdateText(who, input),
    });
    const refuse = this.refuser(caller, 'update_task');
    const note = input.note;
    const result = this.checkUpdateText(caller, input);
    const isHolder = task.holder === caller.id;
    const notHolder = (): never =>
      refuse('not_allowed', `Only the session working on ${task.id} can do that.`);
    const lost = (): never =>
      refuse('bad_state', `${task.id} changed meanwhile; read it again with list_tasks.`);

    if (input.state === undefined) {
      if (note === undefined) return refuse('bad_state', 'Give a state, a note, or both.');
      if (!isHolder) return notHolder();
      const noted = this.store.transaction(() => {
        const after = this.tasks.noteTask(task.id, caller.id, note);
        if (after) this.events?.noted(after, caller.id);
        return after;
      });
      return noted ?? lost();
    }

    const to = input.state;
    const held = task.state === 'working' || task.state === 'input-required';
    let from: TaskState;
    if (to === 'canceled') {
      if (task.createdBy !== caller.id) {
        return refuse('not_allowed', `Only the session that created ${task.id} can cancel it.`);
      }
      from = task.state;
    } else if (to === 'rejected') {
      if (task.targetSession !== caller.id) {
        return refuse('not_allowed', `Only the session ${task.id} was sent to can reject it.`);
      }
      if (!note) return refuse('bad_state', 'Say why in a note when you reject a task.');
      from = 'submitted';
    } else {
      if (!isHolder || !held) return notHolder();
      from = task.state;
      if ((to === 'input-required' || to === 'failed') && !note) {
        return refuse('bad_state', `Say why in a note when you set ${to}.`);
      }
      if (to === 'completed' && !result) {
        return refuse('bad_result', 'Give a result when you complete a task.');
      }
      // A worker's result for a review approved by hand is its text, whatever
      // that cites, as at its turn end (`completeForWorker`, #333).
      const citesOnly = caller.surface === 'worker' && !task.autoApproved;
      if (to === 'completed' && result && task.review && !citesOnly) {
        const named = reviewIdsIn(result);
        const taken = (id: number) => this.tasks.reviewTaken(task, id);
        // Next to its own link, a text may cite only reviews that are taken:
        // any other would be recorded nowhere, free for a second task.
        const free = reviewIdsIn({ text: result.text, links: [] }).filter(
          (id) => !named.includes(id) && !taken(id),
        );
        if (named.length > 1 || free.length > 0) {
          return refuse(
            'bad_result',
            "Name only this task's own review, and no other. Remove links to other reviews from result_text and links.",
          );
        }
        if (named.some(taken)) {
          return refuse(
            'bad_result',
            'That review already completed another task; this task needs its own review. If you only cited it, remove its link from result_text and links.',
          );
        }
      }
      if (caller.surface === 'worker' && task.autoApproved) {
        // The broker decides what happens to a review its worker can't finish (#315).
        if (to === 'failed' || to === 'submitted') {
          return refuse(
            'bad_state',
            `A worker can't set a review to ${to}. End your turn: agent-bus gives it to the next reviewer.`,
          );
        }
        if (to === 'completed' && !reviewPosted) {
          return refuse(
            'bad_state',
            'Give the review as result_text while the task is working: agent-bus posts it to GitHub.',
          );
        }
      }
    }
    if (task.state !== from || !canMoveTask(from, to)) {
      return refuse('bad_state', `${task.id} is ${task.state}; it can't move to ${to}.`);
    }

    // The move and its notice commit together, so a notice is never lost.
    let recipients: string[] = [];
    const moved = this.movingWorker(caller, to, () => {
      const after = this.tasks.moveTask(task.id, {
        from,
        to,
        by: caller.id,
        ...(held ? { expectedHolder: task.holder ?? '' } : {}),
        ...(note !== undefined ? { statusMessage: note } : {}),
        ...(result ? { result } : {}),
      });
      if (after) {
        recipients = this.notify(after, to, task.holder);
        this.events?.moved(after, from, caller.id, note);
      }
      return after;
    });
    if (moved) for (const recipient of recipients) this.wake?.(recipient);
    return moved ?? lost();
  }

  /**
   * Runs a task move in one transaction. A worker's input-required also
   * hibernates its run in it, or nothing moves and the call is refused (D-P).
   */
  private movingWorker(
    caller: SessionRecord,
    to: TaskState,
    work: () => TaskRecord | undefined,
  ): TaskRecord | undefined {
    if (caller.surface !== 'worker' || to !== 'input-required') return this.store.transaction(work);
    const notRunning = new Error('worker not running');
    try {
      return this.store.transaction(() => {
        const after = work();
        if (after && !this.service.hibernateWorker(caller.id, 'input_required')) throw notRunning;
        return after;
      });
    } catch (error) {
      if (error !== notRunning) throw error;
      return this.service.refuseWorker(caller, 'update_task', WORKER_NOT_RUNNING);
    }
  }

  /**
   * A message on a task, between its creator and the session working on it
   * (#60): each side's goes to the other's task inbox and the task's thread.
   * On a work item's task the lock holder writes as the creator would, and
   * hears the worker too (#409). Only while someone holds the task; at most 20 per task (Q17); the same
   * size and secret checks as everything else (T10, T11). The sender is the
   * keyed caller, never an argument (T1, T3).
   */
  sendMessage(input: {
    platform: Platform;
    session: string;
    key: string | undefined;
    task: string;
    body: string;
  }): TaskMessageRecord {
    const checkBody = (who: SessionRecord): void => {
      this.checkText(input.body, this.refuser(who, 'send_message'));
      this.service.checkWorkerText(who, 'send_message', [input.body]);
    };
    const { caller, task } = this.visibleTask(input, 'send_message', {
      workerText: checkBody,
      also: (found, who) => this.overseer(found) === who.id,
    });
    checkBody(caller);
    const refuse = this.refuser(caller, 'send_message');
    const overseer = this.overseer(task);
    const isHolder = task.holder === caller.id;
    const isCreator = task.createdBy === caller.id || (overseer === caller.id && !isHolder);
    if (!isCreator && !isHolder) {
      return refuse(
        'not_allowed',
        `Only ${task.id}'s creator and the session working on it can message on it.`,
      );
    }
    if (!task.holder || (task.state !== 'working' && task.state !== 'input-required')) {
      return refuse(
        'bad_state',
        `${task.id} is ${task.state}: messages go only while someone works on it.`,
      );
    }
    if (this.tasks.countMessages(task.id) >= TASK_LIMITS.messagesPerTask) {
      return refuse(
        'too_many_tasks',
        `${task.id} has had its ${TASK_LIMITS.messagesPerTask} messages.`,
      );
    }
    const others = new Set([task.createdBy, ...(overseer ? [overseer] : [])]);
    others.delete(caller.id);
    const recipients = isCreator ? [task.holder] : [...others];
    const message = this.store.transaction(() => {
      const added = this.tasks.addTaskMessage({
        taskId: task.id,
        sender: 'agent',
        fromSession: caller.id,
        role: isCreator ? 'user' : 'agent',
        body: input.body,
      });
      for (const to of recipients) this.tasks.addMessagePointer(to, task.id, added.id);
      this.events?.messaged(task, added);
      return added;
    });
    for (const to of recipients) this.wake?.(to);
    return message;
  }

  /**
   * The fixed notices for a move (Q21): the creator, and the lock holder for a
   * work item's task, hear input-required, completed, failed and rejected; whoever held it, or the named target of
   * an approved task, hears it was canceled. Delivery is #60's.
   */
  private notify(task: TaskRecord, to: TaskState, previousHolder: string | null): string[] {
    if (to === 'input-required' || to === 'completed' || to === 'failed' || to === 'rejected') {
      const overseer = this.overseer(task);
      const recipients = [...new Set([task.createdBy, ...(overseer ? [overseer] : [])])];
      for (const recipient of recipients) this.tasks.addNotice(recipient, task.id, to);
      return recipients;
    } else if (to === 'canceled') {
      // A named target hears only of a task it could see (approved, T7).
      const target = previousHolder ?? (task.approval === 'approved' ? task.targetSession : null);
      if (target) this.tasks.addNotice(target, task.id, 'canceled');
      return target ? [target] : [];
    }
    return [];
  }

  /**
   * The keyed caller and a task it can see; anything else is `unknown_task`
   * (T7). For a worker, that refusal, one for a task it doesn't hold and any
   * from `workerText` come before the call counts as its activity, so a
   * refused call doesn't look like progress to the stuck-task flags (#389).
   * Any other session's keyed call is a sign of life, refused or not (Q8), so
   * a caller of this runs its own text checks for those afterwards.
   */
  private visibleTask(
    input: { platform: Platform; session: string; key: string | undefined; task: string },
    action: string,
    {
      also = () => false,
      workerText,
    }: {
      also?: (task: TaskRecord, caller: SessionRecord) => boolean;
      workerText?: (caller: SessionRecord, task: TaskRecord) => void;
    } = {},
  ): { caller: SessionRecord; task: TaskRecord } {
    const found = this.tasks.getTask(input.task);
    const seenBy = (who: SessionRecord): TaskRecord => {
      if (found && (canSee(found, who) || also(found, who))) return found;
      this.deny(who, 'unknown_task', action);
      throw new BusError('unknown_task', `Unknown task "${input.task.slice(0, 20)}".`);
    };
    const caller = this.service.requireKeyedSession(
      input.platform,
      input.session,
      input.key,
      action,
      (who) => {
        if (who.surface !== 'worker') return;
        const task = seenBy(who);
        // A read-only worker updates and messages only on the task it holds (#177, D-N).
        if ((action === 'update_task' || action === 'send_message') && task.holder !== who.id) {
          this.service.refuseWorker(
            who,
            action,
            `A read-only worker can ${action === 'update_task' ? 'update' : 'message on'} ` +
              `only the task it holds, not ${task.id}.`,
          );
        }
        workerText?.(who, task);
      },
    );
    return { caller, task: seenBy(caller) };
  }

  /** The text checks for a review a worker gives to be posted (#326). */
  private checkReviewText(
    caller: SessionRecord,
    note: string | undefined,
    result: TaskResult,
  ): void {
    const refuse = this.refuser(caller, 'update_task');
    if (note !== undefined) this.checkText(note, refuse);
    this.checkText(result.text, refuse, REVIEW_MAX);
    if (result.links.length > 0) {
      refuse('bad_result', "Put the review's links in its text, not in links.");
    }
    this.service.checkWorkerText(caller, 'update_task', [note, result.text]);
  }

  /** The text checks for any other update, returning its result as `checkResult` does. */
  private checkUpdateText(caller: SessionRecord, input: UpdateTaskInput): TaskResult | undefined {
    const refuse = this.refuser(caller, 'update_task');
    if (input.note !== undefined) this.checkText(input.note, refuse);
    if (input.result && input.state !== 'completed') {
      return refuse('bad_result', 'A result goes only with state completed.');
    }
    const result = input.result ? this.checkResult(input.result, refuse) : undefined;
    this.service.checkWorkerText(caller, 'update_task', [
      input.note,
      result?.text,
      ...(input.result?.links ?? []),
      ...(result?.links ?? []),
    ]);
    return result;
  }

  /**
   * The parent of a new task (Q4): the held task named by `forTask`, or the
   * only one the caller holds. Holding several without naming one is refused
   * rather than guessed.
   */
  private parentFor(
    caller: SessionRecord,
    forTask: string | undefined,
    refuse: (code: BusErrorCode, message: string) => never,
  ): TaskRecord | undefined {
    const held = this.tasks.heldTasks(caller.id);
    if (forTask !== undefined) {
      const parent = held.find((task) => task.id === forTask);
      return parent ?? refuse('which_task', `You aren't working on "${forTask.slice(0, 20)}".`);
    }
    if (held.length > 1) {
      return refuse(
        'which_task',
        `You're working on ${held.map((task) => task.id).join(', ')}: pass for_task to say which ` +
          'one this is a sub-task of.',
      );
    }
    return held[0];
  }

  private checkText(
    text: string,
    refuse: (code: BusErrorCode, message: string) => never,
    max: number = TASK_LIMITS.textMax,
  ): void {
    if (text.length > max) {
      refuse('too_long', `Keep this text to ${max} characters: it has ${text.length}.`);
    }
    if (holdsSecret(text)) {
      refuse(
        'secret_in_text',
        'That holds something that looks like a token or key. Tasks never carry secrets.',
      );
    }
  }

  /**
   * A result is text plus `https:` links (T10, T11, T12), returned with each
   * link as the parsed URL's own form. Refused: other schemes, whitespace or
   * control characters (which URL parsing would silently drop), a user name
   * or password, an over-long link, or anything token-shaped.
   */
  private checkResult(
    result: TaskResult,
    refuse: (code: BusErrorCode, message: string) => never,
  ): TaskResult {
    this.checkText(result.text, refuse);
    if (result.links.length > TASK_LIMITS.resultLinks) {
      refuse('bad_result', `At most ${TASK_LIMITS.resultLinks} links in a result.`);
    }
    const links = result.links.map((link) => {
      // No whitespace and no control characters (code points up to 0x1f, and 0x7f).
      const plain =
        !/\s/.test(link) &&
        [...link].every((char) => {
          const code = char.codePointAt(0) ?? 0;
          return code > 0x1f && code !== 0x7f;
        });
      let url: URL | undefined;
      try {
        url = new URL(link);
      } catch {
        url = undefined;
      }
      if (
        !plain ||
        !url ||
        url.protocol !== 'https:' ||
        url.username !== '' ||
        url.password !== '' ||
        link.length > TASK_LIMITS.linkMax
      ) {
        return refuse(
          'bad_result',
          'Result links must be plain https: URLs, without spaces or a user name and password.',
        );
      }
      if (holdsSecret(link)) {
        refuse('secret_in_text', 'A link holds something that looks like a token or key.');
      }
      return url.href;
    });
    return { text: result.text, links };
  }

  private refuser(caller: SessionRecord, action: string) {
    return (code: BusErrorCode, message: string): never => {
      this.deny(caller, code, action);
      throw new BusError(code, message);
    };
  }

  /**
   * Checks a target: never the caller itself (#455), and Copilot only as a
   * pool, unless it's a verified CLI session that has used its ID (Q13, P5-3).
   * Returns it with the platform and project filled in.
   */
  private resolveTarget(
    caller: SessionRecord,
    to: TaskTarget,
    refuse: (code: BusErrorCode, message: string) => never,
  ):
    | { session: string; platform: Platform; project: string }
    | { platform: Platform; project: string } {
    if ('session' in to) {
      const target = this.store.getSession(to.session);
      if (!target) return refuse('unknown_target', `Unknown session "${to.session.slice(0, 80)}".`);
      if (target.id === caller.id) {
        return refuse(
          'task_loop',
          "You can't hand a task to yourself: name another session, or use to_platform and to_project.",
        );
      }
      if (target.platform === 'copilot' && !this.service.isNamedCopilotTarget(target)) {
        return refuse(
          'invalid_target',
          "That Copilot session can't be named: Copilot Desktop takes tasks only from its pool, " +
            'and a Copilot CLI session can be named once it has used its bus ID since it started. ' +
            'Use to_platform "copilot" and to_project instead of to_session.',
        );
      }
      return { session: target.id, platform: target.platform, project: target.project };
    }
    const project = projectSlug(to.project);
    if (project === NO_PROJECT && to.project.trim().toLowerCase() !== NO_PROJECT) {
      return refuse(
        'invalid_target',
        "That project name can't be used; give the repo or folder name.",
      );
    }
    return { platform: to.platform, project };
  }

  private deny(caller: SessionRecord, reason: BusErrorCode, action: string): void {
    this.store.appendEvent({
      kind: 'denied',
      platform: caller.platform,
      sessionId: caller.id,
      data: { action, reason },
    });
  }
}

/** Whether a task is for this session: named for it, or in its pool. */
function aimedAt(task: TaskRecord, caller: SessionRecord): boolean {
  return task.targetSession === caller.id || inPool(task, caller);
}

/** The single-task form of TaskStore.visibleTasks: the two must agree (tested). */
export function canSee(task: TaskRecord, caller: SessionRecord): boolean {
  if (task.createdBy === caller.id || task.holder === caller.id) return true;
  if (task.approval !== 'approved') return false;
  if (task.targetSession !== null) return task.targetSession === caller.id;
  return task.state === 'submitted' && inPool(task, caller);
}
