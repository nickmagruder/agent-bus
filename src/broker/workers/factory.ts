import { workerEnv } from '../../shared/child-env.ts';
import type { Platform, WorkerPlatform } from '../../shared/platform.ts';
import { resolveWorkerCommand, UnverifiedPlatformError } from '../exe-resolve.ts';
import { AcpWorkerAdapter } from './acp-adapter.ts';
import {
  assertNoManagedPolicy,
  readManagedPolicy,
  type ReadManagedPolicy,
} from './managed-policy.ts';
import { PROFILES } from './profiles.ts';
import type { SpawnWorker } from './spawn.ts';
import type { CliWorkerAdapter } from './types.ts';

export type AdapterFactory = (platform: WorkerPlatform) => Promise<CliWorkerAdapter>;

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

/**
 * The only production way to get a worker: refuses an unverified platform
 * before resolving anything (#174; there is no override), then builds the
 * stripped worker environment (D-F) and the adapter.
 */
export async function createWorkerAdapter(
  platform: WorkerPlatform,
  deps: {
    spawn: SpawnWorker;
    resolve?: typeof resolveWorkerCommand;
    from?: NodeJS.ProcessEnv;
    readPolicy?: ReadManagedPolicy;
  },
): Promise<CliWorkerAdapter> {
  if (!isVerifiedWorker(platform)) throw new UnverifiedPlatformError(platform);
  const profile = PROFILES[platform];
  const resolve = deps.resolve ?? resolveWorkerCommand;
  const command = await resolve(platform, deps.from === undefined ? {} : { env: deps.from });
  if (!command.verified || command.platform !== platform) {
    throw new UnverifiedPlatformError(platform);
  }
  const env = workerEnv(platform, { from: deps.from, extra: command.extraEnv });
  const readPolicy = deps.readPolicy ?? readManagedPolicy;
  // A Claude managed policy overrides the worker's env and lockdown (#225,
  // #230): read it as the adapter will, with the worker's env, before every
  // spawn, and refuse if it sets anything.
  const checkPolicy =
    platform === 'claude'
      ? async () => assertNoManagedPolicy(await readPolicy(command, env))
      : undefined;
  return new AcpWorkerAdapter({ profile, command, env, spawn: deps.spawn, checkPolicy });
}
