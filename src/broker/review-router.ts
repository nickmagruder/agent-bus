import type { Platform } from '../shared/platform.ts';
import type { Budget } from './budget.ts';
import type { GitHubApi, PullRequestReviewSummary } from './github.ts';
import { errorMessage, type Logger } from './log.ts';
import type { Store } from './store.ts';
import type { TaskEvents } from './task-slack.ts';
import { ACTOR, type ReviewAttempt, type TaskRecord, type TaskStore } from './task-store.ts';
// Cyclic with tasks.ts, so read only when called, never while loading.
import { loopingPlatforms, TASK_LIMITS } from './tasks.ts';

/**
 * Picks who reviews an auto-approved PR review (#200): the reviewer its
 * author asked for when that one has room, else the platform with the most
 * quota left. Never the author's own platform. `tick` then moves on a review
 * nobody claims or finishes in time.
 */
export const REVIEW_THRESHOLDS = {
  /** A platform with any window used more than this (unrounded) is skipped. */
  maxUsedPercent: 80,
  /** How long a review may wait unclaimed before the next reviewer gets it. */
  claimWindowMs: 2 * 60_000,
  /** How long a claimed review may take, from the claim. */
  reviewDeadlineMs: 15 * 60_000,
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
  'skipped_queue' | 'skipped_quota' | 'skipped_unavailable'
>;

interface SkippedCandidate {
  platform: Platform;
  outcome: SkipOutcome;
}

type QuotaReader = Pick<Budget, 'quota'>;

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
 * Orders the platforms that could take a review: known quota first, by the
 * most left in the tightest window, then unknown or stale quota; ties go by
 * `REVIEW_PLATFORM_TIEBREAK`. The author's platform and those in `tried` are
 * left out; `skipped` holds the rest with no room, and why.
 */
export function rankReviewCandidates(
  authorPlatform: Platform,
  tried: ReadonlySet<Platform>,
  budget: QuotaReader,
  openCounts: OpenCounts,
): { ranked: Platform[]; skipped: SkippedCandidate[] } {
  const fits: { platform: Platform; used: number }[] = [];
  const skipped: SkippedCandidate[] = [];
  for (const platform of REVIEW_PLATFORM_TIEBREAK) {
    if (platform === authorPlatform || tried.has(platform)) continue;
    const used = tightestUsed(platform, budget);
    const outcome = skipReason(openCounts[platform] ?? 0, used);
    if (outcome) skipped.push({ platform, outcome });
    // Unknown sorts after any known fit, which is at most 80.
    else fits.push({ platform, used: used ?? Number.MAX_VALUE });
  }
  // The sort is stable, so equal candidates keep the tie-break order.
  fits.sort((a, b) => a.used - b.used);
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

/** A reviewer who posts through Nick's `gh` login marks the review with this. */
const REVIEW_MARKER = '<!-- ai-review -->';

/** Attempts that used up a platform's turn; one only skipped may have room by now. */
const SPENT: ReadonlySet<ReviewAttempt['outcome']> = new Set([
  'claim_timeout',
  'review_timeout',
  'worker_failed',
]);

/** What `tick` needs, beyond choosing a reviewer. */
export interface ReviewFollowUp {
  store: Store;
  events: Pick<TaskEvents, 'moved' | 'reviewFallback' | 'reviewExhausted'>;
  github: Pick<GitHubApi, 'listPullRequestReviews'> | undefined;
  /** Wakes a session's held wait_for_reply when a notice arrives for it. */
  wake: (sessionId: string) => void;
  log: Logger;
  /**
   * A review nobody claimed in time: true when it was dealt with (#315 starts
   * a worker), so it stays where it is. Asked again each tick while unclaimed.
   */
  onClaimTimeout?: (task: TaskRecord) => boolean | Promise<boolean>;
}

export class ReviewRouter {
  private readonly tasks: TaskStore;
  private readonly budget: QuotaReader;
  private readonly now: () => Date;
  private readonly followUp: ReviewFollowUp | undefined;
  private timer: NodeJS.Timeout | undefined;
  /** Reviews a tick is waiting on GitHub or the hook for. */
  private readonly following = new Set<string>();
  private stopped = false;

  constructor(options: {
    tasks: TaskStore;
    budget: QuotaReader;
    now: () => Date;
    /** Only for the router that ticks. */
    followUp?: ReviewFollowUp;
  }) {
    this.tasks = options.tasks;
    this.budget = options.budget;
    this.now = options.now;
    this.followUp = options.followUp;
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
   * review is on GitHub, else taken back and passed on. With nobody left it
   * fails and its creator hears. A review an earlier tick still waits on is
   * left to that tick, so one slow answer holds up no other review.
   */
  async tick(): Promise<void> {
    const { followUp } = this;
    if (!followUp) throw new Error('This ReviewRouter only chooses reviewers');
    if (this.stopped) return;
    await Promise.all(
      this.tasks.listOpenAutoReviewTasks().map(async (task) => {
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
    const since = task.openSince ?? task.createdAt;
    if (!this.isPast(since, REVIEW_THRESHOLDS.claimWindowMs)) return;
    if (task.review?.attempts.some((attempt) => attempt.outcome === 'review_timeout')) {
      // An earlier reviewer may have posted after its deadline.
      try {
        const posted = await this.postedReview(task, followUp);
        if (posted) {
          this.complete(task, posted, since, followUp);
          return;
        }
      } catch (error) {
        this.logGitHubError(task, error, followUp);
      }
    }
    if (followUp.onClaimTimeout) {
      try {
        if (await followUp.onClaimTimeout(task)) return;
      } catch (error) {
        followUp.log('warn', 'review claim-timeout hook failed', {
          task: task.id,
          error: errorMessage(error),
        });
      }
    }
    this.passOn(task, 'claim_timeout', since, followUp);
  }

  private async followClaimed(
    task: TaskRecord,
    holder: string,
    followUp: ReviewFollowUp,
  ): Promise<void> {
    const since = this.tasks.claimedAt(task.id, holder) ?? task.openSince ?? task.createdAt;
    if (!this.isPast(since, REVIEW_THRESHOLDS.reviewDeadlineMs)) return;
    let posted: PullRequestReviewSummary | undefined;
    try {
      posted = await this.postedReview(task, followUp);
    } catch (error) {
      this.logGitHubError(task, error, followUp);
      // Its review may be there, so ask again; but only for one more
      // deadline, or a long outage would hold the review silently.
      if (!this.isPast(since, 2 * REVIEW_THRESHOLDS.reviewDeadlineMs)) return;
    }
    if (posted) this.complete(task, posted, since, followUp);
    else this.passOn(task, 'review_timeout', since, followUp);
  }

  private logGitHubError(task: TaskRecord, error: unknown, followUp: ReviewFollowUp): void {
    followUp.log('warn', 'could not check GitHub for a review', {
      task: task.id,
      error: errorMessage(error),
    });
  }

  /** The newest marked review at the task's head SHA submitted since it was opened, if any. */
  private async postedReview(
    task: TaskRecord,
    followUp: ReviewFollowUp,
  ): Promise<PullRequestReviewSummary | undefined> {
    const { review } = task;
    if (!review || !followUp.github) throw new Error('no GitHub client');
    const reviews = await followUp.github.listPullRequestReviews(review.repo, review.prNumber);
    // GitHub's times have whole seconds.
    const opened = Math.floor(Date.parse(task.createdAt) / 1000) * 1000;
    return reviews
      .filter(
        (candidate) =>
          candidate.state !== 'PENDING' &&
          candidate.commitId === review.headSha &&
          candidate.body.includes(REVIEW_MARKER) &&
          Date.parse(candidate.submittedAt) >= opened,
      )
      .sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))[0];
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

  /** Gives a review to the next reviewer, or fails it when nobody is left. */
  private passOn(
    task: TaskRecord,
    outcome: 'claim_timeout' | 'review_timeout',
    since: string,
    followUp: ReviewFollowUp,
  ): void {
    const exhausted = followUp.store.transaction(() => {
      const current = this.unchanged(task);
      if (!current?.review) return false;
      const { authorPlatform, attempts } = current.review;
      const from = current.targetPlatform;
      const spent = attempts.filter((attempt) => SPENT.has(attempt.outcome));
      const parent = current.parentId ? this.tasks.getTask(current.parentId) : undefined;
      const { next, skipped } = this.nextReviewer(
        authorPlatform,
        current.targetProject,
        new Set([from, ...spent.map((attempt) => attempt.platform)]),
        loopingPlatforms(followUp.store, this.tasks, parent, current.targetProject),
      );
      const ended = [this.endedAttempt(current, outcome, since, followUp), ...skipped];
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
          'No reviewer completed it: every other platform was tried, is full or is low on quota.',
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
   * over. `spent`: platforms already considered; `barred`: ones whose pool
   * the task rules forbid (Q18).
   */
  private nextReviewer(
    authorPlatform: Platform,
    project: string,
    spent: ReadonlySet<Platform>,
    barred: ReadonlySet<Platform>,
  ): { next: Platform | undefined; skipped: ReviewAttempt[] } {
    const unavailable = REVIEW_PLATFORM_TIEBREAK.filter(
      (platform) => barred.has(platform) && !spent.has(platform) && platform !== authorPlatform,
    );
    const openCounts: Partial<Record<Platform, number>> = {};
    for (const platform of REVIEW_PLATFORM_TIEBREAK) {
      openCounts[platform] = this.tasks.countOpenForTarget({ platform, project }, authorPlatform);
    }
    const { ranked, skipped } = rankReviewCandidates(
      authorPlatform,
      new Set([...spent, ...unavailable]),
      this.budget,
      openCounts,
    );
    return {
      next: ranked[0],
      skipped: [
        ...unavailable.map((platform) => this.skippedAttempt(platform, 'skipped_unavailable')),
        ...skipped.map((skip) => this.skippedAttempt(skip.platform, skip.outcome)),
      ],
    };
  }

  private skippedAttempt(platform: Platform, outcome: SkipOutcome): ReviewAttempt {
    const at = this.now().toISOString();
    return { platform, route: 'session', startedAt: at, endedAt: at, outcome };
  }

  /**
   * The requested target when it has room, else the best other platform's
   * pool for `project`. `barred`: platforms whose pool the task rules forbid
   * here (a hand-back up the task chain, Q18); the requested target has had
   * that check, and a named session may pass where its pool doesn't. Run it in the transaction that stores
   * the task, so the open-task counts can't change in between.
   */
  selectInitialTarget<Target extends ReviewTarget>(
    initialTarget: Target,
    authorPlatform: Platform,
    project: string,
    barred: ReadonlySet<Platform> = new Set(),
  ): InitialSelection<Target> {
    const requested = initialTarget.platform;
    const outcome =
      requested === authorPlatform
        ? 'skipped_unavailable'
        : skipReason(
            this.tasks.countOpenForTarget(initialTarget, authorPlatform),
            tightestUsed(requested, this.budget),
          );
    if (!outcome) return { target: initialTarget, attempts: [] };

    const { next, skipped } = this.nextReviewer(
      authorPlatform,
      project,
      new Set([requested]),
      barred,
    );
    return {
      target: next ? { platform: next, project } : null,
      attempts: [this.skippedAttempt(requested, outcome), ...skipped],
    };
  }
}
