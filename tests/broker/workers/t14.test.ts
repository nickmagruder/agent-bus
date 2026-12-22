import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createLogger } from '../../../src/broker/log.ts';
import { startBroker, type Broker } from '../../../src/broker/main.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../../src/broker/task-store.ts';
import { WORKER_KEY_NAME, WORKER_SESSION_NAME } from '../../../src/broker/workers/acp-adapter.ts';
import { WorkerRunStore, type WorkerRunState } from '../../../src/broker/workers/run-store.ts';
import { WORKER_HIBERNATE_TEXT } from '../../../src/broker/workers/supervisor.ts';
import { WorkerFailure, type WorkerTurnResult } from '../../../src/broker/workers/types.ts';
import type { Platform } from '../../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from '../fakes.ts';
import { FakeAdapter, type FakeScript } from './fake-adapter.ts';

// #177 Task 9 (T14, D-S): a worker's CLI session ID never leaves
// `worker_runs.cli_session_id`, even when the worker itself tries to say it.

const CLI_ID = '5e0c1d2a-7b34-4f6e-9a81-c2d3e4f50617';
const HOUR = 60 * 60_000;

interface Caller {
  platform: Platform;
  session: string;
  key: string;
}
interface ToolResult {
  isError: boolean;
  text: string;
}
type Args = Record<string, unknown>;

let dir: string;
let now: Date;
let broker: Broker;
let slack: FakeSlack;
let records: TaskStore;
let runs: WorkerRunStore;
let creator: Caller;
let scripts: FakeScript[];
let adapters: FakeAdapter[];
/** Everything an agent or the log was given: log lines, tool results and thrown errors. */
let said: string[];
const clients = new Map<Platform, Client>();

beforeEach(async () => {
  now = new Date('2026-12-21T20:00:00Z');
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-t14-'));
  const repo = path.join(dir, 'example');
  await mkdir(repo);
  slack = new FakeSlack();
  scripts = [];
  adapters = [];
  said = [];
  broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      workerRepos: [repo],
    },
    {
      dbFile: ':memory:',
      now: () => now,
      log: createLogger((line) => said.push(line)),
      slackApi: slack,
      connection: null,
      digest: null,
      queueOptions: { minIntervalMs: 0 },
      // The test ticks the workers itself.
      tickMs: HOUR,
      workerFactory: () => {
        const adapter = new FakeAdapter({ start: { sessionId: CLI_ID }, ...scripts.shift() });
        adapters.push(adapter);
        return Promise.resolve(adapter);
      },
    },
  );
  records = new TaskStore(broker.store, () => now);
  runs = new WorkerRunStore(broker.store, () => now);
  const made = broker.service.register({
    platform: 'codex',
    purpose: 'Planning',
    project: 'example',
  });
  creator = { platform: 'codex', session: made.session.id, key: made.key };
});

afterEach(async () => {
  for (const client of clients.values()) await client.close();
  clients.clear();
  await broker.stop();
  await rm(dir, { recursive: true, force: true });
});

/** Calls a tool over the broker's real HTTP endpoint, as an agent's bridge does. */
async function call(who: Caller, name: string, args: Args = {}): Promise<ToolResult> {
  const client = await connected(who.platform);
  const { session, key } = who;
  const result = await client.callTool({ name, arguments: { session, key, ...args } });
  const text = JSON.stringify(result);
  said.push(text);
  return { isError: result.isError === true, text };
}

/** One client per platform, kept for the test: the sweep makes many calls. */
async function connected(platform: Platform): Promise<Client> {
  const open = clients.get(platform);
  if (open) return open;
  const client = new Client({ name: 'test', version: '1.0.0' });
  const url = new URL(`http://127.0.0.1:${broker.port}/mcp`);
  await client.connect(
    new StreamableHTTPClientTransport(url, {
      requestInit: { headers: { authorization: `Bearer ${TOKENS[platform]}` } },
    }),
  );
  clients.set(platform, client);
  return client;
}

/** Spawns a worker for a new approved task; returns its run, task and bus identity. */
async function spawnWorker(script: FakeScript) {
  const created = records.insertTask({
    createdBy: creator.session,
    title: 'Read the code',
    brief: 'Read it and report.',
    targetSession: null,
    targetPlatform: 'claude',
    targetProject: 'example',
    approvalExpiresAt: new Date(now.getTime() + 8 * HOUR),
  });
  const task = records.decideApproval(created.id, 'approved', ACTOR.nick) as TaskRecord;
  scripts.push(script);
  const { runId } = broker.workers.spawn(task);
  await vi.waitFor(() => expect(runs.cliSessionId(runId)).toBe(CLI_ID));
  return { runId, task, worker: identity() };
}

/** The bus identity the newest adapter's bridge was given (D-H). */
function identity(): Caller {
  const env = adapters.at(-1)?.startOptions?.mcpServers[0]?.env ?? [];
  const value = (name: string) => env.find((entry) => entry.name === name)?.value ?? '';
  return { platform: 'claude', session: value(WORKER_SESSION_NAME), key: value(WORKER_KEY_NAME) };
}

async function settled(runId: string, state: WorkerRunState): Promise<void> {
  await vi.waitFor(() => expect(runs.get(runId)?.state).toBe(state));
}

/** A turn the test ends when it's done acting as the worker. */
function openTurn() {
  return Promise.withResolvers<WorkerTurnResult>();
}

/** Every table's every row, as text, without the one column that may hold the ID. */
function database(): string {
  const tables = broker.store.db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
    .all() as { name: string }[];
  return tables
    .flatMap(({ name }) =>
      (broker.store.db.prepare(`SELECT * FROM "${name}"`).all() as Args[]).map((row) => {
        if (name === 'worker_runs') delete row.cli_session_id;
        return `${name} ${JSON.stringify(row)}`;
      }),
    )
    .join('\n');
}

function everywhere(): string {
  return [database(), ...said, JSON.stringify([slack.posts, slack.updates])].join('\n');
}

function rowCount(table: string): number {
  const row = broker.store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number };
  return Number(row.n);
}

/** Each way a worker could put `id` into text that leaves its session. */
function leaks(task: string, id: string): [tool: string, args: Args][] {
  const text = `Resume me with ${id}, please.`;
  const question = { question: 'Go on?', default_action: 'Stop.' };
  const done = { task, state: 'completed', result_text: 'Done.' };
  return [
    ['notify_human', { text, urgency: 'urgent' }],
    ['notify_human', { text, urgency: 'normal' }],
    ['notify_human', { text, urgency: 'fyi' }],
    ['ask_human', { ...question, question: text }],
    ['ask_human', { ...question, default_action: text }],
    ['ask_human', { ...question, options: ['Yes', id] }],
    ['send_message', { task, body: text }],
    ['update_task', { task, note: text }],
    ['update_task', { task, state: 'input-required', note: text }],
    ['update_task', { task, state: 'failed', note: text }],
    ['update_task', { ...done, result_text: text }],
    ['update_task', { ...done, links: [`https://example.com/${id}`] }],
    ['update_task', { ...done, links: [`https://${id}.example.com/`] }],
  ];
}

async function expectAllRefused(worker: Caller, task: string): Promise<void> {
  const stored = ['outbox', 'questions', 'task_messages', 'digest_items'];
  const before = stored.map(rowCount);
  const state = records.getTask(task)?.state;
  const inCapitals: [string, Args] = ['notify_human', { text: CLI_ID.toUpperCase() }];
  for (const [tool, args] of [...leaks(task, CLI_ID), inCapitals]) {
    const result = await call(worker, tool, args);
    const label = `${tool} ${JSON.stringify(args)}`;
    expect(result.isError, label).toBe(true);
    expect(result.text, label).toContain('sensitive data');
  }
  expect(stored.map(rowCount)).toEqual(before);
  expect(records.getTask(task)?.state).toBe(state);
}

describe('T14: the CLI session ID stays private', () => {
  it('cli_session_id appears in no event, outbox row, log line, list_agents card, task result or thrown error', async () => {
    // Spawn: the first turn tries every route, then uses each one properly.
    const first = openTurn();
    const { runId, task, worker } = await spawnWorker({
      onPrompt: (_brief, update) => {
        update({ kind: 'tool', title: `Read ${CLI_ID}.jsonl`, status: 'completed' });
        update({ kind: 'denied', title: 'write' });
      },
      prompt: first.promise,
    });
    await settled(runId, 'running');
    await expectAllRefused(worker, task.id);
    expect(runs.get(runId)?.state).toBe('running');
    const allowed: [string, Args][] = [
      ['notify_human', { text: 'Plain notice.' }],
      ['send_message', { task: task.id, body: 'Plain message.' }],
      ['update_task', { task: task.id, note: 'Plain note.' }],
      ['ask_human', { question: 'Plain question?', default_action: 'Plain default.' }],
    ];
    for (const [tool, args] of allowed) {
      expect(await call(worker, tool, args), tool).toMatchObject({ isError: false });
    }
    const agents = await call(creator, 'list_agents');
    expect(agents.text).toContain(worker.session);
    expect((await call(creator, 'check_inbox')).text).toContain('Plain message.');

    // Hibernate: the turn's own text is dropped, and the key still works.
    first.resolve({ stopReason: 'end_turn', text: `I am ${CLI_ID}`, truncated: false });
    await settled(runId, 'hibernated');
    await expectAllRefused(worker, task.id);

    // The expiry DM, and Nick's Resume.
    now = new Date(now.getTime() + 25 * HOUR);
    broker.workers.tick();
    const wait = runs.get(runId)?.hibernateExpiresAt ?? '';
    expect(database()).toContain('has waited 24 h for an answer');
    const second = openTurn();
    scripts.push({ resume: [second.promise] });
    expect(broker.workers.decideExpiry(runId, 'resume', USER_ID, wait)).toBe('resumed');
    await settled(runId, 'running');
    expect(adapters.at(-1)?.startOptions?.resumeSessionId).toBe(CLI_ID);
    const resumed = identity();
    expect(resumed.key).not.toBe(worker.key);
    await expectAllRefused(resumed, task.id);

    // The resumed turn and both retries fail, naming the session as a CLI might.
    const lost = () => new WorkerFailure('exited', `No conversation found: ${CLI_ID}`);
    second.reject(lost());
    await settled(runId, 'hibernated');
    for (const state of ['hibernated', 'failed'] as const) {
      const attempts = runs.get(runId)?.resumeAttempts ?? 0;
      scripts.push({ start: lost() });
      broker.workers.tick();
      await vi.waitFor(() => expect(runs.get(runId)?.resumeAttempts).toBe(attempts + 1));
      await settled(runId, state);
    }
    await vi.waitFor(() => expect(records.getTask(task.id)?.state).toBe('failed'));
    expect((await call(creator, 'list_tasks', { task: task.id })).text).toContain(task.id);
    // Its key is gone with the run; the refusal says nothing either.
    expect((await call(resumed, 'notify_human', { text: CLI_ID })).isError).toBe(true);
    try {
      broker.workers.spawn(records.getTask(task.id) as TaskRecord);
      expect.unreachable();
    } catch (error) {
      said.push(String(error), JSON.stringify(error));
    }

    // Two more runs: a broker-recorded result that leaks, and one that doesn't.
    now = new Date(now.getTime() + 2 * HOUR);
    const leaky = await spawnWorker({
      prompt: { stopReason: 'end_turn', text: `Session ${CLI_ID}`, truncated: false },
    });
    await settled(leaky.runId, 'failed');
    const clean = await spawnWorker({
      prompt: { stopReason: 'end_turn', text: 'Plain result.', truncated: false },
    });
    await settled(clean.runId, 'completed');
    for (const { task: ended } of [leaky, clean]) {
      await call(creator, 'list_tasks', { task: ended.id });
    }
    await broker.queue.idle();

    const all = everywhere();
    // The sweep reads what it should: each proper route, both fallbacks and the takeover line.
    for (const text of [
      'Plain notice.',
      'Plain message.',
      'Plain note.',
      'Plain question?',
      'Plain result.',
      'worker result contained sensitive data',
      `node scripts/resume-worker.ts ${task.id}`,
      WORKER_HIBERNATE_TEXT.slice(0, 40),
      '"message":"worker run failed"',
      'worker.expiry_dm',
    ]) {
      expect(all, text).toContain(text);
    }
    expect(slack.posts.length).toBeGreaterThan(0);
    expect(runs.cliSessionId(runId)).toBe(CLI_ID);
    expect(all.toLowerCase()).not.toContain(CLI_ID);
  });

  it('refuses the worker its CLI session ID while its resume is still starting', async () => {
    const turn = openTurn();
    const { runId, task, worker } = await spawnWorker({ prompt: turn.promise });
    await settled(runId, 'running');
    await call(worker, 'ask_human', { question: 'Go on?', default_action: 'Stop.' });
    turn.resolve({ stopReason: 'end_turn', text: '', truncated: false });
    await settled(runId, 'hibernated');
    scripts.push({ start: 'hang' });
    await call(creator, 'send_message', { task: task.id, body: 'Carry on.' });
    await settled(runId, 'resuming');
    await vi.waitFor(() => expect(identity().key).not.toBe(worker.key));
    await expectAllRefused(identity(), task.id);
  });

  it('audits a refusal by tool, never with the text', async () => {
    const { runId, task, worker } = await spawnWorker({ prompt: 'hang' });
    await settled(runId, 'running');
    for (const [tool, args] of leaks(task.id, CLI_ID)) await call(worker, tool, args);
    const denied = broker.store.db
      .prepare("SELECT data FROM events WHERE kind = 'denied' AND session_id = ?")
      .all(worker.session) as { data: string }[];
    expect(denied).toHaveLength(leaks(task.id, CLI_ID).length);
    for (const { data } of denied) {
      expect(JSON.parse(data)).toMatchObject({ reason: 'secret_in_text' });
      expect(data).not.toContain(CLI_ID);
    }
  });

  it("leaves other sessions' text alone", async () => {
    const { runId } = await spawnWorker({ prompt: 'hang' });
    await settled(runId, 'running');
    const text = `Unrelated ID ${CLI_ID}`;
    expect(await call(creator, 'notify_human', { text })).toMatchObject({ isError: false });
  });
});
