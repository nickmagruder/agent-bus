/** The Windows process list, as the live suites check that a worker's tree is gone. */
import { execFile } from 'node:child_process';
import { join } from 'node:path';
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

/** Every process on the machine, from `Get-CimInstance Win32_Process`. Read in memory only. */
export async function processes(): Promise<WinProcess[]> {
  const { stdout } = await promisify(execFile)(
    POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine,@{n="Created";e={if ($_.CreationDate) {[math]::Floor($_.CreationDate.ToFileTimeUtc() / 10000)}}} | ConvertTo-Json -Compress',
    ],
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  return z.array(winProcess).parse(JSON.parse(stdout));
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

/**
 * What is still running: the ones of `procs`, matched by PID and image name
 * (PIDs get reused), and, as a backstop for a process started after the
 * snapshot or orphaned before it, any process whose command line holds one of
 * `markers` (paths only this run uses).
 */
export async function stillAlive(
  procs: readonly WinProcess[],
  markers: readonly string[],
): Promise<string[]> {
  const now = await processes();
  return now
    .filter(
      (q) =>
        procs.some((p) => q.ProcessId === p.ProcessId && q.Name === p.Name) ||
        markers.some((m) => q.CommandLine?.includes(m) === true),
    )
    .map((p) => `${p.Name} ${p.ProcessId}`);
}
