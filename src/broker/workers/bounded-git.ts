import { spawn, type ChildProcess } from 'node:child_process';
import { taskkillInvocation } from './spawn.ts';
import { childEnv } from '../../shared/child-env.ts';

/** How long git and its helpers get to be gone once they have been killed. */
const KILL_WAIT_MS = 5_000;

export class GitTimeoutError extends Error {}

interface GitLimits {
  env: NodeJS.ProcessEnv;
  /** When git must be done, as `Date.now()` counts. */
  deadline: number;
  maxOutput: number;
}

/**
 * Kills git and all it started. Ending only git leaves its
 * `git-remote-https` running on Windows, still writing to the folder. The
 * tree is found through git, so git itself must still be alive here.
 */
function killTree(child: ChildProcess): void {
  const { pid } = child;
  if (pid === undefined) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
    return;
  }
  const { file, args } = taskkillInvocation(pid);
  spawn(file, args, { env: childEnv(), windowsHide: true, stdio: 'ignore' }).on('error', () =>
    child.kill(),
  );
}

/**
 * Runs git and returns what it printed. Past the deadline it kills git's whole
 * process tree and rejects with `GitTimeoutError` once that has ended.
 */
export function boundedGit(args: string[], limits: GitLimits): Promise<string> {
  const left = limits.deadline - Date.now();
  if (left <= 0) return Promise.reject(new GitTimeoutError('git took too long'));
  return new Promise((resolve, reject) => {
    const child = spawn('git', args, {
      env: limits.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
      // A process group of its own, for `killTree`.
      detached: process.platform !== 'win32',
    });
    const output: Buffer[] = [];
    let size = 0;
    let failure: Error | undefined;
    let giveUp: NodeJS.Timeout | undefined;
    const stop = (error: Error) => {
      if (failure) return;
      failure = error;
      killTree(child);
      giveUp = setTimeout(() => reject(error), KILL_WAIT_MS);
    };
    const timer = setTimeout(() => stop(new GitTimeoutError('git took too long')), left);
    const settle = (error: Error | undefined) => {
      clearTimeout(timer);
      clearTimeout(giveUp);
      if (error) reject(error);
      else resolve(Buffer.concat(output).toString('utf8'));
    };
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > limits.maxOutput) stop(new Error('git printed too much'));
      else output.push(chunk);
    });
    child.on('error', (error) => settle(failure ?? error));
    child.on('close', (code) =>
      settle(failure ?? (code === 0 ? undefined : new Error('git failed'))),
    );
  });
}
