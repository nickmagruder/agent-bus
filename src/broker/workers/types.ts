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

/** The name of the one `mcpServers` item that may carry the worker's own bus token (D-F). */
export const AGENT_BUS_MCP_NAME = 'agent-bus';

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
}

export type WorkerFailureReason =
  'protocol' | 'timeout' | 'idle' | 'exited' | 'lockdown' | 'refused';

/** Why a worker run ended badly. Messages carry reasons and exit codes, never worker text. */
export class WorkerFailure extends Error {
  readonly reason: WorkerFailureReason;

  constructor(reason: WorkerFailureReason, message: string) {
    super(message);
    this.name = 'WorkerFailure';
    this.reason = reason;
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
}
