import { z } from 'zod';
import { HOOK_LIMITS, HOOK_SURFACES, HOST_SESSION_ID } from './hook-constants.ts';
import { MODEL_NAME, type TokenTotals } from './task-usage.ts';

export * from './hook-constants.ts';

/**
 * The hook CLI → broker request (`POST /hook`). The CLI picks these fields
 * out of each app's hook payload and truncates them; the broker validates
 * again and rejects anything larger.
 */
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
  /** A finished Claude call's run time, without its permission prompt (#465). */
  durationMs: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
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
 * The hook CLI → broker request (`POST /approval`): one round of waiting on
 * the approval `/hook` handed back. The app session ID ties it to the hook's
 * own session; any other session's approval answers `unknown`.
 */
export const approvalRequestSchema = z.strictObject({
  approvalId: z.string().regex(/^ap-[0-9a-f]{12}$/),
  appSessionId: z.string().min(1).max(HOOK_LIMITS.id),
});

export type ApprovalRequest = z.infer<typeof approvalRequestSchema>;
