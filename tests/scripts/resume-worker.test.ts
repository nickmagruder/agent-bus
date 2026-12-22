import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  buildResumeCommand,
  resumeWorker,
  runInteractive,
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
