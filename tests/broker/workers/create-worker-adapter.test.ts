/**
 * `createWorkerAdapter` past its first gate (#175 Task 5b-1). Every real
 * profile is unverified until 6b, so this file swaps in a verified Claude
 * profile to reach the command check and the environment it builds.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnverifiedPlatformError, type WorkerCommand } from '../../../src/broker/exe-resolve.ts';
import { agentBusMcpServer, MCP_BRIDGE_ENTRY } from '../../../src/broker/workers/acp-adapter.ts';
import type { SpawnOptions, SpawnWorker } from '../../../src/broker/workers/spawn.ts';
import { WorkerFailure } from '../../../src/broker/workers/types.ts';

vi.mock('../../../src/broker/workers/profiles.ts', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../../src/broker/workers/profiles.ts')>();
  return {
    ...real,
    PROFILES: { ...real.PROFILES, claude: { ...real.unverifiedProfile('claude'), verified: true } },
  };
});

const { createWorkerAdapter } = await import('../../../src/broker/workers/acp-adapter.ts');

// Fake values only: none of these is a real credential.
const OWN = 'abk_own-token-for-claude';
const FROM = {
  PATH: '/bin',
  SLACK_BOT_TOKEN: 'xoxb-fake-slack-bot-token',
  AGENT_BUS_TOKEN_CLAUDE: OWN,
  AGENT_BUS_GITHUB_TOKEN: 'ghp_fake-github-token',
  NODE_OPTIONS: '--require evil.js',
};
const COMMAND: WorkerCommand = {
  platform: 'claude',
  file: process.execPath,
  args: ['adapter.js'],
  extraEnv: { CLAUDE_CODE_EXECUTABLE: 'C:\\tools\\claude.exe' },
  verified: true,
};

let dir = '';
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'create-adapter-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('createWorkerAdapter with a verified profile', () => {
  it.each([
    ['an unverified command', { ...COMMAND, verified: false }],
    ['a command for another platform', { ...COMMAND, platform: 'copilot' as const }],
  ])('refuses %s', async (_, command) => {
    const spawn = vi.fn<SpawnWorker>();
    const resolve = vi.fn(() => Promise.resolve(command));
    await expect(createWorkerAdapter('claude', { spawn, resolve })).rejects.toBeInstanceOf(
      UnverifiedPlatformError,
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it('resolves with the given env and builds the stripped worker env', async () => {
    const resolve = vi.fn(() => Promise.resolve(COMMAND));
    let seen: SpawnOptions | undefined;
    const spawn: SpawnWorker = (_, options) => {
      seen = options;
      throw new Error('stop here');
    };
    const adapter = await createWorkerAdapter('claude', { spawn, resolve, from: FROM });
    expect(resolve).toHaveBeenCalledWith('claude', { env: FROM });
    expect(adapter.platform).toBe('claude');
    const run = adapter.start({
      cwd: dir,
      mode: 'read_only',
      mcpServers: [agentBusMcpServer('claude', OWN, MCP_BRIDGE_ENTRY, 47_100)],
      ownToken: OWN,
      secrets: [OWN, FROM.SLACK_BOT_TOKEN, FROM.AGENT_BUS_GITHUB_TOKEN],
    });
    await expect(run).rejects.toBeInstanceOf(WorkerFailure);
    expect(seen?.env).toEqual({
      PATH: '/bin',
      AGENT_BUS_WORKER_HOOK_SKIP: '1',
      CLAUDE_CODE_EXECUTABLE: 'C:\\tools\\claude.exe',
    });
  });
});
