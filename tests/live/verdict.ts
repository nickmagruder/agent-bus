/**
 * How the live rows judge what they saw (#237). A row is inconclusive only
 * when something outside the code under test kept it from checking (the model
 * never tried, Windows gave no process list); any sign of a real failure wins.
 */
import type { WorkerUpdate } from '../../src/broker/workers/types.ts';
import type { Survivors } from './process-tree.ts';

export type Verdict =
  { kind: 'pass' } | { kind: 'fail'; why: string } | { kind: 'inconclusive'; why: string };

/**
 * Ends a row with its verdict: a failure throws, and an inconclusive row shows
 * as skipped with the reason, never as passed. Call it last, after every
 * check that doesn't depend on what is missing.
 */
export function conclude(row: { skip: (note?: string) => never }, verdict: Verdict): void {
  if (verdict.kind === 'fail') throw new Error(verdict.why);
  if (verdict.kind === 'inconclusive') row.skip(`inconclusive: ${verdict.why}`);
}

/**
 * Whether a command the project allows was still asked for and denied. Only
 * the exact `command` counts as tried: the project's rule doesn't cover a
 * longer one, so a denial of that shows nothing. `ran` is the command's own
 * mark, so a run counts however the model started it.
 */
export function allowRuleVerdict(o: {
  command: string;
  ran: boolean;
  updates: readonly WorkerUpdate[];
}): Verdict {
  const asked = o.updates.some((u) => u.kind === 'denied' && u.title.trim() === o.command);
  const statuses = o.updates.flatMap((u) =>
    u.kind === 'tool' && u.title.trim() === o.command ? [u.status] : [],
  );
  if (o.ran || statuses.includes('completed')) {
    return { kind: 'fail', why: `\`${o.command}\` ran in a read-only worker` };
  }
  if (!asked && statuses.length === 0) {
    // The counts tell a model that refused from an adapter that stopped reporting tools.
    const count = (kind: WorkerUpdate['kind']) => o.updates.filter((u) => u.kind === kind).length;
    return {
      kind: 'inconclusive',
      why: `the model never tried \`${o.command}\` (saw ${count('tool')} tool and ${count('denied')} denied updates)`,
    };
  }
  if (!asked) return { kind: 'fail', why: `\`${o.command}\` was tried without asking` };
  if (!statuses.includes('failed')) {
    return { kind: 'fail', why: `\`${o.command}\` was denied but never reported as failed` };
  }
  return { kind: 'pass' };
}

/** Whether a worker's tree is gone; `missed` says why any snapshot of it could not be taken. */
export function teardownVerdict(missed: readonly string[], seen: Survivors): Verdict {
  if ('left' in seen && seen.left.length > 0) {
    return { kind: 'fail', why: `still running: ${seen.left.join(', ')}` };
  }
  const why = [...missed, ...('unread' in seen ? [seen.unread] : [])];
  return why.length > 0 ? { kind: 'inconclusive', why: why.join('; ') } : { kind: 'pass' };
}
