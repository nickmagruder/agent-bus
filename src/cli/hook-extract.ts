import { createHash } from 'node:crypto';
import { redactSessionKeys, SESSION_KEY_IN_TEXT } from '../shared/session-key.ts';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  HOOK_LIMITS,
  type ApprovalOutcome,
  type HookRequest,
  type HookResponse,
  type HookSurface,
} from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';
import {
  dialectFor,
  isRecord,
  nonNegativeInt,
  parseMcpArguments,
  str,
  type Payload,
} from './hook-dialect.ts';
import type { TokenSource } from './session-tokens.ts';

/**
 * Subagent hooks (Antigravity `conversationId !== rootConversationId`, AG8;
 * Copilot CLI `parentAgentId`) are dropped quietly so subagents don't register
 * as sessions, rotate the parent's key or take its Stop replies.
 */
export function isSubagentPayload(payload: unknown, platform?: Platform): boolean {
  return isRecord(payload) && dialectFor(platform).isSubagent(payload);
}

/**
 * The working directory reported by a hook payload: `cwd`, or Antigravity's
 * first non-empty entry in `workspacePaths`.
 */
export function payloadCwd(payload: unknown): string | undefined {
  if (!isRecord(payload)) return undefined;
  return str(payload.cwd) ?? firstString(payload.workspacePaths);
}

/**
 * Picks the fields the broker needs out of an app's hook payload. Prompts,
 * transcripts and full tool input never leave the machine's hook process
 * except as a short tool summary or message snippet.
 */
export function extractHookRequest(
  payload: unknown,
  options: {
    platform?: Platform | undefined;
    event?: string | undefined;
    surface?: HookSurface | undefined;
    repo?: RepoInfo | undefined;
  } = {},
): HookRequest | undefined {
  const dialect = dialectFor(options.platform);
  if (!isRecord(payload) || dialect.isSubagent(payload)) return undefined;
  const rawEvent = options.event ?? str(payload.hook_event_name) ?? str(payload.hookEventName);
  const appSessionId = firstString(dialect.sessionIdKeys.map((key) => payload[key]));
  if (!rawEvent || !appSessionId) return undefined;
  const event = dialect.normalizeEvent(rawEvent);

  const toolName = dialect.toolName(payload);
  const toolInput = dialect.toolInput(payload);
  const { id: toolCallId, rejected: toolIdRejected } = extractToolCallId(payload);
  const request: HookRequest = {
    event: event.slice(0, 64),
    appSessionId: appSessionId.slice(0, HOOK_LIMITS.id),
    project: clip(options.repo?.project, HOOK_LIMITS.name),
    branch: clip(options.repo?.branch, HOOK_LIMITS.name),
    cwd: clip(payloadCwd(payload), HOOK_LIMITS.path),
    repoRoot: clip(options.repo?.root, HOOK_LIMITS.path),
    source: clip(str(payload.source), 40),
    notificationType: clip(str(payload.notification_type), 60),
    message: clip(str(payload.message), HOOK_LIMITS.text),
    toolName: clip(toolName, HOOK_LIMITS.name),
    toolSummary: clip(summarizeToolInput(toolInput, toolName), HOOK_LIMITS.text),
    toolCallId,
    toolIdRejected,
    toolInputHash: hashToolInvocation(toolName, dialect.invocationInput(toolName, toolInput)),
    toolAction: computerAction(toolName, toolInput),
    lastMessage: clipMiddle(str(payload.last_assistant_message), HOOK_LIMITS.text),
    stopHookActive: dialect.extractStopActive(payload),
    invocationNum: nonNegativeInt(payload.invocationNum),
    surface: options.surface,
    ephemeral: isCodexEphemeral(options.platform, payload),
    subagent: str(payload.agent_id) ? true : undefined,
  };
  return Object.fromEntries(
    Object.entries(request).filter(([, value]) => value !== undefined),
  ) as HookRequest;
}

/** What to count the session's tokens from, when this hook sends them (#360). */
export function tokenSource(
  platform: Platform,
  event: string,
  payload: unknown,
): TokenSource | undefined {
  if (!isRecord(payload) || str(payload.agent_id)) return undefined;
  const transcriptPath = str(payload.transcript_path);
  if (!transcriptPath || (platform !== 'claude' && platform !== 'codex')) return undefined;
  if (event !== 'SessionStart' && event !== 'Stop') return undefined;
  const fresh =
    event === 'SessionStart' && (payload.source === 'startup' || payload.source === 'clear');
  return { platform, transcriptPath, fresh };
}

/**
 * Codex Desktop spawns ephemeral `source: "startup"` background helpers with no
 * rollout file (`transcript_path` is `null` or `""`), whereas persisted
 * interactive threads create their rollout file before `SessionStart` (#259).
 * Never forward `transcript_path` itself; surface only this boolean.
 */
function isCodexEphemeral(platform: Platform | undefined, payload: Payload): true | undefined {
  if (platform !== 'codex' || !('transcript_path' in payload)) return undefined;
  return payload.transcript_path === null || payload.transcript_path === '' ? true : undefined;
}

const MAX_HASH_DEPTH = 32;

function extractToolCallId(payload: Payload): { id?: string; rejected?: true } {
  const toolCall = isRecord(payload.toolCall) ? payload.toolCall : undefined;
  const raw =
    str(payload.tool_use_id) ??
    str(payload.toolUseId) ??
    str(payload.call_id) ??
    str(payload.callId) ??
    str(toolCall?.id);
  if (!raw) return {};
  // Never clip or redact an invocation ID into a matchable string: distinct IDs
  // could collapse to the same value. Flag that one was supplied and dropped so
  // the broker never reads the event as carrying no identity (#262).
  if (raw.length > HOOK_LIMITS.id || SESSION_KEY_IN_TEXT.test(raw)) return { rejected: true };
  return { id: raw };
}

/**
 * Deterministic SHA-256 hex digest of the tool name and the input the dialect
 * says identifies the call (`invocationInput`), so the broker
 * can correlate `PermissionRequest` and `PostToolUse` without forwarding raw
 * tool input or relying on clipped display summaries (#262). Bounded and
 * contained so deeply nested JSON never throws or suppresses the hook.
 */
function hashToolInvocation(toolName: string | undefined, input: unknown): string | undefined {
  if (!toolName || input === undefined || input === null) return undefined;
  if (isRecord(input) && Object.keys(input).length === 0) return undefined;
  if (typeof input === 'string' && input.length === 0) return undefined;
  try {
    const serialized = canonicalJson({ toolName, input }, 0);
    if (serialized === undefined) return undefined;
    return createHash('sha256').update(serialized).digest('hex');
  } catch {
    return undefined;
  }
}

function canonicalJson(value: unknown, depth: number): string | undefined {
  if (depth > MAX_HASH_DEPTH) return undefined;
  if (Array.isArray(value)) {
    const items: string[] = [];
    for (const item of value) {
      const part = canonicalJson(item, depth + 1);
      if (part === undefined) return undefined;
      items.push(part);
    }
    return `[${items.join(',')}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    const parts: string[] = [];
    for (const key of keys) {
      const part = canonicalJson(value[key], depth + 1);
      if (part === undefined) return undefined;
      parts.push(`${JSON.stringify(key)}:${part}`);
    }
    return `{${parts.join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * A browser `computer` tool's `action` argument (screenshot, left_click, …),
 * so the broker can tell a look from a click from the call itself, not from
 * the display summary. Only for tools named `mcp__*__computer`, and only a
 * short lowercase word; anything else is left out.
 */
export function computerAction(toolName: string | undefined, input: unknown): string | undefined {
  if (!toolName || !/^mcp__.+__computer$/i.test(toolName) || !isRecord(input)) return undefined;
  const action = input.action;
  return typeof action === 'string' && /^[a-z_]{1,32}$/.test(action) ? action : undefined;
}

/**
 * Arguments never shown in a summary: likely secrets, bulky bodies, or raw
 * `arguments` blobs (such as Antigravity `call_mcp_tool`'s JSON `Arguments`
 * string if `ServerName`/`ToolName` is missing). A bare `key` (or `*_key`) is
 * agent-bus's own session key (#107).
 */
const HIDDEN_ARGUMENT =
  /token|secret|password|passwd|api[_-]?key|(?:^|[_-])keys?(?:$|[_-])|auth|cookie|credential|content|body|(?:^|[_-])arguments(?:$|[_-])/i;

const ARGUMENT_CHARS = 80;
const MAX_ARGUMENTS = 3;
const OWN_TOOL = /\bmcp__agent[-_]bus__/i;

/**
 * The one line of a tool call I'd need to approve it: the command, file or
 * question; otherwise (MCP and other tools) up to three short scalar
 * arguments as `name: value`.
 */
export function summarizeToolInput(input: unknown, toolName?: string): string | undefined {
  if (!isRecord(input)) return undefined;
  for (const key of [
    'command',
    'CommandLine',
    'file_path',
    'path',
    'Path',
    'Target',
    'url',
    'pattern',
  ]) {
    const value = str(input[key]);
    if (value) return value;
  }
  const serverName = cleanOneLine(input.ServerName);
  const mcpToolName = cleanOneLine(input.ToolName);
  if (serverName && mcpToolName) {
    const args = parseMcpArguments(input.Arguments);
    const summary = args ? summarizeArguments(args) : undefined;
    return summary ? `${serverName}/${mcpToolName}: ${summary}` : `${serverName}/${mcpToolName}`;
  }
  const questions = input.questions;
  if (Array.isArray(questions) && isRecord(questions[0])) {
    const question = str(questions[0].question);
    if (question) return question;
  }
  return (
    str(input.description) ??
    summarizeArguments(input, toolName !== undefined && OWN_TOOL.test(toolName))
  );
}

function cleanOneLine(value: unknown): string | undefined {
  const raw = str(value);
  if (!raw) return undefined;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text || SESSION_KEY_IN_TEXT.test(text)) return undefined;
  return text;
}

function summarizeArguments(input: Payload, prioritizeSession = false): string | undefined {
  const parts: string[] = [];
  const entries = Object.entries(input);
  const ordered =
    prioritizeSession && Object.hasOwn(input, 'session')
      ? [['session', input.session] as const, ...entries.filter(([name]) => name !== 'session')]
      : entries;
  for (const [name, value] of ordered) {
    if (parts.length >= MAX_ARGUMENTS) break;
    if (HIDDEN_ARGUMENT.test(name)) continue;
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      continue;
    }
    const text = String(value).replace(/\s+/g, ' ').trim();
    if (SESSION_KEY_IN_TEXT.test(text)) continue;
    if (text) parts.push(`${name}: ${clip(text, ARGUMENT_CHARS)}`);
  }
  return parts.length > 0 ? parts.join('; ') : undefined;
}

/**
 * What the hook prints for the app. SessionStart adds the agent's bus ID as
 * context, and so does UserPromptSubmit (Claude Code / Codex) or PreInvocation
 * (Antigravity) until the broker can tell the agent has it. A Stop the broker
 * `blocked` prints `decision: block` (or `decision: continue` on Antigravity)
 * with my Slack replies as the reason, so the agent keeps going. Everything
 * else prints nothing: permission prompts are never answered from here.
 */
export function renderHookOutput(
  platform: Platform,
  event: string,
  response: HookResponse | undefined,
): string {
  if (!response) return '';
  const dialect = dialectFor(platform);
  if (dialect.context && response.context) {
    const output = dialect.renderContext(event, response.context);
    if (output) return output;
  }
  if (dialect.stopBlocks && event === 'Stop' && response.action === 'blocked' && response.reason) {
    return dialect.renderStopBlock(response.reason);
  }
  return '';
}

/**
 * A PermissionRequest hook's answer from Slack (Phase 4, A6): allow only for
 * `approved`, deny for `denied`, and nothing otherwise, so the app shows its
 * own prompt. Never `updatedInput` or `updatedPermissions` (A5).
 */
export function renderPermissionDecision(
  platform: Platform,
  outcome: ApprovalOutcome | undefined,
): string {
  return dialectFor(platform).renderPermission(outcome);
}

export interface RepoInfo {
  project: string;
  branch: string | undefined;
  /** The folder holding `.git`: in a linked worktree, the worktree's own folder. */
  root: string;
}

/**
 * Finds the git repo containing `cwd` and reads its branch from HEAD without
 * running git. In a linked worktree the project is the main repo's folder.
 */
export function findRepo(cwd: string): RepoInfo | undefined {
  let dir = path.resolve(cwd);
  for (let depth = 0; depth < 40; depth++) {
    const dotGit = path.join(dir, '.git');
    const kind = statKind(dotGit);
    if (kind === 'dir') {
      return { project: path.basename(dir), branch: readBranch(dotGit), root: dir };
    }
    if (kind === 'file') {
      const gitDir = readGitDirPointer(dotGit, dir);
      if (!gitDir) return { project: path.basename(dir), branch: undefined, root: dir };
      const worktrees = `${path.sep}.git${path.sep}worktrees${path.sep}`;
      const at = gitDir.indexOf(worktrees);
      const project = at >= 0 ? path.basename(gitDir.slice(0, at)) : path.basename(dir);
      return { project, branch: readBranch(gitDir), root: dir };
    }
    const parent = path.dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

function readBranch(gitDir: string): string | undefined {
  try {
    const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    const ref = /^ref: refs\/heads\/(.+)$/.exec(head);
    if (ref) return ref[1];
    return /^[0-9a-f]{40}$/.test(head) ? head.slice(0, 7) : undefined;
  } catch {
    return undefined;
  }
}

function readGitDirPointer(dotGitFile: string, dir: string): string | undefined {
  try {
    const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGitFile, 'utf8'));
    return match?.[1] ? path.resolve(dir, match[1].trim()) : undefined;
  } catch {
    return undefined;
  }
}

function statKind(file: string): 'dir' | 'file' | undefined {
  try {
    const stat = statSync(file);
    return stat.isDirectory() ? 'dir' : stat.isFile() ? 'file' : undefined;
  } catch {
    return undefined;
  }
}

function firstString(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const item of value) {
    const text = str(item);
    if (text) return text;
  }
  return undefined;
}

function clip(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/**
 * How much of a long final message's end is kept: it holds the question to me,
 * with its options and recommendation (#341). The snippet in the thread needs
 * only the start.
 */
const TAIL_CHARS = 1_600;

function clipMiddle(value: string | undefined, max: number): string | undefined {
  if (value === undefined || value.length <= max) return value;
  // Before the cut: half a key no longer looks like one, so nothing would blank it.
  const safe = redactSessionKeys(value);
  if (safe.length <= max) return safe;
  return `${safe.slice(0, max - TAIL_CHARS - 1)}…${safe.slice(-TAIL_CHARS)}`;
}
