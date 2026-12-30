import { execFile, spawn } from 'node:child_process';
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { holdsSecret } from '../../../src/broker/tasks.ts';
import { ReviewCheckouts } from '../../../src/broker/workers/review-checkout.ts';

// #485, with real git: a local repo stands in for GitHub.

const execFileAsync = promisify(execFile);
const TASK_ID = 't-a1b2c3';
/** Keeps `file` from being deleted until the returned function is called. */
async function holdFile(file: string): Promise<() => Promise<void>> {
  if (process.platform !== 'win32') {
    const folder = path.dirname(file);
    await chmod(folder, 0o555);
    return () => chmod(folder, 0o755);
  }
  // Opened without delete sharing, which Node's own `open` can't do.
  const script = `$f = [IO.File]::Open('${file.replaceAll("'", "''")}', 'Open', 'Read', 'None'); 'held'; [Console]::In.ReadLine()`;
  const holder = spawn('powershell.exe', ['-NoProfile', '-Command', script], {
    stdio: ['pipe', 'pipe', 'ignore'],
    windowsHide: true,
  });
  const ended = new Promise<void>((resolve) => holder.on('close', () => resolve()));
  await new Promise((resolve) => holder.stdout.once('data', resolve));
  return () => {
    holder.kill();
    return ended;
  };
}

const LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir';
const SKILL = '.github/skills/code-review/SKILL.md';
/** Git for Windows runs these with its own sh. */
const touch = (marker: string) => `touch '${marker.replaceAll('\\', '/')}'`;

let home: string;
let origin: string;
let headSha: string;
let markers: Record<'hook' | 'filter' | 'lfs' | 'process', string>;
let dir: string;
let checkouts: ReviewCheckouts;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['-C', cwd, ...args], { windowsHide: true });
  return stdout.trim();
}

async function put(name: string, text: string): Promise<void> {
  const file = path.join(origin, name);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, text, 'utf8');
}

const present = (file: string) =>
  lstat(file).then(
    () => true,
    () => false,
  );
async function ran(): Promise<string[]> {
  const found: string[] = [];
  for (const [name, file] of Object.entries(markers)) if (await present(file)) found.push(name);
  return found;
}
const review = (over: { prNumber?: number; headSha?: string } = {}) => ({
  repo: 'octo/agent-bus',
  prNumber: 42,
  headSha,
  ...over,
});

function useHostileConfig(): void {
  vi.stubEnv('HOME', home);
  vi.stubEnv('USERPROFILE', home);
  vi.stubEnv('XDG_CONFIG_HOME', path.join(home, 'none'));
}

// Built once: starting git is the slow part here.
beforeAll(async () => {
  home = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agent-bus-rc-home-')));
  origin = path.join(home, 'origin');
  const at = (name: string) => path.join(home, `ran-${name}`);
  markers = { hook: at('hook'), filter: at('filter'), lfs: at('lfs'), process: at('process') };
  await mkdir(origin);
  await git(origin, 'init', '-q', '-b', 'main');
  await git(origin, 'config', 'user.email', 'test@example.com');
  await git(origin, 'config', 'user.name', 'Test User');
  await git(origin, 'config', 'core.autocrlf', 'false');
  // This machine's own git-lfs must not turn the files into pointers.
  for (const key of ['clean', 'process']) await git(origin, 'config', `filter.lfs.${key}`, '');
  await git(origin, 'config', 'filter.lfs.required', 'false');
  await put(SKILL, 'BASE SKILL');
  await put('AGENTS.md', 'BASE AGENTS');
  await put('.github/instructions/security.instructions.md', 'BASE INSTRUCTIONS');
  await put('.github/instructions/notes.md', 'NOT A RULE FILE');
  await put('README.md', 'base\n');
  await git(origin, 'add', '-A');
  await git(origin, 'commit', '-q', '-m', 'Base');
  const base = await git(origin, 'rev-parse', 'HEAD');

  await git(origin, 'checkout', '-q', '-b', 'pr');
  await put(SKILL, 'PR SKILL');
  await put('AGENTS.md', 'PR AGENTS');
  await put('CONTRIBUTING.md', 'PR CONTRIBUTING');
  await put('README.md', 'line one\nline two\n');
  await put('only-in-pr.txt', 'NEW FILE');
  await put('.husky/_/post-checkout', `#!/bin/sh\n${touch(markers.hook)}\n`);
  await put('.husky/_/reference-transaction', `#!/bin/sh\n${touch(markers.hook)}\n`);
  for (const name of ['a.evil', 'a.big', 'a.proc']) await put(name, 'raw');
  await put('.gitattributes', '*.evil filter=evil\n*.big filter=lfs\n*.proc filter=proc\n');
  await put(
    '.gitmodules',
    `[submodule "sub"]\n\tpath = sub\n\turl = ${pathToFileURL(origin).href}\n`,
  );
  await git(origin, 'add', '-A');
  await git(origin, 'update-index', '--chmod=+x', '.husky/_/post-checkout');
  await git(origin, 'update-index', '--chmod=+x', '.husky/_/reference-transaction');
  const secret = path.join(home, 'outside.txt');
  await writeFile(secret, 'OUTSIDE SECRET', 'utf8');
  await put('target.tmp', secret);
  const blob = await git(origin, 'hash-object', '-w', 'target.tmp');
  await git(origin, 'update-index', '--add', '--cacheinfo', `120000,${blob},link.txt`);
  await git(origin, 'update-index', '--add', '--cacheinfo', `120000,${blob},node_modules`);
  await git(origin, 'update-index', '--add', '--cacheinfo', `160000,${base},sub`);
  await git(origin, 'commit', '-q', '-m', 'Hostile PR');
  headSha = await git(origin, 'rev-parse', 'HEAD');
  await git(origin, 'update-ref', 'refs/pull/42/head', headSha);
  await git(origin, 'checkout', '-q', '-f', 'main');

  const slash = (file: string) => file.replaceAll('\\', '/');
  await writeFile(
    path.join(home, '.gitconfig'),
    [
      '[core]\n\thooksPath = .husky/_\n\tsymlinks = true',
      `[filter "evil"]\n\tsmudge = "touch '${slash(markers.filter)}'; cat"`,
      // Over a machine's own git-lfs settings.
      `[filter "lfs"]\n\tprocess = "touch '${slash(markers.lfs)}'"\n\trequired = false`,
      `[filter "proc"]\n\tprocess = "touch '${slash(markers.process)}'"`,
      '[submodule]\n\trecurse = true',
      '[protocol "file"]\n\tallow = always',
    ].join('\n'),
    'utf8',
  );
}, 60_000);
afterAll(() => rm(home, { recursive: true, force: true, maxRetries: 5 }));

beforeEach(async () => {
  dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'agent-bus-rc-')));
  checkouts = new ReviewCheckouts(path.join(dir, 'data'), () => pathToFileURL(origin).href);
});
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const file of Object.values(markers)) await rm(file, { force: true });
  await rm(dir, { recursive: true, force: true, maxRetries: 5 });
});

async function made(): Promise<{ slot: string; rules: string }> {
  const slot = checkouts.allocate(TASK_ID);
  return { slot, rules: await checkouts.create(slot, review(), 'main') };
}
const read = (slot: string, name: string) => readFile(path.join(slot, name), 'utf8');

describe('a review checkout', { timeout: 60_000 }, () => {
  it('runs nothing the PR holds: no hook, filter, LFS driver or submodule', async () => {
    useHostileConfig();
    // The control: with the same config, a plain checkout does run them.
    const plain = path.join(dir, 'plain');
    await git(dir, 'clone', '-q', '--no-recurse-submodules', pathToFileURL(origin).href, plain);
    await git(plain, 'fetch', '-q', '--no-recurse-submodules', 'origin', 'refs/pull/42/head');
    const args = ['-c', 'core.symlinks=false', 'checkout', '-q', '-f', '--no-recurse-submodules'];
    await git(plain, ...args, 'FETCH_HEAD').catch(() => undefined);
    // A second one, as the hooks folder only exists after the first.
    await git(plain, ...args, 'FETCH_HEAD').catch(() => undefined);
    expect(await ran()).toEqual(['hook', 'filter', 'lfs', 'process']);
    for (const file of Object.values(markers)) await rm(file, { force: true });

    const { slot } = await made();
    expect(await ran()).toEqual([]);
    for (const name of ['a.evil', 'a.big', 'a.proc']) expect(await read(slot, name)).toBe('raw');
    expect(await readdir(path.join(slot, 'sub'))).toEqual([]);
    expect((await lstat(path.join(slot, '.git'))).isFile()).toBe(true);
  });

  it('runs no hook during the fetch either, which keeps the user config', async () => {
    const hooks = path.join(dir, 'hooks');
    await mkdir(hooks);
    const hook = path.join(hooks, 'reference-transaction');
    await writeFile(hook, `#!/bin/sh\n${touch(markers.hook)}\n`);
    await chmod(hook, 0o755);
    await writeFile(
      path.join(dir, '.gitconfig'),
      `[core]\n\thooksPath = ${hooks.replaceAll('\\', '/')}\n`,
    );
    for (const name of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME']) vi.stubEnv(name, dir);
    // The control: a plain fetch does run it.
    const plain = path.join(dir, 'plain');
    await git(dir, 'init', '-q', plain);
    await git(plain, 'fetch', '-q', pathToFileURL(origin).href, 'refs/pull/42/head:refs/x/head');
    expect(await ran()).toEqual(['hook']);
    await rm(markers.hook);
    await made();
    expect(await ran()).toEqual([]);
  });

  it('is no repo to git, in it or in a folder of it', async () => {
    const { slot } = await made();
    for (const at of [slot, path.join(slot, '.github')])
      await expect(git(at, 'status')).rejects.toThrow(/not a git repository|gitfile/);
  });

  it.each([
    ['at its root', ['HEAD', 'config', 'objects/keep', 'refs/keep'], true],
    ['in a subfolder, in other case', ['a/b/Head', 'a/b/OBJECTS/keep', 'a/b/refs/keep'], true],
    ['that shares another one', ['a/HEAD', 'a/commondir'], true],
    ['only in part', ['a/HEAD', 'a/objects/keep', 'b/refs/keep'], false],
  ])('handles a PR with a bare repo %s', async (_what, names, refused) => {
    // Built without a working tree, in an index of its own.
    const env = { ...process.env, GIT_INDEX_FILE: path.join(dir, 'index') };
    const run = async (...args: string[]) =>
      (await execFileAsync('git', ['-C', origin, ...args], { env })).stdout.trim();
    const blob = await run('rev-parse', 'main:README.md');
    for (const name of names)
      await run('update-index', '--add', '--cacheinfo', `100644,${blob},${name}`);
    const commit = await run('commit-tree', await run('write-tree'), '-m', 'Bare');
    await run('update-ref', 'refs/pull/43/head', commit);
    const slot = checkouts.allocate(TASK_ID);
    const creating = checkouts.create(slot, review({ prNumber: 43, headSha: commit }), 'main');
    if (refused) await expect(creating).rejects.toThrow('git would take for a repo');
    else await creating;
    expect(await present(slot)).toBe(!refused);
  });

  it('that takes too long ends git with its helpers, and leaves no folder', async () => {
    // Its side of the connection closes only when `git remote-http` is gone.
    let connected: Socket | undefined;
    const server = http.createServer(() => undefined);
    const closed = new Promise<void>((resolve) => {
      server.on('connection', (socket) => {
        connected = socket;
        socket.on('error', () => undefined).on('close', () => resolve());
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address() as AddressInfo;
    checkouts = new ReviewCheckouts(
      path.join(dir, 'data'),
      () => `http://127.0.0.1:${port}/x.git`,
      { timeoutMs: 6_000 },
    );
    try {
      const slot = checkouts.allocate(TASK_ID);
      await expect(checkouts.create(slot, review(), 'main')).rejects.toThrow(
        /^fetching the pull request took too long$/,
      );
      expect(connected).toBeDefined();
      expect(await present(slot)).toBe(false);
      await closed;
    } finally {
      connected?.destroy();
      server.close();
    }
  });

  it('that could not be deleted goes with the next one, or in a sweep', async () => {
    let locked = true;
    const root = path.join(dir, 'data', 'worktrees', '.reviews');
    checkouts = new ReviewCheckouts(path.join(dir, 'data'), () => pathToFileURL(origin).href, {
      rm: (target, options) =>
        locked && path.dirname(String(target)) === root
          ? Promise.reject(new Error('EBUSY'))
          : rm(target, options),
    });
    const { slot } = await made();
    await expect(checkouts.remove(slot)).rejects.toThrow('EBUSY');
    locked = false;
    const next = await made();
    await vi.waitFor(async () => expect(await readdir(root)).toEqual([path.basename(next.slot)]));
    locked = true;
    await expect(checkouts.remove(next.slot)).rejects.toThrow('EBUSY');
    locked = false;
    await expect(checkouts.sweep([])).resolves.toBe(1);
  });

  it('is made without waiting for an old one that is still being deleted', async () => {
    let old = '';
    let tries = 0;
    checkouts = new ReviewCheckouts(path.join(dir, 'data'), () => pathToFileURL(origin).href, {
      rm: (target, options) => {
        if (target !== old) return rm(target, options);
        // Fails until the first removal gives up, then never ends.
        return failing ? Promise.reject(new Error('EBUSY')) : new Promise(() => void tries++);
      },
    });
    let failing = true;
    ({ slot: old } = await made());
    await expect(checkouts.remove(old)).rejects.toThrow('EBUSY');
    failing = false;
    await made();
    await made();
    expect(tries).toBe(1);
  });

  it('with a file inside that stays undeletable gives up soon, and the next one is made', async () => {
    const { slot } = await made();
    const release = await holdFile(path.join(slot, '.github', 'skills', 'code-review', 'SKILL.md'));
    try {
      const start = Date.now();
      await expect(checkouts.remove(slot)).rejects.toThrow(/EBUSY|EPERM|EACCES|ENOTEMPTY/);
      expect(Date.now() - start).toBeLessThan(10_000);
      const next = await made();
      expect(await read(next.slot, 'only-in-pr.txt')).toBe('NEW FILE');
    } finally {
      await release();
    }
    await checkouts.remove(slot);
    expect(await present(slot)).toBe(false);
  });

  it('holds exactly the files of the PR head, and takes the rules from the base branch', async () => {
    const { slot, rules } = await made();
    expect(path.dirname(slot)).toBe(path.join(dir, 'data', 'worktrees', '.reviews'));
    expect(await read(slot, 'only-in-pr.txt')).toBe('NEW FILE');
    expect(await read(slot, 'README.md')).toBe('line one\nline two\n');
    expect(await read(slot, 'AGENTS.md')).toBe('PR AGENTS');
    expect(rules).toContain(`File ${SKILL}:\nBASE SKILL`);
    expect(rules).toContain('BASE AGENTS');
    expect(rules).toContain('BASE INSTRUCTIONS');
    expect(rules).not.toMatch(/PR (SKILL|AGENTS|CONTRIBUTING)|NOT A RULE FILE/);
  });

  it('turns a link that points outside into a text file, node_modules too', async () => {
    useHostileConfig();
    const { slot } = await made();
    for (const name of ['link.txt', 'node_modules']) {
      expect((await lstat(path.join(slot, name))).isFile()).toBe(true);
      const text = await read(slot, name);
      expect(text).toBe(path.join(home, 'outside.txt'));
      expect(text).not.toContain('OUTSIDE SECRET');
    }
  });

  it("leaves another repo's branch, index and files alone, even one git's environment names", async () => {
    const local = path.join(dir, 'local');
    await git(dir, 'clone', '-q', '--no-recurse-submodules', pathToFileURL(origin).href, local);
    await writeFile(path.join(local, 'README.md'), 'my own edit\n');
    await writeFile(path.join(local, 'staged.txt'), 'staged');
    await git(local, 'add', 'staged.txt');
    const state = async () => [
      await git(local, 'for-each-ref'),
      await readFile(path.join(local, '.git', 'HEAD'), 'utf8'),
      (await readFile(path.join(local, '.git', 'index'))).toString('hex'),
      await readFile(path.join(local, '.git', 'config'), 'utf8'),
      (await readdir(path.join(local, '.git'))).sort(),
      (await readdir(local)).sort(),
      await readFile(path.join(local, 'README.md'), 'utf8'),
    ];
    const before = await state();
    vi.stubEnv('GIT_DIR', path.join(local, '.git'));
    vi.stubEnv('GIT_WORK_TREE', local);
    vi.stubEnv('GIT_INDEX_FILE', path.join(local, '.git', 'index'));
    const { slot } = await made();
    vi.unstubAllEnvs();
    expect(await read(slot, 'only-in-pr.txt')).toBe('NEW FILE');
    expect(await state()).toEqual(before);
  });

  it('refuses a PR whose head moved, and leaves no folder', async () => {
    const slot = checkouts.allocate(TASK_ID);
    const moved = review({ headSha: 'b'.repeat(40) });
    await expect(checkouts.create(slot, moved, 'main')).rejects.toThrow('head changed');
    expect(await present(slot)).toBe(false);
  });

  it.each([
    ['a PR that is not there', 99, 'main'],
    ['a base branch that is not there', 42, 'gone'],
  ])(
    'fails for %s, saying nothing of paths, and leaves no folder',
    async (_what, prNumber, base) => {
      const slot = checkouts.allocate(TASK_ID);
      await expect(checkouts.create(slot, review({ prNumber }), base)).rejects.toThrow(
        /^fetching the pull request failed$/,
      );
      expect(await present(slot)).toBe(false);
    },
  );

  it.each(['--upload-pack=x', 'a:b', 'a b', 'a/../b', '*', '', '/a', 'a\nb'])(
    'refuses the base branch name %j before any fetch',
    async (base) => {
      const slot = checkouts.allocate(TASK_ID);
      await expect(checkouts.create(slot, review(), base)).rejects.toThrow('unusable name');
    },
  );

  it('is removed on its own, without what it links to', async () => {
    const { slot } = await made();
    const other = await made();
    const outside = path.join(dir, 'outside');
    await mkdir(outside);
    await writeFile(path.join(outside, 'keep.txt'), 'keep');
    await symlink(outside, path.join(slot, 'joined'), LINK_TYPE);
    await chmod(path.join(slot, 'README.md'), 0o444);
    expect(await checkouts.exists(slot)).toBe(true);
    await checkouts.remove(slot);
    await checkouts.remove(slot);
    expect(await checkouts.exists(slot)).toBe(false);
    expect(await checkouts.exists(other.slot)).toBe(true);
    expect(await readdir(outside)).toEqual(['keep.txt']);
  });

  it('refuses to remove or use any other path', async () => {
    const elsewhere = path.join(dir, 'data', 'worktrees', 'agent-bus', TASK_ID);
    await mkdir(elsewhere, { recursive: true });
    for (const target of [elsewhere, dir, path.join(dir, 'data', 'worktrees', '.reviews')]) {
      await expect(checkouts.remove(target)).rejects.toThrow('not a review checkout');
      await expect(checkouts.create(target, review(), 'main')).rejects.toThrow('not a review');
      expect(await checkouts.exists(target)).toBe(false);
    }
    expect(await present(elsewhere)).toBe(true);
  });

  it('refuses a checkout folder that is a link', async () => {
    const outside = path.join(dir, 'outside');
    await mkdir(outside);
    await mkdir(path.join(dir, 'data', 'worktrees'), { recursive: true });
    await symlink(outside, path.join(dir, 'data', 'worktrees', '.reviews'), LINK_TYPE);
    const slot = checkouts.allocate(TASK_ID);
    await expect(checkouts.create(slot, review(), 'main')).rejects.toThrow('could not be created');
    expect(await readdir(outside)).toEqual([]);
  });

  it('left by a crash is swept at the next start, but not one a run can still use', async () => {
    const root = path.join(dir, 'data', 'worktrees', '.reviews');
    const kept = path.join(root, 't-aaaaaa-00000001');
    for (const name of ['t-aaaaaa-00000001', 't-bbbbbb-00000002'])
      await mkdir(path.join(root, name), { recursive: true });
    const edit = path.join(dir, 'data', 'worktrees', 'agent-bus', TASK_ID);
    await mkdir(edit, { recursive: true });
    const { slot } = await made();
    await expect(checkouts.sweep([kept])).resolves.toBe(1);
    expect((await readdir(root)).sort()).toEqual([path.basename(kept), path.basename(slot)].sort());
    expect(await present(edit)).toBe(true);
    // The next broker process knows none of them.
    await expect(new ReviewCheckouts(path.join(dir, 'data')).sweep([])).resolves.toBe(2);
    await expect(new ReviewCheckouts(path.join(dir, 'none')).sweep([])).resolves.toBe(0);
  });
});

it("this repo's own review rules hold nothing that looks like a token", async () => {
  for (const name of [SKILL, 'AGENTS.md', 'CONTRIBUTING.md', 'SECURITY.md'])
    expect(holdsSecret(await readFile(name, 'utf8'))).toBe(false);
});
