/**
 * `createWorkerAdapter` past its first gate (#175 Task 5b-1): Claude, the one
 * verified profile since 6b, reaches the command check and the environment it
 * builds.
 */
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UnverifiedPlatformError, type WorkerCommand } from '../../../src/broker/exe-resolve.ts';
import {
  agentBusMcpServer,
  createWorkerAdapter,
  MCP_BRIDGE_ENTRY,
} from '../../../src/broker/workers/acp-adapter.ts';
import type { PolicyReport } from '../../../src/broker/workers/managed-policy.ts';
import type { SpawnOptions, SpawnWorker } from '../../../src/broker/workers/spawn.ts';
import { WorkerFailure } from '../../../src/broker/workers/types.ts';

// Fake values only: none of these is a real credential.
const OWN = 'abk_own-token-for-claude';
/** A canary worker identity (#177 D-H): never a real session or key. */
const WORKER = {
  session: 'claude/example/c0ffee',
  key: `abk_${'workerCanaryKey'.padEnd(43, '0')}`,
};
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

const NO_POLICY: PolicyReport = { didNotLoad: [], sources: [], effective: [] };
const readPolicy = vi.fn(() => Promise.resolve(NO_POLICY));

let dir = '';
beforeEach(() => {
  dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'create-adapter-')));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('createWorkerAdapter for claude', () => {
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
    const adapter = await createWorkerAdapter('claude', { spawn, resolve, from: FROM, readPolicy });
    expect(resolve).toHaveBeenCalledWith('claude', { env: FROM });
    expect(adapter.platform).toBe('claude');
    const run = adapter.start({
      cwd: dir,
      mode: 'read_only',
      mcpServers: [agentBusMcpServer('claude', OWN, MCP_BRIDGE_ENTRY, 47_100, WORKER)],
      ownToken: OWN,
      secrets: [OWN, FROM.SLACK_BOT_TOKEN, FROM.AGENT_BUS_GITHUB_TOKEN, WORKER.key],
    });
    await expect(run).rejects.toBeInstanceOf(WorkerFailure);
    expect(seen?.env).toEqual({
      PATH: '/bin',
      AGENT_BUS_WORKER_HOOK_SKIP: '1',
      CLAUDE_CODE_EXECUTABLE: 'C:\\tools\\claude.exe',
      ENABLE_CLAUDEAI_MCP_SERVERS: 'false',
    });
    // The policy is read with the command and the very env the worker gets.
    expect(readPolicy).toHaveBeenCalledWith(COMMAND, seen?.env);
  });

  it.each([
    [
      'a policy that sets anything',
      () => Promise.resolve({ ...NO_POLICY, effective: ['permissions'] }),
      'managed policy (the resolved policy) sets permissions',
    ],
    [
      'a policy it cannot read',
      () => Promise.reject(new Error('managed policy could not be read: the reader failed')),
      'managed policy could not be read: the reader failed',
    ],
  ])('refuses to spawn with %s', async (_, policy, message) => {
    const spawn = vi.fn<SpawnWorker>();
    const resolve = vi.fn(() => Promise.resolve(COMMAND));
    const adapter = await createWorkerAdapter('claude', {
      spawn,
      resolve,
      readPolicy: policy as () => Promise<PolicyReport>,
    });
    const run = adapter.start({
      cwd: dir,
      mode: 'read_only',
      mcpServers: [],
      ownToken: OWN,
      secrets: [OWN],
    });
    await expect(run).rejects.toMatchObject({ reason: 'refused', message });
    expect(spawn).not.toHaveBeenCalled();
  });
});
