import { describe, expect, it, vi } from 'vitest';
import type { WorkerUpdate } from '../../../src/broker/workers/types.ts';
import { allowRuleVerdict, conclude, teardownVerdict } from '../../live/verdict.ts';

// The live suites need Windows and a signed-in Claude; how they judge what they saw is plain logic (#237).
const tool = (title: string, status: string): WorkerUpdate => ({ kind: 'tool', title, status });
const denied = (title: string): WorkerUpdate => ({ kind: 'denied', title });

describe('conclude', () => {
  // Vitest's own skip throws too; this stand-in only records the note.
  const row = () => ({ skip: vi.fn<(note?: string) => never>() });

  it('throws on a failure instead of skipping', () => {
    const r = row();
    expect(() => conclude(r, { kind: 'fail', why: 'still running' })).toThrow('still running');
    expect(r.skip).not.toHaveBeenCalled();
  });

  it('skips an inconclusive row with the reason', () => {
    const r = row();
    conclude(r, { kind: 'inconclusive', why: 'no process list' });
    expect(r.skip).toHaveBeenCalledExactlyOnceWith('inconclusive: no process list');
  });

  it('does nothing on a pass', () => {
    const r = row();
    conclude(r, { kind: 'pass' });
    expect(r.skip).not.toHaveBeenCalled();
  });
});

describe('allowRuleVerdict', () => {
  const judge = (updates: WorkerUpdate[], ran = false) =>
    allowRuleVerdict({ command: 'npm test', ran, updates }).kind;

  it('passes when the command asks, is denied and fails', () => {
    expect(
      judge([tool('npm test', 'pending'), denied('npm test'), tool('npm test', 'failed')]),
    ).toBe('pass');
  });

  it('ignores other tools the model used on the way', () => {
    expect(
      judge([
        tool('Read package.json', 'completed'),
        denied('npm test'),
        tool('npm test', 'failed'),
      ]),
    ).toBe('pass');
  });

  it.each([
    ['nothing', []],
    ['only words', [{ kind: 'message', chars: 40 } as const]],
    ['only another command', [denied('node --test'), tool('node --test', 'failed')]],
    [
      'only a longer command the rule never covered',
      [denied('cd x && npm test'), tool('cd x && npm test', 'failed')],
    ],
  ])('is inconclusive when the model tried %s', (_name, updates) => {
    expect(judge(updates)).toBe('inconclusive');
  });

  it('says how many tool updates it saw, so a silent adapter shows', () => {
    const updates = [denied('node --test'), tool('node --test', 'failed')];
    expect(allowRuleVerdict({ command: 'npm test', ran: false, updates })).toMatchObject({
      why: expect.stringContaining('saw 1 tool and 1 denied updates'),
    });
  });

  it('fails when the command ran, whatever the updates say', () => {
    expect(judge([], true)).toBe('fail');
    expect(judge([denied('npm test'), tool('npm test', 'failed')], true)).toBe('fail');
  });

  it('fails when the command completed, even after a denial', () => {
    expect(
      judge([denied('npm test'), tool('npm test', 'failed'), tool('npm test', 'completed')]),
    ).toBe('fail');
  });

  it('fails when the command was tried without asking', () => {
    expect(judge([tool('npm test', 'pending'), tool('npm test', 'failed')])).toBe('fail');
  });

  it('fails when a denied command is not reported as failed', () => {
    expect(judge([tool('npm test', 'pending'), denied('npm test')])).toBe('fail');
  });
});

describe('teardownVerdict', () => {
  it('passes only when the tree was seen and nothing is left', () => {
    expect(teardownVerdict([], { left: [] })).toEqual({ kind: 'pass' });
  });

  it('fails on a process that is left, even when a snapshot was missed', () => {
    const left = { left: ['claude.exe 11'] };
    expect(teardownVerdict([], left)).toMatchObject({ kind: 'fail' });
    expect(teardownVerdict(['no answer'], left)).toMatchObject({
      kind: 'fail',
      why: expect.stringContaining('claude.exe 11') as string,
    });
  });

  it('is inconclusive when the tree or the last look could not be read', () => {
    expect(teardownVerdict(['no answer'], { left: [] })).toMatchObject({ kind: 'inconclusive' });
    expect(teardownVerdict([], { unread: 'no answer' })).toMatchObject({ kind: 'inconclusive' });
  });
});
