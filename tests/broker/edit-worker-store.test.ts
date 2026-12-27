import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import {
  LEASE_IDLE_MS,
  MIGRATIONS,
  SCHEMA_VERSION,
  Store,
  type ApprovalState,
  type ApprovalTier,
  type NewWorkerApproval,
  type NewWorktreeLock,
} from '../../src/broker/store.ts';
import { WorkerApprovals, type WorkerApprovalStore } from '../../src/broker/worker-approvals.ts';

const AT = '2026-12-27T10:00:00.000Z';
const AT_DATE = new Date(AT);
const DEADLINE = new Date('2026-12-27T10:10:00.000Z');
const open: Store[] = [];

function memoryStore(now?: () => Date): Store {
  const store = new Store(':memory:', now ? { now } : {});
  open.push(store);
  return store;
}

afterEach(() => {
  for (const store of open.splice(0)) store.close();
});

function seedContext(store: Store) {
  const session = 'claude/app/0001';
  const [task, run, secondTask, secondRun] = ['t-111111', 'w-11111111', 't-222222', 'w-22222222'];
  store.insertSession({
    id: session,
    platform: 'claude',
    project: 'app',
    branch: 'main',
    purpose: 'edit worker',
    channel: 'proj-app',
    surface: 'worker',
    hookVerified: true,
  });
  const addTask = store.db.prepare(
    `INSERT INTO tasks (id, context_id, created_by, title, brief, target_platform, target_project,
       mode, approval_expires_at, created_at, updated_at)
     VALUES (?, ?, ?, 'Edit', 'Brief', 'claude', 'app', 'workspace_edit', ?, ?, ?)`,
  );
  const addRun = store.db.prepare(
    `INSERT INTO worker_runs (id, task_id, session_id, platform, mode, repo_root, state, started_at)
     VALUES (?, ?, ?, 'claude', 'workspace_edit', 'C:\\repos\\app', 'running', ?)`,
  );
  for (const [t, r] of [
    [task, run],
    [secondTask, secondRun],
  ] as const) {
    addTask.run(t, t, session, AT, AT, AT);
    addRun.run(r, t, session, AT);
  }
  return { session, task, run, secondTask, secondRun };
}

const lockInput = (
  taskId: string,
  workerRunId: string,
  overrides: Partial<NewWorktreeLock> = {},
): NewWorktreeLock => ({
  worktreePath: 'C:\\data\\worktrees\\app\\t-111111',
  repoRoot: 'C:\\repos\\app',
  taskId,
  workerRunId,
  branch: 'feat/179-one',
  ...overrides,
});

const approvalInput = (
  id: string,
  workerRunId: string,
  sessionId: string,
  overrides: Partial<NewWorkerApproval> = {},
): NewWorkerApproval => ({
  id,
  workerRunId,
  sessionId,
  platform: 'claude',
  toolName: 'Edit',
  tier: 'approvable',
  createdAt: AT_DATE,
  deadlineAt: DEADLINE,
  ...overrides,
});

function asWorkerApprovalStore(store: Store): WorkerApprovalStore {
  return {
    transaction: (fn) => store.transaction(fn),
    create: (input) => store.createWorkerApproval(input),
    get: (id) => store.getWorkerApproval(id),
    waiting: (runId) => store.waitingWorkerApprovals(runId),
    overdue: (now) => store.overdueWorkerApprovals(now),
    close: (id, state, reason, closedAt) => store.closeWorkerApproval(id, state, reason, closedAt),
    setPost: (id, postId) => store.setWorkerApprovalPost(id, postId),
    appendEvent: (event) => store.appendEvent(event),
  };
}

function buildV23Database(file: string): void {
  const later = '2026-12-27T11:00:00.000Z';
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    for (const migration of MIGRATIONS.slice(0, 23)) db.exec(migration);
    db.exec('PRAGMA user_version = 23');
    db.exec(`
      INSERT INTO sessions (id, platform, project, channel, created_at, last_seen_at)
        VALUES ('claude/app/0001', 'claude', 'app', 'proj-app', '${AT}', '${AT}');
      INSERT INTO tasks (id, context_id, created_by, title, brief, target_platform, target_project,
        mode, approval_expires_at, created_at, updated_at)
        VALUES ('t-111111', 't-111111', 'claude/app/0001', 'T', 'B', 'claude', 'app',
          'workspace_edit', '${later}', '${AT}', '${AT}');
      INSERT INTO worker_runs (id, task_id, session_id, platform, mode, repo_root, state, started_at)
        VALUES ('w-11111111', 't-111111', 'claude/app/0001', 'claude', 'workspace_edit',
          'C:\\repos\\app', 'hibernated', '${AT}');
      INSERT INTO leases (repo, holder, source, claimed_at, renewed_at, expires_at)
        VALUES ('app', 'claude/app/0001', 'hook', '${AT}', '${AT}', '${later}');
      INSERT INTO held_pings (id, session_id, kind, text, created_at, due_at, state)
        VALUES (1, 'claude/app/0001', 'permission', 'Edit file?', '${AT}', '${later}', 'held');
      INSERT INTO approvals (id, session_id, platform, held_ping_id, tier, state, created_at, deadline_at)
        VALUES ('ap-legacy', 'claude/app/0001', 'claude', 1, 'approvable', 'waiting', '${AT}', '${later}');
      UPDATE orchestrator_lock SET epoch = 3, needs_click = 1 WHERE singleton = 1;
    `);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

describe('v24 edit-worker schema migration', () => {
  it('creates worktree_locks and worker_approvals aligned with docs/phase-5.md', () => {
    const store = memoryStore();
    expect(SCHEMA_VERSION).toBe(24);
    expect(store.schemaVersion).toBe(24);
    const cols = (t: string) =>
      (store.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string; pk: number }[]).map(
        (c) => [c.name, c.pk],
      );
    expect(cols('worker_approvals').map(([name]) => name)).toEqual([
      'id',
      'worker_run_id',
      'session_id',
      'platform',
      'tool_name',
      'tier',
      'state',
      'reason',
      'post_id',
      'created_at',
      'deadline_at',
      'closed_at',
    ]);
    expect(cols('worker_approvals').map(([name]) => name)).not.toContain('held_ping_id');
    expect(cols('worktree_locks')).toEqual([
      ['worktree_path', 1],
      ['repo_root', 0],
      ['task_id', 0],
      ['worker_run_id', 0],
      ['branch', 0],
      ['acquired_at', 0],
      ['released_at', 0],
    ]);
    const indexes = (table: string) =>
      store.db
        .prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
        .all(table) as { name: string; sql: string | null }[];
    expect(indexes('worktree_locks').map((r) => r.name)).toEqual(
      expect.arrayContaining([
        'worktree_locks_active',
        'worktree_locks_by_task',
        'worktree_locks_by_run',
      ]),
    );
    const waIndexes = indexes('worker_approvals');
    expect(waIndexes.map((r) => r.name)).toEqual(
      expect.arrayContaining([
        'worker_approvals_waiting',
        'worker_approvals_by_run',
        'worker_approvals_by_session',
      ]),
    );
    expect(waIndexes.find((r) => r.name === 'worker_approvals_waiting')?.sql).toContain(
      '(deadline_at)',
    );
  });

  it('upgrades a v23 database while preserving orchestrator_lock, worker_runs and approvals', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-v24-'));
    try {
      const file = path.join(dir, 'bus.db');
      buildV23Database(file);
      const store = new Store(file);
      try {
        expect(store.schemaVersion).toBe(24);
        expect(store.getSession('claude/app/0001')).toBeDefined();
        expect(store.db.prepare('SELECT id FROM tasks').all()).toEqual([{ id: 't-111111' }]);
        expect(store.db.prepare('SELECT id, state FROM worker_runs').all()).toEqual([
          { id: 'w-11111111', state: 'hibernated' },
        ]);
        expect(store.db.prepare('SELECT epoch, needs_click FROM orchestrator_lock').all()).toEqual([
          { epoch: 3, needs_click: 1 },
        ]);
        expect(store.getApproval('ap-legacy')).toMatchObject({
          id: 'ap-legacy',
          state: 'waiting',
          heldPingId: 1,
        });
        expect(store.listActiveWorktreeLocks()).toEqual([]);
        expect(store.waitingWorkerApprovals()).toEqual([]);
        expect(store.db.prepare('SELECT repo FROM leases').all()).toEqual([{ repo: 'app' }]);
      } finally {
        store.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('worktree_locks', () => {
  it('enforces exclusive active locks, owner-checked release, force-release and re-acquire', () => {
    let now = new Date(AT);
    const store = memoryStore(() => now);
    const { task, run, secondTask, secondRun } = seedContext(store);
    const wt = 'C:\\data\\worktrees\\app\\t-111111';
    const first = store.acquireWorktreeLock(lockInput(task, run));
    expect(first).toEqual({ ...lockInput(task, run), acquiredAt: AT, releasedAt: null });

    now = new Date('2026-12-27T10:01:00.000Z');
    const next = lockInput(secondTask, secondRun, { branch: 'feat/179-two' });
    expect(store.acquireWorktreeLock(next)).toBeUndefined();
    expect(store.getActiveWorktreeLock(wt)).toEqual(first);

    expect(() => store.releaseWorktreeLock(wt, '  ')).toThrow('workerRunId is required');
    expect(store.releaseWorktreeLock(wt, secondRun)).toBe(false);
    expect(store.releaseWorktreeLock('C:\\missing', run)).toBe(false);
    expect(store.getActiveWorktreeLock(wt)).toEqual(first);
    expect(store.releaseWorktreeLock(wt, run)).toBe(true);
    expect(store.releaseWorktreeLock(wt, run)).toBe(false);
    expect(store.getActiveWorktreeLock(wt)).toBeUndefined();
    expect(store.listActiveWorktreeLocks()).toEqual([]);

    now = new Date('2026-12-27T10:05:00.000Z');
    expect(store.acquireWorktreeLock(next)).toEqual({
      ...next,
      acquiredAt: '2026-12-27T10:05:00.000Z',
      releasedAt: null,
    });
    expect(store.forceReleaseWorktreeLock(wt)).toBe(true);
    expect(store.forceReleaseWorktreeLock(wt)).toBe(false);
  });

  it('lists active locks ordered by acquisition time and filters by repoRoot', () => {
    let now = new Date(AT);
    const store = memoryStore(() => now);
    const { task, run, secondTask, secondRun } = seedContext(store);
    store.acquireWorktreeLock(lockInput(task, run));
    now = new Date('2026-12-27T10:02:00.000Z');
    store.acquireWorktreeLock(
      lockInput(secondTask, secondRun, {
        worktreePath: 'C:\\data\\worktrees\\other\\t-222222',
        repoRoot: 'C:\\repos\\other',
        branch: 'feat/two',
      }),
    );
    expect(store.listActiveWorktreeLocks().map((row) => row.worktreePath)).toEqual([
      'C:\\data\\worktrees\\app\\t-111111',
      'C:\\data\\worktrees\\other\\t-222222',
    ]);
    expect(store.listActiveWorktreeLocks('C:\\repos\\other').map((row) => row.taskId)).toEqual([
      secondTask,
    ]);
    expect(store.listActiveWorktreeLocks('C:\\repos\\none')).toEqual([]);
  });

  it('keeps worktree locks independent from leases past 2 h', () => {
    const now = new Date(AT);
    const store = memoryStore(() => now);
    const { session, task, run } = seedContext(store);
    const wt = 'C:\\data\\worktrees\\app\\t-111111';
    const leaseExpiry = new Date(now.getTime() + LEASE_IDLE_MS).toISOString();
    store.db
      .prepare(
        `INSERT INTO leases (repo, holder, source, claimed_at, renewed_at, expires_at)
         VALUES ('app', ?, 'hook', ?, ?, ?)`,
      )
      .run(session, AT, AT, leaseExpiry);

    const lock = store.acquireWorktreeLock(lockInput(task, run, { branch: 'feat/hibernate' }));
    expect(lock).toBeDefined();
    store.db.prepare("DELETE FROM leases WHERE repo = 'app'").run();
    expect(store.getActiveWorktreeLock(wt)).toEqual(lock);
    store.db
      .prepare(
        `INSERT INTO leases (repo, holder, source, claimed_at, renewed_at, expires_at)
         VALUES ('app', ?, 'tool', ?, ?, ?)`,
      )
      .run(session, AT, AT, AT);
    expect(store.releaseWorktreeLock(wt, run)).toBe(true);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE repo = 'app'").get()).toEqual({
      n: 1,
    });
  });

  it('rejects blank fields, missing FKs and mismatched task/run pairs', () => {
    const store = memoryStore();
    const { task, run, secondTask } = seedContext(store);
    const base = lockInput(task, run);
    expect(() => store.acquireWorktreeLock({ ...base, worktreePath: '   ' })).toThrow(
      'worktreePath is required',
    );
    expect(() => store.acquireWorktreeLock({ ...base, repoRoot: '' })).toThrow(
      'repoRoot is required',
    );
    expect(() => store.acquireWorktreeLock({ ...base, branch: '' })).toThrow('branch is required');
    expect(() => store.acquireWorktreeLock({ ...base, taskId: 't-missing' })).toThrow();
    expect(() => store.acquireWorktreeLock({ ...base, workerRunId: 'w-missing' })).toThrow();
    expect(() => store.acquireWorktreeLock({ ...base, taskId: secondTask })).toThrow(
      'belongs to another task',
    );
    expect(store.acquireWorktreeLock(base)).toBeDefined();
  });
});

describe('worker_approvals', () => {
  it('supports create, get, waiting, overdue, setPost and atomic closeWorkerApproval', () => {
    const store = memoryStore(() => AT_DATE);
    const { session, run, secondRun } = seedContext(store);
    const post = store.enqueue({ target: '@me', text: 'Approve Edit?' });
    const created = store.createWorkerApproval(approvalInput('wa-1', run, session));
    store.createWorkerApproval(
      approvalInput('wa-2', secondRun, session, {
        createdAt: new Date('2026-12-27T10:01:00.000Z'),
        deadlineAt: new Date('2026-12-27T10:20:00.000Z'),
      }),
    );
    expect(created).toEqual({
      id: 'wa-1',
      workerRunId: run,
      sessionId: session,
      platform: 'claude',
      toolName: 'Edit',
      tier: 'approvable',
      state: 'waiting',
      reason: null,
      postId: null,
      createdAt: AT,
      deadlineAt: DEADLINE.toISOString(),
      closedAt: null,
    });
    expect(store.getWorkerApproval('wa-missing')).toBeUndefined();
    store.setWorkerApprovalPost('wa-1', post.id);
    expect(store.waitingWorkerApprovals().map((r) => r.id)).toEqual(['wa-1', 'wa-2']);
    expect(store.waitingWorkerApprovals(secondRun).map((r) => r.id)).toEqual(['wa-2']);
    expect(store.overdueWorkerApprovals(DEADLINE).map((r) => r.id)).toEqual(['wa-1']);

    const closedAt = new Date('2026-12-27T10:02:00.000Z');
    expect(store.closeWorkerApproval('wa-1', 'approved', 'not_button', closedAt)).toBe(false);
    expect(store.closeWorkerApproval('wa-1', 'approved', 'button', closedAt)).toBe(true);
    expect(store.closeWorkerApproval('wa-1', 'denied', 'late', closedAt)).toBe(false);
    expect(store.closeWorkerApproval('wa-missing', 'denied', 'late', closedAt)).toBe(false);
    expect(store.getWorkerApproval('wa-1')).toMatchObject({
      state: 'approved',
      reason: 'button',
      postId: post.id,
      closedAt: closedAt.toISOString(),
    });
    expect(store.waitingWorkerApprovals(run)).toEqual([]);
  });

  it('refuses approving deny_only rows while permitting denied/expired/cancelled', () => {
    const store = memoryStore(() => AT_DATE);
    const { session, run } = seedContext(store);
    const states: Exclude<ApprovalState, 'waiting' | 'approved'>[] = [
      'denied',
      'expired',
      'cancelled',
    ];
    for (const [index, state] of states.entries()) {
      const id = `wa-deny-${index}`;
      const tier: ApprovalTier = 'deny_only';
      store.createWorkerApproval(approvalInput(id, run, session, { tier, toolName: 'Bash' }));
      expect(store.closeWorkerApproval(id, 'approved', 'button')).toBe(false);
      expect(store.getWorkerApproval(id)?.state).toBe('waiting');
      expect(store.closeWorkerApproval(id, state, `close_${state}`)).toBe(true);
      expect(store.getWorkerApproval(id)).toMatchObject({ state, reason: `close_${state}` });
    }
  });

  it('enforces DB-level CHECK invariants, ownership checks and duplicate-id errors', () => {
    const store = memoryStore(() => AT_DATE);
    const { session, run } = seedContext(store);
    expect(() => store.createWorkerApproval(approvalInput('   ', run, session))).toThrow();
    expect(() =>
      store.createWorkerApproval(approvalInput('wa-bad-tool', run, session, { toolName: '' })),
    ).toThrow();
    expect(() =>
      store.createWorkerApproval(approvalInput('wa-bad-run', 'w-miss', session)),
    ).toThrow();
    expect(() =>
      store.createWorkerApproval(approvalInput('wa-bad-sess', run, 'claude/other/0002')),
    ).toThrow('belongs to another session');
    expect(() =>
      store.createWorkerApproval(approvalInput('wa-bad-plat', run, session, { platform: 'codex' })),
    ).toThrow('belongs to another platform');

    store.createWorkerApproval(approvalInput('wa-check', run, session));
    expect(() => store.createWorkerApproval(approvalInput('wa-check', run, session))).toThrow();
    store.createWorkerApproval(approvalInput('wa-deny-sql', run, session, { tier: 'deny_only' }));
    expect(() => store.closeWorkerApproval('wa-check', 'denied', '   ')).toThrow(
      'reason is required',
    );
    const closedAt = '2026-12-27T10:01:00.000Z';
    for (const sql of [
      "UPDATE worker_approvals SET tier = 'auto' WHERE id = 'wa-check'",
      "UPDATE worker_approvals SET state = 'pending' WHERE id = 'wa-check'",
      `UPDATE worker_approvals SET closed_at = '${closedAt}' WHERE id = 'wa-check'`,
      "UPDATE worker_approvals SET reason = 'button' WHERE id = 'wa-check'",
      "UPDATE worker_approvals SET state = 'denied' WHERE id = 'wa-check'",
      `UPDATE worker_approvals SET state = 'denied', closed_at = '${closedAt}' WHERE id = 'wa-check'`,
      `UPDATE worker_approvals SET state = 'denied', reason = '   ', closed_at = '${closedAt}' WHERE id = 'wa-check'`,
      `UPDATE worker_approvals SET state = 'approved', reason = 'auto', closed_at = '${closedAt}' WHERE id = 'wa-check'`,
      `UPDATE worker_approvals SET state = 'approved', reason = 'button', closed_at = '${closedAt}' WHERE id = 'wa-deny-sql'`,
    ]) {
      expect(() => store.db.exec(sql), sql).toThrow();
    }
  });

  it('satisfies WorkerApprovalStore directly with WorkerApprovals', async () => {
    const store = memoryStore(() => AT_DATE);
    const { session, task, run } = seedContext(store);
    const post = store.enqueue({ target: '@me', text: 'DM' });
    const gate = new WorkerApprovals({
      store: asWorkerApprovalStore(store),
      slack: { sendApprovalDm: () => post.id, postTaskThreadNotice: () => undefined },
      humanUserId: 'U_OWNER',
      clock: () => AT_DATE,
      log: silentLogger,
    });
    const pending = gate.request({
      workerRunId: run,
      taskId: task,
      sessionId: session,
      platform: 'claude',
      toolName: 'Edit',
      summary: 'src/a.ts',
      tier: 'approvable',
    });
    await Promise.resolve();
    const [waiting] = store.waitingWorkerApprovals(run);
    expect(waiting?.postId).toBe(post.id);
    expect(gate.decideByButton(waiting?.id ?? '', 'approve', 'U_OWNER')).toBe('approved');
    expect(await pending).toMatchObject({ outcome: 'allow_once', state: 'approved' });
  });

  it('fails closed waiting approvals on restart with audit events and postIds', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-wa-restart-'));
    try {
      const file = path.join(dir, 'bus.db');
      const restartAt = new Date('2026-12-27T10:04:00.000Z');
      let postId = 0;
      const first = new Store(file, { now: () => AT_DATE });
      try {
        const { session, run } = seedContext(first);
        const ping = first.holdPing({
          sessionId: session,
          kind: 'permission',
          text: 'Desktop prompt',
          dueAt: DEADLINE,
        });
        first.createApproval({
          id: 'ap-desktop',
          sessionId: session,
          platform: 'claude',
          heldPingId: ping.id,
          tier: 'approvable',
          deadlineAt: DEADLINE,
        });
        postId = first.enqueue({ target: '@me', text: 'Worker DM' }).id;
        for (const id of ['wa-p1', 'wa-p2', 'wa-done']) {
          first.createWorkerApproval(approvalInput(id, run, session));
        }
        first.setWorkerApprovalPost('wa-p1', postId);
        first.closeWorkerApproval('wa-done', 'approved', 'button', AT_DATE);
      } finally {
        first.close();
      }

      const restarted = new Store(file, { now: () => restartAt });
      try {
        const closed = restarted.failClosedWorkerApprovals(restartAt);
        expect(closed.map((r) => [r.id, r.postId, r.state, r.reason])).toEqual([
          ['wa-p1', postId, 'expired', 'broker_restart'],
          ['wa-p2', null, 'expired', 'broker_restart'],
        ]);
        expect(restarted.failClosedWorkerApprovals(restartAt)).toEqual([]);
        const events = restarted.db
          .prepare(
            "SELECT kind, data FROM events WHERE kind = 'worker_approval.expired' ORDER BY id",
          )
          .all() as { kind: string; data: string }[];
        expect(
          events.map((e) => JSON.parse(e.data) as { approvalId: string; reason: string }),
        ).toEqual([
          {
            approvalId: 'wa-p1',
            workerRunId: 'w-11111111',
            tier: 'approvable',
            reason: 'broker_restart',
          },
          {
            approvalId: 'wa-p2',
            workerRunId: 'w-11111111',
            tier: 'approvable',
            reason: 'broker_restart',
          },
        ]);
        expect(restarted.getWorkerApproval('wa-done')).toMatchObject({
          state: 'approved',
          closedAt: AT,
          reason: 'button',
        });
        expect(restarted.getApproval('ap-desktop')).toMatchObject({
          state: 'waiting',
          closedAt: null,
        });
      } finally {
        restarted.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
