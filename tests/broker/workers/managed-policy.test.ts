/**
 * The managed-policy check (#225). No test reads the real registry or
 * managed-settings file: `assertPolicyEnvSafe` takes a report, and the
 * reader runs against a fake SDK that answers from its environment.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { WorkerCommand } from '../../../src/broker/exe-resolve.ts';
import {
  assertPolicyEnvSafe,
  type PolicyReport,
  readManagedPolicy,
} from '../../../src/broker/workers/managed-policy.ts';

const report = (origin: string, env: [string, boolean][], path?: string): PolicyReport => ({
  didNotLoad: [],
  sources: [{ origin, path, env }],
  effective: env,
});

describe('assertPolicyEnvSafe', () => {
  it('passes with no policy, or with connectors set to false in any case', () => {
    expect(() => assertPolicyEnvSafe(report('hkcu', []))).not.toThrow();
    for (const name of ['ENABLE_CLAUDEAI_MCP_SERVERS', 'enable_claudeai_mcp_servers']) {
      expect(() => assertPolicyEnvSafe(report('hklm', [[name, true]]))).not.toThrow();
    }
    expect(() => assertPolicyEnvSafe(report('file', [['MY_SETTING', false]]))).not.toThrow();
  });

  it.each([
    ['hklm', undefined, 'HKLM\\SOFTWARE\\Policies\\ClaudeCode'],
    ['hkcu', undefined, 'HKCU\\SOFTWARE\\Policies\\ClaudeCode'],
    [
      'file',
      'C:\\Program Files\\ClaudeCode\\managed-settings.json',
      'the managed-settings file C:\\Program Files\\ClaudeCode\\managed-settings.json',
    ],
    ['remote', undefined, 'server-managed settings'],
  ])('refuses connectors turned on from %s, naming the source', (origin, file, where) => {
    for (const name of ['ENABLE_CLAUDEAI_MCP_SERVERS', 'Enable_ClaudeAI_MCP_Servers']) {
      expect(() => assertPolicyEnvSafe(report(origin, [[name, false]], file))).toThrow(
        `managed policy (${where}) sets ${name}`,
      );
    }
  });

  it.each([
    'AGENT_BUS_TOKEN_CLAUDE',
    'agent_bus_token_codex',
    'CLAUDE_AGENT_LOGS',
    'SLACK_BOT_TOKEN',
    'ANTHROPIC_API_KEY',
    'CLAUDE_CODE_EXECUTABLE',
    'AGENT_BUS_WORKER_HOOK_SKIP',
  ])('refuses a policy that sets %s', (name) => {
    expect(() => assertPolicyEnvSafe(report('hkcu', [[name, false]]))).toThrow(
      `managed policy (HKCU\\SOFTWARE\\Policies\\ClaudeCode) sets ${name}`,
    );
  });

  it('checks the merged env too, and refuses a source that did not load', () => {
    const merged: PolicyReport = {
      didNotLoad: [],
      sources: [],
      effective: [['CLAUDE_AGENT_LOGS', false]],
    };
    expect(() => assertPolicyEnvSafe(merged)).toThrow(
      'managed policy (the resolved policy) sets CLAUDE_AGENT_LOGS',
    );
    expect(() =>
      assertPolicyEnvSafe({ didNotLoad: ['registry'], sources: [], effective: [] }),
    ).toThrow('managed policy did not load from registry');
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

  it('reports names and "is false" from the worker env, never values', async () => {
    const env = { ENABLE_CLAUDEAI_MCP_SERVERS: 'true', ANTHROPIC_API_KEY: 'sk-fake-policy-value' };
    const got = await read({
      effective: { env },
      sources: [{ source: 'managed', policyOrigin: 'hkcu', settings: { env } }],
      machinePolicy: { didNotLoad: false },
    });
    expect(got).toEqual({
      didNotLoad: [],
      sources: [
        {
          origin: 'hkcu',
          env: [
            ['ENABLE_CLAUDEAI_MCP_SERVERS', false],
            ['ANTHROPIC_API_KEY', false],
          ],
        },
      ],
      effective: [
        ['ENABLE_CLAUDEAI_MCP_SERVERS', false],
        ['ANTHROPIC_API_KEY', false],
      ],
    });
    expect(JSON.stringify(got)).not.toContain('sk-fake');
  });

  it('marks a source unreported when the SDK says nothing of what loaded', async () => {
    const got = await read({ effective: {}, sources: [] });
    expect(got.didNotLoad).toEqual(['unreported']);
  });

  it.each([
    ['a read that throws', 'throw', 'managed policy could not be read: the reader failed'],
    ['unreadable output', 'garbage', 'managed policy could not be read: unreadable output'],
  ])('fails closed on %s', async (_, policy, message) => {
    await expect(read(policy)).rejects.toThrow(message);
  });

  it('fails closed when no SDK sits next to the adapter', async () => {
    const lost = { ...command, args: [path.join(tmpdir(), 'nowhere', 'adapter.js')] };
    await expect(readManagedPolicy(lost, process.env)).rejects.toThrow(
      'managed policy could not be read: no SDK next to the adapter',
    );
  });
});
