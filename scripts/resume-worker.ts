/**
 * Opens a finished read-only worker's Claude session in this terminal, so its
 * work can be taken over locally (#177 Task 9, P5-10):
 *
 *   node scripts/resume-worker.ts <taskId>
 *
 * It reads the broker's database read-only and takes the task's newest run.
 * Only an ended run is opened: a `hibernated` one needs Release in Slack
 * first, or the broker could resume the same session at the same time. The
 * CLI session ID goes only to `claude.exe`, never to this script's output
 * (T14). It opens my own interactive session, not a worker, so it forces no
 * connectors off and runs no managed-policy check (D-T).
 *
 * Exit codes: 2 refused, 1 couldn't start, else Claude's own.
 */
import { spawn } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { resolveWorkerCommand } from '../src/broker/exe-resolve.ts';
import { errorMessage } from '../src/broker/log.ts';
import { Store } from '../src/broker/store.ts';
import {
  WorkerRunStore,
  type WorkerRunRecord,
  type WorkerRunState,
} from '../src/broker/workers/run-store.ts';
import { HOOK_SKIP } from '../src/shared/child-env.ts';
import { defaultDataDir } from '../src/shared/config.ts';

export const USAGE = 'usage: node scripts/resume-worker.ts <taskId>   (such as t-3f2a1b)';

const TASK_ID = /^t-[0-9a-f]{6}$/;
/** Never starts with `-`, so the ID can't be read as one of Claude's own options. */
const CLI_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Why a run in each state can't be opened; null for the ended states, which can. */
const REFUSALS: Record<WorkerRunState, string | null> = {
  starting: 'is still starting. Wait for it to end, or cancel its task.',
  running: 'is still running. Wait for it to end, or cancel its task.',
  hibernating: 'is about to hibernate. Wait, then press Release on its expiry DM.',
  hibernated:
    'is hibernated, so the broker could resume it at the same time. ' +
    'Release it from its expiry DM in Slack (or cancel its task) first.',
  resuming: 'is resuming. Wait for it to end, or cancel its task.',
  completed: null,
  failed: null,
  canceled: null,
};

export interface ResumeCommand {
  file: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}

/**
 * How to open `cliSessionId` with `claudeExe` in the run's repo. The
 * environment is `env` without the workers' hook-skip flag (in any case, as
 * Windows reads names), so the session gets its hooks and a bus identity.
 */
export function buildResumeCommand(
  run: Pick<WorkerRunRecord, 'repoRoot'>,
  cliSessionId: string,
  env: NodeJS.ProcessEnv,
  claudeExe: string,
): ResumeCommand {
  return {
    file: claudeExe,
    args: ['--resume', cliSessionId],
    cwd: run.repoRoot,
    env: Object.fromEntries(
      Object.entries(env).filter(([name]) => name.toUpperCase() !== HOOK_SKIP),
    ),
  };
}

/** Runs the command in this terminal and resolves to its exit code. */
export function runInteractive(command: ResumeCommand): Promise<number> {
  return new Promise((resolve, reject) => {
    // Ctrl+C belongs to Claude: this process must outlive it, or the shell
    // and Claude would both read the terminal.
    const ignore = () => undefined;
    process.on('SIGINT', ignore);
    const child = spawn(command.file, command.args, {
      cwd: command.cwd,
      env: command.env,
      shell: false,
      stdio: 'inherit',
    });
    child.once('error', (error: NodeJS.ErrnoException) => {
      process.off('SIGINT', ignore);
      // Node's own error carries the arguments, so the session ID (T14).
      reject(new Error(`could not start Claude (${error.code ?? 'unknown error'})`));
    });
    child.once('exit', (code) => {
      process.off('SIGINT', ignore);
      resolve(code ?? 1);
    });
  });
}

export interface ResumeWorkerOptions {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  /** Finds the checked `claude.exe` (tests pass a fake). */
  claudeExe?: (env: NodeJS.ProcessEnv) => Promise<string>;
  /** Runs the command (tests record it instead). */
  run?: (command: ResumeCommand) => Promise<number>;
}

export interface ResumeWorkerResult {
  /** What to print on stderr, if anything; never the CLI session ID. */
  output: string;
  exitCode: number;
}

/** Opens the task's newest run if it has ended; refusals and errors come back as output. */
export async function resumeWorker(options: ResumeWorkerOptions): Promise<ResumeWorkerResult> {
  const [taskId, ...extra] = options.argv;
  if (taskId === undefined || extra.length > 0 || !TASK_ID.test(taskId)) return refused(USAGE);
  let found: ReturnType<typeof readRun>;
  try {
    found = readRun(taskId, options.env);
  } catch (error) {
    return failed(`can't read the broker's database: ${errorMessage(error)}`);
  }
  if ('refusal' in found) return refused(found.refusal);
  const { run, cliSessionId } = found;
  try {
    const exe = await (options.claudeExe ?? findClaude)(options.env);
    const command = buildResumeCommand(run, cliSessionId, options.env, exe);
    return { output: '', exitCode: await (options.run ?? runInteractive)(command) };
  } catch (error) {
    // Any letter case; `CLI_SESSION_ID` allows no regex metacharacters.
    const id = new RegExp(cliSessionId, 'gi');
    return failed(errorMessage(error).replace(id, '[cli session]'));
  }
}

function readRun(
  taskId: string,
  env: NodeJS.ProcessEnv,
): { refusal: string } | { run: WorkerRunRecord; cliSessionId: string } {
  const dataDir = env.AGENT_BUS_DATA_DIR ?? defaultDataDir(env.LOCALAPPDATA);
  const file = path.join(dataDir, 'bus.db');
  if (!existsSync(file)) throw new Error(`${file} doesn't exist`);
  const store = new Store(file, { readOnly: true });
  try {
    const runs = new WorkerRunStore(store);
    const run = runs.forTask(taskId).at(-1);
    if (!run) return { refusal: `${taskId} has no worker run.` };
    const reason = REFUSALS[run.state];
    if (reason !== null) return { refusal: `The worker for ${taskId} ${reason}` };
    if (run.platform !== 'claude') {
      return { refusal: `The worker for ${taskId} ran on ${run.platform}, not Claude.` };
    }
    const cliSessionId = runs.cliSessionId(run.id);
    if (cliSessionId === undefined) {
      return { refusal: `The worker for ${taskId} ended before it had a session to open.` };
    }
    if (!CLI_SESSION_ID.test(cliSessionId)) {
      return { refusal: `The worker for ${taskId} has a stored session ID that isn't usable.` };
    }
    if (!isFolder(run.repoRoot)) {
      return { refusal: `The worker's repo folder is gone: ${run.repoRoot}` };
    }
    return { run, cliSessionId };
  } finally {
    store.close();
  }
}

function isFolder(folder: string): boolean {
  return statSync(folder, { throwIfNoEntry: false })?.isDirectory() ?? false;
}

/** The `claude.exe` the workers use, checked the same way (#175). */
async function findClaude(env: NodeJS.ProcessEnv): Promise<string> {
  const { extraEnv } = await resolveWorkerCommand('claude', { env });
  const exe = extraEnv.CLAUDE_CODE_EXECUTABLE;
  if (exe === undefined) throw new Error('claude.exe was not found');
  return exe;
}

function refused(output: string): ResumeWorkerResult {
  return { output, exitCode: 2 };
}

function failed(problem: string): ResumeWorkerResult {
  return { output: `Couldn't open the worker's session: ${problem}`, exitCode: 1 };
}

if (import.meta.main) {
  const result = await resumeWorker({ argv: process.argv.slice(2), env: process.env });
  if (result.output) process.stderr.write(`${result.output}\n`);
  process.exitCode = result.exitCode;
}
