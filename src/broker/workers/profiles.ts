import type { WorkerPlatform } from '../../shared/platform.ts';
import type { WorkerProfile } from './types.ts';

/**
 * A profile for a platform that hasn't passed #174's spikes: no session meta,
 * no-op hooks and `verified: false`, so `createWorkerAdapter` refuses it.
 */
export function unverifiedProfile(platform: WorkerPlatform): WorkerProfile {
  return Object.freeze({
    platform,
    verified: false,
    sessionMeta: () => undefined,
    afterSession: () => Promise.resolve(),
    onSessionUpdate: () => 'ok' as const,
  });
}

/**
 * Each worker platform's profile. Claude stays unverified until Task 6b wires
 * its #174 lockdowns, so no session runs on half a profile.
 */
export const PROFILES: Readonly<Record<WorkerPlatform, WorkerProfile>> = Object.freeze({
  claude: unverifiedProfile('claude'),
  antigravity: unverifiedProfile('antigravity'),
  copilot: unverifiedProfile('copilot'),
});
