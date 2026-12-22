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
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
    ],
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  return z.array(winProcess).parse(JSON.parse(stdout));
}

/** `root` and every process below it. */
export function treeOf(all: readonly WinProcess[], root: number): WinProcess[] {
  const tree = all.filter((p) => p.ProcessId === root);
  for (let i = 0; i < tree.length; i++) {
    const pid = tree[i]?.ProcessId;
    tree.push(...all.filter((p) => p.ParentProcessId === pid && p.ProcessId !== pid));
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
