import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { z } from 'zod';
import type { WorkerCommand } from '../exe-resolve.ts';

/**
 * What a Claude managed policy would set in a worker (#225, #230), with no
 * values: the top-level setting names of each source and of the merged
 * policy. A policy value can be a credential, so it never leaves the reading
 * process.
 */
const policyReport = z.object({
  /** Kinds of source the SDK says may hold policy and didn't load. */
  didNotLoad: z.array(z.string()),
  sources: z.array(
    z.object({ origin: z.string(), path: z.string().optional(), keys: z.array(z.string()) }),
  ),
  /** The top-level names of the merged policy (`effective`). */
  effective: z.array(z.string()),
});
export type PolicyReport = z.infer<typeof policyReport>;

/** Reads the policy a worker would start with: `command`'s SDK, run with `env`. */
export type ReadManagedPolicy = (
  command: WorkerCommand,
  env: NodeJS.ProcessEnv,
) => Promise<PolicyReport>;

/** Why a policy couldn't be read, safe for events and logs (#480). */
export type PolicyFailure =
  'sdk_missing' | 'reader_timed_out' | 'reader_failed' | 'bad_output' | 'did_not_load';

export class ManagedPolicyError extends Error {
  readonly kind: 'present' | 'unreadable';
  readonly code: PolicyFailure | undefined;

  constructor(kind: 'present' | 'unreadable', message: string, code?: PolicyFailure) {
    super(message);
    this.name = 'ManagedPolicyError';
    this.kind = kind;
    this.code = code;
  }
}

/**
 * Runs in a child with the worker's own environment, so the SDK resolves the
 * policy exactly as `claude-agent-acp`'s `applyManagedPolicyEnv()` will: the
 * same `resolveSettings({ settingSources: [] })` call, which reads
 * server-managed settings, `HKLM`, the managed-settings file and its drop-ins,
 * and `HKCU`. Prints top-level names only, never a value.
 */
const READER = `
import { pathToFileURL } from 'node:url';
const { resolveSettings } = await import(pathToFileURL(process.argv[1]).href);
const r = await resolveSettings({ settingSources: [] });
const keys = (s) => Object.keys(s ?? {});
const unloaded = r.machinePolicy ? r.machinePolicy.didNotLoad || [] : ['unreported'];
process.stdout.write(JSON.stringify({
  didNotLoad: unloaded,
  sources: r.sources.map((s) => ({ origin: s.policyOrigin ?? s.source, path: s.path, keys: keys(s.settings) })),
  effective: keys(r.effective),
}));
`;

/** The SDK next to the pinned adapter (`command.args[0]`), as that adapter imports it. */
function sdkEntry(command: WorkerCommand): string {
  const adapter = command.args[0];
  try {
    return createRequire(adapter ?? '').resolve('@anthropic-ai/claude-agent-sdk');
  } catch {
    throw new ManagedPolicyError(
      'unreadable',
      'managed policy could not be read: no SDK next to the adapter',
      'sdk_missing',
    );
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
          ? reject(
              new ManagedPolicyError(
                'unreadable',
                'managed policy could not be read: the reader failed',
                error.killed === true && typeof error.code !== 'string'
                  ? 'reader_timed_out'
                  : 'reader_failed',
              ),
            )
          : resolve(out),
    );
  });
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new ManagedPolicyError('unreadable', UNREADABLE, 'bad_output');
  }
  const report = policyReport.safeParse(parsed);
  if (!report.success) throw new ManagedPolicyError('unreadable', UNREADABLE, 'bad_output');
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
 * Throws if the policy can't be fully read, or if any source, or the merged
 * policy, sets anything at all (#230). Permission rules, hooks, MCP servers,
 * any `env` name and a `policyHelper` (which `resolveSettings` doesn't run)
 * can each loosen a worker, and `HKCU` needs no admin rights to write, so no
 * key is trusted. The error names the source and the top-level keys, never a
 * value.
 */
export function assertNoManagedPolicy(report: PolicyReport): void {
  if (report.didNotLoad.length > 0) {
    throw new ManagedPolicyError(
      'unreadable',
      `managed policy did not load from ${report.didNotLoad.join(', ')}`,
      'did_not_load',
    );
  }
  const all = [
    ...report.sources,
    { origin: 'the resolved policy', path: undefined, keys: report.effective },
  ];
  for (const { origin, path, keys } of all) {
    if (keys.length === 0) continue;
    const where = `${ORIGINS[origin] ?? origin}${path === undefined ? '' : ` ${path}`}`;
    throw new ManagedPolicyError('present', `managed policy (${where}) sets ${describeKeys(keys)}`);
  }
}

/** A setting-like name; anything else from a user-writable policy isn't printed. */
const SETTING_NAME = /^[A-Za-z][\w$.-]{0,63}$/;
const MAX_NAMES = 10;

function describeKeys(keys: readonly string[]): string {
  const shown = keys.filter((key) => SETTING_NAME.test(key)).slice(0, MAX_NAMES);
  const more = keys.length - shown.length;
  if (shown.length === 0) return `${more} unnamed setting${more === 1 ? '' : 's'}`;
  return more === 0 ? shown.join(', ') : `${shown.join(', ')} and ${more} more`;
}
