import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CLAUDE_ACP,
  UnverifiedPlatformError,
  WorkerCommandError,
  checkNativeExe,
  findExeOnPath,
  readClaudeVersion,
  resolveWorkerCommand,
} from '../../src/broker/exe-resolve.ts';

let dir: string;

beforeEach(() => {
  dir = realpathSync.native(mkdtempSync(path.join(os.tmpdir(), 'exe-resolve-')));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

/** An empty file at `dir/<...parts>`, its folders made; returns its path. */
function touch(...parts: string[]): string {
  const file = path.join(dir, ...parts);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, '');
  return file;
}

/** A fake `workers/claude-acp` install under `dir/repo`; returns the repo root. */
function fakeAdapter(pkg: { name?: string; version?: string } = {}): string {
  const root = path.join(dir, 'repo');
  const adapter = path.join(
    root,
    'workers',
    'claude-acp',
    'node_modules',
    ...CLAUDE_ACP.name.split('/'),
  );
  mkdirSync(path.join(adapter, 'dist'), { recursive: true });
  writeFileSync(path.join(adapter, 'dist', 'index.js'), '');
  writeFileSync(
    path.join(adapter, 'package.json'),
    JSON.stringify({
      name: pkg.name ?? CLAUDE_ACP.name,
      version: pkg.version ?? CLAUDE_ACP.version,
    }),
  );
  return root;
}

const pathEnv = (...folders: string[]) => ({ PATH: folders.join(path.delimiter) });
const okVersion = () => Promise.resolve(`${CLAUDE_ACP.minClaudeCli} (Claude Code)`);

describe('checkNativeExe', () => {
  it('accepts an absolute .exe in any case and returns its real path', () => {
    const exe = touch('bin', 'Tool.EXE');
    expect(checkNativeExe(exe)).toBe(realpathSync.native(exe));
    expect(checkNativeExe(touch('bin', 'tool.exe'))).toBe(
      realpathSync.native(path.join(dir, 'bin', 'tool.exe')),
    );
  });

  it('rejects a relative path', () => {
    expect(() => checkNativeExe('claude.exe')).toThrow('not an absolute path');
    expect(() => checkNativeExe(path.join('bin', 'claude.exe'))).toThrow('not an absolute path');
  });

  it('rejects an alternate data stream or any other colon past the drive', () => {
    expect(() => checkNativeExe(`${touch('evil.cmd')}:s.exe`)).toThrow('alternate data stream');
    expect(() => checkNativeExe(path.join(dir, 'a:b.exe'))).toThrow('alternate data stream');
  });

  it('rejects UNC and device paths', () => {
    expect(() => checkNativeExe('\\\\server\\share\\claude.exe')).toThrow('UNC or device path');
    expect(() => checkNativeExe('//server/share/claude.exe')).toThrow('UNC or device path');
    expect(() => checkNativeExe('\\\\?\\C:\\bin\\claude.exe')).toThrow('UNC or device path');
    expect(() => checkNativeExe('\\\\.\\C:\\bin\\claude.exe')).toThrow('UNC or device path');
  });

  it('rejects a missing file and a folder', () => {
    expect(() => checkNativeExe(path.join(dir, 'missing.exe'))).toThrow('does not exist');
    mkdirSync(path.join(dir, 'folder.exe'));
    expect(() => checkNativeExe(path.join(dir, 'folder.exe'))).toThrow('not a file');
  });

  for (const ext of ['.cmd', '.bat', '.ps1', '.CMD']) {
    it(`refuses a ${ext} shim`, () => {
      expect(() => checkNativeExe(touch(`claude${ext}`))).toThrow(
        `refusing shim ${ext.toLowerCase()}`,
      );
    });
  }

  // Windows drops a trailing dot or space when it opens a path, so these
  // would open the .cmd or reach a file the extension check never saw.
  for (const ext of ['.cmd.', '.cmd ', '.exe.', '.exe ']) {
    it(`refuses a name ending "${ext}"`, () => {
      expect(() => checkNativeExe(path.join(dir, `claude${ext}`))).toThrow('not an .exe');
    });
  }

  for (const ext of ['.com', '.js', '.vbs', '']) {
    it(`refuses a file ending "${ext}"`, () => {
      expect(() => checkNativeExe(touch(`claude${ext}`))).toThrow('not an .exe');
    });
  }

  it('refuses an .exe symlink to a .cmd where symlinks can be made', () => {
    const target = touch('claude.cmd');
    const link = path.join(dir, 'claude.exe');
    let linked = true;
    try {
      symlinkSync(target, link, 'file');
    } catch {
      // Windows without Developer Mode can't make file symlinks.
      linked = false;
    }
    if (linked) expect(() => checkNativeExe(link)).toThrow('refusing shim .cmd');
    else expect(() => checkNativeExe(link)).toThrow('does not exist');
  });
});

describe('findExeOnPath', () => {
  it('ignores claude.cmd and finds claude.exe', () => {
    touch('a', 'claude.cmd');
    const exe = touch('b', 'claude.exe');
    expect(findExeOnPath('claude.exe', pathEnv(path.join(dir, 'a'), path.join(dir, 'b')))).toBe(
      exe,
    );
  });

  it('reads Path and PATH case-insensitively', () => {
    const exe = touch('b', 'claude.exe');
    expect(findExeOnPath('claude.exe', { Path: path.join(dir, 'b') })).toBe(exe);
    expect(findExeOnPath('claude.exe', { path: path.join(dir, 'b') })).toBe(exe);
  });

  it('skips empty and relative entries without throwing', () => {
    const exe = touch('b', 'claude.exe');
    expect(findExeOnPath('claude.exe', pathEnv('', '', '.', 'bin', '', path.join(dir, 'b')))).toBe(
      exe,
    );
    expect(findExeOnPath('claude.exe', pathEnv('', '.', 'bin'))).toBeUndefined();
    expect(findExeOnPath('claude.exe', {})).toBeUndefined();
  });

  it('skips a folder named like the exe', () => {
    mkdirSync(path.join(dir, 'a', 'claude.exe'), { recursive: true });
    const exe = touch('b', 'claude.exe');
    expect(findExeOnPath('claude.exe', pathEnv(path.join(dir, 'a'), path.join(dir, 'b')))).toBe(
      exe,
    );
  });
});

describe('resolveWorkerCommand', () => {
  const overrides = {
    claude: 'AGENT_BUS_CLAUDE_EXE',
    antigravity: 'AGENT_BUS_ANTIGRAVITY_EXE',
    copilot: 'AGENT_BUS_COPILOT_EXE',
  } as const;
  const exeNames = {
    claude: 'claude.exe',
    antigravity: 'agy.exe',
    copilot: 'copilot.exe',
  } as const;

  for (const platform of ['claude', 'antigravity', 'copilot'] as const) {
    it(`${platform}: an override set but invalid throws and never searches PATH`, async () => {
      const onPath = touch('path', exeNames[platform]);
      const repoRoot = fakeAdapter();
      const nodeExe = touch('node', 'node.exe');
      mkdirSync(path.join(dir, 'folder.exe'));
      const cases: [string, RegExp][] = [
        ['relative.exe', /is not usable: not an absolute path/],
        [touch('shim', 'x.cmd'), /is not usable: refusing shim \.cmd/],
        [path.join(dir, 'missing.exe'), /is not usable: does not exist/],
        [path.join(dir, 'folder.exe'), /is not usable: not a file/],
        ['\\\\server\\share\\x.exe', /is not usable: UNC or device path/],
      ];
      for (const [bad, reason] of cases) {
        await expect(
          resolveWorkerCommand(platform, {
            env: { ...pathEnv(path.dirname(onPath)), [overrides[platform]]: bad },
            repoRoot,
            nodeExe,
            claudeVersion: okVersion,
          }),
        ).rejects.toThrow(reason);
      }
      for (const bad of ['relative.exe', touch('shim', 'x.cmd'), path.join(dir, 'missing.exe')]) {
        await expect(
          resolveWorkerCommand(platform, {
            env: { ...pathEnv(path.dirname(onPath)), [overrides[platform]]: bad },
            repoRoot,
            nodeExe,
            claudeVersion: okVersion,
          }),
        ).rejects.toThrow(overrides[platform]);
      }
    });

    it(`${platform}: reads the override name in any case and never falls back`, async () => {
      const onPath = touch('path', exeNames[platform]);
      const mixed = overrides[platform].toLowerCase().replace(/^a/, 'A');
      await expect(
        resolveWorkerCommand(platform, {
          env: { ...pathEnv(path.dirname(onPath)), [mixed]: 'relative.exe' },
          repoRoot: fakeAdapter(),
          nodeExe: touch('node', 'node.exe'),
          claudeVersion: okVersion,
        }),
      ).rejects.toThrow(`${overrides[platform]} is not usable`);
    });

    it(`${platform}: refuses the override set twice with different values`, async () => {
      const a = touch('a', exeNames[platform]);
      const b = touch('b', exeNames[platform]);
      await expect(
        resolveWorkerCommand(platform, {
          env: { [overrides[platform]]: a, [overrides[platform].toLowerCase()]: b },
          repoRoot: fakeAdapter(),
          nodeExe: touch('node', 'node.exe'),
          claudeVersion: okVersion,
        }),
      ).rejects.toThrow(`${overrides[platform]} is set more than once`);
    });

    it(`${platform}: uses a valid override over PATH`, async () => {
      touch('path', exeNames[platform]);
      const override = touch('custom', exeNames[platform]);
      const command = await resolveWorkerCommand(platform, {
        env: { ...pathEnv(path.join(dir, 'path')), [overrides[platform]]: override },
        repoRoot: fakeAdapter(),
        nodeExe: touch('node', 'node.exe'),
        claudeVersion: okVersion,
      });
      const used = platform === 'claude' ? command.extraEnv.CLAUDE_CODE_EXECUTABLE : command.file;
      expect(used).toBe(override);
    });

    it(`${platform}: refuses an override set to an empty string`, async () => {
      const onPath = touch('path', exeNames[platform]);
      await expect(
        resolveWorkerCommand(platform, {
          env: { ...pathEnv(path.dirname(onPath)), [overrides[platform]]: '' },
          repoRoot: fakeAdapter(),
          nodeExe: touch('node', 'node.exe'),
          claudeVersion: okVersion,
        }),
      ).rejects.toThrow(`${overrides[platform]} is not usable`);
    });

    it(`${platform}: says to set the override when nothing is found`, async () => {
      await expect(
        resolveWorkerCommand(platform, {
          env: pathEnv(path.join(dir, 'nowhere')),
          repoRoot: fakeAdapter(),
          nodeExe: touch('node', 'node.exe'),
          claudeVersion: okVersion,
        }),
      ).rejects.toThrow(overrides[platform]);
    });
  }

  it('claude returns the node exe, [entry] and CLAUDE_CODE_EXECUTABLE, verified', async () => {
    const claude = touch('path', 'claude.exe');
    touch('path', 'claude.cmd');
    const repoRoot = fakeAdapter();
    const nodeExe = touch('node', 'node.exe');
    const seen: string[] = [];
    const command = await resolveWorkerCommand('claude', {
      env: pathEnv(path.join(dir, 'path')),
      repoRoot,
      nodeExe,
      claudeVersion: (exe) => {
        seen.push(exe);
        return Promise.resolve('2.1.400 (Claude Code)');
      },
    });
    expect(command).toEqual({
      platform: 'claude',
      file: nodeExe,
      args: [
        path.join(
          repoRoot,
          'workers',
          'claude-acp',
          'node_modules',
          ...CLAUDE_ACP.name.split('/'),
          'dist',
          'index.js',
        ),
      ],
      extraEnv: { CLAUDE_CODE_EXECUTABLE: claude },
      verified: true,
    });
    expect(seen).toEqual([claude]);
  });

  it('claude refuses a node exe that is not a native .exe', async () => {
    await expect(
      resolveWorkerCommand('claude', {
        env: pathEnv(touch('path', 'claude.exe').replace(/claude\.exe$/, '')),
        repoRoot: fakeAdapter(),
        nodeExe: touch('node', 'node.cmd'),
        claudeVersion: okVersion,
      }),
    ).rejects.toThrow('refusing shim .cmd');
  });

  for (const [version, ok] of [
    ['2.1.327 (Claude Code)', false],
    ['2.0.999', false],
    ['1.9.400', false],
    ['not a version', false],
    ['2.1.328 (Claude Code)', true],
    ['2.2.0', true],
    ['3.0.0', true],
  ] as const) {
    it(`claude ${ok ? 'accepts' : 'refuses'} CLI version "${version}"`, async () => {
      const run = resolveWorkerCommand('claude', {
        env: pathEnv(path.dirname(touch('path', 'claude.exe'))),
        repoRoot: fakeAdapter(),
        nodeExe: touch('node', 'node.exe'),
        claudeVersion: () => Promise.resolve(version),
      });
      if (ok) await expect(run).resolves.toMatchObject({ verified: true });
      else await expect(run).rejects.toThrow(CLAUDE_ACP.minClaudeCli);
    });
  }

  it('claude refuses an adapter with another version', async () => {
    await expect(
      resolveWorkerCommand('claude', {
        env: pathEnv(path.dirname(touch('path', 'claude.exe'))),
        repoRoot: fakeAdapter({ version: '0.117.1' }),
        nodeExe: touch('node', 'node.exe'),
        claudeVersion: okVersion,
      }),
    ).rejects.toThrow('0.117.1');
  });

  it('claude refuses a package.json naming another package', async () => {
    await expect(
      resolveWorkerCommand('claude', {
        env: pathEnv(path.dirname(touch('path', 'claude.exe'))),
        repoRoot: fakeAdapter({ name: 'evil-acp' }),
        nodeExe: touch('node', 'node.exe'),
        claudeVersion: okVersion,
      }),
    ).rejects.toThrow('evil-acp');
  });

  it('claude refuses a missing adapter, saying to run workers:install', async () => {
    await expect(
      resolveWorkerCommand('claude', {
        env: pathEnv(path.dirname(touch('path', 'claude.exe'))),
        repoRoot: path.join(dir, 'empty-repo'),
        nodeExe: touch('node', 'node.exe'),
        claudeVersion: okVersion,
      }),
    ).rejects.toThrow('npm run workers:install');
  });

  it('claude refuses an adapter whose entry file is missing', async () => {
    const repoRoot = fakeAdapter();
    rmSync(
      path.join(
        repoRoot,
        'workers',
        'claude-acp',
        'node_modules',
        ...CLAUDE_ACP.name.split('/'),
        'dist',
      ),
      { recursive: true },
    );
    await expect(
      resolveWorkerCommand('claude', {
        env: pathEnv(path.dirname(touch('path', 'claude.exe'))),
        repoRoot,
        nodeExe: touch('node', 'node.exe'),
        claudeVersion: okVersion,
      }),
    ).rejects.toThrow('npm run workers:install');
  });

  describe('names each cause with a fixed code (#480)', () => {
    const onPath = () => pathEnv(path.dirname(touch('path', 'claude.exe')));
    const timedOut = () => new WorkerCommandError('version_timed_out', 'claude --version failed');
    const resolve = (options: Parameters<typeof resolveWorkerCommand>[1]) =>
      resolveWorkerCommand('claude', {
        env: onPath(),
        nodeExe: touch('node', 'node.exe'),
        claudeVersion: okVersion,
        ...options,
        // Only when needed: each call writes the same folder.
        repoRoot: options?.repoRoot ?? fakeAdapter(),
      });

    it.each([
      ['not_found', () => ({ env: pathEnv(path.join(dir, 'nowhere')) })],
      ['bad_override', () => ({ env: { AGENT_BUS_CLAUDE_EXE: path.join(dir, 'gone.exe') } })],
      ['bad_override', () => ({ env: { AGENT_BUS_CLAUDE_EXE: 'a', agent_bus_claude_exe: 'b' } })],
      ['version_too_old', () => ({ claudeVersion: () => Promise.resolve('1.0.0') })],
      ['adapter_missing', () => ({ repoRoot: path.join(dir, 'empty-repo') })],
      ['adapter_mismatch', () => ({ repoRoot: fakeAdapter({ name: 'evil-acp' }) })],
      ['adapter_mismatch', () => ({ repoRoot: fakeAdapter({ version: '0.0.1' }) })],
    ] as const)('%s', async (code, options) => {
      const run = resolve(options());
      await expect(run).rejects.toBeInstanceOf(WorkerCommandError);
      await expect(run).rejects.toHaveProperty('code', code);
    });

    it('asks for the version once more after a timeout', async () => {
      const claudeVersion = vi
        .fn(okVersion)
        .mockImplementationOnce(() => Promise.reject(timedOut()));
      await expect(resolve({ claudeVersion })).resolves.toMatchObject({ verified: true });
      expect(claudeVersion).toHaveBeenCalledTimes(2);
    });

    it('refuses after a second timeout, without a third try', async () => {
      const claudeVersion = vi.fn(() => Promise.reject<string>(timedOut()));
      await expect(resolve({ claudeVersion })).rejects.toHaveProperty('code', 'version_timed_out');
      expect(claudeVersion).toHaveBeenCalledTimes(2);
    });

    it('still checks the version the second try reads', async () => {
      const claudeVersion = vi
        .fn(() => Promise.resolve('1.0.0'))
        .mockImplementationOnce(() => Promise.reject(timedOut()));
      await expect(resolve({ claudeVersion })).rejects.toHaveProperty('code', 'version_too_old');
    });

    it('does not retry any other failure', async () => {
      const failed = new WorkerCommandError('version_failed', 'claude --version failed');
      const claudeVersion = vi.fn(() => Promise.reject<string>(failed));
      await expect(resolve({ claudeVersion })).rejects.toBe(failed);
      expect(claudeVersion).toHaveBeenCalledTimes(1);
    });
  });

  it('antigravity and copilot resolve with verified: false', async () => {
    const agy = touch('path', 'agy.exe');
    const copilot = touch('path', 'copilot.exe');
    const env = pathEnv(path.join(dir, 'path'));
    await expect(resolveWorkerCommand('antigravity', { env })).resolves.toEqual({
      platform: 'antigravity',
      file: agy,
      args: ['acp'],
      extraEnv: {},
      verified: false,
    });
    await expect(resolveWorkerCommand('copilot', { env })).resolves.toEqual({
      platform: 'copilot',
      file: copilot,
      args: ['--acp'],
      extraEnv: {},
      verified: false,
    });
  });
});

describe('readClaudeVersion', () => {
  const run = (script: string, timeoutMs?: number) =>
    readClaudeVersion(process.execPath, ['-e', script], timeoutMs);

  it('returns what the program prints', async () => {
    await expect(run("process.stdout.write('9.9.9')")).resolves.toBe('9.9.9');
  });

  it('tells a timeout from a failure', async () => {
    await expect(run('setInterval(() => {}, 1000)', 300)).rejects.toHaveProperty(
      'code',
      'version_timed_out',
    );
    await expect(run('process.exit(3)')).rejects.toHaveProperty('code', 'version_failed');
    await expect(readClaudeVersion(path.join(dir, 'gone.exe'))).rejects.toHaveProperty(
      'code',
      'version_failed',
    );
  });
});

describe('UnverifiedPlatformError', () => {
  it('names the platform and the spike issue', () => {
    const error = new UnverifiedPlatformError('copilot');
    expect(error).toBeInstanceOf(Error);
    expect(error.name).toBe('UnverifiedPlatformError');
    expect(error.message).toBe('copilot workers are not verified yet (#174)');
  });
});
