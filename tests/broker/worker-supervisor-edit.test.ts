import { execFile } from 'node:child_process';
import { cp, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { Inbox } from '../../src/broker/inbox.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { Notifier, Questions } from '../../src/broker/questions.ts';
import { BusService } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskInbox } from '../../src/broker/task-inbox.ts';
import { TaskSlack } from '../../src/broker/task-slack.ts';
import { ACTOR, TaskStore, type NewTask, type TaskRecord } from '../../src/broker/task-store.ts';
import { TaskService } from '../../src/broker/tasks.ts';
import { WorkerApprovals, type WorkerApprovalStore } from '../../src/broker/worker-approvals.ts';
import { AcpWorkerAdapter } from '../../src/broker/workers/acp-adapter.ts';
import { claudeProfile } from '../../src/broker/workers/claude-profile.ts';
import { WorkerRepos } from '../../src/broker/workers/repos.ts';
import { WorkerRunStore } from '../../src/broker/workers/run-store.ts';
import { BANNED_BYPASS_FLAGS } from '../../src/broker/workers/spawn.ts';
import {
  EditSpawnRefusedError,
  WorkerSupervisor,
  type SupervisorDeps,
  type WorktreeManager,
} from '../../src/broker/workers/supervisor.ts';
import type { WorkerPermissionRequest, WorkerTurnResult } from '../../src/broker/workers/types.ts';
import {
  ensureWorktree,
  inspectWorktree,
  removeWorktree,
  resolveWorktreePath,
} from '../../src/broker/workers/worktree.ts';
import { workerEnv } from '../../src/shared/child-env.ts';
import type { BrokerConfig } from '../../src/shared/config.ts';
import { TOKENS, USER_ID } from './fakes.ts';
import { directSpawn } from './workers/direct-spawn.ts';
import { FakeAdapter, type FakeScript } from './workers/fake-adapter.ts';

const execFileAsync = promisify(execFile);
const PROJECT = 'agent-bus';
const BRIDGE = 'C:\\repos\\agent-bus\\src\\cli\\mcp-bridge.ts';
const WORKTREES: WorktreeManager = {
  resolvePath: resolveWorktreePath,
  ensure: ensureWorktree,
  remove: removeWorktree,
  inspect: inspectWorktree,
};
const must = <T>(v: T | undefined | null, label = 'value'): T => {
  if (v === undefined || v === null) throw new Error(`missing ${label}`);
  return v;
};
const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );
async function waitFor(check: () => boolean | Promise<boolean>, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`waitFor timed out after ${timeoutMs}ms`);
    await new Promise((r) => setTimeout(r, 15));
  }
}
async function initRepo(dir: string): Promise<void> {
  const git = (...args: string[]) =>
    execFileAsync('git', ['-C', dir, ...args], { windowsHide: true });
  await mkdir(path.join(dir, 'src'), { recursive: true });
  await git('init', '-b', 'main');
  await git('config', 'user.email', 'test@example.com');
  await git('config', 'user.name', 'Test User');
  await writeFile(path.join(dir, 'README.md'), '# test repo\n', 'utf8');
  await writeFile(path.join(dir, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
  await writeFile(path.join(dir, 'package.json'), '{"name":"test"}\n', 'utf8');
  await git('add', '.');
  await git('commit', '-m', 'Initial commit');
}
const asApprovalStore = (s: Store): WorkerApprovalStore => ({
  transaction: (fn) => s.transaction(fn),
  create: (input) => s.createWorkerApproval(input),
  get: (id) => s.getWorkerApproval(id),
  waiting: (runId) => s.waitingWorkerApprovals(runId),
  overdue: (now) => s.overdueWorkerApprovals(now),
  close: (id, state, reason, closedAt) => s.closeWorkerApproval(id, state, reason, closedAt),
  setPost: (id, postId) => s.setWorkerApprovalPost(id, postId),
  appendEvent: (event) => s.appendEvent(event),
});
const editReq = (filePath: string): WorkerPermissionRequest => ({
  toolCall: { name: 'Write', kind: 'edit', rawInput: { file_path: filePath, content: 'x' } },
  options: [
    { optionId: 'allow-once', kind: 'allow_once' },
    { optionId: 'allow-always', kind: 'allow_always' },
    { optionId: 'reject', kind: 'reject_once' },
  ],
});
const shellReq = (command: string): WorkerPermissionRequest => ({
  toolCall: { name: 'Bash', kind: 'execute', rawInput: { command } },
  options: [
    { optionId: 'allow-once', kind: 'allow_once' },
    { optionId: 'reject', kind: 'reject_once' },
  ],
});

// Built once and copied for each test: starting git is the slow part here.
let templateRepo: string;
beforeAll(async () => {
  templateRepo = await mkdtemp(path.join(tmpdir(), 'agent-bus-sup-edit-template-'));
  await initRepo(templateRepo);
}, 30_000);
afterAll(() => rm(templateRepo, { recursive: true, force: true }));

async function createHarness() {
  const root = await mkdtemp(path.join(tmpdir(), 'agent-bus-sup-edit-'));
  const dataDir = path.join(root, 'data');
  await mkdir(dataDir, { recursive: true });
  const repoRoot = path.join(await realpath(root), PROJECT);
  await cp(templateRepo, repoRoot, { recursive: true });
  const realDataDir = await realpath(dataDir);
  let now = new Date('2026-12-27T20:00:00.000Z');
  const clock = () => now;
  const store = new Store(':memory:', { now: clock });
  const queue = { kick: () => undefined };
  const service = new BusService(store, queue, clock);
  const notifier = new Notifier();
  const base = { store, queue, notifier, humanUserId: USER_ID, now: clock };
  const ui = { editor: { update: () => undefined }, log: silentLogger };
  const questions = new Questions({ ...base, ...ui });
  const taskInbox = new TaskInbox(store, clock);
  const inbox = new Inbox({ ...base, reactions: { add: vi.fn() }, questions, taskInbox });
  const taskSlack = new TaskSlack({
    store,
    service,
    queue,
    ...ui,
    humanUserId: USER_ID,
    now: clock,
  });
  const tasks = new TaskService(store, service, clock, taskSlack, (id) => notifier.notify(id));
  const records = new TaskStore(store, clock);
  const runs = new WorkerRunStore(store, clock);
  const creator = service.register({ platform: 'codex', purpose: 'Plan', project: PROJECT }).session
    .id;
  const dms: string[] = [];
  const notices: string[] = [];
  const approvals = new WorkerApprovals({
    store: asApprovalStore(store),
    slack: {
      sendApprovalDm: (_a, m) => (
        dms.push(m.text),
        store.enqueue({ target: '@me', text: m.text }).id
      ),
      postTaskThreadNotice: (_t, line) => void notices.push(line),
    },
    humanUserId: USER_ID,
    clock,
    log: silentLogger,
  });
  const config: BrokerConfig = {
    port: 4123,
    dataDir: realDataDir,
    tokens: { claude: TOKENS.claude, codex: TOKENS.codex },
    slack: { botToken: 'xoxb-test-bot', appToken: 'xapp-test-app', userId: USER_ID },
  };
  const scripts: FakeScript[] = [];
  const adapters: FakeAdapter[] = [];
  const deps: SupervisorDeps = {
    store,
    runs,
    tasks,
    taskSlack,
    service,
    config,
    inbox,
    taskInbox,
    notifier,
    questions,
    repos: new WorkerRepos([{ root: repoRoot, project: PROJECT }]),
    checkPolicy: vi.fn<() => Promise<void>>().mockResolvedValue(undefined),
    factory: async () => {
      const adapter = new FakeAdapter(scripts.shift() ?? {});
      adapters.push(adapter);
      return adapter;
    },
    now: clock,
    bridgeEntry: BRIDGE,
    port: config.port,
    log: silentLogger,
    worktreeManager: WORKTREES,
    worktreeLocks: store,
    workerApprovals: approvals,
    verifiedEditPlatforms: ['claude'],
  };
  const makeSupervisor = (overrides: Partial<SupervisorDeps> = {}) =>
    new WorkerSupervisor({ ...deps, ...overrides });
  const supervisor = makeSupervisor();
  return {
    root,
    repoRoot,
    dataDir: realDataDir,
    store,
    service,
    tasks,
    runs,
    records,
    notifier,
    adapters,
    scripts,
    dms,
    notices,
    approvals,
    supervisor,
    makeSupervisor,
    advanceMs: (ms: number) => {
      now = new Date(now.getTime() + ms);
    },
    newTask: (overrides: Partial<NewTask> = {}): TaskRecord => {
      const made = records.insertTask({
        createdBy: creator,
        title: 'Edit file',
        brief: 'Update src/app.ts.',
        targetSession: null,
        targetPlatform: 'claude',
        targetProject: PROJECT,
        mode: 'workspace_edit',
        approvalExpiresAt: new Date(now.getTime() + 8 * 60 * 60_000),
        ...overrides,
      });
      taskSlack.created(made);
      return must(records.getTask(made.id), 'task');
    },
    approve: (t: TaskRecord) =>
      must(records.decideApproval(t.id, 'approved', ACTOR.nick), 'approved'),
    outboxTexts: () =>
      (store.db.prepare('SELECT text FROM outbox ORDER BY id').all() as { text: string }[]).map(
        (r) => r.text,
      ),
    eventCount: (kind: string) =>
      Number(
        (
          store.db.prepare('SELECT COUNT(*) AS n FROM events WHERE kind = ?').get(kind) as {
            n: number;
          }
        ).n,
      ),
  };
}

let active: Awaited<ReturnType<typeof createHarness>> | undefined;
afterEach(async () => {
  if (!active) return;
  const h = active;
  active = undefined;
  await h.supervisor.stopAll();
  h.approvals.stop();
  h.store.close();
  await rm(h.root, { recursive: true, force: true });
});

// These tests run real git worktrees, up to 13 git processes for each worker, and
// they take about twice as long while the full suite runs on Windows (#461).
// A test that times out also leaves git holding its temp folder (EBUSY).
describe('WorkerSupervisor Wave 3 edit mode', { timeout: 30_000 }, () => {
  it('fails closed when unverified, gate omitted, repo unallowlisted, or review task', async () => {
    const h = (active = await createHarness());
    const task = h.newTask();
    const approved = h.approve(task);
    const defaultSup = h.makeSupervisor({ verifiedEditPlatforms: undefined });
    expect(defaultSup.canSpawnEdit(task)).toBe('not_verified');
    expect(() => defaultSup.spawnEdit(approved)).toThrow(EditSpawnRefusedError);
    await defaultSup.stopAll();
    const noGateSup = h.makeSupervisor({ workerApprovals: undefined });
    expect(noGateSup.canSpawnEdit(task)).toBe('unavailable');
    expect(() => noGateSup.spawnEdit(approved)).toThrow(EditSpawnRefusedError);
    await noGateSup.stopAll();
    expect(h.supervisor.canSpawnEdit(h.newTask({ targetProject: 'other-repo' }))).toBe('no_repo');
    expect(h.supervisor.canSpawnEdit(h.newTask({ targetPlatform: 'codex' }))).toBe('not_verified');
    expect(
      h.supervisor.canSpawnEdit(
        h.newTask({
          kind: 'review',
          review: {
            repo: 'nickmagruder/agent-bus',
            prNumber: 1,
            headSha: 'a'.repeat(40),
            authorPlatform: 'codex',
            attempts: [],
          },
        }),
      ),
    ).toBe('read_only_only');
    expect(h.store.listActiveWorktreeLocks()).toEqual([]);
  });

  it('acquires exclusive worktree_locks, refuses contention, and rolls back cleanly', async () => {
    const h = (active = await createHarness());
    const pendingTask = h.newTask();
    const expectedPath = resolveWorktreePath(h.dataDir, PROJECT, pendingTask.id);
    const holderTask = h.newTask();
    const holder = h.service.registerWorker({
      platform: 'claude',
      project: PROJECT,
      taskId: holderTask.id,
    }).session;
    const holderRun = h.runs.insert({
      taskId: holderTask.id,
      sessionId: holder.id,
      platform: 'claude',
      mode: 'workspace_edit',
      repoRoot: h.repoRoot,
      worktreePath: expectedPath,
    });
    h.runs.move(holderRun.id, 'starting', 'failed', { reason: 'done' });
    h.store.acquireWorktreeLock({
      worktreePath: expectedPath,
      repoRoot: h.repoRoot,
      taskId: holderTask.id,
      workerRunId: holderRun.id,
      branch: `worker/${holderTask.id}`,
    });
    expect(h.supervisor.canSpawnEdit(pendingTask)).toBe('worktree_locked');
    expect(() => h.supervisor.spawnEdit(h.approve(pendingTask))).toThrow(
      expect.objectContaining({ refusal: 'worktree_locked' }),
    );
    expect(h.runs.forTask(pendingTask.id)).toEqual([]);
    expect(h.records.getTask(pendingTask.id)?.holder).toBeNull();
    expect(h.store.getActiveWorktreeLock(expectedPath)?.workerRunId).toBe(holderRun.id);
  });

  it('routes requestPermission via classifyAcpApproval scoped to worktreeRoot and WorkerApprovals', async () => {
    const h = (active = await createHarness());
    let releaseTurn!: () => void;
    const turnDone = new Promise<void>((r) => (releaseTurn = r));
    h.scripts.push({
      prompt: turnDone.then(() => ({ stopReason: 'end_turn', text: 'done', truncated: false })),
    });
    const task = h.approve(h.newTask());
    const spawned = h.supervisor.spawnEdit(task);
    await waitFor(() => Boolean(h.adapters[0]?.startOptions));
    const startOpts = must(must(h.adapters[0], 'adapter').startOptions, 'startOptions');
    expect(startOpts.mode).toBe('workspace_edit');
    expect(startOpts.cwd).toBe(spawned.worktreePath);
    for (const flag of BANNED_BYPASS_FLAGS)
      expect(JSON.stringify(startOpts.mcpServers)).not.toContain(flag);
    const onPermission = must(startOpts.onPermission, 'onPermission');

    expect(await onPermission(editReq(path.join(h.repoRoot, 'src', 'app.ts')))).toBe('reject_once');
    expect(h.notices[0]).toContain(`node scripts/resume-worker.ts ${task.id}`);
    expect(await onPermission(editReq(path.join(spawned.worktreePath, 'package.json')))).toBe(
      'reject_once',
    );
    expect(await onPermission(shellReq('git push origin main'))).toBe('reject_once');
    expect(h.dms).toHaveLength(0);
    expect(h.notices).toHaveLength(3);
    expect(h.store.waitingWorkerApprovals(spawned.runId)).toEqual([]);

    const wtFile = path.join(spawned.worktreePath, 'src', 'app.ts');
    const pendingApprove = onPermission(editReq(wtFile));
    await waitFor(() => h.dms.length === 1);
    const w1 = must(h.store.waitingWorkerApprovals(spawned.runId)[0], 'w1');
    expect(h.approvals.decideByButton(w1.id, 'approve', USER_ID)).toBe('approved');
    expect(await pendingApprove).toBe('allow_once');

    const pendingDeny = onPermission(editReq(wtFile));
    await waitFor(() => h.dms.length === 2);
    const w2 = must(h.store.waitingWorkerApprovals(spawned.runId)[0], 'w2');
    expect(h.approvals.decideByButton(w2.id, 'deny', USER_ID)).toBe('denied');
    expect(await pendingDeny).toBe('reject_once');

    releaseTurn();
    await waitFor(() => h.eventCount('worker.worktree_removed') === 1);
    expect(h.runs.get(spawned.runId)?.state).toBe('completed');
    expect(h.store.getActiveWorktreeLock(spawned.worktreePath)).toBeUndefined();
    expect(await exists(spawned.worktreePath)).toBe(false);
  });

  it('cleans up clean worktrees and releases locks on exit, crash, and cancel', async () => {
    const h = (active = await createHarness());
    let expectedRemoved = 0;
    for (const scenario of ['completed', 'failed', 'canceled'] as const) {
      const task = h.approve(h.newTask());
      if (scenario === 'failed') h.scripts.push({ prompt: new Error('boom') });
      if (scenario === 'canceled') h.scripts.push({ prompt: 'hang' });
      const spawned = h.supervisor.spawnEdit(task);
      if (scenario === 'canceled') {
        await waitFor(() => h.runs.get(spawned.runId)?.state === 'running');
        await h.supervisor.cancelForTask(task.id, 'canceled by test');
      }
      expectedRemoved += 1;
      await waitFor(() => h.eventCount('worker.worktree_removed') === expectedRemoved);
      expect(h.runs.get(spawned.runId)?.state).toBe(scenario);
      expect(h.runs.get(spawned.runId)?.worktreePath).toBe(spawned.worktreePath);
      expect(await exists(spawned.worktreePath)).toBe(false);
      expect(h.store.getActiveWorktreeLock(spawned.worktreePath)).toBeUndefined();
    }
  });

  it('preserves dirty worktree and lock on exit and keeps lock across hibernation', async () => {
    const h = (active = await createHarness());
    let resolveTurn!: (r: WorkerTurnResult) => void;
    const turnPromise = new Promise<WorkerTurnResult>((r) => (resolveTurn = r));
    const task = h.approve(h.newTask());
    h.scripts.push({
      onPrompt: () => {
        const run = must(h.runs.forTask(task.id)[0], 'run');
        const wt = must(run.worktreePath, 'worktreePath');
        expect(h.supervisor.hibernate(run.sessionId, 'question')).toBe(true);
        void writeFile(path.join(wt, 'src', 'app.ts'), 'export const value = 2;\n').then(() =>
          resolveTurn({ stopReason: 'end_turn', text: 'asking', truncated: false }),
        );
      },
      prompt: turnPromise,
      resume: [{ stopReason: 'end_turn', text: 'done dirty', truncated: false }],
    });
    const spawned = h.supervisor.spawnEdit(task);
    await waitFor(() => h.runs.get(spawned.runId)?.state === 'hibernated');
    expect(await exists(spawned.worktreePath)).toBe(true);
    expect(h.store.getActiveWorktreeLock(spawned.worktreePath)?.workerRunId).toBe(spawned.runId);
    const run = must(h.runs.get(spawned.runId), 'hibernated run');
    h.store.addToInbox({
      sessionId: run.sessionId,
      slackUser: USER_ID,
      body: 'Go ahead',
      slackChannelId: 'D1',
      slackTs: '123.456',
    });
    h.notifier.notify(run.sessionId);
    await waitFor(() => h.eventCount('worker.worktree_preserved') === 1);
    expect(h.runs.get(spawned.runId)?.state).toBe('completed');
    expect(await readFile(path.join(spawned.worktreePath, 'src', 'app.ts'), 'utf8')).toContain(
      'value = 2',
    );
    expect(h.store.getActiveWorktreeLock(spawned.worktreePath)?.workerRunId).toBe(spawned.runId);
    expect(
      h.outboxTexts().some((t) => t.includes(`node scripts/resume-worker.ts ${task.id}`)),
    ).toBe(true);
  });

  it('refuses workspace_edit in AcpWorkerAdapter without onPermission', async () => {
    const h = (active = await createHarness());
    const adapter = new AcpWorkerAdapter({
      profile: claudeProfile,
      command: {
        platform: 'claude',
        file: process.execPath,
        args: ['-e', 'process.exit(0)'],
        extraEnv: {},
        verified: true,
      },
      env: workerEnv('claude'),
      spawn: directSpawn,
    });
    await expect(
      adapter.start({
        cwd: h.repoRoot,
        mode: 'workspace_edit',
        mcpServers: [],
        ownToken: TOKENS.claude,
        secrets: [TOKENS.claude],
      }),
    ).rejects.toThrow(/workspace_edit mode requires onPermission/);
  });

  it('skips cleanupWorktree when owned is false or run is in unended, and cleans up in endUnended', async () => {
    const h = (active = await createHarness());
    h.scripts.push({ prompt: 'hang' });
    const t1 = h.approve(h.newTask());
    const s1 = h.supervisor.spawnEdit(t1);
    await waitFor(() => h.runs.get(s1.runId)?.state === 'running');
    expect(await exists(s1.worktreePath)).toBe(true);
    h.runs.move(s1.runId, 'running', 'canceled', { reason: 'already final' });
    await h.supervisor.cancelForTask(t1.id, 'late cancel');
    expect(h.eventCount('worker.worktree_removed')).toBe(0);
    expect(h.eventCount('worker.worktree_preserved')).toBe(0);
    expect(h.store.getActiveWorktreeLock(s1.worktreePath)?.workerRunId).toBe(s1.runId);

    const cancelSpy = vi.spyOn(h.approvals, 'cancelForRun');
    const failSpy = vi.spyOn(h.tasks, 'failForWorker').mockImplementationOnce(() => {
      throw new Error('store refused');
    });
    h.scripts.push({ prompt: 'hang' });
    const t2 = h.approve(h.newTask());
    const s2 = h.supervisor.spawnEdit(t2);
    await waitFor(() => h.runs.get(s2.runId)?.state === 'running');
    await h.supervisor.cancelForTask(t2.id, 'canceled while db busy');
    expect(failSpy).toHaveBeenCalledTimes(1);
    expect(h.runs.get(s2.runId)?.state).toBe('running');
    expect(await exists(s2.worktreePath)).toBe(true);
    expect(h.store.getActiveWorktreeLock(s2.worktreePath)?.workerRunId).toBe(s2.runId);
    expect(h.eventCount('worker.worktree_removed')).toBe(0);

    cancelSpy.mockClear();
    h.supervisor.tick();
    await waitFor(() => h.eventCount('worker.worktree_removed') === 1);
    expect(h.runs.get(s2.runId)?.state).toBe('canceled');
    expect(cancelSpy).toHaveBeenCalledWith(s2.runId, 'canceled');
    expect(await exists(s2.worktreePath)).toBe(false);
    expect(h.store.getActiveWorktreeLock(s2.worktreePath)).toBeUndefined();
  });

  it('decideExpiry cleans up clean worktrees on Release and preserves dirty worktrees on Cancel', async () => {
    const h = (active = await createHarness());
    const cancelSpy = vi.spyOn(h.approvals, 'cancelForRun');

    // Clean worktree -> Release
    let resolveClean!: (r: WorkerTurnResult) => void;
    const cleanTask = h.approve(h.newTask());
    h.scripts.push({
      onPrompt: () => {
        const run = must(h.runs.forTask(cleanTask.id)[0], 'clean run');
        expect(h.supervisor.hibernate(run.sessionId, 'question')).toBe(true);
        resolveClean({ stopReason: 'end_turn', text: 'waiting', truncated: false });
      },
      prompt: new Promise<WorkerTurnResult>((r) => (resolveClean = r)),
    });
    const sClean = h.supervisor.spawnEdit(cleanTask);
    await waitFor(() => h.runs.get(sClean.runId)?.state === 'hibernated');
    h.advanceMs(25 * 60 * 60_000);
    h.supervisor.tick();
    const cleanRun = must(h.runs.get(sClean.runId), 'clean hibernated run');
    const cleanWait = must(cleanRun.hibernateExpiresAt, 'clean wait');
    expect(h.runs.expiryPost(cleanRun)).toBeDefined();
    expect(h.supervisor.decideExpiry(sClean.runId, 'release', USER_ID, cleanWait)).toBe('released');
    await waitFor(() => h.eventCount('worker.worktree_removed') === 1);
    expect(h.runs.get(sClean.runId)?.state).toBe('canceled');
    expect(h.records.getTask(cleanTask.id)?.state).toBe('submitted');
    expect(cancelSpy).toHaveBeenCalledWith(sClean.runId, 'canceled');
    expect(await exists(sClean.worktreePath)).toBe(false);
    expect(h.store.getActiveWorktreeLock(sClean.worktreePath)).toBeUndefined();

    // Dirty worktree -> Cancel
    let resolveDirty!: (r: WorkerTurnResult) => void;
    const dirtyTask = h.approve(h.newTask());
    h.scripts.push({
      onPrompt: () => {
        const run = must(h.runs.forTask(dirtyTask.id)[0], 'dirty run');
        const wt = must(run.worktreePath, 'dirty worktreePath');
        expect(h.supervisor.hibernate(run.sessionId, 'question')).toBe(true);
        void writeFile(path.join(wt, 'src', 'app.ts'), 'export const value = 99;\n').then(() =>
          resolveDirty({ stopReason: 'end_turn', text: 'waiting dirty', truncated: false }),
        );
      },
      prompt: new Promise<WorkerTurnResult>((r) => (resolveDirty = r)),
    });
    const sDirty = h.supervisor.spawnEdit(dirtyTask);
    await waitFor(() => h.runs.get(sDirty.runId)?.state === 'hibernated');
    h.advanceMs(25 * 60 * 60_000);
    h.supervisor.tick();
    const dirtyRun = must(h.runs.get(sDirty.runId), 'dirty hibernated run');
    const dirtyWait = must(dirtyRun.hibernateExpiresAt, 'dirty wait');
    expect(h.runs.expiryPost(dirtyRun)).toBeDefined();
    expect(h.supervisor.decideExpiry(sDirty.runId, 'cancel', USER_ID, dirtyWait)).toBe('canceled');
    await waitFor(() => h.eventCount('worker.worktree_preserved') === 1);
    expect(h.runs.get(sDirty.runId)?.state).toBe('canceled');
    expect(h.records.getTask(dirtyTask.id)?.state).toBe('canceled');
    expect(cancelSpy).toHaveBeenCalledWith(sDirty.runId, 'canceled');
    expect(await exists(sDirty.worktreePath)).toBe(true);
    expect(h.store.getActiveWorktreeLock(sDirty.worktreePath)?.workerRunId).toBe(sDirty.runId);
    expect(
      h.outboxTexts().some((t) => t.includes(`node scripts/resume-worker.ts ${dirtyTask.id}`)),
    ).toBe(true);
  });
});
