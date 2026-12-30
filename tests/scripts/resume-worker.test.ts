import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildResumeCommand,
  formatTakeoverSummary,
  parsePorcelainStatus,
  parseResumeArgs,
  resumeWorker,
  runInteractive,
  runResumeCli,
  sanitizeTakeoverText,
  USAGE,
  type ResumeCommand,
} from '../../scripts/resume-worker.ts';
import { BusService } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskStore } from '../../src/broker/task-store.ts';
import { WorkerRunStore, type WorkerRunState } from '../../src/broker/workers/run-store.ts';

// #177 Task 9: the local takeover of an ended worker's Claude session.

const CLI_ID = '5e0c1d2a-7b34-4f6e-9a81-c2d3e4f50617';
const EXE = 'C:\\tools\\claude.exe';

let dir: string;
let repo: string;
let store: Store;
let runs: WorkerRunStore;
let taskId: string;
let service: BusService;
const run = vi.fn<(command: ResumeCommand) => Promise<number>>();

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-resume-'));
  repo = path.join(dir, 'example');
  await mkdir(repo);
  // Stays open throughout, as a running broker's does.
  store = new Store(path.join(dir, 'bus.db'));
  runs = new WorkerRunStore(store);
  service = new BusService(store, { kick: () => undefined });
  const creator = service.register({ platform: 'codex', purpose: 'Planning', project: 'example' });
  taskId = new TaskStore(store).insertTask({
    createdBy: creator.session.id,
    title: 'Read the code',
    brief: 'Read it and report.',
    targetSession: null,
    targetPlatform: 'claude',
    targetProject: 'example',
    approvalExpiresAt: new Date(Date.now() + 60 * 60_000),
  }).id;
  run.mockReset().mockResolvedValue(0);
});

afterEach(async () => {
  store.close();
  await rm(dir, { recursive: true, force: true });
});

/** A run of the task moved through `states`, with a CLI session ID unless null. */
function addRun(
  states: WorkerRunState[],
  cliId: string | null = CLI_ID,
  options: { platform?: 'claude' | 'copilot'; repoRoot?: string } = {},
): void {
  const platform = options.platform ?? 'claude';
  const { session } = service.registerWorker({ platform, project: 'example', taskId });
  const made = runs.insert({
    taskId,
    sessionId: session.id,
    platform,
    mode: 'read_only',
    repoRoot: options.repoRoot ?? repo,
  });
  if (cliId !== null) runs.setCliSessionId(made.id, cliId);
  let from: WorkerRunState = 'starting';
  for (const to of states) {
    const patch = to === 'hibernated' ? { hibernateExpiresAt: new Date() } : {};
    if (!runs.move(made.id, from, to, patch)) throw new Error(`move to ${to} failed`);
    from = to;
  }
}

function resume(argv: string[] = [taskId], env: NodeJS.ProcessEnv = {}) {
  return resumeWorker({
    argv,
    env: { AGENT_BUS_DATA_DIR: dir, ...env },
    claudeExe: () => Promise.resolve(EXE),
    run,
  });
}

describe('buildResumeCommand', () => {
  it('strips AGENT_BUS_WORKER_HOOK_SKIP in any case', () => {
    const { env } = buildResumeCommand(
      { repoRoot: repo },
      CLI_ID,
      {
        AGENT_BUS_WORKER_HOOK_SKIP: '1',
        agent_bus_worker_hook_skip: '1',
        Agent_Bus_Worker_Hook_Skip: '1',
        PATH: 'C:\\tools',
      },
      EXE,
    );
    expect(env).toEqual({ PATH: 'C:\\tools' });
  });

  it('uses repo_root and --resume', () => {
    expect(buildResumeCommand({ repoRoot: repo }, CLI_ID, {}, EXE)).toEqual({
      file: EXE,
      args: ['--resume', CLI_ID],
      cwd: repo,
      env: {},
    });
  });
});

describe('resumeWorker', () => {
  const ENDED: WorkerRunState[][] = [['failed'], ['canceled'], ['running', 'completed']];

  it.each(ENDED)('opens a run that ended %s %s', async (...states) => {
    addRun(states);
    run.mockResolvedValue(7);
    expect(await resume([taskId], { AGENT_BUS_WORKER_HOOK_SKIP: '1', KEEP: 'me' })).toEqual({
      output: '',
      exitCode: 7,
    });
    expect(run).toHaveBeenCalledExactlyOnceWith({
      file: EXE,
      args: ['--resume', CLI_ID],
      cwd: repo,
      env: { AGENT_BUS_DATA_DIR: dir, KEEP: 'me' },
    });
  });

  it.each([
    ['starting', []],
    ['running', ['running']],
    ['about to hibernate', ['running', 'hibernating']],
    ['hibernated', ['running', 'hibernating', 'hibernated']],
    ['resuming', ['running', 'hibernating', 'hibernated', 'resuming']],
  ] satisfies [string, WorkerRunState[]][])(
    'refuses a run that is %s without printing a session ID',
    async (word, states) => {
      // An older run of the same task that ended doesn't open instead.
      addRun(['failed'], 'older-session');
      addRun(states);
      const result = await resume();
      expect(result.exitCode).toBe(2);
      expect(result.output).toContain(word);
      expect(result.output).not.toContain(CLI_ID);
      expect(result.output).not.toContain('older-session');
      expect(run).not.toHaveBeenCalled();
    },
  );

  it('tells me to release a hibernated run first', async () => {
    addRun(['running', 'hibernating', 'hibernated']);
    expect((await resume()).output).toContain('Release it');
  });

  it('opens the newest of several ended runs', async () => {
    addRun(['failed'], 'older-session');
    addRun(['failed']);
    await resume();
    expect(run.mock.calls[0]?.[0].args).toEqual(['--resume', CLI_ID]);
  });

  it('refuses a task with no run, and one that does not exist', async () => {
    for (const id of [taskId, taskId === 't-000000' ? 't-000001' : 't-000000']) {
      expect(await resume([id])).toEqual({ output: `${id} has no worker run.`, exitCode: 2 });
    }
  });

  it.each([
    [[]],
    [['']],
    [['t-12345']],
    [['t-ABCDEF']],
    [['w-3f2a1b00']],
    [["t-3f2a1b' OR 1=1"]],
    [['t-3f2a1b\n']],
    [['--resume']],
    [['t-3f2a1b', 'extra']],
  ])("refuses a task ID that isn't one, before the database: %j", async (argv) => {
    // A folder with no database would fail with exit 1 if it were read.
    expect(await resume(argv, { AGENT_BUS_DATA_DIR: path.join(dir, 'none') })).toEqual({
      output: USAGE,
      exitCode: 2,
    });
  });

  it("refuses a review's run, whose temporary checkout is gone (#485)", async () => {
    addRun(['failed']);
    store.db
      .prepare('UPDATE worker_runs SET worktree_path = ? WHERE task_id = ?')
      .run(path.join(dir, 'worktrees', '.reviews', `${taskId}-00000000`), taskId);
    for (const argv of [[taskId], [taskId, '--takeover']]) {
      const { output, exitCode } = await resume(argv);
      expect(exitCode).toBe(2);
      expect(output).toContain('Ask for a new review');
    }
  });

  it('refuses a run that never got a session', async () => {
    addRun(['failed'], null);
    expect(await resume()).toMatchObject({ exitCode: 2 });
    expect(run).not.toHaveBeenCalled();
  });

  it.each(['--dangerously-skip-permissions', '-p', 'two words', ''])(
    'refuses a stored session ID that could pass for an option, unprinted: %j',
    async (id) => {
      addRun(['failed'], id);
      const result = await resume();
      expect(result.exitCode).toBe(2);
      if (id) expect(result.output).not.toContain(id);
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("refuses another platform's run, and one whose repo folder is gone", async () => {
    addRun(['failed'], CLI_ID, { platform: 'copilot' });
    expect(await resume()).toMatchObject({ exitCode: 2 });
    addRun(['failed'], CLI_ID, { repoRoot: path.join(dir, 'gone') });
    const gone = await resume();
    expect(gone).toMatchObject({ exitCode: 2 });
    expect(gone.output).toContain('gone');
    expect(run).not.toHaveBeenCalled();
  });

  it("fails without creating a database when there isn't one", async () => {
    const none = path.join(dir, 'none');
    const result = await resume([taskId], { AGENT_BUS_DATA_DIR: none });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain("doesn't exist");
    await expect(rm(none, { recursive: true })).rejects.toThrow();
  });

  it('keeps the session ID out of a failure to start', async () => {
    addRun(['failed']);
    run.mockRejectedValue(new Error(`spawn failed: ${CLI_ID} ${CLI_ID.toUpperCase()}`));
    const result = await resume();
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('spawn failed: [cli session] [cli session]');
    expect(result.output.toLowerCase()).not.toContain(CLI_ID.toLowerCase());
  });

  it('says so when claude.exe is not usable', async () => {
    addRun(['failed']);
    const result = await resumeWorker({
      argv: [taskId],
      env: { AGENT_BUS_DATA_DIR: dir, AGENT_BUS_CLAUDE_EXE: '' },
      run,
    });
    expect(result.exitCode).toBe(1);
    expect(result.output).toContain('AGENT_BUS_CLAUDE_EXE');
    expect(result.output).not.toContain(CLI_ID);
    expect(run).not.toHaveBeenCalled();
  });
});

describe('runInteractive', () => {
  const command = (file: string, args: string[]): ResumeCommand => ({
    file,
    args,
    cwd: repo,
    env: { ...process.env },
  });

  it("starts the file without a shell and returns the child's exit code", async () => {
    // A shell would split or expand these; the child checks it got them whole.
    const script = "process.exit(process.argv[1] === 'a b & c' ? 7 : 1)";
    expect(await runInteractive(command(process.execPath, ['-e', script, 'a b & c']))).toBe(7);
    expect(process.listenerCount('SIGINT')).toBe(0);
  });

  it('rejects without the arguments when the file cannot start', async () => {
    const error = await runInteractive(command(path.join(dir, 'none.exe'), [CLI_ID])).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe('could not start Claude (ENOENT)');
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(CLI_ID);
  });
});

describe('a read-only store', () => {
  it('reads beside an open broker and refuses writes', () => {
    addRun(['failed']);
    const reader = new Store(path.join(dir, 'bus.db'), { readOnly: true });
    try {
      expect(new WorkerRunStore(reader).forTask(taskId)).toHaveLength(1);
      expect(() => reader.appendEvent({ kind: 'test' })).toThrow(/readonly/);
    } finally {
      reader.close();
    }
  });

  it('refuses a database at another schema version, and leaves it so', () => {
    const file = path.join(dir, 'old.db');
    const old = new Store(file);
    const current = old.schemaVersion;
    old.db.exec(`PRAGMA user_version = ${current - 1}`);
    expect(() => new Store(file, { readOnly: true })).toThrow(/doesn't match this checkout/);
    expect(old.schemaVersion).toBe(current - 1);
    old.close();
  });
});

// #179 Part 4: Wave 3 T14-safe worktree takeover inspection & automatic detection.

const execFileAsync = promisify(execFile);

async function gitIn(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    windowsHide: true,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test',
      GIT_COMMITTER_EMAIL: 'test@example.com',
    },
  });
  return stdout.trim();
}

// Built once and copied for each test: starting git is the slow part here.
let templateRepo: string;
beforeAll(async () => {
  templateRepo = await mkdtemp(path.join(tmpdir(), 'agent-bus-resume-template-'));
  await gitIn(templateRepo, 'init', '-b', 'main');
  await writeFile(path.join(templateRepo, 'README.md'), 'hello\n', 'utf8');
  await gitIn(templateRepo, 'add', 'README.md');
  await gitIn(templateRepo, 'commit', '-m', 'init');
}, 30_000);
afterAll(() => rm(templateRepo, { recursive: true, force: true }));

async function initRepoWithWorktree(
  options: { project?: string; branch?: string; id?: string; withRemote?: boolean } = {},
): Promise<{ worktreePath: string; branch: string; originDir?: string }> {
  const project = options.project ?? 'example';
  const id = options.id ?? taskId;
  const branch = options.branch ?? `worker/${id}`;
  await cp(templateRepo, repo, { recursive: true });

  let originDir: string | undefined;
  if (options.withRemote) {
    originDir = path.join(dir, 'origin.git');
    await mkdir(originDir);
    await gitIn(originDir, 'init', '--bare', '-b', 'main');
    await gitIn(repo, 'remote', 'add', 'origin', originDir);
    await gitIn(repo, 'push', '-u', 'origin', 'main');
  }

  const worktreePath = path.join(dir, 'worktrees', project, id);
  await mkdir(path.dirname(worktreePath), { recursive: true });
  await gitIn(repo, 'worktree', 'add', '-b', branch, worktreePath, 'main');
  return {
    worktreePath: await realpath(worktreePath),
    branch,
    ...(originDir ? { originDir } : {}),
  };
}

function setWorktreePath(value: string | null): void {
  // Only an edit run has a worktree to take over.
  store.db
    .prepare("UPDATE worker_runs SET worktree_path = ?, mode = 'workspace_edit' WHERE task_id = ?")
    .run(value, taskId);
}

describe('parseResumeArgs', () => {
  it.each([
    [['t-3f2a1b'], { takeover: false, taskId: 't-3f2a1b' }],
    [['--takeover', 't-3f2a1b'], { takeover: true, taskId: 't-3f2a1b' }],
    [['t-3f2a1b', '--takeover'], { takeover: true, taskId: 't-3f2a1b' }],
  ])('parses valid argv %j', (argv, expected) => {
    expect(parseResumeArgs(argv)).toEqual(expected);
  });

  it.each([
    [[]],
    [['--takeover']],
    [['--takeover', '--takeover', 't-3f2a1b']],
    [['--unknown', 't-3f2a1b']],
    [['--takeover', '../t-3f2a1b']],
    [['--takeover', 't-3f2a1b/../../etc']],
    [['--takeover', 't-3f2a1b', 'extra']],
  ])('rejects invalid argv %j', (argv) => {
    expect(parseResumeArgs(argv)).toBeUndefined();
  });
});

describe('parsePorcelainStatus and sanitizeTakeoverText', () => {
  it('counts staged, unstaged, untracked, and renames accurately', () => {
    const raw = [
      'M  staged.ts',
      ' M unstaged.ts',
      'MM both.ts',
      'R  new name.ts',
      'old name.ts',
      '?? untracked file.txt',
      '?? node_modules',
      '',
    ].join('\0');
    const summary = parsePorcelainStatus(raw, { skipNodeModulesSymlink: true });
    expect(summary).toEqual({
      staged: 3,
      unstaged: 2,
      untracked: 1,
      isDirty: true,
      totalFiles: 5,
      files: [
        'M  staged.ts',
        ' M unstaged.ts',
        'MM both.ts',
        'R  new name.ts',
        '?? untracked file.txt',
      ],
    });
  });

  it('redacts secrets, session keys, Bearer tokens, cliSessionId, and control chars', () => {
    const fakeKey = `abk_${'k'.repeat(24)}`;
    const fakeToken = `sk-ant-${'a'.repeat(24)}`;
    expect(sanitizeTakeoverText(`id=${CLI_ID}\r\n\u001b[31m`, CLI_ID)).toEqual({
      text: 'id=[cli session][31m',
      redacted: true,
    });
    expect(sanitizeTakeoverText(`key=${fakeKey}`).text).toBe('key=abk_[hidden]');
    expect(sanitizeTakeoverText('Authorization: Bearer secret-value').text).toBe(
      'Authorization: Bearer [hidden]',
    );
    expect(sanitizeTakeoverText(fakeToken)).toEqual({ text: '[redacted]', redacted: true });
  });

  it('omits a redacted branch from the suggested git push command', () => {
    const fakeGhToken = `ghp_${'A'.repeat(36)}`;
    const text = formatTakeoverSummary('t-3f2a1b', {
      worktreePath: path.join(dir, 'worktrees', 'example', `wt-${fakeGhToken}`),
      branch: fakeGhToken,
      detached: false,
      status: {
        staged: 0,
        unstaged: 0,
        untracked: 12,
        isDirty: true,
        files: Array.from({ length: 10 }, (_, i) => `?? f${i}.txt`),
        totalFiles: 12,
      },
    });
    expect(text).toContain('Branch:   [redacted]');
    expect(text).toContain('cd <worktree-path>');
    expect(text).toContain('... and 2 more');
    expect(text).toContain('git push -u origin -- HEAD:<your-branch>');
    expect(text).not.toContain(fakeGhToken.slice(0, 14));
  });
});

// These tests run real git, which takes about twice as long while the full suite
// runs on Windows (#461). A test that times out also leaves git holding its temp
// folder (EBUSY).
describe('Wave 3 worktree takeover', { timeout: 30_000 }, () => {
  it('inspects a clean worktree with --takeover without launching Claude', async () => {
    const { worktreePath, branch } = await initRepoWithWorktree();
    addRun(['failed']);
    const result = await resume(['--takeover', taskId]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(`Worktree: ${worktreePath}`);
    expect(result.output).toContain(`Branch:   ${branch}`);
    expect(result.output).toContain('Status:   clean');
    expect(result.output).toContain('git diff');
    expect(result.output).toContain('git push -u origin');
    expect(result.output).toContain('gh pr create');
    expect(result.output).not.toContain(CLI_ID);
    expect(run).not.toHaveBeenCalled();
  });

  it('reports dirty changes and never pushes or mutates git remotes', async () => {
    const { worktreePath, branch, originDir } = await initRepoWithWorktree({ withRemote: true });
    if (!originDir) throw new Error('expected originDir');
    await writeFile(path.join(worktreePath, 'README.md'), 'changed\n', 'utf8');
    await writeFile(path.join(worktreePath, 'staged.ts'), 'export const a = 1;\n', 'utf8');
    await gitIn(worktreePath, 'add', 'staged.ts');
    await writeFile(path.join(worktreePath, 'note with spaces.txt'), 'hi\n', 'utf8');

    const beforeRefs = await gitIn(originDir, 'for-each-ref');
    const beforeRemotes = await gitIn(worktreePath, 'remote', '-v');
    const result = await resume(['--takeover', taskId]);
    const afterRefs = await gitIn(originDir, 'for-each-ref');
    const afterRemotes = await gitIn(worktreePath, 'remote', '-v');

    expect(result.exitCode).toBe(0);
    expect(result.output).toContain(`Branch:   ${branch}`);
    expect(result.output).toContain('Status:   dirty (1 staged, 1 unstaged, 1 untracked)');
    expect(result.output).toContain('A  staged.ts');
    expect(result.output).toContain(' M README.md');
    expect(result.output).toContain('?? note with spaces.txt');
    expect(afterRefs).toBe(beforeRefs);
    expect(afterRemotes).toBe(beforeRemotes);
    expect(run).not.toHaveBeenCalled();
  });

  it('reports detached HEAD safely', async () => {
    const { worktreePath } = await initRepoWithWorktree();
    await gitIn(worktreePath, 'checkout', '--detach', 'HEAD');
    const result = await resume([taskId, '--takeover']);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Branch:   detached (');
    expect(result.output).toContain('git push -u origin -- HEAD:<your-branch>');
  });

  it('automatically detects a dirty worktree and launches Claude in worktreePath', async () => {
    const { worktreePath } = await initRepoWithWorktree();
    await writeFile(path.join(worktreePath, 'dirty.txt'), 'wip\n', 'utf8');
    addRun(['running', 'completed']);
    const onTakeoverSummary = vi.fn<(summary: string) => void>();
    const result = await resumeWorker({
      argv: [taskId],
      env: { AGENT_BUS_DATA_DIR: dir, AGENT_BUS_WORKER_HOOK_SKIP: '1' },
      claudeExe: () => Promise.resolve(EXE),
      run,
      onTakeoverSummary,
    });
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Status:   dirty (0 staged, 0 unstaged, 1 untracked)');
    expect(result.output).toContain('?? dirty.txt');
    expect(onTakeoverSummary).toHaveBeenCalledExactlyOnceWith(result.output);
    expect(run).toHaveBeenCalledExactlyOnceWith({
      file: EXE,
      args: ['--resume', CLI_ID],
      cwd: worktreePath,
      env: { AGENT_BUS_DATA_DIR: dir },
    });
  });

  it('keeps Wave 2 repoRoot cwd when only a clean unrecorded worktree exists', async () => {
    await initRepoWithWorktree();
    addRun(['failed']);
    const result = await resume([taskId]);
    expect(result).toEqual({ output: '', exitCode: 0 });
    expect(run.mock.calls[0]?.[0].cwd).toBe(repo);
  });

  it('warns on non-ended runs in --takeover mode without leaking cliSessionId', async () => {
    await initRepoWithWorktree();
    addRun(['running', 'hibernating', 'hibernated']);
    const result = await resume(['--takeover', taskId]);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('Warning:  worker run hibernated — hibernated,');
    expect(result.output).not.toContain(CLI_ID);
    expect(run).not.toHaveBeenCalled();
  });

  it('never leaks raw untrusted prompt text or secrets from DB or filenames', async () => {
    const secretPrompt = 'UNTRUSTED_PROMPT_CANARY_do_not_print';
    const briefKey = `abk_${'b'.repeat(24)}`;
    const fileKey = `abk_${'f'.repeat(24)}`;
    const creator = service.register({ platform: 'codex', purpose: 'Check', project: 'example' });
    const secretTask = new TaskStore(store).insertTask({
      createdBy: creator.session.id,
      title: secretPrompt,
      brief: `${secretPrompt} ${briefKey}`,
      targetSession: null,
      targetPlatform: 'claude',
      targetProject: 'example',
      approvalExpiresAt: new Date(Date.now() + 60_000),
    }).id;
    const { worktreePath } = await initRepoWithWorktree({ id: secretTask });
    await writeFile(path.join(worktreePath, `${fileKey}.txt`), 'secret file name\n', 'utf8');
    const result = await resume(['--takeover', secretTask]);
    expect(result.exitCode).toBe(0);
    expect(result.output).not.toContain(secretPrompt);
    expect(result.output).not.toContain(fileKey.slice(0, 14));
    expect(result.output).toContain('abk_[hidden]');
  });

  it('fails closed when run.worktree_path escapes AGENT_BUS_DATA_DIR/worktrees/', async () => {
    await mkdir(path.join(dir, 'worktrees'), { recursive: true });
    const evilSibling = path.join(dir, 'worktrees-evil', 'example', taskId);
    await mkdir(evilSibling, { recursive: true });
    addRun(['failed']);
    setWorktreePath(evilSibling);

    const takeover = await resume(['--takeover', taskId]);
    expect(takeover.exitCode).toBe(2);
    expect(takeover.output).toContain('escapes');

    const normal = await resume([taskId]);
    expect(normal.exitCode).toBe(2);
    expect(run).not.toHaveBeenCalled();
  });

  it('fails closed on symlink or junction escapes under worktrees/', async () => {
    const outside = path.join(dir, 'outside-target');
    await mkdir(outside);
    const projectDir = path.join(dir, 'worktrees', 'example');
    await mkdir(projectDir, { recursive: true });
    const linkPath = path.join(projectDir, taskId);
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(outside, linkPath, linkType);

    const result = await resume(['--takeover', taskId]);
    expect(result.exitCode).toBe(2);
    expect(result.output).toContain('real directory');
    expect(run).not.toHaveBeenCalled();
  });

  it('fails closed when no worktree exists, when ambiguous, or when not a git repo', async () => {
    expect((await resume(['--takeover', taskId])).exitCode).toBe(2);

    const stray = path.join(dir, 'worktrees', 'example', taskId);
    await mkdir(stray, { recursive: true });
    const notGit = await resume(['--takeover', taskId]);
    expect(notGit.exitCode).toBe(2);
    expect(notGit.output).toContain('not a git worktree');

    const second = path.join(dir, 'worktrees', 'other', taskId);
    await mkdir(second, { recursive: true });
    const ambiguous = await resume(['--takeover', taskId]);
    expect(ambiguous.exitCode).toBe(2);
    expect(ambiguous.output).toContain('Multiple worktrees');
  });

  it('rejects repo_root overlap directly and through a symlink or junction', async () => {
    const { worktreePath } = await initRepoWithWorktree();
    addRun(['failed'], CLI_ID, { repoRoot: worktreePath });
    expect((await resume(['--takeover', taskId])).output).toContain('overlaps');
    expect((await resume([taskId])).exitCode).toBe(2);

    const linkRoot = path.join(dir, 'repo-link');
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    await symlink(path.dirname(worktreePath), linkRoot, linkType);
    addRun(['failed'], CLI_ID, { repoRoot: linkRoot });
    expect((await resume(['--takeover', taskId])).output).toContain('overlaps');
    expect((await resume([taskId])).exitCode).toBe(2);
    expect(run).not.toHaveBeenCalled();
  });

  it('rejects relative AGENT_BUS_DATA_DIR, traversal in worktree_path, and symlinked parents', async () => {
    expect((await resume(['--takeover', taskId], { AGENT_BUS_DATA_DIR: 'rel/dir' })).exitCode).toBe(
      2,
    );
    expect((await resume([taskId], { AGENT_BUS_DATA_DIR: 'rel/dir' })).exitCode).toBe(2);
    const { worktreePath } = await initRepoWithWorktree();
    addRun(['failed']);
    setWorktreePath(
      `${path.join(dir, 'worktrees', 'example')}${path.sep}..${path.sep}example${path.sep}${taskId}`,
    );
    expect((await resume([taskId])).exitCode).toBe(2);

    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    const alt = path.join(dir, 'alt-data');
    await mkdir(alt);
    await symlink(path.join(dir, 'worktrees'), path.join(alt, 'worktrees'), linkType);
    expect((await resume(['--takeover', taskId], { AGENT_BUS_DATA_DIR: alt })).output).toContain(
      'real directory',
    );
    setWorktreePath(null);
    const projLink = path.join(dir, 'worktrees', 'linked-proj');
    await symlink(path.dirname(worktreePath), projLink, linkType);
    expect((await resume(['--takeover', taskId])).output).toContain('real directory');
  });

  it('handles clean explicit worktree_path, no bus.db, GIT_* overrides, and top-level mismatch', async () => {
    const { worktreePath, branch } = await initRepoWithWorktree();
    addRun(['failed']);
    setWorktreePath(worktreePath);
    const normal = await resume([taskId]);
    expect(normal.exitCode).toBe(0);
    expect(run.mock.calls[0]?.[0].cwd).toBe(worktreePath);
    expect(normal.output).toContain('Status:   clean');

    const envRes = await resume(['--takeover', taskId], { GIT_DIR: repo, GIT_WORK_TREE: repo });
    expect(envRes.exitCode).toBe(0);
    expect(envRes.output).toContain(`Branch:   ${branch}`);

    const noDb = path.join(dir, 'no-db');
    const wt = path.join(noDb, 'worktrees', 'example', taskId);
    await mkdir(wt, { recursive: true });
    await gitIn(wt, 'init', '-b', 'main');
    expect((await resume(['--takeover', taskId], { AGENT_BUS_DATA_DIR: noDb })).exitCode).toBe(0);

    await mkdir(path.join(noDb, 'worktrees', 'other'), { recursive: true });
    await gitIn(path.join(noDb, 'worktrees', 'other'), 'init', '-b', 'main');
    await mkdir(path.join(noDb, 'worktrees', 'other', taskId));
    await rm(wt, { recursive: true, force: true });
    expect((await resume(['--takeover', taskId], { AGENT_BUS_DATA_DIR: noDb })).output).toContain(
      'does not match',
    );
  });

  it('prints spawn errors after the takeover summary without duplicating non-zero exits', async () => {
    const { worktreePath } = await initRepoWithWorktree();
    await writeFile(path.join(worktreePath, 'dirty.txt'), 'wip\n', 'utf8');
    addRun(['failed']);
    const out: string[] = [];
    const err: string[] = [];
    const io = { stdout: (t: string) => out.push(t), stderr: (t: string) => err.push(t) };

    run.mockRejectedValueOnce(new Error('could not start Claude (ENOENT)'));
    const failCode = await runResumeCli(
      {
        argv: [taskId],
        env: { AGENT_BUS_DATA_DIR: dir },
        claudeExe: () => Promise.resolve(EXE),
        run,
      },
      io,
    );
    expect(failCode).toBe(1);
    expect(out.join('')).toContain('Takeover summary');
    expect(err.join('')).toContain('ENOENT');

    out.length = 0;
    err.length = 0;
    run.mockResolvedValueOnce(7);
    const exitCode = await runResumeCli(
      {
        argv: [taskId],
        env: { AGENT_BUS_DATA_DIR: dir },
        claudeExe: () => Promise.resolve(EXE),
        run,
      },
      io,
    );
    expect(exitCode).toBe(7);
    expect(out).toHaveLength(1);
    expect(err).toEqual([]);
  });
});
