import type { ApprovalOutcome } from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';

export type Payload = Record<string, unknown>;

/**
 * One app's hook dialect: how its payloads map to the broker's canonical
 * events and fields, which payloads are subagents (dropped before any repo
 * walk or `/hook` call), and what its hooks print. Declarative on purpose: a
 * new platform or app version is a new entry, not another `if` in
 * `hook-extract.ts`.
 */
export interface HookDialect {
  readonly platform: Platform;
  /** Payload keys holding the app's own session ID, first match wins. */
  readonly sessionIdKeys: readonly string[];
  /**
   * Whether this dialect's hooks may print the bus ID as context, and a Stop
   * block. Copilot's stay off until the broker can use them (#173), so its
   * hooks still print nothing.
   */
  readonly context: boolean;
  readonly stopBlocks: boolean;
  normalizeEvent(raw: string): string;
  isSubagent(payload: Payload): boolean;
  toolName(payload: Payload): string | undefined;
  toolInput(payload: Payload): unknown;
  /** The part of a tool's input that is the same on every event of one call; `toolInputHash` covers it. */
  invocationInput(toolName: string | undefined, input: unknown): unknown;
  extractStopActive(payload: Payload): boolean | undefined;
  /** Stdout for added context on `event`, or '' when the event can't take any. */
  renderContext(event: string, context: string): string;
  /** Stdout that keeps the agent going with `reason`. */
  renderStopBlock(reason: string): string;
  /** Stdout for a held PermissionRequest's Slack answer; '' leaves the app prompt. */
  renderPermission(outcome: ApprovalOutcome | undefined): string;
}

export function isRecord(value: unknown): value is Payload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

/** A record as is, a JSON string parsed to a record, else undefined. */
export function parseMcpArguments(raw: unknown): Payload | undefined {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

export function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

const identity = (raw: string): string => raw;
const never = (): boolean => false;

function toolCallOf(payload: Payload): Payload | undefined {
  return isRecord(payload.toolCall) ? payload.toolCall : undefined;
}

const claudeStyleToolName = (payload: Payload): string | undefined =>
  str(payload.tool_name) ?? str(toolCallOf(payload)?.name);

const claudeStyleToolInput = (payload: Payload): unknown =>
  payload.tool_input ?? toolCallOf(payload)?.args;

const wholeInput = (_toolName: string | undefined, input: unknown): unknown => input;

/**
 * Codex adds approval fields (`description`, `sandbox_permissions`) to a shell
 * call's PermissionRequest, while its PostToolUse has only `{ command }`, so
 * the command alone identifies the call (#262).
 */
function codexInvocationInput(toolName: string | undefined, input: unknown): unknown {
  const command = toolName === 'Bash' && isRecord(input) ? str(input.command) : undefined;
  return command === undefined ? input : { command };
}

const snakeStopActive = (payload: Payload): boolean | undefined =>
  typeof payload.stop_hook_active === 'boolean' ? payload.stop_hook_active : undefined;

/**
 * Antigravity keeps `continuationActive: false` on continued Stop hooks while
 * incrementing `executionNum` (0 -> 1 -> ...), so either counts as active (AG6).
 */
function antigravityStopActive(payload: Payload): boolean | undefined {
  const snake = snakeStopActive(payload);
  if (snake !== undefined) return snake;
  const hasContinuation = typeof payload.continuationActive === 'boolean';
  const executionNum = nonNegativeInt(payload.executionNum);
  if (!hasContinuation && executionNum === undefined) return undefined;
  return payload.continuationActive === true || (executionNum !== undefined && executionNum > 0);
}

/**
 * Antigravity subagents fire lifecycle hooks with their own `conversationId`
 * and their parent's `rootConversationId` (AG8).
 */
function antigravitySubagent(payload: Payload): boolean {
  const conversationId = str(payload.conversationId);
  const rootConversationId = str(payload.rootConversationId);
  return (
    conversationId !== undefined &&
    rootConversationId !== undefined &&
    conversationId !== rootConversationId
  );
}

/**
 * Copilot CLI subagent events carry a non-empty `parentAgentId` (or Claude-compat
 * `parent_agent_id`); top-level events omit it. Whether top-level ones send
 * `""` or `null` is unverified (#191), and a non-empty string is safe for all.
 */
function copilotSubagent(payload: Payload): boolean {
  return (str(payload.parentAgentId) ?? str(payload.parent_agent_id)) !== undefined;
}

const COPILOT_EVENTS: Readonly<Record<string, string>> = {
  sessionStart: 'SessionStart',
  userPromptSubmitted: 'UserPromptSubmit',
  preToolUse: 'PreToolUse',
  postToolUse: 'PostToolUse',
  permissionRequest: 'PermissionRequest',
  agentStop: 'Stop',
  sessionEnd: 'SessionEnd',
};

const CLAUDE_CONTEXT_EVENTS: ReadonlySet<string> = new Set(['SessionStart', 'UserPromptSubmit']);

function claudeContext(event: string, context: string): string {
  if (!CLAUDE_CONTEXT_EVENTS.has(event)) return '';
  return JSON.stringify({
    hookSpecificOutput: { hookEventName: event, additionalContext: context },
  });
}

const blockDecision = (reason: string): string => JSON.stringify({ decision: 'block', reason });

/** Allow only for `approved`, deny for `denied`, else nothing. Never `updatedInput` (A5). */
function claudePermission(outcome: ApprovalOutcome | undefined): string {
  const decision =
    outcome === 'approved'
      ? { behavior: 'allow' }
      : outcome === 'denied'
        ? { behavior: 'deny', message: 'Denied from Slack.' }
        : undefined;
  if (!decision) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
}

const noPermission = (): string => '';

const CLAUDE_STYLE = {
  sessionIdKeys: ['session_id', 'sessionId'],
  context: true,
  stopBlocks: true,
  normalizeEvent: identity,
  isSubagent: never,
  toolName: claudeStyleToolName,
  toolInput: claudeStyleToolInput,
  invocationInput: wholeInput,
  extractStopActive: snakeStopActive,
  renderContext: claudeContext,
  renderStopBlock: blockDecision,
  renderPermission: claudePermission,
} as const satisfies Omit<HookDialect, 'platform'>;

export const HOOK_DIALECTS: Readonly<Record<Platform, HookDialect>> = {
  claude: { platform: 'claude', ...CLAUDE_STYLE },
  codex: { platform: 'codex', ...CLAUDE_STYLE, invocationInput: codexInvocationInput },
  antigravity: {
    platform: 'antigravity',
    sessionIdKeys: ['conversationId', 'session_id', 'sessionId'],
    context: true,
    stopBlocks: true,
    normalizeEvent: identity,
    isSubagent: antigravitySubagent,
    toolName: claudeStyleToolName,
    toolInput: claudeStyleToolInput,
    invocationInput: wholeInput,
    extractStopActive: antigravityStopActive,
    renderContext: (event, context) =>
      event === 'SessionStart' || event === 'PreInvocation'
        ? JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: context } }] })
        : '',
    renderStopBlock: (reason) => JSON.stringify({ decision: 'continue', reason }),
    renderPermission: noPermission,
  },
  copilot: {
    platform: 'copilot',
    sessionIdKeys: ['sessionId', 'session_id'],
    // Off until the broker can use them (#173).
    context: false,
    stopBlocks: false,
    normalizeEvent: (raw) => COPILOT_EVENTS[raw] ?? raw,
    isSubagent: copilotSubagent,
    toolName: (payload) => str(payload.toolName) ?? str(payload.tool_name),
    // `toolArgs` (a record, or a JSON string); `toolInput` on permissionRequest.
    toolInput: (payload) =>
      parseMcpArguments(payload.toolArgs) ?? payload.toolInput ?? payload.tool_input,
    invocationInput: wholeInput,
    // `stop_hook_active` stays snake_case in the camelCase payloads (S1.2).
    extractStopActive: (payload) =>
      snakeStopActive(payload) ??
      (typeof payload.stopHookActive === 'boolean' ? payload.stopHookActive : undefined),
    // #173 must verify these top-level shapes live before switching them on.
    // Top-level shapes (S1.2): no `hookSpecificOutput` wrapper, and
    // userPromptSubmitted output is dropped by Copilot, so only SessionStart.
    renderContext: (event, context) =>
      event === 'SessionStart' ? JSON.stringify({ additionalContext: context }) : '',
    renderStopBlock: blockDecision,
    renderPermission: noPermission,
  },
};

/**
 * What a call with no platform reads: the union of today's keys, so callers
 * outside `runHook` (and older tests) keep their behavior. The `platform` field
 * is a placeholder (the Claude-style reading), not a claim about the payload.
 */
export const GENERIC_DIALECT: HookDialect = {
  ...CLAUDE_STYLE,
  platform: 'claude',
  sessionIdKeys: ['session_id', 'sessionId', 'conversationId'],
  isSubagent: antigravitySubagent,
  extractStopActive: antigravityStopActive,
};

export function dialectFor(platform: Platform | undefined): HookDialect {
  return platform ? HOOK_DIALECTS[platform] : GENERIC_DIALECT;
}
