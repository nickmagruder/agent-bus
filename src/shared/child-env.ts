import type { WorkerPlatform } from './platform.ts';

/**
 * What a child process may see of the broker's environment. Codex's
 * app-server, the PowerShell lookup, `agy usage` and (Phase 5) worker CLIs
 * get only what a Windows program needs to find its profile and temp
 * folders: never the broker's Slack or platform tokens (#120 review, D-F).
 */
const CHILD_ENV_KEYS = [
  'SystemRoot',
  'SystemDrive',
  'windir',
  'ComSpec',
  'PATH',
  'PATHEXT',
  'TEMP',
  'TMP',
  'USERPROFILE',
  'USERNAME',
  'HOMEDRIVE',
  'HOMEPATH',
  'HOME',
  'APPDATA',
  'LOCALAPPDATA',
] as const;

/**
 * The allowlisted keys of `from`, plus `extraKeys`. Windows environment
 * names are case-insensitive ("Path", "PATH"), so matching is too.
 */
export function childEnv(
  from: NodeJS.ProcessEnv = process.env,
  extraKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const wanted = new Set([...CHILD_ENV_KEYS, ...extraKeys].map((key) => key.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(from)) {
    if (value !== undefined && wanted.has(key.toLowerCase())) env[key] = value;
  }
  return env;
}

/** Tells the agent-bus hook inside a worker to stay silent (Phase 5 Wave 2). */
export const HOOK_SKIP = 'AGENT_BUS_WORKER_HOOK_SKIP';

/**
 * The only names a worker's environment may add beyond `childEnv`'s, per
 * platform. Antigravity and Copilot grow theirs only after #174's spikes pass.
 */
export const WORKER_EXTRA_KEYS: Record<WorkerPlatform, readonly string[]> = {
  claude: ['CLAUDE_CODE_EXECUTABLE'],
  antigravity: [],
  copilot: [],
};

/**
 * Values a worker always runs with, per platform: set last by `workerEnv`, so
 * neither `from` nor `extra` can change them, and checked again before every
 * spawn (`assertWorkerEnvForced`). Claude Code loads the signed-in account's
 * claude.ai connectors whatever `mcpServers` says (`settingSources: []`
 * doesn't cover them); `ENABLE_CLAUDEAI_MCP_SERVERS=false` turns them off.
 */
export const WORKER_FORCED_ENV: Readonly<Record<WorkerPlatform, Readonly<Record<string, string>>>> =
  Object.freeze({
    claude: Object.freeze({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' }),
    antigravity: Object.freeze({}),
    copilot: Object.freeze({}),
  });

/**
 * A worker CLI's environment: `childEnv(from)`, the hook-skip flag, the
 * caller's `extra` values and the platform's `WORKER_FORCED_ENV`. No
 * `AGENT_BUS_TOKEN_*`, the worker's own included: that token reaches only the
 * agent-bus MCP server, through ACP (D-F). Throws, naming the key, if `extra`
 * holds a key the platform doesn't allow, or a forced one.
 */
export function workerEnv(
  platform: WorkerPlatform,
  options: { from?: NodeJS.ProcessEnv; extra?: Readonly<Record<string, string>> } = {},
): NodeJS.ProcessEnv {
  const forced = WORKER_FORCED_ENV[platform];
  const forcedNames = new Set(Object.keys(forced).map((key) => key.toLowerCase()));
  const allowed = new Set(WORKER_EXTRA_KEYS[platform].map((key) => key.toLowerCase()));
  // One snapshot, checked and then copied: an object whose keys change
  // between reads (a Proxy) can't show the check one set and the copy another.
  const extra = Object.entries(options.extra ?? {});
  for (const [key] of extra) {
    if (!allowed.has(key.toLowerCase()) || forcedNames.has(key.toLowerCase())) {
      throw new Error(`worker environment can't add ${key} for ${platform}`);
    }
  }
  const env = childEnv(options.from);
  // Defence in depth: the allowlist holds no token names today, but a key
  // added to it later must still never carry a bus token into a worker.
  // Forced names go too, in any case, so only the forced spelling remains.
  for (const key of Object.keys(env)) {
    if (/^agent_bus_token_/i.test(key) || forcedNames.has(key.toLowerCase())) {
      Reflect.deleteProperty(env, key);
    }
  }
  return { ...env, [HOOK_SKIP]: '1', ...Object.fromEntries(extra), ...forced };
}

/**
 * Throws `worker environment must set <NAME>=<forced value>` unless every
 * `WORKER_FORCED_ENV` value for `platform` is present, exactly once in any
 * case, with exactly its forced value. Fails closed if a caller built the
 * environment some other way. The values are fixed and public, so the
 * message may quote them.
 */
export function assertWorkerEnvForced(platform: WorkerPlatform, env: NodeJS.ProcessEnv): void {
  for (const [name, value] of Object.entries(WORKER_FORCED_ENV[platform])) {
    const seen = Object.entries(env).filter(([key]) => key.toLowerCase() === name.toLowerCase());
    if (seen.length !== 1 || seen[0]?.[0] !== name || seen[0][1] !== value) {
      throw new Error(`worker environment must set ${name}=${value}`);
    }
  }
}

/** Names that are, or look like, credentials, or that make a child log its input. */
function forbiddenEnvName(name: string): boolean {
  return (
    /^slack_/i.test(name) ||
    /^agent_bus_token_/i.test(name) ||
    /(TOKEN|SECRET|PASSWORD|API_KEY|PRIVATE_KEY)/i.test(name) ||
    // claude-agent-acp writes every logged argument, ACP params included, to a file (D-F).
    /^claude_agent_logs$/i.test(name)
  );
}

function holdsAny(value: string, secrets: readonly string[]): boolean {
  return secrets.some((secret) => secret.length > 0 && value.includes(secret));
}

/**
 * Throws `worker environment holds <NAME>` if `env` has a credential-like
 * name or a value containing any of `secrets` (every broker secret, the
 * worker's own token included). Messages name the key, never a value.
 */
export function assertWorkerEnvClean(env: NodeJS.ProcessEnv, secrets: readonly string[]): void {
  for (const [name, value] of Object.entries(env)) {
    if (forbiddenEnvName(name) || (value !== undefined && holdsAny(value, secrets))) {
      throw new Error(`worker environment holds ${name}`);
    }
  }
}

/** Throws `worker argv holds a secret` if any element contains one of `secrets`. */
export function assertArgvClean(argv: readonly string[], secrets: readonly string[]): void {
  if (argv.some((arg) => holdsAny(arg, secrets))) {
    throw new Error('worker argv holds a secret');
  }
}
