import { execFile, type ExecFileException } from 'node:child_process';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from '../shared/child-env.ts';
import type { WorkerPlatform } from '../shared/platform.ts';
import { errorMessage } from './log.ts';

/**
 * The Claude ACP adapter #174 vetted (Phase 5 Wave 2, #175). It lives in its
 * own npm project, `workers/claude-acp/`, installed with
 * `npm run workers:install`; moving off this version means re-vetting it.
 */
export const CLAUDE_ACP = {
  name: '@agentclientprotocol/claude-agent-acp',
  version: '0.117.0',
  integrity:
    'sha512-t6ksyGp49JeYF+OMWAbljaNMeCjEd8WQFCT5iddwdauGBCgJ9PAmP2eFtfsleGks4/q8eD2C7EkAEhlwxLfaDg==',
  minClaudeCli: '2.1.328',
  protocolVersion: 1,
} as const;

/** How to start one platform's worker CLI. Never through a shell. */
export interface WorkerCommand {
  platform: WorkerPlatform;
  file: string;
  args: readonly string[];
  /** Values for `workerEnv`'s `extra`; only names in `WORKER_EXTRA_KEYS`. */
  extraEnv: Readonly<Record<string, string>>;
  /** False until #174's spikes pass for the platform; unverified ones never run. */
  verified: boolean;
}

/** A platform whose worker CLI hasn't passed #174's spikes. */
export class UnverifiedPlatformError extends Error {
  constructor(platform: WorkerPlatform) {
    super(`${platform} workers are not verified yet (#174)`);
    this.name = 'UnverifiedPlatformError';
  }
}

/**
 * Why a worker's command couldn't be resolved, as fixed text without paths:
 * the code goes in events and logs (#480), the text in a Slack reply.
 */
export const COMMAND_FAILURES = {
  not_found: "the platform's .exe is not on PATH and its AGENT_BUS_*_EXE variable is not set",
  bad_override: "the platform's AGENT_BUS_*_EXE variable is not usable",
  version_timed_out: 'claude --version did not answer in time, twice',
  version_failed: 'claude --version failed',
  version_too_old: `claude.exe must be ${CLAUDE_ACP.minClaudeCli} or newer`,
  adapter_missing: 'the Claude ACP adapter is not installed; run npm run workers:install',
  adapter_mismatch: 'the Claude ACP adapter is not the pinned one; run npm run workers:install',
} as const;
export type CommandFailure = keyof typeof COMMAND_FAILURES;

/** A failure with a known cause. The message may name local paths; `code` never does. */
export class WorkerCommandError extends Error {
  readonly code: CommandFailure;

  constructor(code: CommandFailure, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorkerCommandError';
    this.code = code;
  }
}

/** Scripts Windows would run through an interpreter, named so the error says why. */
const SHIMS = new Set(['.cmd', '.bat', '.ps1']);

function checkExtension(file: string): void {
  const ext = path.extname(file).toLowerCase();
  if (SHIMS.has(ext)) throw new Error(`refusing shim ${ext}: ${path.basename(file)}`);
  if (ext !== '.exe') throw new Error(`not an .exe: ${path.basename(file)}`);
}

/**
 * `file` as a native executable: absolute, not a UNC or device path, `.exe`
 * before and after following links, and an existing file. Returns the real
 * path; throws naming the rule broken.
 */
export function checkNativeExe(file: string): string {
  if (/^[\\/]{2}/.test(file)) throw new Error(`UNC or device path: ${file}`);
  if (!path.isAbsolute(file)) throw new Error(`not an absolute path: ${file}`);
  // A colon past `C:` names an NTFS alternate data stream (`evil.cmd:s.exe`).
  if (file.indexOf(':', /^[A-Za-z]:/.test(file) ? 2 : 0) !== -1) {
    throw new Error(`alternate data stream: ${file}`);
  }
  checkExtension(file);
  if (!existsSync(file)) throw new Error(`does not exist: ${file}`);
  // The native call expands 8.3 short names (`TOOL~1.EXE` for `tool.exex`)
  // and shows a mapped network drive as a UNC path, which the JS one doesn't.
  const real = realpathSync.native(file);
  if (/^[\\/]{2}/.test(real)) throw new Error(`UNC or device path: ${real}`);
  checkExtension(real);
  if (!statSync(real).isFile()) throw new Error(`not a file: ${file}`);
  return real;
}

/**
 * The first `name` on `PATH` (any case of the variable's name) that passes
 * `checkNativeExe`. Empty and relative entries are skipped, so the current
 * folder is never searched.
 */
export function findExeOnPath(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  for (const folder of pathValue.split(path.delimiter)) {
    if (!folder || !path.isAbsolute(folder)) continue;
    try {
      return checkNativeExe(path.join(folder, name));
    } catch {
      // Not here, or not a native exe: keep looking.
    }
  }
  return undefined;
}

const PLATFORM_EXE: Record<WorkerPlatform, { variable: string; name: string; args: string[] }> = {
  claude: { variable: 'AGENT_BUS_CLAUDE_EXE', name: 'claude.exe', args: [] },
  antigravity: { variable: 'AGENT_BUS_ANTIGRAVITY_EXE', name: 'agy.exe', args: ['acp'] },
  copilot: { variable: 'AGENT_BUS_COPILOT_EXE', name: 'copilot.exe', args: ['--acp'] },
};

/** The platform's CLI: its override if set, even to "" (never falling back), else `PATH`. */
function findPlatformExe(platform: WorkerPlatform, env: NodeJS.ProcessEnv): string {
  const { variable, name } = PLATFORM_EXE[platform];
  // Windows environment names are case-insensitive; a copied env object isn't.
  const values = new Set(
    Object.entries(env)
      .filter(([key, value]) => key.toLowerCase() === variable.toLowerCase() && value !== undefined)
      .map(([, value]) => value),
  );
  if (values.size > 1) {
    throw new WorkerCommandError(
      'bad_override',
      `${variable} is set more than once, with different values`,
    );
  }
  const [override] = values;
  if (override !== undefined) {
    try {
      return checkNativeExe(override);
    } catch (error) {
      throw new WorkerCommandError(
        'bad_override',
        `${variable} is not usable: ${errorMessage(error)}`,
        { cause: error },
      );
    }
  }
  const found = findExeOnPath(name, env);
  if (found === undefined) {
    throw new WorkerCommandError(
      'not_found',
      `${name} is not on PATH; set ${variable} to its full path`,
    );
  }
  return found;
}

/** True for `execFile`'s own timeout: only that kills the child without an error code. */
export function execTimedOut(error: ExecFileException): boolean {
  return error.killed === true && typeof error.code !== 'string';
}

/**
 * `claude --version`, without a shell and with the stripped environment.
 * `args` and `timeoutMs` are for tests.
 */
export function readClaudeVersion(
  exe: string,
  args: readonly string[] = ['--version'],
  timeoutMs = 15_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      exe,
      args,
      { shell: false, windowsHide: true, timeout: timeoutMs, env: childEnv(), encoding: 'utf8' },
      (error, stdout) => {
        if (!error) {
          resolve(stdout);
          return;
        }
        reject(
          new WorkerCommandError(
            execTimedOut(error) ? 'version_timed_out' : 'version_failed',
            `claude --version failed: ${error.message}`,
          ),
        );
      },
    );
  });
}

/** Asks once more after a timeout: a busy PC can hold up a check that takes under a second. */
async function versionWithRetry(read: (exe: string) => Promise<string>, exe: string) {
  try {
    return await read(exe);
  } catch (error) {
    if (!(error instanceof WorkerCommandError) || error.code !== 'version_timed_out') throw error;
    return read(exe);
  }
}

function parseVersion(text: string): [number, number, number] | undefined {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(text);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : undefined;
}

function atLeast(version: [number, number, number], min: [number, number, number]): boolean {
  for (let i = 0; i < 3; i++) {
    if (version[i] !== min[i]) return (version[i] ?? 0) > (min[i] ?? 0);
  }
  return true;
}

/** The pinned adapter's entry file, after checking its `package.json`. */
function claudeAdapterEntry(repoRoot: string): string {
  const folder = path.join(
    repoRoot,
    'workers',
    'claude-acp',
    'node_modules',
    ...CLAUDE_ACP.name.split('/'),
  );
  const entry = path.join(folder, 'dist', 'index.js');
  const manifest = path.join(folder, 'package.json');
  if (!existsSync(manifest) || !existsSync(entry)) {
    throw new WorkerCommandError('adapter_missing', COMMAND_FAILURES.adapter_missing);
  }
  const pkg = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown; version?: unknown };
  if (pkg.name !== CLAUDE_ACP.name) {
    throw new WorkerCommandError(
      'adapter_mismatch',
      `workers/claude-acp holds ${String(pkg.name)}, not ${CLAUDE_ACP.name}`,
    );
  }
  if (pkg.version !== CLAUDE_ACP.version) {
    throw new WorkerCommandError(
      'adapter_mismatch',
      `workers/claude-acp holds ${CLAUDE_ACP.name} ${String(pkg.version)}, not ${CLAUDE_ACP.version}; run npm run workers:install`,
    );
  }
  return entry;
}

const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

/**
 * How to start `platform`'s worker. Claude runs the pinned adapter under
 * this Node with `CLAUDE_CODE_EXECUTABLE` set to a `claude.exe` at or above
 * `CLAUDE_ACP.minClaudeCli`; Antigravity and Copilot resolve but stay
 * unverified. `nodeExe` (default `process.execPath`) is for tests.
 */
export async function resolveWorkerCommand(
  platform: WorkerPlatform,
  options: {
    env?: NodeJS.ProcessEnv;
    repoRoot?: string;
    nodeExe?: string;
    claudeVersion?: (exe: string) => Promise<string>;
  } = {},
): Promise<WorkerCommand> {
  const env = options.env ?? process.env;
  const exe = findPlatformExe(platform, env);
  if (platform !== 'claude') {
    return {
      platform,
      file: exe,
      args: [...PLATFORM_EXE[platform].args],
      extraEnv: {},
      verified: false,
    };
  }
  const versionText = await versionWithRetry(
    options.claudeVersion ?? ((file) => readClaudeVersion(file)),
    exe,
  );
  const version = parseVersion(versionText);
  const min = parseVersion(CLAUDE_ACP.minClaudeCli);
  if (!version || !min || !atLeast(version, min)) {
    throw new WorkerCommandError('version_too_old', COMMAND_FAILURES.version_too_old);
  }
  const entry = claudeAdapterEntry(options.repoRoot ?? REPO_ROOT);
  return {
    platform,
    file: checkNativeExe(options.nodeExe ?? process.execPath),
    args: [entry],
    extraEnv: { CLAUDE_CODE_EXECUTABLE: exe },
    verified: true,
  };
}
