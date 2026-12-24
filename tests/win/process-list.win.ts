import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { expect, it } from 'vitest';
import { readProcesses } from '../live/process-tree.ts';

// #237: in the console's own code page, a curly quote in any program's command line came out
// as a plain one and broke the JSON, for as long as that program ran.
it('reads the process list while a command line holds curly quotes and other scripts', async () => {
  const text = 'a \u201ccurly\u201d quote, caf\u00e9, \u65e5\u672c';
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60_000)', text], {
    windowsHide: true,
    stdio: 'ignore',
  });
  try {
    await once(child, 'spawn');
    const read = await readProcesses();
    // A plain check first, so a failure never prints other programs' command lines.
    expect('unread' in read ? read.unread : 'read').toBe('read');
    const line =
      'processes' in read
        ? read.processes.find((p) => p.ProcessId === child.pid)?.CommandLine
        : undefined;
    expect(line).toContain(text);
  } finally {
    child.kill();
  }
});
