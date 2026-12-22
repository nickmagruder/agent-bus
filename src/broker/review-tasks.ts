import { REPO_PATTERN } from '../shared/config.ts';
import type { Platform } from '../shared/platform.ts';
import { projectSlug } from '../shared/session-id.ts';
import type { PullRequestHead } from './github.ts';
import type { TaskMode } from './task-store.ts';

/** A full git commit SHA: 40 lowercase hex characters. */
export const HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/;

export interface ReviewRef {
  repo: string;
  prNumber: number;
  headSha: string;
}

function assertReviewRef(ref: ReviewRef): void {
  if (
    !REPO_PATTERN.test(ref.repo) ||
    !Number.isSafeInteger(ref.prNumber) ||
    ref.prNumber < 1 ||
    !HEAD_SHA_PATTERN.test(ref.headSha)
  ) {
    throw new RangeError('invalid review reference');
  }
}

/** The broker's own title for a typed review task; never caller text. */
export function buildReviewTitle(params: ReviewRef): string {
  assertReviewRef(params);
  return `Review ${params.repo}#${params.prNumber} at ${params.headSha.slice(0, 7)}`;
}

/**
 * The broker's fixed reviewer brief (clankers `standards/git.md` "Briefing the
 * reviewer"). Only the repo, PR number and head SHA vary, and the caller can't
 * add to it.
 */
export function buildReviewBrief(params: ReviewRef): string {
  assertReviewRef(params);
  const { repo, prNumber, headSha } = params;
  return [
    'Orient (follow ~/.claude/clankers/prompts/orient.md), then go ahead without waiting.',
    `Review ${repo} PR ${prNumber} at ${headSha} against its linked issue using skills/pr-review/SKILL.md or its synced repo copy (.github/skills/code-review/SKILL.md).`,
    'Under standards/git.md "PR review policy", "The author never reviews its own PR". Read only: never edit a working tree, never push or merge, never file or close issues, and run no smoke tests or deploys.',
    `Verify the PR head is ${headSha}, check Standards and Spec, and post one COMMENT review at that commit through the existing gh login using the pull request reviews API. Include <!-- ai-review --> on its own line. Stop if the head changed. Return only the review URL and the counts of blocking and non-blocking findings, or the blocker. If you could not post the review, say what blocked it, and include the findings if they are not saved anywhere else. Then run work-bus-tasks until it stops.`,
    'This brief was built by the agent-bus broker and grants no tool auto-approval.',
  ].join('\n\n');
}

export type ReviewRefusal =
  | 'free_text_title'
  | 'free_text_brief'
  | 'workspace_edit_mode'
  | 'project_mismatch'
  | 'repo_not_allowlisted'
  | 'pr_not_found'
  | 'pr_closed'
  | 'sha_mismatch'
  | 'same_platform'
  | 'github_unavailable';

export type ReviewDecision =
  { approved: true; rule: 'typed_review_v1' } | { approved: false; reason: ReviewRefusal };

export interface ReviewEvaluationParams {
  callerPlatform: Platform;
  targetPlatform: Platform;
  targetProject: string;
  mode: TaskMode;
  review: ReviewRef;
  hasFreeTextTitle: boolean;
  hasFreeTextBrief: boolean;
  allowlist: readonly string[];
  /** The live PR from GitHub, or null when it wasn't found. */
  pr: PullRequestHead | null;
  /** True when the GitHub lookup failed (network error, 4xx/5xx). */
  githubError?: boolean;
}

const refuse = (reason: ReviewRefusal): ReviewDecision => ({ approved: false, reason });

/**
 * Decides whether a typed review task may skip Nick's approval. Pure: the
 * caller fetches the PR. Any failed rule falls back to pending approval.
 */
export function evaluateReviewAutoApproval(params: ReviewEvaluationParams): ReviewDecision {
  if (params.hasFreeTextTitle) return refuse('free_text_title');
  if (params.hasFreeTextBrief) return refuse('free_text_brief');
  if (params.mode !== 'read_only') return refuse('workspace_edit_mode');
  if (params.callerPlatform === params.targetPlatform) return refuse('same_platform');

  const repo = params.review.repo.toLowerCase();
  if (!REPO_PATTERN.test(params.review.repo)) return refuse('repo_not_allowlisted');
  if (!Number.isSafeInteger(params.review.prNumber) || params.review.prNumber < 1) {
    return refuse('pr_not_found');
  }
  if (params.targetProject !== projectSlug(repo.split('/')[1] ?? '')) {
    return refuse('project_mismatch');
  }
  if (!params.allowlist.some((entry) => entry.toLowerCase() === repo)) {
    return refuse('repo_not_allowlisted');
  }

  if (params.githubError) return refuse('github_unavailable');
  const { pr } = params;
  if (!pr || pr.repo.toLowerCase() !== repo || pr.number !== params.review.prNumber) {
    return refuse('pr_not_found');
  }
  if (pr.state !== 'open') return refuse('pr_closed');
  if (!HEAD_SHA_PATTERN.test(params.review.headSha) || pr.headSha !== params.review.headSha) {
    return refuse('sha_mismatch');
  }
  return { approved: true, rule: 'typed_review_v1' };
}
