/**
 * A test-only `SpawnWorker` over plain `spawn` (`shell: false`), so the
 * adapter tests run on ubuntu. Production has no spawner without the Job
 * Object (`spawnInJob`); this one keeps its checks and its `WorkerProcess`
 * shape, and `killTree` kills the one process it started.
 */
import { spawn } from 'node:child_process';
import type { SpawnWorker } from '../../../src/broker/workers/spawn.ts';
import { assertArgvClean, assertWorkerEnvClean } from '../../../src/shared/child-env.ts';

const STDERR_TAIL_BYTES = 2048;

export const directSpawn: SpawnWorker = (command, { cwd, env, secrets }) => {
  assertArgvClean([command.file, ...command.args, cwd, ...Object.keys(env)], secrets);
  assertWorkerEnvClean(env, secrets);
  const child = spawn(command.file, [...command.args], {
    cwd,
    env,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.on('error', () => undefined);
  const { pid } = child;
  if (pid === undefined) throw new Error('worker did not start');

  let stderrBytes = 0;
  let tail = Buffer.alloc(0);
  child.stderr.on('data', (chunk: Buffer) => {
    stderrBytes += chunk.length;
    tail = Buffer.concat([tail, chunk]).subarray(-STDERR_TAIL_BYTES);
  });
  let done = false;
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => {
      done = true;
      resolve({ code, signal });
    });
  });
  return {
    pid,
    stdin: child.stdin,
    stdout: child.stdout,
    stderrBytes: () => stderrBytes,
    stderrTail: () => tail.toString('utf8'),
    exited,
    killTree: async () => {
      if (!done) child.kill('SIGKILL');
      await exited;
    },
  };
};
