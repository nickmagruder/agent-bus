import { describe, expect, it } from 'vitest';
import {
  GIT_GRACE,
  parseProcesses,
  readProcesses,
  survivors,
  survivorsIn,
  treeOf,
  type ProcessRead,
  type WinProcess,
} from '../../live/process-tree.ts';

const proc = (
  ProcessId: number,
  ParentProcessId: number,
  Created: number | null,
  Name = 'node.exe',
): WinProcess => ({ ProcessId, ParentProcessId, Name, CommandLine: null, Created });

// The live suites run on Windows only; the tree rule is plain logic (#325).
describe('treeOf', () => {
  it('follows children and grandchildren from the root', () => {
    const all = [proc(1, 0, 10), proc(2, 1, 20), proc(3, 2, 30), proc(9, 8, 40)];
    expect(treeOf(all, 1).map((p) => p.ProcessId)).toEqual([1, 2, 3]);
  });

  it("leaves out an older process whose dead parent's PID was reused", () => {
    const all = [proc(1, 0, 1_000), proc(2, 1, 1_000), proc(3, 2, 5, 'git.exe')];
    expect(treeOf(all, 1).map((p) => p.ProcessId)).toEqual([1, 2]);
  });

  it('keeps a child whose start time is unknown', () => {
    const all = [proc(1, 0, 1_000), proc(2, 1, null), proc(3, 2, 5)];
    expect(treeOf(all, 1).map((p) => p.ProcessId)).toEqual([1, 2, 3]);
  });
});

const withCommand = (p: WinProcess, CommandLine: string): WinProcess => ({ ...p, CommandLine });
const pids = (all: readonly WinProcess[]) => all.map((p) => p.ProcessId);

describe('parseProcesses', () => {
  const list = [proc(1, 0, 10), proc(2, 1, 20)];

  it('takes a list that holds the process that asked for it', () => {
    expect(parseProcesses(JSON.stringify(list), 2)).toEqual({ processes: list });
  });

  it.each([
    ['nothing at all', '', 'not JSON'],
    ['cut-off JSON', '[{"ProcessId":1,"CommandLine":"--token hunter2', 'not JSON'],
    ['another shape', '[{"ProcessId":"hunter2"}]', 'not a process list'],
    ['a list without the process that asked', JSON.stringify(list), 'incomplete'],
  ])('refuses %s, without repeating any of it', (_name, stdout, why) => {
    const read = parseProcesses(stdout, 99);
    expect(read).toEqual({ unread: expect.stringContaining(why) as string });
    expect(JSON.stringify(read)).not.toContain('hunter2');
  });
});

describe('readProcesses', () => {
  const good = JSON.stringify([proc(process.pid, 0, 10)]);
  const noWait = () => Promise.resolve();

  it('tries again after a bad read', async () => {
    const answers = ['', good];
    const read = await readProcesses(() => Promise.resolve(answers.shift() ?? ''), noWait);
    expect(read).toEqual({ processes: [proc(process.pid, 0, 10)] });
  });

  it('gives up after three, naming no command line', async () => {
    let calls = 0;
    const read = await readProcesses(() => {
      calls++;
      return Promise.reject(new Error('hunter2'));
    }, noWait);
    expect(calls).toBe(3);
    expect(read).toEqual({ unread: 'the process list could not be read (3 tries): no answer' });
  });
});

describe('survivorsIn', () => {
  const tree = [proc(10, 1, 100), proc(11, 10, 110)];

  it("counts this run's processes and no other session's", () => {
    const other = withCommand(proc(50, 40, 120), 'node C:/repo/src/cli/mcp-bridge.ts');
    expect(pids(survivorsIn([proc(11, 10, 110), other], tree, ['C:/temp/run-1']))).toEqual([11]);
  });

  it('leaves out a new process on a reused PID, even with the same name', () => {
    expect(survivorsIn([proc(11, 77, 900)], tree, [])).toEqual([]);
  });

  it('counts a process whose start time is unknown', () => {
    expect(pids(survivorsIn([proc(11, 10, null)], tree, []))).toEqual([11]);
  });

  it('finds children started after the snapshot, whether or not their parent still runs', () => {
    const now = [proc(20, 11, 500), proc(21, 20, 510)];
    expect(pids(survivorsIn(now, tree, []))).toEqual([20, 21]);
  });

  it("leaves out the children of a stranger that took a dead process's PID", () => {
    const now = [proc(11, 77, 900), proc(20, 11, 950)];
    expect(survivorsIn(now, tree, [])).toEqual([]);
  });

  it('still counts a child older than the stranger, or of unknown age', () => {
    const now = [proc(11, 77, 900), proc(20, 11, 500), proc(21, 11, null)];
    expect(pids(survivorsIn(now, tree, []))).toEqual([20, 21]);
  });

  it('finds an orphan by a path only this run uses, and what it started', () => {
    const orphan = withCommand(proc(60, 59, 130), 'node probe.ts C:/temp/run-1/probe.log');
    const now = [orphan, proc(61, 60, 140)];
    expect(pids(survivorsIn(now, tree, ['C:/temp/run-1']))).toEqual([60, 61]);
  });
});

describe('survivors', () => {
  const git = proc(12, 10, 120, 'git.exe');
  const claude = proc(11, 10, 110, 'claude.exe');
  const tree = [proc(10, 1, 100), claude, git];

  /** Reads `reads` in turn (the last one again and again); each read and each wait takes time. */
  function clock(reads: ProcessRead[], readMs = 0) {
    let now = 0;
    let count = 0;
    return {
      reads: () => count,
      deps: {
        now: () => now,
        sleep: (ms: number) => {
          now += ms;
          return Promise.resolve();
        },
        read: () => {
          now += readMs;
          const read = reads[Math.min(count++, reads.length - 1)];
          return Promise.resolve(read ?? { unread: 'no read given' });
        },
      },
    };
  }

  it('gives a git.exe time to finish', async () => {
    const c = clock([{ processes: [git] }, { processes: [] }]);
    expect(await survivors(tree, [], GIT_GRACE, c.deps)).toEqual({ left: [] });
    expect(c.reads()).toBe(2);
  });

  it('reports a git.exe that outlives the grace period', async () => {
    const c = clock([{ processes: [git] }]);
    expect(await survivors(tree, [], GIT_GRACE, c.deps)).toEqual({ left: ['git.exe 12'] });
    expect(c.deps.now()).toBeGreaterThanOrEqual(GIT_GRACE.ms);
    expect(c.deps.now()).toBeLessThan(GIT_GRACE.ms * 2);
  });

  it('looks again after the grace period when one read outlasts it', async () => {
    const c = clock([{ processes: [git] }, { processes: [] }], GIT_GRACE.ms * 2);
    expect(await survivors(tree, [], GIT_GRACE, c.deps)).toEqual({ left: [] });
  });

  it('gives nothing else any time, not even beside a git.exe', async () => {
    const c = clock([{ processes: [claude, git] }, { processes: [] }]);
    expect(await survivors(tree, [], GIT_GRACE, c.deps)).toEqual({
      left: ['claude.exe 11', 'git.exe 12'],
    });
    expect(c.reads()).toBe(1);
  });

  it('waits for every process when the grace names none', async () => {
    const c = clock([{ processes: [claude] }, { processes: [] }]);
    expect(await survivors(tree, [], { ms: 1_000 }, c.deps)).toEqual({ left: [] });
  });

  it('says so when the list stops being readable, with what it last saw', async () => {
    const c = clock([{ processes: [git] }, { unread: 'no answer' }]);
    expect(await survivors(tree, [], GIT_GRACE, c.deps)).toEqual({
      unread: 'no answer; last seen running: git.exe 12',
    });
  });
});
