import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { packageProblems } from '../../scripts/check-packages.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-check-packages-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const lock = (packages: Record<string, unknown>) =>
  writeFile(path.join(dir, 'package-lock.json'), JSON.stringify({ packages }));

async function install(location: string, version: string): Promise<void> {
  await mkdir(path.join(dir, location), { recursive: true });
  await writeFile(path.join(dir, location, 'package.json'), JSON.stringify({ version }));
}

describe('packageProblems', () => {
  it('accepts packages that match, nested ones included', async () => {
    await lock({
      '': { version: '1.0.0' },
      'node_modules/a': { version: '1.2.3' },
      'node_modules/a/node_modules/@s/b': { version: '2.0.0' },
    });
    await install('node_modules/a', '1.2.3');
    await install('node_modules/a/node_modules/@s/b', '2.0.0');
    expect(packageProblems(dir)).toEqual([]);
  });

  it('names each package that is older or missing', async () => {
    await lock({
      'node_modules/old': { version: '2.0.0' },
      'node_modules/gone': { version: '3.0.0', dev: true },
    });
    await install('node_modules/old', '1.9.0');
    expect(packageProblems(dir)).toEqual([
      'node_modules/old: 1.9.0, expected 2.0.0',
      'node_modules/gone: missing, expected 3.0.0',
    ]);
  });

  it('allows a missing optional package but not one with another version', async () => {
    await lock({
      'node_modules/other-os': { version: '1.0.0', optional: true },
      'node_modules/this-os': { version: '1.0.0', optional: true },
    });
    await install('node_modules/this-os', '0.9.0');
    expect(packageProblems(dir)).toEqual(['node_modules/this-os: 0.9.0, expected 1.0.0']);
  });

  it('throws on a lockfile without a package list', async () => {
    await writeFile(path.join(dir, 'package-lock.json'), '{}');
    expect(() => packageProblems(dir)).toThrow('has no "packages"');
  });
});
