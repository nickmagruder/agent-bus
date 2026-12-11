/**
 * A process tree for the Job Object teardown tests (#175, Task 4c). Run as
 * `process.execPath tests/fixtures/tree-child.ts worker <outFile> [exit]`. The
 * worker starts a detached grandchild and a normal child; the child starts
 * a normal and a detached great-grandchild. That is the nested-libuv-job
 * shape of adapter → `claude.exe` → MCP server, plus detached processes no
 * libuv job holds. Once every PID is known the worker writes them to
 * `outFile` as JSON, then waits forever, or exits with `exit`.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';

const SELF = import.meta.filename;
const [role, outFile, mode] = process.argv.slice(2);

/** Starts another copy of this file in `childRole`; returns its pid. */
function start(childRole: string, detached: boolean, ...args: string[]): number {
  const child = spawn(process.execPath, [SELF, childRole, ...args], {
    detached,
    stdio: 'ignore',
    windowsHide: true,
  });
  if (child.pid === undefined) process.exit(3);
  if (detached) child.unref();
  return child.pid;
}

/** Writes `value` to `file` whole, so a reader never sees half of it. */
function publish(file: string, value: object): void {
  writeFileSync(`${file}.tmp`, JSON.stringify(value));
  renameSync(`${file}.tmp`, file);
}

const forever = (): void => {
  setInterval(() => undefined, 60_000);
};

if (role === 'sleep') {
  forever();
} else if (role === 'child' && outFile !== undefined) {
  publish(outFile, {
    child: process.pid,
    greatGrandchild: start('sleep', false),
    detachedGreatGrandchild: start('sleep', true),
  });
  forever();
} else if (role === 'worker' && outFile !== undefined) {
  const detachedGrandchild = start('sleep', true);
  const childFile = `${outFile}.child`;
  start('child', false, childFile);
  const poll = setInterval(() => {
    if (!existsSync(childFile)) return;
    clearInterval(poll);
    const child = JSON.parse(readFileSync(childFile, 'utf8')) as Record<string, number>;
    publish(outFile, { worker: process.pid, detachedGrandchild, ...child });
    if (mode === 'exit') process.exit(0);
    forever();
  }, 50);
} else {
  process.exit(2);
}
