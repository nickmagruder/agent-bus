import type { Platform } from '../shared/platform.ts';
import type { Budget } from './budget.ts';
import type { ReviewAttempt, TaskStore } from './task-store.ts';
// Cyclic with tasks.ts, so read only when called, never while loading.
import { TASK_LIMITS } from './tasks.ts';

/**
 * Picks who reviews an auto-approved PR review (#200): the reviewer its
 * author asked for when that one has room, else the platform with the most
 * quota left. Never the author's own platform.
 */
export const REVIEW_THRESHOLDS = {
  /** A platform with any window used more than this (unrounded) is skipped. */
  maxUsedPercent: 80,
  /** How long a review may wait unclaimed (Task 4b). */
  claimWindowMs: 2 * 60_000,
  /** How long a claimed review may take (Task 4b). */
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

export class ReviewRouter {
  private readonly tasks: TaskStore;
  private readonly budget: QuotaReader;
  private readonly now: () => Date;

  constructor(options: { tasks: TaskStore; budget: QuotaReader; now: () => Date }) {
    this.tasks = options.tasks;
    this.budget = options.budget;
    this.now = options.now;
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

    const unavailable = REVIEW_PLATFORM_TIEBREAK.filter(
      (platform) => barred.has(platform) && platform !== requested && platform !== authorPlatform,
    );
    const openCounts: Partial<Record<Platform, number>> = {};
    for (const platform of REVIEW_PLATFORM_TIEBREAK) {
      openCounts[platform] = this.tasks.countOpenForTarget({ platform, project }, authorPlatform);
    }
    const { ranked, skipped } = rankReviewCandidates(
      authorPlatform,
      new Set([requested, ...unavailable]),
      this.budget,
      openCounts,
    );
    const at = this.now().toISOString();
    const passedOver: SkippedCandidate[] = [
      { platform: requested, outcome },
      ...unavailable.map((platform) => ({ platform, outcome: 'skipped_unavailable' as const })),
      ...skipped,
    ];
    const [next] = ranked;
    return {
      target: next ? { platform: next, project } : null,
      attempts: passedOver.map((skip) => ({
        platform: skip.platform,
        route: 'session',
        startedAt: at,
        endedAt: at,
        outcome: skip.outcome,
      })),
    };
  }
}
