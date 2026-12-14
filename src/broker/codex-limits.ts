import { execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import type { BudgetWindow } from './budget.ts';
import type { BudgetReader } from './budget-poller.ts';
import { childEnv } from '../shared/child-env.ts';
import { errorMessage } from './log.ts';

/**
 * Codex's quota left (#70), read from the Codex app's own `codex app-server`
 * (stdio JSON-RPC: `initialize`, `initialized`, `account/rateLimits/read`).
 * It answers with no Codex session running, and is fresher than the session
 * rollout files. The schema isn't documented as stable, so the answer is
 * parsed with zod and only the window fields are kept; anything else in it
 * (account ID, plan, credits) is dropped.
 */
export const CODEX_LIMITS = {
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

/** Reads Codex's windows; `BudgetPoller` records them. */
export type CodexLimitsReader = BudgetReader;

const windowSchema = z
  .object({
    usedPercent: z.number().finite(),
    windowDurationMins: z.number().int().positive().nullish(),
    resetsAt: z.number().int().positive().max(8_640_000_000_000).nullish(),
  })
  .nullish();

const snapshotSchema = z.object({
  limitId: z.string().nullish(),
  primary: windowSchema,
  secondary: windowSchema,
});

const resultSchema = z
  .object({
    rateLimits: snapshotSchema.optional(),
    rateLimitsByLimitId: z.object({ codex: snapshotSchema.optional() }).nullish(),
  })
  .refine((result) => result.rateLimits || result.rateLimitsByLimitId, 'Missing quota snapshots');

/** The windows in an `account/rateLimits/read` result; throws if it doesn't parse. */
export function parseRateLimits(result: unknown): BudgetWindow[] {
  const { rateLimits, rateLimitsByLimitId } = resultSchema.parse(result);
  // The card has no model context. Only the default Codex bucket applies here.
  const legacy = !rateLimits?.limitId || rateLimits.limitId === 'codex' ? rateLimits : undefined;
  const mapped = rateLimitsByLimitId?.codex;
  if (mapped?.limitId && mapped.limitId !== 'codex') {
    throw new Error('Mismatched default Codex quota bucket');
  }
  // The compatibility view can fill an omitted slot. An explicit null in the map wins.
  const { primary, secondary } = { ...legacy, ...mapped };
  const sameDuration = primary?.windowDurationMins === secondary?.windowDurationMins;
  const windows: BudgetWindow[] = [];
  for (const [slot, w] of [
    ['primary', primary],
    ['secondary', secondary],
  ] as const) {
    if (!w) continue;
    const minutes = w.windowDurationMins ?? null;
    const label = minutes ? windowName(minutes) : slot;
    windows.push({
      window: minutes && sameDuration ? `codex/${slot}/${label}` : label,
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
      env: options.env ?? childEnv(undefined, ['CODEX_HOME']),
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
      { timeout: 15_000, windowsHide: true, env: childEnv(undefined, ['CODEX_HOME']) },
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
