/**
 * What a task's creator may say about the work (#273, docs/task-usage.md):
 * fixed forms only, so none of it can carry a sentence to another agent.
 */

export const WORK_TYPES = [
  'scheduled',
  'pr-review',
  'self-check',
  'review-response',
  'commit-pr-text',
  'repo-chores',
  'security',
  'architecture',
  'planning',
  'research',
  'tests',
  'debugging',
  'bug-fix',
  'refactor',
  'deps-migration',
  'infra-ci',
  'data-sql',
  'ui-a11y',
  'scripting',
  'docs-rules',
  'exploration',
  'interactive',
  'feature',
] as const;

export const WORK_TIERS = ['trivial', 'standard', 'hard'] as const;

/** A GitHub issue or PR as `owner/repo#12`, after lower-casing. */
export const ISSUE_REF = /^[a-z0-9-]{1,39}\/[a-z0-9._-]{1,100}#[1-9][0-9]{0,6}$/;

/**
 * A quota window's name, for `report_usage` and a task's estimate. An agent's
 * words, shown in Slack and on other agents' cards: letters, digits, spaces
 * and `· - /` only, plus a `.` between digits (a model version, "Opus 5.5"),
 * so it can't format, mention, hide text (control, bidi, zero-width) or close
 * a card's parenthesis and add a forged sentence (#122 review).
 */
export const WINDOW_LABEL = {
  maxChars: 40,
  pattern: /^(?:[\p{L}\p{N} ·\-/]|(?<=\p{N})\.(?=\p{N}))+$/u,
  rule: 'letters, digits, spaces, · - / and a . between digits only',
} as const;

/**
 * A task's `model` and `effort` (#177): they reach the worker's ACP
 * `session/set_config_option`, so only short lower-case names pass.
 */
export const MODEL_NAME = /^[a-z0-9][a-z0-9.-]{0,39}$/;

/**
 * Tokens a session used at one model and effort (#360). `input` leaves out
 * cached input, and `reasoning` is a part of `output`.
 */
export interface TokenTotals {
  model: string;
  effort: string | null;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning: number;
}

/**
 * What its creator expects a task to use: a share of one quota window
 * (`window` and `percent`, 0-100, always together), tokens, or both.
 */
export interface UsageEstimate {
  window?: string | undefined;
  percent?: number | undefined;
  /** Input, output and cache writes, without cache reads (#360). */
  tokens?: number | undefined;
}

export interface TaskWork {
  workType: (typeof WORK_TYPES)[number] | null;
  workTier: (typeof WORK_TIERS)[number] | null;
  issueRef: string | null;
  estimate: UsageEstimate | null;
}

/** The same, as a caller gives it: any part left out is unknown. */
export type TaskWorkInput = { [K in keyof TaskWork]?: TaskWork[K] | undefined };
