import { execFile } from 'node:child_process';
import {
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  unlink,
  writeFile,
} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ensureWorktree,
  inspectWorktree,
  removeWorktree,
  resolveWorktreePath,
  WORKTREE_TASK_ID_PATTERN,
  WorktreeError,
  type RemoveWorktreeResult,
  type WorktreeResult,
  type WorktreeStatus,
} from '../../../src/broker/workers/worktree.ts';

const execFileAsync = promisify(execFile);
const PROJECT = 'agent-bus';
const TASK_ID = 't-a1b2c3';
const OTHER_TASK_ID = 't-d4e5f6';
const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';

const norm = (p: string): string =>
  process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p);

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true });
  return stdout.trim();
}

async function initRepo(repoDir: string, withNodeModules = true): Promise<string> {
  await mkdir(repoDir, { recursive: true });
  await git(repoDir, ['init', '-b', 'main']);
  await git(repoDir, ['config', 'user.email', 'test@example.com']);
  await git(repoDir, ['config', 'user.name', 'Test User']);
  await writeFile(path.join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
  await writeFile(path.join(repoDir, 'README.md'), '# temp repo\n', 'utf8');
  await git(repoDir, ['add', '.gitignore', 'README.md']);
  await git(repoDir, ['commit', '-m', 'Initial commit']);
  if (withNodeModules) {
    const pkgDir = path.join(repoDir, 'node_modules', 'fake-pkg');
    await mkdir(pkgDir, { recursive: true });
    await writeFile(path.join(pkgDir, 'index.js'), 'export const ok = true;\n', 'utf8');
  }
  return realpath(repoDir);
}

async function exists(p: string): Promise<boolean> {
  try {
    await lstat(p);
    return true;
  } catch {
    return false;
  }
}

async function expectCode(action: () => unknown | Promise<unknown>, code: WorktreeError['code']) {
  let caught: unknown;
  try {
    await action();
  } catch (err) {
    caught = err;
  }
  expect(caught).toBeInstanceOf(WorktreeError);
  expect((caught as WorktreeError).code).toBe(code);
}

describe('WORKTREE_TASK_ID_PATTERN and resolveWorktreePath', () => {
  const dataDir = path.resolve(os.tmpdir(), 'agent-bus-data');

  it('accepts valid project slugs and broker task IDs', () => {
    expect(WORKTREE_TASK_ID_PATTERN.test(TASK_ID)).toBe(true);
    expect(resolveWorktreePath(dataDir, PROJECT, TASK_ID)).toBe(
      path.join(dataDir, 'worktrees', PROJECT, TASK_ID),
    );
  });

  it.each([
    '',
    'misc',
    'Agent-Bus',
    '../evil',
    'a/b',
    'a\\b',
    '-leading',
    'a..b',
    'a.b',
    'has space',
    'bad\0null',
    'CON',
    'a'.repeat(41),
  ])('rejects invalid project name %j', async (project) => {
    await expectCode(() => resolveWorktreePath(dataDir, project, TASK_ID), 'invalid_input');
  });

  it.each([
    '',
    't-12345',
    't-1234567',
    't-ABCDEF',
    't-abcdeg',
    'task-1',
    '../t-a1b2c3',
    't-a1b2c3/sub',
    't-a1b2c3\\sub',
    't-a1b2c3..',
    't-a1b2c3\0',
    'CON',
  ])('rejects invalid task ID %j', async (taskId) => {
    await expectCode(() => resolveWorktreePath(dataDir, PROJECT, taskId), 'invalid_input');
  });

  it.each(['', 'relative/data', 'relative', 'C:\\data\0x'])(
    'rejects invalid dataDir %j',
    async (bad) => {
      await expectCode(() => resolveWorktreePath(bad, PROJECT, TASK_ID), 'invalid_input');
    },
  );
});

describe('worktree lifecycle', () => {
  let root: string;
  let dataDir: string;
  let repoRoot: string;
  let outsideDir: string;
  const target = (extra?: { taskId?: string; repoRoot?: string; dataDir?: string }) => ({
    dataDir: extra?.dataDir ?? dataDir,
    repoRoot: extra?.repoRoot ?? repoRoot,
    project: PROJECT,
    taskId: extra?.taskId ?? TASK_ID,
  });

  beforeEach(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agent-bus-wt-test-')));
    dataDir = path.join(root, 'data');
    repoRoot = await initRepo(path.join(root, 'repo'));
    outsideDir = path.join(root, 'outside');
    await mkdir(outsideDir, { recursive: true });
  });

  afterEach(async () => {
    for (const p of [
      path.join(dataDir, 'worktrees', PROJECT, TASK_ID, 'node_modules'),
      path.join(dataDir, 'worktrees', PROJECT, OTHER_TASK_ID, 'node_modules'),
      path.join(dataDir, 'worktrees', PROJECT, TASK_ID),
      path.join(dataDir, 'worktrees', PROJECT),
      path.join(dataDir, 'worktrees'),
    ]) {
      try {
        if ((await lstat(p)).isSymbolicLink()) await unlink(p);
      } catch {
        // Not present.
      }
    }
    await rm(root, { recursive: true, force: true });
  });

  it('creates a worktree under dataDir/worktrees/<project>/<taskId> and links node_modules', async () => {
    const res: WorktreeResult = await ensureWorktree(target());
    const expected = path.join(await realpath(dataDir), 'worktrees', PROJECT, TASK_ID);
    expect(res.created).toBe(true);
    expect(res.reused).toBe(false);
    expect(res.branch).toBe(`worker/${TASK_ID}`);
    expect(norm(res.path)).toBe(norm(expected));
    expect(norm(res.repoRoot)).toBe(norm(repoRoot));
    expect(res.nodeModulesLinked).toBe(true);
    expect(res.status.exists).toBe(true);
    expect(res.status.registered).toBe(true);
    expect(res.status.dirty).toBe(false);
    expect(res.status.untracked).toEqual([]);
    expect(res.status.hasNodeModulesLink).toBe(true);
    expect(res.status.branch).toBe(`worker/${TASK_ID}`);
    expect(res.status.head).toBe(await git(repoRoot, ['rev-parse', 'HEAD']));

    const wtNm = path.join(res.path, 'node_modules');
    expect((await lstat(wtNm)).isSymbolicLink()).toBe(true);
    expect(await readFile(path.join(wtNm, 'fake-pkg', 'index.js'), 'utf8')).toBe(
      'export const ok = true;\n',
    );
    expect(await exists(path.join(repoRoot, '.worktrees'))).toBe(false);
  });

  it('creates a worktree cleanly without node_modules when source repo has none', async () => {
    await rm(path.join(repoRoot, 'node_modules'), { recursive: true, force: true });
    const res = await ensureWorktree(target());
    expect(res.created).toBe(true);
    expect(res.nodeModulesLinked).toBe(false);
    expect(res.status.hasNodeModulesLink).toBe(false);
    expect(await exists(path.join(res.path, 'node_modules'))).toBe(false);
  });

  it(
    'reuses an existing worktree idempotently and links node_modules added later',
    { timeout: 15_000 },
    async () => {
      await rm(path.join(repoRoot, 'node_modules'), { recursive: true, force: true });
      const first = await ensureWorktree(target());
      expect(first.created).toBe(true);
      expect(first.nodeModulesLinked).toBe(false);

      const pkgDir = path.join(repoRoot, 'node_modules', 'late-pkg');
      await mkdir(pkgDir, { recursive: true });
      await writeFile(path.join(pkgDir, 'index.js'), 'export const late = 1;\n', 'utf8');

      const second = await ensureWorktree(target());
      expect(second.created).toBe(false);
      expect(second.reused).toBe(true);
      expect(norm(second.path)).toBe(norm(first.path));
      expect(second.nodeModulesLinked).toBe(true);
      expect(second.status.hasNodeModulesLink).toBe(true);

      const third = await ensureWorktree(target());
      expect(third.created).toBe(false);
      expect(third.reused).toBe(true);
      expect(third.nodeModulesLinked).toBe(true);
    },
  );

  it('detects staged, unstaged, untracked (with spaces), MM, and renamed files', async () => {
    const created = await ensureWorktree(target());
    await writeFile(path.join(created.path, 'old name.txt'), 'move me\n', 'utf8');
    await git(created.path, ['add', 'old name.txt']);
    await git(created.path, ['commit', '-m', 'Add file to rename']);

    await writeFile(path.join(created.path, 'README.md'), '# modified\n', 'utf8');
    await writeFile(path.join(created.path, 'staged-and-edited.txt'), 'v1\n', 'utf8');
    await git(created.path, ['add', 'staged-and-edited.txt']);
    await writeFile(path.join(created.path, 'staged-and-edited.txt'), 'v2\n', 'utf8');
    await writeFile(path.join(created.path, 'untracked file.txt'), 'new\n', 'utf8');
    await git(created.path, ['mv', 'old name.txt', 'new name.txt']);
    await writeFile(path.join(created.path, 'after rename.txt'), 'extra\n', 'utf8');
    await writeFile(path.join(created.path, 'node_modules-other.txt'), 'not linked\n', 'utf8');

    const status: WorktreeStatus = await inspectWorktree(target());
    expect(status.dirty).toBe(true);
    expect(status.staged).toContain('staged-and-edited.txt');
    expect(status.staged).toContain('new name.txt');
    expect(status.unstaged).toContain('README.md');
    expect(status.unstaged).toContain('staged-and-edited.txt');
    expect(status.untracked).toContain('untracked file.txt');
    expect(status.untracked).toContain('after rename.txt');
    expect(status.untracked).toContain('node_modules-other.txt');
    expect(status.untracked).not.toContain('node_modules');
  });

  it('preserves dirty worktrees and keeps their node_modules link intact by default', async () => {
    const created = await ensureWorktree(target());
    await writeFile(path.join(created.path, 'wip.txt'), 'keep me\n', 'utf8');
    const res: RemoveWorktreeResult = await removeWorktree(target());
    expect(res.removed).toBe(false);
    expect(res.reason).toBe('dirty');
    expect(res.status.untracked).toContain('wip.txt');
    expect(await readFile(path.join(created.path, 'wip.txt'), 'utf8')).toBe('keep me\n');
    expect((await lstat(path.join(created.path, 'node_modules'))).isSymbolicLink()).toBe(true);
  });

  it('unlinks node_modules safely before removing clean worktrees', async () => {
    const created = await ensureWorktree(target());
    const clean = await removeWorktree(target());
    expect(clean.removed).toBe(true);
    expect(clean.reason).toBe('removed');
    expect(await exists(created.path)).toBe(false);
    expect(
      await readFile(path.join(repoRoot, 'node_modules', 'fake-pkg', 'index.js'), 'utf8'),
    ).toBe('export const ok = true;\n');
    expect(await git(repoRoot, ['worktree', 'list', '--porcelain'])).not.toContain(TASK_ID);
  });

  it('unlinks node_modules safely even when force-removing a dirty worktree', async () => {
    const dirty = await ensureWorktree(target());
    await writeFile(path.join(dirty.path, 'wip.txt'), 'discard\n', 'utf8');
    await writeFile(path.join(dirty.path, 'README.md'), '# dirty\n', 'utf8');
    const forced = await removeWorktree({ ...target(), force: true });
    expect(forced.removed).toBe(true);
    expect(await exists(dirty.path)).toBe(false);
    expect(
      await readFile(path.join(repoRoot, 'node_modules', 'fake-pkg', 'index.js'), 'utf8'),
    ).toBe('export const ok = true;\n');
  });

  it('unlinks an unexpected node_modules symlink without deleting its target on remove', async () => {
    const created = await ensureWorktree(target());
    const sentinel = path.join(outsideDir, 'keep.txt');
    await writeFile(sentinel, 'do not delete\n', 'utf8');
    const wtNm = path.join(created.path, 'node_modules');
    await unlink(wtNm);
    await symlink(outsideDir, wtNm, LINK_TYPE);
    expect((await removeWorktree(target())).removed).toBe(true);
    expect(await readFile(sentinel, 'utf8')).toBe('do not delete\n');
  });

  it('returns missing without creating directories on inspect or remove', async () => {
    const status = await inspectWorktree(target());
    expect(status.exists).toBe(false);
    expect(status.registered).toBe(false);
    expect(status.dirty).toBe(false);
    expect(await exists(dataDir)).toBe(false);

    const removed = await removeWorktree(target());
    expect(removed.removed).toBe(false);
    expect(removed.reason).toBe('missing');
    expect(await exists(dataDir)).toBe(false);
  });

  it('rejects dataDir that overlaps repoRoot', async () => {
    await expectCode(() => ensureWorktree(target({ dataDir: repoRoot })), 'path_escape');
    await expectCode(
      () => ensureWorktree(target({ dataDir: path.join(repoRoot, '.worktrees') })),
      'path_escape',
    );
  });

  it('rejects symlinks or junctions at worktrees/, <project>/, or <taskId>/', async () => {
    await mkdir(dataDir, { recursive: true });
    for (const [parent, leaf] of [
      [dataDir, 'worktrees'],
      [path.join(dataDir, 'worktrees'), PROJECT],
      [path.join(dataDir, 'worktrees', PROJECT), TASK_ID],
    ] as const) {
      await mkdir(parent, { recursive: true });
      const linkPath = path.join(parent, leaf);
      await symlink(outsideDir, linkPath, LINK_TYPE);
      await expectCode(() => ensureWorktree(target()), 'path_escape');
      await expectCode(() => inspectWorktree(target()), 'path_escape');
      await expectCode(() => removeWorktree({ ...target(), force: true }), 'path_escape');
      await unlink(linkPath);
    }
  });

  it('rejects reusing a worktree whose node_modules link points elsewhere', async () => {
    const created = await ensureWorktree(target());
    const wtNm = path.join(created.path, 'node_modules');
    await unlink(wtNm);
    await symlink(outsideDir, wtNm, LINK_TYPE);
    await expectCode(() => ensureWorktree(target()), 'path_escape');
  });

  it('rejects a stray non-worktree directory at the target path', async () => {
    await mkdir(path.join(dataDir, 'worktrees', PROJECT, TASK_ID), { recursive: true });
    await expectCode(() => ensureWorktree(target()), 'conflict');
    await expectCode(() => inspectWorktree(target()), 'conflict');
    await expectCode(() => removeWorktree({ ...target(), force: true }), 'conflict');
  });

  it('rejects branch mismatch on reuse and branch checked out elsewhere', async () => {
    await ensureWorktree({ ...target(), branch: 'worker/custom-a' });
    await expectCode(() => ensureWorktree({ ...target(), branch: 'worker/custom-b' }), 'conflict');
    await expectCode(
      () => ensureWorktree({ ...target({ taskId: OTHER_TASK_ID }), branch: 'worker/custom-a' }),
      'conflict',
    );
  });

  it('rejects non-git directories, repo subdirectories, and too-wide repo roots', async () => {
    const subDir = path.join(repoRoot, 'sub');
    await mkdir(subDir);
    await expectCode(() => ensureWorktree(target({ repoRoot: outsideDir })), 'repo_invalid');
    await expectCode(() => ensureWorktree(target({ repoRoot: subDir })), 'repo_invalid');
    await expectCode(() => ensureWorktree(target({ repoRoot: os.homedir() })), 'repo_invalid');
  });

  it('ignores poisoned GIT_DIR and GIT_WORK_TREE environment variables', async () => {
    const otherRepo = await initRepo(path.join(root, 'other-repo'), false);
    const prevGitDir = process.env.GIT_DIR;
    const prevWorkTree = process.env.GIT_WORK_TREE;
    process.env.GIT_DIR = path.join(otherRepo, '.git');
    process.env.GIT_WORK_TREE = otherRepo;
    try {
      const created = await ensureWorktree(target());
      expect(created.created).toBe(true);
      expect(norm(created.repoRoot)).toBe(norm(repoRoot));
      expect(await git(otherRepo, ['worktree', 'list', '--porcelain'])).not.toContain(TASK_ID);
    } finally {
      if (prevGitDir === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = prevGitDir;
      if (prevWorkTree === undefined) delete process.env.GIT_WORK_TREE;
      else process.env.GIT_WORK_TREE = prevWorkTree;
    }
  });
});

describe('worktree ref validation', () => {
  let root: string;
  let dataDir: string;
  let repoRoot: string;

  beforeAll(async () => {
    root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agent-bus-wt-refs-')));
    dataDir = path.join(root, 'data');
    repoRoot = await initRepo(path.join(root, 'repo'), false);
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it.each([
    '-bad',
    'worker/../escape',
    'worker//double',
    'worker/trailing/',
    'worker/bad.lock',
    'WORKER/upper',
    'has space',
    '',
    'a'.repeat(81),
  ])('rejects invalid branch name %j', async (branch) => {
    await expectCode(
      () => ensureWorktree({ dataDir, repoRoot, project: PROJECT, taskId: TASK_ID, branch }),
      'invalid_input',
    );
  });

  it.each(['', '-bad', '--all', 'HEAD main', 'HEAD\n', 'HEAD\0'])(
    'rejects invalid baseRef %j',
    async (baseRef) => {
      await expectCode(
        () => ensureWorktree({ dataDir, repoRoot, project: PROJECT, taskId: TASK_ID, baseRef }),
        'invalid_input',
      );
    },
  );
});
