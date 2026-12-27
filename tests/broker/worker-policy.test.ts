import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RunningHttpServer } from '../../src/broker/http.ts';
import { Notifier } from '../../src/broker/questions.ts';
import { BusError, BusService, LIMITS, WORKER_TOOLS } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { TASK_LIMITS, TaskService } from '../../src/broker/tasks.ts';
import { WORKER_HIBERNATE_TEXT } from '../../src/broker/workers/supervisor.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { hashSessionKey, SESSION_KEY_PATTERN } from '../../src/shared/session-key.ts';
import { connectMcp, startMcpServer, textOf as text } from './mcp-harness.ts';

// #177 Task 3b (D-N): a worker's bus session, its tool policy and its key's revocation.

let store: Store;
let service: BusService;
let tasks: TaskService;
let records: TaskStore;
let now: Date;

beforeEach(() => {
  now = new Date('2026-12-17T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  tasks = new TaskService(store, service, () => now);
  records = new TaskStore(store, () => now);
});

afterEach(() => store.close());

interface Agent {
  id: string;
  key: string;
  platform: Platform;
}

function agent(platform: Platform, project = 'agent-bus'): Agent {
  const result = service.register({ platform, purpose: 'Working', project });
  return { id: result.session.id, key: result.key, platform };
}

function worker(taskId = 't-000001'): Agent {
  const { session, key } = service.registerWorker({
    platform: 'claude',
    project: 'agent-bus',
    taskId,
  });
  return { id: session.id, key, platform: 'claude' };
}

/** An approved pool task for claude/agent-bus, created by a codex session. */
function poolTask(creator: Agent, title = 'Read the code'): TaskRecord {
  const task = tasks.createTask({
    platform: creator.platform,
    session: creator.id,
    key: creator.key,
    title,
    brief: 'Read src/broker and report.',
    to: { platform: 'claude', project: 'agent-bus' },
  });
  records.decideApproval(task.id, 'approved', ACTOR.nick);
  return task;
}

/** Claims a task for a worker the way the supervisor will: straight in the store. */
function holdFor(task: TaskRecord, who: Agent): void {
  const moved = records.moveTask(task.id, {
    from: 'submitted',
    to: 'working',
    by: who.id,
    holder: who.id,
  });
  if (!moved) throw new Error('claim failed');
}

function expectBusError(work: () => unknown, code: BusError['code']): void {
  try {
    work();
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(BusError);
    expect((error as BusError).code).toBe(code);
  }
}

function denials(): { reason: string; action: string }[] {
  const rows = store.db
    .prepare("SELECT data FROM events WHERE kind = 'denied' ORDER BY id")
    .all() as { data: string }[];
  return rows.map((row) => JSON.parse(row.data) as { reason: string; action: string });
}

describe('registerWorker', () => {
  it('registerWorker makes a worker session with a key', () => {
    const { session, key } = service.registerWorker({
      platform: 'claude',
      project: 'Agent-Bus',
      taskId: 't-0a1b2c',
    });
    expect(session).toMatchObject({
      platform: 'claude',
      project: 'agent-bus',
      surface: 'worker',
      hookVerified: false,
      purpose: 'worker for t-0a1b2c',
    });
    expect(key).toMatch(SESSION_KEY_PATTERN);
    expect(store.sessionKeyHash(session.id)).toBe(hashSessionKey(key));
    const created = store.db
      .prepare("SELECT data FROM events WHERE kind = 'session.created' AND session_id = ?")
      .get(session.id) as { data: string };
    expect(JSON.parse(created.data)).toMatchObject({ source: 'worker' });
    // The key works for the tools a worker may call.
    expect(tasks.listTasks({ platform: 'claude', session: session.id, key })).toEqual([]);
  });

  it("registerWorker isn't counted against registerPerPlatform", () => {
    for (let i = 0; i < LIMITS.registerPerPlatform; i++) worker(`t-${String(i).padStart(6, '0')}`);
    // Workers don't use up register's budget...
    agent('claude');
    for (let i = 1; i < LIMITS.registerPerPlatform; i++) agent('claude');
    expectBusError(() => agent('claude'), 'rate_limited');
    // ...and a spent register budget doesn't stop a worker.
    expect(worker('t-ffffff').key).toMatch(SESSION_KEY_PATTERN);
  });
});

describe('worker tool policy', () => {
  it('lists exactly the six tools D-N allows', () => {
    expect([...WORKER_TOOLS].sort()).toEqual([
      'ask_human',
      'check_inbox',
      'list_tasks',
      'notify_human',
      'send_message',
      'update_task',
    ]);
  });

  it('update_task on another task is refused', () => {
    const codex = agent('codex');
    const mine = poolTask(codex, 'Mine');
    const other = poolTask(codex, 'Other');
    const w = worker(mine.id);
    holdFor(mine, w);
    expectBusError(
      () =>
        tasks.updateTask({
          platform: 'claude',
          session: w.id,
          key: w.key,
          task: other.id,
          note: 'Looking',
        }),
      'worker_refused',
    );
    expect(denials()).toContainEqual(
      expect.objectContaining({ reason: 'worker_refused', action: 'update_task' }),
    );
    // Its own task is fine.
    const noted = tasks.updateTask({
      platform: 'claude',
      session: w.id,
      key: w.key,
      task: mine.id,
      note: 'Reading src/broker',
    });
    expect(noted.id).toBe(mine.id);
  });

  it('send_message on another task is refused', () => {
    const codex = agent('codex');
    const mine = poolTask(codex, 'Mine');
    const other = poolTask(codex, 'Other');
    const w = worker(mine.id);
    holdFor(mine, w);
    expectBusError(
      () =>
        tasks.sendMessage({
          platform: 'claude',
          session: w.id,
          key: w.key,
          task: other.id,
          body: 'Hello',
        }),
      'worker_refused',
    );
    expect(denials()).toContainEqual(
      expect.objectContaining({ reason: 'worker_refused', action: 'send_message' }),
    );
    const sent = tasks.sendMessage({
      platform: 'claude',
      session: w.id,
      key: w.key,
      task: mine.id,
      body: 'Question about the brief',
    });
    expect(sent.taskId).toBe(mine.id);
  });

  it("a task the worker can't see stays unknown, not refused", () => {
    const codex = agent('codex');
    const hidden = tasks.createTask({
      platform: 'codex',
      session: codex.id,
      key: codex.key,
      title: 'Hidden',
      brief: 'Not approved yet.',
      to: { platform: 'claude', project: 'agent-bus' },
    });
    const w = worker();
    expectBusError(
      () =>
        tasks.updateTask({
          platform: 'claude',
          session: w.id,
          key: w.key,
          task: hidden.id,
          note: 'x',
        }),
      'unknown_task',
    );
  });

  it('a wrong key is refused as bad_key before the policy is consulted', () => {
    const w = worker();
    expectBusError(
      () => service.listAgents({ platform: 'claude', session: w.id, key: 'abk_wrong' }),
      'bad_key',
    );
    expect(denials()).toEqual([expect.objectContaining({ reason: 'bad_key' })]);
  });

  it("a refused cross-task call leaves the worker's activity as it was", () => {
    const codex = agent('codex');
    const mine = poolTask(codex, 'Mine');
    const other = poolTask(codex, 'Other');
    const w = worker(mine.id);
    holdFor(mine, w);
    const seen = store.getSession(w.id)?.lastSeenAt;
    now = new Date(now.getTime() + 60_000);
    const used = (): number =>
      store.countEvents({ kind: 'session.used', sessionId: w.id, since: new Date(0) });
    const usedBefore = used();
    for (const call of [
      () =>
        tasks.updateTask({
          platform: 'claude',
          session: w.id,
          key: w.key,
          task: other.id,
          note: 'x',
        }),
      () =>
        tasks.sendMessage({
          platform: 'claude',
          session: w.id,
          key: w.key,
          task: other.id,
          body: 'x',
        }),
    ]) {
      expectBusError(call, 'worker_refused');
    }
    expect(store.getSession(w.id)?.lastSeenAt).toBe(seen);
    expect(used()).toBe(usedBefore);
  });

  describe("a refused call leaves the worker's activity as it was (#389)", () => {
    const PRIVATE = 'private-value';
    const TOKEN = `ghp_${'a1B2'.repeat(9)}`;

    /** A worker on its own task, and a check that `call` is refused without counting. */
    function setUp() {
      const codex = agent('codex');
      const mine = poolTask(codex, 'Mine');
      const hidden = tasks.createTask({
        platform: 'codex',
        session: codex.id,
        key: codex.key,
        title: 'Hidden',
        brief: 'Not approved yet.',
        to: { platform: 'claude', project: 'agent-bus' },
      });
      const w = worker(mine.id);
      holdFor(mine, w);
      service.setWorkerTextGuard((sessionId, value) => sessionId === w.id && value === PRIVATE);
      const as = { platform: w.platform, session: w.id, key: w.key };
      const activity = () => ({
        seen: store.getSession(w.id)?.lastSeenAt,
        used: store.countEvents({ kind: 'session.used', sessionId: w.id, since: new Date(0) }),
      });
      const before = activity();
      now = new Date(now.getTime() + 60_000);
      return { mine, hidden, w, as, activity, before };
    }

    it.each(['hidden', 'missing'])('for a %s task, with the same answer', async (which) => {
      const { hidden, as, activity, before } = setUp();
      const task = which === 'hidden' ? hidden.id : 't-ffffff';
      const unknown = { code: 'unknown_task', message: `Unknown task "${task}".` };
      expect(() => tasks.updateTask({ ...as, task, note: 'x' })).toThrow(
        expect.objectContaining(unknown),
      );
      await expect(tasks.updateTaskChecked({ ...as, task, note: 'x' })).rejects.toMatchObject(
        unknown,
      );
      expect(() => tasks.sendMessage({ ...as, task, body: 'x' })).toThrow(
        expect.objectContaining(unknown),
      );
      expect(activity()).toEqual(before);
      expect(denials()).toEqual([
        { reason: 'unknown_task', action: 'update_task' },
        { reason: 'unknown_task', action: 'update_task' },
        { reason: 'unknown_task', action: 'send_message' },
      ]);
    });

    it.each([
      ['its private values', PRIVATE],
      ['a token', TOKEN],
    ])('for text holding %s', async (_what, secret) => {
      const { mine, as, activity, before } = setUp();
      const task = mine.id;
      const result = { text: secret, links: [] };
      expectBusError(() => tasks.updateTask({ ...as, task, note: secret }), 'secret_in_text');
      expectBusError(
        () => tasks.updateTask({ ...as, task, state: 'completed', result }),
        'secret_in_text',
      );
      for (const update of [{ note: secret }, { state: 'completed' as const, result }]) {
        await expect(tasks.updateTaskChecked({ ...as, task, ...update })).rejects.toMatchObject({
          code: 'secret_in_text',
        });
      }
      expectBusError(() => tasks.sendMessage({ ...as, task, body: secret }), 'secret_in_text');
      expect(activity()).toEqual(before);
      expect(denials()).toEqual([
        ...Array.from({ length: 4 }, () => ({ reason: 'secret_in_text', action: 'update_task' })),
        { reason: 'secret_in_text', action: 'send_message' },
      ]);
      expect(records.getTask(task)).toMatchObject({ state: 'working', result: null });
    });

    it.each([
      ['its private values', PRIVATE],
      ['a token', TOKEN],
    ])('for a review text holding %s', async (_what, secret) => {
      const { mine, as, activity, before } = setUp();
      store.db.prepare('UPDATE tasks SET auto_approved = 1 WHERE id = ?').run(mine.id);
      const post = vi.fn();
      tasks.setPostReview(post);
      const review = { ...as, task: mine.id, state: 'completed' as const };
      await expect(
        tasks.updateTaskChecked({ ...review, result: { text: secret, links: [] } }),
      ).rejects.toMatchObject({ code: 'secret_in_text' });
      await expect(
        tasks.updateTaskChecked({ ...review, note: secret, result: { text: 'Fine', links: [] } }),
      ).rejects.toMatchObject({ code: 'secret_in_text' });
      expect(post).not.toHaveBeenCalled();
      expect(activity()).toEqual(before);
      expect(denials()).toHaveLength(2);
    });

    it('for an over-long text or a bad result', async () => {
      const { mine, as, activity, before } = setUp();
      const task = mine.id;
      const long = 'x'.repeat(TASK_LIMITS.textMax + 1);
      const badResult = { text: 'Done', links: ['not a link'] };
      expectBusError(() => tasks.updateTask({ ...as, task, note: long }), 'too_long');
      expectBusError(() => tasks.sendMessage({ ...as, task, body: long }), 'too_long');
      expectBusError(
        () => tasks.updateTask({ ...as, task, state: 'completed', result: badResult }),
        'bad_result',
      );
      store.db.prepare('UPDATE tasks SET auto_approved = 1 WHERE id = ?').run(task);
      const post = vi.fn();
      tasks.setPostReview(post);
      const review = { ...as, task, state: 'completed' as const };
      await expect(
        tasks.updateTaskChecked({ ...review, note: long, result: { text: 'Fine', links: [] } }),
      ).rejects.toMatchObject({ code: 'too_long' });
      await expect(
        tasks.updateTaskChecked({
          ...review,
          result: { text: 'Fine', links: ['https://example.com/x'] },
        }),
      ).rejects.toMatchObject({ code: 'bad_result' });
      expect(post).not.toHaveBeenCalled();
      expect(activity()).toEqual(before);
      expect(denials()).toHaveLength(5);
    });

    it('while its accepted calls still count', () => {
      const { mine, as, activity, before } = setUp();
      tasks.updateTask({ ...as, task: mine.id, note: 'Reading' });
      const noted = activity();
      expect(noted.seen).not.toBe(before.seen);
      expect(noted.used).toBeGreaterThan(before.used);
      now = new Date(now.getTime() + 60_000);
      tasks.sendMessage({ ...as, task: mine.id, body: 'Done soon' });
      expect(activity().seen).not.toBe(noted.seen);
    });

    it("while any other session's refused call still counts", () => {
      const { hidden } = setUp();
      const other = agent('claude', 'elsewhere');
      const as = { platform: other.platform, session: other.id, key: other.key };
      const before = store.getSession(other.id)?.lastSeenAt;
      now = new Date(now.getTime() + 60_000);
      expectBusError(() => tasks.updateTask({ ...as, task: hidden.id, note: 'x' }), 'unknown_task');
      expect(store.getSession(other.id)?.lastSeenAt).not.toBe(before);
    });
  });

  it("a worker's notify_human reaches its session thread", () => {
    const w = worker();
    const { route } = service.notify({
      platform: 'claude',
      session: w.id,
      key: w.key,
      urgency: 'normal',
      text: 'Reading src/broker',
    });
    expect(route).toBe('thread');
    expect(denials()).toEqual([]);
    const posted = store.db
      .prepare('SELECT COUNT(*) AS n FROM outbox WHERE session_id = ? AND text LIKE ?')
      .get(w.id, '%Reading src/broker%') as { n: number };
    expect(posted.n).toBe(1);
  });

  it('a worker may ask but not wait on its question', () => {
    const w = worker();
    service.setWorkerHibernate(() => true);
    const asked = service.ask({
      platform: 'claude',
      session: w.id,
      key: w.key,
      question: 'Which file?',
      defaultAnswer: 'Start with service.ts',
    });
    expectBusError(
      () => service.requireQuestion('claude', w.id, asked.id, w.key),
      'worker_refused',
    );
    expect(denials()).toEqual([{ reason: 'worker_refused', action: 'wait_for_reply' }]);
  });

  it("a worker's ask_human with no run to hibernate is refused", () => {
    const w = worker();
    const ask = () =>
      service.ask({
        platform: 'claude',
        session: w.id,
        key: w.key,
        question: 'Which file?',
        defaultAnswer: 'Start with service.ts',
      });
    expectBusError(ask, 'worker_refused');
    service.setWorkerHibernate(() => false);
    expectBusError(ask, 'worker_refused');
    expect(store.openQuestions(w.id)).toEqual([]);
    expect(denials()).toEqual([
      { reason: 'worker_refused', action: 'ask_human' },
      { reason: 'worker_refused', action: 'ask_human' },
    ]);
  });

  it('revokeKey makes the next call fail as an unknown key', () => {
    const w = worker();
    tasks.listTasks({ platform: 'claude', session: w.id, key: w.key });
    service.revokeKey(w.id);
    expect(store.sessionKeyHash(w.id)).toBeUndefined();
    expectBusError(
      () => tasks.listTasks({ platform: 'claude', session: w.id, key: w.key }),
      'bad_key',
    );
    expectBusError(
      () =>
        service.notify({
          platform: 'claude',
          session: w.id,
          key: w.key,
          urgency: 'normal',
          text: 'Still here',
        }),
      'bad_key',
    );
    const revoked = store.db
      .prepare(
        "SELECT COUNT(*) AS n FROM events WHERE kind = 'session.key_revoked' AND session_id = ?",
      )
      .get(w.id) as { n: number };
    expect(revoked.n).toBe(1);
  });
});

describe('worker tool policy over MCP', () => {
  let http: RunningHttpServer;
  let notifier: Notifier;

  beforeEach(async () => {
    notifier = new Notifier();
    http = await startMcpServer({ store, service, notifier, tasks, holdMs: 50 });
  });

  afterEach(async () => {
    await http.close();
  });

  const connect = (platform: Platform) => connectMcp(http.port, platform);

  /** Valid arguments for every tool outside WORKER_TOOLS, beyond session and key. */
  const REFUSED: Record<string, Record<string, unknown>> = {
    register: { purpose: 'A second identity' },
    list_agents: {},
    list_quota: {},
    list_task_usage: {},
    orchestrator_lock: { action: 'take' },
    queue_work: {
      request_id: 'req-worker',
      title: 'Nope',
      brief: 'No.',
      project: 'agent-bus',
      routes: [{ platform: 'codex' }],
    },
    update_work: { id: 'w-000000', action: 'hold' },
    list_work: {},
    report_usage: { windows: [{ label: '5-hour limit', percent_used: 10 }] },
    create_task: {
      title: 'Write code',
      brief: 'Edit the repo.',
      to_platform: 'codex',
      to_project: 'agent-bus',
    },
    create_tasks: {
      tasks: [
        { title: 'Write code', brief: 'Edit.', to_platform: 'codex', to_project: 'agent-bus' },
      ],
    },
    claim_task: { task: 't-000000' },
    claim_lease: {},
    release_lease: {},
    wait_for_reply: {},
  };

  it('covers every tool the broker serves outside WORKER_TOOLS', async () => {
    const client = await connect('claude');
    const { tools } = await client.listTools();
    const outside = tools.map((tool) => tool.name).filter((name) => !WORKER_TOOLS.has(name));
    expect(outside.sort()).toEqual(Object.keys(REFUSED).sort());
    await client.close();
  });

  it.each(Object.entries(REFUSED))('a worker session is refused %s', async (tool, args) => {
    const codex = agent('codex');
    const task = poolTask(codex);
    const w = worker(task.id);
    holdFor(task, w);
    const before = store.getSession(w.id);
    const client = await connect('claude');
    const result = await client.callTool({
      name: tool,
      arguments: {
        ...args,
        ...(tool === 'claim_task' ? { task: task.id } : {}),
        session: w.id,
        key: w.key,
      },
    });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain('read-only worker');
    expect(denials()).toEqual([{ reason: 'worker_refused', action: tool }]);
    // Nothing changed: no new task, key or lease, and the session is as it was.
    expect(store.sessionKeyHash(w.id)).toBe(hashSessionKey(w.key));
    expect(store.getSession(w.id)?.purpose).toBe(before?.purpose);
    expect(records.getTask(task.id)?.holder).toBe(w.id);
    const counts = store.db
      .prepare(
        "SELECT (SELECT COUNT(*) FROM tasks) AS tasks, (SELECT COUNT(*) FROM events WHERE kind = 'session.key_issued') AS keys",
      )
      .get() as { tasks: number; keys: number };
    expect(counts).toEqual({ tasks: 1, keys: 2 });
    await client.close();
  });

  it("a desktop session's tools are unchanged", async () => {
    const codex = agent('codex');
    const claude = agent('claude');
    const client = await connect('claude');
    const created = await client.callTool({
      name: 'create_task',
      arguments: {
        session: claude.id,
        key: claude.key,
        title: 'Review',
        brief: 'Review the PR.',
        to_session: codex.id,
      },
    });
    expect(created.isError).toBeFalsy();
    const task = poolTask(codex);
    const claimed = await client.callTool({
      name: 'claim_task',
      arguments: { session: claude.id, key: claude.key, task: task.id },
    });
    expect(claimed.isError).toBeFalsy();
    const waited = await client.callTool({
      name: 'wait_for_reply',
      arguments: { session: claude.id, key: claude.key, timeout_seconds: 1 },
    });
    expect(waited.isError).toBeFalsy();
    expect(denials()).toEqual([]);
    await client.close();
  });

  // #177 Task 6 (D-P): a worker never holds a call; it hibernates instead.
  describe('hibernation', () => {
    let hibernated: [string, string][];

    beforeEach(() => {
      hibernated = [];
      service.setWorkerHibernate((id, trigger) => {
        hibernated.push([id, trigger]);
        return true;
      });
    });

    const ASK = { question: 'Which file first?', default_action: 'Start with service.ts' };

    it("a worker's ask_human creates the question and returns WORKER_HIBERNATE_TEXT at once", async () => {
      const w = worker();
      const client = await connect('claude');
      const result = await client.callTool({
        name: 'ask_human',
        arguments: { ...ASK, session: w.id, key: w.key },
      });
      expect(result.isError).toBeFalsy();
      expect(text(result)).toBe(WORKER_HIBERNATE_TEXT);
      expect(notifier.waiting(w.id)).toBe(0);
      expect(store.openQuestions(w.id)).toHaveLength(1);
      expect(hibernated).toEqual([[w.id, 'question']]);
      await client.close();
    });

    it('a second ask_human in the same turn returns at once', async () => {
      const w = worker();
      const client = await connect('claude');
      for (let i = 0; i < 2; i++) {
        const result = await client.callTool({
          name: 'ask_human',
          arguments: { ...ASK, session: w.id, key: w.key },
        });
        expect(text(result)).toBe(WORKER_HIBERNATE_TEXT);
        expect(notifier.waiting(w.id)).toBe(0);
      }
      expect(store.openQuestions(w.id)).toHaveLength(2);
      await client.close();
    });

    it("a worker's update_task input-required returns the same text and hibernates", async () => {
      const task = poolTask(agent('codex'));
      const w = worker(task.id);
      holdFor(task, w);
      const client = await connect('claude');
      const result = await client.callTool({
        name: 'update_task',
        arguments: {
          session: w.id,
          key: w.key,
          task: task.id,
          state: 'input-required',
          note: 'Which repo?',
        },
      });
      expect(text(result)).toBe(WORKER_HIBERNATE_TEXT);
      expect(records.getTask(task.id)?.state).toBe('input-required');
      expect(hibernated).toEqual([[w.id, 'input_required']]);
      await client.close();
    });

    it("a worker's wait_for_reply is refused with it", async () => {
      const w = worker();
      const client = await connect('claude');
      const result = await client.callTool({
        name: 'wait_for_reply',
        arguments: { session: w.id, key: w.key },
      });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(WORKER_HIBERNATE_TEXT);
      expect(notifier.waiting(w.id)).toBe(0);
      await client.close();
    });

    it("wait_for_reply on a worker's session with a wrong key or another platform's token doesn't hibernate", async () => {
      const w = worker();
      for (const [platform, key] of [
        ['claude', 'abk_wrong'],
        ['codex', w.key],
      ] as const) {
        const client = await connect(platform);
        const result = await client.callTool({
          name: 'wait_for_reply',
          arguments: { session: w.id, key },
        });
        expect(result.isError).toBe(true);
        expect(text(result)).not.toContain(WORKER_HIBERNATE_TEXT);
        await client.close();
      }
    });

    it("a desktop session's ask_human still holds", async () => {
      const claude = agent('claude');
      const client = await connect('claude');
      const result = await client.callTool({
        name: 'ask_human',
        arguments: { ...ASK, session: claude.id, key: claude.key },
      });
      expect(text(result)).toMatch(/^No answer yet/);
      expect(hibernated).toEqual([]);
      await client.close();
    });
  });
});
