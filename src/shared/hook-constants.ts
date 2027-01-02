/**
 * The parts of the hook protocol the hook CLI needs at run time, and the types
 * it shares with the broker. No imports but types: the hook starts once per
 * event, and loading `zod` adds much to its start time (#511). The schemas are
 * in `hook-protocol.ts`, which re-exports everything here.
 */

/** Where the broker listens unless `AGENT_BUS_PORT` says otherwise. */
export const DEFAULT_PORT = 47823;

export const HOOK_LIMITS = {
  id: 200,
  name: 200,
  path: 1000,
  text: 2000,
} as const;

/**
 * How much of a long final message's end is kept: it holds the question to me,
 * with its options and recommendation (#341). The snippet in the thread needs
 * only the start.
 */
const TAIL_CHARS = 1_600;
const CUT_AT = HOOK_LIMITS.text - TAIL_CHARS - 1;

/** Cuts the middle out of a final message that is too long to send. */
export function clipMessage(message: string): string {
  if (message.length <= HOOK_LIMITS.text) return message;
  return `${message.slice(0, CUT_AT)}…${message.slice(-TAIL_CHARS)}`;
}

/** Whether `clipMessage` cut this message. */
export function wasClipped(message: string): boolean {
  return message.length === HOOK_LIMITS.text && message[CUT_AT] === '…';
}

/** Where a hook's app runs, when the hook command says (`--surface`); the broker assumes `desktop` otherwise. */
export const HOOK_SURFACES = ['desktop', 'cli'] as const;

export type HookSurface = (typeof HOOK_SURFACES)[number];

/**
 * The desktop app's own ID for a Claude Code session, which it puts in the
 * session's environment. Not the hook payload's `session_id`.
 */
export const HOST_SESSION_ID =
  /^local_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * What one `/approval` round answers (Phase 4): the approval's closed state,
 * `unknown` for an ID the caller can't wait on, or `waiting` (this round
 * ended; ask again).
 */
export const APPROVAL_OUTCOMES = [
  'approved',
  'denied',
  'cancelled',
  'expired',
  'unknown',
  'waiting',
] as const;

export type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number];

export interface ApprovalResponse {
  outcome: ApprovalOutcome;
}

export interface HookResponse {
  session: string;
  action: string;
  /** SessionStart, and UserPromptSubmit / PreInvocation until delivered: the bus ID as added context. */
  context?: string;
  /** Stop with action `blocked`: my Slack replies, for `{"decision":"block"|"continue","reason":…}`. */
  reason?: string;
  /** PermissionRequest held with remote approvals on: the approval to wait on at `/approval`. */
  approvalId?: string;
}
