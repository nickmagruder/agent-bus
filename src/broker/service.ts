import { OrchestratorLock } from './orchestrator-lock.ts';
import { HOOK_LIMITS, type HookSurface } from '../shared/hook-protocol.ts';
import { redactSessionKeys } from '../shared/session-key.ts';
import type { Platform, WorkerPlatform } from '../shared/platform.ts';
import { newSessionId, NO_PROJECT, projectSlug } from '../shared/session-id.ts';
import { hashSessionKey, mintSessionKey, sessionKeyMatches } from '../shared/session-key.ts';
import { escapeSlackText, toSlackMrkdwn } from '../shared/slack-text.ts';
import type { TokenTotals } from '../shared/task-usage.ts';
import { SHOWN_CHARS } from './approval-tier.ts';
import type { Approvals } from './approvals.ts';
import type { Headroom } from './budget.ts';
import { sessionLink, sessionStyle, taskLabel } from './session-style.ts';
import { FALLBACK_CHANNEL } from './slack/directory.ts';
import {
  newQuestionId,
  QUESTION_LIMITS,
  questionMessage,
  questionPointer,
  questionTimes,
} from './questions.ts';
import {
  DM_TARGET,
  found,
  type HeldPingRecord,
  type QuestionRecord,
  type SessionRecord,
  type SessionSurface,
  type Store,
} from './store.ts';

export const URGENCIES = ['urgent', 'normal', 'fyi'] as const;
export type Urgency = (typeof URGENCIES)[number];

/** Per-hour caps that stop a looping agent from flooding Slack or my DMs. */
export const LIMITS = {
  /** Sessions an agent may create through `register` (hooks create theirs from app sessions). */
  registerPerPlatform: 30,
  notifyPerSession: 60,
  urgentPerSession: 10,
  /** Stop-hook blocks (Slack replies handed to the agent): the loop guard. */
  stopBlocksPerSession: 6,
  /** Replies handed over in one Stop-hook block; the rest wait for the next. */
  stopTakePerBlock: 5,
  /**
   * A hook response carrying the bus ID counts as delivered when written
   * within this long of the request arriving: well inside the hook's 2 s wait.
   */
  contextConfirmMs: 1000,
  /** Slow responses carrying the bus ID after which prompts stop re-sending it. */
  contextSlowDeliveries: 3,
} as const;

/** Agent cards (#58): who an agent could hand work to. */
export const AGENT_CARDS = {
  /** A session counts as around when it called a tool or a hook fired this recently. */
  seenWithinMs: 2 * 60 * 60_000,
  /** At most this many cards in one list, most recently seen first. */
  max: 50,
} as const;

/**
 * An agent card: deliberately small (grilling Q6). Never the key or its
 * hash, the app's own session ID (which can fetch a session's key through
 * /hook, T14) or Slack thread IDs. `branch` and `purpose` are the agent's
 * own words.
 */
export interface AgentCard {
  session: string;
  platform: Platform;
  project: string;
  branch: string | null;
  purpose: string | null;
  lastSeen: string;
  /** "all" takes its platform's pool tasks in every project (#301). */
  scope: SessionScope;
  /** The projects of the open tasks it holds; never the tasks' IDs or titles. */
  workingIn: string[];
  /** Its platform's quota left (#70); the same for every card of a platform. */
  headroom: Headroom;
}

export interface ListAgentsInput {
  platform: Platform;
  session: string;
  key: string | undefined;
  /** Only sessions that work in this project (a repo or folder name, slugged like register's). */
  project?: string | undefined;
  /** Only this platform. */
  onPlatform?: Platform | undefined;
}

/** Minimum gap between hook pings of one kind for one session. */
export const HOOK_THROTTLE_MS = {
  /** Permission prompts often come in bursts; one DM brings me to the app. */
  permission: 2 * 60_000,
  /** Stop fires after every turn; one "waiting for you" per stretch is enough. */
  stop: 10 * 60_000,
} as const;

/**
 * Approval DMs wait out a grace period: a prompt I answer in the app within
 * it never buzzes Slack. Any later sign the session moved on cancels the DM.
 */
export const APPROVAL = {
  graceMs: 60_000,
  /** How often held DMs are checked. */
  tickMs: 10_000,
  /** A held DM older than this (e.g. the broker was down) is dropped, not sent late. */
  staleMs: 15 * 60_000,
} as const;

/** How soon Claude's Notification follows the PermissionRequest for one prompt. */
const READ_ONLY_PAIR_MS = 10_000;

/** Hook events that are the permission prompt itself, not a sign it was answered. */
const PROMPT_EVENTS: ReadonlySet<string> = new Set(['PermissionRequest', 'Notification']);

/**
 * Tool-level hook events: when they carry `toolName`, they only cancel held
 * prompts (and clear sent plain DMs) for the same tool call (#262), so a
 * different command finishing first cannot cancel a genuine pending approval.
 */
const TOOL_EVENTS: ReadonlySet<string> = new Set([
  'PostToolUse',
  'PostToolUseFailure',
  'PreToolUse',
]);

const ANSWER_IN_APP = 'Answer in the app.';
/** Ends a plain DM whose approval lost its hook: the prompt may be gone (#369). */
const HOOK_STOPPED = 'The app stopped waiting: if it still asks, answer there.';
/** A `PostToolUse` that names no call, so it proves no prompt was answered. */
const UNNAMED_COMPLETION = 'PostToolUse_unnamed';

/** The events that report a call as finished. */
const COMPLETION_EVENTS: ReadonlySet<string> = new Set(['PostToolUse', 'PostToolUseFailure']);
/** A completion matched to a Claude prompt by name and input only (#465). */
const IDENTICAL_COMPLETION = 'PostToolUse_identical';

/**
 * What a permission DM says once its session moved on, by the hook event (or
 * `mcp`) that showed it. Only a finished call proves the prompt was answered:
 * a turn can also end or be stopped with nobody answering (#369).
 */
export function movedOnLine(reason: string): string {
  // A name and input match doesn't prove this prompt was the one answered.
  if (reason === IDENTICAL_COMPLETION) {
    return ':grey_question: An identical call finished: if the app still asks, answer there';
  }
  return reason === 'PostToolUse'
    ? ':ballot_box_with_check: Answered in the app'
    : ':arrow_right: No longer waiting: the session moved on';
}

const HOUR_MS = 60 * 60_000;
/** What a DM shows of a summary; the approval tiers use the same limit. */
const SNIPPET_CHARS = SHOWN_CHARS;

export type BusErrorCode =
  | 'unknown_session'
  | 'wrong_platform'
  | 'missing_key'
  | 'bad_key'
  | 'rate_limited'
  | 'too_many_questions'
  | 'unknown_question'
  // Phase 3 tasks (#59)
  | 'unknown_task'
  | 'unknown_target'
  | 'invalid_target'
  | 'hop_limit'
  | 'task_loop'
  | 'too_many_tasks'
  | 'too_long'
  | 'secret_in_text'
  | 'which_task'
  | 'not_allowed'
  | 'task_taken'
  | 'bad_state'
  | 'bad_result'
  // A task's mode, model or effort (#177)
  | 'bad_option'
  // Repo leases (#31)
  | 'not_leased'
  | 'which_repo'
  // A read-only worker's session calling a tool it may not (#177, D-N)
  | 'worker_refused';

/**
 * The tools a read-only worker's session may call (#177, D-N). Every other
 * tool is refused with `worker_refused` and audited; `update_task` and
 * `send_message` go only to the task the worker holds.
 */
export const WORKER_TOOLS: ReadonlySet<string> = new Set([
  'notify_human',
  'ask_human',
  'check_inbox',
  'list_tasks',
  'update_task',
  'send_message',
]);

/** The supervisor's hibernation hook (#177, D-P): false refuses the tool. */
export type WorkerHibernate = (
  sessionId: string,
  trigger: 'question' | 'input_required',
) => boolean;

/** True when a worker's text holds a value it must never pass on (D-S); the supervisor knows them. */
export type WorkerTextGuard = (sessionId: string, text: string) => boolean;

/** Why a worker's ask or input-required is refused outside a running turn (D-P). */
export const WORKER_NOT_RUNNING =
  "A read-only worker can ask only during its own running turn; this one isn't running.";

/** The tool an audited action name stands for, where the two differ. */
const ACTION_TOOL: Readonly<Record<string, string>> = { notify: 'notify_human' };

export interface AskInput {
  platform: Platform;
  session: string;
  question: string;
  options?: readonly string[] | undefined;
  /** What the agent will do if I don't answer in time. */
  defaultAnswer: string;
  timeoutMinutes?: number | undefined;
  /** The session's current key (#66): a missing or wrong one is refused. */
  key?: string | undefined;
}

/** An error the calling agent should see and can act on. */
export class BusError extends Error {
  readonly code: BusErrorCode;

  constructor(code: BusErrorCode, message: string) {
    super(message);
    this.name = 'BusError';
    this.code = code;
  }
}

export interface RegisterInput {
  platform: Platform;
  purpose: string;
  project?: string | undefined;
  branch?: string | undefined;
  /** A bus ID minted earlier (by a hook, or a previous register call). */
  session?: string | undefined;
  /**
   * The session's current key, needed with `session` (#66): a matching key
   * gets a new one (the old stops working); a missing or wrong one is
   * refused before anything changes. A new session needs none.
   */
  key?: string | undefined;
  /**
   * `all`: see, get offered and claim this platform's pool tasks in every
   * project (#301). Left out, a session keeps the scope it has; a new one
   * starts with `project`.
   */
  scope?: SessionScope | undefined;
}

export type SessionScope = 'all' | 'project';

/** A session's scope in the words `register` uses. */
export function scopeOf(session: Pick<SessionRecord, 'crossProject'>): SessionScope {
  return session.crossProject ? 'all' : 'project';
}

export interface RegisterResult {
  session: SessionRecord;
  created: boolean;
  /** The session's new secret key: every register issues one, replacing the last. */
  key: string;
  /** Set when the project was never seen before: likely a typo (grilling Q13). */
  warning?: string;
}

export interface NotifyInput {
  platform: Platform;
  session: string;
  text: string;
  urgency: Urgency;
  /** The session's current key (#66): a missing or wrong one is refused. */
  key?: string | undefined;
}

/** What the hook CLI extracted from an app's hook payload (already size-limited). */
export interface HookInput {
  event: string;
  appSessionId: string;
  /** Claude desktop's own session ID, format already checked (#479). */
  hostSessionId?: string | undefined;
  project?: string | undefined;
  branch?: string | undefined;
  cwd?: string | undefined;
  /** The folder holding `.git`; edits are approvable only inside it (Phase 4). */
  repoRoot?: string | undefined;
  source?: string | undefined;
  notificationType?: string | undefined;
  message?: string | undefined;
  toolName?: string | undefined;
  toolSummary?: string | undefined;
  /** Opaque invocation ID (`tool_use_id`, `call_id`, …) for unambiguous correlation (#262). */
  toolCallId?: string | undefined;
  /** The event supplied an invocation ID that was discarded as lossy (#262). */
  toolIdRejected?: boolean | undefined;
  /** SHA-256 hex digest of canonical `(toolName, toolInput)` (#262). */
  toolInputHash?: string | undefined;
  /** How long a finished Claude call ran, without its permission prompt (#465). */
  durationMs?: number | undefined;
  /** A browser `computer` call's `action` argument (screenshot, left_click, …). */
  toolAction?: string | undefined;
  lastMessage?: string | undefined;
  stopHookActive?: boolean | undefined;
  /** Antigravity PreInvocation turn step counter (0 on first call of a user turn). */
  invocationNum?: number | undefined;
  /** Where the hook's app runs, when its hook command said (`--surface`). */
  surface?: HookSurface | undefined;
  /** True when a Codex hook payload had `transcript_path` `null` or `""` (ephemeral helper, #259). */
  ephemeral?: boolean | undefined;
  /** Fired inside a subagent, which shares the session's app ID (#341). */
  subagent?: boolean | undefined;
  /** The session's running token totals (#360); absent means unknown. */
  tokens?: TokenTotals[] | undefined;
}

export type HookAction =
  | 'context'
  /** A permission prompt: its DM waits out the grace period (APPROVAL). */
  | 'held'
  /** Stop only: the agent was kept going with my Slack replies as the reason. */
  | 'blocked'
  | 'sent'
  | 'throttled'
  | 'rate_limited'
  | 'ignored'
  /** SessionEnd only: the ended session's leases were released (#100). */
  | 'released'
  /** An approval prompt for a tool that only reads: no DM (see isReadOnlyToolPrompt). */
  | 'read_only';

/**
 * agent-bus's own MCP tools as the apps name them: Claude Code
 * `mcp__agent-bus__register`, Codex `mcp__agent_bus__notify_human`.
 */
const OWN_TOOL = /\bmcp__agent[-_]bus__/i;

/**
 * An approval prompt for one of agent-bus's own tools (Codex asks once per
 * tool). It's held like any other, even for a tool that only reads: until
 * it's answered the session can't reach me at all (#107). Approving it
 * makes the agent-bus call, which cancels the held DM, so I only hear of a
 * prompt left waiting past the grace period. Claude's permission_prompt
 * notification carries the tool name only in its message text.
 */
export function isOwnToolPrompt(input: HookInput): boolean {
  return OWN_TOOL.test(input.toolName ?? '') || OWN_TOOL.test(input.message ?? '');
}

/** Claude Code's built-in tools that only read (files, the web, background output). */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
  'WebFetch',
  'WebSearch',
  'BashOutput',
  'ListMcpResourcesTool',
  'ReadMcpResourceTool',
]);

/** Verbs an MCP tool's name starts with when it only reads. */
const READ_VERBS: ReadonlySet<string> = new Set([
  'get',
  'list',
  'read',
  'search',
  'find',
  'fetch',
  'describe',
  'view',
]);

/**
 * Words that make a name starting with a read verb a write after all
 * (`find_and_replace`, `get_or_create_user`, `list_and_delete_old`). Any of
 * them, as a whole `_`-separated word anywhere in the name, means a DM.
 */
const WRITE_WORDS: ReadonlySet<string> = new Set([
  'and',
  'or',
  'then',
  'create',
  'update',
  'upsert',
  'insert',
  'delete',
  'remove',
  'drop',
  'purge',
  'clear',
  'reset',
  'replace',
  'write',
  'set',
  'put',
  'post',
  'patch',
  'send',
  'add',
  'edit',
  'modify',
  'move',
  'rename',
  'copy',
  'archive',
  'mark',
  'assign',
  'merge',
  'close',
  'submit',
  'publish',
  'upload',
  'save',
  'apply',
  'approve',
  'reject',
  'cancel',
  'run',
  'exec',
  'execute',
  'invoke',
  'trigger',
  'start',
  'stop',
  'kill',
  'enable',
  'disable',
  'toggle',
  'pay',
  'buy',
  'transfer',
]);

/** `mcp__server__tool`: the tool part is words joined by single underscores. */
const MCP_TOOL = /^mcp__[^_]+(?:_[^_]+)*__([A-Za-z0-9]+(?:_[A-Za-z0-9]+)*)$/;

/**
 * An MCP tool named like a read: its first word is a read verb and no word
 * is a write word. The browser tools' tab listing counts too. Only the tool
 * part is matched, never the server name.
 */
export function isReadOnlyMcpTool(tool: string): boolean {
  const name = MCP_TOOL.exec(tool)?.[1]?.toLowerCase();
  if (!name) return false;
  if (name === 'tabs_context' || name === 'tabs_context_mcp') return true;
  const [verb = '', ...rest] = name.split('_');
  return READ_VERBS.has(verb) && !rest.some((word) => WRITE_WORDS.has(word));
}

/** A browser `computer` tool; only its screenshot and zoom actions just look. */
const COMPUTER_TOOL = /^mcp__[^_]+(?:_[^_]+)*__computer$/i;
const LOOK_ONLY_ACTIONS: ReadonlySet<string> = new Set(['screenshot', 'zoom']);

/** Claude's permission_prompt notification names the tool only in its message. */
const PROMPT_TOOL = /permission to use ([A-Za-z0-9_-]+)/i;

/**
 * An approval prompt for a tool that only reads, so a DM isn't worth a
 * buzz (#27): Claude Code's read tools, MCP tools named like reads, and a
 * browser screenshot or zoom (from the call's own `action` argument, not
 * its display summary). Shell commands always DM: there's no safe way to
 * tell a read-only command from the outside.
 */
export function isReadOnlyToolPrompt(input: HookInput): boolean {
  const tool = input.toolName ?? PROMPT_TOOL.exec(input.message ?? '')?.[1];
  if (!tool) return false;
  if (READ_ONLY_TOOLS.has(tool) || isReadOnlyMcpTool(tool)) return true;
  return COMPUTER_TOOL.test(tool) && LOOK_ONLY_ACTIONS.has(input.toolAction ?? '');
}

export interface HookResult {
  session: string;
  action: HookAction;
  /** Text for the app to add to the model's context (SessionStart, UserPromptSubmit, PreInvocation). */
  context?: string;
  /** For HTTP delivery tracking. Lease notices alone cannot confirm key delivery. */
  contextHasKey?: true;
  /** Why the agent must keep going (Stop, action `blocked`): my replies, labelled as mine. */
  reason?: string;
  /** A PermissionRequest that opened an approval (Phase 4): the hook waits on it. */
  approvalId?: string;
}

/**
 * Takes a session's undelivered Slack replies for a Stop hook, marking them
 * delivered, and returns them as the block reason; undefined when there are
 * none. Supplied by the HTTP layer, which owns the inbox.
 */
export type StopInboxCheck = (session: SessionRecord) => string | undefined;

/**
 * What became of the replies the last Stop block handed over. The hook's
 * response being written doesn't prove the agent read it, so the offer
 * stays open until the next turn event says:
 * - `confirm`: a Stop with `stop_hook_active`, the app's proof it kept the
 *   agent going with our reason (✅ on the replies);
 * - `putBack`: a Stop without it, a new prompt or a session start, so the
 *   block never reached the agent (the replies go back to the inbox).
 */
export interface StopOffers {
  confirm(session: SessionRecord): void;
  putBack(session: SessionRecord, reason: string): void;
}

/**
 * Hook events that end or begin a turn (see lastStopBlocked). Never includes
 * `PreInvocation`: a `PreInvocation` inside a continued turn must not undo an
 * open `Stop` offer before the next `Stop` confirms it (AG6).
 */
const TURN_EVENTS = ['Stop', 'UserPromptSubmit', 'SessionStart'] as const;
/** The hook events the broker knows, the completions aside. */
const NOT_COMPLETION_EVENTS = [
  ...TURN_EVENTS,
  'PermissionRequest',
  'Notification',
  'SessionEnd',
  'PreToolUse',
  'PreInvocation',
  'PostToolBatch',
  'Interrupt',
];

/** The hooks that count the session's tokens, and the platforms they do it on (#360). */
const COUNTED_EVENTS: ReadonlySet<string> = new Set(['SessionStart', 'Stop']);
const COUNTED_PLATFORMS: ReadonlySet<Platform> = new Set(['claude', 'codex']);

/** Platforms whose Stop hooks run and honour `decision: block` / `continue` (Phase 0, AG6). */
const STOP_BLOCK_PLATFORMS: ReadonlySet<Platform> = new Set(['claude', 'codex', 'antigravity']);

/** Platforms whose hooks run and print added context on every surface. */
const CONTEXT_PLATFORMS: ReadonlySet<Platform> = STOP_BLOCK_PLATFORMS;

/**
 * What Copilot CLI's hooks can hand the agent. Copilot is in neither set above
 * because only its hook-verified CLI sessions qualify, never Desktop (P5-3).
 */
export interface CopilotCliCapabilities {
  /** SessionStart's added context reaches the model. */
  readonly context: boolean;
  /** `agentStop` honours `decision: block`. */
  readonly stopBlocks: boolean;
}

/** Both seen working in spike S1.2 (docs/phase-5.md). */
export const COPILOT_CLI: CopilotCliCapabilities = { context: true, stopBlocks: true };

export type Route = 'dm' | 'thread' | 'digest';

type HookKind = keyof typeof HOOK_THROTTLE_MS;

/** The bot's channel membership, when known (see ChannelDirectory.isMember). */
export interface ChannelMembership {
  isMember(name: string): boolean | undefined;
}

/**
 * The broker's rules: who may act on which session, where each message goes,
 * and how often. Everything here is written to the audit log.
 */
export class BusService {
  readonly orchestrator: OrchestratorLock;
  private readonly store: Store;
  private readonly queue: { kick(): void };
  private readonly now: () => Date;
  private readonly channels: ChannelMembership | undefined;
  private readonly copilotCli: CopilotCliCapabilities;

  /** The broker's clock, for services built on this one (tasks). */
  get clock(): () => Date {
    return this.now;
  }

  constructor(
    store: Store,
    queue: { kick(): void },
    now: () => Date = () => new Date(),
    channels?: ChannelMembership,
    options: { copilotCli?: CopilotCliCapabilities } = {},
  ) {
    this.orchestrator = new OrchestratorLock(store, queue, now);
    this.store = store;
    this.queue = queue;
    this.now = now;
    this.channels = channels;
    this.copilotCli = options.copilotCli ?? COPILOT_CLI;
  }

  /** A Copilot CLI session whose own hook said so; a Desktop session never is (P5-3). */
  private isCopilotCli(session: SessionRecord): boolean {
    return session.platform === 'copilot' && session.hookVerified && session.surface === 'cli';
  }

  private canInjectContext(session: SessionRecord): boolean {
    return (
      CONTEXT_PLATFORMS.has(session.platform) ||
      (this.isCopilotCli(session) && this.copilotCli.context)
    );
  }

  private canBlockStop(session: SessionRecord): boolean {
    return (
      STOP_BLOCK_PLATFORMS.has(session.platform) ||
      (this.isCopilotCli(session) && this.copilotCli.stopBlocks)
    );
  }

  /**
   * Whether a task may name this Copilot session (P5-3): a hook-verified CLI
   * session that has used its bus ID since its last SessionStart, so the agent
   * provably has it. Any other Copilot session is reached through the pool.
   */
  isNamedCopilotTarget(session: SessionRecord): boolean {
    return this.isCopilotCli(session) && this.usedSinceStart(session);
  }

  private workerHibernate: WorkerHibernate | undefined;

  /** The supervisor moves a worker's run to hibernating when it asks (#177, D-P). */
  setWorkerHibernate(hook: WorkerHibernate): void {
    this.workerHibernate = hook;
  }

  /**
   * Hibernates a worker's run for a question or input-required (D-P):
   * false when its run is in no state to (or no supervisor runs it), and
   * the caller refuses the tool. Called inside the caller's transaction.
   */
  hibernateWorker(sessionId: string, trigger: 'question' | 'input_required'): boolean {
    return this.workerHibernate?.(sessionId, trigger) ?? false;
  }

  private workerTextGuard: WorkerTextGuard | undefined;

  /** The supervisor checks worker-authored text for the run's private values (#177, D-S). */
  setWorkerTextGuard(guard: WorkerTextGuard): void {
    this.workerTextGuard = guard;
  }

  /**
   * Refuses a read-only worker's call when any of its texts holds a secret
   * or its own CLI session ID (T14, D-S). Every tool that passes a worker's
   * words to Slack, the audit log or another agent calls this before it
   * records anything; the refusal never repeats the text.
   */
  checkWorkerText(
    session: SessionRecord,
    action: string,
    texts: readonly (string | undefined)[],
  ): void {
    if (session.surface !== 'worker') return;
    if (!texts.some((text) => text !== undefined && this.workerTextGuard?.(session.id, text))) {
      return;
    }
    this.deny(session.platform, session.id, 'secret_in_text', action);
    throw new BusError(
      'secret_in_text',
      `The ${ACTION_TOOL[action] ?? action} text contains sensitive data; leave it out.`,
    );
  }

  /** True for a read-only worker's session (#177), whose calls never hold. */
  isWorker(sessionId: string): boolean {
    return this.store.getSession(sessionId)?.surface === 'worker';
  }

  private leases: LeaseHooks | undefined;

  /** Turns on repo leases at SessionStart and the broken-lease notice on a prompt (#31). */
  useLeases(leases: LeaseHooks): void {
    this.leases = leases;
  }

  private approvals: Approvals | undefined;

  /** Turns on remote approvals for held permission prompts (Phase 4). */
  useApprovals(approvals: Approvals): void {
    this.approvals = approvals;
  }

  private editor: PlainMessageEditor | undefined;

  /** Edits stale sent plain permission DMs once resolved late (#262). */
  useEditor(editor: PlainMessageEditor): void {
    this.editor = editor;
  }

  private idleAlerts: IdleAlertHooks | undefined;

  /** Turns on the DM for a session left idle on a question to me (#341). */
  useIdleAlerts(alerts: IdleAlertHooks): void {
    this.idleAlerts = alerts;
  }

  private budget: { headroom(platform: Platform): Headroom } | undefined;

  /** Shows each platform's quota left on agent cards (#70). */
  useBudget(budget: { headroom(platform: Platform): Headroom }): void {
    this.budget = budget;
  }

  // MCP tools

  register(input: RegisterInput): RegisterResult {
    if (input.session) return this.reregister(input, input.session);

    const created = this.store.countEvents({
      kind: 'session.created',
      platform: input.platform,
      since: this.hourAgo(),
      dataField: { name: 'source', value: 'mcp' },
    });
    if (created >= LIMITS.registerPerPlatform) {
      this.deny(input.platform, null, 'rate_limited', 'register');
      throw new BusError('rate_limited', 'Too many new sessions this hour; try again later.');
    }

    const project = input.project ? projectSlug(input.project) : NO_PROJECT;
    const warning = this.projectWarning(input.project, project);
    const session = this.store.transaction(() => {
      const record = this.createSession({
        platform: input.platform,
        project: input.project,
        branch: input.branch,
        purpose: input.purpose,
        source: 'mcp',
        scope: input.scope,
      });
      this.announce(record);
      return { record, key: this.issueKey(record, 'register') };
    });
    this.queue.kick();
    return {
      session: this.reload(session.record.id),
      created: true,
      key: session.key,
      ...(warning ? { warning } : {}),
    };
  }

  /**
   * A read-only worker's bus session for one task run (#177, D-H): `surface =
   * 'worker'`, never hook-verified, with its own key. The spawn caps bound
   * these, so they aren't counted against `LIMITS.registerPerPlatform` (that
   * counts only `source: 'mcp'`). Nothing is posted: the worker's thread
   * starts with its first notification.
   */
  registerWorker(input: { platform: WorkerPlatform; project: string; taskId: string }): {
    session: SessionRecord;
    key: string;
  } {
    const made = this.store.transaction(() => {
      const record = this.createSession({
        platform: input.platform,
        project: input.project,
        branch: undefined,
        purpose: `worker for ${input.taskId}`,
        source: 'worker',
        surface: 'worker',
      });
      return { id: record.id, key: this.issueKey(record, 'worker') };
    });
    return { session: this.reload(made.id), key: made.key };
  }

  /**
   * A new key for a worker session about to resume (#177, Task 7a): the
   * resumed process's bridge carries it, and the key the closed process
   * held stops working. Only `surface = 'worker'` sessions.
   */
  reissueWorkerKey(sessionId: string): string {
    const session = this.reload(sessionId);
    if (session.surface !== 'worker') throw new Error('not a worker session');
    return this.issueKey(session, 'worker');
  }

  /**
   * Ends a session's key at once (#177): its next keyed call is refused as
   * `bad_key`. Used when a worker's run ends; audited, never with the key.
   */
  revokeKey(sessionId: string): void {
    const session = this.reload(sessionId);
    this.store.transaction(() => {
      this.store.clearSessionKey(session.id);
      this.store.appendEvent({
        kind: 'session.key_revoked',
        platform: session.platform,
        sessionId: session.id,
        data: {},
      });
    });
  }

  /**
   * Why a new session's project looks wrong (grilling Q13), if it does: a
   * name no session has used before (likely a typo), or a name that isn't
   * usable as a project at all and so fell back to no project.
   */
  private projectWarning(given: string | undefined, project: string): string | undefined {
    if (given && project === NO_PROJECT && given.trim().toLowerCase() !== NO_PROJECT) {
      return (
        "The project name you gave can't be used (it needs letters or digits), so this " +
        'session has no project and posts to #agents. ' +
        'Register again with the repo or folder name if you meant one.'
      );
    }
    if (project === NO_PROJECT || this.store.projectSeen(project)) return undefined;
    return (
      `No session has worked in project "${project}" before. If that's a typo, register ` +
      'again with the right project: tasks for a project only reach sessions in it, or ones ' +
      'registered with scope "all".'
    );
  }

  /**
   * Cards of the sessions seen in the last AGENT_CARDS.seenWithinMs, on every
   * platform (the caller's own included, but never the caller), optionally
   * narrowed to one platform or project (which includes the sessions that take
   * tasks from every project, #301). Needs the caller's session key (#65).
   */
  listAgents(input: ListAgentsInput): AgentCard[] {
    const caller = this.requireKeyedSession(
      input.platform,
      input.session,
      input.key,
      'list_agents',
    );
    const project = input.project === undefined ? undefined : projectSlug(input.project);
    // A name that doesn't slug (empty, "???") falls back to "misc"; asking for
    // it matches nothing rather than the sessions with no project.
    const unusable =
      input.project !== undefined &&
      project === NO_PROJECT &&
      input.project.trim().toLowerCase() !== NO_PROJECT;
    if (unusable) return [];
    return this.store
      .sessionsSeenFiltered({
        since: new Date(this.now().getTime() - AGENT_CARDS.seenWithinMs),
        excludeIds: [caller.id],
        project,
        platform: input.onPlatform,
        limit: AGENT_CARDS.max,
      })
      .map((session) => ({
        session: session.id,
        platform: session.platform,
        project: session.project,
        branch: session.branch,
        purpose: session.purpose,
        lastSeen: session.lastSeenAt,
        scope: scopeOf(session),
        workingIn: [...new Set(this.store.openTaskProjects(session.id))],
        headroom: this.budget?.headroom(session.platform) ?? {
          platform: session.platform,
          state: 'unknown',
        },
      }));
  }

  notify(input: NotifyInput): { route: Route } {
    const session = this.keyedSession(
      input.platform,
      input.session,
      input.key,
      'notify',
      (caller) => this.checkWorkerText(caller, 'notify', [input.text]),
    );
    const { route } = this.deliver(session, input.urgency, toSlackMrkdwn(input.text), {
      source: 'mcp',
      text: input.text,
    });
    return { route };
  }

  /**
   * Asks me a question: a DM with buttons (when there are options) and a
   * pointer in the session's thread. Counts as an urgent notification for
   * the caps; at most QUESTION_LIMITS.openPerSession open at once.
   */
  ask(input: AskInput): QuestionRecord {
    const session = this.keyedSession(
      input.platform,
      input.session,
      input.key,
      'ask_human',
      (caller) =>
        this.checkWorkerText(caller, 'ask_human', [
          input.question,
          input.defaultAnswer,
          ...(input.options ?? []),
        ]),
    );
    const open = this.store.openQuestions(session.id).length;
    if (open >= QUESTION_LIMITS.openPerSession) {
      this.deny(session.platform, session.id, 'too_many_questions', 'ask_human');
      throw new BusError(
        'too_many_questions',
        `This session already has ${open} open questions; wait for answers (wait_for_reply) before asking more.`,
      );
    }
    this.checkCaps(session, 'urgent', 'ask_human');

    const times = questionTimes(this.now(), input.timeoutMinutes);
    const worker = session.surface === 'worker';
    const question = this.store.transaction(() => {
      // A worker's question hibernates its run with it, or isn't asked (D-P).
      if (worker && !this.hibernateWorker(session.id, 'question')) return undefined;
      let id = newQuestionId();
      while (this.store.getQuestion(id)) id = newQuestionId();
      const record = this.store.insertQuestion({
        id,
        sessionId: session.id,
        text: input.question,
        options: input.options ?? [],
        defaultAnswer: input.defaultAnswer,
        ...times,
      });
      this.store.touchSession(session.id);
      this.store.appendEvent({
        kind: 'notify',
        platform: session.platform,
        sessionId: session.id,
        data: { urgency: 'urgent', route: 'dm', source: 'ask_human', questionId: id },
      });
      const message = questionMessage(session, record);
      const post = this.store.enqueue({
        target: DM_TARGET,
        sessionId: session.id,
        text: message.text,
        blocks: message.blocks,
        ...sessionStyle(this.store, session),
      });
      this.store.setQuestionPost(id, 'post', post.id);
      this.postInThread(session, questionPointer(record));
      return found(this.store.getQuestion(id), `question ${id}`);
    });
    if (!question) return this.refuseWorker(session, 'ask_human', WORKER_NOT_RUNNING);
    this.queue.kick();
    return question;
  }

  /** A question this platform's session asked. */
  requireQuestion(
    platform: Platform,
    sessionId: string,
    questionId: string,
    key?: string,
  ): QuestionRecord {
    const session = this.requireKeyedSession(platform, sessionId, key, 'wait_for_reply');
    const question = this.store.getQuestion(questionId);
    if (!question || question.sessionId !== session.id) {
      this.deny(platform, session.id, 'unknown_question', 'wait_for_reply', questionId);
      throw new BusError(
        'unknown_question',
        `Unknown question "${questionId}" for session ${session.id}.`,
      );
    }
    return question;
  }

  // Hooks

  /**
   * Handles one hook event. Hooks ping me and hand the agent its bus ID; they
   * never allow or deny anything. The one decision is Stop's: when I've
   * replied in Slack, it blocks the stop (up to a per-session cap) so the
   * agent reads my replies and keeps going.
   */
  hook(
    platform: Platform,
    input: HookInput,
    stopInbox?: StopInboxCheck,
    offers?: StopOffers,
  ): HookResult {
    if (input.event === 'SessionEnd') return this.sessionEnd(platform, input);
    const session = this.hookSession(platform, input);
    if (input.event === 'SessionStart' && input.subagent) {
      return this.subagentStart(platform, session, input);
    }
    if (COUNTED_EVENTS.has(input.event) && COUNTED_PLATFORMS.has(platform) && !input.subagent) {
      this.store.appendEvent({
        kind: 'session.tokens',
        platform,
        sessionId: session.id,
        // Null marks a turn that wasn't counted, so it isn't charged to a later task.
        data: { totals: input.tokens ?? null },
      });
    }
    // Settle the last Stop block's offer first: a Stop that puts it back can
    // then offer the same replies again. Not gated on canBlockStop: this hook
    // may have just relabelled the session, and its open offer still needs an end.
    if (offers) {
      if (input.event === 'Stop' && input.stopHookActive) offers.confirm(session);
      else if ((TURN_EVENTS as readonly string[]).includes(input.event)) {
        offers.putBack(session, input.event);
      }
    }
    let action: HookAction = 'ignored';
    let context: string | undefined;
    let keyContext: string | undefined;
    let reason: string | undefined;
    let approvalId: string | undefined;

    // Anything but the prompt itself means the session moved on: a prompt it
    // was waiting on was answered in the app or given up (Codex's `Interrupt`:
    // the turn was stopped, #369), so its held DM is dropped.
    if (!PROMPT_EVENTS.has(input.event)) this.cancelHeldPings(session, input.event, input);
    // Anything it does itself ends its idle alert; an idle notification or a
    // background subagent's work says nothing about the question to me (#341).
    // A Claude completion hook runs in the background, so it can arrive after
    // the `Stop` that armed the alert (#465).
    const lateCompletion = platform === 'claude' && COMPLETION_EVENTS.has(input.event);
    if (input.event !== 'Notification' && !input.subagent && !lateCompletion) {
      this.idleAlerts?.clear(session.id, 'moved');
    }

    switch (input.event) {
      case 'SessionStart':
        if (platform === 'codex' && session.surface === 'desktop' && input.source === 'resume') {
          // Desktop can retain the old model context after reopening a thread.
          // Revoke now and hand over one replacement on the first prompt.
          this.store.transaction(() => {
            this.store.clearSessionKey(session.id);
            this.auditHook(platform, session, input, 'context');
          });
          // Lease claims can enqueue messages. Let them commit before the
          // queue starts delivery.
          const leaseContext = this.leases?.atSessionStart(session);
          return {
            session: session.id,
            action: 'context',
            ...(leaseContext ? { context: leaseContext } : {}),
          };
        }
        // The agent would never see it, so don't replace a key it may hold or
        // claim a lease it wouldn't hear of (Copilot Desktop, P5-3).
        if (!this.canInjectContext(session)) break;
        action = 'context';
        keyContext = sessionContext(
          session,
          this.issueKey(session, 'hook', input.source === 'compact'),
        );
        context = joinContext(
          keyContext,
          this.leases?.atSessionStart(
            session,
            isCodexDesktopHelperStart(platform, session, input) ? { passive: true } : undefined,
          ),
        );
        break;
      case 'UserPromptSubmit':
      case 'PreInvocation': {
        // Antigravity fires PreInvocation before every model call in a turn;
        // only invocation 0 runs before the model acts, so any other or missing
        // invocationNum fails closed to avoid rotating an active key mid-turn
        // or consuming lease notices mid-turn (AG5).
        if (input.event === 'PreInvocation' && input.invocationNum !== 0) break;
        // Copilot drops a prompt hook's output (S1.2), so a new key or a lease
        // notice would be lost; `check_inbox` gives the notice instead.
        if (platform === 'copilot') break;
        // Give the agent credentials after a missed or deferred SessionStart.
        keyContext = this.contextDelivered(session)
          ? undefined
          : sessionContext(
              session,
              // Nothing used since a compaction: the agent may still hold any of them.
              this.issueKey(session, 'hook', this.store.oldSessionKeyHashes(session.id).length > 0),
            );
        context = joinContext(keyContext, this.leases?.atPrompt(session));
        if (context) action = 'context';
        break;
      }
      case 'PermissionRequest':
        ({ action, approvalId } = this.holdPermission(session, input));
        break;
      case 'Notification':
        if (input.notificationType === 'permission_prompt') {
          ({ action } = this.holdPermission(session, input));
        }
        break;
      case 'Stop':
        // Taking the replies and recording the block commit together, so a
        // failed audit write can't leave replies marked delivered but unsent.
        reason = this.store.transaction(() => {
          const found = this.stopBlockReason(session, stopInbox);
          if (found) this.auditHook(platform, session, input, 'blocked');
          return found;
        });
        if (reason) {
          return { session: session.id, action: 'blocked', reason };
        }
        if (session.surface !== 'worker' && !input.subagent && !this.isHelper(session)) {
          this.idleAlerts?.arm(session, input.lastMessage);
        }
        if (!input.stopHookActive || this.lastStopBlocked(session)) {
          // stop_hook_active: a Stop hook already kept the agent going. If it was
          // ours, the agent has now dealt with my replies and really is waiting.
          action = this.hookPing(
            session,
            'stop',
            'normal',
            stopText(input, this.store.countUndelivered(session.id)),
          ).action;
        }
        break;
    }

    this.auditHook(platform, session, input, action);
    return {
      session: session.id,
      action,
      ...(context ? { context } : {}),
      ...(keyContext ? { contextHasKey: true } : {}),
      ...(reason ? { reason } : {}),
      ...(approvalId ? { approvalId } : {}),
    };
  }

  /**
   * A subagent's compaction fires SessionStart with its parent's app session
   * ID (#309). The context would reach the subagent, not the parent, so this
   * hands over no key and claims no lease, and leaves the parent's key, held
   * DMs, offered replies and leases alone. It has its own audit kind: a `hook`
   * SessionStart event would restart the parent's key delivery (contextDelivered).
   */
  private subagentStart(platform: Platform, session: SessionRecord, input: HookInput): HookResult {
    this.store.appendEvent({
      kind: 'hook.subagent_start',
      platform,
      sessionId: session.id,
      data: { source: input.source ?? null },
    });
    return { session: session.id, action: 'ignored' };
  }

  /**
   * My undelivered replies as a block reason, or undefined: none waiting, a
   * session whose Stop hook can't block, or the loop guard's cap reached
   * (the replies then wait for check_inbox or a later stop).
   */
  private stopBlockReason(
    session: SessionRecord,
    stopInbox: StopInboxCheck | undefined,
  ): string | undefined {
    if (!stopInbox || !this.canBlockStop(session)) return undefined;
    const since = new Date(this.now().getTime() - HOUR_MS);
    const blocks = this.store.countEvents({
      kind: 'hook',
      sessionId: session.id,
      since,
      dataField: { name: 'action', value: 'blocked' },
    });
    if (blocks >= LIMITS.stopBlocksPerSession) return undefined;
    return stopInbox(session);
  }

  private auditHook(
    platform: Platform,
    session: SessionRecord,
    input: HookInput,
    action: HookAction,
  ): void {
    this.store.appendEvent({
      kind: 'hook',
      platform,
      sessionId: session.id,
      data: {
        event: input.event,
        action,
        source: input.source ?? null,
        ...(input.subagent ? { subagent: true } : {}),
        ...(input.event === 'SessionStart' && isCodexDesktopHelperStart(platform, session, input)
          ? { helper: true }
          : {}),
      },
    });
  }

  /** Whether the session last started as a Codex Desktop helper: nobody reads its questions. */
  private isHelper(session: SessionRecord): boolean {
    if (session.platform !== 'codex') return false;
    const start = this.store.latestEvent({
      kind: 'hook',
      sessionId: session.id,
      dataField: { name: 'event', value: 'SessionStart' },
    });
    return start?.helper === true;
  }

  /**
   * Records that a hook response carrying the bus ID was written to the hook
   * (Claude Code, Codex, Antigravity and Copilot CLI print it as added context). Called by
   * the HTTP layer on the response's 'finish', with how long the request took.
   * Written isn't read: the hook may already have timed out. So only a fast
   * response counts as delivered; a slow one counts towards the re-send cap.
   */
  markContextDelivered(
    platform: Platform,
    sessionId: string,
    event: string,
    elapsedMs: number,
  ): void {
    const session = this.store.getSession(sessionId);
    if (!session || !this.canInjectContext(session)) return;
    const fast = elapsedMs <= LIMITS.contextConfirmMs;
    this.store.appendEvent({
      kind: 'hook.context_delivered',
      platform,
      sessionId,
      data: { event, elapsedMs: Math.round(elapsedMs), fast: fast ? 'yes' : 'no' },
    });
  }

  /**
   * Whether the agent has its bus ID, as far as the broker can tell, since
   * the last SessionStart it saw (after /clear or compaction the agent starts
   * over): it used the ID in an MCP call, a response carrying it was written
   * quickly, or enough slow ones were written that one surely got through.
   */
  private contextDelivered(session: SessionRecord): boolean {
    if (!this.store.sessionKeyHash(session.id)) return false;
    const start = this.store.latestEvent({
      kind: 'hook',
      sessionId: session.id,
      dataField: { name: 'event', value: 'SessionStart' },
    });
    const after = { sessionId: session.id, afterId: Number(start?.eventId ?? 0) };
    if (this.store.countEventsAfter({ kind: 'session.used', ...after }) > 0) return true;
    const delivered = (fast?: 'yes') =>
      this.store.countEventsAfter({
        kind: 'hook.context_delivered',
        ...after,
        ...(fast ? { dataField: { name: 'fast', value: fast } } : {}),
      });
    return delivered('yes') > 0 || delivered() >= LIMITS.contextSlowDeliveries;
  }

  /**
   * Notes that the agent used this session's ID in an MCP call, which proves
   * it has the ID. Once per SessionStart (see contextDelivered).
   */
  private markUsed(session: SessionRecord, action: string): void {
    if (this.usedSinceStart(session)) return;
    this.store.appendEvent({
      kind: 'session.used',
      platform: session.platform,
      sessionId: session.id,
      data: { action },
    });
  }

  /** Whether the agent used its bus ID in an MCP call since the last SessionStart hook. */
  private usedSinceStart(session: SessionRecord): boolean {
    const start = this.store.latestEvent({
      kind: 'hook',
      sessionId: session.id,
      dataField: { name: 'event', value: 'SessionStart' },
    });
    const afterId = Number(start?.eventId ?? 0);
    return (
      this.store.countEventsAfter({ kind: 'session.used', sessionId: session.id, afterId }) > 0
    );
  }

  /**
   * Whether this turn's previous Stop was our block. A later prompt or
   * session start begins a new turn, so an old block doesn't count.
   */
  private lastStopBlocked(session: SessionRecord): boolean {
    const last = this.store.latestEvent({
      kind: 'hook',
      sessionId: session.id,
      dataField: { name: 'event', value: TURN_EVENTS },
    });
    return last?.event === 'Stop' && last.action === 'blocked';
  }

  /**
   * SessionEnd (Claude Code: exit, /clear, /resume, logout; Codex: close,
   * archive, 30 min idle): the session's leases are released at once instead
   * of lapsing after 2 h idle (#100), and any held approval DM is dropped.
   * Advisory in both apps, so nothing comes back. An app session the broker
   * never saw creates nothing. Copilot releases only from a verified CLI
   * session: a lease Copilot Desktop claimed by hand lapses after 2 h idle.
   * A session that comes back (Codex after idling) re-claims its own project
   * at its next prompt, and is told once to claim any other repo again
   * (`Leases.atPrompt`, #279).
   */
  private sessionEnd(platform: Platform, input: HookInput): HookResult {
    const session = this.store.findByAppSession(platform, input.appSessionId);
    if (!session) return { session: '', action: 'ignored' };
    this.cancelHeldPings(session, input.event);
    this.idleAlerts?.clear(session.id, 'ended');
    const releases = platform !== 'copilot' || this.isCopilotCli(session);
    const released = (releases ? this.leases?.atSessionEnd(session) : undefined) ?? [];
    const action: HookAction = released.length > 0 ? 'released' : 'ignored';
    this.auditHook(platform, session, input, action);
    return { session: session.id, action };
  }

  /** Finds the bus session for an app session, creating it on first sight. */
  private hookSession(platform: Platform, input: HookInput): SessionRecord {
    const existing = this.store.findByAppSession(platform, input.appSessionId);
    if (existing) {
      // Touch and verify together: a hook that reached us proves the app runs
      // hooks, and says where when it was told to (`--surface`). A Copilot
      // hook that doesn't say is Desktop: an old `cli` label would hand it a key.
      const surface = input.surface ?? (platform === 'copilot' ? 'desktop' : undefined);
      this.store.transaction(() => {
        this.store.touchSession(existing.id, input.branch ? { branch: input.branch } : {});
        this.store.markHookVerified(existing.id, surface);
        this.keepHostSessionId(platform, existing.id, input);
      });
      return this.reload(existing.id);
    }
    return this.store.transaction(() => {
      const created = this.createSession({
        platform,
        project: input.project,
        branch: input.branch,
        purpose: undefined,
        appSessionId: input.appSessionId,
        source: 'hook',
        cwd: input.cwd,
        surface: input.surface ?? 'desktop',
        hookVerified: true,
      });
      this.keepHostSessionId(platform, created.id, input);
      return this.reload(created.id);
    });
  }

  private keepHostSessionId(platform: Platform, id: string, input: HookInput): void {
    if (platform === 'claude' && input.hostSessionId) {
      this.store.setHostSessionId(id, input.hostSessionId);
    }
  }

  /**
   * Holds the approval DM for a permission prompt (see APPROVAL). Claude
   * sends both a PermissionRequest and a permission_prompt Notification for
   * one prompt, so a Notification joins a DM already held; a new
   * PermissionRequest means the earlier prompt was answered and replaces it.
   * With remote approvals on, a PermissionRequest also opens an approval
   * beside the held DM (Phase 4); a Notification never does.
   */
  private holdPermission(
    session: SessionRecord,
    input: HookInput,
  ): { action: HookAction; approvalId?: string | undefined } {
    const ownTool = isOwnToolPrompt(input);
    // A read-only prompt leaves any held DM alone: parallel subagents share a
    // session, so it may be for a write prompt that still waits.
    if (!ownTool && isReadOnlyToolPrompt(input)) return { action: 'read_only' };
    const held = this.store.heldPings(session.id).filter((ping) => ping.kind === 'permission');
    if (input.event === 'Notification') {
      if (held.length > 0) return { action: 'held' };
      // Claude's notification for the read-only prompt just handled may name
      // the tool by its display name; it's the same prompt.
      if (this.justSkippedReadOnly(session)) return { action: 'read_only' };
    }
    const approvalId = this.store.transaction(() => {
      for (const ping of held) this.closeHeldPing(ping, 'cancelled', 'superseded');
      const ping = this.store.holdPing({
        sessionId: session.id,
        kind: 'permission',
        text: permissionText(input, ownTool),
        dueAt: new Date(this.now().getTime() + APPROVAL.graceMs),
        toolName: normalizeToolName(input.toolName),
        toolSummary: exactToolSummary(input.toolSummary),
        toolCallId: heldToolCallId(input),
        toolInputHash: input.toolInputHash ?? null,
      });
      this.store.appendEvent({
        kind: 'ping.held',
        platform: session.platform,
        sessionId: session.id,
        data: { pingId: ping.id, kind: ping.kind, event: input.event, ownTool },
      });
      return input.event === 'PermissionRequest'
        ? this.approvals?.open(session, input, ping.id)?.id
        : undefined;
    });
    return { action: 'held', approvalId };
  }

  /**
   * Whether the session's last hook event was a read-only PermissionRequest,
   * within READ_ONLY_PAIR_MS: Claude's Notification for it follows at once.
   */
  private justSkippedReadOnly(session: SessionRecord): boolean {
    // A completion from a parallel call may land between the two (#465).
    const last = this.store.latestEvent({
      kind: 'hook',
      sessionId: session.id,
      dataField: { name: 'event', value: NOT_COMPLETION_EVENTS },
    });
    if (last?.event !== 'PermissionRequest' || last.action !== 'read_only') return false;
    const at = typeof last.eventAt === 'string' ? Date.parse(last.eventAt) : Number.NaN;
    return this.now().getTime() - at <= READ_ONLY_PAIR_MS;
  }

  /**
   * Drops a session's held DMs and clears recently sent plain permission DMs:
   * the session moved on (`reason` says how). Tool-level events with
   * `toolName` only match held pings for the same tool call (#262).
   */
  private cancelHeldPings(session: SessionRecord, reason: string, input?: HookInput): void {
    const toolCallId = exactToolCallId(input?.toolCallId);
    const completion = COMPLETION_EVENTS.has(reason);
    // Claude's batch completion does not identify an ID-less PermissionRequest.
    // Neither it nor a fieldless tool completion can prove the session moved on.
    if (
      session.platform === 'claude' &&
      (reason === 'PostToolBatch' || (completion && toolCallId === null))
    ) {
      return;
    }
    const hasToolIdentity =
      input?.toolName !== undefined ||
      input?.toolCallId !== undefined ||
      input?.toolIdRejected === true ||
      input?.toolInputHash !== undefined;
    const toolScope: ToolScope | undefined =
      TOOL_EVENTS.has(reason) && hasToolIdentity
        ? {
            toolName: normalizeToolName(input.toolName),
            toolSummary: exactToolSummary(input.toolSummary),
            toolCallId,
            idRejected: input.toolIdRejected === true || isLossyToolCallId(input.toolCallId),
            toolInputHash: input.toolInputHash ?? null,
          }
        : undefined;
    if (session.platform === 'claude' && completion && toolScope !== undefined) {
      this.clearIdenticalCall(session, toolScope, input?.durationMs);
    }
    const staleSince = new Date(this.now().getTime() - APPROVAL.staleMs);
    // Every held, sent, recently cancelled (without a matching completion),
    // throttled or flushed-approval DM of the session: a fingerprint (name plus
    // hash or summary) only identifies one invocation when exactly one of them
    // has it. A cancelled or superseded one may still be running with no row
    // left (#262, #398).
    const candidates = new Map<number, HeldPingRecord>();
    if (toolScope !== undefined) {
      for (const ping of this.store.heldPings(session.id)) candidates.set(ping.id, ping);
      for (const ping of this.store.sentHeldPingsWithPost(session.id, staleSince)) {
        candidates.set(ping.id, ping);
      }
      for (const ping of this.store.cancelledInFlightPings(session.id, staleSince)) {
        candidates.set(ping.id, ping);
      }
      for (const ping of this.store.inFlightPings(session.id, staleSince)) {
        candidates.set(ping.id, ping);
      }
    }
    const siblings = [...candidates.values()];
    // Phase 4 approvals and non-Codex pings require strict invocation identity
    // (an ID on only one side is ambiguous). Codex plain held_pings allow hash/
    // exact-summary matching when the held PermissionRequest had no tool_use_id
    // because codex.exe omits tool_use_id on PermissionRequest but sends it on
    // PostToolUse, so only a completion may use it: another call's PreToolUse
    // with identical arguments says nothing about this one (#262).
    const codexCompletion = session.platform === 'codex' && completion;
    const fingerprintOk = !(session.platform === 'codex' && reason === 'PreToolUse');
    // A command hash alone can't say which call finished, so a Codex completion
    // without an ID leaves a waiting approval open.
    const matchesStrict = (ping: HeldPingRecord): boolean =>
      toolScope === undefined ||
      (!(codexCompletion && toolCallId === null) &&
        matchesToolScope(ping, toolScope, false, siblings, fingerprintOk));
    const matchesPlain = (ping: HeldPingRecord): boolean =>
      toolScope === undefined ||
      matchesToolScope(ping, toolScope, codexCompletion, siblings, fingerprintOk);
    const matchesPingId = toolScope
      ? (pingId: number) => {
          const ping = this.store.heldPing(pingId);
          return ping !== undefined && matchesStrict(ping);
        }
      : undefined;
    const held = this.store.heldPings(session.id).filter((ping) => {
      const hasWaitingApproval =
        this.approvals !== undefined && this.store.approvalForPing(ping.id)?.state === 'waiting';
      return hasWaitingApproval ? matchesStrict(ping) : matchesPlain(ping);
    });
    const sentToClear = this.store
      .sentHeldPingsWithPost(session.id, staleSince)
      .filter(matchesPlain);
    // A call that failed still ran, so its prompt was answered.
    const finished = toolScope === undefined ? UNNAMED_COMPLETION : 'PostToolUse';
    const why = completion ? finished : reason;
    // An approval outlives its held DM once the DM is sent, and I may still
    // answer in the app after that (A11), so it's cancelled even with no
    // held DM left. Both close together, or neither does. (Every hook event
    // comes here; with no held DM or sent DM to clear, cancelForSession opens
    // no transaction unless the session has a waiting approval.)
    if (held.length === 0 && sentToClear.length === 0) {
      this.approvals?.cancelForSession(session.id, why, matchesPingId);
      return;
    }
    let shouldKick = false;
    this.store.transaction(() => {
      this.approvals?.cancelForSession(session.id, why, matchesPingId);
      for (const ping of held) this.closeHeldPing(ping, 'cancelled', why);
      for (const ping of sentToClear) {
        if (this.clearSentHeldPing(ping, why)) shouldKick = true;
      }
    });
    if (shouldKick) this.queue.kick();
  }

  /**
   * Clears the Claude prompt a finished call may answer (#465). Claude's
   * PermissionRequest has no call ID, so only the tool name and input hash can
   * say which, and only when a single prompt of the whole session, of any age
   * or state, still lacks a completion with them. The call is then recorded as
   * done, even when its DM was closed earlier. It can only take Slack buttons
   * away, never approve.
   */
  private clearIdenticalCall(
    session: SessionRecord,
    scope: ToolScope,
    durationMs: number | undefined,
  ): void {
    const { toolName, toolInputHash, toolCallId, idRejected } = scope;
    if (idRejected || toolCallId === null || toolName === null || toolInputHash === null) return;
    const [ping, ...others] = this.store.unfinishedPings(session.id, toolName, toolInputHash);
    // A prompt that had an ID is matched by it, never by fingerprint.
    if (ping === undefined || others.length > 0 || ping.toolCallId !== null) return;
    let shouldKick = false;
    this.store.transaction(() => {
      this.store.appendEvent({
        kind: 'ping.done',
        sessionId: session.id,
        data: { pingId: ping.id, durationMs: durationMs ?? null },
      });
      this.approvals?.cancelForSession(
        session.id,
        IDENTICAL_COMPLETION,
        (pingId) => pingId === ping.id,
      );
      if (ping.state === 'held') this.closeHeldPing(ping, 'cancelled', IDENTICAL_COMPLETION);
      else if (ping.state === 'sent') {
        shouldKick = this.clearSentHeldPing(ping, IDENTICAL_COMPLETION);
      }
    });
    if (shouldKick) this.queue.kick();
  }

  /**
   * Clears matching own-tool permission pings (and edits recently sent plain
   * DMs) held on a hook-verified sibling session of the same platform when an
   * unlinked session (`register` without a hook session ID) executes the exact
   * keyed agent-bus MCP call (#444).
   */
  private cancelSiblingOwnToolPings(caller: SessionRecord, action: string): void {
    const expectedTool = (ACTION_TOOL[action] ?? action).toLowerCase();
    const matchesOwnCall = (ping: HeldPingRecord): boolean =>
      ownToolName(ping.toolName) === expectedTool && ownToolSession(ping) === caller.id;
    const staleSince = new Date(this.now().getTime() - APPROVAL.staleMs);
    const held = this.store.siblingHeldPings(caller.platform, caller.id).filter(matchesOwnCall);
    const sentToClear = this.store
      .siblingSentHeldPingsWithPost(caller.platform, caller.id, staleSince)
      .filter(matchesOwnCall);
    const approvalPingIdsBySession = new Map<string, Set<number>>();
    const addApprovalPing = (sessionId: string, pingId: number): void => {
      let ids = approvalPingIdsBySession.get(sessionId);
      if (!ids) {
        ids = new Set<number>();
        approvalPingIdsBySession.set(sessionId, ids);
      }
      ids.add(pingId);
    };
    if (this.approvals !== undefined) {
      for (const ping of held) addApprovalPing(ping.sessionId, ping.id);
      for (const approval of this.store.waitingApprovals()) {
        if (approval.platform !== caller.platform || approval.sessionId === caller.id) continue;
        const owner = this.store.getSession(approval.sessionId);
        if (!owner?.hookVerified || owner.appSessionId === null) continue;
        const ping = this.store.heldPing(approval.heldPingId);
        if (ping !== undefined && matchesOwnCall(ping)) {
          addApprovalPing(approval.sessionId, ping.id);
        }
      }
    }
    if (held.length === 0 && sentToClear.length === 0 && approvalPingIdsBySession.size === 0) {
      return;
    }
    let shouldKick = false;
    this.store.transaction(() => {
      for (const [sessionId, pingIds] of approvalPingIdsBySession) {
        this.approvals?.cancelForSession(sessionId, 'mcp', (pingId) => pingIds.has(pingId));
      }
      for (const ping of held) this.closeHeldPing(ping, 'cancelled', 'mcp');
      for (const ping of sentToClear) {
        if (this.clearSentHeldPing(ping, 'mcp')) shouldKick = true;
      }
    });
    if (shouldKick) this.queue.kick();
  }

  /**
   * Updates a plain permission DM that already flushed to Slack (or is still
   * queued) so it no longer asks to "Answer in the app.", and clears
   * `post_id` so it edits at most once (#262).
   */
  private clearSentHeldPing(ping: HeldPingRecord, reason: string): boolean {
    if (ping.postId === null) return false;
    const post = this.store.getPost(ping.postId);
    if (!post || post.state === 'failed') {
      this.recordClearedPing(ping, reason);
      return false;
    }
    const updated = resolvedPermissionText(post.text, movedOnLine(reason));
    if (this.store.updateQueuedPost(post.id, updated, post.blocks)) {
      this.recordClearedPing(ping, reason);
      return false;
    }
    if (post.state === 'sent' && post.slackChannelId && post.slackTs) {
      if (this.editor) {
        this.editor.update(post.slackChannelId, post.slackTs, updated, post.blocks);
        this.recordClearedPing(ping, reason);
        return false;
      }
      this.store.enqueueEdit({
        channel: post.slackChannelId,
        ts: post.slackTs,
        text: updated,
        blocks: post.blocks,
      });
      this.recordClearedPing(ping, reason);
      return true;
    }
    return false;
  }

  private recordClearedPing(ping: HeldPingRecord, reason: string): void {
    this.store.setHeldPingPost(ping.id, null);
    this.store.appendEvent({
      kind: 'ping.cleared',
      sessionId: ping.sessionId,
      data: { pingId: ping.id, kind: ping.kind, reason },
    });
  }

  /**
   * Sends the held DMs whose grace period is over, keeping the per-session
   * throttle. A held DM older than APPROVAL.staleMs is dropped instead.
   * Returns how many were sent. Run by the broker every APPROVAL.tickMs.
   */
  flushHeldPings(): number {
    const now = this.now();
    let sent = 0;
    for (const ping of this.store.duePings(now)) {
      const session = this.store.getSession(ping.sessionId);
      if (!session) {
        this.closeHeldPing(ping, 'stale', 'no_session');
        continue;
      }
      if (now.getTime() - Date.parse(ping.createdAt) > APPROVAL.staleMs) {
        this.closeHeldPing(ping, 'stale', 'too_old');
        continue;
      }
      const action = this.store.transaction(() => {
        let approval = this.approvals ? this.store.approvalForPing(ping.id) : undefined;
        // Past its deadline but not yet ticked (the tick lags up to 10 s, or
        // the machine slept): expire it here, so no button goes out for an
        // approval nobody can answer, and send the plain DM instead.
        if (
          this.approvals &&
          approval?.state === 'waiting' &&
          Date.parse(approval.deadlineAt) <= now.getTime()
        ) {
          this.approvals.close(approval.id, 'expired', 'deadline');
          approval = undefined;
        }
        let result: HookAction;
        let postId: number | undefined;
        if (this.approvals && approval?.state === 'waiting') {
          result = this.approvals.post(
            approval,
            ping,
            session,
            this.urgentDmAllowed(session, 'approval'),
          );
        } else {
          // Its hook stopped during the grace, but the app may still ask. An
          // approval DM skips the throttle, so this stand-in does too (#369).
          const hookStopped = approval?.state === 'expired' && approval.reason === 'no_hook';
          ({ action: result, postId } = this.hookPing(
            session,
            'permission',
            'urgent',
            hookStopped ? resolvedPermissionText(ping.text, HOOK_STOPPED) : ping.text,
            !hookStopped,
          ));
        }
        this.store.closeHeldPing(ping.id, result === 'sent' ? 'sent' : 'throttled');
        if (result === 'sent' && postId !== undefined) {
          this.store.setHeldPingPost(ping.id, postId);
        }
        this.store.appendEvent({
          kind: 'ping.flushed',
          platform: session.platform,
          sessionId: session.id,
          data: { pingId: ping.id, action: result },
        });
        return result;
      });
      if (action === 'sent') {
        sent++;
        // After the commit, so a DM whose flush rolled back is never sent.
        this.queue.kick();
      }
    }
    return sent;
  }

  private closeHeldPing(ping: HeldPingRecord, state: 'cancelled' | 'stale', reason: string): void {
    if (!this.store.closeHeldPing(ping.id, state)) return;
    this.store.appendEvent({
      kind: `ping.${state}`,
      sessionId: ping.sessionId,
      data: { pingId: ping.id, kind: ping.kind, reason },
    });
  }

  private hookPing(
    session: SessionRecord,
    kind: HookKind,
    urgency: Urgency,
    mrkdwn: string,
    throttle = true,
  ): { action: HookAction; postId?: number | undefined } {
    const since = new Date(this.now().getTime() - HOOK_THROTTLE_MS[kind]);
    const recent = this.store.countEvents({
      kind: 'notify',
      sessionId: session.id,
      since,
      dataField: { name: 'hook', value: kind },
    });
    if (throttle && recent > 0) return { action: 'throttled' };
    try {
      const { postId } = this.deliver(session, urgency, mrkdwn, { source: 'hook', hook: kind });
      return { action: 'sent', postId };
    } catch (error) {
      if (error instanceof BusError && error.code === 'rate_limited') {
        return { action: 'rate_limited' };
      }
      throw error;
    }
  }

  // Shared rules

  /** Applies the per-session caps, audits, and queues the post. `mrkdwn` must already be escaped. */
  private deliver(
    session: SessionRecord,
    urgency: Urgency,
    mrkdwn: string,
    audit: Record<string, unknown>,
  ): { route: Route; postId?: number | undefined } {
    this.checkCaps(session, urgency, 'notify');
    const route: Route = urgency === 'urgent' ? 'dm' : urgency === 'normal' ? 'thread' : 'digest';
    let postId: number | undefined;
    this.store.transaction(() => {
      this.store.touchSession(session.id);
      this.store.appendEvent({
        kind: 'notify',
        platform: session.platform,
        sessionId: session.id,
        data: { urgency, route, ...audit },
      });
      if (route === 'dm') {
        postId = this.store.enqueue({
          target: DM_TARGET,
          sessionId: session.id,
          text: urgentText(session, mrkdwn),
          ...sessionStyle(this.store, session),
        }).id;
      } else if (route === 'thread') {
        this.postInThread(session, mrkdwn);
      } else {
        this.store.addDigestItem(session.id, mrkdwn);
      }
    });
    if (route !== 'digest') this.queue.kick();
    return { route, postId };
  }

  /**
   * Whether an approval or idle DM may go out under the session's caps: false
   * exactly where an urgent notify would be refused (and audited the same
   * way). Only a store failure throws.
   */
  urgentDmAllowed(session: SessionRecord, action: 'approval' | 'idle_alert'): boolean {
    try {
      this.checkCaps(session, 'urgent', action);
      return true;
    } catch (error) {
      if (error instanceof BusError && error.code === 'rate_limited') return false;
      throw error;
    }
  }

  /** The per-session hourly caps; every post (and every question) counts. */
  private checkCaps(session: SessionRecord, urgency: Urgency, action: string): void {
    const since = this.hourAgo();
    const sent = this.store.countEvents({ kind: 'notify', sessionId: session.id, since });
    const urgentSent =
      urgency === 'urgent'
        ? this.store.countEvents({
            kind: 'notify',
            sessionId: session.id,
            since,
            dataField: { name: 'urgency', value: 'urgent' },
          })
        : 0;
    if (sent >= LIMITS.notifyPerSession || urgentSent >= LIMITS.urgentPerSession) {
      this.deny(session.platform, session.id, 'rate_limited', action);
      throw new BusError(
        'rate_limited',
        'Notification limit reached for this session; batch updates or wait before sending more.',
      );
    }
  }

  private createSession(input: {
    platform: Platform;
    project: string | undefined;
    branch: string | undefined;
    purpose: string | undefined;
    appSessionId?: string;
    source: 'mcp' | 'hook' | 'worker';
    cwd?: string | undefined;
    surface?: SessionSurface;
    hookVerified?: boolean;
    scope?: SessionScope | undefined;
  }): SessionRecord {
    const project = input.project ? projectSlug(input.project) : NO_PROJECT;
    const projectChannel = `proj-${project}`;
    // When the channel list isn't loaded yet, keep the project channel; the
    // post queue still falls back to #agents if the bot isn't in it.
    const channel =
      project === NO_PROJECT || this.channels?.isMember(projectChannel) === false
        ? FALLBACK_CHANNEL
        : projectChannel;
    let id = newSessionId(input.platform, project);
    while (this.store.getSession(id)) id = newSessionId(input.platform, project);
    const session = this.store.insertSession({
      id,
      platform: input.platform,
      project,
      branch: input.branch ?? null,
      purpose: input.purpose ?? null,
      channel,
      appSessionId: input.appSessionId ?? null,
      ...(input.surface ? { surface: input.surface } : {}),
      ...(input.hookVerified ? { hookVerified: true } : {}),
      crossProject: input.scope === 'all',
    });
    this.store.appendEvent({
      kind: 'session.created',
      platform: input.platform,
      sessionId: id,
      data: {
        source: input.source,
        project,
        branch: input.branch ?? null,
        purpose: input.purpose ?? null,
        scope: scopeOf(session),
        ...(input.cwd ? { cwd: input.cwd } : {}),
      },
    });
    return session;
  }

  /** Queues the thread root once per session; it becomes the thread for later posts. */
  private announce(session: SessionRecord): void {
    if (session.announcedAt) return;
    this.store.enqueue({
      target: session.channel,
      sessionId: session.id,
      inThread: true,
      text: sessionStartText(session),
      ...sessionStyle(this.store, session),
    });
    this.store.markAnnounced(session.id);
  }

  /** Posts a broker-owned notice, including to previously unannounced hook sessions. */
  postToSessionThread(sessionId: string, mrkdwn: string): void {
    this.store.transaction(() => this.postInThread(this.reload(sessionId), mrkdwn));
    queueMicrotask(() => this.queue.kick());
  }

  private postInThread(session: SessionRecord, mrkdwn: string): void {
    this.announce(this.reload(session.id));
    this.store.enqueue({
      target: session.channel,
      sessionId: session.id,
      inThread: true,
      text: mrkdwn,
      ...sessionStyle(this.store, session),
    });
  }

  private reregister(input: RegisterInput, id: string): RegisterResult {
    // A missing or wrong key is refused before anything changes (#66).
    const session = this.keyedSession(input.platform, id, input.key, 'register');
    const purposeChanged = input.purpose !== session.purpose;
    const previousScope = scopeOf(session);
    const scope = input.scope ?? previousScope;
    const key = this.store.transaction(() => {
      this.store.touchSession(id, {
        purpose: input.purpose,
        ...(input.branch ? { branch: input.branch } : {}),
      });
      if (scope !== previousScope) this.changeScope(id, scope);
      this.store.appendEvent({
        kind: 'session.registered',
        platform: input.platform,
        sessionId: id,
        data: { purpose: input.purpose, branch: input.branch ?? null, scope, previousScope },
      });
      const updated = this.reload(id);
      if (!updated.announcedAt) {
        // The root post carries the purpose and scope, so no separate posts.
        this.announce(updated);
      } else {
        if (purposeChanged) {
          this.postInThread(updated, `*Purpose:* ${toSlackMrkdwn(input.purpose)}`);
        }
        if (scope !== previousScope) this.postInThread(updated, scopeLine(scope));
      }
      return this.issueKey(updated, 'register');
    });
    this.queue.kick();
    return { session: this.reload(id), created: false, key };
  }

  /**
   * Turning the scope off drops the session's waiting offers from other projects:
   * they would be thrown away when taken, and a later "all" couldn't offer them again.
   */
  private changeScope(id: string, scope: SessionScope): void {
    this.store.setCrossProject(id, scope === 'all');
    if (scope === 'project') this.store.dropWaitingOffers(id);
  }

  /**
   * A session the caller may act on, proven by its key as well as the
   * platform token (#65): without the key, any session of the same platform
   * could act as another. Every tool but a new `register` needs it (Phase 3
   * from the start, #65; Phase 1-2 since #66). A missing or wrong key is
   * refused and audited, and the key itself is never written anywhere.
   */
  requireKeyedSession(
    platform: Platform,
    id: string,
    key: string | undefined,
    action: string,
    beforeUse?: (session: SessionRecord) => void,
  ): SessionRecord {
    const session = this.keyedSession(platform, id, key, action, beforeUse);
    this.store.touchSession(session.id);
    return session;
  }

  /**
   * `beforeUse` runs once the key has matched and the worker policy passed,
   * before anything records the session as active: a refusal it throws
   * leaves `last_seen_at` and `session.used` as they were (#177 review).
   */
  private keyedSession(
    platform: Platform,
    id: string,
    key: string | undefined,
    action: string,
    beforeUse?: (session: SessionRecord) => void,
  ): SessionRecord {
    const session = this.store.getSession(id);
    if (!session) {
      this.deny(platform, null, 'unknown_session', action, id);
      throw new BusError(
        'unknown_session',
        `Unknown session "${id}". Call register without a session to get one.`,
      );
    }
    if (session.platform !== platform) {
      this.deny(platform, null, 'wrong_platform', action, id);
      throw new BusError('wrong_platform', `Session "${id}" belongs to another platform.`);
    }
    if (!key) {
      this.deny(platform, null, 'missing_key', action, id);
      throw new BusError(
        'missing_key',
        "This tool needs your session key: pass it as `key`. It's in your startup context or " +
          'your last register result; if you lost it, call register without a session to start a new one.',
      );
    }
    const stored = this.store.sessionKeyHash(id);
    if (!stored || !this.acceptKey(id, key, stored)) {
      this.deny(platform, null, 'bad_key', action, id);
      throw new BusError(
        'bad_key',
        `That isn't the current key for session "${id}". Use the newest key your context ` +
          'gave you (each new one replaces the last); if you have none, call register without a session.',
      );
    }
    // The worker policy comes after the key, so only the worker itself can
    // learn what it may not do, and before anything marks the session used.
    if (session.surface === 'worker' && !WORKER_TOOLS.has(ACTION_TOOL[action] ?? action)) {
      this.refuseWorker(session, action);
    }
    beforeUse?.(session);
    // ownedSession repeats the lookup on purpose: it is the one place that marks
    // the session used and drops held pings, and that must happen only once
    // the key has matched.
    return this.ownedSession(platform, id, action);
  }

  /** Refuses a read-only worker's call and audits it (#177, D-N). */
  refuseWorker(session: SessionRecord, action: string, why?: string): never {
    this.deny(session.platform, session.id, 'worker_refused', action);
    throw new BusError(
      'worker_refused',
      why ??
        `A read-only worker can't call ${ACTION_TOOL[action] ?? action}. It may call only ` +
          `${[...WORKER_TOOLS].join(', ')}.`,
    );
  }

  /**
   * Whether the key is the session's newest, or one replaced since a
   * compaction that it may still hold (#492). Using a key ends the older ones:
   * the agent has moved past them.
   */
  private acceptKey(id: string, key: string, newest: string): boolean {
    if (sessionKeyMatches(key, newest)) {
      this.store.keepOldSessionKeys(id, 0);
      return true;
    }
    const old = this.store.oldSessionKeyHashes(id);
    const used = old.findIndex((hash) => sessionKeyMatches(key, hash));
    if (used === -1) return false;
    this.store.keepOldSessionKeys(id, old.length - used);
    return true;
  }

  /**
   * Gives a session a new key; returns the key (#65). It replaces any earlier
   * one at once, unless `keepOld`: a compacted agent goes on with the key in its
   * summary until it sees the new one, which can take until the next prompt
   * when the hook gave up waiting for the broker (#492).
   */
  private issueKey(
    session: SessionRecord,
    source: 'register' | 'hook' | 'worker',
    keepOld = false,
  ): string {
    const key = mintSessionKey();
    this.store.transaction(() => {
      this.store.setSessionKeyHash(session.id, hashSessionKey(key), keepOld);
      this.store.appendEvent({
        kind: 'session.key_issued',
        platform: session.platform,
        sessionId: session.id,
        data: { source },
      });
    });
    return key;
  }

  /** A session the calling platform may act on. Identity comes from the token, not the ID. */
  private ownedSession(platform: Platform, id: string, action: string): SessionRecord {
    const session = this.store.getSession(id);
    if (!session) {
      this.deny(platform, null, 'unknown_session', action, id);
      throw new BusError(
        'unknown_session',
        `Unknown session "${id}". Call register without a session to get one.`,
      );
    }
    if (session.platform !== platform) {
      this.deny(platform, null, 'wrong_platform', action, id);
      throw new BusError('wrong_platform', `Session "${id}" belongs to another platform.`);
    }
    this.markUsed(session, action);
    // An agent can't call tools while a permission prompt waits on me, so a
    // call means no prompt is waiting any more.
    this.cancelHeldPings(session, 'mcp');
    // An unlinked session (`register` without a hook session ID) has no hooks
    // of its own; its app's PermissionRequest landed on a hook-verified sibling
    // session on the same platform (#444).
    if (session.appSessionId === null && !session.hookVerified && session.surface !== 'worker') {
      this.cancelSiblingOwnToolPings(session, action);
    }
    this.idleAlerts?.clear(session.id, 'moved');
    return session;
  }

  private deny(
    platform: Platform,
    sessionId: string | null,
    reason: BusErrorCode,
    action: string,
    claimed?: string,
  ): void {
    this.store.appendEvent({
      kind: 'denied',
      platform,
      sessionId,
      data: { action, reason, ...(claimed ? { claimedSession: claimed } : {}) },
    });
  }

  private reload(id: string): SessionRecord {
    return found(this.store.getSession(id), `session ${id}`);
  }

  private hourAgo(): Date {
    return new Date(this.now().getTime() - HOUR_MS);
  }
}

export function sessionStartText(session: SessionRecord): string {
  const branch = session.branch ? ` on \`${escapeSlackText(session.branch)}\`` : '';
  const purpose = session.purpose ? `\n> ${toSlackMrkdwn(session.purpose)}` : '';
  const scope = session.crossProject ? `\n${scopeLine('all')}` : '';
  return `:large_green_circle: *Session started* \`${session.id}\`${branch}${sessionLink(session)}${purpose}${scope}`;
}

function scopeLine(scope: SessionScope): string {
  return scope === 'all'
    ? "*Scope:* takes its platform's pool tasks in every project"
    : '*Scope:* takes pool tasks in its own project only';
}

/** `mrkdwn` must already be escaped. */
export function urgentText(session: SessionRecord, mrkdwn: string): string {
  return `:rotating_light: \`${session.id}\`${taskLabel(session.purpose)} needs you${sessionLink(session)}\n${mrkdwn}`;
}

/**
 * Codex Desktop 26.1209 spawns short-lived `source: "fork"` helpers (e.g.
 * follow-up prompt suggestions) and ephemeral `source: "startup"` background
 * helpers (`ephemeral: true`, no rollout file) (#259). Both stay passive at
 * SessionStart so they cannot claim a free lease ahead of an interactive thread
 * or send spurious contention DMs.
 */
function isCodexDesktopHelperStart(
  platform: Platform,
  session: SessionRecord,
  input: Pick<HookInput, 'source' | 'ephemeral'>,
): boolean {
  return (
    platform === 'codex' &&
    session.surface === 'desktop' &&
    (input.source === 'fork' || input.ephemeral === true)
  );
}

/** Updates a sent plain Slack message (blocks may be null); fire-and-forget like MessageEditor. */
export interface PlainMessageEditor {
  update(channel: string, ts: string, text: string, blocks: unknown[] | null): void;
}

/** What leases add to a hook's context (#31): see `leases.ts`. */
export interface LeaseHooks {
  atSessionStart(session: SessionRecord, options?: { passive?: boolean }): string | undefined;
  atPrompt(session: SessionRecord): string | undefined;
  /** Releases the ended session's leases; the repos it let go (#100). */
  atSessionEnd(session: SessionRecord): string[];
}

/** What idle alerts need to hear from hooks (#341): see `idle-alerts.ts`. */
export interface IdleAlertHooks {
  arm(session: SessionRecord, message: string | undefined): void;
  clear(sessionId: string, outcome: 'moved' | 'ended'): void;
}

function joinContext(...parts: (string | undefined)[]): string | undefined {
  const present = parts.filter((part): part is string => Boolean(part));
  return present.length > 0 ? present.join('\n\n') : undefined;
}

export function sessionContext(session: SessionRecord, key: string): string {
  return (
    `agent-bus: this session's bus ID is ${session.id}. ` +
    'Pass it as `session` to every agent-bus MCP tool. ' +
    `Its secret key is ${key}: pass it as \`key\` to every agent-bus tool. ` +
    'Never post, share or write the key anywhere else; a newer key replaces this one.' +
    titleRequest(session)
  );
}

/**
 * Asks a Claude desktop session to name itself after its bus ID, so its sidebar
 * entry can be matched to its Slack posts (#479). The ID goes first to survive
 * the sidebar cutting the title off.
 */
function titleRequest(session: SessionRecord): string {
  if (session.platform !== 'claude' || session.surface !== 'desktop') return '';
  const shortId = session.id.slice(session.id.lastIndexOf('/') + 1);
  return (
    ' If you have the `set_session_title` tool, once you know your task call it with ' +
    `\`session_id: "self"\` and the title \`${shortId} · <repo> #<issue>: <task>\` ` +
    '(leave out an issue number you lack), update it when the task changes, ' +
    'and give `register` the same task as `purpose`. Keep a title the user chose.'
  );
}

export function permissionText(input: HookInput, ownTool = false): string {
  const tool = input.toolName
    ? `*${escapeSlackText(redactSessionKeys(input.toolName))}*`
    : 'a tool';
  const raw = input.toolSummary ?? input.message;
  // A session key must never reach Slack, even from an older hook CLI (#107).
  const detail = raw === undefined ? undefined : redactSessionKeys(raw);
  const block = detail ? `\n${codeBlock(detail)}` : '';
  const why = ownTool
    ? "\nIt's an agent-bus tool: until you answer, this session can't reach you through the bus."
    : '';
  return `:lock: Waiting for your approval to use ${tool}${block}${why}\nAnswer in the app.`;
}

/** `waiting`: my replies the agent hasn't read (e.g. past the Stop-hook cap). */
export function stopText(input: HookInput, waiting = 0): string {
  const snippet = input.lastMessage ? `\n${quote(input.lastMessage)}` : '';
  const replies = waiting === 1 ? '1 reply' : `${waiting} replies`;
  const unread =
    waiting > 0
      ? `\n_${replies} from you not read yet: they reach it at its next \`check_inbox\` or stop._`
      : '';
  return `:hourglass_flowing_sand: Turn finished; waiting for you${snippet}${unread}`;
}

interface ToolScope {
  toolName: string | null;
  toolSummary: string | null;
  toolCallId: string | null;
  /** The event supplied an ID that was discarded as lossy: it identifies no call. */
  idRejected: boolean;
  toolInputHash: string | null;
}

const REDACTED_MARKER = 'abk_[hidden]';
const OWN_TOOL_NAME = /^mcp__agent[-_]bus__([a-z0-9_]+)$/i;

function ownToolName(toolName: string | null): string | undefined {
  return toolName === null ? undefined : OWN_TOOL_NAME.exec(toolName)?.[1]?.toLowerCase();
}

/**
 * Extracts the caller `session` argument from the start of an agent-bus
 * own-tool summary (`summarizeToolInput` puts `session` first on own tools).
 * Requiring `session:` at index 0 guarantees no preceding argument value
 * (including `repo` or `to_session`) can inject `"; session: <id>"` (#444).
 */
function parseSessionArg(summary: string): string | undefined {
  const first = summary.split('; ')[0] ?? '';
  if (!first.startsWith('session: ')) return undefined;
  const value = first.slice('session: '.length).trim();
  if (value.length === 0 || value.endsWith('…') || value.includes(REDACTED_MARKER)) {
    return undefined;
  }
  return value;
}

/**
 * Extracts the caller `session` argument from an agent-bus own-tool ping:
 * checks `toolSummary` first, then the opening line of the rendered code block
 * when a later argument was clipped (so `exactToolSummary` returned null) (#444).
 */
function ownToolSession(ping: Pick<HeldPingRecord, 'toolSummary' | 'text'>): string | undefined {
  if (ping.toolSummary !== null) return parseSessionArg(ping.toolSummary);
  const block = /\n```([^\n`]+)/.exec(ping.text)?.[1];
  return block ? parseSessionArg(block) : undefined;
}

function normalizeToolName(name: string | undefined): string | null {
  return name === undefined ? null : redactSessionKeys(name);
}

/**
 * Discards lossy invocation IDs (over-long or session-key-shaped) instead of
 * clipping or redacting them into a matchable string (#262).
 */
function exactToolCallId(id: string | undefined): string | null {
  if (id === undefined || id.length === 0 || id.length > HOOK_LIMITS.id) return null;
  if (redactSessionKeys(id) !== id || id.includes(REDACTED_MARKER)) return null;
  return id === REJECTED_TOOL_ID ? null : id;
}

function isLossyToolCallId(id: string | undefined): boolean {
  return id !== undefined && id.length > 0 && exactToolCallId(id) === null;
}

/**
 * Stored as a held DM's `tool_call_id` when its event supplied an ID that had
 * to be discarded. It matches no event, so such a DM waits for its own
 * outcome instead of falling back to a hash or summary that another call can
 * share; absent IDs stay `null` and remain distinct (#262).
 */
const REJECTED_TOOL_ID = 'agent-bus:rejected-tool-id';

function heldToolCallId(input: HookInput): string | null {
  const id = exactToolCallId(input.toolCallId);
  if (id !== null) return id;
  return input.toolIdRejected === true || isLossyToolCallId(input.toolCallId)
    ? REJECTED_TOOL_ID
    : null;
}

/** Whether two held DMs name the same tool call fingerprint (name plus hash, or name plus summary). */
function sameFingerprint(a: HeldPingRecord, b: HeldPingRecord): boolean {
  if (a.toolName === null || a.toolName !== b.toolName) return false;
  if (a.toolInputHash !== null || b.toolInputHash !== null) {
    return a.toolInputHash === b.toolInputHash;
  }
  return a.toolSummary !== null && a.toolSummary === b.toolSummary;
}

/**
 * Keeps an unambiguous tool summary for fallback matching when no `toolCallId`
 * or `toolInputHash` is present (#262). Clipped, redacted or empty summaries
 * return `null` so distinct calls never collide on a truncated display tuple.
 */
function exactToolSummary(summary: string | undefined): string | null {
  if (summary === undefined) return null;
  const trimmed = summary.trim();
  if (trimmed.length === 0 || trimmed.length > SNIPPET_CHARS || trimmed.endsWith('…')) {
    return null;
  }
  const redacted = redactSessionKeys(trimmed);
  if (redacted !== trimmed || trimmed.includes(REDACTED_MARKER)) return null;
  return trimmed;
}

function matchesToolScope(
  ping: HeldPingRecord,
  scope: ToolScope,
  allowHeldWithoutIdFallback: boolean,
  siblings: readonly HeldPingRecord[],
  fingerprintOk: boolean,
): boolean {
  // A discarded ID identifies nothing, on either side: stay open (#262).
  if (scope.idRejected || ping.toolCallId === REJECTED_TOOL_ID) return false;
  if (ping.toolCallId !== null) {
    if (scope.toolCallId === null || ping.toolCallId !== scope.toolCallId) return false;
    if (ping.toolInputHash !== null && scope.toolInputHash !== null) {
      return ping.toolInputHash === scope.toolInputHash;
    }
    return true;
  }
  if (scope.toolCallId !== null && !allowHeldWithoutIdFallback) return false;
  // Only a fingerprint left to decide: it must name exactly one held DM, and
  // Codex preflights never complete anything.
  if (!fingerprintOk) return false;
  if (siblings.some((other) => other.id !== ping.id && sameFingerprint(ping, other))) return false;
  if (ping.toolInputHash !== null && scope.toolInputHash !== null) {
    return ping.toolName === scope.toolName && ping.toolInputHash === scope.toolInputHash;
  }
  if (
    ping.toolInputHash === null &&
    scope.toolInputHash === null &&
    ping.toolName !== null &&
    scope.toolName !== null &&
    ping.toolSummary !== null &&
    scope.toolSummary !== null
  ) {
    return ping.toolName === scope.toolName && ping.toolSummary === scope.toolSummary;
  }
  return false;
}

function resolvedPermissionText(text: string, outcome: string): string {
  const ending = [ANSWER_IN_APP, HOOK_STOPPED].find((line) => text.endsWith(line));
  return ending
    ? `${text.slice(0, -ending.length)}${outcome}`
    : text.replace(ANSWER_IN_APP, outcome);
}

function truncate(text: string, max = SNIPPET_CHARS): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${trimmed.slice(0, max - 1)}…` : trimmed;
}

function codeBlock(text: string): string {
  // A ``` inside the text would end the block early.
  return '```' + escapeSlackText(truncate(text)).replaceAll('```', "'''") + '```';
}

export function quote(text: string): string {
  return toSlackMrkdwn(truncate(text))
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}
