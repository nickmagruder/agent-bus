import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Budget, headroomLine } from '../../src/broker/budget.ts';
import { BudgetPoller } from '../../src/broker/budget-poller.ts';
import {
  COPILOT_BILLING,
  createCopilotBillingReader,
  nextReset,
  parseCreditUsage,
} from '../../src/broker/copilot-billing.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { Store } from '../../src/broker/store.ts';
import { COPILOT_PRO_CREDITS, loadBrokerConfig } from '../../src/shared/config.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

const NOW = new Date('2026-11-20T18:00:00Z');
const TOKEN = 'github_pat_test_never_logged_0123456789';

/** An `ai_credit/usage` answer, shaped like the live one (2026-12-01). */
function usage(
  items: { product?: string; grossQuantity?: unknown }[],
  month = 11,
): Record<string, unknown> {
  return {
    timePeriod: { year: 2026, month },
    user: 'someone',
    usageItems: items.map((item) => ({
      product: 'Copilot',
      sku: 'Copilot AI Credits',
      model: 'Code Review model',
      unitType: 'ai-credits',
      pricePerUnit: 0.01,
      grossAmount: 1,
      discountQuantity: 0,
      discountAmount: 0,
      netQuantity: 0,
      netAmount: 0,
      ...item,
    })),
  };
}

describe('parseCreditUsage', () => {
  it("sums Copilot's gross credits over the allowance, as a monthly window", () => {
    const body = usage([
      { grossQuantity: 1219.59 },
      { grossQuantity: 113.72 },
      { product: 'Actions', grossQuantity: 2056 },
    ]);
    const window = parseCreditUsage(body, 1500, NOW);
    expect(window).toEqual({
      window: 'monthly',
      usedPercent: expect.closeTo(88.887, 2) as number,
      windowMinutes: null,
      resetsAt: '2026-12-01T00:00:00.000Z',
    });
  });

  it('reads no usage as 0% used, and caps an overage at 100%', () => {
    expect(parseCreditUsage(usage([]), 1500, NOW).usedPercent).toBe(0);
    expect(parseCreditUsage(usage([{ grossQuantity: 2000 }]), 1500, NOW).usedPercent).toBe(100);
  });

  it('matches the product name case-insensitively', () => {
    const body = usage([{ product: 'copilot', grossQuantity: 150 }]);
    expect(parseCreditUsage(body, 1500, NOW).usedPercent).toBe(10);
  });

  it('refuses an answer for another month', () => {
    expect(() => parseCreditUsage(usage([], 10), 1500, NOW)).toThrow('another month');
    expect(() => parseCreditUsage({ ...usage([]), timePeriod: { year: 2026 } }, 1500, NOW)).toThrow(
      'another month',
    );
  });

  it.each([
    ['not an object', 'nope'],
    ['no usageItems', { timePeriod: { year: 2026, month: 11 } }],
    ['a negative quantity', usage([{ grossQuantity: -1 }])],
    ['a string quantity', usage([{ grossQuantity: '12' }])],
    ['an infinite quantity', usage([{ grossQuantity: Infinity }])],
    ['a missing product', usage([{ product: undefined, grossQuantity: 1 }])],
    [
      'too many items',
      usage(Array.from({ length: COPILOT_BILLING.maxItems + 1 }, () => ({ grossQuantity: 1 }))),
    ],
  ])('throws on %s', (_name, body) => {
    expect(() => parseCreditUsage(body, 1500, NOW)).toThrow();
  });
});

describe('nextReset', () => {
  it('is 00:00 UTC on the first of next month, across a year end', () => {
    expect(nextReset(NOW).toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(nextReset(new Date('2026-12-31T23:59:59Z')).toISOString()).toBe(
      '2027-01-01T00:00:00.000Z',
    );
  });
});

describe('createCopilotBillingReader', () => {
  interface Call {
    url: string;
    headers: Record<string, string>;
    signal: AbortSignal | undefined;
  }

  /** A fake `fetch` answering each URL from `routes`, and recording calls. */
  function fakeFetch(routes: Record<string, () => Response>): {
    calls: Call[];
    fetch: typeof fetch;
  } {
    const calls: Call[] = [];
    const doFetch = (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
      const url = String(input);
      calls.push({
        url,
        headers: init?.headers as Record<string, string>,
        signal: init?.signal ?? undefined,
      });
      const path = url.replace(`${COPILOT_BILLING.apiUrl}/`, '').split('?')[0] ?? '';
      const route = routes[path];
      return Promise.resolve(route ? route() : new Response('{}', { status: 404 }));
    };
    return { calls, fetch: doFetch as typeof fetch };
  }

  const json = (body: unknown, status = 200): Response =>
    new Response(JSON.stringify(body), { status });

  it("finds the token's login once, then reads this month's usage from api.github.com", async () => {
    const { calls, fetch } = fakeFetch({
      user: () => json({ login: 'someone', id: 1 }),
      'users/someone/settings/billing/ai_credit/usage': () => json(usage([{ grossQuantity: 300 }])),
    });
    const reader = createCopilotBillingReader({
      token: TOKEN,
      allowance: 1500,
      fetch,
      now: () => NOW,
    });
    await expect(reader.read()).resolves.toEqual([
      expect.objectContaining({ window: 'monthly', usedPercent: 20 }),
    ]);
    await reader.read();
    expect(calls.map((c) => c.url)).toEqual([
      'https://api.github.com/user',
      'https://api.github.com/users/someone/settings/billing/ai_credit/usage?year=2026&month=11',
      'https://api.github.com/users/someone/settings/billing/ai_credit/usage?year=2026&month=11',
    ]);
    for (const call of calls) {
      expect(call.headers.authorization).toBe(`Bearer ${TOKEN}`);
      expect(call.signal).toBeInstanceOf(AbortSignal);
    }
  });

  it('refuses a login that could change the request path', async () => {
    const { calls, fetch } = fakeFetch({ user: () => json({ login: '../orgs/x' }) });
    const reader = createCopilotBillingReader({
      token: TOKEN,
      allowance: 1500,
      fetch,
      now: () => NOW,
    });
    await expect(reader.read()).rejects.toThrow();
    expect(calls).toHaveLength(1);
  });

  it.each([
    [401, 'expired or revoked'],
    [403, 'Plan permission'],
    [404, 'Plan permission'],
    [429, 'rate limited'],
    [500, 'GitHub answered 500'],
  ])('names the variable, never the token, on a %i', async (status, hint) => {
    const { fetch } = fakeFetch({ user: () => json({ message: 'no' }, status) });
    const reader = createCopilotBillingReader({
      token: TOKEN,
      allowance: 1500,
      fetch,
      now: () => NOW,
    });
    const error = await reader.read().then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(error?.message).toContain(hint);
    expect(error?.message).not.toContain(TOKEN);
  });

  it('fails an answer bigger than maxBytes', async () => {
    const big = JSON.stringify({ login: 'someone', pad: 'x'.repeat(COPILOT_BILLING.maxBytes) });
    const { fetch } = fakeFetch({ user: () => new Response(big) });
    const reader = createCopilotBillingReader({
      token: TOKEN,
      allowance: 1500,
      fetch,
      now: () => NOW,
    });
    await expect(reader.read()).rejects.toThrow('too large');
  });

  it('fails an answer that is not JSON', async () => {
    const { fetch } = fakeFetch({ user: () => new Response('<html>') });
    const reader = createCopilotBillingReader({
      token: TOKEN,
      allowance: 1500,
      fetch,
      now: () => NOW,
    });
    await expect(reader.read()).rejects.toThrow();
  });

  it("passes the broker's stop signal to the request", async () => {
    const { calls, fetch } = fakeFetch({ user: () => json({ login: 'someone' }) });
    const reader = createCopilotBillingReader({
      token: TOKEN,
      allowance: 1500,
      fetch,
      now: () => NOW,
    });
    const stopping = new AbortController();
    const read = reader.read(stopping.signal);
    stopping.abort();
    await read.catch(() => undefined);
    expect(calls[0]?.signal?.aborted).toBe(true);
  });
});

describe('Copilot quota on the budget', () => {
  it('records a github-billing reading for Copilot, shown as a monthly window', async () => {
    const store = new Store(':memory:');
    const budget = new Budget(store, () => NOW);
    const poller = new BudgetPoller({
      platform: 'copilot',
      source: 'github-billing',
      what: 'Copilot billing usage',
      budget,
      reader: {
        read: () => Promise.resolve([parseCreditUsage(usage([{ grossQuantity: 300 }]), 1500, NOW)]),
      },
      log: silentLogger,
      now: () => NOW,
    });
    await expect(poller.refresh()).resolves.toBe(true);
    const headroom = budget.headroom('copilot');
    expect(headroom).toMatchObject({
      state: 'known',
      window: 'monthly',
      percentLeft: 80,
      source: 'github-billing',
      stale: false,
    });
    expect(headroomLine(headroom, () => 'Dec 1')).toBe(
      'Copilot: 80% left in its monthly window, resets Dec 1',
    );
    store.close();
  });
});

describe('Copilot billing config', () => {
  const validEnv = {
    SLACK_BOT_TOKEN: 'xoxb-test',
    SLACK_APP_TOKEN: 'xapp-test',
    SLACK_USER_ID: USER_ID,
    AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude,
    AGENT_BUS_TOKEN_CODEX: TOKENS.codex,
    AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot,
  };

  it('is off without a token, and defaults to Copilot Pro credits with one', () => {
    expect(loadBrokerConfig(validEnv).copilotBilling).toBeUndefined();
    expect(
      loadBrokerConfig({ ...validEnv, AGENT_BUS_COPILOT_BILLING_TOKEN: TOKEN }).copilotBilling,
    ).toEqual({ token: TOKEN, credits: COPILOT_PRO_CREDITS });
    expect(
      loadBrokerConfig({
        ...validEnv,
        AGENT_BUS_COPILOT_BILLING_TOKEN: TOKEN,
        AGENT_BUS_COPILOT_CREDITS: '7000',
      }).copilotBilling,
    ).toEqual({ token: TOKEN, credits: 7000 });
  });

  it.each(['0', '-5', '1.5', 'lots'])('rejects AGENT_BUS_COPILOT_CREDITS=%s', (value) => {
    expect(() => loadBrokerConfig({ ...validEnv, AGENT_BUS_COPILOT_CREDITS: value })).toThrow(
      'AGENT_BUS_COPILOT_CREDITS',
    );
  });
});

describe('broker wiring', () => {
  let dir: string | undefined;
  afterEach(async () => {
    if (dir) await rm(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("reads Copilot's quota at start when a reader is set", async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-copilot-'));
    let reads = 0;
    const broker = await startBroker(
      {
        port: 0,
        dataDir: dir,
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      },
      {
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection: null,
        digest: null,
        copilotBilling: {
          read: () => {
            reads += 1;
            return Promise.resolve([
              { window: 'monthly', usedPercent: 50, windowMinutes: null, resetsAt: null },
            ]);
          },
        },
      },
    );
    const copilotRow = (): unknown =>
      broker.store.db
        .prepare(
          "SELECT window, used_percent, source FROM platform_budget WHERE platform = 'copilot'",
        )
        .get();
    try {
      await expect.poll(copilotRow).toEqual({
        window: 'monthly',
        used_percent: 50,
        source: 'github-billing',
      });
      expect(reads).toBe(1);
    } finally {
      await broker.stop();
    }
  });
});
