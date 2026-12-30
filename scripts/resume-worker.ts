/**
 * Opens a finished worker's Claude session or inspects a Wave 3 worktree for
 * local takeover (#177 Task 9, #179, P5-10):
 *
 *   node scripts/resume-worker.ts [--takeover] <taskId>
 *
 * It reads the broker's database read-only and takes the task's newest run.
 * Without `--takeover`, only an ended Claude run is opened: a `hibernated`
 * one needs Release in Slack first, or the broker could resume the same
 * session at the same time. The CLI session ID goes only to `claude.exe`,
 * never to this script's output (T14). It opens my own interactive session,
 * not a worker, so it forces no connectors off and runs no managed-policy
 * check (D-T).
 *
 * With `--takeover` (or automatically when a dirty worktree exists under
 * `AGENT_BUS_DATA_DIR/worktrees/<project>/<taskId>`), it validates the
 * worktree strictly inside that root and prints a T14-safe read-only summary
 * with manual commands (`cd`, `git diff`, `git push`, `gh pr create`). It
 * never runs `git push`, `gh pr create`, or mutates git remotes. `--takeover`
 * never reads `cli_session_id` from SQLite, so DB reads cannot leak it — the
 * trade-off is that it cannot scrub that ID if a path, branch, or filename
 * already contains it (unlike normal `<taskId>` mode).
 *
 * Exit codes: 2 refused, 1 couldn't start, else Claude's own (0 for --takeover).
 */
import { execFile, spawn } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import { resolveWorkerCommand } from '../src/broker/exe-resolve.ts';
import { errorMessage } from '../src/broker/log.ts';
import { Store } from '../src/broker/store.ts';
import { holdsSecret } from '../src/broker/tasks.ts';
import {
  isCheckoutRun,
  WorkerRunStore,
  type WorkerRunRecord,
  type WorkerRunState,
} from '../src/broker/workers/run-store.ts';
import { childEnv, HOOK_SKIP } from '../src/shared/child-env.ts';
import { defaultDataDir } from '../src/shared/config.ts';
import { isAbsoluteRepoPath } from '../src/shared/repo-root.ts';
import { NO_PROJECT, PROJECT_PATTERN } from '../src/shared/session-id.ts';
import { redactSessionKeys } from '../src/shared/session-key.ts';

const execFileAsync = promisify(execFile);

export const USAGE =
  'usage: node scripts/resume-worker.ts [--takeover] <taskId>   (such as t-3f2a1b)';

const TASK_ID = /^t-[0-9a-f]{6}$/;
/** Never starts with `-`, so the ID can't be read as one of Claude's own options. */
const CLI_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const TAKEOVER_FLAG = '--takeover';
const MAX_STATUS_FILES = 10;
const GIT_OPTS = {
  timeout: 15_000,
  maxBuffer: 2 * 1024 * 1024,
  windowsHide: true,
  encoding: 'utf8' as const,
};
const WORKTREES_LABEL = 'AGENT_BUS_DATA_DIR/worktrees/';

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

export interface ParsedArgs {
  takeover: boolean;
  taskId: string;
}
export interface GitStatusSummary {
  staged: number;
  unstaged: number;
  untracked: number;
  isDirty: boolean;
  files: string[];
  totalFiles: number;
}
export interface WorktreeInspection {
  worktreePath: string;
  branch: string;
  detached: boolean;
  status: GitStatusSummary;
}

export interface ResumeWorkerOptions {
  argv: readonly string[];
  env: NodeJS.ProcessEnv;
  /** Finds the checked `claude.exe` (tests pass a fake). */
  claudeExe?: (env: NodeJS.ProcessEnv) => Promise<string>;
  /** Runs the command (tests record it instead). */
  run?: (command: ResumeCommand) => Promise<number>;
  /** Receives a takeover summary before an interactive resume starts. */
  onTakeoverSummary?: (summary: string) => void;
}

export interface ResumeWorkerResult {
  /** Summary (exit 0) or refusal/error message; never secrets or the CLI session ID. */
  output: string;
  exitCode: number;
}

/** Parses `[--takeover] <taskId>` or `<taskId> [--takeover]`, rejecting everything else. */
export function parseResumeArgs(argv: readonly string[]): ParsedArgs | undefined {
  let takeover = false;
  let taskId: string | undefined;
  for (const arg of argv) {
    if (arg === TAKEOVER_FLAG) {
      if (takeover) return undefined;
      takeover = true;
      continue;
    }
    if (taskId !== undefined || !TASK_ID.test(arg)) return undefined;
    taskId = arg;
  }
  return taskId === undefined ? undefined : { takeover, taskId };
}

/**
 * How to open `cliSessionId` with `claudeExe` in `cwd` (the run's repo or
 * validated worktree). Strips the workers' hook-skip flag in any case so the
 * interactive session gets its hooks and bus identity.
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

/** Removes control chars and line separators; redacts keys, secrets, Bearer tokens, and cliSessionId. */
export function sanitizeTakeoverText(
  raw: string,
  cliSessionId?: string,
): { text: string; redacted: boolean } {
  const base = [...raw]
    .filter((ch) => {
      const c = ch.charCodeAt(0);
      return c > 0x1f && (c < 0x7f || c > 0x9f) && c !== 0x2028 && c !== 0x2029;
    })
    .join('');
  const scrubbed = cliSessionId ? scrubCliId(base, cliSessionId) : base;
  const cleaned = redactSessionKeys(scrubbed).replace(/\bBearer\s+\S+/gi, 'Bearer [hidden]');
  if (holdsSecret(cleaned)) return { text: '[redacted]', redacted: true };
  return { text: cleaned, redacted: cleaned !== raw };
}

const quoteShellArg = (value: string, platform: NodeJS.Platform = process.platform): string =>
  platform === 'win32' ? `'${value.replaceAll("'", "''")}'` : `'${value.replaceAll("'", "'\\''")}'`;

/** Parses `git status --porcelain=v1 -z -uall` output into counts and a capped file preview. */
export function parsePorcelainStatus(
  output: string,
  options: { skipNodeModulesSymlink?: boolean } = {},
): GitStatusSummary {
  const tokens = output.split('\0');
  let staged = 0,
    unstaged = 0,
    untracked = 0,
    totalFiles = 0;
  const files: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry || entry.length < 4) continue;
    const [x = ' ', y = ' '] = entry;
    const filePath = entry.slice(3);
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1;
    if (
      options.skipNodeModulesSymlink &&
      x === '?' &&
      y === '?' &&
      /^node_modules\/?$/.test(filePath)
    )
      continue;
    totalFiles += 1;
    if (x === '?' && y === '?') untracked += 1;
    else {
      if (x !== ' ') staged += 1;
      if (y !== ' ') unstaged += 1;
    }
    if (files.length < MAX_STATUS_FILES) files.push(`${x}${y} ${filePath}`);
  }
  return { staged, unstaged, untracked, isDirty: totalFiles > 0, files, totalFiles };
}

/** Renders a T14-safe read-only takeover summary and manual commands for Nick. */
export function formatTakeoverSummary(
  taskId: string,
  inspection: WorktreeInspection,
  options: { runState?: WorkerRunState; cliSessionId?: string; platform?: NodeJS.Platform } = {},
): string {
  const platform = options.platform ?? process.platform;
  const safePath = sanitizeTakeoverText(inspection.worktreePath, options.cliSessionId);
  const safeBranch = sanitizeTakeoverText(inspection.branch, options.cliSessionId);
  const { status } = inspection;
  const statusLine = status.isDirty
    ? `dirty (${status.staged} staged, ${status.unstaged} unstaged, ${status.untracked} untracked)`
    : 'clean (no staged, unstaged, or untracked changes)';
  const lines = [
    `Takeover summary for ${taskId}:`,
    `  Worktree: ${safePath.text}`,
    `  Branch:   ${inspection.detached ? `detached (${safeBranch.text})` : safeBranch.text}`,
    `  Status:   ${statusLine}`,
  ];
  if (options.runState !== undefined) {
    const warning = REFUSALS[options.runState];
    lines.push(
      warning !== null
        ? `  Warning:  worker run ${options.runState} — ${warning.replace(/^is /, '')}`
        : `  Run:      ${options.runState}`,
    );
  }
  if (status.files.length > 0) {
    lines.push(
      '  Files:',
      ...status.files.map((f) => `    ${sanitizeTakeoverText(f, options.cliSessionId).text}`),
    );
    const remaining = status.totalFiles - status.files.length;
    if (remaining > 0) lines.push(`    ... and ${remaining} more`);
  }
  const pushTarget =
    inspection.detached || safeBranch.redacted
      ? 'HEAD:<your-branch>'
      : quoteShellArg(safeBranch.text, platform);
  const cdTarget = safePath.redacted ? '<worktree-path>' : quoteShellArg(safePath.text, platform);
  lines.push(
    '  Manual commands (not run automatically):',
    `    cd ${cdTarget}`,
    '    git status',
    '    git diff',
    `    git push -u origin -- ${pushTarget}`,
    '    gh pr create',
    '  Note: read-only summary; no git push, gh pr create, or remote change was run.',
  );
  return lines.join('\n');
}

const isRealDir = (stat: ReturnType<typeof lstatSync> | undefined): boolean =>
  stat !== undefined && !stat.isSymbolicLink() && stat.isDirectory();
const isProjectSlug = (name: string): boolean => PROJECT_PATTERN.test(name) && name !== NO_PROJECT;
const foldPath = (value: string): string =>
  process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value);
const resolveDataDir = (env: NodeJS.ProcessEnv): string =>
  env.AGENT_BUS_DATA_DIR ?? defaultDataDir(env.LOCALAPPDATA);

function isSameOrWithin(base: string, candidate: string): boolean {
  const rel = path.relative(foldPath(base), foldPath(candidate));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

function assertNoRepoOverlap(worktreePath: string, repoRoot: string | undefined): string | null {
  if (!repoRoot || !isFolder(repoRoot)) return null;
  const realRepo = realpathSync(repoRoot);
  return isSameOrWithin(realRepo, worktreePath) || isSameOrWithin(worktreePath, realRepo)
    ? 'Worktree path overlaps the repository root.'
    : null;
}

type WorktreesRootResult =
  { exists: false } | { exists: true; realRoot: string } | { refusal: string };
type WorktreeLookup = { worktreePath: string | null } | { refusal: string };

function resolveWorktreesRoot(dataDir: string): WorktreesRootResult {
  if (!existsSync(dataDir) || !isFolder(dataDir)) return { exists: false };
  const candidate = path.join(realpathSync(dataDir), 'worktrees');
  const rootStat = lstatSync(candidate, { throwIfNoEntry: false });
  if (!rootStat) return { exists: false };
  if (!isRealDir(rootStat))
    return { refusal: `Worktrees root must be a real directory inside ${WORKTREES_LABEL}.` };
  const realRoot = realpathSync(candidate);
  return foldPath(realRoot) === foldPath(candidate)
    ? { exists: true, realRoot }
    : { refusal: `Worktrees folder resolves outside ${WORKTREES_LABEL}.` };
}

function validateSlotDir(
  realRoot: string,
  project: string,
  taskId: string,
  repoRoot?: string,
  discovery = false,
): WorktreeLookup {
  const projectDir = path.join(realRoot, project);
  const projectStat = lstatSync(projectDir, { throwIfNoEntry: false });
  if (!projectStat || (discovery && !projectStat.isSymbolicLink() && !projectStat.isDirectory())) {
    return { worktreePath: null };
  }
  if (!isRealDir(projectStat))
    return {
      refusal: `Worktree for ${taskId} must use a real directory inside ${WORKTREES_LABEL}.`,
    };
  const taskDir = path.join(projectDir, taskId);
  const taskStat = lstatSync(taskDir, { throwIfNoEntry: false });
  if (!taskStat) return { worktreePath: null };
  if (!isRealDir(taskStat))
    return {
      refusal: `Worktree for ${taskId} must be a real directory inside ${WORKTREES_LABEL}.`,
    };
  const realTaskDir = realpathSync(taskDir);
  if (foldPath(realTaskDir) !== foldPath(path.join(realRoot, project, taskId))) {
    return { refusal: `Worktree path for ${taskId} escapes ${WORKTREES_LABEL}.` };
  }
  const overlap = assertNoRepoOverlap(realTaskDir, repoRoot);
  return overlap !== null ? { refusal: overlap } : { worktreePath: realTaskDir };
}

/** Validates a task's worktree strictly under `AGENT_BUS_DATA_DIR/worktrees/<project>/<taskId>`. */
function findTaskWorktree(
  dataDir: string,
  taskId: string,
  explicitPath: string | null,
  repoRoot?: string,
): WorktreeLookup {
  const root = resolveWorktreesRoot(dataDir);
  if ('refusal' in root) return root;
  if (explicitPath !== null) {
    if (
      !root.exists ||
      !isAbsoluteRepoPath(explicitPath) ||
      explicitPath.split(/[\\/]/).includes('..')
    ) {
      return { refusal: `Worktree path for ${taskId} is missing or outside ${WORKTREES_LABEL}.` };
    }
    const [project, slotTask, ...rest] = path
      .relative(foldPath(root.realRoot), foldPath(explicitPath))
      .split(path.sep);
    if (
      rest.length > 0 ||
      !project ||
      !slotTask ||
      !isProjectSlug(project) ||
      slotTask !== taskId
    ) {
      return { refusal: `Worktree path for ${taskId} escapes ${WORKTREES_LABEL}.` };
    }
    const checked = validateSlotDir(root.realRoot, project, taskId, repoRoot);
    if ('refusal' in checked) return checked;
    return checked.worktreePath !== null
      ? checked
      : { refusal: `Worktree path for ${taskId} is missing or not a real directory.` };
  }
  if (!root.exists) return { worktreePath: null };
  const matches: string[] = [];
  for (const entry of readdirSync(root.realRoot, { withFileTypes: true })) {
    if (!isProjectSlug(entry.name)) continue;
    const checked = validateSlotDir(root.realRoot, entry.name, taskId, repoRoot, true);
    if ('refusal' in checked) return checked;
    if (checked.worktreePath !== null) matches.push(checked.worktreePath);
  }
  return matches.length > 1
    ? { refusal: `Multiple worktrees found for ${taskId}; inspect ${WORKTREES_LABEL} manually.` }
    : { worktreePath: matches[0] ?? null };
}

async function runGitReadOnly(
  worktreePath: string,
  args: string[],
  env: NodeJS.ProcessEnv,
): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-c', 'core.fsmonitor=false', ...args], {
    ...GIT_OPTS,
    cwd: worktreePath,
    env: { ...childEnv(env), LC_ALL: 'C', GIT_OPTIONAL_LOCKS: '0' },
  });
  return stdout;
}

/** Reads branch and status of a validated git worktree without mutating anything. */
async function inspectGitWorktree(
  worktreePath: string,
  env: NodeJS.ProcessEnv,
): Promise<{ inspection: WorktreeInspection } | { refusal: string }> {
  let topLevel: string;
  try {
    topLevel = (await runGitReadOnly(worktreePath, ['rev-parse', '--show-toplevel'], env)).trim();
  } catch {
    return {
      refusal: `The worktree folder for this task is not a git worktree: ${sanitizeTakeoverText(worktreePath).text}`,
    };
  }
  if (foldPath(realpathSync(path.resolve(topLevel))) !== foldPath(worktreePath)) {
    return { refusal: 'Worktree git root does not match its validated directory.' };
  }
  let branch: string;
  let detached = false;
  try {
    branch = (
      await runGitReadOnly(worktreePath, ['symbolic-ref', '--short', '-q', 'HEAD'], env)
    ).trim();
  } catch {
    detached = true;
    branch = await runGitReadOnly(worktreePath, ['rev-parse', '--short', 'HEAD'], env).then(
      (out) => out.trim(),
      () => 'unborn',
    );
  }
  const rawStatus = await runGitReadOnly(
    worktreePath,
    ['status', '--porcelain=v1', '-z', '-uall'],
    env,
  );
  const skipNodeModulesSymlink =
    lstatSync(path.join(worktreePath, 'node_modules'), {
      throwIfNoEntry: false,
    })?.isSymbolicLink() === true;
  return {
    inspection: {
      worktreePath,
      branch,
      detached,
      status: parsePorcelainStatus(rawStatus, { skipNodeModulesSymlink }),
    },
  };
}

async function checkWorktree(
  worktreePath: string,
  env: NodeJS.ProcessEnv,
  cliSessionId?: string,
): Promise<{ inspection: WorktreeInspection } | { error: ResumeWorkerResult }> {
  const clean = (text: string) => sanitizeTakeoverText(text, cliSessionId).text;
  try {
    const checked = await inspectGitWorktree(worktreePath, env);
    return 'refusal' in checked ? { error: refused(clean(checked.refusal)) } : checked;
  } catch (error) {
    return { error: failed(clean(`can't inspect the worktree: ${errorMessage(error)}`)) };
  }
}

/**
 * Inspects a task's worktree for manual takeover (`--takeover`), or opens the
 * task's newest ended Claude run (automatically showing the takeover summary
 * and using the worktree as `cwd` when a dirty worktree exists).
 */
export async function resumeWorker(options: ResumeWorkerOptions): Promise<ResumeWorkerResult> {
  const parsed = parseResumeArgs(options.argv);
  if (!parsed) return refused(USAGE);
  const { takeover, taskId } = parsed;
  const dataDir = resolveDataDir(options.env);
  if (!dataDir || !isAbsoluteRepoPath(dataDir)) {
    return refused('AGENT_BUS_DATA_DIR must be an absolute path.');
  }

  if (takeover) return inspectTakeover(taskId, dataDir, options.env);

  let found: ReturnType<typeof readRun>;
  try {
    found = readRun(taskId, dataDir);
  } catch (error) {
    return failed(`can't read the broker's database: ${errorMessage(error)}`);
  }
  if ('refusal' in found) return refused(found.refusal);
  const { run, cliSessionId } = found;

  const lookup = findTaskWorktree(dataDir, taskId, run.worktreePath, run.repoRoot);
  if ('refusal' in lookup) return refused(lookup.refusal);

  let resumeCwd = run.repoRoot;
  let takeoverSummary: string | undefined;
  if (lookup.worktreePath !== null) {
    const checked = await checkWorktree(lookup.worktreePath, options.env, cliSessionId);
    if ('error' in checked) return checked.error;
    if (run.worktreePath !== null || checked.inspection.status.isDirty) {
      resumeCwd = checked.inspection.worktreePath;
      takeoverSummary = formatTakeoverSummary(taskId, checked.inspection, {
        runState: run.state,
        cliSessionId,
      });
    }
  }

  try {
    const exe = await (options.claudeExe ?? findClaude)(options.env);
    const command = buildResumeCommand({ repoRoot: resumeCwd }, cliSessionId, options.env, exe);
    if (takeoverSummary !== undefined) options.onTakeoverSummary?.(takeoverSummary);
    const exitCode = await (options.run ?? runInteractive)(command);
    return { output: takeoverSummary ?? '', exitCode };
  } catch (error) {
    return failed(scrubCliId(errorMessage(error), cliSessionId));
  }
}

async function inspectTakeover(
  taskId: string,
  dataDir: string,
  env: NodeJS.ProcessEnv,
): Promise<ResumeWorkerResult> {
  let run: WorkerRunRecord | undefined;
  try {
    run = readOptionalRun(taskId, dataDir);
  } catch (error) {
    return failed(`can't read the broker's database: ${errorMessage(error)}`);
  }

  if (run && isCheckoutRun(run)) return refused(checkoutRefusal(taskId));

  const lookup = findTaskWorktree(dataDir, taskId, run?.worktreePath ?? null, run?.repoRoot);
  if ('refusal' in lookup) return refused(lookup.refusal);
  if (lookup.worktreePath === null) {
    return refused(`No worktree found for ${taskId} under AGENT_BUS_DATA_DIR/worktrees/.`);
  }

  const checked = await checkWorktree(lookup.worktreePath, env);
  if ('error' in checked) return checked.error;

  return {
    output: formatTakeoverSummary(taskId, checked.inspection, {
      ...(run ? { runState: run.state } : {}),
    }),
    exitCode: 0,
  };
}

function checkoutRefusal(taskId: string): string {
  return (
    `The worker for ${taskId} was a review in a temporary checkout, which agent-bus removes ` +
    'when the run ends. Ask for a new review instead.'
  );
}

function scrubCliId(text: string, cliSessionId: string): string {
  const escaped = cliSessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return text.replace(new RegExp(escaped, 'gi'), '[cli session]');
}

function readOptionalRun(taskId: string, dataDir: string): WorkerRunRecord | undefined {
  const file = path.join(dataDir, 'bus.db');
  if (!existsSync(file)) return undefined;
  const store = new Store(file, { readOnly: true });
  try {
    // Never read `cli_session_id` during read-only takeover inspection (T14).
    return new WorkerRunStore(store).forTask(taskId).at(-1);
  } finally {
    store.close();
  }
}

function readRun(
  taskId: string,
  dataDir: string,
): { refusal: string } | { run: WorkerRunRecord; cliSessionId: string } {
  const file = path.join(dataDir, 'bus.db');
  if (!existsSync(file)) throw new Error(`${file} doesn't exist`);
  const store = new Store(file, { readOnly: true });
  try {
    const runs = new WorkerRunStore(store);
    const run = runs.forTask(taskId).at(-1);
    if (!run) return { refusal: `${taskId} has no worker run.` };
    const reason = REFUSALS[run.state];
    if (reason !== null) return { refusal: `The worker for ${taskId} ${reason}` };
    if (isCheckoutRun(run)) {
      return { refusal: checkoutRefusal(taskId) };
    }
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

export async function runResumeCli(
  options: Omit<ResumeWorkerOptions, 'onTakeoverSummary'>,
  streams: { stdout: (text: string) => void; stderr: (text: string) => void },
): Promise<number> {
  let printedSummary: string | undefined;
  const result = await resumeWorker({
    ...options,
    onTakeoverSummary: (summary) => {
      printedSummary = summary;
      streams.stdout(`${summary}\n`);
    },
  });
  if (result.output && result.output !== printedSummary) {
    (result.exitCode === 0 ? streams.stdout : streams.stderr)(`${result.output}\n`);
  }
  return result.exitCode;
}

if (import.meta.main) {
  process.exitCode = await runResumeCli(
    { argv: process.argv.slice(2), env: process.env },
    {
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    },
  );
}
