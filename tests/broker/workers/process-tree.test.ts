import { describe, expect, it } from 'vitest';
import { treeOf, type WinProcess } from '../../live/process-tree.ts';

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
