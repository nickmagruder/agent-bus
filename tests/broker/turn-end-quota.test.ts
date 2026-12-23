import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { BudgetWindow } from '../../src/broker/budget.ts';
import { BUDGET_POLL, type BudgetReader } from '../../src/broker/budget-poller.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

/** A quota source the test drives: each read answers with the current `next`. */
class FakeReader implements BudgetReader {
  calls = 0;
  next: () => Promise<BudgetWindow[]> = () => Promise.resolve([used(10)]);

  read(): Promise<BudgetWindow[]> {
    this.calls += 1;
    return this.next();
  }
}

const used = (usedPercent: number): BudgetWindow => ({
  window: 'weekly',
  usedPercent,
  windowMinutes: 10_080,
  resetsAt: null,
});

const POLLED = ['codex', 'copilot', 'antigravity'] as const;

let dir: string;
let broker: Broker;
let now: Date;
let readers: Record<(typeof POLLED)[number], FakeReader>;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-turn-end-'));
  now = new Date('2026-12-22T20:00:00Z');
  readers = { codex: new FakeReader(), copilot: new FakeReader(), antigravity: new FakeReader() };
  broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    },
    {
      log: silentLogger,
      now: () => now,
      slackApi: new FakeSlack(),
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
      codexLimits: readers.codex,
      copilotBilling: readers.copilot,
      agyLimits: readers.antigravity,
    },
  );
  // The read at start, which the first turn end must not be confused with.
  for (const platform of POLLED) await expect.poll(() => stored(platform)).toBe(10);
});

afterEach(async () => {
  await broker.stop();
  await rm(dir, { recursive: true, force: true });
});

/** The platform's stored weekly percent used, or undefined with no reading. */
function stored(platform: Platform): number | undefined {
  const row = broker.store.db
    .prepare('SELECT used_percent FROM platform_budget WHERE platform = ?')
    .get(platform) as { used_percent: number } | undefined;
  return row?.used_percent;
}

async function hook(platform: Platform, event = 'Stop'): Promise<number> {
  const response = await fetch(`http://127.0.0.1:${broker.port}/hook`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKENS[platform]}`, 'content-type': 'application/json' },
    body: JSON.stringify({ event, appSessionId: `app-${platform}`, project: 'demo' }),
  });
  await response.text();
  return response.status;
}

const pass = (ms: number) => (now = new Date(now.getTime() + ms));
/** Long enough for a refresh that shouldn't happen to have happened. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('quota refresh at turn end (#271)', () => {
  it.each(POLLED)(
    "stores %s's new reading after its Stop, and polls no other",
    async (platform) => {
      pass(BUDGET_POLL.turnEndGapMs);
      readers[platform].next = () => Promise.resolve([used(55)]);
      expect(await hook(platform)).toBe(200);
      await expect.poll(() => stored(platform)).toBe(55);
      for (const other of POLLED) expect(readers[other].calls).toBe(other === platform ? 2 : 1);
    },
  );

  it('reads at once when the gap has passed, and holds back a turn inside it', async () => {
    await hook('codex');
    await settle();
    expect(readers.codex.calls).toBe(1);

    pass(BUDGET_POLL.turnEndGapMs);
    await Promise.all([hook('codex'), hook('codex'), hook('codex')]);
    await expect.poll(() => readers.codex.calls).toBe(2);
    pass(BUDGET_POLL.turnEndGapMs - 1);
    await hook('codex');
    await settle();
    expect(readers.codex.calls).toBe(2);

    pass(1);
    await hook('codex');
    await expect.poll(() => readers.codex.calls).toBe(3);
  });

  it('answers Stop while the read still hangs', async () => {
    pass(BUDGET_POLL.turnEndGapMs);
    let finish: (windows: BudgetWindow[]) => void = () => undefined;
    readers.codex.next = () => new Promise((resolve) => (finish = resolve));
    expect(await hook('codex')).toBe(200);
    await expect.poll(() => readers.codex.calls).toBe(2);
    // Later turns don't wait for it, or read alongside it.
    pass(BUDGET_POLL.turnEndGapMs);
    expect(await hook('codex')).toBe(200);
    await settle();
    expect(readers.codex.calls).toBe(2);
    expect(stored('codex')).toBe(10);
    finish([used(70)]);
    await expect.poll(() => stored('codex')).toBe(70);
    // The read may have missed the later turn, so another follows it.
    await expect.poll(() => readers.codex.calls).toBe(3);
    finish([used(75)]);
    await expect.poll(() => stored('codex')).toBe(75);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('boom'))],
    ['answers with no windows', () => Promise.resolve([])],
  ])('keeps the good reading when the read %s, and recovers', async (_what, bad) => {
    pass(BUDGET_POLL.turnEndGapMs);
    readers.codex.next = bad;
    expect(await hook('codex')).toBe(200);
    await expect.poll(() => readers.codex.calls).toBe(2);
    await settle();
    expect(stored('codex')).toBe(10);

    pass(BUDGET_POLL.turnEndGapMs);
    readers.codex.next = () => Promise.resolve([used(20)]);
    expect(await hook('codex')).toBe(200);
    await expect.poll(() => stored('codex')).toBe(20);
  });

  it('polls nothing for Claude Code, or on other events', async () => {
    pass(BUDGET_POLL.turnEndGapMs);
    expect(await hook('claude')).toBe(200);
    expect(await hook('codex', 'SessionStart')).toBe(200);
    expect(await hook('codex', 'UserPromptSubmit')).toBe(200);
    await settle();
    for (const platform of POLLED) expect(readers[platform].calls).toBe(1);
    expect(stored('claude')).toBeUndefined();
  });
});

describe('quota refresh at task attempts (#273)', () => {
  function claimTask(platform: Platform): void {
    const tasks = new TaskStore(broker.store, () => now);
    const id = `${platform}/demo/aaaa`;
    broker.store.insertSession({
      id,
      platform,
      project: 'demo',
      branch: 'main',
      purpose: null,
      channel: 'proj-demo',
    });
    const task = tasks.insertTask({
      createdBy: id,
      title: 'Try it',
      brief: 'Try it.',
      targetSession: null,
      targetPlatform: platform,
      targetProject: 'demo',
      approvalExpiresAt: new Date(now.getTime() + 3_600_000),
    });
    tasks.decideApproval(task.id, 'approved', ACTOR.nick);
    const move = { from: 'submitted', to: 'working', by: id, holder: id } as const;
    expect(tasks.moveTask(task.id, move)).toBeDefined();
  }

  it("reads the platform's quota once when a task is claimed", async () => {
    pass(BUDGET_POLL.turnEndGapMs);
    claimTask('codex');
    await expect.poll(() => readers.codex.calls).toBe(2);
    await settle();
    for (const other of POLLED) expect(readers[other].calls).toBe(other === 'codex' ? 2 : 1);
  });

  it('reads nothing for Claude Code, which reports its own', async () => {
    pass(BUDGET_POLL.turnEndGapMs);
    claimTask('claude');
    await settle();
    for (const platform of POLLED) expect(readers[platform].calls).toBe(1);
  });
});
