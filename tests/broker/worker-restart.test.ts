import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { App } from '@slack/bolt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { PortInUseError, startBroker, type Broker } from '../../src/broker/main.ts';
import type { SlackConnection } from '../../src/broker/slack/connection.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import { WORKER_ACTION } from '../../src/broker/task-slack.ts';
import { WorkerRunStore, type WorkerRunRecord } from '../../src/broker/workers/run-store.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

// #177 Task 8 (D-R): the broker fails the runs its predecessor left behind, at start.
describe('worker runs across a broker restart', () => {
  let dataDir: string;
  const running: Broker[] = [];

  beforeEach(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'agent-bus-workers-'));
  });

  afterEach(async () => {
    for (const broker of running.splice(0)) await broker.stop();
    await rm(dataDir, { recursive: true, force: true });
  });

  async function start(port = 0, connection: SlackConnection | null = null): Promise<Broker> {
    const broker = await startBroker(
      {
        port,
        dataDir,
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      },
      {
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection,
        queueOptions: { minIntervalMs: 0 },
        digest: null,
      },
    );
    running.push(broker);
    return broker;
  }

  /** A `running` run with no process, as a crashed broker leaves it (`stop` ends only live ones). */
  function orphan(broker: Broker): WorkerRunRecord {
    const creator = broker.service.register({
      platform: 'codex',
      purpose: 'Planning',
      project: 'example',
    });
    const records = new TaskStore(broker.store);
    const task = records.insertTask({
      createdBy: creator.session.id,
      title: 'Read the code',
      brief: 'Read it and report.',
      targetSession: null,
      targetPlatform: 'claude',
      targetProject: 'example',
      approvalExpiresAt: new Date(Date.now() + 60 * 60_000),
    });
    const { session } = broker.service.registerWorker({
      platform: 'claude',
      project: 'example',
      taskId: task.id,
    });
    const runs = new WorkerRunStore(broker.store);
    const run = runs.insert({
      taskId: task.id,
      sessionId: session.id,
      platform: 'claude',
      mode: 'read_only',
      repoRoot: 'C:/repos/example',
    });
    records.decideApproval(task.id, 'approved', ACTOR.nick);
    records.moveTask(task.id, {
      from: 'submitted',
      to: 'working',
      by: session.id,
      holder: session.id,
    });
    return runs.move(run.id, 'starting', 'running') as WorkerRunRecord;
  }

  it('fails them, with their buttons registered, before Slack connects', async () => {
    const first = await start();
    const run = orphan(first);
    await first.stop();
    running.length = 0;

    const action = vi.fn();
    const active = vi.spyOn(WorkerRunStore.prototype, 'active');
    const seen: unknown[] = [];
    const connection: SlackConnection = {
      state: 'connected',
      app: { event: vi.fn(), action } as unknown as App,
      start: () => {
        // Reconciliation read the active runs, and the buttons have a handler.
        seen.push(active.mock.calls.length);
        seen.push(action.mock.calls.some(([pattern]) => pattern === WORKER_ACTION));
        return Promise.resolve();
      },
      stop: () => Promise.resolve(),
    };
    const second = await start(0, connection);
    active.mockRestore();
    expect(seen).toEqual([1, true]);
    expect(new WorkerRunStore(second.store).get(run.id)).toMatchObject({
      state: 'failed',
      lastError: 'broker restarted',
    });
    expect(new TaskStore(second.store).getTask(run.taskId)?.state).toBe('failed');
  });

  it("a second broker on a taken port leaves the first one's runs alone", async () => {
    const first = await start();
    const run = orphan(first);
    await expect(start(first.port)).rejects.toBeInstanceOf(PortInUseError);
    expect(new WorkerRunStore(first.store).get(run.id)?.state).toBe('running');
  });
});
