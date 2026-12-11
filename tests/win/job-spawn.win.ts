/**
 * The Job Object helper on real Windows (#175, Task 4b). Run with
 * `npm run test:win`; not part of `npm run check` or CI (ubuntu). Every
 * worker gets the stripped worker environment, which is also what the
 * helper itself runs with.
 */
import { execFileSync, spawn, type StdioOptions } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { WorkerCommand } from '../../src/broker/exe-resolve.ts';
import {
  HELPER_EXIT,
  helperInvocation,
  spawnInJob,
  TEARDOWN,
  type Invocation,
  type WorkerProcess,
} from '../../src/broker/workers/spawn.ts';
import { workerEnv } from '../../src/shared/child-env.ts';

const ROOT = fileURLToPath(new URL('../..', import.meta.url));
const FAKE_ACP = fileURLToPath(new URL('../fixtures/fake-acp-server.ts', import.meta.url));
const DUMP = fileURLToPath(new URL('../fixtures/dump-argv-env.ts', import.meta.url));
const TREE = fileURLToPath(new URL('../fixtures/tree-child.ts', import.meta.url));
const HANDLES = fileURLToPath(new URL('../fixtures/inherited-handles.ps1', import.meta.url));
const POWERSHELL = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

const command = (file: string, args: readonly string[]): WorkerCommand => ({
  platform: 'claude',
  file,
  args,
  extraEnv: {},
  verified: true,
});

/** A Node worker running `fixture` with `args`. */
const node = (fixture: string, args: readonly string[]): WorkerCommand =>
  command(process.execPath, [fixture, ...args]);

/** Every process `tree-child.ts` reports. */
const TREE_ROLES = [
  'child',
  'detachedGrandchild',
  'detachedGreatGrandchild',
  'greatGrandchild',
  'worker',
];

/** Whether `pid` still runs: `process.kill(pid, 0)` throws `ESRCH` once it's gone. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ESRCH') return false;
    throw error;
  }
}

/**
 * The roles in `pids` still running after up to `withinMs`. Their PIDs go to
 * `leftRunning`, so `afterEach` ends them once the failed test is reported.
 */
async function survivors(pids: Record<string, number>, withinMs: number): Promise<string[]> {
  const deadline = Date.now() + withinMs;
  for (;;) {
    // -1 never names a process, so a missing role can't look alive.
    const left = Object.keys(pids).filter((role) => alive(pids[role] ?? -1));
    if (left.length === 0 || Date.now() > deadline) {
      leftRunning.push(...left.map((role) => pids[role] ?? -1));
      return left.sort();
    }
    await sleep(100);
  }
}

/** Everything a stream writes, as text, once it ends. */
function collect(stream: NodeJS.ReadableStream): () => string {
  const chunks: Buffer[] = [];
  stream.on('data', (chunk: Buffer) => chunks.push(chunk));
  return () => Buffer.concat(chunks).toString('utf8');
}

let dir: string;
let env: NodeJS.ProcessEnv;
let running: WorkerProcess[];
/** The tree-child PIDs a failed check just reported running, killed after the test. */
let leftRunning: number[];

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'job-spawn-'));
  // Exactly what a worker gets, and so what the helper runs with (#212 review).
  env = workerEnv('claude');
  running = [];
  leftRunning = [];
});

afterEach(async () => {
  // Only PIDs seen alive moments ago, before killTree's wait gives a PID time to be reused.
  for (const pid of leftRunning.filter(alive)) process.kill(pid);
  await Promise.all(running.map((worker) => worker.killTree()));
  rmSync(dir, { recursive: true, force: true });
});

function start(cmd: WorkerCommand): WorkerProcess {
  const worker = spawnInJob(cmd, { cwd: ROOT, env, secrets: [] });
  running.push(worker);
  return worker;
}

describe('job-spawn.ps1', () => {
  it('stdio passes straight through', async () => {
    const worker = start(node(FAKE_ACP, ['echo']));
    const stdout = collect(worker.stdout);
    const send = (message: object): void => {
      worker.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
    };
    // Written while PowerShell is still starting and compiling the helper.
    send({ id: 0, method: 'initialize', params: { protocolVersion: 1 } });
    const expected: object[] = [{ jsonrpc: '2.0', id: 0, result: { protocolVersion: 1 } }];
    for (let id = 1; id <= 4; id += 1) {
      await sleep(750);
      send({ id, method: 'echo', params: { n: id } });
      expected.push({ jsonrpc: '2.0', id, result: { n: id } });
    }
    await sleep(500);
    worker.stdin.end();

    expect((await worker.exited).code).toBe(0);
    // Zero bytes beyond the worker's answers: PowerShell wrote nothing to stdout.
    expect(stdout()).toBe(expected.map((line) => `${JSON.stringify(line)}\n`).join(''));
  });

  it('argv round-trips', async () => {
    const out = join(dir, 'dump.json');
    const args = [
      'plain',
      'has space',
      'a"quote',
      '"',
      'back\\slash',
      'trailing\\',
      'trailing space\\',
      '\\\\server\\share\\',
      'quote\\"after backslash',
      '',
      'tab\there',
    ];
    const worker = start(node(DUMP, [out, ...args]));

    expect((await worker.exited).code).toBe(0);
    expect((JSON.parse(readFileSync(out, 'utf8')) as { args: string[] }).args).toEqual(args);
  });

  it('environment passes exactly', async () => {
    const out = join(dir, 'dump.json');
    const worker = start(node(DUMP, [out]));

    expect((await worker.exited).code).toBe(0);
    const { envNames } = JSON.parse(readFileSync(out, 'utf8')) as { envNames: string[] };
    // No PSModulePath or anything else PowerShell adds to its own environment.
    expect([...envNames].sort()).toEqual(Object.keys(env).sort());
  });

  it('no stray handles', async () => {
    interface Probe {
      std: number[];
      inheritable: { value: number; type: string }[];
    }
    const stray = (out: string): string[] => {
      const probe = JSON.parse(readFileSync(out, 'utf8')) as Probe;
      return probe.inheritable
        .filter(({ value }) => !probe.std.includes(value))
        .map(({ type }) => type)
        .sort();
    };
    // Its own program: PowerShell makes inheritable handles of its own.
    const probe = join(dir, 'inherited-handles.exe');
    execFileSync(POWERSHELL, ['-NoProfile', '-NonInteractive', '-File', HANDLES, probe], {
      env,
      windowsHide: true,
    });
    const SIX: StdioOptions = ['pipe', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe'];
    /** The probe's stray handle types, started by `run` with three extra pipes. */
    const withExtraPipes = async (name: string, run: (out: string) => Invocation) => {
      const out = join(dir, name);
      const { file, args, shell } = run(out);
      const child = spawn(file, args, { cwd: ROOT, env, shell, windowsHide: true, stdio: SIX });
      expect(await new Promise((resolve) => child.once('exit', resolve))).toBe(0);
      return stray(out);
    };

    const plainOut = join(dir, 'plain.json');
    const worker = start(command(probe, [plainOut]));
    expect((await worker.exited).code).toBe(0);
    const plain = stray(plainOut);
    // Only what the .NET runtime marks inheritable itself (measured): never a
    // process, thread, job or section, nor a pipe of the helper's.
    expect(plain).toEqual(['Event', 'File']);

    // The helper holds three more inheritable pipes, and none reaches the worker...
    const helped = await withExtraPipes('helped.json', (out) =>
      helperInvocation(command(probe, [out]), { cwd: ROOT, env }),
    );
    expect(helped).toEqual(plain);
    // ...while the probe does see them, and more, when Node starts it directly.
    const direct = await withExtraPipes('direct.json', (out) => ({
      file: probe,
      args: [out],
      shell: false,
    }));
    expect(direct.length).toBeGreaterThanOrEqual(plain.length + 3);
  });

  /** Starts `tree-child.ts` and waits until it has written every PID. */
  async function startTree(mode: 'wait' | 'exit') {
    const out = join(dir, 'tree.json');
    const worker = start(node(TREE, ['worker', out, mode]));
    const deadline = Date.now() + 30_000;
    while (!existsSync(out)) {
      if (Date.now() > deadline) throw new Error('tree-child never wrote its PIDs');
      await sleep(50);
    }
    const pids = JSON.parse(readFileSync(out, 'utf8')) as Record<string, number>;
    expect(Object.keys(pids).sort()).toEqual(TREE_ROLES);
    // The tree is complete before anything is torn down (an `exit` worker waits for
    // its stdin to end, so nothing has gone yet).
    expect(TREE_ROLES.filter((role) => !alive(pids[role] ?? -1))).toEqual([]);
    return { worker, pids };
  }

  it('killTree removes the whole tree', async () => {
    const { worker, pids } = await startTree('wait');

    const started = Date.now();
    await worker.killTree();
    expect(await survivors(pids, TEARDOWN.killWaitMs)).toEqual([]);
    expect(Date.now() - started).toBeLessThan(TEARDOWN.killWaitMs * 2);
  });

  it('orphans die when the worker exits', async () => {
    const { worker, pids } = await startTree('exit');
    worker.stdin.end();

    expect((await worker.exited).code).toBe(0);
    // The detached processes outlive the worker but not the job, closed with the helper.
    expect(await survivors(pids, TEARDOWN.killWaitMs)).toEqual([]);
  });

  it('the helper dying kills the tree', async () => {
    const { worker, pids } = await startTree('wait');

    // No taskkill: only the job's handle closing with the helper can do this.
    process.kill(worker.pid);
    await worker.exited;
    expect(await survivors(pids, TEARDOWN.killWaitMs)).toEqual([]);
  });

  /** Runs the helper by hand with `args` in place of its spec argument. */
  async function runHelper(cmd: WorkerCommand, args: (spec: string) => string[]) {
    const helper = helperInvocation(cmd, { cwd: ROOT, env });
    const spec = helper.args.at(-1) ?? '';
    const child = spawn(helper.file, [...helper.args.slice(0, -1), ...args(spec)], {
      cwd: ROOT,
      env,
      shell: helper.shell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    const code = await new Promise((resolve) => child.once('exit', resolve));
    return { code, stdout: stdout(), stderr: stderr() };
  }

  it('a failed assignment fails closed', async () => {
    const marker = join(dir, 'dump.json');
    // The test-only switch: skip AssignProcessToJobObject and take its error path.
    const run = await runHelper(node(DUMP, [marker]), (spec) => ['-FailAssignForTest', spec]);

    expect(run.code).toBe(HELPER_EXIT.assign);
    expect(run.stderr).toMatch(/^job-spawn: AssignProcessToJobObject failed/);
    expect(run.stdout).toBe('');
    // The suspended worker was terminated before it ran a single line.
    await sleep(1_000);
    expect(existsSync(marker)).toBe(false);
  });

  it('a spec that does not decode exits 71', async () => {
    const run = await runHelper(node(DUMP, [join(dir, 'dump.json')]), () => ['not-base64!']);

    expect(run.code).toBe(HELPER_EXIT.jobSetup);
    expect(run.stderr).toMatch(/^job-spawn: spec failed/);
    expect(run.stdout).toBe('');
  });

  it('a worker that cannot start exits 72', async () => {
    const run = await runHelper(command(join(dir, 'missing.exe'), []), (spec) => [spec]);

    expect(run.code).toBe(HELPER_EXIT.createProcess);
    expect(run.stderr).toMatch(/^job-spawn: CreateProcess failed 2\b/);
    expect(run.stdout).toBe('');
  });
});
