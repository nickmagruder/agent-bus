import { SESSION_KEY_IN_TEXT } from '../shared/session-key.ts';
import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  HOOK_LIMITS,
  type ApprovalOutcome,
  type HookRequest,
  type HookResponse,
} from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';

type Payload = Record<string, unknown>;

/**
 * Antigravity subagents fire lifecycle hooks with their own `conversationId`
 * and their parent's `rootConversationId` (AG8). Drop those quietly so
 * subagents don't register as sessions or consume the parent's inbox.
 */
export function isSubagentPayload(payload: unknown): boolean {
  if (!isRecord(payload)) return false;
  const conversationId = str(payload.conversationId);
  const rootConversationId = str(payload.rootConversationId);
  return (
    conversationId !== undefined &&
    rootConversationId !== undefined &&
    conversationId !== rootConversationId
  );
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
  options: { event?: string | undefined; repo?: RepoInfo | undefined } = {},
): HookRequest | undefined {
  if (!isRecord(payload) || isSubagentPayload(payload)) return undefined;
  const event = options.event ?? str(payload.hook_event_name) ?? str(payload.hookEventName);
  const appSessionId =
    str(payload.session_id) ?? str(payload.sessionId) ?? str(payload.conversationId);
  if (!event || !appSessionId) return undefined;

  const toolCall = isRecord(payload.toolCall) ? payload.toolCall : undefined;
  const toolName = str(payload.tool_name) ?? str(toolCall?.name);
  const toolInput = payload.tool_input ?? toolCall?.args;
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
    toolSummary: clip(summarizeToolInput(toolInput), HOOK_LIMITS.text),
    toolAction: computerAction(toolName, toolInput),
    lastMessage: clip(str(payload.last_assistant_message), HOOK_LIMITS.text),
    stopHookActive: extractStopHookActive(payload),
    invocationNum: nonNegativeInt(payload.invocationNum),
  };
  return Object.fromEntries(
    Object.entries(request).filter(([, value]) => value !== undefined),
  ) as HookRequest;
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

/**
 * The one line of a tool call I'd need to approve it: the command, file or
 * question; otherwise (MCP and other tools) up to three short scalar
 * arguments as `name: value`.
 */
export function summarizeToolInput(input: unknown): string | undefined {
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
  return str(input.description) ?? summarizeArguments(input);
}

function cleanOneLine(value: unknown): string | undefined {
  const raw = str(value);
  if (!raw) return undefined;
  const text = raw.replace(/\s+/g, ' ').trim();
  if (!text || SESSION_KEY_IN_TEXT.test(text)) return undefined;
  return text;
}

function parseMcpArguments(raw: unknown): Payload | undefined {
  if (isRecord(raw)) return raw;
  if (typeof raw !== 'string' || raw.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function summarizeArguments(input: Payload): string | undefined {
  const parts: string[] = [];
  for (const [name, value] of Object.entries(input)) {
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
  if (platform === 'antigravity') {
    if ((event === 'SessionStart' || event === 'PreInvocation') && response.context) {
      return JSON.stringify({
        injectSteps: [{ systemMessage: { systemMessage: response.context } }],
      });
    }
    if (event === 'Stop' && response.action === 'blocked' && response.reason) {
      return JSON.stringify({ decision: 'continue', reason: response.reason });
    }
    return '';
  }
  // Claude Code and Codex share these shapes; Copilot prints nothing.
  if (platform !== 'claude' && platform !== 'codex') return '';
  if ((event === 'SessionStart' || event === 'UserPromptSubmit') && response.context) {
    return JSON.stringify({
      hookSpecificOutput: { hookEventName: event, additionalContext: response.context },
    });
  }
  if (event === 'Stop' && response.action === 'blocked' && response.reason) {
    return JSON.stringify({ decision: 'block', reason: response.reason });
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
  if (platform !== 'claude' && platform !== 'codex') return '';
  const decision =
    outcome === 'approved'
      ? { behavior: 'allow' }
      : outcome === 'denied'
        ? { behavior: 'deny', message: 'Denied from Slack.' }
        : undefined;
  if (!decision) return '';
  return JSON.stringify({ hookSpecificOutput: { hookEventName: 'PermissionRequest', decision } });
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

function extractStopHookActive(payload: Payload): boolean | undefined {
  if (typeof payload.stop_hook_active === 'boolean') return payload.stop_hook_active;
  const hasContinuation = typeof payload.continuationActive === 'boolean';
  const executionNum = nonNegativeInt(payload.executionNum);
  if (!hasContinuation && executionNum === undefined) return undefined;
  // Antigravity keeps `continuationActive: false` on continued Stop hooks while
  // incrementing `executionNum` (0 -> 1 -> ...), so treat either as active (AG6).
  return payload.continuationActive === true || (executionNum !== undefined && executionNum > 0);
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function firstString(value: unknown): string | undefined {
  if (!Array.isArray(value)) return undefined;
  for (const item of value) {
    const text = str(item);
    if (text) return text;
  }
  return undefined;
}

function isRecord(value: unknown): value is Payload {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function clip(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined;
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}
