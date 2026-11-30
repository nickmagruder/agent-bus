import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { Budget, BudgetWindow } from './budget.ts';
import { errorMessage, type Logger } from './log.ts';

/**
 * Codex's quota left (#70), read from the Codex app's own `codex app-server`
 * (stdio JSON-RPC: `initialize`, `initialized`, `account/rateLimits/read`).
 * It answers with no Codex session running, and is fresher than the session
 * rollout files. The schema isn't documented as stable, so the answer is
 * parsed with zod and only the window fields are kept; anything else in it
 * (account ID, plan, credits) is dropped.
 */
export const CODEX_LIMITS = {
  /** How often the broker reads Codex's limits. */
  intervalMs: 30 * 60_000,
  /** An on-demand read (a task-approval DM) is skipped within this long of the last. */
  minGapMs: 5 * 60_000,
  /** The app-server gets this long to answer before it's killed. */
  timeoutMs: 20_000,
  /** More output than this from the app-server is treated as a failure. */
  maxOutputBytes: 1_000_000,
} as const;

/** How to start the app-server: the executable and its arguments. */
export interface AppServerCommand {
  file: string;
  args: readonly string[];
}

export interface CodexLimitsReader {
  /** `signal` ends a read in flight (the broker stopping). */
  read(signal?: AbortSignal): Promise<BudgetWindow[]>;
}

const windowSchema = z
  .object({
    usedPercent: z.number().finite(),
    windowDurationMins: z.number().int().positive().nullish(),
    resetsAt: z.number().int().positive().nullish(),
  })
  .nullish();

const resultSchema = z.object({
  rateLimits: z.object({ primary: windowSchema, secondary: windowSchema }),
});

/** The windows in an `account/rateLimits/read` result; throws if it doesn't parse. */
export function parseRateLimits(result: unknown): BudgetWindow[] {
  const { rateLimits } = resultSchema.parse(result);
  const windows: BudgetWindow[] = [];
  for (const [slot, w] of [
    ['primary', rateLimits.primary],
    ['secondary', rateLimits.secondary],
  ] as const) {
    if (!w) continue;
    const minutes = w.windowDurationMins ?? null;
    windows.push({
      window: minutes ? windowName(minutes) : slot,
      usedPercent: Math.min(100, Math.max(0, w.usedPercent)),
      windowMinutes: minutes,
      resetsAt: w.resetsAt ? new Date(w.resetsAt * 1000).toISOString() : null,
    });
  }
  return windows;
}

/** "5-hour", "weekly", "30-day" or "90-minute", from a window's length. */
export function windowName(minutes: number): string {
  if (minutes === 7 * 24 * 60) return 'weekly';
  if (minutes % (24 * 60) === 0) return `${minutes / (24 * 60)}-day`;
  if (minutes % 60 === 0) return `${minutes / 60}-hour`;
  return `${minutes}-minute`;
}

/**
 * The environment the app-server and the PowerShell lookup get: only what a
 * Windows program needs to find its profile and temp folders. Never the
 * broker's Slack or platform tokens (#120 review).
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
  'CODEX_HOME',
] as const;

export function childEnv(from: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const wanted = new Set(CHILD_ENV_KEYS.map((key) => key.toLowerCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(from)) {
    // Windows environment names are case-insensitive ("Path", "PATH").
    if (value !== undefined && wanted.has(key.toLowerCase())) env[key] = value;
  }
  return env;
}

/**
 * Asks an app-server for its rate limits: starts it, runs the three calls,
 * and kills it. Rejects on a JSON-RPC error, a bad answer, too much output,
 * an early exit, the timeout or `signal` (the broker stopping).
 */
export function readFromAppServer(
  command: AppServerCommand,
  options: { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<BudgetWindow[]> {
  const timeoutMs = options.timeoutMs ?? CODEX_LIMITS.timeoutMs;
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted) {
      reject(new Error('stopped'));
      return;
    }
    const child = spawn(command.file, [...command.args], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
      env: options.env ?? childEnv(),
    });
    let settled = false;
    let bytes = 0;
    const onAbort = () => {
      finish(new Error('stopped'));
    };
    const finish = (error: Error | undefined, windows?: BudgetWindow[]) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener('abort', onAbort);
      child.kill();
      if (error) reject(error);
      else resolve(windows ?? []);
    };
    const timer = setTimeout(() => {
      finish(new Error(`codex app-server didn't answer within ${timeoutMs} ms`));
    }, timeoutMs);
    // A read never keeps the broker's process alive.
    timer.unref();
    options.signal?.addEventListener('abort', onAbort, { once: true });
    const send = (message: unknown) => {
      child.stdin.write(`${JSON.stringify(message)}\n`);
    };
    child.on('error', (error) => {
      finish(error);
    });
    // `close`, not `exit`: by then every line it wrote has been read.
    child.on('close', (code) => {
      finish(new Error(`codex app-server exited (code ${String(code)}) before answering`));
    });
    child.stdin.on('error', (error) => {
      finish(error);
    });
    child.stdout.on('data', (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes > CODEX_LIMITS.maxOutputBytes) finish(new Error('codex app-server said too much'));
    });
    createInterface({ input: child.stdout }).on('line', (line) => {
      let message: {
        id?: unknown;
        method?: unknown;
        result?: unknown;
        error?: { message?: unknown };
      };
      try {
        message = JSON.parse(line) as typeof message;
      } catch {
        return; // not a JSON-RPC line
      }
      // Only responses to our two requests count: a line with a method is a
      // notification or a request from the server.
      if (message.method !== undefined || (message.id !== 1 && message.id !== 2)) return;
      if (message.error) {
        finish(new Error(`codex app-server: ${String(message.error.message ?? 'error')}`));
      } else if (message.id === 1) {
        send({ method: 'initialized' });
        send({ id: 2, method: 'account/rateLimits/read' });
      } else {
        try {
          finish(undefined, parseRateLimits(message.result));
        } catch (error) {
          finish(new Error(`codex rate limits didn't parse: ${errorMessage(error)}`));
        }
      }
    });
    send({
      id: 1,
      method: 'initialize',
      params: { clientInfo: { name: 'agent-bus', version: '1' } },
    });
  });
}

/**
 * The Codex app's bundled CLI. It isn't on PATH and its folder changes with
 * each app update, so it's looked up through the app package every time.
 */
export function findCodexExe(): Promise<string> {
  return new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('the Codex app is only looked up on Windows'));
      return;
    }
    // By full path, so a powershell.exe in the working folder can't stand in.
    const powershell = path.join(
      process.env.SystemRoot ?? 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    execFile(
      powershell,
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '(Get-AppxPackage OpenAI.Codex).InstallLocation',
      ],
      { timeout: 15_000, windowsHide: true, env: childEnv() },
      (error, stdout) => {
        const folder = stdout.trim().split(/\r?\n/)[0] ?? '';
        const exe = path.join(folder, 'app', 'resources', 'codex.exe');
        if (error || !folder || !existsSync(exe)) {
          reject(error ?? new Error('the Codex app is not installed'));
        } else {
          resolve(exe);
        }
      },
    );
  });
}

/** The real reader: finds the Codex app, then asks its app-server. */
export function createCodexLimitsReader(
  find: () => Promise<string> = findCodexExe,
): CodexLimitsReader {
  return {
    async read(signal) {
      const file = await find();
      return readFromAppServer({ file, args: ['app-server'] }, { signal });
    },
  };
}

/**
 * Reads Codex's limits every 30 minutes and on demand (a task for Codex
 * waits for approval), and records them. A failed read is logged once until
 * a read works again, and leaves the last reading to go stale.
 */
export class CodexBudgetPoller {
  private readonly budget: Budget;
  private readonly reader: CodexLimitsReader;
  private readonly log: Logger;
  private readonly now: () => Date;
  private timer: NodeJS.Timeout | undefined;
  private inFlight: Promise<boolean> | undefined;
  private lastAttempt = 0;
  private failing = false;
  private readonly stopping = new AbortController();

  constructor(options: {
    budget: Budget;
    reader: CodexLimitsReader;
    log: Logger;
    now?: () => Date;
  }) {
    this.budget = options.budget;
    this.reader = options.reader;
    this.log = options.log;
    this.now = options.now ?? (() => new Date());
  }

  /** Reads now, then every `intervalMs`. */
  start(intervalMs: number = CODEX_LIMITS.intervalMs): void {
    void this.read();
    this.timer = setInterval(() => void this.read(), intervalMs);
    this.timer.unref();
  }

  /** Stops the timer and kills a read in flight; no read starts after this. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.stopping.abort();
  }

  /**
   * A read unless one ran in the last 5 minutes (or is running: it's shared).
   * Resolves true when a new reading was recorded.
   */
  refresh(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    if (this.now().getTime() - this.lastAttempt < CODEX_LIMITS.minGapMs) {
      return Promise.resolve(false);
    }
    return this.read();
  }

  /** Never rejects. */
  private read(): Promise<boolean> {
    if (this.inFlight) return this.inFlight;
    if (this.stopping.signal.aborted) return Promise.resolve(false);
    this.lastAttempt = this.now().getTime();
    this.inFlight = this.reader
      .read(this.stopping.signal)
      .then((windows) => {
        this.budget.record('codex', 'codex-app-server', windows);
        if (this.failing) this.log('info', 'reading Codex rate limits works again');
        this.failing = false;
        return true;
      })
      .catch((error: unknown) => {
        if (this.stopping.signal.aborted) return false;
        if (!this.failing) {
          this.log('warn', 'could not read Codex rate limits', { error: errorMessage(error) });
        }
        this.failing = true;
        return false;
      })
      .finally(() => {
        this.inFlight = undefined;
      });
    return this.inFlight;
  }
}
