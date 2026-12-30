import { execFile } from 'node:child_process';
import { lstat, mkdir, realpath, stat, symlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { childEnv } from '../../shared/child-env.ts';
import { isAbsoluteRepoPath, isTooWideRoot, WINDOWS_DRIVE } from '../../shared/repo-root.ts';
import { NO_PROJECT, PROJECT_PATTERN } from '../../shared/session-id.ts';

const execFileAsync = promisify(execFile);

/** Exact broker task ID format (`task-store.ts`: `t-` plus 6 lowercase hex chars). */
export const WORKTREE_TASK_ID_PATTERN = /^t-[0-9a-f]{6}$/;

const BRANCH_PATTERN = /^[a-z0-9][a-z0-9/_-]{0,79}$/;
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
export const WORKTREES_DIR = 'worktrees';
const NODE_MODULES_DIR = 'node_modules';
const NODE_MODULES_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const IS_WIN = process.platform === 'win32';

type WorktreeErrorCode =
  'invalid_input' | 'path_escape' | 'repo_invalid' | 'conflict' | 'git_failed' | 'fs_failed';

export class WorktreeError extends Error {
  readonly code: WorktreeErrorCode;
  constructor(code: WorktreeErrorCode, message: string) {
    super(message);
    this.name = 'WorktreeError';
    this.code = code;
  }
}

export interface WorktreeStatus {
  exists: boolean;
  path: string;
  project: string;
  taskId: string;
  registered: boolean;
  branch: string | null;
  head: string | null;
  dirty: boolean;
  staged: string[];
  unstaged: string[];
  untracked: string[];
  hasNodeModulesLink: boolean;
}

export interface WorktreeResult {
  path: string;
  project: string;
  taskId: string;
  repoRoot: string;
  branch: string;
  created: boolean;
  reused: boolean;
  nodeModulesLinked: boolean;
  status: WorktreeStatus;
}

export interface RemoveWorktreeResult {
  removed: boolean;
  reason: 'removed' | 'missing' | 'dirty';
  path: string;
  status: WorktreeStatus;
}

interface WorktreeTargetOptions {
  dataDir: string;
  repoRoot: string;
  project: string;
  taskId: string;
}

interface EnsureWorktreeOptions extends WorktreeTargetOptions {
  branch?: string;
  baseRef?: string;
}

interface RemoveWorktreeOptions extends WorktreeTargetOptions {
  force?: boolean;
}

interface RegisteredWorktree {
  path: string;
  branch: string | null;
}

interface ExecErrorLike {
  code?: unknown;
  stdout?: unknown;
  stderr?: unknown;
}

const errCode = (err: unknown): unknown =>
  typeof err === 'object' && err !== null && 'code' in err ? (err as ExecErrorLike).code : null;
const isEnoent = (err: unknown): boolean => errCode(err) === 'ENOENT';
const errMsg = (err: unknown): string => (err instanceof Error ? err.message : String(err));
export const normPath = (p: string): string =>
  IS_WIN ? path.resolve(p).toLowerCase() : path.resolve(p);
const normSeg = (s: string): string => (IS_WIN ? s.toLowerCase() : s);

function isSameOrWithin(base: string, candidate: string): boolean {
  const rel = path.relative(normPath(base), normPath(candidate));
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function assertNoOverlap(repoRoot: string, worktreePath: string): void {
  if (isSameOrWithin(repoRoot, worktreePath) || isSameOrWithin(worktreePath, repoRoot)) {
    throw new WorktreeError('path_escape', 'Worktree path must not overlap repoRoot');
  }
}

function assertExactSlot(root: string, candidate: string, project: string, taskId: string): void {
  const rel = path.relative(normPath(root), normPath(candidate));
  const parts = path.isAbsolute(rel) ? [] : rel.split(path.sep);
  if (parts.length !== 2 || parts[0] !== normSeg(project) || parts[1] !== normSeg(taskId)) {
    throw new WorktreeError(
      'path_escape',
      'Worktree path must resolve to worktrees/<project>/<taskId>',
    );
  }
}

function validateBranch(branch: string): void {
  const badSeg = branch.split('/').some((s) => s.length === 0 || s.startsWith('-'));
  if (!BRANCH_PATTERN.test(branch) || badSeg) {
    throw new WorktreeError('invalid_input', `Invalid branch name: ${branch}`);
  }
}

function validateBaseRef(baseRef: string): void {
  const hasBadChar = [...baseRef].some(
    (ch) => ch.charCodeAt(0) <= 0x20 || ch.charCodeAt(0) === 0x7f,
  );
  if (baseRef.length === 0 || baseRef.length > 128 || baseRef.startsWith('-') || hasBadChar) {
    throw new WorktreeError('invalid_input', `Invalid baseRef: ${baseRef}`);
  }
}

/**
 * Computes and syntactically validates the worktree path strictly under
 * `<dataDir>/worktrees/<project>/<taskId>`. Disk operations additionally
 * verify there are no symlinks or junctions anywhere below `<dataDir>`.
 */
export function resolveWorktreePath(dataDir: string, project: string, taskId: string): string {
  if (dataDir.length === 0 || dataDir.includes('\0') || !isAbsoluteRepoPath(dataDir)) {
    throw new WorktreeError('invalid_input', 'dataDir must be an absolute path');
  }
  if (!PROJECT_PATTERN.test(project) || project === NO_PROJECT) {
    throw new WorktreeError('invalid_input', `Invalid project name: ${project}`);
  }
  if (!WORKTREE_TASK_ID_PATTERN.test(taskId)) {
    throw new WorktreeError('invalid_input', `Invalid taskId: ${taskId}`);
  }
  const root = path.join(path.resolve(dataDir), WORKTREES_DIR);
  const candidate = path.resolve(root, project, taskId);
  assertExactSlot(root, candidate, project, taskId);
  return candidate;
}

async function runGit(
  cwd: string,
  args: readonly string[],
  allowExitCodes: readonly number[] = [0],
): Promise<{ stdout: string; code: number }> {
  try {
    const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], {
      env: childEnv(),
      encoding: 'utf8',
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { stdout, code: 0 };
  } catch (err) {
    const info = typeof err === 'object' && err !== null ? (err as ExecErrorLike) : {};
    if (typeof info.code === 'number' && allowExitCodes.includes(info.code)) {
      return { stdout: typeof info.stdout === 'string' ? info.stdout : '', code: info.code };
    }
    const stderr = typeof info.stderr === 'string' ? info.stderr.trim() : '';
    throw new WorktreeError('git_failed', `git ${args.join(' ')} failed: ${stderr || errMsg(err)}`);
  }
}

async function resolveRepoRoot(repoRoot: string): Promise<string> {
  if (repoRoot.length === 0 || repoRoot.includes('\0') || !isAbsoluteRepoPath(repoRoot)) {
    throw new WorktreeError('repo_invalid', 'repoRoot must be an absolute path');
  }
  let realRepoRoot: string;
  try {
    realRepoRoot = await realpath(repoRoot);
    if (!(await stat(realRepoRoot)).isDirectory()) {
      throw new WorktreeError('repo_invalid', `repoRoot is not a directory: ${repoRoot}`);
    }
  } catch (err) {
    if (err instanceof WorktreeError) throw err;
    throw new WorktreeError(
      'repo_invalid',
      `repoRoot does not exist or is unreadable: ${repoRoot}`,
    );
  }
  if (!isAbsoluteRepoPath(realRepoRoot)) {
    throw new WorktreeError('repo_invalid', 'repoRoot must resolve to a local drive path');
  }
  if (isTooWideRoot(realRepoRoot, await realpath(os.homedir()).catch(() => os.homedir()))) {
    throw new WorktreeError('repo_invalid', 'repoRoot is too wide (drive root, home, or above)');
  }
  let realTopLevel: string;
  try {
    const raw = (await runGit(realRepoRoot, ['rev-parse', '--show-toplevel'])).stdout.trim();
    realTopLevel = await realpath(raw);
  } catch {
    throw new WorktreeError('repo_invalid', `repoRoot is not a git repository: ${repoRoot}`);
  }
  if (normPath(realTopLevel) !== normPath(realRepoRoot)) {
    throw new WorktreeError('repo_invalid', 'repoRoot must be the git repository root');
  }
  return realRepoRoot;
}

async function lstatOrNull(target: string) {
  try {
    return await lstat(target);
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw new WorktreeError('fs_failed', `Failed to inspect ${target}: ${errMsg(err)}`);
  }
}

/** `parent/name` as a real folder, created if asked; refuses a link. `undefined` when missing. */
export async function ensureRealDir(
  parent: string,
  name: string,
  create: boolean,
): Promise<string | undefined> {
  const expected = path.join(parent, name);
  const verify = async (info: Awaited<ReturnType<typeof lstat>>): Promise<string> => {
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new WorktreeError('path_escape', `Refusing symlink or non-directory at ${expected}`);
    }
    const resolved = await realpath(expected);
    if (normPath(resolved) !== normPath(expected)) {
      throw new WorktreeError('path_escape', `Directory resolved unexpectedly: ${expected}`);
    }
    return resolved;
  };
  const current = await lstatOrNull(expected);
  if (current) return verify(current);
  if (!create) return undefined;
  try {
    await mkdir(expected);
  } catch (err) {
    if (errCode(err) !== 'EEXIST') {
      throw new WorktreeError('fs_failed', `Failed to create ${expected}: ${errMsg(err)}`);
    }
  }
  const created = await lstatOrNull(expected);
  if (!created) throw new WorktreeError('fs_failed', `Directory missing after mkdir: ${expected}`);
  return verify(created);
}

export function resolveDataDirPrefix(dataDir: string, resolve: (p: string) => string): string {
  const mod = WINDOWS_DRIVE.test(dataDir) ? path.win32 : path.posix;
  const rest: string[] = [];
  let head = mod.resolve(dataDir);
  for (;;) {
    try {
      return mod.join(resolve(head), ...rest);
    } catch {
      const parent = mod.dirname(head);
      if (parent === head) return mod.resolve(dataDir);
      rest.unshift(mod.basename(head));
      head = parent;
    }
  }
}

/** Resolves `dataDir` via its nearest existing ancestor and checks it before any mkdir. */
async function resolveDataDir(
  repoRoot: string,
  dataDir: string,
): Promise<{ realDataDir: string; missing: boolean }> {
  const rest: string[] = [];
  let existing = path.resolve(dataDir);
  let base: string | undefined;
  while (base === undefined) {
    try {
      base = await realpath(existing);
    } catch (err) {
      const parent = path.dirname(existing);
      if (!isEnoent(err) || parent === existing) {
        throw new WorktreeError('fs_failed', `Failed to inspect dataDir: ${errMsg(err)}`);
      }
      rest.unshift(path.basename(existing));
      existing = parent;
    }
  }
  const realDataDir = path.join(base, ...rest);
  if (!isAbsoluteRepoPath(realDataDir)) {
    throw new WorktreeError('path_escape', 'dataDir must resolve to a local drive path');
  }
  assertNoOverlap(repoRoot, path.join(realDataDir, WORKTREES_DIR));
  return { realDataDir, missing: rest.length > 0 };
}

const emptyStatus = (t: ResolvedTarget, opts: WorktreeTargetOptions): WorktreeStatus => ({
  exists: false,
  path: t.path,
  project: opts.project,
  taskId: opts.taskId,
  registered: findRegistered(t.worktrees, t.path) !== undefined,
  branch: null,
  head: null,
  dirty: false,
  staged: [],
  unstaged: [],
  untracked: [],
  hasNodeModulesLink: false,
});

interface ResolvedTarget {
  repoRoot: string;
  path: string;
  exists: boolean;
  worktrees: RegisteredWorktree[];
}

async function resolveTarget(
  opts: WorktreeTargetOptions,
  createDirs: boolean,
): Promise<ResolvedTarget> {
  const repoRoot = await resolveRepoRoot(opts.repoRoot);
  resolveWorktreePath(opts.dataDir, opts.project, opts.taskId);
  const worktrees = await listRegisteredWorktrees(repoRoot);
  const { realDataDir, missing } = await resolveDataDir(repoRoot, opts.dataDir);
  if (missing) {
    if (createDirs) {
      try {
        await mkdir(realDataDir, { recursive: true });
      } catch (err) {
        throw new WorktreeError('fs_failed', `Failed to create dataDir: ${errMsg(err)}`);
      }
    } else {
      const slot = path.join(realDataDir, WORKTREES_DIR, opts.project, opts.taskId);
      return { repoRoot, path: slot, exists: false, worktrees };
    }
  }

  const realRoot = await ensureRealDir(realDataDir, WORKTREES_DIR, createDirs);
  const realProject = realRoot && (await ensureRealDir(realRoot, opts.project, createDirs));
  if (!realRoot || !realProject) {
    const rootDir = realRoot ?? path.join(realDataDir, WORKTREES_DIR);
    return {
      repoRoot,
      path: path.join(rootDir, opts.project, opts.taskId),
      exists: false,
      worktrees,
    };
  }

  const candidate = path.join(realProject, opts.taskId);
  assertExactSlot(realRoot, candidate, opts.project, opts.taskId);
  const existing = await ensureRealDir(realProject, opts.taskId, false);
  return { repoRoot, path: existing ?? candidate, exists: existing !== undefined, worktrees };
}

function parseWorktreeList(stdout: string): RegisteredWorktree[] {
  const entries: RegisteredWorktree[] = [];
  let current: RegisteredWorktree | undefined;
  for (const field of stdout.split('\0')) {
    if (field === '') {
      if (current) entries.push(current);
      current = undefined;
    } else if (field.startsWith('worktree ')) {
      current = { path: path.resolve(field.slice('worktree '.length)), branch: null };
    } else if (current && field.startsWith('branch refs/heads/')) {
      current.branch = field.slice('branch refs/heads/'.length);
    }
  }
  if (current) entries.push(current);
  return entries;
}

async function listRegisteredWorktrees(repoRoot: string): Promise<RegisteredWorktree[]> {
  return parseWorktreeList(
    (await runGit(repoRoot, ['worktree', 'list', '--porcelain', '-z'])).stdout,
  );
}

const findRegistered = (worktrees: readonly RegisteredWorktree[], target: string) => {
  const key = normPath(target);
  return worktrees.find((wt) => normPath(wt.path) === key);
};

function parsePorcelainStatus(stdout: string) {
  const tokens = stdout.split('\0');
  const staged: string[] = [];
  const unstaged: string[] = [];
  const untracked: string[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    if (entry.length < 4 || entry[2] !== ' ') {
      throw new WorktreeError('git_failed', `Unexpected git status entry: ${entry}`);
    }
    const [x, y] = [entry[0], entry[1]];
    const filePath = entry.slice(3);
    // In -z mode, rename and copy entries emit the original path as the next NUL token.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') i += 1;
    if (x === '?' && y === '?') untracked.push(filePath);
    else {
      if (x !== ' ' && x !== '?') staged.push(filePath);
      if (y !== ' ' && y !== '?') unstaged.push(filePath);
    }
  }
  return { staged, unstaged, untracked };
}

async function realSourceNodeModules(repoRoot: string): Promise<string | undefined> {
  const sourceNm = path.join(repoRoot, NODE_MODULES_DIR);
  try {
    return (await stat(sourceNm)).isDirectory() ? await realpath(sourceNm) : undefined;
  } catch (err) {
    if (isEnoent(err)) return undefined;
    throw new WorktreeError('fs_failed', `Failed to inspect source node_modules: ${errMsg(err)}`);
  }
}

async function linkNodeModules(
  repoRoot: string,
  worktreePath: string,
): Promise<{ linked: boolean; createdLink: boolean }> {
  const realSourceNm = await realSourceNodeModules(repoRoot);
  const targetNm = path.join(worktreePath, NODE_MODULES_DIR);
  const existing = await lstatOrNull(targetNm);
  if (existing) {
    if (!existing.isSymbolicLink()) return { linked: false, createdLink: false };
    const existingTarget = await realpath(targetNm).catch(() => undefined);
    if (existingTarget === undefined || realSourceNm === undefined) {
      throw new WorktreeError('path_escape', 'Existing node_modules link is broken or unmatched');
    }
    if (normPath(existingTarget) !== normPath(realSourceNm)) {
      throw new WorktreeError('path_escape', 'Existing node_modules link escapes repoRoot');
    }
    return { linked: true, createdLink: false };
  }
  if (realSourceNm === undefined) return { linked: false, createdLink: false };

  try {
    await symlink(realSourceNm, targetNm, NODE_MODULES_LINK_TYPE);
  } catch (err) {
    throw new WorktreeError('fs_failed', `Failed to link worktree node_modules: ${errMsg(err)}`);
  }
  return { linked: true, createdLink: true };
}

async function unlinkNodeModulesIfLink(worktreePath: string): Promise<void> {
  const targetNm = path.join(worktreePath, NODE_MODULES_DIR);
  if (!(await lstatOrNull(targetNm))?.isSymbolicLink()) return;
  await unlink(targetNm);
  if (await lstatOrNull(targetNm)) {
    throw new WorktreeError('fs_failed', 'node_modules link still exists after unlink');
  }
}

async function readStatus(
  target: ResolvedTarget,
  opts: WorktreeTargetOptions,
  checkReg = true,
): Promise<WorktreeStatus> {
  if (checkReg && findRegistered(target.worktrees, target.path) === undefined) {
    throw new WorktreeError(
      'conflict',
      `Path exists but is not a registered worktree of ${target.repoRoot}: ${target.path}`,
    );
  }
  const hasNodeModulesLink =
    (await lstatOrNull(path.join(target.path, NODE_MODULES_DIR)))?.isSymbolicLink() ?? false;
  const { stdout } = await runGit(target.path, ['status', '--porcelain=v1', '-z', '-uall']);
  const { staged, unstaged, untracked: rawUntracked } = parsePorcelainStatus(stdout);
  // POSIX git doesn't match a `node_modules` symlink against `.gitignore`'s `node_modules/`;
  // hide only our own link, so a redirected one still counts as dirty.
  const linked = hasNodeModulesLink
    ? await realpath(path.join(target.path, NODE_MODULES_DIR)).catch(() => undefined)
    : undefined;
  const source = linked && (await realSourceNodeModules(target.repoRoot));
  const ownLink =
    linked !== undefined && source !== undefined && normPath(linked) === normPath(source);
  const untracked = ownLink ? rawUntracked.filter((e) => e !== NODE_MODULES_DIR) : rawUntracked;
  const head = (await runGit(target.path, ['rev-parse', 'HEAD'])).stdout.trim() || null;
  const branchRes = await runGit(target.path, ['symbolic-ref', '--short', '-q', 'HEAD'], [0, 1]);
  const branch = branchRes.code === 0 ? branchRes.stdout.trim() || null : null;
  return {
    exists: true,
    path: target.path,
    project: opts.project,
    taskId: opts.taskId,
    registered: true,
    branch,
    head,
    dirty: staged.length > 0 || unstaged.length > 0 || untracked.length > 0,
    staged,
    unstaged,
    untracked,
    hasNodeModulesLink,
  };
}

/** Inspects a worktree without creating directories or changing git state. */
export async function inspectWorktree(options: WorktreeTargetOptions): Promise<WorktreeStatus> {
  const target = await resolveTarget(options, false);
  return target.exists ? readStatus(target, options) : emptyStatus(target, options);
}

/** Creates or reuses a worktree under `<dataDir>/worktrees/<project>/<taskId>`. */
export async function ensureWorktree(options: EnsureWorktreeOptions): Promise<WorktreeResult> {
  const branch = options.branch ?? `worker/${options.taskId}`;
  validateBranch(branch);
  if (options.baseRef !== undefined) validateBaseRef(options.baseRef);
  const target = await resolveTarget(options, true);
  const base = {
    path: target.path,
    project: options.project,
    taskId: options.taskId,
    repoRoot: target.repoRoot,
    branch,
  };

  if (target.exists) {
    const status = await readStatus(target, options);
    if (status.branch !== branch) {
      throw new WorktreeError(
        'conflict',
        `Existing worktree is on branch ${status.branch ?? '(detached)'}, expected ${branch}`,
      );
    }
    const { linked, createdLink } = await linkNodeModules(target.repoRoot, target.path);
    const updated = createdLink ? await readStatus(target, options) : status;
    return { ...base, created: false, reused: true, nodeModulesLinked: linked, status: updated };
  }

  if (findRegistered(target.worktrees, target.path) !== undefined) {
    throw new WorktreeError('conflict', `Stale git worktree entry exists for ${target.path}`);
  }
  const holder = target.worktrees.find((wt) => wt.branch === branch);
  if (holder !== undefined) {
    throw new WorktreeError(
      'conflict',
      `Branch ${branch} is already checked out at ${holder.path}`,
    );
  }

  let newBranch = false;
  const refCheck = await runGit(
    target.repoRoot,
    ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`],
    [0, 1],
  );
  if (refCheck.code === 0) {
    if (options.baseRef !== undefined) {
      throw new WorktreeError(
        'conflict',
        `Branch ${branch} already exists; cannot create from ${options.baseRef}`,
      );
    }
    await runGit(target.repoRoot, ['worktree', 'add', '--', target.path, branch]);
  } else {
    newBranch = true;
    await runGit(target.repoRoot, [
      'worktree',
      'add',
      '-b',
      branch,
      '--',
      target.path,
      options.baseRef ?? 'HEAD',
    ]);
  }

  let linked: boolean;
  try {
    linked = (await linkNodeModules(target.repoRoot, target.path)).linked;
  } catch (err) {
    try {
      await runGit(target.repoRoot, ['worktree', 'remove', '--', target.path]);
      if (newBranch) await runGit(target.repoRoot, ['branch', '-D', '--', branch]);
    } catch {
      // Preserve the original error.
    }
    throw err;
  }

  return {
    ...base,
    created: true,
    reused: false,
    nodeModulesLinked: linked,
    status: await readStatus(target, options, false),
  };
}

/**
 * Removes a worktree only when clean (unless `force` is explicitly true),
 * preserving dirty worktrees and their `node_modules` link for local takeover.
 * Always unlinks a `node_modules` junction/symlink and confirms it is gone
 * before calling `git worktree remove`.
 */
export async function removeWorktree(
  options: RemoveWorktreeOptions,
): Promise<RemoveWorktreeResult> {
  const target = await resolveTarget(options, false);
  if (!target.exists) {
    return {
      removed: false,
      reason: 'missing',
      path: target.path,
      status: emptyStatus(target, options),
    };
  }
  const status = await readStatus(target, options);
  if (status.dirty && !options.force) {
    return { removed: false, reason: 'dirty', path: status.path, status };
  }
  await unlinkNodeModulesIfLink(status.path);
  const args = options.force
    ? ['worktree', 'remove', '--force', '--', status.path]
    : ['worktree', 'remove', '--', status.path];
  await runGit(target.repoRoot, args);
  return { removed: true, reason: 'removed', path: status.path, status };
}
