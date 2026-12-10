import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AGY_LIMITS,
  createAgyLimitsReader,
  findAgyExe,
  parseAgyUsage,
  readFromAgy,
} from '../../src/broker/agy-limits.ts';
import { Budget } from '../../src/broker/budget.ts';
import { BudgetPoller } from '../../src/broker/budget-poller.ts';
import { Store } from '../../src/broker/store.ts';

/** `agy usage --json` output with every account detail made up or dropped. */
function usage(overrides: { claude5h?: string; extra?: object } = {}): string {
  return JSON.stringify({
    conversation_id: '',
    status: 'SUCCESS',
    response: 'Gemini Models\tWeekly Limit Remaining\t25%\n',
    command: {
      name: 'usage',
      data: {
        description: 'Made-up plan text.',
        groups: [
          {
            name: 'Gemini Models',
            description: 'Models within this group: Example One',
            buckets: [
              {
                id: 'g-weekly',
                name: 'Weekly Limit Remaining',
                window: 'weekly',
                remaining_fraction: 0.25,
                reset_time: '2026-12-14T01:45:35Z',
              },
              {
                id: 'g-5h',
                name: 'Five Hour Limit Remaining',
                window: '5h',
                remaining_fraction: 1,
                reset_time: '2026-12-09T00:11:56Z',
              },
            ],
          },
          {
            name: 'Claude and GPT models',
            buckets: [
              {
                id: 'c-weekly',
                window: 'weekly',
                remaining_fraction: 0.5,
                reset_time: '2026-12-14T06:27:43Z',
              },
              {
                id: 'c-5h',
                window: '5h',
                remaining_fraction: 1,
                reset_time: overrides.claude5h ?? '1970-01-01T00:00:00Z',
              },
            ],
          },
        ],
        ...overrides.extra,
      },
    },
  });
}

describe('parseAgyUsage', () => {
  it('reads both meters, turning what is left into what is used', () => {
    expect(parseAgyUsage(usage())).toEqual([
      {
        window: 'Gemini weekly',
        usedPercent: 75,
        windowMinutes: 10_080,
        resetsAt: '2026-12-14T01:45:35.000Z',
      },
      {
        window: 'Gemini 5-hour',
        usedPercent: 0,
        windowMinutes: 300,
        resetsAt: '2026-12-09T00:11:56.000Z',
      },
      {
        window: 'Claude and GPT weekly',
        usedPercent: 50,
        windowMinutes: 10_080,
        resetsAt: '2026-12-14T06:27:43.000Z',
      },
      { window: 'Claude and GPT 5-hour', usedPercent: 0, windowMinutes: 300, resetsAt: null },
    ]);
  });

  it('treats a 1970 reset as no reset known, and keeps a real one', () => {
    const windows = parseAgyUsage(usage({ claude5h: '2026-12-09T05:00:00Z' }));
    expect(windows[3]?.resetsAt).toBe('2026-12-09T05:00:00.000Z');
    expect(parseAgyUsage(usage())[3]?.resetsAt).toBeNull();
  });

  it('keeps only window fields: nothing else in the output survives', () => {
    const windows = parseAgyUsage(usage({ extra: { account: 'someone@example.com' } }));
    expect(JSON.stringify(windows)).not.toMatch(/example|Models within|plan/i);
    for (const w of windows) {
      expect(Object.keys(w).sort()).toEqual(['resetsAt', 'usedPercent', 'window', 'windowMinutes']);
    }
  });

  it('labels unknown meters and windows generically, not with agy text', () => {
    const raw = usage().replace('Gemini Models', 'me@example.com').replace('"weekly"', '"acct"');
    expect(
      parseAgyUsage(raw)
        .map((w) => w.window)
        .join(),
    ).not.toMatch(/example|acct/);
  });

  it('clamps a fraction outside 0-1', () => {
    const raw = usage().replace('"remaining_fraction":0.25', '"remaining_fraction":-0.5');
    expect(parseAgyUsage(raw)[0]?.usedPercent).toBe(100);
  });

  it.each([
    ['not JSON', 'agy: not signed in'],
    ['an empty object', '{}'],
    ['no groups', JSON.stringify({ command: { data: { groups: [] } } })],
    [
      'a non-numeric fraction',
      JSON.stringify({
        command: {
          data: {
            groups: [{ name: 'x', buckets: [{ window: 'weekly', remaining_fraction: 'a' }] }],
          },
        },
      }),
    ],
  ])('throws on %s', (_name, raw) => {
    expect(() => parseAgyUsage(raw)).toThrow();
  });
});

describe('readFromAgy', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'agy-limits-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  /** Runs `node <script> usage --json`, so the script stands in for agy. */
  function run(script: string, options: Parameters<typeof readFromAgy>[1] = {}) {
    const file = path.join(dir, 'fake-agy.cjs');
    writeFileSync(file, script);
    return readFromAgy(process.execPath, {
      args: [file, 'usage', '--json'],
      sleep: () => Promise.resolve(),
      ...options,
    });
  }

  /** A fake agy that counts its runs in a file, then runs `body(runs)`. */
  function counting(body: string) {
    const counter = path.join(dir, 'runs.txt');
    return `const fs = require('fs'); const f = ${JSON.stringify(counter)};
      const runs = (fs.existsSync(f) ? Number(fs.readFileSync(f, 'utf8')) : 0) + 1;
      fs.writeFileSync(f, String(runs)); ${body}`;
  }
  /** Runs so far; 0 if the child was killed before it wrote the counter. */
  const runCount = () => {
    const file = path.join(dir, 'runs.txt');
    return existsSync(file) ? Number(readFileSync(file, 'utf8')) : 0;
  };
  /** A `sleep` that counts its calls, to show a failure wasn't retried. */
  function sleepSpy() {
    const spy = { calls: 0, sleep: () => (spy.calls++, Promise.resolve()) };
    return spy;
  }

  // Cold-starting Node per fake agy can exceed 5 s under worker oversubscription (#197).
  const PROCESS_TIMEOUT_MS = 15_000;

  it('parses what the command prints', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const out = JSON.stringify(usage());
    const windows = await run(`process.stdout.write(${out});`);
    expect(windows).toHaveLength(4);
  });

  it(
    'runs with the stripped environment, not the broker tokens',
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      process.env.SLACK_BOT_TOKEN = 'xoxb-test-secret';
      process.env.AGENT_BUS_TOKEN_CLAUDE = 'test-secret';
      try {
        const script = `
        const leaked = Object.keys(process.env).filter((k) => /SLACK|AGENT_BUS/i.test(k));
        if (leaked.length > 0) { process.stderr.write('leaked ' + leaked.join()); process.exit(3); }
        process.stdout.write(${JSON.stringify(usage())});`;
        await expect(run(script)).resolves.toHaveLength(4);
      } finally {
        delete process.env.SLACK_BOT_TOKEN;
        delete process.env.AGENT_BUS_TOKEN_CLAUDE;
      }
    },
  );

  it(
    'rejects on malformed output without echoing it',
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      const error = await run(`process.stdout.write('secret-account@example.com');`).catch(
        (e: unknown) => e as Error,
      );
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toMatch(/didn't parse/);
      expect((error as Error).message).not.toContain('secret');
      expect((error as Error).message).toContain('not JSON');
    },
  );

  it(
    'does not echo what a failing agy wrote to stderr',
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      const error = await run(
        `process.stderr.write('acct=secret@example.com'); process.exit(2);`,
      ).catch((e: unknown) => e as Error);
      expect((error as Error).message).toBe('agy usage failed: exit 2');
    },
  );

  it('does not echo values in schema errors', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const raw = JSON.stringify({ command: { data: { groups: 'secret@example.com' } } });
    const error = await run(`process.stdout.write(${JSON.stringify(raw)});`).catch(
      (e: unknown) => e as Error,
    );
    expect((error as Error).message).toContain('command.data.groups');
    expect((error as Error).message).not.toContain('secret');
  });

  it('rejects on a non-zero exit', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    await expect(run('process.exit(2);')).rejects.toThrow('agy usage failed: exit 2');
  });

  it(
    'retries a failed exit and yields windows (#201)',
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      const delays: number[] = [];
      const script = counting(
        `if (runs < 3) { process.stderr.write('acct=secret@example.com'); process.exit(1); }
       process.stdout.write(${JSON.stringify(usage())});`,
      );
      const windows = await run(script, {
        sleep: (ms) => {
          delays.push(ms);
          return Promise.resolve();
        },
      });
      expect(windows).toHaveLength(4);
      expect(runCount()).toBe(3);
      expect(delays).toEqual([AGY_LIMITS.retryDelayMs, AGY_LIMITS.retryDelayMs]);
    },
  );

  it(
    'gives up after the retries, without echoing stderr, in bounded time',
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      let slept = 0;
      const error = await run(
        counting(`process.stderr.write('acct=secret@example.com'); process.exit(1);`),
        {
          sleep: () => {
            slept += 1;
            return Promise.resolve();
          },
        },
      ).catch((e: unknown) => e as Error);
      expect((error as Error).message).toBe('agy usage failed: exit 1');
      expect((error as Error).message).not.toContain('secret');
      expect(runCount()).toBe(1 + AGY_LIMITS.retries);
      expect(slept).toBe(AGY_LIMITS.retries);
    },
  );

  it('does not retry a timeout', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const spy = sleepSpy();
    const script = counting('setTimeout(() => {}, 60000);');
    await expect(run(script, { timeoutMs: 1_500, sleep: spy.sleep })).rejects.toThrow('timed out');
    expect(spy.calls).toBe(0);
    expect(runCount()).toBeLessThanOrEqual(1);
  });

  it('does not retry oversized output', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const script = counting(
      `process.stdout.write('x'.repeat(${String(AGY_LIMITS.maxOutputBytes + 10)}));`,
    );
    const spy = sleepSpy();
    await expect(run(script, { sleep: spy.sleep })).rejects.toThrow(/too much/);
    expect(spy.calls).toBe(0);
    expect(runCount()).toBeLessThanOrEqual(1);
  });

  it('does not retry unparseable output', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const spy = sleepSpy();
    await expect(
      run(counting(`process.stdout.write('nope');`), { sleep: spy.sleep }),
    ).rejects.toThrow(/didn't parse/);
    expect(spy.calls).toBe(0);
    expect(runCount()).toBeLessThanOrEqual(1);
  });

  it('does not retry a missing binary', async () => {
    const spy = sleepSpy();
    await expect(readFromAgy(path.join(dir, 'no-such-agy'), { sleep: spy.sleep })).rejects.toThrow(
      /agy not found/,
    );
    expect(spy.calls).toBe(0);
  });

  it(
    'stops waiting between attempts when the signal aborts',
    { timeout: PROCESS_TIMEOUT_MS },
    async () => {
      const controller = new AbortController();
      // Real sleep, aborted once the first run has failed and the delay has begun.
      const script = counting(`process.stderr.write('x'); process.exit(1);`);
      const pending = run(script, {
        sleep: undefined,
        retryDelayMs: 60_000,
        signal: controller.signal,
      });
      const file = path.join(dir, 'runs.txt');
      const deadline = Date.now() + 10_000;
      while (!existsSync(file) && Date.now() < deadline)
        await new Promise((r) => setTimeout(r, 20));
      await new Promise((r) => setTimeout(r, 500));
      controller.abort();
      await expect(pending).rejects.toThrow('agy usage failed: stopped');
      expect(runCount()).toBe(1);
    },
  );

  it('rejects on oversized output', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const script = `process.stdout.write('x'.repeat(${String(AGY_LIMITS.maxOutputBytes + 10)}));`;
    await expect(run(script)).rejects.toThrow(/too much/);
  });

  it('rejects on a timeout', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    await expect(run('setTimeout(() => {}, 60000);', { timeoutMs: 300 })).rejects.toThrow(
      'agy usage failed: timed out',
    );
  });

  it('rejects when the signal aborts', { timeout: PROCESS_TIMEOUT_MS }, async () => {
    const controller = new AbortController();
    const pending = run('setTimeout(() => {}, 60000);', { signal: controller.signal });
    controller.abort();
    await expect(pending).rejects.toThrow();
  });

  it('rejects when the binary is missing', async () => {
    await expect(readFromAgy(path.join(dir, 'no-such-agy'))).rejects.toThrow(/agy not found/);
  });
});

describe('findAgyExe and createAgyLimitsReader', () => {
  it('rejects when agy is not on PATH', async () => {
    await expect(findAgyExe({ PATH: path.join(tmpdir(), 'no-such-folder-agy') })).rejects.toThrow(
      /not installed/,
    );
  });

  it('fails the read when agy cannot be found', async () => {
    const reader = createAgyLimitsReader(() => Promise.reject(new Error('agy is not installed')));
    await expect(reader.read()).rejects.toThrow(/not installed/);
  });
});

describe('BudgetPoller (Antigravity)', () => {
  let store: Store;
  let now: Date;
  beforeEach(() => {
    now = new Date('2026-12-08T20:00:00Z');
    store = new Store(':memory:', { now: () => now });
  });
  afterEach(() => store.close());

  function poller(read: () => Promise<ReturnType<typeof parseAgyUsage>>, lines: string[] = []) {
    const budget = new Budget(store, () => now);
    return {
      budget,
      poller: new BudgetPoller({
        platform: 'antigravity',
        source: 'agy-usage',
        what: 'Antigravity usage',
        budget,
        reader: { read },
        log: (level, message) => lines.push(`${level} ${message}`),
        now: () => now,
      }),
    };
  }

  it('records the tightest window, so headroom is no longer unknown', async () => {
    const { budget, poller: p } = poller(() => Promise.resolve(parseAgyUsage(usage())));
    expect(budget.headroom('antigravity')).toEqual({ platform: 'antigravity', state: 'unknown' });
    await expect(p.refresh()).resolves.toBe(true);
    expect(budget.headroom('antigravity')).toMatchObject({
      state: 'known',
      window: 'Gemini weekly',
      percentLeft: 25,
      source: 'agy-usage',
      stale: false,
    });
  });

  it('stays unknown, and logs once, when agy fails', async () => {
    const lines: string[] = [];
    const { budget, poller: p } = poller(
      () => Promise.reject(new Error('agy is not installed')),
      lines,
    );
    await expect(p.refresh()).resolves.toBe(false);
    now = new Date(now.getTime() + 6 * 60_000);
    await expect(p.refresh()).resolves.toBe(false);
    expect(budget.headroom('antigravity')).toEqual({ platform: 'antigravity', state: 'unknown' });
    expect(lines).toEqual(['warn could not read Antigravity usage']);
  });
});
