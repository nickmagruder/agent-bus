import type { WorkerPlatform } from '../../shared/platform.ts';
import { claudeProfile } from './claude-profile.ts';
import type { WorkerProfile } from './types.ts';

/**
 * A profile for a platform that hasn't passed #174's spikes: no session meta,
 * no-op hooks, no agent-bus tool ever recognised and `verified: false`, so
 * `createWorkerAdapter` refuses it.
 */
export function unverifiedProfile(platform: WorkerPlatform): WorkerProfile {
  return Object.freeze({
    platform,
    verified: false,
    sessionMeta: () => undefined,
    afterSession: () => Promise.resolve(),
    onSessionUpdate: () => 'ok' as const,
    busTool: () => undefined,
  });
}

/**
 * Each worker platform's profile: Claude with its #174 lockdowns; the others
 * unverified until their spikes pass.
 */
export const PROFILES: Readonly<Record<WorkerPlatform, WorkerProfile>> = Object.freeze({
  claude: claudeProfile,
  antigravity: unverifiedProfile('antigravity'),
  copilot: unverifiedProfile('copilot'),
});
