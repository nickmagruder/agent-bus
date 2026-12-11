/**
 * A process tree for the Job Object teardown tests (#175, Task 4c). Run as
 * `process.execPath tests/fixtures/tree-child.ts worker <outFile> [exit]`. The
 * worker starts a detached grandchild and a normal child; the child starts
 * a normal and a detached great-grandchild. That is the nested-libuv-job
 * shape of adapter → `claude.exe` → MCP server, plus detached processes no
 * libuv job holds. Once every PID is known the worker writes them to
 * `outFile` as JSON, then waits forever, or with `exit` exits once its
 * stdin ends (so the test checks the tree before the worker goes). The
 * `sleep` and `child` roles exit by themselves after two minutes, so a
 * failed run can't leave them running for long.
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

const BACKSTOP_MS = 120_000;

const forever = (): void => {
  setInterval(() => undefined, 60_000);
};

/** Waits like `forever`, but exits after `BACKSTOP_MS` whatever happens. */
const untilBackstop = (): void => {
  setTimeout(() => process.exit(0), BACKSTOP_MS);
};

if (role === 'sleep') {
  untilBackstop();
} else if (role === 'child' && outFile !== undefined) {
  publish(outFile, {
    child: process.pid,
    greatGrandchild: start('sleep', false),
    detachedGreatGrandchild: start('sleep', true),
  });
  untilBackstop();
} else if (role === 'worker' && outFile !== undefined) {
  const detachedGrandchild = start('sleep', true);
  const childFile = `${outFile}.child`;
  start('child', false, childFile);
  const poll = setInterval(() => {
    if (!existsSync(childFile)) return;
    clearInterval(poll);
    const child = JSON.parse(readFileSync(childFile, 'utf8')) as Record<string, number>;
    publish(outFile, { worker: process.pid, detachedGrandchild, ...child });
    if (mode === 'exit') {
      process.stdin.on('end', () => process.exit(0)).resume();
    } else {
      forever();
    }
  }, 50);
} else {
  process.exit(2);
}
