import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BUDGET, Budget, type BudgetSource, type BudgetWindow } from '../../src/broker/budget.ts';
import { quotaReport, type QuotaReportRow } from '../../src/broker/quota-report.ts';
import { Store } from '../../src/broker/store.ts';
import type { Platform } from '../../src/shared/platform.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = new Date('2026-12-23T08:00:00Z');

let store: Store;
let budget: Budget;
let now: Date;

beforeEach(() => {
  now = START;
  store = new Store(':memory:', { now: () => now });
  budget = new Budget(store, () => now);
});

afterEach(() => store.close());

const pass = (ms: number) => (now = new Date(now.getTime() + ms));
const at = (ms: number) => new Date(START.getTime() + ms).toISOString();

/** A window that resets `resetsIn` after the test's start. */
function win(window: string, usedPercent: number, resetsIn: number | null, minutes?: number) {
  return {
    window,
    usedPercent,
    windowMinutes: minutes ?? null,
    resetsAt: resetsIn === null ? null : at(resetsIn),
  } satisfies BudgetWindow;
}

const SOURCES: Record<Platform, BudgetSource> = {
  claude: 'self-reported',
  codex: 'codex-app-server',
  copilot: 'github-billing',
  antigravity: 'agy-usage',
};

function read(platform: Platform, ...windows: BudgetWindow[]): void {
  budget.record(platform, SOURCES[platform], windows);
}

const report = (...platforms: Platform[]) =>
  quotaReport(budget.snapshot(platforms.length > 0 ? platforms : undefined));

function only(platform: Platform): QuotaReportRow {
  const { rows } = report(platform);
  expect(rows).toHaveLength(1);
  return rows[0] as QuotaReportRow;
}

/** The report's Markdown cells for a platform's only window. */
function cells(platform: Platform): string[] {
  only(platform);
  const line = report(platform).table.split('\n')[2] ?? '';
  return line
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.trim());
}

const historyCount = () =>
  (
    store.db.prepare('SELECT COUNT(*) AS n FROM platform_budget_history').get() as {
      n: number;
    }
  ).n;

describe('quota report: balance and color', () => {
  // Half of a 5-hour window is left, so the balance is 50 minus percent used.
  it.each([
    [50, 0, 'green', '🟢', '0 pp'],
    [30, 20, 'green', '🟢', '+20 pp'],
    [50.001, -0.001, 'yellow', '🟡', '−0.001 pp'],
    [59.99, -9.99, 'yellow', '🟡', '−9.99 pp'],
    [60, -10, 'orange', '🟠', '−10 pp'],
    [74.96, -24.96, 'orange', '🟠', '−24.96 pp'],
    [75, -25, 'red', '🔴', '−25 pp'],
    [90, -40, 'red', '🔴', '−40 pp'],
  ])('%s percent used at half time is %s pp: %s', (used, balance, status, icon, shown) => {
    read('codex', win('5-hour', used, 2.5 * HOUR, 300));
    expect(only('codex')).toMatchObject({
      status,
      balancePoints: balance,
      quotaLeftPercent: Number((100 - used).toFixed(9)),
      timeLeftPercent: 50,
    });
    const [name, , time, points] = cells('codex');
    expect([name, time, points]).toEqual([`${icon} Codex, 5-hour`, '50%', shown]);
  });

  it('decides from unrounded values, not the ones shown', () => {
    // 49.6% left against 49.5% of the time: both show as 50%, but it is ahead.
    read('codex', win('5-hour', 50.4, 0.495 * 5 * HOUR, 300));
    expect(only('codex')).toMatchObject({ status: 'green', balancePoints: 0.1 });
    // An answer's binary fraction doesn't move it across a cutoff.
    read('codex', win('5-hour', (1 - 0.4) * 100, 2.5 * HOUR, 300));
    expect(only('codex')).toMatchObject({ status: 'orange', balancePoints: -10 });
  });

  it.each([
    [80, false, '20%'],
    [80.04, true, '19.96% (low)'],
    [95, true, '5% (low)'],
  ])('flags under 20 percent left, even ahead of pace: %s percent used', (used, low, shown) => {
    read('codex', win('5-hour', used, 1 * MINUTE, 300));
    expect(only('codex')).toMatchObject({ status: 'green', low });
    expect(cells('codex')[1]).toBe(shown);
  });
});

describe('quota report: time left and reset', () => {
  it.each([
    ['2027-01-01T00:00:00.000Z', 31],
    ['2027-03-01T00:00:00.000Z', 28],
    ['2027-05-01T00:00:00.000Z', 30],
  ])('uses the real length of the calendar month before %s', (resetsAt, days) => {
    now = new Date(new Date(resetsAt).getTime() - 7 * DAY);
    read('copilot', { window: 'monthly', usedPercent: 45, windowMinutes: null, resetsAt });
    expect(only('copilot').timeLeftPercent).toBeCloseTo((7 / days) * 100, 9);
  });

  it("doesn't guess a month's bounds when it resets mid-month", () => {
    read('claude', win('Monthly', 45, 7 * DAY));
    expect(only('claude')).toMatchObject({
      quotaLeftPercent: 55,
      timeLeftPercent: null,
      status: 'unknown',
      resetsIn: '7 days',
    });
  });

  it.each([
    ['Weekly · all models', 3.5 * DAY, 50],
    ['5-hour', 1 * HOUR, 20],
    ['30-day', 3 * DAY, 10],
    ['Mystery', 1 * HOUR, null],
    // Longer than the window can be: the name says nothing about its length.
    ['5-hour', 6 * HOUR, null],
  ])('takes the length from the name when the source has none: %s', (window, resetsIn, left) => {
    read('claude', win(window, 10, resetsIn));
    expect(only('claude').timeLeftPercent).toBe(left);
  });

  it.each([
    [17 * DAY + 23 * HOUR, '17 days'],
    [2 * DAY - 1, '1 day'],
    [1 * DAY, '1 day'],
    [1 * DAY - 1, '23 h'],
    [1 * HOUR, '1 h'],
    [1 * HOUR - 1, 'under 1 h'],
  ])('counts down %d ms as "%s"', (resetsIn, shown) => {
    read('codex', win('30-day', 10, resetsIn, 43_200));
    expect(cells('codex')[4]).toBe(shown);
  });

  it('compares quota and time at the reading, not at the call', () => {
    read('codex', win('5-hour', 50, 2.5 * HOUR, 300));
    pass(HOUR);
    expect(only('codex')).toMatchObject({
      balancePoints: 0,
      resetsIn: '2 h',
      observedAt: START.toISOString(),
    });
  });

  it('shows an unused window that has not started as 100% against 100%', () => {
    read('antigravity', win('Gemini 5-hour', 0, null, 300), win('Claude and GPT weekly', 5, DAY));
    const unstarted = report('antigravity').rows.find((r) => r.window === 'Gemini 5-hour');
    expect(unstarted).toMatchObject({
      quotaLeftPercent: 100,
      timeLeftPercent: 100,
      status: 'green',
      resetsIn: 'not started',
    });
    // A missing reset alone proves nothing.
    read('codex', win('5-hour', 1, null, 300));
    expect(only('codex')).toMatchObject({
      quotaLeftPercent: 99,
      timeLeftPercent: null,
      status: 'unknown',
      resetsIn: 'unknown',
    });
  });
});

describe('quota report: stale and missing readings', () => {
  it('shows an old reading as unknown but keeps its reset, counted from now', () => {
    read('codex', win('weekly', 90, 3.5 * DAY, 10_080));
    pass(BUDGET.staleMs['codex-app-server'] + 1);
    expect(only('codex')).toMatchObject({
      stale: true,
      status: 'unknown',
      quotaLeftPercent: null,
      low: false,
      balancePoints: null,
      resetsIn: '3 days',
      exhaustion: { state: 'unknown' },
    });
    expect(only('codex').timeLeftPercent).toBeCloseTo(48.8, 1);
    expect(cells('codex').slice(0, 2)).toEqual(['⚪ Codex, weekly', 'Unknown']);
    expect(report('codex').table).toContain('Codex 2026-12-23 00:00 (stale).');
  });

  it('shows a window that has reset since it was read as unknown', () => {
    read('codex', win('5-hour', 90, 1 * HOUR, 300), win('weekly', 10, 6 * DAY, 10_080));
    pass(HOUR);
    const [weekly, short] = report('codex').rows;
    expect(weekly).toMatchObject({ window: 'weekly', stale: false, quotaLeftPercent: 90 });
    expect(short).toMatchObject({ stale: true, status: 'unknown', resetsIn: 'unknown' });
    expect(report('codex').table).not.toContain('(stale)');
  });

  it('shows a reading that came with a past reset as unknown', () => {
    read('claude', win('5-hour', 100, -1000));
    expect(only('claude')).toMatchObject({
      quotaLeftPercent: null,
      low: false,
      stale: true,
      exhaustion: { state: 'unknown' },
    });
  });

  it('lists every platform and both Antigravity pools with no reading at all', () => {
    const { rows, table } = report();
    expect(rows.map((r) => [r.platform, r.window, r.status])).toEqual([
      ['claude', null, 'unknown'],
      ['codex', null, 'unknown'],
      ['copilot', null, 'unknown'],
      ['antigravity', 'Claude and GPT', 'unknown'],
      ['antigravity', 'Gemini', 'unknown'],
    ]);
    expect(table).toContain('| ⚪ Copilot | Unknown | Unknown | Unknown | Unknown | Unknown |');
    expect(table).toContain('Claude Code no reading; Codex no reading;');
  });

  it('says when windows may be missing', () => {
    read('codex', win('weekly', 10, DAY, 10_080));
    expect(report('codex').table).not.toContain('may be missing');
    const names = Array.from({ length: BUDGET.maxWindows }, (_, i) => `Weekly · Model ${i}`);
    read('claude', ...names.map((name) => win(name, 10, DAY)));
    expect(report().table).toContain('Some windows may be missing: Claude Code.');
  });
});

describe('quota report: order and table', () => {
  it('puts weekly and monthly windows first, then short ones, with both pools', () => {
    read('antigravity', win('Gemini 5-hour', 10, HOUR, 300), win('Gemini weekly', 10, DAY, 10_080));
    read('claude', win('5-hour', 90, HOUR), win('Weekly · all models', 60, 3.5 * DAY));
    read('codex', win('5-hour', 10, HOUR, 300), win('90-minute', 10, HOUR, 90));
    read('copilot', win('monthly', 10, null), win('Extra', 10, HOUR));
    expect(report().rows.map((r) => `${r.platform} ${r.window}`)).toEqual([
      'copilot monthly',
      'antigravity Gemini weekly',
      'claude Weekly · all models',
      'antigravity Claude and GPT',
      'codex 90-minute',
      'codex 5-hour',
      'antigravity Gemini 5-hour',
      'claude 5-hour',
      'copilot Extra',
    ]);
  });

  it('sorts each group by quota left, with unknown and stale rows last', () => {
    read('claude', win('Weekly', 80, 6 * DAY), win('5-hour', 80, HOUR));
    read('codex', win('weekly', 30, 6 * DAY, 10_080), win('5-hour', 30, 4 * HOUR, 300));
    // Both will have reset by the time of the report, so they are stale.
    read('copilot', win('Weekly', 0, HOUR / 2), win('1-hour', 0, HOUR / 2));
    pass(HOUR / 2);
    expect(report().rows.map((r) => [r.platform, r.window, r.quotaLeftPercent])).toEqual([
      ['codex', 'weekly', 70],
      ['claude', 'Weekly', 20],
      ['copilot', 'Weekly', null],
      ['antigravity', 'Claude and GPT', null],
      ['antigravity', 'Gemini', null],
      ['codex', '5-hour', 70],
      ['claude', '5-hour', 20],
      ['copilot', '1-hour', null],
    ]);
  });

  it('keeps the platform, length and name order for equal quota left', () => {
    read('codex', win('weekly b', 10, DAY, 10_080), win('weekly a', 10, DAY, 10_080));
    read('claude', win('Monthly', 10, DAY), win('Weekly', 10, DAY), win('5-hour', 10, HOUR));
    read('copilot', win('90-minute', 10, HOUR, 90));
    expect(
      report('copilot', 'codex', 'claude').rows.map((r) => `${r.platform} ${r.window}`),
    ).toEqual([
      'claude Monthly',
      'claude Weekly',
      'codex weekly a',
      'codex weekly b',
      'copilot 90-minute',
      'claude 5-hour',
    ]);
  });

  it('is ready to paste, with the reading time in Los Angeles', () => {
    read('claude', win('Weekly · all models', 60, 3.5 * DAY), win('5-hour', 90, 4.5 * HOUR));
    expect(report('claude').table).toBe(
      [
        '| Platform and window | Quota left | Time left | Balance | Reset | Estimated exhaustion |',
        '| --- | ---: | ---: | ---: | --- | --- |',
        '| 🟠 Claude Code, "Weekly · all models" | 40% | 50% | −10 pp | 3 days | Unknown |',
        '| 🔴 Claude Code, "5-hour" | 10% (low) | 90% | −80 pp | 4 h | Unknown |',
        '',
        'Read (America/Los_Angeles): Claude Code 2026-12-23 00:00.',
      ].join('\n'),
    );
  });

  it("keeps a window's name from breaking the table", () => {
    read('codex', win('week|ly\n`x`', 10, HOUR));
    expect(cells('codex')[0]).toBe('⚪ Codex, week ly  x');
  });
});

describe('quota report: estimated exhaustion', () => {
  const five = (used: number, resetsIn = 5 * HOUR) => {
    read('codex', win('5-hour', used, resetsIn, 300));
  };
  const state = () => only('codex').exhaustion.state;

  it('projects the average rate since the first reading of the period', () => {
    five(10);
    pass(30 * MINUTE);
    five(20);
    pass(30 * MINUTE);
    five(50);
    // 40 points in an hour: the other 50 last 75 minutes.
    expect(only('codex').exhaustion).toEqual({ state: 'estimated', at: at(2.25 * HOUR) });
    expect(cells('codex')[5]).toBe('2026-12-23 02:15');
  });

  it('says the reset comes first, also on a tie', () => {
    five(0);
    pass(1 * HOUR);
    five(20);
    expect(state()).toBe('reset_first');
    expect(cells('codex')[5]).toBe('Reset first');
    five(20.1);
    expect(state()).toBe('estimated');
  });

  it('is unknown on one reading, too short a span or too small a rise', () => {
    five(10);
    expect(state()).toBe('unknown');
    pass(30 * MINUTE - 1);
    five(40);
    expect(state()).toBe('unknown');
    pass(1);
    five(40);
    expect(state()).toBe('estimated');
    five(10.9);
    pass(1 * HOUR);
    five(12.8);
    expect(state()).toBe('unknown');
  });

  it.each([
    ['steady use', 1, 40, 60, 'estimated'],
    ['idle then burst, average outlasting the reset', 3.75, 10, 75, 'unknown'],
    ['idle then burst, both running out', 1, 3, 50, 'unknown'],
    ['burst then idle', 1, 60, 60, 'unknown'],
    ['reset first at either rate', 3.75, 10, 12, 'reset_first'],
  ])('compares the recent rate with the average: %s', (_, hours, middle, last, expected) => {
    five(1);
    pass(hours * HOUR);
    five(middle);
    pass(30 * MINUTE);
    five(last);
    expect(state()).toBe(expected);
  });

  it('sees a burst shorter than the least span after a gap in readings', () => {
    five(10);
    pass(230 * MINUTE);
    five(10);
    pass(25 * MINUTE);
    five(75);
    expect(state()).toBe('unknown');
  });

  it('needs a longer span for a weekly window', () => {
    const weekly = (used: number) => read('codex', win('weekly', used, 5 * DAY, 10_080));
    weekly(10);
    pass(6 * HOUR - 1);
    weekly(40);
    expect(state()).toBe('unknown');
    pass(1);
    weekly(40);
    expect(only('codex').exhaustion).toEqual({ state: 'estimated', at: at(18 * HOUR) });
  });

  it('is unknown when the rate is not positive', () => {
    five(30);
    pass(1 * HOUR);
    five(30);
    expect(state()).toBe('unknown');
    pass(1 * HOUR);
    five(29.8);
    expect(state()).toBe('unknown');
  });

  it('never spans a reset, by its new time or by a fall in use', () => {
    five(10);
    pass(1 * HOUR);
    five(60, 6 * HOUR);
    expect(state()).toBe('unknown');
    pass(1 * HOUR);
    five(80, 6 * HOUR);
    // 20 points an hour from the new period's own readings.
    expect(only('codex').exhaustion).toEqual({ state: 'estimated', at: at(3 * HOUR) });
    pass(5 * MINUTE);
    five(5, 6 * HOUR);
    expect(state()).toBe('unknown');
    expect(historyCount()).toBe(1);
  });

  it('notices a fall from a reading it kept no sample of', () => {
    five(10);
    pass(5 * MINUTE);
    five(50);
    pass(55 * MINUTE);
    five(20);
    expect(state()).toBe('unknown');
  });

  it('starts over when the reset time slides a little at every reading', () => {
    for (let i = 0; i < 12; i++) {
      five(i, 5 * HOUR + i * 4 * MINUTE);
      pass(4 * MINUTE);
    }
    expect(state()).toBe('unknown');
  });

  it('allows for a reset time that differs by seconds', () => {
    five(10);
    pass(1 * HOUR);
    five(50, 5 * HOUR + 2000);
    expect(state()).toBe('estimated');
  });

  it('says so once the quota is used up', () => {
    five(100);
    expect(state()).toBe('used_up');
    expect(cells('codex')[5]).toBe('Used up');
  });
});

describe('quota history storage', () => {
  it('keeps one sample per 15 minutes, and none without a reset time', () => {
    read('codex', win('5-hour', 1, 5 * HOUR, 300), win('weekly', 0, null, 10_080));
    for (let i = 0; i < 29; i++) {
      pass(1 * MINUTE);
      read('codex', win('5-hour', 2, 5 * HOUR, 300));
    }
    expect(historyCount()).toBe(2);
  });

  it('drops samples over a day old', () => {
    read('codex', win('weekly', 1, 6 * DAY, 10_080));
    pass(1 * DAY);
    read('codex', win('weekly', 2, 6 * DAY, 10_080));
    expect(historyCount()).toBe(2);
    pass(1);
    read('codex', win('weekly', 3, 6 * DAY, 10_080));
    expect(historyCount()).toBe(1);
  });

  it('drops samples from the future after the clock is set back', () => {
    read('codex', win('weekly', 1, 6 * DAY, 10_080));
    pass(-1 * HOUR);
    read('codex', win('weekly', 1, 6 * DAY, 10_080));
    expect(historyCount()).toBe(1);
  });

  it('caps each platform, whatever names its windows have, and leaves the others alone', () => {
    read('codex', win('weekly', 1, 6 * DAY, 10_080));
    for (let i = 0; i < 110; i++) {
      pass(1000);
      const names = Array.from({ length: BUDGET.maxWindows }, (_, n) => `Name ${i} ${n}`);
      read('claude', ...names.map((name) => win(name, 1, DAY)));
    }
    expect(historyCount()).toBe(BUDGET.history.maxPerPlatform + 1);
  });
});
