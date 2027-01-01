import type { Platform } from '../shared/platform.ts';
import type { Budget } from './budget.ts';
import type { GitHubApi, PullRequestReviewSummary } from './github.ts';
import { errorMessage, type Logger } from './log.ts';
import type { ReviewRef } from './review-tasks.ts';
// Cyclic with service.ts and tasks.ts, so read only when called, never while loading.
import { AGENT_CARDS } from './service.ts';
import type { SessionRecord, Store } from './store.ts';
import type { TaskEvents } from './task-slack.ts';
import {
  ACTOR,
  barredClaimers,
  reviewIdsIn,
  type ReviewAttempt,
  type TaskRecord,
  type TaskStore,
} from './task-store.ts';
import { TASK_LIMITS } from './tasks.ts';

/**
 * Picks who reviews an auto-approved PR review (#200): the reviewer its
 * author asked for when that one has room, else the platform with the most
 * quota left. The author's own platform ranks like the others (#455): the
 * requesting session can't claim it (`TaskService.claimTask`), so a separate
 * session or a worker reviews. A platform with nobody to take the review
 * ranks last (#491). `tick` then moves on a review nobody claims or finishes in
 * time.
 */
export const REVIEW_THRESHOLDS = {
  /** A platform with any window used more than this (unrounded) is skipped. */
  maxUsedPercent: 80,
  /** How long a review may wait unclaimed before the next reviewer gets it. */
  claimWindowMs: 2 * 60_000,
  /** How long a claimed review may take, from the claim. */
  reviewDeadlineMs: 15 * 60_000,
  /**
   * How long `onClaimTimeout` may take: over two version checks of 15 s (#480),
   * the policy check's 30 s and 50 s of GitHub reads.
   */
  hookMs: 120_000,
  tickMs: 30_000,
} as const;

/** Order between equal candidates (clankers `standards/git.md` "Who reviews"). */
export const REVIEW_PLATFORM_TIEBREAK: readonly Platform[] = [
  'antigravity',
  'codex',
  'claude',
  'copilot',
];

type SkipOutcome = Extract<
  NonNullable<ReviewAttempt['outcome']>,
  'skipped_queue' | 'skipped_quota'
>;

interface SkippedCandidate {
  platform: Platform;
  outcome: SkipOutcome;
}

type QuotaReader = Pick<Budget, 'quota'>;

/**
 * Whether anyone on `platform` could take a review in `project`. `excluded`:
 * sessions that may not claim it.
 */
export type ServesReview = (
  platform: Platform,
  project: string,
  excluded: ReadonlySet<string>,
) => boolean;

/**
 * A platform serves a review when a session that may claim it (not a worker,
 * in the project or taking every project's tasks) was seen in the last
 * `AGENT_CARDS.seenWithinMs` and hasn't ended, or the broker can start a
 * worker for it. Seen isn't proof the session is polling: the broker gets no
 * such signal, so the claim window still covers one that never claims.
 */
export function servesReview(
  store: Store,
  now: () => Date,
  canStartWorker: (platform: Platform, project: string) => boolean,
): ServesReview {
  const ended = (sessionId: string) =>
    store.latestSessionEvent(sessionId, ['hook'])?.data['event'] === 'SessionEnd';
  // A Codex Desktop helper (#259) is recent but nobody there takes tasks.
  const helper = (session: SessionRecord) =>
    session.platform === 'codex' &&
    store.latestEvent({
      kind: 'hook',
      sessionId: session.id,
      dataField: { name: 'event', value: 'SessionStart' },
    })?.['helper'] === true;
  return (platform, project, excluded) =>
    canStartWorker(platform, project) ||
    store
      .sessionsSeenSince(new Date(now().getTime() - AGENT_CARDS.seenWithinMs))
      .some(
        (session) =>
          session.platform === platform &&
          session.surface !== 'worker' &&
          (session.project === project || session.crossProject) &&
          !excluded.has(session.id) &&
          !ended(session.id) &&
          !helper(session),
      );
}

/** Open tasks per platform for the review's project; a missing one counts as 0. */
type OpenCounts = Readonly<Partial<Record<Platform, number>>>;

/**
 * The percent used in a platform's tightest window, unrounded. Null when
 * nothing current is known: no reading, or only windows that are stale or
 * have reset since they were read.
 */
function tightestUsed(platform: Platform, budget: QuotaReader): number | null {
  const current = budget.quota(platform).windows.filter((window) => !window.stale);
  return current.length === 0 ? null : Math.max(...current.map((window) => window.usedPercent));
}

function skipReason(openCount: number, used: number | null): SkipOutcome | undefined {
  if (openCount >= TASK_LIMITS.openPerTarget) return 'skipped_queue';
  if (used !== null && used > REVIEW_THRESHOLDS.maxUsedPercent) return 'skipped_quota';
  return undefined;
}

/**
 * Orders the platforms that could take a review: those that can serve it
 * first, and within each group known quota first, by the most left in the
 * tightest window, then unknown or stale quota; ties go by
 * `REVIEW_PLATFORM_TIEBREAK`. Those in `tried` are left out;
 * `skipped` holds the rest with no room, and why.
 */
export function rankReviewCandidates(
  tried: ReadonlySet<Platform>,
  budget: QuotaReader,
  openCounts: OpenCounts,
  serves: (platform: Platform) => boolean = () => true,
): { ranked: Platform[]; skipped: SkippedCandidate[] } {
  const fits: { platform: Platform; used: number; unserved: number }[] = [];
  const skipped: SkippedCandidate[] = [];
  for (const platform of REVIEW_PLATFORM_TIEBREAK) {
    if (tried.has(platform)) continue;
    const used = tightestUsed(platform, budget);
    const outcome = skipReason(openCounts[platform] ?? 0, used);
    if (outcome) skipped.push({ platform, outcome });
    // Unknown sorts after any known fit, which is at most 80.
    else {
      fits.push({ platform, used: used ?? Number.MAX_VALUE, unserved: serves(platform) ? 0 : 1 });
    }
  }
  // The sort is stable, so equal candidates keep the tie-break order.
  fits.sort((a, b) => a.unserved - b.unserved || a.used - b.used);
  return { ranked: fits.map((fit) => fit.platform), skipped };
}

type ReviewTarget =
  | { session: string; platform: Platform; project: string }
  | { platform: Platform; project: string };

interface InitialSelection<Target extends ReviewTarget> {
  /** Null when no platform has room (exhausted). */
  target: Target | { platform: Platform; project: string } | null;
  /** Every platform passed over, the requested one first; empty when it fits. */
  attempts: ReviewAttempt[];
}

/** Marks a review an AI wrote: a reviewer posting through Nick's `gh` login adds it, or agent-bus does. */
export const REVIEW_MARKER = '<!-- ai-review -->';

/** Attempts that used up a platform's turn; one only skipped may have room by now. */
const SPENT: ReadonlySet<ReviewAttempt['outcome']> = new Set([
  'claim_timeout',
  'review_timeout',
  'worker_failed',
]);

/** Attempts whose reviewer may still have posted afterwards. */
const LATE: ReadonlySet<ReviewAttempt['outcome']> = new Set(['review_timeout', 'worker_failed']);

/** The last line of a review agent-bus posts: the task it was written for. */
export const taskMarker = (taskId: string): string => `<!-- agent-bus-task: ${taskId} -->`;

/** Only at the very end, which agent-bus writes: a worker's text can't name another task. */
const TASK_MARKER = /<!-- agent-bus-task: (\S+) -->\s*$/;

/** What `findPostedReview` checks a review against. */
export interface PostedReviewSource {
  github: Pick<GitHubApi, 'listPullRequestReviews' | 'getPullRequest'> | undefined;
  /** Lowercase logins whose reviews count (`AGENT_BUS_REVIEW_AUTHORS`); empty: nobody's. */
  authors: readonly string[];
  /**
   * The app that opens agents' PRs, lowercase (`AGENT_BUS_PR_AUTHOR_APP`); undefined: none does.
   * Always named, since leaving it out would turn the check off unseen.
   */
  prAuthorApp: string | undefined;
  tasks: TaskStore;
}

/** GitHub's times have whole seconds. */
const openedAt = (task: TaskRecord): number => Math.floor(Date.parse(task.createdAt) / 1000) * 1000;

/**
 * Whether a review belongs to another task (#321): agent-bus wrote it for
 * that task, that task's result names it, or that task was completed without
 * naming its review, so this one, posted while it was open, may be it.
 */
function isAnothersReview(
  candidate: PullRequestReviewSummary,
  task: TaskRecord,
  completed: readonly TaskRecord[],
): boolean {
  const writtenFor = TASK_MARKER.exec(candidate.body)?.[1];
  if (writtenFor !== undefined && writtenFor !== task.id) return true;
  const at = Date.parse(candidate.submittedAt);
  return completed.some((other) => {
    const named = other.result ? reviewIdsIn(other.result) : [];
    if (named.length > 0 || writtenFor === task.id) return named.includes(candidate.id);
    return (
      other.review?.headSha === candidate.commitId &&
      at >= openedAt(other) &&
      at <= Date.parse(other.closedAt ?? other.updatedAt)
    );
  });
}

/**
 * The logins whose reviews count on a PR opened by `opener` (#337). With a PR
 * author app set, that app's never do, nor any app's on a PR it opened; with
 * no known opener, nobody's do. A person's login may still review its own PR:
 * agents of both sides post through it.
 */
export function countingReviewersForOpener(
  opener: string | null | undefined,
  authors: readonly string[],
  prAuthorApp: string | undefined,
): readonly string[] {
  if (prAuthorApp === undefined) return authors;
  const login = opener?.toLowerCase();
  if (!login) return [];
  return authors.filter(
    (author) => author !== prAuthorApp && !(author === login && author.endsWith('[bot]')),
  );
}

/**
 * The logins whose reviews count on this PR (#337). Rejects when GitHub can't
 * be asked.
 */
export async function countingReviewers(
  { repo, prNumber }: Pick<ReviewRef, 'repo' | 'prNumber'>,
  { github, authors, prAuthorApp }: Omit<PostedReviewSource, 'tasks'>,
): Promise<readonly string[]> {
  if (prAuthorApp === undefined) return authors;
  if (!github) throw new Error('no GitHub client');
  const pr = await github.getPullRequest(repo, prNumber);
  return countingReviewersForOpener(pr?.author, authors, prAuthorApp);
}

/**
 * The newest marked review by a trusted author at an auto-approved task's
 * head SHA, submitted since the task was opened and not another task's, if
 * any. The one rule for "this review was done": the router's deadlines and a
 * worker's completion (#315) both use it. Rejects when GitHub can't be asked.
 */
export async function findPostedReview(
  task: TaskRecord,
  source: PostedReviewSource,
): Promise<PullRequestReviewSummary | undefined> {
  const { review } = task;
  const { github, tasks } = source;
  if (!review || !github) throw new Error('no GitHub client');
  const authors = await countingReviewers(review, source);
  const reviews = await github.listPullRequestReviews(review.repo, review.prNumber);
  const completed = tasks.completedReviewsOfPr(task);
  return reviews
    .filter(
      (candidate) =>
        candidate.state !== 'PENDING' &&
        candidate.commitId === review.headSha &&
        candidate.body.includes(REVIEW_MARKER) &&
        // The marker is public, so anyone can copy it: only a named login counts.
        candidate.author !== null &&
        authors.includes(candidate.author.toLowerCase()) &&
        Date.parse(candidate.submittedAt) >= openedAt(task) &&
        !isAnothersReview(candidate, task, completed),
    )
    .sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))[0];
}

/**
 * What `onClaimTimeout` did: true when it dealt with the review, false when
 * it has nothing to offer, or why no worker could take it.
 */
export type ClaimTimeoutResult = boolean | 'skipped_unavailable' | 'worker_failed';

/** What `tick` needs, beyond choosing a reviewer. */
export interface ReviewFollowUp {
  store: Store;
  events: Pick<TaskEvents, 'moved' | 'reviewFallback' | 'reviewExhausted'>;
  github: PostedReviewSource['github'];
  /** Whose GitHub reviews may complete a task (#321). */
  reviewAuthors: readonly string[];
  /** The app that opens agents' PRs (#337); undefined: none does. */
  prAuthorApp: string | undefined;
  /** Wakes a session's held wait_for_reply when a notice arrives for it. */
  wake: (sessionId: string) => void;
  log: Logger;
  /**
   * A review nobody claimed in time: true when it was dealt with (a worker
   * started), so it stays where it is. Asked again each tick while unclaimed,
   * and passed on if it takes over `hookMs`; what it does later must check
   * that the review hasn't moved.
   */
  onClaimTimeout?: (task: TaskRecord) => ClaimTimeoutResult | Promise<ClaimTimeoutResult>;
  /** Whether a holder is a read-only worker whose run is over: its review is followed up at once. */
  workerEnded?: (sessionId: string) => boolean;
}

type SkippedWorker = Exclude<ClaimTimeoutResult, boolean>;

/** `work`, or a rejection after `ms`; `work` itself carries on. */
async function withTimeout<T>(work: T | Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(message)), ms);
    timer.unref();
  });
  try {
    return await Promise.race([work, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** When an unclaimed task was last opened to a platform. */
const waitingSince = (task: TaskRecord): string => task.openSince ?? task.createdAt;
const openingOf = (task: TaskRecord): string => `${task.id} ${waitingSince(task)}`;

export class ReviewRouter {
  private readonly tasks: TaskStore;
  private readonly budget: QuotaReader;
  private readonly now: () => Date;
  private readonly followUp: ReviewFollowUp | undefined;
  private readonly serves: ServesReview | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** Reviews a tick is waiting on GitHub or the hook for. */
  private readonly following = new Set<string>();
  /** When GitHub first couldn't be asked about an unclaimed review, by `openingOf` it. */
  private readonly unanswered = new Map<string, number>();
  private stopped = false;

  constructor(options: {
    tasks: TaskStore;
    budget: QuotaReader;
    now: () => Date;
    /** Only for the router that ticks. */
    followUp?: ReviewFollowUp;
    /** Left out: every platform counts as able to serve a review. */
    serves?: ServesReview;
  }) {
    this.tasks = options.tasks;
    this.budget = options.budget;
    this.now = options.now;
    this.followUp = options.followUp;
    this.serves = options.serves;
  }

  /** Runs a tick now (deadlines missed while the broker was off) and then every `tickMs`. */
  start(tickMs: number = REVIEW_THRESHOLDS.tickMs): void {
    const safeTick = () => {
      this.tick().catch((error: unknown) => {
        this.followUp?.log('error', 'review tick failed', { error: errorMessage(error) });
      });
    };
    safeTick();
    this.timer = setInterval(safeTick, tickMs);
    this.timer.unref();
  }

  /** A tick still waiting on GitHub or a hook changes nothing after this. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /**
   * Moves on each open auto-approved review whose time ran out: one nobody
   * claimed goes to the next reviewer; a claimed one is completed if its
   * review is on GitHub, else taken back and passed on, at its deadline or
   * once the worker that held it has ended. With nobody left it
   * fails and its creator hears. A review an earlier tick still waits on is
   * left to that tick, so one slow answer holds up no other review.
   */
  async tick(): Promise<void> {
    const { followUp } = this;
    if (!followUp) throw new Error('This ReviewRouter only chooses reviewers');
    if (this.stopped) return;
    const open = this.tasks.listOpenAutoReviewTasks();
    // Claimed, closed or passed on since: that wait is over.
    const waiting = new Set(open.filter(({ holder }) => holder === null).map(openingOf));
    for (const opening of this.unanswered.keys()) {
      if (!waiting.has(opening)) this.unanswered.delete(opening);
    }
    await Promise.all(
      open.map(async (task) => {
        if (this.following.has(task.id)) return;
        this.following.add(task.id);
        try {
          if (task.holder === null) await this.followUnclaimed(task, followUp);
          else await this.followClaimed(task, task.holder, followUp);
        } catch (error) {
          followUp.log('error', 'review follow-up failed', {
            task: task.id,
            error: errorMessage(error),
          });
        } finally {
          this.following.delete(task.id);
        }
      }),
    );
  }

  private async followUnclaimed(task: TaskRecord, followUp: ReviewFollowUp): Promise<void> {
    const since = waitingSince(task);
    if (!this.isPast(since, REVIEW_THRESHOLDS.claimWindowMs)) return;
    let askAgain = false;
    const opening = openingOf(task);
    if (task.review?.attempts.some((attempt) => LATE.has(attempt.outcome))) {
      // An earlier reviewer may have posted after it was given up on.
      try {
        const posted = await this.findPosted(task, followUp);
        this.unanswered.delete(opening);
        if (posted) {
          this.complete(task, posted, since, followUp);
          return;
        }
      } catch (error) {
        this.logGitHubError(task, error, followUp);
        // That review may be there, so with nobody left ask again before
        // failing it, but only for one more claim window from the first error.
        const now = this.now().getTime();
        const first = this.unanswered.get(opening) ?? now;
        this.unanswered.set(opening, first);
        askAgain = now - first < REVIEW_THRESHOLDS.claimWindowMs;
      }
    }
    let refused: SkippedWorker | undefined;
    if (followUp.onClaimTimeout) {
      try {
        const result = await withTimeout(
          followUp.onClaimTimeout(task),
          REVIEW_THRESHOLDS.hookMs,
          'review claim-timeout hook took too long',
        );
        if (result === true) return;
        if (result !== false) refused = result;
      } catch (error) {
        followUp.log('warn', 'review claim-timeout hook failed', {
          task: task.id,
          error: errorMessage(error),
        });
      }
    }
    this.passOn(task, 'claim_timeout', since, followUp, { refused, askAgain });
  }

  private async followClaimed(
    task: TaskRecord,
    holder: string,
    followUp: ReviewFollowUp,
  ): Promise<void> {
    const since = this.tasks.claimedAt(task.id, holder) ?? task.openSince ?? task.createdAt;
    const workerEnded = followUp.workerEnded?.(holder) ?? false;
    if (!workerEnded && !this.isPast(since, REVIEW_THRESHOLDS.reviewDeadlineMs)) return;
    let posted: PullRequestReviewSummary | undefined;
    try {
      posted = await this.findPosted(task, followUp);
    } catch (error) {
      this.logGitHubError(task, error, followUp);
      // Its review may be there, so ask again; but only for one more
      // deadline, or a long outage would hold the review silently.
      if (!this.isPast(since, 2 * REVIEW_THRESHOLDS.reviewDeadlineMs)) return;
    }
    if (posted) this.complete(task, posted, since, followUp);
    else this.passOn(task, workerEnded ? 'worker_failed' : 'review_timeout', since, followUp);
  }

  private findPosted(
    task: TaskRecord,
    { github, reviewAuthors: authors, prAuthorApp }: ReviewFollowUp,
  ): Promise<PullRequestReviewSummary | undefined> {
    return findPostedReview(task, { github, authors, prAuthorApp, tasks: this.tasks });
  }

  private logGitHubError(task: TaskRecord, error: unknown, followUp: ReviewFollowUp): void {
    followUp.log('warn', 'could not check GitHub for a review', {
      task: task.id,
      error: errorMessage(error),
    });
  }

  /** Closes a review that is on GitHub but was never reported, held or taken back. */
  private complete(
    task: TaskRecord,
    posted: PullRequestReviewSummary,
    since: string,
    followUp: ReviewFollowUp,
  ): void {
    const done = followUp.store.transaction(() => {
      const current = this.unchanged(task);
      if (!current?.review) return false;
      // Another task took it since GitHub answered: the next tick looks again.
      if (this.tasks.reviewTaken(current, posted.id)) return false;
      const { repo, prNumber, headSha, attempts } = current.review;
      const { holder } = current;
      this.tasks.recordReviewAttempts(
        task.id,
        attempts.length,
        // Whoever posted it, the platform it waits for now never claimed it.
        this.endedAttempt(
          current,
          holder === null ? 'claim_timeout' : 'completed',
          since,
          followUp,
        ),
      );
      const by = ACTOR.broker;
      const statusMessage = 'Result recorded by the broker.';
      const result = {
        text: `The review of ${repo}#${prNumber} at ${headSha.slice(0, 7)} is on GitHub.`,
        links: [`https://github.com/${repo}/pull/${prNumber}#pullrequestreview-${posted.id}`],
      };
      if (current.state === 'input-required' && holder !== null) {
        // Completed only ever follows working (TASK_TRANSITIONS).
        this.tasks.moveTask(task.id, {
          from: 'input-required',
          to: 'working',
          by,
          expectedHolder: holder,
        });
      }
      const completed =
        holder === null
          ? this.tasks.completeUnclaimedReview(task.id, statusMessage, result)
          : this.tasks.moveTask(task.id, {
              from: 'working',
              to: 'completed',
              by,
              expectedHolder: holder,
              statusMessage,
              result,
            });
      if (!completed) throw new Error(`Could not complete review ${task.id}`);
      this.tasks.addNotice(task.createdBy, task.id, 'completed');
      followUp.events.moved(completed, current.state, by);
      return true;
    });
    if (done) followUp.wake(task.createdBy);
  }

  /**
   * Gives a review to the next reviewer, or fails it when nobody is left.
   * `refused`: why the platform's worker couldn't take it either, recorded
   * after its `claim_timeout`, which uses up the platform's turn.
   * `askAgain`: with nobody left, leave it as it is for the next tick.
   */
  private passOn(
    task: TaskRecord,
    outcome: 'claim_timeout' | 'review_timeout' | 'worker_failed',
    since: string,
    followUp: ReviewFollowUp,
    { refused, askAgain = false }: { refused?: SkippedWorker | undefined; askAgain?: boolean } = {},
  ): void {
    if (this.stopped) return; // The store may already be closed.
    const exhausted = followUp.store.transaction(() => {
      const current = this.unchanged(task);
      if (!current?.review) return false;
      const { authorPlatform, attempts } = current.review;
      const from = current.targetPlatform;
      const spent = attempts.filter((attempt) => SPENT.has(attempt.outcome));
      const { next, skipped } = this.nextReviewer(
        authorPlatform,
        current.targetProject,
        new Set([from, ...spent.map((attempt) => attempt.platform)]),
        barredClaimers(this.tasks, current),
      );
      if (!next && askAgain) return false;
      const ended = [
        this.endedAttempt(current, outcome, since, followUp),
        ...(refused ? [this.instantAttempt(from, 'worker', refused)] : []),
        ...skipped,
      ];
      const by = ACTOR.broker;
      const held = current.holder === null ? {} : { expectedHolder: current.holder };

      if (next) {
        if (current.state !== 'submitted') {
          // The last holder's note isn't for the next one.
          const release = {
            from: current.state,
            to: 'submitted',
            by,
            statusMessage: null,
          } as const;
          this.tasks.moveTask(task.id, { ...release, ...held });
        }
        const moved = this.tasks.advanceReviewTarget(task.id, attempts.length, next, ...ended);
        // Throwing undoes the release too.
        if (!moved) throw new Error(`Could not pass on review ${task.id}`);
        followUp.events.reviewFallback(moved, from, next, outcome);
        return false;
      }
      this.tasks.recordReviewAttempts(task.id, attempts.length, ...ended);
      const failed = this.tasks.moveTask(task.id, {
        from: current.state,
        to: 'failed',
        by,
        ...held,
        statusMessage:
          'No reviewer completed it: every platform was tried, is full or is low on quota.',
      });
      if (!failed) throw new Error(`Could not fail exhausted review ${task.id}`);
      this.tasks.addNotice(task.createdBy, task.id, 'failed');
      followUp.events.reviewExhausted(failed);
      return true;
    });
    if (exhausted) followUp.wake(task.createdBy);
  }

  /**
   * The task as it is now, or undefined when it changed since the tick read
   * it (claimed, closed, given back, moved on) or the router stopped.
   */
  private unchanged(task: TaskRecord): TaskRecord | undefined {
    if (this.stopped) return undefined;
    const current = this.tasks.getTask(task.id);
    return current &&
      current.state === task.state &&
      current.holder === task.holder &&
      current.openSince === task.openSince &&
      current.review?.attempts.length === task.review?.attempts.length
      ? current
      : undefined;
  }

  private endedAttempt(
    task: TaskRecord,
    outcome: NonNullable<ReviewAttempt['outcome']>,
    startedAt: string,
    followUp: ReviewFollowUp,
  ): ReviewAttempt {
    const holder = task.holder === null ? undefined : followUp.store.getSession(task.holder);
    return {
      platform: task.targetPlatform,
      route: holder?.surface === 'worker' ? 'worker' : 'session',
      startedAt,
      endedAt: this.now().toISOString(),
      outcome,
    };
  }

  private isPast(since: string, limitMs: number): boolean {
    return this.now().getTime() - Date.parse(since) > limitMs;
  }

  /**
   * The best platform left for a review, and an attempt for each one passed
   * over. `spent`: platforms already considered. `excluded`: sessions that may
   * not claim it.
   */
  private nextReviewer(
    authorPlatform: Platform,
    project: string,
    spent: ReadonlySet<Platform>,
    excluded: ReadonlySet<string>,
  ): { next: Platform | undefined; skipped: ReviewAttempt[] } {
    const openCounts: Partial<Record<Platform, number>> = {};
    for (const platform of REVIEW_PLATFORM_TIEBREAK) {
      openCounts[platform] = this.tasks.countOpenForTarget({ platform, project }, authorPlatform);
    }
    const { ranked, skipped } = rankReviewCandidates(
      spent,
      this.budget,
      openCounts,
      (platform) => this.serves?.(platform, project, excluded) ?? true,
    );
    return {
      next: ranked[0],
      skipped: skipped.map((skip) => this.skippedAttempt(skip.platform, skip.outcome)),
    };
  }

  private skippedAttempt(platform: Platform, outcome: SkipOutcome): ReviewAttempt {
    return this.instantAttempt(platform, 'session', outcome);
  }

  /** An attempt that ended as it began: a platform or worker that couldn't be tried. */
  private instantAttempt(
    platform: Platform,
    route: ReviewAttempt['route'],
    outcome: SkipOutcome | SkippedWorker,
  ): ReviewAttempt {
    const at = this.now().toISOString();
    return { platform, route, startedAt: at, endedAt: at, outcome };
  }

  /**
   * The requested target when it has room, else the best other platform's
   * pool for `project`. Run it in the transaction that stores the task, so
   * the open-task counts can't change in between.
   */
  selectInitialTarget<Target extends ReviewTarget>(
    initialTarget: Target,
    authorPlatform: Platform,
    project: string,
    excluded: ReadonlySet<string> = new Set(),
  ): InitialSelection<Target> {
    const requested = initialTarget.platform;
    const outcome = skipReason(
      this.tasks.countOpenForTarget(initialTarget, authorPlatform),
      tightestUsed(requested, this.budget),
    );
    if (!outcome) return { target: initialTarget, attempts: [] };

    const { next, skipped } = this.nextReviewer(
      authorPlatform,
      project,
      new Set([requested]),
      excluded,
    );
    return {
      target: next ? { platform: next, project } : null,
      attempts: [this.skippedAttempt(requested, outcome), ...skipped],
    };
  }
}
