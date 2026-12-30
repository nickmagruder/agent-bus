import { mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMMAND_FAILURES,
  UnverifiedPlatformError,
  type WorkerCommand,
  WorkerCommandError,
} from '../../../src/broker/exe-resolve.ts';
import { agentBusMcpServer, MCP_BRIDGE_ENTRY } from '../../../src/broker/workers/acp-adapter.ts';
import {
  checkWorkerPolicy,
  createWorkerAdapter,
  isVerifiedWorker,
  WorkerExecutableError,
  type AdapterFactory,
} from '../../../src/broker/workers/factory.ts';
import {
  ManagedPolicyError,
  type PolicyReport,
} from '../../../src/broker/workers/managed-policy.ts';
import type { SpawnOptions, SpawnWorker } from '../../../src/broker/workers/spawn.ts';
import { WorkerFailure } from '../../../src/broker/workers/types.ts';
import {
  WORKER_PLATFORMS,
  type Platform,
  type WorkerPlatform,
} from '../../../src/shared/platform.ts';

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

describe('isVerifiedWorker', () => {
  it.each([
    ['claude', true],
    ['antigravity', false],
    ['copilot', false],
    ['codex', false],
    ['__proto__', false],
    ['toString', false],
  ] as const)('reports %s as verified: %s', (platform, verified) => {
    expect(isVerifiedWorker(platform as Platform)).toBe(verified);
  });
});

/** Building the adapter: `new`, a subclass or `Reflect.construct`. */
const BUILDS_ADAPTER =
  /new\s+AcpWorkerAdapter\b|extends\s+AcpWorkerAdapter\b|Reflect\s*\.\s*construct\s*\(\s*AcpWorkerAdapter\b/g;
describe('createWorkerAdapter', () => {
  it.each(WORKER_PLATFORMS.filter((p) => p !== 'claude'))(
    'refuses %s as unverified, before resolving or spawning',
    async (platform) => {
      const resolve = vi.fn((p: WorkerPlatform) => Promise.resolve({ ...COMMAND, platform: p }));
      const spawn = vi.fn<SpawnWorker>();
      await expect(createWorkerAdapter(platform, { spawn, resolve })).rejects.toBeInstanceOf(
        UnverifiedPlatformError,
      );
      expect(resolve).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
    },
  );

  it('accepts claude, the one verified platform, without spawning yet', async () => {
    const resolve = vi.fn(() => Promise.resolve(COMMAND));
    const spawn = vi.fn<SpawnWorker>();
    const create: AdapterFactory = (platform) => createWorkerAdapter(platform, { spawn, resolve });
    const adapter = await create('claude');
    expect(adapter.platform).toBe('claude');
    expect(resolve).toHaveBeenCalledWith('claude', {});
    expect(spawn).not.toHaveBeenCalled();
  });

  it.each(['codex', '__proto__', 'toString'])('refuses an unknown platform %s', async (name) => {
    const resolve = vi.fn();
    const spawn = vi.fn<SpawnWorker>();
    const platform = name as (typeof WORKER_PLATFORMS)[number];
    await expect(createWorkerAdapter(platform, { spawn, resolve })).rejects.toBeInstanceOf(
      UnverifiedPlatformError,
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it('src/ has no new AcpWorkerAdapter outside createWorkerAdapter', () => {
    const src = fileURLToPath(new URL('../../../src/', import.meta.url));
    const found: string[] = [];
    for (const file of readdirSync(src, { recursive: true, encoding: 'utf8' })) {
      if (!file.endsWith('.ts')) continue;
      const count = readFileSync(path.join(src, file), 'utf8').match(BUILDS_ADAPTER)?.length ?? 0;
      found.push(...Array<string>(count).fill(file.replaceAll('\\', '/')));
    }
    expect(found).toEqual(['broker/workers/factory.ts']);
    const factory = readFileSync(path.join(src, 'broker/workers/factory.ts'), 'utf8');
    const create = factory.slice(factory.indexOf('export async function createWorkerAdapter'));
    expect(create).toMatch(/new\s+AcpWorkerAdapter\b/);
  });
});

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

  it('wraps executable resolution failure as WorkerExecutableError without local paths', async () => {
    const spawn = vi.fn<SpawnWorker>();
    const resolve = vi.fn(() =>
      Promise.reject(new Error('AGENT_BUS_CLAUDE_EXE is not usable: C:\\Users\\nick\\claude.ps1')),
    );
    const result = createWorkerAdapter('claude', { spawn, resolve });
    await expect(result).rejects.toBeInstanceOf(WorkerExecutableError);
    await expect(result).rejects.not.toBeInstanceOf(ManagedPolicyError);
    await expect(result).rejects.toMatchObject({
      message: 'worker executable unavailable: worker resolution failed',
    });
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
    const preflight = vi.fn(() => Promise.resolve(NO_POLICY));
    await checkWorkerPolicy('claude', { resolve, from: FROM, readPolicy: preflight });
    expect(resolve).toHaveBeenLastCalledWith('claude', { env: FROM });
    expect(preflight).toHaveBeenCalledExactlyOnceWith(COMMAND, seen?.env);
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
    await expect(run).rejects.toHaveProperty(
      'refusal',
      message.includes('sets') ? 'policy_present' : 'policy_unreadable',
    );
    expect(spawn).not.toHaveBeenCalled();
  });
});

describe('checkWorkerPolicy', () => {
  const resolve = () => Promise.resolve(COMMAND);

  it('names sources and names only, and types the refusal', async () => {
    const readPolicy = () =>
      Promise.resolve({
        ...NO_POLICY,
        sources: [{ origin: 'file', path: '/policy.json', keys: ['env', 'permissions'] }],
      });
    await expect(checkWorkerPolicy('claude', { resolve, readPolicy })).rejects.toMatchObject({
      name: 'ManagedPolicyError',
      kind: 'present',
      message: 'managed policy (the managed-settings file /policy.json) sets env, permissions',
    });
  });

  it('fails closed when the reader rejects without repeating its message', async () => {
    const readPolicy = () => Promise.reject(new Error('private reader output'));
    const result = checkWorkerPolicy('claude', { resolve, readPolicy });
    await expect(result).rejects.toBeInstanceOf(ManagedPolicyError);
    await expect(result).rejects.toMatchObject({
      kind: 'unreadable',
      message: 'managed policy could not be read: the reader failed',
      code: 'reader_failed',
    });
  });

  it('keeps the code of a known resolution failure and never its path', async () => {
    const cause = new WorkerCommandError('bad_override', 'C:\\Users\\nick\\claude.ps1 is a shim');
    const resolve = () => Promise.reject(cause);
    await expect(checkWorkerPolicy('claude', { resolve })).rejects.toMatchObject({
      name: 'WorkerExecutableError',
      code: 'bad_override',
      message: `worker executable unavailable: ${COMMAND_FAILURES.bad_override}`,
    });
  });

  it('fails closed on a resolution error as WorkerExecutableError without invoking the reader', async () => {
    const resolve = () => Promise.reject(new Error('C:\\Users\\nick\\claude.ps1: refusing shim'));
    const readPolicy = vi.fn();
    const result = checkWorkerPolicy('claude', { resolve, readPolicy });
    await expect(result).rejects.toBeInstanceOf(WorkerExecutableError);
    await expect(result).rejects.not.toBeInstanceOf(ManagedPolicyError);
    await expect(result).rejects.toMatchObject({
      name: 'WorkerExecutableError',
      message: 'worker executable unavailable: worker resolution failed',
    });
    expect(readPolicy).not.toHaveBeenCalled();
  });

  it.each(WORKER_PLATFORMS.filter((p) => p !== 'claude'))(
    'does nothing for %s',
    async (platform) => {
      const resolve = vi.fn();
      const readPolicy = vi.fn();
      await expect(checkWorkerPolicy(platform, { resolve, readPolicy })).resolves.toBeUndefined();
      expect(resolve).not.toHaveBeenCalled();
      expect(readPolicy).not.toHaveBeenCalled();
    },
  );
});
