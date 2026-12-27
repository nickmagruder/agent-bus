/**
 * Starting a worker CLI (Phase 5 Wave 2, #175, Task 4). A worker runs under
 * `job-spawn.ps1`, which starts it suspended inside a kill-on-close Job
 * Object (D-C), so the whole tree dies with the helper. This file builds the
 * helper's and `taskkill`'s invocations and wraps the helper's process.
 * Nothing calls `spawnInJob` until Task 5.
 */

import { spawn } from 'node:child_process';
import { win32 } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { assertArgvClean, assertWorkerEnvClean, childEnv } from '../../shared/child-env.ts';
import type { WorkerCommand } from '../exe-resolve.ts';

/** Teardown timings: `session/cancel` grace, then how long `killTree` waits. */
export const TEARDOWN = { graceMs: 5_000, killWaitMs: 5_000 } as const;

/**
 * Bypass flags permanently banned from worker invocations (docs/phase-5.md,
 * P5-11). `tests/broker/approval-tier.test.ts` scans all of `src/` and allows
 * these exact literals only in this definition.
 */
export const BANNED_BYPASS_FLAGS = Object.freeze([
  '--yolo',
  '--dangerously-skip-permissions',
  '--allow-all',
  '--auto-approve',
] as const);

const BANNED_BYPASS_PATTERN = new RegExp(`(?:${BANNED_BYPASS_FLAGS.join('|')})\\b`, 'i');

/** Throws if any element of `argv` contains a banned permission-bypass flag. */
export function assertNoBypassFlags(argv: readonly string[]): void {
  for (const arg of argv) {
    const match = BANNED_BYPASS_PATTERN.exec(arg);
    if (match !== null) {
      throw new Error(`worker argv holds banned bypass flag ${match[0].toLowerCase()}`);
    }
  }
}

/**
 * The helper's own failure exits. A worker can exit with these too, so the
 * adapter reads one as a helper failure only before `initialize` answers and
 * when `stderrTail()` has a line starting with `job-spawn:` (PowerShell can
 * write to stderr before the script runs).
 */
export const HELPER_EXIT = { jobSetup: 71, createProcess: 72, assign: 73, resume: 74 } as const;

/** The Job Object helper (Task 4b). */
export const JOB_SPAWN_SCRIPT = fileURLToPath(new URL('./job-spawn.ps1', import.meta.url));

const STDERR_TAIL_BYTES = 2048;

export interface WorkerProcess {
  /** The helper's pid; `taskkill /T` from it reaches the worker's tree. */
  pid: number;
  stdin: Writable;
  stdout: Readable;
  stderrBytes(): number;
  /** The last 2 KB of stderr, for local diagnosis only: never logged or sent. */
  stderrTail(): string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  killTree(): Promise<void>;
}

export interface SpawnOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Values that must not reach the worker's argv, cwd or environment. */
  secrets: readonly string[];
}

export type SpawnWorker = (
  command: Pick<WorkerCommand, 'file' | 'args'>,
  options: SpawnOptions,
) => WorkerProcess;

export interface Invocation {
  file: string;
  args: string[];
  shell: false;
}

/** `%SystemRoot%`, refusing anything but an absolute drive path. */
function systemRootOf(systemRoot = process.env.SystemRoot ?? 'C:\\Windows'): string {
  if (!/^[A-Za-z]:\\/.test(systemRoot)) {
    throw new Error('SystemRoot is not an absolute drive path');
  }
  return systemRoot;
}

/**
 * How to start the helper for `command`. The worker's file, args, cwd and
 * environment names travel as one base64 JSON argument; values never do
 * (the helper copies them from its own environment).
 */
export function helperInvocation(
  command: Pick<WorkerCommand, 'file' | 'args'>,
  options: { cwd: string; env: NodeJS.ProcessEnv },
  systemRoot?: string,
): Invocation {
  assertNoBypassFlags([command.file, ...command.args]);
  const envNames = Object.keys(options.env).filter((name) => options.env[name] !== undefined);
  const spec = { file: command.file, args: [...command.args], cwd: options.cwd, envNames };
  return {
    file: win32.join(
      systemRootOf(systemRoot),
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    ),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      JOB_SPAWN_SCRIPT,
      Buffer.from(JSON.stringify(spec), 'utf8').toString('base64'),
    ],
    shell: false,
  };
}

/** How to kill `pid` and its whole tree. */
export function taskkillInvocation(pid: number, systemRoot?: string): Invocation {
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`not a valid pid: ${pid}`);
  return {
    file: win32.join(systemRootOf(systemRoot), 'System32', 'taskkill.exe'),
    args: ['/PID', String(pid), '/T', '/F'],
    shell: false,
  };
}

/** Starts a worker under the Job Object helper. Windows only. */
export const spawnInJob: SpawnWorker = (command, { cwd, env, secrets }) => {
  if (process.platform !== 'win32') throw new Error('workers run only on Windows');
  // Checked before encoding: inside the base64 argument a secret is invisible.
  assertNoBypassFlags([command.file, ...command.args]);
  assertArgvClean([command.file, ...command.args, cwd, ...Object.keys(env)], secrets);
  assertWorkerEnvClean(env, secrets);
  const helper = helperInvocation(command, { cwd, env });
  const child = spawn(helper.file, helper.args, {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  // A failed start or kill reports here; unhandled, it would crash the broker.
  child.on('error', () => undefined);
  const { pid } = child;
  if (pid === undefined) throw new Error('job-spawn helper did not start');

  let stderrBytes = 0;
  let tail = Buffer.alloc(0);
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    tail = Buffer.concat([tail, chunk.subarray(-STDERR_TAIL_BYTES)]);
    if (tail.length > STDERR_TAIL_BYTES) tail = tail.subarray(tail.length - STDERR_TAIL_BYTES);
  });

  let done = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      done = true;
      resolve({ code, signal });
    });
  });

  const killTree = async (): Promise<void> => {
    if (done) return;
    const taskkill = taskkillInvocation(pid);
    // "Not found" (the tree already gone) is fine, so its result is ignored.
    spawn(taskkill.file, taskkill.args, {
      shell: false,
      env: childEnv(),
      windowsHide: true,
      stdio: 'ignore',
    }).on('error', () => undefined);
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => resolve(true), TEARDOWN.killWaitMs);
    });
    const late = await Promise.race([exited.then(() => false), timedOut]);
    clearTimeout(timer);
    if (late) child.kill();
  };

  return {
    pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderrBytes: () => stderrBytes,
    stderrTail: () => tail.toString('utf8'),
    exited,
    killTree,
  };
};
