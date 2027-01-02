/**
 * Hook command for Claude Code, Codex, Antigravity and Copilot CLI (Copilot Desktop's hooks don't run).
 *
 *   node <repo>/src/cli/hook.ts claude|codex|copilot|antigravity [--event NAME] [--surface desktop|cli]
 *
 * Reads the app's hook payload from stdin, forwards the useful fields to the
 * local broker (`POST /hook`) with this platform's token, and prints the
 * app's expected output. It must never fail the agent: any problem (broker
 * down, token missing, bad payload) is noted on stderr and it exits 0.
 */
import { parseArgs } from 'node:util';
import {
  APPROVAL_OUTCOMES,
  type ApprovalOutcome,
  DEFAULT_PORT,
  HOOK_SURFACES,
  HOST_SESSION_ID,
  type HookResponse,
  type HookSurface,
} from '../shared/hook-constants.ts';
import type { ApprovalRequest, HookRequest } from '../shared/hook-protocol.ts';
import { PLATFORMS, type Platform } from '../shared/platform.ts';
import {
  extractHookRequest,
  findRepo,
  isSubagentPayload,
  payloadCwd,
  renderHookOutput,
  renderPermissionDecision,
  tokenSource,
} from './hook-extract.ts';
import { readInTime } from './session-tokens.ts';

/**
 * SessionStart delays the session's first turn and UserPromptSubmit /
 * PreInvocation every prompt or model call, so they get the shortest wait.
 * Stop isn't latency-sensitive and may carry my Slack replies: give a busy
 * broker longer before the agent stops without them.
 */
const TIMEOUT_MS = { SessionStart: 2000, Stop: 15_000, default: 3000 } as const;

export function timeoutFor(event: string): number {
  // All three delay the agent: SessionStart its first turn, UserPromptSubmit / PreInvocation each turn/call.
  if (event === 'SessionStart' || event === 'UserPromptSubmit' || event === 'PreInvocation') {
    return TIMEOUT_MS.SessionStart;
  }
  // The app gives SessionEnd hooks a short budget (Claude Code 1.5 s, Codex 1 s by default).
  if (event === 'SessionEnd') return TIMEOUT_MS.SessionStart;
  // Codex allows an Interrupt hook 3 s at most, process start included (#369).
  if (event === 'Interrupt') return TIMEOUT_MS.SessionStart;
  if (event === 'Stop') return TIMEOUT_MS.Stop;
  return TIMEOUT_MS.default;
}

/**
 * A held PermissionRequest's wait for my Slack answer (Phase 4, A3): the
 * broker answers each `/approval` round within 50 s; a round that hangs gives
 * up after `roundTimeoutMs`, and no round starts once `deadlineMs` have passed
 * since the first. The app's hook `timeout` (720 s) must outlast both.
 */
export const APPROVAL_CLI = { deadlineMs: 690_000, roundTimeoutMs: 60_000 } as const;

export interface HookRunOptions {
  argv: string[];
  stdin: string;
  env: NodeJS.ProcessEnv;
  cwd: string;
  fetch?: typeof fetch;
  /** Clock for the approval deadline (tests); `Date.now` by default. */
  now?: () => number;
  /** Counts the session's tokens within a time limit (tests replace it). */
  readTokens?: typeof readInTime;
}

export interface HookRunResult {
  stdout: string;
  /** Why nothing was sent, for stderr. Never contains a token. */
  note?: string;
}

/**
 * Set to `1` in a broker-spawned worker's environment so the user's global
 * hooks stay out of it: no second session row, no key rotation, no Stop
 * delivery. Only the worker's own environment sets it.
 */
export const WORKER_HOOK_SKIP = 'AGENT_BUS_WORKER_HOOK_SKIP';

/** The `--surface` env fallback; the flag wins, an unknown value is ignored. */
export const HOOK_SURFACE_ENV = 'AGENT_BUS_HOOK_SURFACE';

export async function runHook(options: HookRunOptions): Promise<HookRunResult> {
  // First, before parseArgs (which throws on unknown flags) or any token,
  // payload or .git work: a worker's hooks do nothing at all.
  if (options.env[WORKER_HOOK_SKIP] === '1') return { stdout: '' };
  const { values, positionals } = parseArgs({
    args: options.argv,
    options: { event: { type: 'string' }, surface: { type: 'string' } },
    allowPositionals: true,
    strict: true,
  });
  const platform = positionals[0] as Platform;
  if (!PLATFORMS.includes(platform)) {
    return { stdout: '', note: `first argument must be one of ${PLATFORMS.join(', ')}` };
  }

  let surface: HookSurface | undefined;
  if (values.surface !== undefined) {
    surface = HOOK_SURFACES.find((known) => known === values.surface);
    if (!surface) return { stdout: '', note: `surface must be ${HOOK_SURFACES.join(' or ')}` };
  } else {
    surface = HOOK_SURFACES.find((known) => known === options.env[HOOK_SURFACE_ENV]);
  }

  const token = options.env[`AGENT_BUS_TOKEN_${platform.toUpperCase()}`];
  if (!token) return { stdout: '', note: `AGENT_BUS_TOKEN_${platform.toUpperCase()} is not set` };

  let payload: unknown;
  try {
    payload = JSON.parse(options.stdin);
  } catch {
    return { stdout: '', note: 'hook payload is not JSON' };
  }
  // Check before findRepo and extractHookRequest so subagent hooks avoid the
  // repo walk and stay silent (no stderr note); extractHookRequest also guards
  // callers outside runHook (AG8).
  if (isSubagentPayload(payload, platform)) return { stdout: '' };
  const cwd = payloadCwd(payload) ?? options.cwd;
  const request = extractHookRequest(payload, {
    platform,
    event: values.event,
    surface,
    repo: findRepo(cwd),
  });
  if (!request) return { stdout: '', note: 'hook payload has no event or session ID' };
  // Only PreInvocation with invocationNum === 0 can deliver context or lease
  // notices (AG5); skip mid-turn or unnumbered calls to avoid per-step latency
  // and audit noise during tool loops.
  if (request.event === 'PreInvocation' && request.invocationNum !== 0) {
    return { stdout: '' };
  }

  // Counted here, so the transcript's path is never sent (#360).
  const source = tokenSource(platform, request.event, payload);
  const tokens = source && (await (options.readTokens ?? readInTime)(source));
  if (tokens) request.tokens = tokens;

  const port = Number(options.env.AGENT_BUS_PORT ?? DEFAULT_PORT);
  const timeout = timeoutFor(request.event);
  const doFetch = options.fetch ?? fetch;
  const post = () =>
    doFetch(`http://127.0.0.1:${port}/hook`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: JSON.stringify(request),
      signal: AbortSignal.timeout(timeout),
    });
  const hostSessionId = desktopSessionId(platform, request, options.env);
  if (hostSessionId) request.hostSessionId = hostSessionId;
  let response = await post();
  // A broker started before this field existed rejects it. Send the event
  // without it rather than lose the session's context until the restart.
  if (response.status === 400 && request.hostSessionId) {
    delete request.hostSessionId;
    response = await post();
  }
  if (!response.ok) {
    return { stdout: '', note: `broker answered ${response.status}` };
  }
  const result = (await response.json()) as HookResponse;
  // Only Claude Code and Codex can take a decision from the hook (A4).
  if (
    request.event === 'PermissionRequest' &&
    (platform === 'claude' || platform === 'codex') &&
    typeof result.approvalId === 'string'
  ) {
    const answer = await waitForApproval(
      { approvalId: result.approvalId, appSessionId: request.appSessionId },
      { url: `http://127.0.0.1:${port}/approval`, token, doFetch, now: options.now ?? Date.now },
    );
    return {
      stdout: renderPermissionDecision(platform, answer.outcome),
      ...(answer.note && { note: answer.note }),
    };
  }
  return { stdout: renderHookOutput(platform, request.event, result) };
}

/**
 * The Claude desktop app's ID for this session, from the environment it starts
 * Claude Code with (#479). A CLI run started inside a desktop session inherits
 * it, and so links to that session.
 */
function desktopSessionId(
  platform: Platform,
  request: HookRequest,
  env: NodeJS.ProcessEnv,
): string | undefined {
  if (platform !== 'claude' || request.surface === 'cli') return undefined;
  if (request.event !== 'SessionStart' && request.event !== 'UserPromptSubmit') return undefined;
  const id = env.CLAUDE_CODE_HOST_SESSION_ID;
  return id && HOST_SESSION_ID.test(id) ? id : undefined;
}

/**
 * Asks `/approval` in rounds until the approval closes or the deadline
 * passes. Any failure (connection, status, an answer it can't read) ends the
 * wait with no outcome: the app then shows its own prompt (A6).
 */
async function waitForApproval(
  body: ApprovalRequest,
  options: { url: string; token: string; doFetch: typeof fetch; now: () => number },
): Promise<{ outcome?: ApprovalOutcome; note?: string }> {
  const started = options.now();
  while (options.now() - started < APPROVAL_CLI.deadlineMs) {
    let response: Response;
    try {
      response = await options.doFetch(options.url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${options.token}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(APPROVAL_CLI.roundTimeoutMs),
      });
    } catch (error) {
      return { note: `approval wait failed: ${error instanceof Error ? error.message : 'error'}` };
    }
    if (!response.ok) return { note: `broker answered ${response.status} to /approval` };
    const outcome = await readOutcome(response);
    if (!outcome) return { note: 'broker sent an unreadable approval answer' };
    if (outcome !== 'waiting') return { outcome };
  }
  return { note: 'no Slack answer before the deadline' };
}

async function readOutcome(response: Response): Promise<ApprovalOutcome | undefined> {
  try {
    const { outcome } = (await response.json()) as { outcome?: unknown };
    return APPROVAL_OUTCOMES.find((known) => known === outcome);
  } catch {
    return undefined;
  }
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8');
}

if (import.meta.main) {
  try {
    const result = await runHook({
      argv: process.argv.slice(2),
      stdin: await readStdin(),
      env: process.env,
      cwd: process.cwd(),
    });
    if (result.stdout) process.stdout.write(result.stdout);
    if (result.note) process.stderr.write(`agent-bus hook: ${result.note}\n`);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`agent-bus hook: ${message}\n`);
  }
  process.exitCode = 0;
}
