/** The Windows process list, as the live suites check that a worker's tree is gone. */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { z } from 'zod';

const POWERSHELL = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const winProcess = z.object({
  ProcessId: z.number(),
  ParentProcessId: z.number(),
  Name: z.string(),
  CommandLine: z.string().nullable(),
  /** When it started, in ms; null when Windows doesn't say. */
  Created: z.number().nullable(),
});
export type WinProcess = z.infer<typeof winProcess>;

/**
 * The process list, or why there is none. A reason never quotes the list: it
 * holds other programs' command lines, and those can hold tokens.
 */
export type ProcessRead = { processes: WinProcess[] } | { unread: string };

/** Reads PowerShell's JSON. A list without `self`, which asked for it, is missing processes. */
export function parseProcesses(stdout: string, self: number): ProcessRead {
  let json: unknown;
  try {
    json = JSON.parse(stdout);
  } catch {
    return { unread: `not JSON (${stdout.length} characters)` };
  }
  const list = z.array(winProcess).safeParse(json);
  if (!list.success) return { unread: 'not a process list' };
  if (!list.data.some((p) => p.ProcessId === self)) return { unread: 'an incomplete list' };
  return { processes: list.data };
}

/**
 * As UTF-8: PowerShell writes in the console's code page otherwise, which turns
 * a curly quote in any command line into a plain one and breaks the JSON.
 */
async function queryWindows(): Promise<string> {
  const { stdout } = await promisify(execFile)(
    POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '[Console]::OutputEncoding = New-Object Text.UTF8Encoding $false; Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n="Created";e={if ($_.CreationDate) {[math]::Floor($_.CreationDate.ToFileTimeUtc() / 10000)}}} | ConvertTo-Json -Compress',
    ],
    { maxBuffer: 64 * 1024 * 1024, timeout: 15_000, windowsHide: true },
  );
  return stdout;
}

const READ_TRIES = 3;

/** Every process on the machine, from `Get-CimInstance Win32_Process`. Read in memory only. */
export async function readProcesses(
  query: () => Promise<string> = queryWindows,
  wait: (ms: number) => Promise<unknown> = sleep,
): Promise<ProcessRead> {
  let why = '';
  for (let i = 0; i < READ_TRIES; i++) {
    if (i > 0) await wait(1_000);
    const stdout = await query().catch(() => undefined);
    const read =
      stdout === undefined ? { unread: 'no answer' } : parseProcesses(stdout, process.pid);
    if ('processes' in read) return read;
    why = read.unread;
  }
  return { unread: `the process list could not be read (${READ_TRIES} tries): ${why}` };
}

/**
 * True when `p` was started by `parent`. Windows keeps a dead parent's PID on
 * its children and reuses PIDs, so a process older than `parent` is some
 * earlier process's child (a git daemon from days ago, say).
 */
function isChild(p: WinProcess, parent: WinProcess): boolean {
  if (p.ParentProcessId !== parent.ProcessId || p.ProcessId === parent.ProcessId) return false;
  return p.Created === null || parent.Created === null || p.Created >= parent.Created;
}

/** `root` and every process below it. */
export function treeOf(all: readonly WinProcess[], root: number): WinProcess[] {
  const tree = all.filter((p) => p.ProcessId === root);
  for (let i = 0; i < tree.length; i++) {
    const parent = tree[i];
    if (parent) tree.push(...all.filter((p) => isChild(p, parent)));
  }
  return tree;
}

/** The same process, not a later one on a reused PID. An unknown start time counts as the same. */
function isSame(p: WinProcess, q: WinProcess): boolean {
  if (p.ProcessId !== q.ProcessId || p.Name !== q.Name) return false;
  return p.Created === null || q.Created === null || p.Created === q.Created;
}

/**
 * The ones of `now` that belong to this run: processes of `tree` (an earlier
 * snapshot), any whose command line holds one of `markers` (paths only this
 * run uses, for a process orphaned before the snapshot), and everything those
 * started since. Another session's worker is none of these.
 */
export function survivorsIn(
  now: readonly WinProcess[],
  tree: readonly WinProcess[],
  markers: readonly string[],
): WinProcess[] {
  const alive = now.filter(
    (q) =>
      tree.some((p) => isSame(p, q)) || markers.some((m) => q.CommandLine?.includes(m) === true),
  );
  // A stranger that took a dead parent's PID owns the children started after it.
  const isStrangers = (q: WinProcess, parent: WinProcess) =>
    now.some(
      (s) =>
        s.ProcessId === parent.ProcessId &&
        !isSame(s, parent) &&
        s.Created !== null &&
        q.Created !== null &&
        q.Created >= s.Created,
    );
  const parents = [...tree, ...alive];
  for (let i = 0; i < parents.length; i++) {
    const parent = parents[i];
    if (!parent) continue;
    const started = now.filter(
      (q) => !alive.includes(q) && isChild(q, parent) && !isStrangers(q, parent),
    );
    alive.push(...started);
    parents.push(...started);
  }
  return alive;
}

/** How long a process may take to end, and which may: every one when `names` is left out. */
export interface Grace {
  ms: number;
  names?: readonly string[];
}
/** For a worker already closed: only a `git` command it had running may still be finishing. */
export const GIT_GRACE: Grace = { ms: 5_000, names: ['git.exe'] };

/** What is left (name and PID), or why that isn't known. */
export type Survivors = { left: string[] } | { unread: string };

/**
 * What is still running of this run (`survivorsIn`) once `grace` is over. It
 * waits only while every survivor is one the grace covers, and always looks
 * once more after the grace period before it reports one.
 */
export async function survivors(
  tree: readonly WinProcess[],
  markers: readonly string[],
  grace: Grace,
  deps: {
    read: () => Promise<ProcessRead>;
    now: () => number;
    sleep: (ms: number) => Promise<unknown>;
  } = { read: readProcesses, now: Date.now, sleep },
): Promise<Survivors> {
  const start = deps.now();
  for (let left: string[] = []; ; await deps.sleep(250)) {
    const graceOver = deps.now() - start >= grace.ms;
    const read = await deps.read();
    if ('unread' in read) {
      const seen = left.length > 0 ? `; last seen running: ${left.join(', ')}` : '';
      return { unread: `${read.unread}${seen}` };
    }
    const alive = survivorsIn(read.processes, tree, markers);
    left = alive.map((p) => `${p.Name} ${p.ProcessId}`);
    const mayFinish = alive.every((p) => grace.names?.includes(p.Name.toLowerCase()) ?? true);
    if (left.length === 0 || graceOver || !mayFinish) return { left };
  }
}
