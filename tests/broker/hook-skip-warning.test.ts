import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { HOOK_SKIP } from '../../src/shared/child-env.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

/** The broker warns when a worker-only variable is in its own environment (#173, P5-6). */
const cleanups: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
  vi.unstubAllEnvs();
});

/** Starts a broker with the variable at `value` and returns the log lines naming it. */
async function linesWith(value: string | undefined) {
  vi.stubEnv(HOOK_SKIP, value);
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-hook-skip-'));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const lines: { level: string; message: string; data?: Record<string, unknown> }[] = [];
  const log: Logger = (level, message, data) => lines.push({ level, message, data });
  const broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    },
    {
      log,
      slackApi: new FakeSlack(),
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
      tickMs: 60_000,
    },
  );
  cleanups.unshift(() => broker.stop());
  return lines.filter((line) => JSON.stringify(line).includes(HOOK_SKIP));
}

describe('AGENT_BUS_WORKER_HOOK_SKIP in the broker environment (#173)', () => {
  it.each(['1', 'some-value'])('warns once when set to %j, without its value', async (value) => {
    const lines = await linesWith(value);
    expect(lines).toHaveLength(1);
    expect(lines[0]?.level).toBe('warn');
    expect(lines[0]?.data).toBeUndefined();
    expect(lines[0]?.message).not.toContain(value);
  });

  it.each([undefined, ''])('logs nothing when it is %j', async (value) => {
    expect(await linesWith(value)).toEqual([]);
  });
});
