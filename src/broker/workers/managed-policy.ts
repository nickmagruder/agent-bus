import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { z } from 'zod';
import {
  forbiddenEnvName,
  HOOK_SKIP,
  WORKER_EXTRA_KEYS,
  WORKER_FORCED_ENV,
} from '../../shared/child-env.ts';
import type { WorkerCommand } from '../exe-resolve.ts';

/**
 * What a Claude managed policy's `env` would set in a worker (#225), with no
 * values: each name and whether its value is exactly `false`. A policy
 * value can be a credential, so it never leaves the reading process.
 */
const policyEnv = z.array(z.tuple([z.string(), z.boolean()]));
const policyReport = z.object({
  /** Kinds of source the SDK says may hold policy and didn't load. */
  didNotLoad: z.array(z.string()),
  sources: z.array(z.object({ origin: z.string(), path: z.string().optional(), env: policyEnv })),
  /** The merged `env` the adapter applies (`effective.env`). */
  effective: policyEnv,
});
export type PolicyReport = z.infer<typeof policyReport>;

/** Reads the policy a worker would start with: `command`'s SDK, run with `env`. */
export type ReadManagedPolicy = (
  command: WorkerCommand,
  env: NodeJS.ProcessEnv,
) => Promise<PolicyReport>;

/**
 * Runs in a child with the worker's own environment, so the SDK resolves the
 * policy exactly as `claude-agent-acp`'s `applyManagedPolicyEnv()` will: the
 * same `resolveSettings({ settingSources: [] })` call, which reads
 * server-managed settings, `HKLM`, the managed-settings file and its drop-ins,
 * and `HKCU`. Prints names and `=== 'false'` only, never a value.
 */
const READER = `
import { pathToFileURL } from 'node:url';
const { resolveSettings } = await import(pathToFileURL(process.argv[1]).href);
const r = await resolveSettings({ settingSources: [] });
const env = (s) => Object.entries(s?.env ?? {}).map(([n, v]) => [n, v === 'false']);
const unloaded = r.machinePolicy ? r.machinePolicy.didNotLoad || [] : ['unreported'];
process.stdout.write(JSON.stringify({
  didNotLoad: unloaded,
  sources: r.sources.map((s) => ({ origin: s.policyOrigin ?? s.source, path: s.path, env: env(s.settings) })),
  effective: env(r.effective),
}));
`;

/** The SDK next to the pinned adapter (`command.args[0]`), as that adapter imports it. */
function sdkEntry(command: WorkerCommand): string {
  const adapter = command.args[0];
  try {
    return createRequire(adapter ?? '').resolve('@anthropic-ai/claude-agent-sdk');
  } catch {
    throw new Error('managed policy could not be read: no SDK next to the adapter');
  }
}

/**
 * The production reader. Any failure (the SDK missing, a throw, a timeout,
 * output that doesn't parse) rejects: the caller fails closed. Messages never
 * carry the child's output, which could hold a policy value.
 */
export const readManagedPolicy: ReadManagedPolicy = async (command, env) => {
  const sdk = sdkEntry(command);
  const stdout = await new Promise<string>((resolve, reject) => {
    execFile(
      command.file,
      ['--input-type=module', '-e', READER, sdk],
      { env, shell: false, windowsHide: true, timeout: 30_000, maxBuffer: 1024 * 1024 },
      (error, out) =>
        error
          ? reject(new Error('managed policy could not be read: the reader failed'))
          : resolve(out),
    );
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(UNREADABLE);
  }
  const report = policyReport.safeParse(parsed);
  if (!report.success) throw new Error(UNREADABLE);
  return report.data;
};

const UNREADABLE = 'managed policy could not be read: unreadable output';

const ORIGINS: Record<string, string> = {
  hklm: 'HKLM\\SOFTWARE\\Policies\\ClaudeCode',
  hkcu: 'HKCU\\SOFTWARE\\Policies\\ClaudeCode',
  file: 'the managed-settings file',
  remote: 'server-managed settings',
};

/**
 * Throws, naming the variable and the source but never the value, if the
 * policy can't be fully read, sets a forced name (`ENABLE_CLAUDEAI_MCP_SERVERS`
 * in any case) to anything but `false`, or sets any other name the adapter
 * forces, adds or strips (bus tokens, `CLAUDE_AGENT_LOGS`, credentials).
 */
export function assertPolicyEnvSafe(report: PolicyReport): void {
  if (report.didNotLoad.length > 0) {
    throw new Error(`managed policy did not load from ${report.didNotLoad.join(', ')}`);
  }
  const forced = new Set(Object.keys(WORKER_FORCED_ENV.claude).map((n) => n.toLowerCase()));
  const reserved = new Set([HOOK_SKIP, ...WORKER_EXTRA_KEYS.claude].map((n) => n.toLowerCase()));
  const all = [
    ...report.sources,
    { origin: 'the resolved policy', path: undefined, env: report.effective },
  ];
  for (const { origin, path, env } of all) {
    const where = `${ORIGINS[origin] ?? origin}${path === undefined ? '' : ` ${path}`}`;
    for (const [name, isFalse] of env) {
      const lower = name.toLowerCase();
      if (forced.has(lower) ? !isFalse : reserved.has(lower) || forbiddenEnvName(name)) {
        throw new Error(`managed policy (${where}) sets ${name}`);
      }
    }
  }
}
