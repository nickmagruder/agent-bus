import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { WorkerCommand } from '../../../src/broker/exe-resolve.ts';
import { childEnv } from '../../../src/shared/child-env.ts';
import {
  HELPER_EXIT,
  JOB_SPAWN_SCRIPT,
  TEARDOWN,
  helperInvocation,
  spawnInJob,
  taskkillInvocation,
} from '../../../src/broker/workers/spawn.ts';

vi.mock('node:child_process', () => ({ spawn: vi.fn() }));
const spawnMock = vi.mocked(spawn);

const ROOT = 'C:\\Windows';
const POWERSHELL = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';

const command = (args: readonly string[] = []): WorkerCommand => ({
  platform: 'claude',
  file: 'C:\\Program Files\\nodejs\\node.exe',
  args,
  extraEnv: {},
  verified: true,
});

/** The JSON that the helper's last argument carries. */
function decoded(args: readonly string[]): unknown {
  return JSON.parse(Buffer.from(args.at(-1) ?? '', 'base64').toString('utf8'));
}

/** A stand-in for a spawned process: streams, a pid and a spy `kill`. */
class FakeChild extends EventEmitter {
  readonly pid: number | undefined;
  readonly stdin = new PassThrough();
  readonly stdout = new PassThrough();
  readonly stderr = new PassThrough();
  readonly kill = vi.fn(() => true);

  /** `null` stands for a failed start, where Node leaves `pid` undefined. */
  constructor(pid: number | null = 4242) {
    super();
    this.pid = pid ?? undefined;
  }
}

describe('helperInvocation', () => {
  it('starts the helper by full PowerShell path, never through a shell', () => {
    const inv = helperInvocation(command(), { cwd: 'C:\\repo', env: {} }, ROOT);
    expect(inv.shell).toBe(false);
    expect(inv.file).toBe(POWERSHELL);
    expect(inv.args.slice(0, -1)).toEqual([
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-File',
      JOB_SPAWN_SCRIPT,
    ]);
  });

  it('encodes the command exactly, awkward arguments included', () => {
    const args = ['a b', 'say "hi"', 'C:\\dir\\', 'trail\\\\', '', 'back\\"quote', 'ünï'];
    const inv = helperInvocation(command(args), { cwd: 'C:\\my repo\\', env: { PATH: 'x' } }, ROOT);
    expect(decoded(inv.args)).toEqual({
      file: 'C:\\Program Files\\nodejs\\node.exe',
      args,
      cwd: 'C:\\my repo\\',
      envNames: ['PATH'],
    });
  });

  it('passes environment names only, never a value', () => {
    const env = { PATH: 'C:\\value-one', SYSTEMROOT: 'value-two', GONE: undefined };
    const inv = helperInvocation(command(), { cwd: 'C:\\repo', env }, ROOT);
    expect((decoded(inv.args) as { envNames: string[] }).envNames).toEqual(['PATH', 'SYSTEMROOT']);
    const raw = inv.args.join(' ') + Buffer.from(inv.args.at(-1) ?? '', 'base64').toString('utf8');
    expect(raw).not.toContain('value-one');
    expect(raw).not.toContain('value-two');
  });

  it('never emits the helper test switch', () => {
    const inv = helperInvocation(command(['-FailAssignForTest']), { cwd: 'C:\\r', env: {} }, ROOT);
    expect(inv.args.some((a) => /FailAssignForTest/i.test(a))).toBe(false);
  });

  it('refuses a SystemRoot that is not an absolute drive path', () => {
    for (const bad of ['Windows', '\\\\server\\share', '']) {
      expect(() => helperInvocation(command(), { cwd: 'C:\\r', env: {} }, bad)).toThrow(
        'SystemRoot is not an absolute drive path',
      );
    }
  });
});

describe('HELPER_EXIT', () => {
  it('keeps the exit codes job-spawn.ps1 will use', () => {
    expect(HELPER_EXIT).toEqual({ jobSetup: 71, createProcess: 72, assign: 73, resume: 74 });
  });
});

describe('taskkillInvocation', () => {
  it('kills the whole tree by pid, never through a shell', () => {
    expect(taskkillInvocation(1234, ROOT)).toEqual({
      file: 'C:\\Windows\\System32\\taskkill.exe',
      args: ['/PID', '1234', '/T', '/F'],
      shell: false,
    });
  });

  it('refuses a SystemRoot that is not an absolute drive path', () => {
    expect(() => taskkillInvocation(1234, 'Windows')).toThrow(
      'SystemRoot is not an absolute drive path',
    );
  });

  it('takes SystemRoot from the environment by default', () => {
    vi.stubEnv('SystemRoot', 'D:\\Win');
    try {
      expect(taskkillInvocation(1234).file).toBe('D:\\Win\\System32\\taskkill.exe');
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('refuses a pid that is not a positive integer', () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() => taskkillInvocation(bad, ROOT)).toThrow('not a valid pid');
    }
  });
});

describe('spawnInJob', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
  const setPlatform = (value: NodeJS.Platform): void => {
    Object.defineProperty(process, 'platform', { value, configurable: true });
  };
  const options = { cwd: 'C:\\repo', env: { PATH: 'C:\\bin' }, secrets: ['s3cret-value'] };

  beforeEach(() => {
    spawnMock.mockReset();
    setPlatform('win32');
  });

  afterEach(() => {
    if (realPlatform) Object.defineProperty(process, 'platform', realPlatform);
    vi.useRealTimers();
  });

  it('refuses to run off Windows', () => {
    setPlatform('linux');
    expect(() => spawnInJob(command(), options)).toThrow('workers run only on Windows');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses a secret in the args or cwd before encoding or spawning', () => {
    expect(() => spawnInJob(command(['--x', 'has s3cret-value']), options)).toThrow(
      'worker argv holds a secret',
    );
    expect(() => spawnInJob(command(), { ...options, cwd: 'C:\\s3cret-value' })).toThrow(
      'worker argv holds a secret',
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses a secret in an environment name, which is encoded too', () => {
    const env = { ...options.env, 's3cret-value': 'x' };
    expect(() => spawnInJob(command(), { ...options, env })).toThrow('worker argv holds a secret');
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('refuses a worker environment holding a bus token or a secret', () => {
    const tokenEnv = { ...options.env, Agent_Bus_Token_Claude: 'x' };
    expect(() => spawnInJob(command(), { ...options, env: tokenEnv })).toThrow(
      'worker environment holds Agent_Bus_Token_Claude',
    );
    const secretEnv = { ...options.env, FOO: 'has s3cret-value' };
    expect(() => spawnInJob(command(), { ...options, env: secretEnv })).toThrow(
      'worker environment holds FOO',
    );
    expect(spawnMock).not.toHaveBeenCalled();
  });

  it('spawns the helper with piped stdio, no shell and the given cwd and env', () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child as never);
    const worker = spawnInJob(command(['--acp']), options);
    const expected = helperInvocation(command(['--acp']), options);
    expect(spawnMock).toHaveBeenCalledWith(expected.file, expected.args, {
      cwd: 'C:\\repo',
      env: { PATH: 'C:\\bin' },
      shell: false,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    expect(worker.pid).toBe(4242);
    expect(worker.stdin).toBe(child.stdin);
    expect(worker.stdout).toBe(child.stdout);
  });

  it('throws when the helper fails to start', () => {
    spawnMock.mockReturnValue(new FakeChild(null) as never);
    expect(() => spawnInJob(command(), options)).toThrow('job-spawn helper did not start');
  });

  it('counts stderr bytes and keeps only the last 2 KB', async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child as never);
    const worker = spawnInJob(command(), options);
    child.stderr.write('job-spawn: ');
    child.stderr.write('x'.repeat(3000));
    child.stderr.write('end');
    await new Promise((r) => setImmediate(r));
    expect(worker.stderrBytes()).toBe(3014);
    expect(worker.stderrTail()).toHaveLength(2048);
    expect(worker.stderrTail().endsWith('xend')).toBe(true);
  });

  it('resolves exited with the code and signal', async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child as never);
    const worker = spawnInJob(command(), options);
    child.emit('exit', 73, null);
    await expect(worker.exited).resolves.toEqual({ code: 73, signal: null });
  });

  it('killTree runs taskkill on the helper and waits for it to exit', async () => {
    const child = new FakeChild();
    const taskkill = new FakeChild(99);
    spawnMock.mockReturnValueOnce(child as never).mockReturnValueOnce(taskkill as never);
    const worker = spawnInJob(command(), options);
    const killed = worker.killTree();
    const tk = taskkillInvocation(4242);
    expect(spawnMock).toHaveBeenLastCalledWith(tk.file, tk.args, {
      shell: false,
      env: childEnv(),
      windowsHide: true,
      stdio: 'ignore',
    });
    taskkill.emit('error', new Error('not found'));
    child.emit('exit', 1, null);
    await killed;
    expect(child.kill).not.toHaveBeenCalled();
  });

  it('killTree falls back to kill when the helper outlives killWaitMs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const child = new FakeChild();
    spawnMock.mockReturnValueOnce(child as never).mockReturnValueOnce(new FakeChild(99) as never);
    const worker = spawnInJob(command(), options);
    const killed = worker.killTree();
    await vi.advanceTimersByTimeAsync(TEARDOWN.killWaitMs);
    await killed;
    expect(child.kill).toHaveBeenCalledTimes(1);
  });

  it('killTree does nothing once the helper has exited', async () => {
    const child = new FakeChild();
    spawnMock.mockReturnValue(child as never);
    const worker = spawnInJob(command(), options);
    child.emit('exit', 0, null);
    await worker.killTree();
    expect(spawnMock).toHaveBeenCalledTimes(1);
    expect(child.kill).not.toHaveBeenCalled();
  });
});
