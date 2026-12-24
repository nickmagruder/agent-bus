import { describe, expect, it } from 'vitest';
import type { BudgetReading } from '../../src/broker/budget.ts';
import {
  attributeTokens,
  pairReadings,
  type AttemptSpan,
  type ReadingPair,
} from '../../src/broker/task-attribution.ts';
import type { TokenTotals } from '../../src/shared/task-usage.ts';

const WINDOW = '5-hour';

/** `20:01` or `20:01:30` on the test's day; `25:15` is 01:15 the next day. */
function time(clock: string): string {
  const [hours = 0, minutes = 0, seconds = 0] = clock.split(':').map(Number);
  return new Date(Date.UTC(2026, 10, 22, hours, minutes, seconds)).toISOString();
}

interface ReadingOptions {
  resets?: string | null;
  source?: BudgetReading['source'];
  window?: string;
}

function reading(
  clock: string,
  usedPercent: number,
  { resets = '23:00', source = 'codex-app-server', window = WINDOW }: ReadingOptions = {},
): BudgetReading {
  const resetsAt = resets === null ? null : time(resets);
  return { at: time(clock), source, windows: [{ window, usedPercent, resetsAt }] };
}

/** An attempt from 20:00 to `end`, looked at long after unless `now` says otherwise. */
function pair(readings: BudgetReading[], { end = '20:30' as string | null, now = '22:00' } = {}) {
  const span = { startedAt: time('20:00'), endedAt: end === null ? null : time(end) };
  return pairReadings(span, readings, new Date(time(now)));
}

const reasons = (pairs: ReadingPair[]) => pairs.map((p) => ('reason' in p ? p.reason : 'number'));
const points = (pairs: ReadingPair[]) =>
  pairs.map((p) => ('reason' in p ? p.reason : p.percentPoints));

describe('pairing the readings around an attempt (#273)', () => {
  it('subtracts the readings either side', () => {
    expect(pair([reading('19:55', 10), reading('20:31', 22)])).toEqual([
      {
        window: WINDOW,
        before: time('19:55'),
        after: time('20:31'),
        percentPoints: 12,
        selfReported: false,
      },
    ]);
  });

  it('says when the numbers were self-reported', () => {
    const own = { source: 'self-reported' } as const;
    expect(pair([reading('19:55', 10, own), reading('20:31', 22, own)])).toMatchObject([
      { percentPoints: 12, selfReported: true },
    ]);
  });

  it('rounds to one decimal, and gives 0 for a real 0', () => {
    expect(points(pair([reading('19:55', 10.1), reading('20:31', 10.4)]))).toEqual([0.3]);
    expect(points(pair([reading('19:55', 10), reading('20:31', 10)]))).toEqual([0]);
  });

  it('prefers the last reading before the start and the first after the end', () => {
    const readings = [
      reading('19:52', 5),
      reading('19:58', 10),
      reading('20:01', 11),
      reading('20:29', 20),
      reading('20:31', 22),
      reading('20:35', 30),
    ];
    expect(points(pair(readings))).toEqual([12]);
  });

  it.each([
    ['19:49', '20:30', 'no_before'],
    ['19:50', '20:30', 12],
    ['20:01', '20:30', 12],
    ['20:02', '20:30', 12],
    ['20:03', '20:30', 'no_before'],
    // A tenth of a 4-minute attempt is 24 seconds.
    ['20:00:24', '20:04', 12],
    ['20:00:25', '20:04', 'no_before'],
  ])('with a before reading at %s and an end at %s gives %s', (at, end, expected) => {
    const after = end === '20:04' ? '20:05' : '20:31';
    expect(points(pair([reading(at, 10), reading(after, 22)], { end }))).toEqual([expected]);
  });

  it('falls back to a reading just before the end once the 10 minutes have passed', () => {
    const readings = [reading('19:55', 10), reading('20:29', 22)];
    expect(points(pair(readings, { now: '20:39' }))).toEqual(['open']);
    expect(points(pair(readings, { now: '20:40' }))).toEqual([12]);
    expect(points(pair([reading('19:55', 10), reading('20:27', 22)], { now: '20:40' }))).toEqual([
      'no_after',
    ]);
  });

  it('ignores a reading more than 10 minutes after the end', () => {
    expect(points(pair([reading('19:55', 10), reading('20:40', 22)]))).toEqual([12]);
    expect(points(pair([reading('19:55', 10), reading('20:40:01', 22)]))).toEqual(['no_after']);
  });

  it("counts others' use from when the before reading began", () => {
    const before = { ...reading('19:55', 10), beganAt: time('19:54:50') };
    expect(pair([before, reading('20:31', 22)])).toMatchObject([{ before: time('19:54:50') }]);
  });

  it('never uses one reading as both', () => {
    expect(points(pair([reading('20:01', 10)], { end: '20:00:30' }))).toEqual(['no_before']);
    // Too far inside a 3-minute attempt to be either, so there is no window to name.
    expect(pair([reading('20:01:30', 10)], { end: '20:03' })).toEqual([]);
  });

  it('is open while the attempt runs, or may still get its after reading', () => {
    const before = [reading('19:55', 10)];
    expect(reasons(pair(before, { end: null }))).toEqual(['open']);
    expect(reasons(pair(before, { now: '20:39' }))).toEqual(['open']);
    expect(reasons(pair(before, { now: '20:40' }))).toEqual(['no_after']);
  });

  it.each([
    [90, 100],
    [100, 100],
  ])('has no number once the limit is reached (%d to %d)', (from, to) => {
    expect(reasons(pair([reading('19:55', from), reading('20:31', to)]))).toEqual([
      'limit_reached',
    ]);
  });

  it('has no number across a reset, even when use went up', () => {
    const readings = [
      reading('19:55', 10, { resets: '20:15' }),
      reading('20:31', 22, { resets: '25:15' }),
    ];
    expect(reasons(pair(readings))).toEqual(['reset']);
  });

  it('takes a fall between the readings for a reset', () => {
    const readings = [reading('19:55', 10), reading('20:10', 3), reading('20:31', 22)];
    expect(reasons(pair(readings))).toEqual(['reset']);
  });

  it('takes a reset time that passed before the after reading for a reset', () => {
    const resets = { resets: '20:31' };
    expect(reasons(pair([reading('19:55', 10, resets), reading('20:31', 22, resets)]))).toEqual([
      'reset',
    ]);
  });

  it.each([
    ['23:05', 12],
    ['23:05:01', 'reset'],
    ['22:55', 12],
    ['22:54:59', 'reset'],
  ])('compares reset times with 5 minutes of slack (23:00 then %s)', (resets, expected) => {
    expect(points(pair([reading('19:55', 10), reading('20:31', 22, { resets })]))).toEqual([
      expected,
    ]);
  });

  it('needs both reset times', () => {
    const none = { resets: null };
    const wanted = ['no_reset_time'];
    expect(reasons(pair([reading('19:55', 10, none), reading('20:31', 22)]))).toEqual(wanted);
    expect(reasons(pair([reading('19:55', 10), reading('20:31', 22, none)]))).toEqual(wanted);
  });

  it('gives each window in either reading its own answer, sorted by name', () => {
    const readings = [
      reading('19:55', 10, { window: 'weekly' }),
      reading('20:31', 22, { window: '5-hour' }),
    ];
    expect(pair(readings)).toEqual([
      { window: '5-hour', reason: 'no_before' },
      { window: 'weekly', reason: 'no_after' },
    ]);
  });

  it("doesn't compare different sources", () => {
    const readings = [reading('19:55', 10), reading('20:31', 22, { source: 'self-reported' })];
    expect(reasons(pair(readings))).toEqual(['source_changed']);
  });

  it("doesn't trust GitHub's billing numbers yet", () => {
    const billing = { source: 'github-billing' } as const;
    expect(reasons(pair([reading('19:55', 10, billing), reading('20:31', 22, billing)]))).toEqual([
      'source_unconfirmed',
    ]);
  });

  it('has nothing to say without a reading on either side', () => {
    expect(pair([])).toEqual([]);
    expect(pair([reading('20:15', 10)])).toEqual([]);
  });
});

describe("counting an attempt's tokens (#360)", () => {
  const span = (start: string, end: string | null): AttemptSpan => ({
    startedAt: time(start),
    endedAt: end === null ? null : time(end),
  });
  const total = (input: number, model = 'model-a', output = 0): TokenTotals => ({
    model,
    effort: 'high',
    input,
    output,
    cacheRead: 0,
    cacheWrite: 0,
    reasoning: 0,
  });
  const count = (clock: string, ...totals: TokenTotals[]) => ({ at: time(clock), totals });
  const RUN = span('20:00', '20:30');

  it('subtracts the last count at or before the start from the first at or after the end', () => {
    const counts = [
      count('10:00', total(100)),
      count('20:00', total(1000, 'model-a', 10)),
      count('20:10', total(1500, 'model-a', 40)),
      count('20:30', total(3000, 'model-a', 60), total(7, 'model-b')),
      count('20:40', total(9000, 'model-a', 90)),
    ];
    expect(attributeTokens(RUN, counts, [])).toEqual({
      status: 'observed',
      totals: [total(2000, 'model-a', 50), total(7, 'model-b')],
    });
  });

  it("a resumed session's old tokens aren't counted", () => {
    // Counted hours before the start: tokens have no age limit.
    const counts = [count('12:00', total(5000)), count('25:15', total(7000))];
    expect(attributeTokens(RUN, counts, [])).toEqual({
      status: 'observed',
      totals: [total(2000)],
    });
  });

  it('a new session starts from its empty SessionStart count', () => {
    const counts = [count('19:59'), count('20:31', total(2000))];
    expect(attributeTokens(RUN, counts, [])).toEqual({
      status: 'observed',
      totals: [total(2000)],
    });
  });

  it("doesn't charge a turn that wasn't counted to the attempt", () => {
    const missed = (clock: string) => ({ at: time(clock), totals: null });
    const [before, after] = [count('19:00', total(5)), count('20:40', total(9))];
    const unknown = { status: 'unknown', reason: 'not_counted' };
    expect(attributeTokens(RUN, [before, missed('19:30'), after], [])).toEqual(unknown);
    expect(attributeTokens(RUN, [before, missed('20:35'), after], [])).toEqual(unknown);
    // Its use is in the next count, and all of it is the attempt's.
    expect(attributeTokens(RUN, [before, missed('20:10'), after], [])).toMatchObject({
      status: 'observed',
      totals: [total(4)],
    });
  });

  it('leaves out a model the attempt did not use', () => {
    const counts = [
      count('19:59', total(5, 'model-b')),
      count('20:31', total(5, 'model-b'), total(9)),
    ];
    expect(attributeTokens(RUN, counts, [])).toMatchObject({ totals: [total(9)] });
  });

  it.each([
    ['open', span('20:00', null), [count('19:59'), count('20:31', total(5))]],
    ['no_before', RUN, [count('20:01', total(5000)), count('20:31', total(7000))]],
    ['no_before', RUN, []],
    ['no_after', RUN, [count('19:59', total(5)), count('20:29', total(9))]],
  ])('is unknown, not the running total: %s', (reason, run, counts) => {
    expect(attributeTokens(run, counts, [])).toEqual({ status: 'unknown', reason });
  });

  it.each([
    ['the total', [total(50, 'model-a', 90)]],
    ['one of its counts', [total(200, 'model-a', 5)]],
    ['a model, which went', [total(999, 'model-b')]],
  ])('a total that fell is unknown, even if it rose again: %s', (_, fell) => {
    const before = count('19:59', total(100, 'model-a', 10));
    const after = count('20:31', total(900, 'model-a', 99), total(999, 'model-b'));
    const reason = { status: 'unknown', reason: 'total_fell' };
    expect(attributeTokens(RUN, [before, count('20:31', ...fell)], [])).toEqual(reason);
    expect(attributeTokens(RUN, [before, count('20:10', ...fell), after], [])).toEqual(reason);
  });

  it('is shared when the session held another task between the two counts', () => {
    const counts = [count('19:50'), count('20:50', total(2000))];
    const first = span('20:00', '20:10');
    const second = span('20:20', '20:40');
    for (const [run, other] of [
      [first, second],
      [second, first],
    ] as const) {
      expect(attributeTokens(run, counts, [other])).toEqual({
        status: 'shared',
        totals: [total(2000)],
      });
    }
    const apart = [span('19:00', '19:40'), span('21:00', null)];
    expect(attributeTokens(first, counts, apart)).toMatchObject({ status: 'observed' });
    expect(attributeTokens(first, counts, [span('19:00', null)])).toMatchObject({
      status: 'shared',
    });
  });
});
