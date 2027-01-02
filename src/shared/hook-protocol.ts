import { z } from 'zod';
import { MODEL_NAME, type TokenTotals } from './task-usage.ts';

/**
 * The hook CLI → broker request (`POST /hook`). The CLI picks these fields
 * out of each app's hook payload and truncates them; the broker validates
 * again and rejects anything larger.
 */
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

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** One entry of a session's token counts (#360): numbers and two plain names, nothing else. */
export const tokenTotalsSchema: z.ZodType<TokenTotals> = z.strictObject({
  model: z.string().regex(MODEL_NAME),
  effort: z.string().regex(MODEL_NAME).nullable(),
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count,
  reasoning: count,
});

const text = (max: number) => z.string().max(max).optional();

export const hookRequestSchema = z.strictObject({
  event: z.string().min(1).max(64),
  appSessionId: z.string().min(1).max(HOOK_LIMITS.id),
  /** Claude desktop only: what its "Open session" link is built from (#479). */
  hostSessionId: z.string().regex(HOST_SESSION_ID).optional(),
  project: text(HOOK_LIMITS.name),
  branch: text(HOOK_LIMITS.name),
  cwd: text(HOOK_LIMITS.path),
  /** The folder holding `.git` (a linked worktree's own folder); approvable edits stay inside it. */
  repoRoot: text(HOOK_LIMITS.path),
  source: text(40),
  notificationType: text(60),
  message: text(HOOK_LIMITS.text),
  toolName: text(HOOK_LIMITS.name),
  toolSummary: text(HOOK_LIMITS.text),
  /** Opaque invocation ID (`tool_use_id`, `call_id`, …) for unambiguous tool correlation (#262). */
  toolCallId: text(HOOK_LIMITS.id),
  /** The event supplied an invocation ID the hook had to discard (over-long or key-shaped); nonsecret (#262). */
  toolIdRejected: z.boolean().optional(),
  /** SHA-256 hex digest of the tool name and the dialect's `invocationInput`, when non-empty (#262). */
  toolInputHash: z
    .string()
    .regex(/^[0-9a-f]{64}$/)
    .optional(),
  /** A browser `computer` call's `action` argument, as given (only for those tools). */
  toolAction: z
    .string()
    .regex(/^[a-z_]{1,32}$/)
    .optional(),
  lastMessage: text(HOOK_LIMITS.text),
  stopHookActive: z.boolean().optional(),
  /** Antigravity PreInvocation turn step counter (0 on first call of a user turn). */
  invocationNum: z.number().int().min(0).optional(),
  /** Set by `--surface` (or `AGENT_BUS_HOOK_SURFACE`); absent means the broker keeps what it knows. */
  surface: z.enum(HOOK_SURFACES).optional(),
  /** Codex `SessionStart` with `transcript_path` `null` or `""` (no rollout file): ephemeral helper (#259). */
  ephemeral: z.boolean().optional(),
  /** Fired inside a subagent (Claude Code, Codex `agent_id`): not the session's own activity (#341). */
  subagent: z.boolean().optional(),
  /** `SessionStart` and `Stop`: the session's running totals; absent means unknown (#360). */
  tokens: z.array(tokenTotalsSchema).max(8).optional(),
});

export type HookRequest = z.infer<typeof hookRequestSchema>;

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

/**
 * The hook CLI → broker request (`POST /approval`): one round of waiting on
 * the approval `/hook` handed back. The app session ID ties it to the hook's
 * own session; any other session's approval answers `unknown`.
 */
export const approvalRequestSchema = z.strictObject({
  approvalId: z.string().regex(/^ap-[0-9a-f]{12}$/),
  appSessionId: z.string().min(1).max(HOOK_LIMITS.id),
});

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;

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
