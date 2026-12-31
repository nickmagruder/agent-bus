import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { MIGRATIONS, SCHEMA_VERSION, Store } from '../../src/broker/store.ts';
import { TaskAttempts } from '../../src/broker/task-attempts.ts';
import { TaskStore } from '../../src/broker/task-store.ts';
import type { TaskState } from '../../src/shared/task-states.ts';

const open: Store[] = [];
function memoryStore(now?: () => Date): Store {
  const store = new Store(':memory:', now ? { now } : {});
  open.push(store);
  return store;
}

afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

/**
 * A database file at an old schema version, built in one transaction. Run
 * statement by statement, each CREATE is its own transaction with its own
 * journal file and sync: 120-490 ms per file on Windows, and several
 * seconds under a loaded full run, past the test timeout.
 */
function oldDatabase(file: string, version: number, seed: string): void {
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    for (const migration of MIGRATIONS.slice(0, version)) db.exec(migration);
    db.exec(`PRAGMA user_version = ${version}`);
    db.exec(seed);
    db.exec('COMMIT');
  } finally {
    // Closing with the transaction open rolls it back and frees the file,
    // so a failing statement surfaces instead of a locked-file error.
    db.close();
  }
}

/** SQL for one session and its approved v20 tasks, held by it unless submitted. */
function seedTasks(tasks: [id: string, state: TaskState][]): string {
  const at = '2026-12-22T09:00:00.000Z';
  return [
    `INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
     VALUES ('codex/x/0001', 'codex', 'x', 'proj-x', '${at}', '${at}');`,
    ...tasks.map(
      ([id, state]) =>
        `INSERT INTO tasks (id, context_id, created_by, title, brief, target_platform,
           target_project, holder, state, approval, approval_expires_at, created_at, updated_at)
         VALUES ('${id}', '${id}', 'codex/x/0001', 'Old', 'Brief', 'codex', 'x',
           ${state === 'submitted' ? 'NULL' : "'codex/x/0001'"}, '${state}', 'approved',
           '${at}', '${at}', '${at}');`,
    ),
  ].join('\n');
}

/** A session, a task and one `starting` worker run, written straight to the v15 tables. */
function seedWorkerRun(store: Store): { session: string; task: string; run: string } {
  const at = '2026-12-12T10:00:00.000Z';
  store.db
    .prepare(
      `INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
       VALUES ('claude/x/0001', 'claude', 'x', 'proj-x', ?, ?)`,
    )
    .run(at, at);
  store.db
    .prepare(
      `INSERT INTO tasks (id, context_id, created_by, title, brief, target_platform, target_project,
                          approval_expires_at, created_at, updated_at)
       VALUES ('t-000001', 't-000001', 'claude/x/0001', 'T', 'B', 'claude', 'x', ?, ?, ?)`,
    )
    .run(at, at, at);
  store.db
    .prepare(
      `INSERT INTO worker_runs (id, task_id, session_id, platform, mode, repo_root, state, started_at)
       VALUES ('w-1', 't-000001', 'claude/x/0001', 'claude', 'read_only', 'C:\\repos\\example',
               'starting', ?)`,
    )
    .run(at);
  return { session: 'claude/x/0001', task: 't-000001', run: 'w-1' };
}

describe('Store migrations', () => {
  it('creates the schema at the current version', () => {
    expect(memoryStore().schemaVersion).toBe(SCHEMA_VERSION);
  });

  it('creates sessions as desktop and unverified by default, and verifies them on request', () => {
    const store = memoryStore();
    const base = {
      platform: 'copilot' as const,
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'agents',
    };
    expect(store.insertSession({ ...base, id: 'copilot/x/0001' })).toMatchObject({
      surface: 'desktop',
      hookVerified: false,
    });
    store.markHookVerified('copilot/x/0001');
    expect(store.getSession('copilot/x/0001')).toMatchObject({
      surface: 'desktop',
      hookVerified: true,
    });
    store.markHookVerified('copilot/x/0001', 'cli');
    expect(store.getSession('copilot/x/0001')).toMatchObject({
      surface: 'cli',
      hookVerified: true,
    });
    store.markHookVerified('copilot/x/0001');
    expect(store.getSession('copilot/x/0001')).toMatchObject({ surface: 'cli' });
    expect(
      store.insertSession({ ...base, id: 'copilot/x/0002', surface: 'worker', hookVerified: true }),
    ).toMatchObject({ surface: 'worker', hookVerified: true });
  });

  it('never relabels a worker session when a hook names a surface', () => {
    const store = memoryStore();
    store.insertSession({
      id: 'copilot/x/0009',
      platform: 'copilot',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'agents',
      surface: 'worker',
    });
    store.markHookVerified('copilot/x/0009', 'cli');
    expect(store.getSession('copilot/x/0009')).toMatchObject({
      surface: 'worker',
      hookVerified: true,
    });
  });

  it('refuses a surface or hook_verified value outside its CHECK', () => {
    const store = memoryStore();
    store.insertSession({
      id: 'copilot/x/0001',
      platform: 'copilot',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'agents',
    });
    expect(() =>
      store.db.prepare("UPDATE sessions SET surface = 'laptop' WHERE id = 'copilot/x/0001'").run(),
    ).toThrow();
    expect(() =>
      store.db.prepare("UPDATE sessions SET hook_verified = 2 WHERE id = 'copilot/x/0001'").run(),
    ).toThrow();
  });

  it('upgrades a v13 database: sessions become desktop, hook-made ones verified', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(
        file,
        13,
        `INSERT INTO sessions (id, platform, project, channel, app_session_id, created_at, last_seen_at)
         VALUES ('claude/x/0001', 'claude', 'x', 'proj-x', 'app-1', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z'),
                ('copilot/x/0001', 'copilot', 'x', 'proj-x', NULL, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z')`,
      );
      const store = new Store(file);
      expect(store.schemaVersion).toBe(SCHEMA_VERSION);
      expect(store.getSession('claude/x/0001')).toMatchObject({
        surface: 'desktop',
        hookVerified: true,
      });
      expect(store.getSession('copilot/x/0001')).toMatchObject({
        surface: 'desktop',
        hookVerified: false,
      });
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('upgrades legacy tasks with v15 and v17 defaults', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(
        file,
        14,
        `INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
         VALUES ('claude/x/0001', 'claude', 'x', 'proj-x', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z');
         INSERT INTO tasks (id, context_id, created_by, title, brief, target_platform, target_project,
                            approval_expires_at, created_at, updated_at)
         VALUES ('t-000001', 't-000001', 'claude/x/0001', 'T', 'B', 'codex', 'x',
                 '2026-12-01T18:00:00.000Z', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z')`,
      );
      const store = new Store(file);
      expect(store.schemaVersion).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(17);
      const task = new TaskStore(store).getTask('t-000001');
      expect(task).toMatchObject({
        id: 't-000001',
        mode: 'read_only',
        kind: 'general',
        review: null,
        autoApproved: false,
      });
      expect(task).not.toHaveProperty('model');
      expect(task).not.toHaveProperty('effort');
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM worker_runs').get()).toEqual({ n: 0 });
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v16 adds nullable tool_name, tool_summary and post_id to held_pings', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(
        file,
        15,
        `INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
         VALUES ('codex/x/0001', 'codex', 'x', 'proj-x', '2026-12-15T10:00:00.000Z', '2026-12-15T10:00:00.000Z');
         INSERT INTO held_pings (session_id, kind, text, created_at, due_at, state)
         VALUES ('codex/x/0001', 'permission', 'legacy ping', '2026-12-15T10:00:00.000Z', '2026-12-15T10:01:00.000Z', 'held')`,
      );
      const store = new Store(file);
      try {
        expect(store.schemaVersion).toBe(SCHEMA_VERSION);
        expect(SCHEMA_VERSION).toBe(28);
        const [legacy] = store.heldPings('codex/x/0001');
        expect(legacy).toMatchObject({
          toolName: null,
          toolSummary: null,
          toolCallId: null,
          toolInputHash: null,
          postId: null,
        });
        expect(() => store.setHeldPingPost(legacy?.id ?? -1, 999_999)).toThrow();
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v21 keeps old tasks, with no type, tier, issue or estimate', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(file, 20, seedTasks([['t-000001', 'completed']]));
      const store = new Store(file);
      try {
        expect(store.schemaVersion).toBe(SCHEMA_VERSION);
        expect(
          store.db
            .prepare('SELECT id, title, work_type, work_tier, issue_ref, estimate_json FROM tasks')
            .all(),
        ).toEqual([
          {
            id: 't-000001',
            title: 'Old',
            work_type: null,
            work_tier: null,
            issue_ref: null,
            estimate_json: null,
          },
        ]);
        expect(new TaskAttempts(store).since(new Date(0), 10)).toEqual([]);
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [26, 'unclaimed'],
    [27, 'pr-closed'],
  ])("v%i keeps the inbox as it was and takes the '%s' notice", async (version, added) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-inbox-'));
    try {
      const file = path.join(dir, 'bus.db');
      const at = '2026-12-29T12:00:00.000Z';
      const insert = (id: number, notice: string) =>
        `INSERT INTO task_inbox (id, session_id, task_id, kind, notice, created_at, delivered_at, delivered_via)
         VALUES (${id}, 'codex/x/0001', 't-000001', 'notice', '${notice}', '${at}', '${at}', 'hook');`;
      const seeded = seedTasks([['t-000001', 'completed']]) + insert(7, 'completed');
      oldDatabase(file, version - 1, seeded);
      const store = new Store(file);
      try {
        const rows = () => store.db.prepare('SELECT * FROM task_inbox ORDER BY id').all();
        const row = {
          session_id: 'codex/x/0001',
          task_id: 't-000001',
          kind: 'notice',
          message_id: null,
          created_at: at,
          delivered_at: at,
          delivered_via: 'hook',
        };
        expect(rows()).toEqual([{ ...row, id: 7, notice: 'completed' }]);
        store.db.exec(insert(8, added));
        expect(rows()).toHaveLength(2);
        expect(() => {
          store.db.exec(insert(9, 'other'));
        }).toThrow(/CHECK/);
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v23 starts unlocked and preserves existing sessions', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-lock-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(file, 22, seedTasks([]));
      const store = new Store(file);
      try {
        expect(store.getSession('codex/x/0001')?.project).toBe('x');
        expect(
          store.db.prepare('SELECT holder, epoch, needs_click FROM orchestrator_lock').all(),
        ).toEqual([{ holder: null, epoch: 0, needs_click: 0 }]);
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v22 keeps old sessions, each in its own project only (#301)', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(file, 21, seedTasks([['t-000001', 'submitted']]));
      const store = new Store(file);
      try {
        expect(store.schemaVersion).toBe(SCHEMA_VERSION);
        expect(store.getSession('codex/x/0001')).toMatchObject({
          project: 'x',
          crossProject: false,
        });
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v21 opens an attempt for each task held when it runs', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      const event = (at: string, from: string, to: string) =>
        `INSERT INTO events (at, kind, session_id, data) VALUES ('${at}', 'task.state',
           'codex/x/0001', '{"task":"t-000001","from":"${from}","to":"${to}"}');`;
      oldDatabase(
        file,
        20,
        seedTasks([
          ['t-000001', 'working'],
          ['t-000002', 'submitted'],
          ['t-000003', 'input-required'],
        ]) +
          event('2026-12-22T10:00:00.000Z', 'submitted', 'working') +
          event('2026-12-22T11:00:00.000Z', 'working', 'submitted') +
          event('2026-12-22T12:00:00.000Z', 'submitted', 'working'),
      );
      const store = new Store(file);
      try {
        const open = { sessionId: 'codex/x/0001', platform: 'codex', endedAt: null, outcome: null };
        const rows = new TaskAttempts(store).since(new Date(0), 10);
        expect(rows).toHaveLength(2);
        expect(rows).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              ...open,
              taskId: 't-000001',
              attempt: 2,
              startedAt: '2026-12-22T12:00:00.000Z',
            }),
            // No claim event survives: it counts as attempt 1 from the last update.
            expect.objectContaining({
              ...open,
              taskId: 't-000003',
              attempt: 1,
              startedAt: '2026-12-22T09:00:00.000Z',
            }),
          ]),
        );
        // The held task closes its backfilled attempt, and a new claim follows on from it.
        const tasks = new TaskStore(store);
        const holder = 'codex/x/0001';
        tasks.moveTask('t-000001', {
          from: 'working',
          to: 'submitted',
          by: holder,
          expectedHolder: holder,
        });
        tasks.moveTask('t-000001', { from: 'submitted', to: 'working', by: holder, holder });
        const after = new TaskAttempts(store)
          .since(new Date(0), 10)
          .filter((row) => row.taskId === 't-000001');
        expect(after.map((row) => [row.attempt, row.outcome])).toEqual([
          [3, null],
          [2, 'released'],
        ]);
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v18 keeps old questions, with no close reason, and refuses an unknown one', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      const at = '2026-12-21T10:00:00.000Z';
      oldDatabase(
        file,
        17,
        `INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
         VALUES ('claude/x/0001', 'claude', 'x', 'proj-x', '${at}', '${at}');
         INSERT INTO questions (id, session_id, text, default_answer, state, created_at, expires_at)
         VALUES ('q-000001', 'claude/x/0001', 'A?', 'A', 'expired', '${at}', '${at}')`,
      );
      const store = new Store(file);
      try {
        expect(store.getQuestion('q-000001')).toMatchObject({
          state: 'expired',
          closeReason: null,
        });
        expect(() => store.db.exec("UPDATE questions SET close_reason = 'other'")).toThrow();
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('v15 refuses a bad task mode', () => {
    const store = memoryStore();
    const { task } = seedWorkerRun(store);
    expect(() =>
      store.db.prepare("UPDATE tasks SET mode = 'yolo' WHERE id = ?").run(task),
    ).toThrow();
    store.db.prepare("UPDATE tasks SET mode = 'workspace_edit' WHERE id = ?").run(task);
  });

  it('v15 refuses a bad worker_runs state, trigger or mode', () => {
    const store = memoryStore();
    const { run } = seedWorkerRun(store);
    const set = (sql: string) => () => store.db.prepare(sql).run(run);
    expect(set("UPDATE worker_runs SET state = 'paused' WHERE id = ?")).toThrow();
    expect(set("UPDATE worker_runs SET resume_trigger = 'timer' WHERE id = ?")).toThrow();
    expect(set("UPDATE worker_runs SET mode = 'yolo' WHERE id = ?")).toThrow();
    expect(set("UPDATE worker_runs SET mode = 'workspace_edit' WHERE id = ?")).not.toThrow();
    expect(set("UPDATE worker_runs SET resume_trigger = 'human_reply' WHERE id = ?")).not.toThrow();
    expect(set('UPDATE worker_runs SET resume_trigger = NULL WHERE id = ?')).not.toThrow();
  });

  it('v15 refuses ended_at without a final state, and a final state without ended_at', () => {
    const store = memoryStore();
    const { run } = seedWorkerRun(store);
    const set = (sql: string) => () => store.db.prepare(sql).run(run);
    expect(
      set("UPDATE worker_runs SET ended_at = '2026-12-12T11:00:00.000Z' WHERE id = ?"),
    ).toThrow();
    expect(set("UPDATE worker_runs SET state = 'completed' WHERE id = ?")).toThrow();
    for (const state of ['completed', 'failed', 'canceled']) {
      expect(
        set(
          `UPDATE worker_runs SET state = '${state}', ended_at = '2026-12-12T11:00:00.000Z' WHERE id = ?`,
        ),
      ).not.toThrow();
    }
    expect(
      set("UPDATE worker_runs SET state = 'hibernated', ended_at = NULL WHERE id = ?"),
    ).not.toThrow();
  });

  it('v15 requires a worker run’s repo_root, task and session', () => {
    const store = memoryStore();
    const { task, session } = seedWorkerRun(store);
    const insert = (id: string, taskId: string, sessionId: string, repoRoot: string | null) => () =>
      store.db
        .prepare(
          `INSERT INTO worker_runs (id, task_id, session_id, platform, mode, repo_root, state, started_at)
           VALUES (?, ?, ?, 'claude', 'read_only', ?, 'starting', '2026-12-12T10:00:00.000Z')`,
        )
        .run(id, taskId, sessionId, repoRoot);
    expect(insert('w-2', task, session, null)).toThrow();
    expect(insert('w-3', 't-none', session, 'C:\\repos\\example')).toThrow();
    expect(insert('w-4', task, 'claude/x/none', 'C:\\repos\\example')).toThrow();
    expect(insert('w-5', task, session, 'C:\\repos\\example')).not.toThrow();
  });

  it('v15 indexes worker runs by task, by state and repo, and by session', () => {
    const store = memoryStore();
    const indexes = store.db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'worker_runs'")
      .all()
      .map((row) => (row as { name: string }).name);
    expect(indexes).toEqual(
      expect.arrayContaining([
        'worker_runs_by_task',
        'worker_runs_active',
        'worker_runs_by_session',
      ]),
    );
    const columns = (index: string) =>
      store.db
        .prepare(`SELECT name FROM pragma_index_info('${index}') ORDER BY seqno`)
        .all()
        .map((row) => (row as { name: string }).name);
    expect(columns('worker_runs_by_task')).toEqual(['task_id']);
    expect(columns('worker_runs_active')).toEqual(['state', 'repo_root']);
    expect(columns('worker_runs_by_session')).toEqual(['session_id']);
  });

  it('upgrades a v1 database, treating existing sessions as announced', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(
        file,
        1,
        `INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
         VALUES ('claude/x/abcd', 'claude', 'x', 'proj-x', '2026-11-17T10:00:00.000Z', '2026-11-17T10:00:00.000Z')`,
      );

      const store = new Store(file);
      expect(store.schemaVersion).toBe(SCHEMA_VERSION);
      expect(store.getSession('claude/x/abcd')).toMatchObject({
        appSessionId: null,
        announcedAt: '2026-11-17T10:00:00.000Z',
      });
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('keeps one bus session per app session and platform', () => {
    const store = memoryStore();
    const base = {
      platform: 'claude' as const,
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    };
    store.insertSession({ ...base, id: 'claude/x/0001', appSessionId: 'app-1' });
    expect(() =>
      store.insertSession({ ...base, id: 'claude/x/0002', appSessionId: 'app-1' }),
    ).toThrow();
    store.insertSession({ ...base, platform: 'codex', id: 'codex/x/0001', appSessionId: 'app-1' });
    expect(store.findByAppSession('claude', 'app-1')?.id).toBe('claude/x/0001');
    expect(store.findByAppSession('codex', 'app-1')?.id).toBe('codex/x/0001');
    expect(store.findByAppSession('claude', 'app-2')).toBeUndefined();
  });

  it.each([2, 3, 4, 5, 6, 7, 8])('upgrades a v%i database, keeping its posts', async (from) => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(
        file,
        from,
        "INSERT INTO outbox (target, text, created_at) VALUES ('agents', 'hi', '2026-11-18T10:00:00.000Z')",
      );

      const store = new Store(file);
      expect(store.schemaVersion).toBe(SCHEMA_VERSION);
      expect(store.getPost(1)).toMatchObject({ text: 'hi', blocks: null, replyTo: null });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM inbox').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM questions').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM digest_items').get()).toEqual({ n: 0 });
      expect(store.db.prepare('SELECT COUNT(*) AS n FROM held_pings').get()).toEqual({ n: 0 });
      expect(store.sessionKeyHash('claude/x/0001')).toBeUndefined();
      for (const table of ['tasks', 'task_messages', 'task_inbox', 'leases']) {
        expect(store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get()).toEqual({ n: 0 });
      }
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('joins a nested transaction to the outer one', () => {
    const store = memoryStore();
    expect(() =>
      store.transaction(() => {
        store.transaction(() => store.appendEvent({ kind: 'inner' }));
        throw new Error('outer fails');
      }),
    ).toThrow('outer fails');
    expect(store.countEvents({ kind: 'inner', since: new Date(0) })).toBe(0);
    expect(store.transaction(() => store.transaction(() => 42))).toBe(42);
  });

  it('reopens an existing file without re-running migrations', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'nested', 'bus.db');
      const first = new Store(file);
      first.appendEvent({ kind: 'x' });
      first.close();
      const second = new Store(file);
      expect(second.schemaVersion).toBe(SCHEMA_VERSION);
      expect(second.countEvents({ kind: 'x', since: new Date(0) })).toBe(1);
      second.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('refuses a database from a newer broker', () => {
    const store = memoryStore();
    store.db.exec(`PRAGMA user_version = ${SCHEMA_VERSION + 1}`);
    // Re-running migrate on the same handle simulates opening it with an older broker.
    expect(() => (store as unknown as { migrate(): void }).migrate()).toThrow('newer');
  });
});

describe('audit log', () => {
  it('is append-only', () => {
    const store = memoryStore();
    store.appendEvent({ kind: 'notify', data: { urgency: 'urgent' } });
    expect(() => store.db.exec("UPDATE events SET kind = 'x'")).toThrow('append-only');
    expect(() => store.db.exec('DELETE FROM events')).toThrow('append-only');
  });

  it('counts events by kind, session, platform, time and data field', () => {
    let now = new Date('2026-11-17T10:00:00Z');
    const store = memoryStore(() => now);
    store.appendEvent({
      kind: 'notify',
      platform: 'claude',
      sessionId: 's1',
      data: { urgency: 'urgent' },
    });
    store.appendEvent({
      kind: 'notify',
      platform: 'claude',
      sessionId: 's1',
      data: { urgency: 'normal' },
    });
    store.appendEvent({
      kind: 'notify',
      platform: 'codex',
      sessionId: 's2',
      data: { urgency: 'urgent' },
    });
    now = new Date('2026-11-17T12:00:00Z');
    store.appendEvent({
      kind: 'notify',
      platform: 'claude',
      sessionId: 's1',
      data: { urgency: 'urgent' },
    });

    const since = new Date('2026-11-17T11:00:00Z');
    expect(store.countEvents({ kind: 'notify', since: new Date(0) })).toBe(4);
    expect(store.countEvents({ kind: 'notify', since })).toBe(1);
    expect(store.countEvents({ kind: 'notify', since: new Date(0), sessionId: 's1' })).toBe(3);
    expect(store.countEvents({ kind: 'notify', since: new Date(0), platform: 'codex' })).toBe(1);
    expect(
      store.countEvents({
        kind: 'notify',
        since: new Date(0),
        sessionId: 's1',
        dataField: { name: 'urgency', value: 'urgent' },
      }),
    ).toBe(2);
  });
});

describe('outbox', () => {
  it('returns the existing post for a repeated idempotency key', () => {
    const store = memoryStore();
    const first = store.enqueue({ target: 'agents', text: 'a', idemKey: 'k1' });
    const again = store.enqueue({ target: 'agents', text: 'different', idemKey: 'k1' });
    expect(again.id).toBe(first.id);
    expect(store.queuedTargets()).toEqual(['agents']);
  });

  it('hands out queued posts per target in order', () => {
    const store = memoryStore();
    const a1 = store.enqueue({ target: 'a', text: '1' });
    store.enqueue({ target: 'b', text: '2' });
    store.enqueue({ target: 'a', text: '3' });
    expect(store.nextQueued('a')?.id).toBe(a1.id);
    store.markSent(a1.id, 'C1', '1.1');
    expect(store.nextQueued('a')?.text).toBe('3');
    expect(store.queuedTargets().sort()).toEqual(['a', 'b']);
  });

  it('marks failed attempts and gives up when final', () => {
    const store = memoryStore();
    const post = store.enqueue({ target: 'a', text: 'x' });
    store.markAttemptFailed(post.id, 'boom', false);
    expect(store.getPost(post.id)).toMatchObject({
      state: 'queued',
      attempts: 1,
      lastError: 'boom',
    });
    store.markAttemptFailed(post.id, 'boom', true);
    expect(store.getPost(post.id)).toMatchObject({ state: 'failed', attempts: 2 });
    expect(store.nextQueued('a')).toBeUndefined();
  });

  it('rolls back a failed transaction', () => {
    const store = memoryStore();
    expect(() =>
      store.transaction(() => {
        store.enqueue({ target: 'a', text: 'x' });
        throw new Error('nope');
      }),
    ).toThrow('nope');
    expect(store.queuedTargets()).toEqual([]);
  });
});

describe('sessions', () => {
  it('inserts, touches and records the thread', () => {
    let now = new Date('2026-11-17T10:00:00Z');
    const store = memoryStore(() => now);
    store.insertSession({
      id: 'claude/x/abcd',
      platform: 'claude',
      project: 'x',
      branch: null,
      purpose: 'first',
      channel: 'proj-x',
    });
    now = new Date('2026-11-17T11:00:00Z');
    store.touchSession('claude/x/abcd', { branch: 'main' });
    store.setThread('claude/x/abcd', 'C1', '1.5');
    expect(store.getSession('claude/x/abcd')).toMatchObject({
      purpose: 'first',
      branch: 'main',
      slackChannelId: 'C1',
      threadTs: '1.5',
      createdAt: '2026-11-17T10:00:00.000Z',
      lastSeenAt: '2026-11-17T11:00:00.000Z',
    });
  });
});

describe('approvals (Phase 4)', () => {
  const SESSION = 'claude/x/abcd';
  const OTHER = 'codex/x/ef01';

  function approvalStore(now: () => Date): Store {
    const store = memoryStore(now);
    store.insertSession({
      id: SESSION,
      platform: 'claude',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    });
    store.insertSession({
      id: OTHER,
      platform: 'codex',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    });
    return store;
  }

  function newApproval(
    store: Store,
    id: string,
    deadlineAt: Date,
    sessionId = SESSION,
  ): ReturnType<Store['createApproval']> {
    const ping = store.holdPing({
      sessionId,
      kind: 'permission',
      text: 'Run `npm test`?',
      dueAt: new Date(deadlineAt.getTime() - 600_000),
    });
    return store.createApproval({
      id,
      sessionId,
      platform: sessionId === SESSION ? 'claude' : 'codex',
      heldPingId: ping.id,
      tier: 'approvable',
      deadlineAt,
    });
  }

  it('creates and reads an approval', () => {
    const now = new Date('2026-12-02T10:00:00Z');
    const store = approvalStore(() => now);
    const deadline = new Date('2026-12-02T10:11:00Z');
    const created = newApproval(store, 'ap-1', deadline);
    expect(created).toEqual({
      id: 'ap-1',
      sessionId: SESSION,
      platform: 'claude',
      heldPingId: created.heldPingId,
      tier: 'approvable',
      state: 'waiting',
      reason: null,
      postId: null,
      createdAt: '2026-12-02T10:00:00.000Z',
      deadlineAt: '2026-12-02T10:11:00.000Z',
      closedAt: null,
    });
    expect(store.getApproval('ap-1')).toEqual(created);
    expect(store.approvalForPing(created.heldPingId)).toEqual(created);
    expect(store.getApproval('nope')).toBeUndefined();
    expect(store.approvalForPing(created.heldPingId + 100)).toBeUndefined();
  });

  it('closes an approval once', () => {
    let now = new Date('2026-12-02T10:00:00Z');
    const store = approvalStore(() => now);
    newApproval(store, 'ap-1', new Date('2026-12-02T10:11:00Z'));
    now = new Date('2026-12-02T10:05:00Z');
    expect(store.closeApproval('ap-1', 'approved', 'button')).toBe(true);
    now = new Date('2026-12-02T10:06:00Z');
    expect(store.closeApproval('ap-1', 'denied', 'button')).toBe(false);
    expect(store.getApproval('ap-1')).toMatchObject({
      state: 'approved',
      reason: 'button',
      closedAt: '2026-12-02T10:05:00.000Z',
    });
    expect(store.closeApproval('nope', 'cancelled', 'stop')).toBe(false);
  });

  it('records the DM post', () => {
    const store = approvalStore(() => new Date('2026-12-02T10:00:00Z'));
    newApproval(store, 'ap-1', new Date('2026-12-02T10:11:00Z'));
    const post = store.enqueue({ target: '@me', text: 'Approve?' });
    store.setApprovalPost('ap-1', post.id);
    expect(store.getApproval('ap-1')?.postId).toBe(post.id);
  });

  it('lists overdue and waiting approvals', () => {
    const now = new Date('2026-12-02T10:00:00Z');
    const store = approvalStore(() => now);
    newApproval(store, 'overdue', new Date('2026-12-02T09:59:00Z'));
    newApproval(store, 'later', new Date('2026-12-02T10:11:00Z'), OTHER);
    newApproval(store, 'closed', new Date('2026-12-02T09:58:00Z'));
    store.closeApproval('closed', 'cancelled', 'stop');
    expect(store.overdueApprovals(now).map((a) => a.id)).toEqual(['overdue']);
    expect(
      store
        .waitingApprovals()
        .map((a) => a.id)
        .sort(),
    ).toEqual(['later', 'overdue']);
    expect(store.waitingApprovals(SESSION).map((a) => a.id)).toEqual(['overdue']);
    expect(store.waitingApprovals(OTHER).map((a) => a.id)).toEqual(['later']);
  });

  it('rejects an unknown tier or state', () => {
    const store = approvalStore(() => new Date('2026-12-02T10:00:00Z'));
    const ping = store.holdPing({
      sessionId: SESSION,
      kind: 'permission',
      text: 'x',
      dueAt: new Date('2026-12-02T10:01:00Z'),
    });
    const insert = (tier: string, state: string) =>
      store.db
        .prepare(
          `INSERT INTO approvals
             (id, session_id, platform, held_ping_id, tier, state, created_at, deadline_at)
           VALUES (?, ?, 'claude', ?, ?, ?, '2026-12-02T10:00:00.000Z', '2026-12-02T10:11:00.000Z')`,
        )
        .run(`${tier}-${state}`, SESSION, ping.id, tier, state);
    expect(() => insert('maybe', 'waiting')).toThrow();
    expect(() => insert('approvable', 'pending')).toThrow();
    expect(() => insert('deny_only', 'waiting')).not.toThrow();
  });

  it('allows one approval per held ping', () => {
    const store = approvalStore(() => new Date('2026-12-02T10:00:00Z'));
    const first = newApproval(store, 'ap-1', new Date('2026-12-02T10:11:00Z'));
    expect(() =>
      store.createApproval({
        id: 'ap-2',
        sessionId: SESSION,
        platform: 'claude',
        heldPingId: first.heldPingId,
        tier: 'approvable',
        deadlineAt: new Date('2026-12-02T10:11:00Z'),
      }),
    ).toThrow(/UNIQUE/);
    expect(store.approvalForPing(first.heldPingId)?.id).toBe('ap-1');
    expect(store.getApproval('ap-2')).toBeUndefined();
  });

  it('ties closed_at and reason to the state', () => {
    const store = approvalStore(() => new Date('2026-12-02T10:00:00Z'));
    newApproval(store, 'ap-1', new Date('2026-12-02T10:11:00Z'));
    const set = (sql: string) => () => store.db.prepare(sql).run();
    expect(set("UPDATE approvals SET closed_at = '2026-12-02T10:01:00.000Z'")).toThrow(/CHECK/);
    expect(set("UPDATE approvals SET reason = 'button'")).toThrow(/CHECK/);
    expect(set("UPDATE approvals SET state = 'approved'")).toThrow(/CHECK/);
    expect(set("UPDATE approvals SET state = 'approved', reason = 'button'")).toThrow(/CHECK/);
    store.closeApproval('ap-1', 'approved', 'button');
    expect(set("UPDATE approvals SET state = 'waiting'")).toThrow(/CHECK/);
    expect(set('UPDATE approvals SET reason = NULL')).toThrow(/CHECK/);
    expect(store.getApproval('ap-1')).toMatchObject({ state: 'approved', reason: 'button' });
  });

  it('refuses an approval for a session that does not exist', () => {
    const store = approvalStore(() => new Date('2026-12-02T10:00:00Z'));
    const ping = store.holdPing({
      sessionId: SESSION,
      kind: 'permission',
      text: 'x',
      dueAt: new Date('2026-12-02T10:01:00Z'),
    });
    expect(() =>
      store.createApproval({
        id: 'ap-x',
        sessionId: 'claude/x/none',
        platform: 'claude',
        heldPingId: ping.id,
        tier: 'approvable',
        deadlineAt: new Date('2026-12-02T10:11:00Z'),
      }),
    ).toThrow(/FOREIGN KEY/);
  });

  it('refuses a DM post that does not exist', () => {
    const store = approvalStore(() => new Date('2026-12-02T10:00:00Z'));
    newApproval(store, 'ap-1', new Date('2026-12-02T10:11:00Z'));
    expect(() => {
      store.setApprovalPost('ap-1', 999);
    }).toThrow(/FOREIGN KEY/);
    expect(store.getApproval('ap-1')?.postId).toBeNull();
  });

  it('refuses an approval for a held ping that does not exist', () => {
    const store = approvalStore(() => new Date('2026-12-02T10:00:00Z'));
    expect(() =>
      store.createApproval({
        id: 'ap-x',
        sessionId: SESSION,
        platform: 'claude',
        heldPingId: 999,
        tier: 'approvable',
        deadlineAt: new Date('2026-12-02T10:11:00Z'),
      }),
    ).toThrow();
  });
});
