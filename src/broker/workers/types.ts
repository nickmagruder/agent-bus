import type { WorkerPlatform } from '../../shared/platform.ts';
import type { RpcConnection } from './jsonrpc.ts';

/** How long a worker may take, and how much of its answer the broker keeps (#175). */
export const WORKER_LIMITS = {
  wallClockMs: 20 * 60_000,
  idleMs: 5 * 60_000,
  initializeMs: 60_000,
  sessionMs: 120_000,
  configMs: 30_000,
  maxResultChars: 20_000,
} as const;

/**
 * How many workers may run (#177, P5-8, D-M): active runs per repo and in
 * total, process starts an hour (spawns and resumes), resume attempts, and
 * how long a hibernated run waits.
 */
export const WORKER_CAPS = {
  perRepo: 1,
  global: 2,
  startsPerHour: 6,
  maxResumeAttempts: 2,
  hibernateTtlMs: 24 * 60 * 60_000,
} as const;

/** Gap between milestones mirrored to a task thread (#177, 4b). */
export const WORKER_MILESTONES = { minGapMs: 30_000 } as const;

/** The name of the one `mcpServers` item that may carry the worker's own bus token (D-F). */
export const AGENT_BUS_MCP_NAME = 'agent-bus';

/**
 * The agent-bus tools a read-only worker may use for its own task (#325, Nick
 * 2026-12-21): the only permission requests ever allowed, one call at a time.
 * `WORKER_TOOLS` in `service.ts` is the broker's own, separate check.
 */
export const WORKER_ALLOWED_BUS_TOOLS: ReadonlySet<string> = new Set([
  'ask_human',
  'wait_for_reply',
  'notify_human',
  'check_inbox',
  'update_task',
]);

/** ACP v1 `McpServerStdio`: an MCP server the agent starts. `command` is absolute. */
export interface AcpMcpServer {
  name: string;
  command: string;
  args: string[];
  env: { name: string; value: string }[];
}

/** A task brief from another agent: untrusted data, framed as such. */
export interface WorkerBrief {
  taskId: string;
  fromSession: string;
  title: string;
  brief: string;
  /** The PR's text for a review worker, which can't fetch it (#326); up to `MATERIAL_MAX`. */
  material?: string;
  /** The base branch's review rules for a review worker (#485); up to `RULES_MAX`. */
  rules?: string;
}

/**
 * Input a hibernated worker resumes with (#177, D-K): Nick's answer, an
 * expired question (its own text, for reference) or his reply, as
 * verified-human; an agent's message as untrusted data.
 */
export type WorkerInput =
  | { from: 'verified-human'; kind: 'answer' | 'expired' | 'reply'; text: string }
  | { from: 'agent'; session: string; text: string };

/** What a turn reports as it runs: counts, tool titles and denials, never the agent's text. */
export type WorkerUpdate =
  | { kind: 'message'; chars: number }
  | { kind: 'tool'; title: string; status: string }
  | { kind: 'denied'; title: string }
  | { kind: 'usage'; used: number; size: number };

/** How a turn ended; `text` is the agent's answer, kept up to `maxResultChars`. */
export interface WorkerTurnResult {
  stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled';
  text: string;
  truncated: boolean;
}

export type WorkerFailureReason =
  'protocol' | 'timeout' | 'idle' | 'exited' | 'lockdown' | 'refused';

/** Why a worker run ended badly. Messages carry reasons and exit codes, never worker text. */
export class WorkerFailure extends Error {
  readonly reason: WorkerFailureReason;
  readonly refusal?: 'policy_present' | 'policy_unreadable' | 'env_forced';

  constructor(reason: WorkerFailureReason, message: string, refusal?: WorkerFailure['refusal']) {
    super(message);
    this.name = 'WorkerFailure';
    this.reason = reason;
    if (refusal !== undefined) this.refusal = refusal;
  }
}

/** Per-CLI differences (D-A). Only a `verified` profile may run (#174). */
export interface WorkerProfile {
  platform: WorkerPlatform;
  verified: boolean;
  sessionMeta(): Record<string, unknown> | undefined;
  afterSession(ctx: {
    request: RpcConnection['request'];
    sessionId: string;
    response: unknown;
  }): Promise<void>;
  onSessionUpdate(update: unknown): 'ok' | 'violation';
  /**
   * The agent-bus tool a permission request's `toolCall` is for (`ask_human`),
   * read only from fields the CLI sets, never from the title or anything else
   * the model writes. `undefined` when it is another tool or can't be told for
   * certain (#325).
   */
  busTool(toolCall: unknown): string | undefined;
}

/** Permission request handed to an edit worker's broker gate (#179). */
export interface WorkerPermissionRequest {
  toolCall: unknown;
  options: readonly { optionId: string; kind: string }[];
}

/** Resolves one ACP permission prompt to `allow_once` or fail-closed `reject_once`. */
export type WorkerPermissionHandler = (
  request: WorkerPermissionRequest,
) => Promise<'allow_once' | 'reject_once'>;

/** What a worker run starts with. `ownToken` may appear only in the `agent-bus` item (D-F). */
export interface WorkerStartOptions {
  /** An absolute path to an existing folder. */
  cwd: string;
  mode: 'read_only' | 'workspace_edit';
  /** Required in `workspace_edit` mode; refused if omitted. */
  onPermission?: WorkerPermissionHandler;
  mcpServers: readonly AcpMcpServer[];
  model?: string;
  effort?: string;
  resumeSessionId?: string;
  ownToken: string;
  /** Every broker secret (`brokerSecrets`), the worker's own token included. */
  secrets: readonly string[];
}

/** Options for a resumed turn (#177, Task 7b). */
export interface ResumeOptions {
  /** True when retrying after a resumed turn failed mid-turn. */
  resend?: boolean;
}

/** One headless worker CLI (D-A). */
export interface CliWorkerAdapter {
  readonly platform: WorkerPlatform;
  /** `model`: the one the CLI says the session uses, if it says. */
  start(o: WorkerStartOptions): Promise<{ sessionId: string; model?: string }>;
  prompt(b: WorkerBrief, onUpdate?: (u: WorkerUpdate) => void): Promise<WorkerTurnResult>;
  /** One more turn on the open session, with the inputs framed per D-K (#177, Task 7a). */
  resume(
    inputs: readonly WorkerInput[],
    onUpdate?: (u: WorkerUpdate) => void,
    options?: ResumeOptions,
  ): Promise<WorkerTurnResult>;
  cancel(): Promise<void>;
  close(): Promise<{ code: number | null }>;
}
