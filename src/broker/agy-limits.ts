import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import type { BudgetWindow } from './budget.ts';
import type { BudgetReader } from './budget-poller.ts';
import { childEnv } from '../shared/child-env.ts';

/**
 * Antigravity's quota left (#180), read from `agy usage --json`. It answers
 * with no Antigravity session running. The output isn't documented as
 * stable, so it's parsed with zod and only the meters' window fields are
 * kept: the plan description, model lists, account details and the text
 * `response` field are dropped, never logged and never stored.
 */
export const AGY_LIMITS = {
  /** `agy usage` gets this long to answer before it's killed. */
  timeoutMs: 20_000,
  /** More output than this is treated as a failure. */
  maxOutputBytes: 1_000_000,
  /** A non-zero exit is retried this many more times (#201). */
  retries: 2,
  /** Wait between attempts. */
  retryDelayMs: 3_000,
} as const;

/** Reads Antigravity's windows; `BudgetPoller` records them. */
export type AgyLimitsReader = BudgetReader;

const bucketSchema = z.object({
  window: z.string(),
  remaining_fraction: z.number().finite(),
  reset_time: z.string().nullish(),
});

const outputSchema = z.object({
  command: z.object({
    data: z.object({
      groups: z.array(z.object({ name: z.string(), buckets: z.array(bucketSchema) })),
    }),
  }),
});

const NO_WINDOWS = 'agy usage listed no windows';
const WINDOW_MINUTES: Record<string, number> = { weekly: 7 * 24 * 60, '5h': 5 * 60 };
const WINDOW_NAMES: Record<string, string> = { weekly: 'weekly', '5h': '5-hour' };
/** Antigravity's two quota pools; each window's name starts with its pool's. */
export const AGY_POOLS = ['Claude and GPT', 'Gemini'] as const;
const GROUP_NAMES: Record<string, (typeof AGY_POOLS)[number]> = {
  'Gemini Models': 'Gemini',
  'Claude and GPT models': 'Claude and GPT',
};

/** The windows in `agy usage --json` output; throws if it doesn't parse. */
export function parseAgyUsage(stdout: string): BudgetWindow[] {
  const { command } = outputSchema.parse(JSON.parse(stdout));
  const windows: BudgetWindow[] = [];
  for (const group of command.data.groups) {
    const meter = GROUP_NAMES[group.name] ?? 'Other';
    for (const bucket of group.buckets) {
      const name = WINDOW_NAMES[bucket.window] ?? 'other';
      windows.push({
        window: `${meter} ${name}`,
        // `remaining_fraction` is what's LEFT.
        usedPercent: Math.min(100, Math.max(0, (1 - bucket.remaining_fraction) * 100)),
        windowMinutes: WINDOW_MINUTES[bucket.window] ?? null,
        resetsAt: resetTime(bucket.reset_time),
      });
    }
  }
  if (windows.length === 0) throw new Error(NO_WINDOWS);
  return windows;
}

/**
 * Why `agy` failed, from the error's code, signal and kill flag only. Never
 * its message: that holds the command's stderr, which can carry account
 * details.
 */
function describeFailure(error: Error & { code?: unknown; signal?: unknown; killed?: boolean }) {
  if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return 'agy usage said too much';
  if (error.code === 'ENOENT') return 'agy usage failed: agy not found';
  if (error.name === 'AbortError') return 'agy usage failed: stopped';
  if (error.killed) return 'agy usage failed: timed out';
  if (typeof error.code === 'number') return `agy usage failed: exit ${String(error.code)}`;
  return 'agy usage failed';
}

/**
 * Why the output didn't parse, without any of it: a JSON syntax error quotes
 * the start of the input, and a zod issue can quote what it received. Only
 * the paths and issue codes are kept.
 */
function describeParseError(error: unknown): string {
  if (error instanceof z.ZodError) {
    return error.issues.map((i) => `${i.path.join('.') || 'root'} (${i.code})`).join(', ');
  }
  if (error instanceof SyntaxError) return 'not JSON';
  return error instanceof Error && error.message === NO_WINDOWS ? NO_WINDOWS : 'unexpected output';
}

/** An ISO time, or null: an unused window reports the 1970 epoch for "no reset known". */
function resetTime(value: string | null | undefined): string | null {
  if (!value) return null;
  const time = new Date(value).getTime();
  return Number.isFinite(time) && time > 0 ? new Date(time).toISOString() : null;
}

/** A non-zero exit: the only failure `readFromAgy` retries. */
class AgyExitError extends Error {}

type AgyReadOptions = {
  args?: readonly string[];
  timeoutMs?: number;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  /** Wait between attempts, in ms; tests pass 0 or their own `sleep`. */
  retryDelayMs?: number;
  /** Waits `ms`; rejects early when `signal` aborts. Injectable for tests. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
};

function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('agy usage failed: stopped'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('agy usage failed: stopped'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** One run of `agy usage --json` (no shell, stripped environment), parsed. */
function readOnce(file: string, options: AgyReadOptions): Promise<BudgetWindow[]> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      [...(options.args ?? ['usage', '--json'])],
      {
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs ?? AGY_LIMITS.timeoutMs,
        maxBuffer: AGY_LIMITS.maxOutputBytes,
        encoding: 'utf8',
        env: options.env ?? childEnv(undefined, ['CODEX_HOME']),
        ...(options.signal ? { signal: options.signal } : {}),
      },
      (error, stdout) => {
        if (error) {
          const message = describeFailure(error);
          // Retry on the exit code alone: a timeout also sets `killed`, and
          // its code is null, so only a real non-zero exit counts.
          const exited = typeof error.code === 'number' && !error.killed;
          reject(exited ? new AgyExitError(message) : new Error(message));
          return;
        }
        try {
          resolve(parseAgyUsage(stdout));
        } catch (parseError) {
          reject(new Error(`agy usage didn't parse: ${describeParseError(parseError)}`));
        }
      },
    );
  });
}

/**
 * Runs `agy usage --json` and parses it. `agy` fails intermittently with a
 * non-zero exit (#201), so that, and only that, is retried up to
 * `AGY_LIMITS.retries` more times, `retryDelayMs` apart; a timeout, too much
 * output, bad output, a missing binary or `signal` fail at once. The retry
 * decision never reads `agy`'s output, and the error is the last attempt's.
 * Rejects when every attempt fails.
 */
export async function readFromAgy(
  file: string,
  options: AgyReadOptions = {},
): Promise<BudgetWindow[]> {
  const sleep = options.sleep ?? abortableSleep;
  for (let attempt = 0; ; attempt++) {
    try {
      return await readOnce(file, options);
    } catch (error) {
      if (!(error instanceof AgyExitError) || attempt >= AGY_LIMITS.retries) throw error;
    }
    await sleep(options.retryDelayMs ?? AGY_LIMITS.retryDelayMs, options.signal);
  }
}

/** `agy` (`agy.exe` on Windows) in the first PATH folder that has it. */
export function findAgyExe(env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const names = process.platform === 'win32' ? ['agy.exe'] : ['agy'];
  const pathValue = Object.entries(env).find(([key]) => key.toLowerCase() === 'path')?.[1] ?? '';
  for (const folder of pathValue.split(path.delimiter)) {
    if (!folder) continue;
    for (const name of names) {
      const candidate = path.join(folder, name);
      if (existsSync(candidate) && statSync(candidate).isFile()) return Promise.resolve(candidate);
    }
  }
  return Promise.reject(new Error('agy is not installed'));
}

/** The real reader: finds `agy`, then asks it for its usage. */
export function createAgyLimitsReader(
  find: () => Promise<string> = () => findAgyExe(),
): AgyLimitsReader {
  return {
    async read(signal) {
      const file = await find();
      return readFromAgy(file, signal ? { signal } : {});
    },
  };
}
