import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BusService } from '../../src/broker/service.ts';
import { MIGRATIONS, SCHEMA_VERSION, Store } from '../../src/broker/store.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import {
  WorkQueueError,
  type WorkItemDecision,
  type WorkItemView,
} from '../../src/broker/work-queue.ts';
import {
  createWorkQueue,
  createWorkTaskGateway,
  SqliteWorkQueueStore,
} from '../../src/broker/work-queue-store.ts';
import { connectMcp, startMcpServer, textOf } from './mcp-harness.ts';

const AT = '2026-12-27T12:00:00.000Z';
const SECRET = 'abk_' + 's'.repeat(24);
const DECISION: WorkItemDecision = {
  at: AT,
  selectedPlatform: 'codex',
  reasonCode: 'waiting_quota',
  reason: 'Shadow choice.',
  scores: [{ platform: 'codex', balance: 42, reason: null }],
};
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});
function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'agent-bus-wq-'));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function buildV24Db(file: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    for (const m of MIGRATIONS.slice(0, 24)) db.exec(m);
    db.exec(`PRAGMA user_version = 24;
      INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
        VALUES ('claude/app/0001', 'claude', 'app', 'proj-app', '${AT}', '${AT}');
      INSERT INTO tasks (id, context_id, created_by, title, brief, target_platform, target_project,
        approval_expires_at, created_at, updated_at)
        VALUES ('t-100001', 't-100001', 'claude/app/0001', 'Old', 'Brief', 'codex', 'app',
          '2026-12-27T20:00:00.000Z', '${AT}', '${AT}');
      UPDATE orchestrator_lock SET epoch = 2, needs_click = 0 WHERE singleton = 1;`);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}
type Cred = { session: string; key: string };
const qArgs = (s: Cred, extra: Record<string, unknown> = {}) => ({
  ...s,
  request_id: 'req-1',
  title: 'Queue item',
  brief: 'TOP-SECRET-BRIEF',
  project: 'agent-bus',
  routes: [{ platform: 'codex', model: 'gpt-5', effort: 'medium' }],
  ...extra,
});
const call = (c: Client, name: string, args: Record<string, unknown>) =>
  c.callTool({ name, arguments: args });
const itemOf = (res: Awaited<ReturnType<Client['callTool']>>) =>
  (res.structuredContent as { item: WorkItemView }).item;
const itemsOf = (res: Awaited<ReturnType<Client['callTool']>>) =>
  (res.structuredContent as { items: WorkItemView[] }).items;

async function setupMcp() {
  const dbFile = path.join(tempDir(), 'bus.db');
  const now = () => new Date(AT);
  const store = new Store(dbFile, { now });
  const service = new BusService(store, { kick: () => undefined }, now);
  const taskStore = new TaskStore(store, now);
  const moved = vi.fn();
  const wake = vi.fn();
  const wq = createWorkQueue(
    store,
    service.orchestrator,
    createWorkTaskGateway(store, taskStore, { moved }, wake),
    now,
  );
  const http = await startMcpServer({ store, service, workQueue: wq });
  const clients: Client[] = [];
  cleanup.push(async () => {
    for (const c of clients) await c.close();
    await http.close();
    store.close();
  });
  const connect = async (p: 'claude' | 'codex' | 'copilot') => {
    const c = await connectMcp(http.port, p);
    clients.push(c);
    return c;
  };
  const register = async (c: Client) =>
    (await call(c, 'register', { purpose: 'Queue', project: 'agent-bus' }))
      .structuredContent as Cred;
  const take = async (c: Client, s: Cred) =>
    (
      (await call(c, 'orchestrator_lock', { ...s, action: 'take' })).structuredContent as {
        epoch: number;
      }
    ).epoch;
  const newTask = (creator: string, targetSession?: string) =>
    taskStore.insertTask({
      createdBy: creator,
      title: 'Linked task',
      brief: 'Do work.',
      targetSession: targetSession ?? null,
      targetPlatform: 'codex',
      targetProject: 'agent-bus',
      approvalExpiresAt: new Date('2026-12-27T20:00:00.000Z'),
    });
  return { dbFile, store, service, taskStore, wq, moved, wake, connect, register, take, newTask };
}

describe('schema v25 and SqliteWorkQueueStore', () => {
  it('migrates v24 to v25, preserves rows, and enforces SQL constraints and audit privacy', () => {
    const file = path.join(tempDir(), 'bus.db');
    buildV24Db(file);
    const store = new Store(file);
    cleanup.push(() => store.close());
    expect(SCHEMA_VERSION).toBe(26);
    expect(store.schemaVersion).toBe(26);
    expect(store.getSession('claude/app/0001')).toBeDefined();
    expect(store.db.prepare('SELECT id FROM tasks').all()).toEqual([{ id: 't-100001' }]);
    expect(store.db.prepare('SELECT epoch FROM orchestrator_lock').get()).toEqual({ epoch: 2 });

    const sql = (vals: string) => () => store.db.exec(`INSERT INTO work_items VALUES (${vals})`);
    const row = (id: string, req: string, by: string, pri: number, pr: string) =>
      `'${id}','${req}','${by}',1,'Title-X','SecretBrief-X','app','workspace_edit','bug-fix','hard','o/r#1','{"window":"5-hour","percent":10}','[{"platform":"codex"}]',${pri},'[]',${pr},'queued','Wait','waiting_quota',0,NULL,'${AT}','${AT}'`;
    expect(sql(row('w-bad1', 'r1', 'claude/app/0001', 4, 'NULL,NULL'))).toThrow(/CHECK/);
    expect(sql(row('w-bad2', 'r2', 'claude/app/0001', 1, "'o/r',NULL"))).toThrow(/CHECK/);
    expect(sql(row('w-bad3', 'r3', 'missing/app/0000', 1, 'NULL,NULL'))).toThrow(/FOREIGN KEY/);
    expect(sql(row('w-ok', 'r-ok', 'claude/app/0001', 1, "'o/r',1"))).not.toThrow();
    expect(() =>
      store.db.exec(
        `INSERT INTO work_item_tasks VALUES ('w-ok','t-missing','codex',NULL,NULL,NULL,'${AT}')`,
      ),
    ).toThrow(/FOREIGN KEY/);

    const adapter = new SqliteWorkQueueStore(store);
    const saved = adapter.getById('w-ok');
    expect(saved).toMatchObject({
      id: 'w-ok',
      requestId: 'r-ok',
      pr: { repo: 'o/r', number: 1 },
      work: { workType: 'bug-fix', workTier: 'hard', issueRef: 'o/r#1' },
    });
    const base = saved as NonNullable<typeof saved>;
    expect(() => adapter.insert({ ...base, id: 'w-dup' })).toThrow(WorkQueueError);
    expect(() => adapter.update({ ...base, requestId: 'mutated' })).toThrow(WorkQueueError);
    expect(() =>
      adapter.transaction(() => {
        adapter.update({ ...base, title: 'Rolled' });
        throw new Error('rollback');
      }),
    ).toThrow('rollback');
    expect(adapter.getById('w-ok')?.title).toBe('Title-X');
    const link = {
      workItemId: 'w-ok',
      taskId: 't-100001',
      platform: 'codex' as const,
      model: 'gpt-5',
      effort: 'low',
      scores: [{ platform: 'codex' as const, balance: 50, reason: null }],
      createdAt: AT,
    };
    adapter.addTaskLink(link);
    expect(() => adapter.addTaskLink({ ...link, model: null, scores: null })).toThrow(
      WorkQueueError,
    );
    expect(adapter.listTasks('w-ok')).toHaveLength(1);
  });

  it('deduplicates request_id across connections, persists across reopen, and omits text in audit', async () => {
    const env = await setupMcp();
    const claude = await env.connect('claude');
    const a = await env.register(claude);
    const epoch = await env.take(claude, a);
    const firstItem = itemOf(await call(claude, 'queue_work', qArgs(a, { epoch })));
    const second = new Store(env.dbFile, { now: () => new Date(AT) });
    cleanup.push(() => second.close());
    const wq2 = createWorkQueue(
      second,
      env.service.orchestrator,
      createWorkTaskGateway(second, new TaskStore(second, () => new Date(AT))),
      () => new Date(AT),
    );
    const dup = wq2.queueWork(
      { session: a.session, epoch },
      {
        requestId: 'req-1',
        title: 'Other',
        brief: 'Other',
        project: 'agent-bus',
        routes: [{ platform: 'codex' }],
      },
    );
    expect(dup.id).toBe(firstItem.id);
    expect(second.db.prepare('SELECT COUNT(*) AS n FROM work_items').get()).toEqual({ n: 1 });
    const events = JSON.stringify(
      env.store.db.prepare("SELECT data FROM events WHERE kind LIKE 'work_item.%'").all(),
    );
    expect(events).not.toContain('TOP-SECRET-BRIEF');
    expect(events).not.toContain('Queue item');
  });
});

describe('work-queue MCP wiring', () => {
  it('enforces auth, live lock holder and epoch gating, secrets, and option mismatches', async () => {
    const env = await setupMcp();
    const [claude, codex] = [await env.connect('claude'), await env.connect('codex')];
    const [a, b] = [await env.register(claude), await env.register(codex)];
    expect((await call(claude, 'list_work', { session: a.session })).isError).toBe(true);
    expect((await call(claude, 'queue_work', qArgs(a))).isError).toBe(true);
    const epoch = await env.take(claude, a);
    expect((await call(codex, 'queue_work', qArgs(b))).isError).toBe(true);
    expect((await call(claude, 'queue_work', qArgs(a, { epoch: epoch + 5 }))).isError).toBe(true);
    const sec = await call(
      claude,
      'queue_work',
      qArgs(a, { request_id: 'sec', brief: `x ${SECRET}` }),
    );
    expect(sec.isError).toBe(true);
    expect(textOf(sec)).toContain('secret_in_text');
    expect(textOf(sec)).not.toContain(SECRET);
    expect(env.store.db.prepare('SELECT COUNT(*) AS n FROM work_items').get()).toEqual({ n: 0 });
    const item = itemOf(await call(claude, 'queue_work', qArgs(a, { epoch })));
    expect(itemOf(await call(claude, 'queue_work', qArgs(a, { title: 'Other' })))).toMatchObject({
      id: item.id,
      title: 'Queue item',
    });
    expect((await call(codex, 'update_work', { ...b, id: item.id, action: 'hold' })).isError).toBe(
      true,
    );
    expect(
      (await call(claude, 'update_work', { ...a, id: item.id, action: 'hold', priority: 1 }))
        .isError,
    ).toBe(true);
    expect(
      (
        await call(claude, 'update_work', {
          ...a,
          id: item.id,
          action: 'update',
          reason_code: 'own_platform',
        })
      ).isError,
    ).toBe(true);
    const otherList = await call(codex, 'list_work', b);
    expect(itemsOf(otherList)).toHaveLength(1);
    expect('brief' in (itemsOf(otherList)[0] ?? {})).toBe(false);
    expect(textOf(otherList)).not.toContain('TOP-SECRET-BRIEF');
  });

  it('omits top-level model/effort on queue_work schema and renders lastDecision in text', async () => {
    const env = await setupMcp();
    const claude = await env.connect('claude');
    const a = await env.register(claude);
    await env.take(claude, a);

    const { tools } = await claude.listTools();
    const queueTool = tools.find((t) => t.name === 'queue_work');
    const props = queueTool?.inputSchema.properties as Record<string, unknown> | undefined;
    expect(props).toBeDefined();
    expect(props).not.toHaveProperty('model');
    expect(props).not.toHaveProperty('effort');
    for (const key of ['mode', 'work_type', 'tier', 'issue', 'estimate']) {
      expect(props).toHaveProperty(key);
    }
    const routeProps = (props?.routes as { items?: { properties?: Record<string, unknown> } })
      ?.items?.properties;
    expect(routeProps).toHaveProperty('model');
    expect(routeProps).toHaveProperty('effort');

    const queued = await call(
      claude,
      'queue_work',
      qArgs(a, {
        mode: 'read_only',
        work_type: 'bug-fix',
        tier: 'standard',
        issue: 'nickmagruder/agent-bus#407',
        estimate: { window: '5-hour', percent: 5 },
      }),
    );
    const item = itemOf(queued);
    expect(textOf(queued)).not.toContain('lastDecision:');

    env.wq.recordDecision(item.id, DECISION);
    const listed = await call(claude, 'list_work', a);
    expect(textOf(listed)).toContain(
      `lastDecision: waiting_quota (selected codex at ${AT}): Shadow choice. [codex=42]`,
    );
  });

  it('lists the open items, without their text, to the session that takes the lock', async () => {
    const env = await setupMcp();
    const [claude, copilot] = [await env.connect('claude'), await env.connect('copilot')];
    const [a, c] = [await env.register(claude), await env.register(copilot)];
    const epoch = await env.take(claude, a);
    const item = itemOf(await call(claude, 'queue_work', qArgs(a)));
    const busy = await call(copilot, 'orchestrator_lock', { ...c, action: 'take' });
    expect(busy.structuredContent).toMatchObject({ status: 'busy', open_items: [] });
    await call(claude, 'orchestrator_lock', { ...a, action: 'release', epoch });
    const taken = await call(copilot, 'orchestrator_lock', { ...c, action: 'take' });
    expect(taken.structuredContent).toMatchObject({
      open_items: [{ id: item.id, state: 'queued', project: 'agent-bus', task: null }],
    });
    expect(textOf(taken)).toContain(`${item.id} queued agent-bus no task`);
    expect(textOf(taken)).not.toContain('TOP-SECRET-BRIEF');
  });

  it('exercises dependencies, release withdrawal/race, outcomes, and handover in every state', async () => {
    const env = await setupMcp();
    const [claude, codex, copilot] = [
      await env.connect('claude'),
      await env.connect('codex'),
      await env.connect('copilot'),
    ];
    const [a, b, c] = [
      await env.register(claude),
      await env.register(codex),
      await env.register(copilot),
    ];
    const epoch1 = await env.take(claude, a);
    const add = async (req: string, extra: Record<string, unknown> = {}) =>
      itemOf(await call(claude, 'queue_work', qArgs(a, { request_id: req, ...extra })));
    const upd = (cl: Client, s: Cred, args: Record<string, unknown>) =>
      call(cl, 'update_work', { ...s, ...args });

    const q = await add('q');
    const dep = await add('dep', { depends_on: [q.id] });
    expect(
      (await upd(claude, a, { id: q.id, action: 'update', depends_on: [dep.id] })).isError,
    ).toBe(true);

    // Release of held item withdraws pending task atomically.
    const d = await add('d');
    const td = env.newTask(a.session, b.session);
    env.wq.dispatchTask(d.id, { taskId: td.id, platform: 'codex' });
    env.wq.recordTaskOutcome(d.id, 'unclaimed');
    expect(itemOf(await upd(claude, a, { id: d.id, action: 'release' }))).toMatchObject({
      state: 'queued',
      reasonCode: 'released_by_orchestrator',
    });
    expect(env.taskStore.getTask(td.id)).toMatchObject({ approval: 'canceled', state: 'canceled' });
    expect(env.moved).toHaveBeenCalledOnce();

    // Release of held item with claimed task refuses and moves item to dispatched.
    const td2 = env.newTask(a.session, b.session);
    env.taskStore.decideApproval(td2.id, 'approved', ACTOR.nick);
    env.wq.dispatchTask(d.id, { taskId: td2.id, platform: 'codex' });
    env.wq.recordTaskOutcome(d.id, 'unclaimed');
    env.taskStore.moveTask(td2.id, {
      from: 'submitted',
      to: 'working',
      by: b.session,
      holder: b.session,
    });
    const race = await upd(claude, a, { id: d.id, action: 'release' });
    expect(race.isError).toBe(true);
    expect(textOf(race)).toContain('task_claimed');
    expect(env.wq.listWork({ session: a.session }).find((i) => i.id === d.id)?.state).toBe(
      'dispatched',
    );

    // Approved unclaimed task withdrawal adds canceled notice and wakes target.
    const u = await add('u');
    const tu = env.newTask(a.session, b.session);
    env.taskStore.decideApproval(tu.id, 'approved', ACTOR.nick);
    env.wq.dispatchTask(u.id, { taskId: tu.id, platform: 'codex' });
    env.wq.recordTaskOutcome(u.id, 'unclaimed');
    await upd(claude, a, { id: u.id, action: 'release' });
    expect(env.taskStore.getTask(tu.id)?.state).toBe('canceled');
    await new Promise((res) => setImmediate(res));
    expect(env.wake).toHaveBeenCalledWith(b.session);

    // Remaining states for handover.
    const r = await add('r');
    env.wq.recordDecision(r.id, DECISION);
    await upd(claude, a, { id: r.id, action: 'mark_outside' });
    await upd(claude, a, { id: r.id, action: 'report_outside_done' });
    const h = await add('h');
    expect(
      itemOf(await upd(claude, a, { id: h.id, action: 'hold', reason_code: 'own_platform' })),
    ).toMatchObject({
      state: 'held',
      reasonCode: 'own_platform',
    });
    const acc = await add('acc');
    env.wq.recordDecision(acc.id, DECISION);
    await upd(claude, a, { id: acc.id, action: 'mark_outside' });
    await upd(claude, a, { id: acc.id, action: 'report_outside_done' });
    await upd(claude, a, { id: acc.id, action: 'accept' });
    const can = await add('can');
    await upd(claude, a, { id: can.id, action: 'cancel' });

    // Handover to new lock holder.
    await call(claude, 'orchestrator_lock', { ...a, action: 'release', epoch: epoch1 });
    const epoch2 = await env.take(copilot, c);
    expect(epoch2).toBe(2);
    for (const it of itemsOf(await call(claude, 'list_work', a))) expect('brief' in it).toBe(false);
    expect((await upd(claude, a, { id: q.id, action: 'hold' })).isError).toBe(true);
    const byId = new Map(itemsOf(await call(copilot, 'list_work', c)).map((i) => [i.id, i]));
    for (const id of [q.id, d.id, r.id, h.id]) expect(byId.get(id)?.brief).toBe('TOP-SECRET-BRIEF');
    for (const id of [acc.id, can.id]) expect('brief' in (byId.get(id) ?? {})).toBe(false);
    expect(itemOf(await upd(copilot, c, { id: q.id, action: 'release' }))).toMatchObject({
      createdBy: c.session,
      lockEpoch: epoch2,
      state: 'queued',
    });
    expect(itemOf(await upd(copilot, c, { id: d.id, action: 'release' }))).toMatchObject({
      createdBy: c.session,
      lockEpoch: epoch2,
      state: 'dispatched',
    });
    expect(itemOf(await upd(copilot, c, { id: r.id, action: 'accept' })).state).toBe('accepted');
    expect(itemOf(await upd(copilot, c, { id: h.id, action: 'release' })).state).toBe('queued');
    env.taskStore.moveTask(td2.id, {
      from: 'working',
      to: 'failed',
      by: b.session,
      expectedHolder: b.session,
      statusMessage: 'done',
    });
    expect(env.wq.recordTaskOutcome(d.id, 'requeue').state).toBe('queued');
  });
});
