import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CLAUDE_ACP } from '../../src/broker/exe-resolve.ts';

const project = new URL('../../workers/claude-acp/', import.meta.url);

interface LockEntry {
  version?: string;
  integrity?: string;
  resolved?: string;
  hasInstallScript?: boolean;
  optional?: boolean;
}

interface ScoreFile {
  floor: { supplyChain: number; vulnerability: number };
  exceptions: Record<string, string>;
  packages: Record<string, { supplyChain: number; vulnerability: number }>;
}

/** The packages `npm run workers:install` installs (`--omit=optional`), as `name@version`. */
function installed(): string[] {
  const lock = readJson('package-lock.json') as { packages: Record<string, LockEntry> };
  const names = new Set<string>();
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (key === '' || entry.optional === true) continue;
    names.add(`${key.replace(/^.*node_modules\//, '')}@${entry.version ?? '?'}`);
  }
  return [...names].sort();
}

/** Below Socket's floor, accepted by Nick on 2026-12-10 (docs/phase-5.md); nothing else may be. */
const EXCEPTIONS = [
  '@anthropic-ai/sdk@1.19.0',
  'es-define-property@1.0.1',
  'function-bind@1.1.2',
  'gopd@1.2.0',
  'has-symbols@1.1.0',
  'hasown@2.0.4',
  'object-assign@4.1.1',
  'safer-buffer@2.1.2',
  'side-channel@1.1.1',
];

function readJson(name: string): unknown {
  return JSON.parse(readFileSync(new URL(name, project), 'utf8'));
}

describe('claude-acp pin', () => {
  it('pins the vetted adapter version exactly', () => {
    const pkg = readJson('package.json') as {
      private?: boolean;
      dependencies?: Record<string, string>;
    };
    expect(pkg.private).toBe(true);
    expect(pkg.dependencies).toEqual({ [CLAUDE_ACP.name]: CLAUDE_ACP.version });
    expect(CLAUDE_ACP.version).toBe('0.117.0');
  });

  it('locks the adapter to the vetted version and integrity', () => {
    const lock = readJson('package-lock.json') as { packages: Record<string, LockEntry> };
    const entry = lock.packages[`node_modules/${CLAUDE_ACP.name}`];
    expect(entry?.version).toBe('0.117.0');
    expect(entry?.integrity).toBe(CLAUDE_ACP.integrity);
    expect(CLAUDE_ACP.integrity).toBe(
      'sha512-t6ksyGp49JeYF+OMWAbljaNMeCjEd8WQFCT5iddwdauGBCgJ9PAmP2eFtfsleGks4/q8eD2C7EkAEhlwxLfaDg==',
    );
  });

  it('fetches every package from the npm registry with a sha512 integrity', () => {
    const lock = readJson('package-lock.json') as { packages: Record<string, LockEntry> };
    const bad = Object.entries(lock.packages)
      .filter(([key]) => key !== '')
      .filter(
        ([key, entry]) =>
          !entry.resolved?.startsWith(
            `https://registry.npmjs.org/${key.replace(/^.*node_modules\//, '')}/-/`,
          ) || !entry.integrity?.startsWith('sha512-'),
      )
      .map(([key]) => key);
    expect(bad).toEqual([]);
  });

  it('locks @anthropic-ai/sdk to the integrity recorded in docs/phase-5.md', () => {
    const lock = readJson('package-lock.json') as { packages: Record<string, LockEntry> };
    expect(lock.packages['node_modules/@anthropic-ai/sdk']?.integrity).toBe(
      'sha512-k+5pHVjumxh3IXSOjs9CK50q5S2CESgFyKkB+XtHegXMtdjh8Z3CsgYjZ3kOz6U93e5albZyRk4e7pgUqtoibw==',
    );
  });

  it('has no package with an install script', () => {
    const lock = readJson('package-lock.json') as { packages: Record<string, LockEntry> };
    const withScripts = Object.entries(lock.packages)
      .filter(([, entry]) => entry.hasInstallScript === true)
      .map(([name]) => name);
    expect(withScripts).toEqual([]);
  });

  it('pins @anthropic-ai/sdk to 1.19.0 through overrides', () => {
    const pkg = readJson('package.json') as { overrides?: Record<string, string> };
    expect(pkg.overrides).toEqual({ '@anthropic-ai/sdk': '1.19.0' });
    expect(installed().filter((name) => name.startsWith('@anthropic-ai/sdk@'))).toEqual([
      '@anthropic-ai/sdk@1.19.0',
    ]);
  });

  it('installs only packages scored by Socket, at the scored versions', () => {
    const scores = readJson('socket-scores.json') as ScoreFile;
    expect(installed()).toEqual(Object.keys(scores.packages).sort());
  });

  it('has nothing below the floor but the named exceptions, each still installed', () => {
    const scores = readJson('socket-scores.json') as ScoreFile;
    expect(scores.floor).toEqual({ supplyChain: 90, vulnerability: 100 });
    const below = Object.entries(scores.packages)
      .filter(
        ([, score]) =>
          score.supplyChain < scores.floor.supplyChain ||
          score.vulnerability < scores.floor.vulnerability,
      )
      .map(([name]) => name)
      .sort();
    expect(below).toEqual(EXCEPTIONS);
    expect(Object.keys(scores.exceptions).sort()).toEqual(EXCEPTIONS);
    for (const name of EXCEPTIONS) expect(installed()).toContain(name);
  });
});
