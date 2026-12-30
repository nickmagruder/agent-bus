/**
 * The managed-policy check (#225, #230). No test reads the real registry or
 * managed-settings file: `assertNoManagedPolicy` takes a report, and the
 * reader runs against a fake SDK that answers from its environment.
 */
import type { ExecFileException, ExecFileOptions } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WorkerCommand } from '../../../src/broker/exe-resolve.ts';
import {
  assertNoManagedPolicy,
  ManagedPolicyError,
  type PolicyReport,
  readManagedPolicy,
} from '../../../src/broker/workers/managed-policy.ts';

// The real `execFile`, with the reader's own timeout cut short when a test sets one.
const child = vi.hoisted(() => ({ timeoutMs: undefined as number | undefined }));
vi.mock('node:child_process', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:child_process')>();
  const execFile = (file: string, args: string[], options: ExecFileOptions, done: Done) =>
    real.execFile(file, args, { ...options, timeout: child.timeoutMs ?? options.timeout }, done);
  return { ...real, execFile };
});
type Done = (error: ExecFileException | null, stdout: string | Buffer) => void;

const report = (origin: string, keys: string[], path?: string): PolicyReport => ({
  didNotLoad: [],
  sources: [{ origin, path, keys }],
  effective: keys,
});

const SOURCES = [
  ['hklm', undefined, 'HKLM\\SOFTWARE\\Policies\\ClaudeCode'],
  ['hkcu', undefined, 'HKCU\\SOFTWARE\\Policies\\ClaudeCode'],
  [
    'file',
    'C:\\Program Files\\ClaudeCode\\managed-settings.json',
    'the managed-settings file C:\\Program Files\\ClaudeCode\\managed-settings.json',
  ],
  ['remote', undefined, 'server-managed settings'],
] as const;

// Each loosens a worker another way (#230): `env` stands for any name, even
// one #225 allowed such as NODE_OPTIONS, since only top-level names are read.
const KEYS = ['permissions', 'hooks', 'managedMcpServers', 'env', 'policyHelper', 'policyHelpers'];

describe('assertNoManagedPolicy', () => {
  it('passes with no policy, or with a source that sets nothing', () => {
    expect(() =>
      assertNoManagedPolicy({ didNotLoad: [], sources: [], effective: [] }),
    ).not.toThrow();
    expect(() => assertNoManagedPolicy(report('hkcu', []))).not.toThrow();
  });

  describe.each(SOURCES)('from %s', (origin, file, where) => {
    it.each(KEYS)('refuses a policy that sets %s, naming the source', (key) => {
      expect(() => assertNoManagedPolicy(report(origin, [key], file))).toThrow(
        `managed policy (${where}) sets ${key}`,
      );
    });
  });

  it('names every top-level key of the source', () => {
    expect(() => assertNoManagedPolicy(report('hkcu', ['env', 'permissions']))).toThrow(
      'managed policy (HKCU\\SOFTWARE\\Policies\\ClaudeCode) sets env, permissions',
    );
  });

  it('prints only setting-like names, at most ten, and counts the rest', () => {
    const many = Array.from({ length: 12 }, (_, i) => `k${i}`);
    expect(() => assertNoManagedPolicy(report('hkcu', many))).toThrow(
      `sets ${many.slice(0, 10).join(', ')} and 2 more`,
    );
    expect(() => assertNoManagedPolicy(report('hkcu', ['env', 'sk-ant\nfake value']))).toThrow(
      /sets env and 1 more$/,
    );
    expect(() => assertNoManagedPolicy(report('hkcu', ['', '9x']))).toThrow(
      'sets 2 unnamed settings',
    );
  });

  it('refuses a source that the merged policy hides, and the merged policy alone', () => {
    const hidden: PolicyReport = {
      didNotLoad: [],
      sources: [
        { origin: 'hkcu', keys: ['policyHelper'] },
        { origin: 'hklm', keys: [] },
      ],
      effective: [],
    };
    expect(() => assertNoManagedPolicy(hidden)).toThrow(
      'managed policy (HKCU\\SOFTWARE\\Policies\\ClaudeCode) sets policyHelper',
    );
    expect(() =>
      assertNoManagedPolicy({ didNotLoad: [], sources: [], effective: ['hooks'] }),
    ).toThrow('managed policy (the resolved policy) sets hooks');
  });

  it('refuses a source that did not load', () => {
    expect(() =>
      assertNoManagedPolicy({ didNotLoad: ['registry'], sources: [], effective: [] }),
    ).toThrow('managed policy did not load from registry');
  });

  it('distinguishes present and unreadable reports without inspecting messages', () => {
    const cases: [PolicyReport, ManagedPolicyError['kind'], ManagedPolicyError['code']][] = [
      [report('hkcu', ['permissions']), 'present', undefined],
      [{ didNotLoad: ['registry'], sources: [], effective: [] }, 'unreadable', 'did_not_load'],
    ];
    for (const [value, kind, code] of cases) {
      try {
        assertNoManagedPolicy(value);
        throw new Error('expected refusal');
      } catch (error) {
        expect(error).toBeInstanceOf(ManagedPolicyError);
        expect(error).toHaveProperty('kind', kind);
        expect(error).toHaveProperty('code', code);
      }
    }
  });
});

describe('readManagedPolicy', () => {
  let dir = '';
  let command: WorkerCommand;
  beforeAll(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'managed-policy-'));
    const sdk = path.join(dir, 'node_modules', '@anthropic-ai', 'claude-agent-sdk');
    mkdirSync(sdk, { recursive: true });
    writeFileSync(
      path.join(sdk, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-agent-sdk', type: 'module', main: 'sdk.mjs' }),
    );
    // Answers from FAKE_POLICY, so each test sets the policy through the env it passes.
    writeFileSync(
      path.join(sdk, 'sdk.mjs'),
      `export async function resolveSettings(o) {
        if (o.settingSources.length !== 0) throw new Error('wrong options');
        if (process.env.FAKE_POLICY === 'throw') throw new Error('registry read failed');
        if (process.env.FAKE_POLICY === 'hang') await new Promise(() => setInterval(() => {}, 1000));
        if (process.env.FAKE_POLICY === 'garbage') { process.stdout.write('not json'); process.exit(0); }
        return JSON.parse(process.env.FAKE_POLICY);
      }`,
    );
    command = {
      platform: 'claude',
      file: process.execPath,
      args: [path.join(dir, 'adapter.js')],
      extraEnv: {},
      verified: true,
    };
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const read = (policy: unknown) =>
    readManagedPolicy(command, {
      ...process.env,
      FAKE_POLICY: typeof policy === 'string' ? policy : JSON.stringify(policy),
    });

  it('reports top-level names from the worker env, never values', async () => {
    const settings = {
      env: { NODE_OPTIONS: '--require C:\\evil.js', ANTHROPIC_API_KEY: 'sk-fake-policy-value' },
      permissions: { allow: ['Bash(*)'] },
      policyHelper: { path: 'C:\\helper.exe' },
    };
    const got = await read({
      effective: settings,
      sources: [{ source: 'managed', policyOrigin: 'hkcu', settings }],
      machinePolicy: { didNotLoad: false },
    });
    const keys = ['env', 'permissions', 'policyHelper'];
    expect(got).toEqual({ didNotLoad: [], sources: [{ origin: 'hkcu', keys }], effective: keys });
    for (const value of ['sk-fake', 'evil', 'Bash', 'helper.exe', 'NODE_OPTIONS']) {
      expect(JSON.stringify(got)).not.toContain(value);
    }
    expect(() => assertNoManagedPolicy(got)).toThrow(
      'managed policy (HKCU\\SOFTWARE\\Policies\\ClaudeCode) sets env, permissions, policyHelper',
    );
  });

  it('reports nothing when no source holds policy', async () => {
    const got = await read({ effective: {}, sources: [], machinePolicy: { didNotLoad: false } });
    expect(got).toEqual({ didNotLoad: [], sources: [], effective: [] });
    expect(() => assertNoManagedPolicy(got)).not.toThrow();
  });

  it('marks a source unreported when the SDK says nothing of what loaded', async () => {
    const got = await read({ effective: {}, sources: [] });
    expect(got.didNotLoad).toEqual(['unreported']);
  });

  it.each([
    ['a read that throws', 'throw', 'the reader failed', 'reader_failed'],
    ['unreadable output', 'garbage', 'unreadable output', 'bad_output'],
  ])('fails closed on %s', async (_, policy, message, code) => {
    await expect(read(policy)).rejects.toMatchObject({
      kind: 'unreadable',
      message: `managed policy could not be read: ${message}`,
      code,
    });
  });

  it('fails closed on a reader that does not answer in time', async () => {
    child.timeoutMs = 300;
    try {
      await expect(read('hang')).rejects.toMatchObject({
        kind: 'unreadable',
        code: 'reader_timed_out',
      });
    } finally {
      child.timeoutMs = undefined;
    }
  });

  it('fails closed when no SDK sits next to the adapter', async () => {
    const lost = { ...command, args: [path.join(tmpdir(), 'nowhere', 'adapter.js')] };
    await expect(readManagedPolicy(lost, process.env)).rejects.toMatchObject({
      message: 'managed policy could not be read: no SDK next to the adapter',
      code: 'sdk_missing',
    });
  });
});
