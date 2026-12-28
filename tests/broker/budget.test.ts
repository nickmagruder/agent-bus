import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  BUDGET,
  Budget,
  hardStopWarning,
  headroomLine,
  type BudgetWindow,
} from '../../src/broker/budget.ts';
import { BUDGET_POLL, BudgetPoller } from '../../src/broker/budget-poller.ts';
import {
  parseRateLimits,
  readFromAppServer,
  windowName,
  type CodexLimitsReader,
} from '../../src/broker/codex-limits.ts';
import type { Logger } from '../../src/broker/log.ts';
import { childEnv } from '../../src/shared/child-env.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { BusService } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskSlack, type TaskBudget } from '../../src/broker/task-slack.ts';
import { TaskStore } from '../../src/broker/task-store.ts';
import { TaskService } from '../../src/broker/tasks.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { USER_ID } from './fakes.ts';

let store: Store;
let budget: Budget;
let now: Date;

beforeEach(() => {
  now = new Date('2026-11-29T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  budget = new Budget(store, () => now);
});

afterEach(() => store.close());

const later = (ms: number) => new Date(now.getTime() + ms).toISOString();

function windowOf(window: string, usedPercent: number, resetsIn = 3_600_000): BudgetWindow {
  return { window, usedPercent, windowMinutes: null, resetsAt: later(resetsIn) };
}

function readings(): { platform: string; data: { source: string; windows: unknown[] } }[] {
  const rows = store.db
    .prepare("SELECT platform, data FROM events WHERE kind = 'budget.reading' ORDER BY id")
    .all() as { platform: string; data: string }[];
  return rows.map((row) => ({
    platform: row.platform,
    data: JSON.parse(row.data) as { source: string; windows: unknown[] },
  }));
}

describe('Budget', () => {
  it('is unknown with no reading, on every platform', () => {
    for (const platform of ['claude', 'codex', 'copilot'] as const) {
      expect(budget.headroom(platform)).toEqual({ platform, state: 'unknown' });
    }
  });

  it('shows the tightest window: the one most used', () => {
    budget.record('codex', 'codex-app-server', [windowOf('5-hour', 30), windowOf('weekly', 81.4)]);
    expect(budget.headroom('codex')).toEqual({
      platform: 'codex',
      state: 'known',
      window: 'weekly',
      percentLeft: 19,
      resetsAt: later(3_600_000),
      observedAt: now.toISOString(),
      source: 'codex-app-server',
      stale: false,
    });
    expect(budget.headroom('claude').state).toBe('unknown');
  });

  it('replaces the last reading, and audits each one with only the window fields', () => {
    budget.record('codex', 'codex-app-server', [windowOf('5-hour', 90), windowOf('weekly', 10)]);
    budget.record('codex', 'codex-app-server', [windowOf('30-day', 24)]);
    expect(budget.headroom('codex')).toMatchObject({ window: '30-day', percentLeft: 76 });
    const count = store.db
      .prepare("SELECT COUNT(*) AS n FROM platform_budget WHERE platform = 'codex'")
      .get() as { n: number };
    expect(count.n).toBe(1);
    expect(readings()).toEqual([
      {
        platform: 'codex',
        data: {
          source: 'codex-app-server',
          windows: [
            { window: '5-hour', usedPercent: 90, resetsAt: later(3_600_000) },
            { window: 'weekly', usedPercent: 10, resetsAt: later(3_600_000) },
          ],
        },
      },
      {
        platform: 'codex',
        data: {
          source: 'codex-app-server',
          windows: [{ window: '30-day', usedPercent: 24, resetsAt: later(3_600_000) }],
        },
      },
    ]);
  });

  it('skips a window that has reset since it was read, and is unknown once all have', () => {
    budget.record('codex', 'codex-app-server', [
      windowOf('5-hour', 95, 60_000),
      windowOf('weekly', 40, 86_400_000),
    ]);
    expect(budget.headroom('codex')).toMatchObject({ window: '5-hour', percentLeft: 5 });
    now = new Date(now.getTime() + 120_000);
    expect(budget.headroom('codex')).toMatchObject({ window: 'weekly', percentLeft: 60 });
    now = new Date(now.getTime() + 86_400_000);
    expect(budget.headroom('codex')).toEqual({ platform: 'codex', state: 'unknown' });
  });

  it('keeps a window with no reset time', () => {
    budget.record('codex', 'codex-app-server', [
      { window: 'primary', usedPercent: 50, windowMinutes: null, resetsAt: null },
    ]);
    expect(budget.headroom('codex')).toMatchObject({ window: 'primary', resetsAt: null });
  });

  it('marks a Codex reading stale after 2 hours, a self-reported one after 6', () => {
    budget.record('codex', 'codex-app-server', [windowOf('weekly', 10, 30 * 86_400_000)]);
    budget.record('claude', 'self-reported', [windowOf('weekly', 10, 30 * 86_400_000)]);
    now = new Date(now.getTime() + BUDGET.staleMs['codex-app-server'] + 1);
    expect(budget.headroom('codex')).toMatchObject({ stale: true });
    expect(budget.headroom('claude')).toMatchObject({ stale: false });
    now = new Date(now.getTime() + BUDGET.staleMs['self-reported']);
    expect(budget.headroom('claude')).toMatchObject({ stale: true });
  });

  it('treats a reading dated in the future as stale and needing refresh (#402)', () => {
    budget.record('codex', 'codex-app-server', [windowOf('weekly', 10, 30 * 86_400_000)]);
    budget.record('claude', 'self-reported', [windowOf('weekly', 20, 30 * 86_400_000)]);
    expect(budget.needsRefresh('codex')).toBe(false);
    expect(budget.needsRefresh('claude')).toBe(false);

    // Clock set back puts observedAt in the future.
    now = new Date(now.getTime() - 1000);
    expect(budget.needsRefresh('codex')).toBe(true);
    expect(budget.needsRefresh('claude')).toBe(true);
    expect(budget.headroom('codex')).toMatchObject({ stale: true });
    expect(budget.headroom('claude')).toMatchObject({ stale: true });
    expect(budget.quota('codex').windows[0]?.stale).toBe(true);
    expect(budget.quota('claude').windows[0]?.stale).toBe(true);
  });

  it('keeps the more used of two windows with the same name, instead of failing', () => {
    budget.record('codex', 'codex-app-server', [
      windowOf('weekly', 20),
      windowOf('weekly', 70),
      windowOf('weekly', 40),
    ]);
    expect(budget.headroom('codex')).toMatchObject({ window: 'weekly', percentLeft: 30 });
    expect(readings()[0]?.data.windows).toHaveLength(1);
  });

  it('keeps the tightest window and flags incomplete coverage at the cap', () => {
    const many = Array.from({ length: BUDGET.maxWindows }, (_, i) => windowOf(`w${i}`, 10));
    budget.record('codex', 'codex-app-server', [...many, windowOf('exhausted', 100)]);
    expect(budget.headroom('codex')).toMatchObject({
      window: 'exhausted',
      percentLeft: 0,
      incomplete: true,
    });
    expect(headroomLine(budget.headroom('codex'), (iso) => iso)).toContain('incomplete coverage');

    budget.record('codex', 'codex-app-server', [windowOf('weekly', 50)]);
    expect(budget.headroom('codex')).not.toHaveProperty('incomplete');
  });

  it('clamps percentages to 0-100 and keeps at most maxWindows windows', () => {
    const many = Array.from({ length: BUDGET.maxWindows + 3 }, (_, i) => windowOf(`w${i}`, 10));
    budget.record('codex', 'codex-app-server', [windowOf('over', 140), ...many]);
    const count = store.db.prepare('SELECT COUNT(*) AS n FROM platform_budget').get() as {
      n: number;
    };
    expect(count.n).toBe(BUDGET.maxWindows);
    expect(budget.headroom('codex')).toMatchObject({ window: 'over', percentLeft: 0 });
  });
});

describe('hardStopWarning (#202)', () => {
  it('warns from 95% used, and not below or when the quota is unknown', () => {
    expect(hardStopWarning(budget.headroom('codex'))).toBeUndefined();
    budget.record('codex', 'codex-app-server', [windowOf('weekly', 94)]);
    expect(hardStopWarning(budget.headroom('codex'))).toBeUndefined();
    budget.record('codex', 'codex-app-server', [windowOf('weekly', 95)]);
    expect(hardStopWarning(budget.headroom('codex'))).toBe(
      'Codex has a quota window at its hard stop (95% or more used), so the task may wait ' +
        'unclaimed until it resets.',
    );
  });

  it('still warns on a stale reading, until its window resets', () => {
    budget.record('codex', 'codex-app-server', [windowOf('weekly', 99, 48 * 3_600_000)]);
    now = new Date(now.getTime() + 24 * 3_600_000);
    expect(budget.headroom('codex')).toMatchObject({ stale: true });
    expect(hardStopWarning(budget.headroom('codex'))).toContain('hard stop');
    now = new Date(now.getTime() + 25 * 3_600_000);
    expect(hardStopWarning(budget.headroom('codex'))).toBeUndefined();
  });
});

describe('headroomLine', () => {
  const time = (iso: string) => `<${iso.slice(11, 16)}>`;

  it('names the platform, percent left, window, reset, and observation time', () => {
    budget.record('codex', 'codex-app-server', [windowOf('30-day', 24)]);
    expect(headroomLine(budget.headroom('codex'), time)).toBe(
      'Codex: 76% left in its 30-day window, resets <21:00> (read <20:00>)',
    );
  });

  it('shows the observation time on a 20-minute-old reading without a stale warning', () => {
    budget.record('codex', 'codex-app-server', [windowOf('5-hour', 35, 3 * 3_600_000)]);
    now = new Date(now.getTime() + 20 * 60_000);
    const line = headroomLine(budget.headroom('codex'), time);
    expect(line).toBe('Codex: 65% left in its 5-hour window, resets <23:00> (read <20:00>)');
    expect(line).not.toContain('stale');
  });

  it('places observation time before incomplete coverage on fresh capped readings', () => {
    const many = Array.from({ length: BUDGET.maxWindows }, (_, i) => windowOf(`w${i}`, 10));
    budget.record('codex', 'codex-app-server', [...many, windowOf('exhausted', 100)]);
    expect(headroomLine(budget.headroom('codex'), time)).toBe(
      'Codex: 0% left in its exhausted window, resets <21:00> (read <20:00>) (incomplete coverage)',
    );
  });

  it('labels self-reported and stale readings, and unknown ones', () => {
    budget.record('claude', 'self-reported', [windowOf('weekly', 60, 30 * 86_400_000)]);
    now = new Date(now.getTime() + BUDGET.staleMs['self-reported'] + 1);
    expect(headroomLine(budget.headroom('claude'), time)).toBe(
      'Claude Code: 40% left in its "weekly" window, resets <20:00> (self-reported) (stale: read <20:00>)',
    );
    expect(headroomLine(budget.headroom('copilot'), time)).toBe('Copilot: quota left unknown');
  });
});

describe('parseRateLimits', () => {
  it('keeps only the window fields, naming each window by its length', () => {
    const windows = parseRateLimits({
      accountId: 'acct-should-not-survive',
      ordinaryUsageAllowed: true,
      rateLimits: {
        planType: 'free',
        credits: { balance: 3 },
        primary: { usedPercent: 24, windowDurationMins: 43_200, resetsAt: 1_797_474_829 },
        secondary: { usedPercent: 5, windowDurationMins: 300, resetsAt: 1_797_400_000 },
      },
    });
    expect(windows).toEqual([
      {
        window: '30-day',
        usedPercent: 24,
        windowMinutes: 43_200,
        resetsAt: new Date(1_797_474_829_000).toISOString(),
      },
      {
        window: '5-hour',
        usedPercent: 5,
        windowMinutes: 300,
        resetsAt: new Date(1_797_400_000_000).toISOString(),
      },
    ]);
    expect(JSON.stringify(windows)).not.toContain('acct');
  });

  it('skips a missing window and names one with no length by its slot', () => {
    expect(
      parseRateLimits({ rateLimits: { primary: { usedPercent: 120 }, secondary: null } }),
    ).toEqual([{ window: 'primary', usedPercent: 100, windowMinutes: null, resetsAt: null }]);
  });

  it('reads the default map bucket and ignores unrelated groups', () => {
    const primary = { usedPercent: 14, windowDurationMins: 300 };
    expect(
      parseRateLimits({
        rateLimitsByLimitId: {
          codex: { limitId: 'codex', primary },
          codex_other: { primary: { ...primary, usedPercent: 100 }, normalModelSlug: 'other' },
          unknown: { accountId: 'discard-me', primary: 'invalid' },
        },
      }),
    ).toEqual([{ window: '5-hour', usedPercent: 14, windowMinutes: 300, resetsAt: null }]);
    expect(parseRateLimits({ rateLimitsByLimitId: { unknown: { primary } } })).toEqual([]);
    expect(parseRateLimits({ rateLimits: { limitId: 'codex_other', primary } })).toEqual([]);
  });

  it('merges mirrors by slot and stores independent slots with the same duration', () => {
    const primary = { usedPercent: 10, windowDurationMins: 300 };
    const secondary = { ...primary, usedPercent: 100, resetsAt: now.getTime() / 1000 + 60 };
    const result = {
      accountId: 'discard-me',
      rateLimits: { limitId: 'codex', primary, secondary },
      rateLimitsByLimitId: { codex: { limitId: 'codex', primary } },
    };
    budget.record('codex', 'codex-app-server', parseRateLimits(result));
    expect(store.db.prepare('SELECT * FROM platform_budget ORDER BY window').all()).toEqual([
      {
        platform: 'codex',
        window: 'codex/primary/5-hour',
        used_percent: 10,
        window_minutes: 300,
        resets_at: null,
        source: 'codex-app-server',
        observed_at: now.toISOString(),
      },
      {
        platform: 'codex',
        window: 'codex/secondary/5-hour',
        used_percent: 100,
        window_minutes: 300,
        resets_at: later(60_000),
        source: 'codex-app-server',
        observed_at: now.toISOString(),
      },
    ]);
    expect(budget.headroom('codex')).toMatchObject({ percentLeft: 0 });
    expect(readings()[0]?.data.windows).toHaveLength(2);
    expect(JSON.stringify(readings())).not.toContain('discard-me');
  });

  it('uses the map value for a mirrored slot and honors an explicit null', () => {
    const primary = { usedPercent: 10, windowDurationMins: 300 };
    expect(
      parseRateLimits({
        rateLimits: { primary, secondary: { usedPercent: 100 } },
        rateLimitsByLimitId: {
          codex: { primary: { ...primary, usedPercent: 99 }, secondary: null },
        },
      }),
    ).toEqual([{ window: '5-hour', usedPercent: 99, windowMinutes: 300, resetsAt: null }]);
  });

  it('rejects malformed answers', () => {
    for (const bad of [
      undefined,
      null,
      'rate limits',
      {},
      { rateLimitsByLimitId: [] },
      { rateLimitsByLimitId: { codex: { limitId: 'other', primary: { usedPercent: 5 } } } },
      { rateLimits: { primary: { usedPercent: 24, resetsAt: 8_640_000_000_001 } } },
      { rateLimitsByLimitId: { codex: { primary: { usedPercent: 'invalid' } } } },
      { rateLimits: null },
      { rateLimits: { primary: { usedPercent: '24' } } },
      { rateLimits: { primary: { usedPercent: 24, windowDurationMins: -5 } } },
      { rateLimits: { primary: { usedPercent: Number.NaN } } },
    ]) {
      expect(() => parseRateLimits(bad), JSON.stringify(bad)).toThrow();
    }
  });

  it('names windows by length', () => {
    expect([300, 10_080, 43_200, 1_440, 90].map(windowName)).toEqual([
      '5-hour',
      'weekly',
      '30-day',
      '1-day',
      '90-minute',
    ]);
  });
});

describe('readFromAppServer', () => {
  /**
   * A stand-in for `codex app-server`: answers on stdin/stdout like the real
   * one, misbehaving as `mode` says.
   */
  const FAKE = `
    const mode = process.argv[1];
    const rl = require('node:readline').createInterface({ input: process.stdin });
    const say = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
    if (mode === 'exit') process.exit(3);
    if (mode === 'flood') { process.stdout.write('x'.repeat(2_000_000)); }
    rl.on('line', (line) => {
      const msg = JSON.parse(line);
      if (mode === 'silent') return;
      if (msg.method === 'initialize') {
        process.stdout.write('not json\\n');
        say({ method: 'some/notification', params: {} });
        // A request from the server reusing id 1, even with an error: not an answer.
        say({ id: 1, method: 'some/request', params: {} });
        say({ id: 1, method: 'some/request', error: { message: 'not an answer' } });
        if (mode === 'env') {
          const leaked = Object.keys(process.env).filter((k) => /TOKEN|SLACK/i.test(k));
          if (leaked.length) say({ id: msg.id, error: { message: 'leaked ' + leaked.join(',') } });
        }
        say({ id: msg.id, result: { userAgent: 'fake' } });
      } else if (msg.method === 'account/rateLimits/read') {
        if (mode === 'error') say({ id: msg.id, error: { code: -1, message: 'not signed in' } });
        else if (mode === 'bad') say({ id: msg.id, result: { rateLimits: { primary: { usedPercent: 'lots' } } } });
        else say({ id: msg.id, result: { rateLimits: {
          primary: { usedPercent: 24, windowDurationMins: 43200, resetsAt: 1797474829 },
          secondary: null } } });
      }
    });
  `;

  const fake = (mode: string) => ({ file: process.execPath, args: ['-e', FAKE, mode] });

  // Cold-starting Node per fake server can exceed 5 s under worker oversubscription (#197).
  const PROCESS_TIMEOUT_MS = 15_000;

  it(
    'runs initialize, initialized and account/rateLimits/read, skipping other lines',
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      await expect(readFromAppServer(fake('ok'))).resolves.toEqual([
        {
          window: '30-day',
          usedPercent: 24,
          windowMinutes: 43_200,
          resetsAt: new Date(1_797_474_829_000).toISOString(),
        },
      ]);
    },
  );

  // One fake server per test: under a loaded run each Node start can take
  // over a second, so five in one test ran past the 5 s timeout.
  it.each([
    ['a JSON-RPC error', 'error', 'not signed in'],
    ['a bad answer', 'bad', "didn't parse"],
    ['an early exit', 'exit', 'exited'],
    ['a flood', 'flood', 'too much'],
  ])('rejects %s', { timeout: PROCESS_TIMEOUT_MS }, async (_name, mode, message) => {
    await expect(readFromAppServer(fake(mode))).rejects.toThrow(message);
  });

  it('rejects silence at its timeout', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    await expect(readFromAppServer(fake('silent'), { timeoutMs: 300 })).rejects.toThrow(
      "didn't answer",
    );
  });

  it(
    "never hands the broker's tokens to the app-server",
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      const saved = { ...process.env };
      process.env.SLACK_BOT_TOKEN = 'xoxb-secret';
      process.env.AGENT_BUS_TOKEN_CODEX = 'secret';
      try {
        await expect(readFromAppServer(fake('env'))).resolves.toHaveLength(1);
      } finally {
        for (const key of ['SLACK_BOT_TOKEN', 'AGENT_BUS_TOKEN_CODEX']) {
          if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
          else process.env[key] = saved[key];
        }
      }
      expect(childEnv({ Path: 'p', SystemRoot: 'r', SLACK_APP_TOKEN: 'x', OTHER: 'y' })).toEqual({
        Path: 'p',
        SystemRoot: 'r',
      });
    },
  );

  it('kills the app-server when the signal aborts', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const controller = new AbortController();
    const read = readFromAppServer(fake('silent'), { signal: controller.signal });
    controller.abort();
    await expect(read).rejects.toThrow('stopped');
    await expect(readFromAppServer(fake('ok'), { signal: AbortSignal.abort() })).rejects.toThrow(
      'stopped',
    );
  });

  it('rejects when the executable is missing', async () => {
    await expect(
      readFromAppServer({ file: 'agent-bus-no-such-codex.exe', args: [] }),
    ).rejects.toThrow();
  });
});

describe('BudgetPoller (Codex)', () => {
  /** A poller set up as the broker sets up Codex's. */
  function codexPoller(
    options: Omit<ConstructorParameters<typeof BudgetPoller>[0], 'platform' | 'source' | 'what'>,
  ): BudgetPoller {
    return new BudgetPoller({
      platform: 'codex',
      source: 'codex-app-server',
      what: 'Codex rate limits',
      ...options,
    });
  }

  function reader(results: (BudgetWindow[] | Error)[]): CodexLimitsReader & { calls: number } {
    const state = {
      calls: 0,
      read(): Promise<BudgetWindow[]> {
        const next = results[Math.min(state.calls, results.length - 1)];
        state.calls += 1;
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next ?? []);
      },
    };
    return state;
  }

  function logs(): { lines: string[]; log: Logger } {
    const lines: string[] = [];
    return { lines, log: (level, message) => lines.push(`${level} ${message}`) };
  }

  it('records a read, and skips an on-demand read within minGapMs of the last', async () => {
    const source = reader([[windowOf('30-day', 24)]]);
    const poller = codexPoller({
      budget,
      reader: source,
      log: silentLogger,
      now: () => now,
    });
    await expect(poller.refresh()).resolves.toBe(true);
    expect(budget.headroom('codex')).toMatchObject({ percentLeft: 76 });
    await expect(poller.refresh()).resolves.toBe(false);
    expect(source.calls).toBe(1);
    now = new Date(now.getTime() + BUDGET_POLL.minGapMs);
    await expect(poller.refresh()).resolves.toBe(true);
    expect(source.calls).toBe(2);
  });

  it('reads on demand after the clock is set back, then cools down from the new time (#391)', async () => {
    const source = reader([[windowOf('30-day', 24)]]);
    const poller = codexPoller({ budget, reader: source, log: silentLogger, now: () => now });
    await expect(poller.refreshOutcome()).resolves.toBe('refreshed');
    now = new Date(now.getTime() - 60 * 60_000);
    await expect(poller.refreshOutcome()).resolves.toBe('refreshed');
    expect(source.calls).toBe(2);
    await expect(poller.refreshOutcome()).resolves.toBe('cooldown');
    now = new Date(now.getTime() + BUDGET_POLL.minGapMs - 1);
    await expect(poller.refreshOutcome()).resolves.toBe('cooldown');
    expect(source.calls).toBe(2);
  });

  it('limits failed retries to one per minute and restores the successful cooldown (#441)', async () => {
    const source = reader([new Error('offline'), new Error('offline'), [windowOf('30-day', 24)]]);
    const poller = codexPoller({ budget, reader: source, log: silentLogger, now: () => now });
    for (let attempt = 1; attempt <= 2; attempt++) {
      const retryAt = new Date(now.getTime() + 60_000).toISOString();
      await expect(poller.refreshOutcome()).resolves.toEqual({ reason: 'failed', retryAt });
      now = new Date(now.getTime() + 59_999);
      await expect(poller.refreshOutcome()).resolves.toEqual({ reason: 'retry_skipped', retryAt });
      expect(source.calls).toBe(attempt);
      now = new Date(now.getTime() + 1);
    }
    await expect(poller.refresh()).resolves.toBe(true);
    now = new Date(now.getTime() + 60_000);
    await expect(poller.refreshOutcome()).resolves.toBe('cooldown');
    expect(source.calls).toBe(3);
  });

  it('shares a read in flight', async () => {
    const source = reader([[windowOf('30-day', 24)]]);
    const poller = codexPoller({
      budget,
      reader: source,
      log: silentLogger,
      now: () => now,
    });
    const [a, b] = await Promise.all([poller.refresh(), poller.refresh()]);
    expect([a, b]).toEqual([true, true]);
    expect(source.calls).toBe(1);
  });

  it('gives callers who share a read the same outcome (#286)', async () => {
    const source = reader([[windowOf('30-day', 24)], new Error('boom')]);
    const poller = codexPoller({ budget, reader: source, log: silentLogger, now: () => now });
    for (const outcome of [
      'refreshed',
      {
        reason: 'failed',
        retryAt: new Date(
          now.getTime() + BUDGET_POLL.minGapMs + BUDGET_POLL.retryGapMs,
        ).toISOString(),
      },
    ]) {
      const shared = await Promise.all([poller.refreshOutcome(), poller.refreshOutcome()]);
      expect(shared).toEqual([outcome, outcome]);
      now = new Date(now.getTime() + BUDGET_POLL.minGapMs);
    }
    expect(source.calls).toBe(2);
  });

  it('reports a read ended by stop as failed, not as a cooldown (#286)', async () => {
    const pending = Promise.withResolvers<BudgetWindow[]>();
    const poller = codexPoller({
      budget,
      reader: { read: () => pending.promise },
      log: silentLogger,
      now: () => now,
    });
    const outcome = poller.refreshOutcome();
    poller.stop();
    pending.reject(new Error('stopped'));
    await expect(outcome).resolves.toBe('failed');
  });

  it('logs a failure once until a read works again, and keeps the last reading', async () => {
    const { lines, log } = logs();
    const source = reader([
      [windowOf('30-day', 24)],
      new Error('boom'),
      new Error('boom'),
      [windowOf('30-day', 30)],
    ]);
    const poller = codexPoller({ budget, reader: source, log, now: () => now });
    for (let i = 0; i < 4; i += 1) {
      await poller.refresh();
      now = new Date(now.getTime() + BUDGET_POLL.minGapMs);
    }
    expect(lines).toEqual([
      'warn could not read Codex rate limits',
      'info reading Codex rate limits works again',
    ]);
    expect(budget.headroom('codex')).toMatchObject({ percentLeft: 70 });
    expect(readings()).toHaveLength(2);
  });

  describe('turnEnded (#271)', () => {
    const GAP = BUDGET_POLL.turnEndGapMs;

    beforeEach(() => {
      vi.useFakeTimers({ now, toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    const poller = (source: CodexLimitsReader): BudgetPoller =>
      codexPoller({ budget, reader: source, log: silentLogger });

    it('reads at once, then once more when the gap ends for all turns inside it', async () => {
      const source = reader([[windowOf('30-day', 24)], [windowOf('30-day', 30)]]);
      const polls = poller(source);
      polls.turnEnded();
      expect(source.calls).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      polls.turnEnded();
      polls.turnEnded();
      await vi.advanceTimersByTimeAsync(GAP - 30_000 - 1);
      expect(source.calls).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(source.calls).toBe(2);
      expect(budget.headroom('codex')).toMatchObject({ percentLeft: 70 });
      await vi.advanceTimersByTimeAsync(10 * GAP);
      expect(source.calls).toBe(2);
    });

    it('follows a read in flight with one of its own, even one that outlasts the gap', async () => {
      let finish: (windows: BudgetWindow[]) => void = () => undefined;
      let calls = 0;
      const polls = poller({
        read: () => {
          calls += 1;
          return new Promise((resolve) => (finish = resolve));
        },
      });
      polls.turnEnded();
      polls.turnEnded();
      await vi.advanceTimersByTimeAsync(2 * GAP);
      expect(calls).toBe(1);
      finish([windowOf('30-day', 24)]);
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toBe(2);
    });

    it('drops the owed read when another read runs first', async () => {
      const source = reader([[windowOf('30-day', 24)]]);
      const polls = poller(source);
      polls.turnEnded();
      await vi.advanceTimersByTimeAsync(1);
      polls.turnEnded();
      vi.setSystemTime(Date.now() + BUDGET_POLL.minGapMs);
      await expect(polls.refresh()).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(10 * GAP);
      expect(source.calls).toBe(2);
    });

    it('waits no longer than the gap when the clock is set back', async () => {
      const source = reader([[windowOf('30-day', 24)]]);
      const polls = poller(source);
      polls.turnEnded();
      await vi.advanceTimersByTimeAsync(1);
      vi.setSystemTime(Date.now() - 60 * GAP);
      polls.turnEnded();
      await vi.advanceTimersByTimeAsync(GAP);
      expect(source.calls).toBe(2);
    });

    it('reads nothing once stopped, owed or new', async () => {
      const source = reader([[windowOf('30-day', 24)]]);
      const polls = poller(source);
      polls.turnEnded();
      await vi.advanceTimersByTimeAsync(1);
      polls.turnEnded();
      polls.stop();
      polls.turnEnded();
      await vi.advanceTimersByTimeAsync(10 * GAP);
      expect(source.calls).toBe(1);
    });
  });

  it('reads at start and on its timer until stopped', async () => {
    const source = reader([[windowOf('30-day', 24)]]);
    const poller = codexPoller({
      budget,
      reader: source,
      log: silentLogger,
      now: () => now,
    });
    poller.start(20);
    await expect.poll(() => source.calls).toBeGreaterThanOrEqual(2);
    poller.stop();
    const calls = source.calls;
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(source.calls).toBe(calls);
  });

  it('ends a read in flight on stop, quietly, and reads no more', async () => {
    const { lines, log } = logs();
    let calls = 0;
    const hanging: CodexLimitsReader = {
      read: (signal) => {
        calls += 1;
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => {
            reject(new Error('stopped'));
          });
        });
      },
    };
    const poller = codexPoller({ budget, reader: hanging, log, now: () => now });
    const read = poller.refresh();
    poller.stop();
    await expect(read).resolves.toBe(false);
    now = new Date(now.getTime() + BUDGET_POLL.minGapMs);
    await expect(poller.refresh()).resolves.toBe(false);
    expect(calls).toBe(1);
    expect(lines).toEqual([]);
  });
});

describe('the approval DM', () => {
  function setup(
    view: TaskBudget,
    log: Logger = silentLogger,
  ): { taskFor: () => string; dmText: () => string; slack: TaskSlack } {
    const service = new BusService(store, { kick: () => undefined }, () => now);
    const slack = new TaskSlack({
      store,
      service,
      queue: { kick: () => undefined },
      editor: { update: () => undefined },
      humanUserId: USER_ID,
      log,
      now: () => now,
      budget: view,
    });
    const tasks = new TaskService(store, service, () => now, slack);
    const records = new TaskStore(store, () => now);
    const reg = (platform: Platform) => {
      const r = service.register({ platform, purpose: 'Working', project: 'clankers' });
      if (!r.key) throw new Error('no key');
      return { id: r.session.id, key: r.key };
    };
    let taskId = '';
    return {
      slack,
      taskFor: () => {
        const claude = reg('claude');
        const codex = reg('codex');
        taskId = tasks.createTask({
          platform: 'claude',
          session: claude.id,
          key: claude.key,
          title: 'Implement the plan',
          brief: 'Plan in docs/plan.md.',
          to: { session: codex.id },
        }).id;
        return taskId;
      },
      dmText: () => {
        const id = records.getTask(taskId)?.approvalPostId ?? -1;
        return JSON.stringify(store.getPost(id)?.blocks ?? []);
      },
    };
  }

  it("shows the target platform's quota, then a fresh reading once it comes in", async () => {
    let refreshed = false;
    let resolveRead: (changed: boolean) => void = () => undefined;
    const view: TaskBudget = {
      headroom: (platform) => budget.headroom(platform),
      refresh: (platform) => {
        expect(platform).toBe('codex');
        return new Promise((resolve) => {
          resolveRead = (changed) => {
            refreshed = true;
            resolve(changed);
          };
        });
      },
    };
    const { taskFor, dmText } = setup(view);
    taskFor();
    expect(dmText()).toContain('Quota: Codex: quota left unknown.');
    budget.record('codex', 'codex-app-server', [windowOf('30-day', 24)]);
    resolveRead(true);
    await expect.poll(() => refreshed && dmText().includes('Codex: 76% left')).toBe(true);
    expect(dmText()).not.toContain('quota left unknown');
  });

  it('warns when the target platform is at its hard stop, and still lets me approve', () => {
    budget.record('codex', 'codex-app-server', [windowOf('weekly', 97)]);
    const { taskFor, dmText, slack } = setup({
      headroom: (platform) => budget.headroom(platform),
      refresh: () => Promise.resolve(false),
    });
    const id = taskFor();
    expect(dmText()).toContain(':warning: Codex has a quota window at its hard stop');
    expect(dmText()).toContain('Codex: 3% left');
    expect(slack.decideByButton(id, 'approve', USER_ID)).toBe('approved');
  });

  it('leaves the DM alone when no new reading came in', async () => {
    let calls = 0;
    const { taskFor, dmText } = setup({
      headroom: (platform) => budget.headroom(platform),
      refresh: () => {
        calls += 1;
        budget.record('codex', 'codex-app-server', [windowOf('30-day', 24)]);
        return Promise.resolve(false);
      },
    });
    taskFor();
    await expect.poll(() => calls).toBe(1);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(dmText()).toContain('quota left unknown');
  });

  it('never brings the buttons back once the task was approved or canceled', async () => {
    for (const action of ['approve', 'cancel'] as const) {
      let resolveRead: (changed: boolean) => void = () => undefined;
      let asked = false;
      const { taskFor, dmText, slack } = setup({
        headroom: (platform) => budget.headroom(platform),
        refresh: () =>
          new Promise((resolve) => {
            asked = true;
            resolveRead = resolve;
          }),
      });
      const id = taskFor();
      await expect.poll(() => asked).toBe(true);
      slack.decideByButton(id, action, USER_ID);
      const decided = dmText();
      expect(decided).not.toContain('agentbus_task_approve');
      budget.record('codex', 'codex-app-server', [windowOf('30-day', 24)]);
      resolveRead(true);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(dmText(), action).toBe(decided);
    }
  });

  it('logs a failed refresh and leaves the DM as it was', async () => {
    const lines: string[] = [];
    const { taskFor, dmText } = setup(
      {
        headroom: (platform) => budget.headroom(platform),
        refresh: () => Promise.reject(new Error('boom')),
      },
      (level, message) => lines.push(`${level} ${message}`),
    );
    taskFor();
    await expect.poll(() => lines).toEqual(['warn could not refresh the quota on an approval DM']);
    expect(dmText()).toContain('quota left unknown');
  });

  it("escapes a window name, since a self-reported one is an agent's text", () => {
    budget.record('codex', 'self-reported', [windowOf('<!here> weekly', 50)]);
    const { taskFor, dmText } = setup({
      headroom: (platform) => budget.headroom(platform),
      refresh: () => Promise.resolve(false),
    });
    taskFor();
    expect(dmText()).not.toContain('<!here>');
    expect(dmText()).toContain('&lt;!here&gt; weekly');
  });
});

describe('report caps', () => {
  it('counts a session’s readings in the last hour', () => {
    for (let i = 0; i < 3; i += 1) {
      budget.record('claude', 'self-reported', [windowOf('5-hour', 10)], 'claude/x/0001');
    }
    budget.record('claude', 'self-reported', [windowOf('5-hour', 10)], 'claude/x/0002');
    expect(budget.reportsSince('claude/x/0001', 3)).toBe(true);
    expect(budget.reportsSince('claude/x/0001', 4)).toBe(false);
    expect(budget.reportsSince('claude/x/0002', 2)).toBe(false);
    now = new Date(now.getTime() + 60 * 60_000 + 1);
    expect(budget.reportsSince('claude/x/0001', 1)).toBe(false);
  });
});

describe('Budget.quota and allQuota', () => {
  it('returns all platforms with empty windows when nothing is stored, and flags needsRefresh', () => {
    expect(budget.allQuota()).toEqual([
      { platform: 'claude', headroom: { platform: 'claude', state: 'unknown' }, windows: [] },
      { platform: 'codex', headroom: { platform: 'codex', state: 'unknown' }, windows: [] },
      { platform: 'copilot', headroom: { platform: 'copilot', state: 'unknown' }, windows: [] },
      {
        platform: 'antigravity',
        headroom: { platform: 'antigravity', state: 'unknown' },
        windows: [],
      },
    ]);
    expect(budget.needsRefresh('codex')).toBe(true);
    budget.record('codex', 'codex-app-server', []);
    expect(budget.quota('codex').windows).toEqual([]);
    expect(budget.needsRefresh('codex')).toBe(true);
  });

  it('returns every stored window with metadata, stale/reset state, and incomplete flag', () => {
    const t0 = now.toISOString();
    budget.record('codex', 'codex-app-server', [
      { window: '5-hour', usedPercent: 30, windowMinutes: 300, resetsAt: later(60_000) },
      { window: 'weekly', usedPercent: 80, windowMinutes: 10_080, resetsAt: later(86_400_000) },
    ]);
    expect(budget.needsRefresh('codex')).toBe(false);
    expect(budget.quota('codex').windows).toEqual([
      {
        window: 'weekly',
        usedPercent: 80,
        windowMinutes: 10_080,
        resetsAt: later(86_400_000),
        source: 'codex-app-server',
        observedAt: t0,
        stale: false,
        incomplete: false,
      },
      {
        window: '5-hour',
        usedPercent: 30,
        windowMinutes: 300,
        resetsAt: later(60_000),
        source: 'codex-app-server',
        observedAt: t0,
        stale: false,
        incomplete: false,
      },
    ]);
    now = new Date(now.getTime() + 120_000);
    expect(budget.needsRefresh('codex')).toBe(true);
    const afterPartialReset = budget.quota('codex');
    expect(afterPartialReset.headroom).toMatchObject({ state: 'known', window: 'weekly' });
    expect(afterPartialReset.windows.find((w) => w.window === '5-hour')?.stale).toBe(true);
    expect(afterPartialReset.windows.find((w) => w.window === 'weekly')?.stale).toBe(false);
  });

  it('keeps unused buckets with resetsAt <= observedAt non-stale and retains stale rows when headroom is unknown', () => {
    budget.record('antigravity', 'agy-usage', [
      { window: 'Gemini 5-hour', usedPercent: 0, windowMinutes: 300, resetsAt: later(-60_000) },
      {
        window: 'Gemini weekly',
        usedPercent: 40,
        windowMinutes: 10_080,
        resetsAt: later(3_600_000),
      },
    ]);
    expect(budget.needsRefresh('antigravity')).toBe(false);
    expect(budget.quota('antigravity').windows.every((w) => !w.stale)).toBe(true);
    expect(budget.headroom('antigravity')).toMatchObject({
      state: 'known',
      window: 'Gemini weekly',
    });

    budget.record('claude', 'self-reported', [windowOf('5-hour', 90, 60_000)]);
    now = new Date(now.getTime() + 120_000);
    expect(budget.headroom('claude')).toEqual({ platform: 'claude', state: 'unknown' });
    expect(budget.quota('claude').windows).toHaveLength(1);
    expect(budget.quota('claude').windows[0]?.stale).toBe(true);

    const many = Array.from({ length: BUDGET.maxWindows }, (_, i) => windowOf(`w${i}`, 10));
    budget.record('copilot', 'github-billing', many);
    expect(budget.quota('copilot').windows.every((w) => w.incomplete)).toBe(true);
  });
});

describe('stored readings between two times (#273)', () => {
  it("returns one platform's readings, oldest first, both ends included", () => {
    const start = now;
    const add = (minutes: number, platform: 'codex' | 'claude', data: Record<string, unknown>) => {
      now = new Date(start.getTime() + minutes * 60_000);
      store.appendEvent({ kind: 'budget.reading', platform, sessionId: null, data });
    };
    const windows = (usedPercent: number) => [{ window: 'weekly', usedPercent, resetsAt: null }];
    add(-1, 'codex', { source: 'codex-app-server', windows: windows(1) });
    add(0, 'codex', { source: 'codex-app-server', windows: windows(2) });
    add(1, 'claude', { source: 'self-reported', windows: windows(3) });
    add(2, 'codex', { source: 'a-later-source', windows: windows(4) });
    add(2, 'codex', { source: 'codex-app-server', beganAt: 'soon', windows: windows(4) });
    add(3, 'codex', {
      source: 'codex-app-server',
      windows: [
        ...windows(5),
        ...[-1, 101, 'lots'].map((n) => ({ window: '5-hour', usedPercent: n, resetsAt: null })),
      ],
    });
    add(4, 'codex', { source: 'codex-app-server', windows: windows(6) });

    const until = new Date(start.getTime() + 3 * 60_000);
    expect(budget.readingsBetween('codex', start, until)).toEqual([
      { at: start.toISOString(), source: 'codex-app-server', windows: windows(2) },
      { at: until.toISOString(), source: 'codex-app-server', windows: windows(5) },
    ]);
  });
});
