import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-agy-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const config = () => ({
  port: 0,
  dataDir: dir,
  tokens: TOKENS,
  slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
});

it("polls Antigravity's quota at start (#180), so its headroom is known", async () => {
  const read = vi.fn(() =>
    Promise.resolve([
      { window: 'Gemini weekly', usedPercent: 40, windowMinutes: 10_080, resetsAt: null },
    ]),
  );
  const broker = await startBroker(config(), {
    log: silentLogger,
    slackApi: new FakeSlack(),
    connection: null,
    queueOptions: { minIntervalMs: 0 },
    digest: null,
    agyLimits: { read },
  });
  try {
    await vi.waitFor(() => {
      const row = broker.store.db
        .prepare("SELECT source FROM platform_budget WHERE platform = 'antigravity'")
        .get() as { source: string } | undefined;
      expect(row?.source).toBe('agy-usage');
    });
    expect(read).toHaveBeenCalledTimes(1);
  } finally {
    await broker.stop();
  }
});

it('leaves Antigravity unknown when no reader is given', async () => {
  const broker = await startBroker(config(), {
    log: silentLogger,
    slackApi: new FakeSlack(),
    connection: null,
    queueOptions: { minIntervalMs: 0 },
    digest: null,
  });
  try {
    const rows = broker.store.db.prepare('SELECT 1 FROM platform_budget').all();
    expect(rows).toHaveLength(0);
  } finally {
    await broker.stop();
  }
});
