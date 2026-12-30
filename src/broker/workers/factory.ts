import { workerEnv } from '../../shared/child-env.ts';
import type { Platform, WorkerPlatform } from '../../shared/platform.ts';
import {
  COMMAND_FAILURES,
  type CommandFailure,
  resolveWorkerCommand,
  UnverifiedPlatformError,
  type WorkerCommand,
  WorkerCommandError,
} from '../exe-resolve.ts';
import { AcpWorkerAdapter } from './acp-adapter.ts';
import {
  assertNoManagedPolicy,
  ManagedPolicyError,
  readManagedPolicy,
  type ReadManagedPolicy,
} from './managed-policy.ts';
import { PROFILES } from './profiles.ts';
import type { SpawnWorker } from './spawn.ts';
import type { CliWorkerAdapter } from './types.ts';

export type AdapterFactory = (platform: WorkerPlatform) => Promise<CliWorkerAdapter>;

interface WorkerDeps {
  resolve?: typeof resolveWorkerCommand;
  from?: NodeJS.ProcessEnv;
  readPolicy?: ReadManagedPolicy;
}

/**
 * Eligibility for worker admission and construction. Unknown names fail closed.
 * Use the positive result to narrow the platform. A false result can also
 * mean the platform belongs to WorkerPlatform but its profile is unverified.
 */
export function isVerifiedWorker(platform: Platform): platform is WorkerPlatform {
  return (
    Object.hasOwn(PROFILES, platform) && PROFILES[platform as WorkerPlatform].verified === true
  );
}

/** The worker executable or adapter could not be resolved into a launchable command. */
export class WorkerExecutableError extends Error {
  /** The cause, safe for events and logs; undefined when it isn't a known one. */
  readonly code: CommandFailure | undefined;

  constructor(message = 'worker executable unavailable', code?: CommandFailure) {
    super(message);
    this.name = 'WorkerExecutableError';
    this.code = code;
  }
}

/**
 * Both checks refuse an unverified platform before resolving anything
 * (#174) and build the same stripped worker environment (D-F).
 */
async function workerLaunch(platform: WorkerPlatform, deps: WorkerDeps) {
  if (!isVerifiedWorker(platform)) throw new UnverifiedPlatformError(platform);
  const resolve = deps.resolve ?? resolveWorkerCommand;
  let command: WorkerCommand;
  try {
    command = await resolve(platform, deps.from === undefined ? {} : { env: deps.from });
  } catch (error) {
    if (error instanceof UnverifiedPlatformError) throw error;
    // The resolver's own message may name local paths, so only its code is kept.
    const code = error instanceof WorkerCommandError ? error.code : undefined;
    const why = code === undefined ? 'worker resolution failed' : COMMAND_FAILURES[code];
    throw new WorkerExecutableError(`worker executable unavailable: ${why}`, code);
  }
  if (!command.verified || command.platform !== platform) {
    throw new UnverifiedPlatformError(platform);
  }
  const env = workerEnv(platform, { from: deps.from, extra: command.extraEnv });
  return { command, env };
}

async function checkPolicy(
  command: WorkerCommand,
  env: NodeJS.ProcessEnv,
  deps: WorkerDeps,
): Promise<void> {
  try {
    assertNoManagedPolicy(await (deps.readPolicy ?? readManagedPolicy)(command, env));
  } catch (error) {
    if (error instanceof ManagedPolicyError) throw error;
    throw new ManagedPolicyError(
      'unreadable',
      'managed policy could not be read: the reader failed',
      'reader_failed',
    );
  }
}

/** The click-time check uses the same command, env and policy reader as the start backstop. */
export async function checkWorkerPolicy(
  platform: WorkerPlatform,
  deps: WorkerDeps = {},
): Promise<void> {
  if (platform !== 'claude') return;
  const { command, env } = await workerLaunch(platform, deps);
  await checkPolicy(command, env, deps);
}

/** The sole production constructor for a worker adapter. */
export async function createWorkerAdapter(
  platform: WorkerPlatform,
  deps: WorkerDeps & { spawn: SpawnWorker },
): Promise<CliWorkerAdapter> {
  const { command, env } = await workerLaunch(platform, deps);
  // A Claude managed policy overrides the worker's env and lockdown (#225,
  // #230): read it as the adapter will, with the worker's env, before every
  // spawn, and refuse if it sets anything.
  const beforeSpawn = platform === 'claude' ? () => checkPolicy(command, env, deps) : undefined;
  return new AcpWorkerAdapter({
    profile: PROFILES[platform],
    command,
    env,
    spawn: deps.spawn,
    checkPolicy: beforeSpawn,
  });
}
