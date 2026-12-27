import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import {
  LEASE_IDLE_MS,
  MIGRATIONS,
  SCHEMA_VERSION,
  Store,
  type ApprovalTier,
  type NewWorktreeLock,
  type WorkerApprovalStatus,
} from '../../src/broker/store.ts';

const AT = '2026-12-27T10:00:00.000Z';
const EXPIRES = new Date('2026-12-27T10:10:00.000Z');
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
  taskId: string,
  workerRunId: string,
  tier: ApprovalTier = 'approvable',
  toolName = 'Edit',
) => ({ id, taskId, workerRunId, toolName, tier, expiresAt: EXPIRES });

function buildV22Database(file: string): void {
  const later = '2026-12-27T11:00:00.000Z';
  const db = new DatabaseSync(file);
  try {
    db.exec('BEGIN');
    for (const migration of MIGRATIONS.slice(0, 22)) db.exec(migration);
    db.exec('PRAGMA user_version = 22');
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
    `);
    db.exec('COMMIT');
  } finally {
    db.close();
  }
}

describe('v23 edit-worker schema migration', () => {
  it('creates worktree_locks and worker_approvals cleanly on a fresh database', () => {
    const store = memoryStore();
    expect(SCHEMA_VERSION).toBe(23);
    expect(store.schemaVersion).toBe(23);
    const cols = (t: string) =>
      (store.db.prepare(`PRAGMA table_info(${t})`).all() as { name: string; pk: number }[]).map(
        (c) => [c.name, c.pk],
      );
    expect(cols('worker_approvals').map(([name]) => name)).toEqual([
      'id',
      'task_id',
      'worker_run_id',
      'tool_name',
      'tier',
      'status',
      'created_at',
      'expires_at',
      'resolved_at',
      'resolved_by',
      'reason',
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
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
        .all(table)
        .map((row) => (row as { name: string }).name);
    expect(indexes('worktree_locks')).toEqual(
      expect.arrayContaining([
        'worktree_locks_active',
        'worktree_locks_by_task',
        'worktree_locks_by_run',
      ]),
    );
    expect(indexes('worker_approvals')).toEqual(
      expect.arrayContaining([
        'worker_approvals_pending',
        'worker_approvals_by_run',
        'worker_approvals_by_task',
      ]),
    );
  });

  it('upgrades a v22 database while preserving existing rows and desktop approvals', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-v23-'));
    try {
      const file = path.join(dir, 'bus.db');
      buildV22Database(file);
      const store = new Store(file);
      try {
        expect(store.schemaVersion).toBe(23);
        expect(store.getSession('claude/app/0001')).toBeDefined();
        expect(store.getApproval('ap-legacy')).toMatchObject({
          id: 'ap-legacy',
          state: 'waiting',
          heldPingId: 1,
        });
        expect(store.listActiveWorktreeLocks()).toEqual([]);
        expect(store.db.prepare('SELECT COUNT(*) AS n FROM worker_approvals').get()).toEqual({
          n: 0,
        });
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
  it('enforces exclusive active locks and allows re-acquire after release', () => {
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

    // Mismatched workerRunId must not release another run's lock.
    expect(store.releaseWorktreeLock(wt, secondRun)).toBe(false);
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

  it('survives > 2 h hibernation and never interacts with leases', () => {
    let now = new Date(AT);
    const store = memoryStore(() => now);
    const { session, task, run } = seedContext(store);
    const wt = 'C:\\data\\worktrees\\app\\t-111111';
    const leaseExpiry = new Date(now.getTime() + LEASE_IDLE_MS).toISOString();
    const insertLease = store.db.prepare(
      `INSERT INTO leases (repo, holder, source, claimed_at, renewed_at, expires_at)
       VALUES ('app', ?, ?, ?, ?, ?)`,
    );
    insertLease.run(session, 'hook', now.toISOString(), now.toISOString(), leaseExpiry);

    const lock = store.acquireWorktreeLock(lockInput(task, run, { branch: 'feat/hibernate' }));
    expect(lock).toBeDefined();

    // Advance past the 2 h lease expiry and touch the session.
    now = new Date(now.getTime() + LEASE_IDLE_MS + 60 * 60_000);
    store.touchSession(session);
    expect(store.db.prepare("SELECT expires_at FROM leases WHERE repo = 'app'").get()).toEqual({
      expires_at: leaseExpiry,
    });
    expect(store.getActiveWorktreeLock(wt)).toEqual(lock);

    // Deleting the lease leaves the worktree lock active; releasing the lock leaves leases intact.
    store.db.prepare("DELETE FROM leases WHERE repo = 'app'").run();
    expect(store.getActiveWorktreeLock(wt)).toEqual(lock);
    insertLease.run(session, 'tool', now.toISOString(), now.toISOString(), now.toISOString());
    expect(store.releaseWorktreeLock(wt)).toBe(true);
    expect(store.db.prepare("SELECT COUNT(*) AS n FROM leases WHERE repo = 'app'").get()).toEqual({
      n: 1,
    });
  });

  it('rejects blank fields and missing foreign keys', () => {
    const store = memoryStore();
    const { task, run } = seedContext(store);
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
    expect(store.acquireWorktreeLock(base)).toBeDefined();
  });
});

describe('worker_approvals', () => {
  it('creates, reads and atomically resolves pending approvals once', () => {
    let now = new Date(AT);
    const store = memoryStore(() => now);
    const { task, run } = seedContext(store);
    const created = store.createWorkerApproval(approvalInput('wa-1', task, run));
    expect(created).toEqual({
      id: 'wa-1',
      taskId: task,
      workerRunId: run,
      toolName: 'Edit',
      tier: 'approvable',
      status: 'pending',
      createdAt: AT,
      expiresAt: EXPIRES.toISOString(),
      resolvedAt: null,
      resolvedBy: null,
      reason: null,
    });
    expect(store.getWorkerApproval('wa-1')).toEqual(created);
    expect(store.getWorkerApproval('wa-missing')).toBeUndefined();

    now = new Date('2026-12-27T10:02:00.000Z');
    expect(
      store.resolveWorkerApproval('wa-1', 'approved', { resolvedBy: 'U-owner', reason: 'button' }),
    ).toBe(true);
    now = new Date('2026-12-27T10:03:00.000Z');
    expect(
      store.resolveWorkerApproval('wa-1', 'denied', { resolvedBy: 'U-other', reason: 'late' }),
    ).toBe(false);
    expect(store.resolveWorkerApproval('wa-missing', 'denied')).toBe(false);
    expect(store.getWorkerApproval('wa-1')).toMatchObject({
      status: 'approved',
      resolvedAt: '2026-12-27T10:02:00.000Z',
      resolvedBy: 'U-owner',
      reason: 'button',
    });
  });

  it('refuses approving a deny_only approval while permitting denied/expired/canceled', () => {
    const store = memoryStore(() => new Date(AT));
    const { task, run } = seedContext(store);
    const statuses: Exclude<WorkerApprovalStatus, 'pending' | 'approved'>[] = [
      'denied',
      'expired',
      'canceled',
    ];
    for (const [index, status] of statuses.entries()) {
      const id = `wa-deny-${index}`;
      store.createWorkerApproval(approvalInput(id, task, run, 'deny_only', 'Bash'));
      expect(store.resolveWorkerApproval(id, 'approved', { resolvedBy: 'U-owner' })).toBe(false);
      expect(store.getWorkerApproval(id)?.status).toBe('pending');
      expect(store.resolveWorkerApproval(id, status, { reason: `close_${status}` })).toBe(true);
      expect(store.getWorkerApproval(id)).toMatchObject({ status, reason: `close_${status}` });
    }
  });

  it('enforces CHECK constraints, foreign keys and non-empty fields', () => {
    const store = memoryStore(() => new Date(AT));
    const { task, run } = seedContext(store);
    expect(() => store.createWorkerApproval(approvalInput('   ', task, run))).toThrow();
    expect(() =>
      store.createWorkerApproval(approvalInput('wa-bad-tool', task, run, 'approvable', '')),
    ).toThrow();
    expect(() => store.createWorkerApproval(approvalInput('wa-bad-task', 't-miss', run))).toThrow();
    expect(() => store.createWorkerApproval(approvalInput('wa-bad-run', task, 'w-miss'))).toThrow();

    store.createWorkerApproval(approvalInput('wa-check', task, run));
    for (const sql of [
      "UPDATE worker_approvals SET tier = 'auto' WHERE id = 'wa-check'",
      "UPDATE worker_approvals SET status = 'waiting' WHERE id = 'wa-check'",
      "UPDATE worker_approvals SET resolved_at = '2026-12-27T10:01:00.000Z' WHERE id = 'wa-check'",
      "UPDATE worker_approvals SET status = 'denied' WHERE id = 'wa-check'",
    ]) {
      expect(() => store.db.exec(sql)).toThrow();
    }
  });

  it('fails closed pending approvals across a simulated broker restart', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-wa-restart-'));
    try {
      const file = path.join(dir, 'bus.db');
      const restartAt = new Date('2026-12-27T10:04:00.000Z');
      const first = new Store(file, { now: () => new Date(AT) });
      try {
        const { session, task, run } = seedContext(first);
        const ping = first.holdPing({
          sessionId: session,
          kind: 'permission',
          text: 'Desktop prompt',
          dueAt: EXPIRES,
        });
        first.createApproval({
          id: 'ap-desktop',
          sessionId: session,
          platform: 'claude',
          heldPingId: ping.id,
          tier: 'approvable',
          deadlineAt: EXPIRES,
        });
        for (const id of ['wa-p1', 'wa-p2', 'wa-done']) {
          first.createWorkerApproval(approvalInput(id, task, run));
        }
        first.resolveWorkerApproval('wa-done', 'approved', {
          resolvedBy: 'U-owner',
          reason: 'button',
        });
      } finally {
        first.close();
      }

      const restarted = new Store(file, { now: () => restartAt });
      try {
        expect(restarted.failClosedPendingWorkerApprovals()).toBe(2);
        expect(restarted.failClosedPendingWorkerApprovals()).toBe(0);
        for (const id of ['wa-p1', 'wa-p2']) {
          expect(restarted.getWorkerApproval(id)).toMatchObject({
            status: 'denied',
            resolvedAt: '2026-12-27T10:04:00.000Z',
            resolvedBy: null,
            reason: 'broker_restart',
          });
        }
        expect(restarted.getWorkerApproval('wa-done')).toMatchObject({
          status: 'approved',
          resolvedAt: AT,
          resolvedBy: 'U-owner',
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
