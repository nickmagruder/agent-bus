import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LIVE_DISPATCH_MODE,
  executeLiveDispatch,
  LIVE_DISPATCH_LIMITS,
  LIVE_DISPATCH_MODES,
  planLiveDispatch,
  type LiveDispatchExecuteDeps,
  type LiveDispatchItemStore,
  type LiveDispatchLimits,
  type LiveDispatchLock,
  type LiveDispatchMode,
  type LiveDispatchPlanInput,
  type LiveDispatchRoute,
  type LiveDispatchSkipReason,
  type LiveDispatchTaskPayload,
  type LiveDispatchWorkItem,
  type TaskCreator,
} from '../../src/broker/dispatch-live.ts';

const SECRET = 'abk_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
const lock = (o: Partial<LiveDispatchLock> = {}): LiveDispatchLock => ({
  holderSessionId: 'claude/clankers/a1b2',
  holderPlatform: 'claude',
  epoch: 7,
  live: true,
  ...o,
});
const item = (o: Partial<LiveDispatchWorkItem> = {}): LiveDispatchWorkItem => ({
  id: 'w-001',
  title: 'Add standalone planner tests',
  brief: 'Orient, then implement Part 1 in a worktree.',
  project: 'Agent Bus',
  mode: 'workspace_edit',
  createdBy: 'claude/clankers/a1b2',
  state: 'queued',
  lockEpoch: 7,
  workType: 'feature',
  workTier: 'standard',
  issueRef: 'NickMagruder/Agent-Bus#409',
  ...o,
});
const route = (o: Partial<LiveDispatchRoute> = {}): LiveDispatchRoute[] => [
  { platform: 'codex', eligible: true, ...o },
];
const routes = (): LiveDispatchRoute[] => [
  ...route({
    model: 'gpt-5.4',
    effort: 'high',
    estimate: { window: '5-hour', percent: 25, tokens: 12000 },
    score: 42,
  }),
  { platform: 'antigravity', eligible: true, score: 30 },
];
const input = (o: Partial<LiveDispatchPlanInput> = {}): LiveDispatchPlanInput => ({
  mode: 'on',
  lock: lock(),
  item: item(),
  rankedRoutes: routes(),
  ...o,
});
const makeDeps = () => ({
  createTask: vi.fn<TaskCreator>(() => Promise.resolve({ taskId: 't-abc123' })),
  store: {
    getOpenTaskId: vi.fn(() => null as string | null),
    recordCreatedTask: vi.fn(() => undefined),
    holdItem: vi.fn(() => undefined),
  },
});
const run = (ov: Partial<LiveDispatchPlanInput> = {}, deps: LiveDispatchExecuteDeps = makeDeps()) =>
  executeLiveDispatch(input(ov), deps);
const ownRoute = { rankedRoutes: route({ platform: 'claude' }) };
const rawItem = (o: Record<string, unknown>) =>
  ({ ...item(), ...o }) as unknown as LiveDispatchWorkItem;
const itm = (o: Partial<LiveDispatchWorkItem>) => ({ item: item(o) });
const lk = (o: Partial<LiveDispatchLock>) => ({ lock: lock(o) });
const lim = (o: LiveDispatchLimits) => ({ limits: o });
const rt = (o: Partial<LiveDispatchRoute>) => ({ rankedRoutes: route(o) });
const errOf = (stage: string, errorCode: string, errorMessage?: string) => ({
  status: 'error',
  stage,
  errorCode,
  ...(errorMessage ? { errorMessage } : {}),
});
const skipOf = (reason: LiveDispatchSkipReason, existingTaskId?: string) => ({
  status: 'skipped',
  itemId: 'w-001',
  reason,
  ...(existingTaskId ? { existingTaskId } : {}),
});

describe('dispatch-live planner and executor (#409 Part 1)', () => {
  it('defaults mode to off and gates creation strictly to on', async () => {
    expect(DEFAULT_LIVE_DISPATCH_MODE).toBe('off');
    expect(LIVE_DISPATCH_MODES).toEqual(['off', 'shadow', 'on']);
    expect(LIVE_DISPATCH_LIMITS.maxWriters).toBe(3);

    const modes: readonly LiveDispatchMode[] = ['off', 'shadow', 'live' as LiveDispatchMode];
    for (const mode of modes) {
      const deps = makeDeps();
      expect(await run({ mode }, deps)).toEqual(skipOf('mode_disabled'));
      expect(deps.createTask).not.toHaveBeenCalled();
    }
    expect(await run({ mode: 'off', ...itm({ id: SECRET }) })).toEqual({
      status: 'skipped',
      itemId: '[redacted]',
      reason: 'mode_disabled',
    });
  });

  it('hands back own-platform winners with race checks and required holdItem', async () => {
    const deps = makeDeps();
    expect(await run(ownRoute, deps)).toEqual({
      status: 'handed_back',
      itemId: 'w-001',
      reason: 'own_platform',
      platform: 'claude',
      targetState: 'held',
    });
    expect(deps.createTask).not.toHaveBeenCalled();
    expect(deps.store.holdItem).toHaveBeenCalledWith('w-001', 'own_platform', {
      platform: 'claude',
      lockEpoch: 7,
    });
    const creatorWin = {
      ...lk({ holderSessionId: 'antigravity/clankers/b2c3', holderPlatform: 'antigravity' }),
      ...itm({ createdBy: 'codex/clankers/c3d4' }),
      ...rt({}),
    };
    expect(planLiveDispatch(input(creatorWin)).action).toBe('hand_back');

    const racedDeps = makeDeps();
    racedDeps.store.getOpenTaskId.mockReturnValueOnce('t-existing');
    expect(await run(ownRoute, racedDeps)).toEqual(skipOf('already_has_open_task', 't-existing'));
    expect(racedDeps.store.holdItem).not.toHaveBeenCalled();

    const lockRaced = makeDeps();
    const lockRes = await run(ownRoute, { ...lockRaced, readLock: () => lock({ epoch: 8 }) });
    expect(lockRes).toEqual(skipOf('lock_changed'));
    expect(lockRaced.store.holdItem).not.toHaveBeenCalled();

    const noHold = makeDeps();
    const storeWithoutHold = {
      getOpenTaskId: noHold.store.getOpenTaskId,
      recordCreatedTask: noHold.store.recordCreatedTask,
    } as unknown as LiveDispatchItemStore;
    const missingRes = await run(ownRoute, {
      createTask: noHold.createTask,
      store: storeWithoutHold,
    });
    expect(missingRes).toMatchObject(errOf('hold_item', 'store_error'));

    deps.store.holdItem.mockImplementationOnce(() => {
      throw new Error(`hold failed ${SECRET}`);
    });
    const failRes = await run(ownRoute, deps);
    expect(failRes).toMatchObject(errOf('hold_item', 'store_error', 'Failed to hold work item.'));
  });

  it('skips idempotently when item or store already has an open task', async () => {
    expect(planLiveDispatch(input(itm({ openTaskId: 't-old' })))).toEqual({
      action: 'skip',
      itemId: 'w-001',
      reason: 'already_has_open_task',
      existingTaskId: 't-old',
    });
    const deps = makeDeps();
    deps.store.getOpenTaskId.mockReturnValueOnce('t-race');
    expect(await run({}, deps)).toEqual(skipOf('already_has_open_task', 't-race'));
    expect(deps.createTask).not.toHaveBeenCalled();

    deps.store.getOpenTaskId.mockReturnValueOnce(SECRET);
    const leaked = await run({}, deps);
    expect(leaked.status).toBe('refused');
    if (leaked.status === 'refused') expect(leaked.message).not.toContain(SECRET);
  });

  it('skips fail-closed for state, lock, limits, routes, and post-await lock mutation', async () => {
    const bogusPlat = 'bogus' as LiveDispatchLock['holderPlatform'];
    const cases: Array<[Partial<LiveDispatchPlanInput>, LiveDispatchSkipReason]> = [
      [itm({ state: 'held' }), 'item_not_queued'],
      [{ item: rawItem({ state: undefined }) }, 'item_not_queued'],
      [{ lock: null }, 'no_live_lock'],
      [lk({ live: false }), 'no_live_lock'],
      [lk({ holderSessionId: '   ' }), 'no_live_lock'],
      [lk({ holderPlatform: bogusPlat }), 'no_live_lock'],
      [lk({ holderSessionId: 'codex/clankers/a1b2', holderPlatform: 'claude' }), 'no_live_lock'],
      [lk({ holderSessionId: SECRET }), 'no_live_lock'],
      [lk({ epoch: 0 }), 'no_live_lock'],
      [lk({ epoch: 1.5 }), 'no_live_lock'],
      [lk({ epoch: 8 }), 'lock_epoch_mismatch'],
      [{ item: rawItem({ lockEpoch: null }) }, 'lock_epoch_mismatch'],
      [lim({ awaitingApprovalCount: 3 }), 'approval_limit_reached'],
      [lim({ awaitingApprovalCount: Number.NaN }), 'approval_limit_reached'],
      [lim({ awaitingApprovalCount: -1 }), 'approval_limit_reached'],
      [lim({ maxAwaitingApproval: 1.5 }), 'approval_limit_reached'],
      [lim({ activeWriters: 3 }), 'writer_limit_reached'],
      [lim({ activeWriters: Number.NaN }), 'writer_limit_reached'],
      [lim({ activeWriters: 3, maxWriters: 4 }), 'writer_limit_reached'],
      [lim({ activeWriters: 2, maxWriters: 2 }), 'writer_limit_reached'],
      [lim({ activeWriterProjects: new Set(['Agent Bus']) }), 'project_writer_busy'],
      [lim({ activeWriterProjects: new Set(['!!!']) }), 'project_writer_busy'],
      [rt({ eligible: false }), 'no_eligible_route'],
      [rt({ platform: bogusPlat }), 'invalid_route'],
    ];
    for (const [ov, reason] of cases) {
      expect(planLiveDispatch(input(ov))).toEqual({ action: 'skip', itemId: 'w-001', reason });
    }
    const readOnly = {
      ...itm({ mode: 'read_only' }),
      ...lim({ activeWriters: 3, activeWriterProjects: new Set(['Agent Bus']) }),
    };
    expect(planLiveDispatch(input(readOnly)).action).toBe('create_task');
    expect(planLiveDispatch(input(lim({ activeWriters: 1, maxWriters: 2 }))).action).toBe(
      'create_task',
    );

    // Mutate input.lock during getOpenTaskId await: snapshot must still trigger readLock().
    const mutableLock = lock();
    const mutDeps = makeDeps();
    mutDeps.store.getOpenTaskId.mockImplementationOnce(() => {
      mutableLock.live = false;
      mutableLock.epoch = 99;
      return null;
    });
    const readLock = vi.fn(() => lock({ epoch: 99 }));
    expect(await run({ lock: mutableLock }, { ...mutDeps, readLock })).toEqual(
      skipOf('lock_changed'),
    );
    expect(readLock).toHaveBeenCalledTimes(1);
    expect(mutDeps.createTask).not.toHaveBeenCalled();

    const holderSwap = makeDeps();
    const swaps = [
      lock({ holderSessionId: 'claude/other/9999' }),
      lock({ holderSessionId: 'codex/clankers/a1b2', holderPlatform: 'codex' }),
      null,
    ];
    for (const next of swaps) {
      expect(await run({}, { ...holderSwap, readLock: () => next })).toEqual(
        skipOf('lock_changed'),
      );
    }
    expect(holderSwap.createTask).not.toHaveBeenCalled();
  });

  it('creates once with a frozen sanitized payload and never auto-approves', async () => {
    const deps = makeDeps();
    const dirty = rawItem({
      title: '  Add planner  ',
      auto_approved: true,
      spawn_worker: true,
      to_session: 'codex/agent-bus/1111',
    });
    const expected: LiveDispatchTaskPayload = {
      to_platform: 'codex',
      to_project: 'agent-bus',
      title: 'Add planner',
      brief: 'Orient, then implement Part 1 in a worktree.',
      mode: 'workspace_edit',
      work_type: 'feature',
      tier: 'standard',
      issue: 'nickmagruder/agent-bus#409',
      model: 'gpt-5.4',
      effort: 'high',
      estimate: { window: '5-hour', percent: 25, tokens: 12000 },
    };
    const rankedRoutes = [{ platform: 'copilot' as const, eligible: false }, ...routes()];
    expect(await run({ item: dirty, rankedRoutes }, deps)).toEqual({
      status: 'created',
      itemId: 'w-001',
      taskId: 't-abc123',
      lockEpoch: 7,
      payload: expected,
    });
    const [sent, ctx] = deps.createTask.mock.calls[0] ?? [];
    expect(Object.isFrozen(sent)).toBe(true);
    expect(Object.isFrozen(sent?.estimate)).toBe(true);
    expect(sent).not.toHaveProperty('auto_approved');
    expect(sent).not.toHaveProperty('spawn_worker');
    expect(sent).not.toHaveProperty('to_session');
    expect(ctx).toEqual({ itemId: 'w-001', lockEpoch: 7, createdBy: 'claude/clankers/a1b2' });
    expect(deps.store.recordCreatedTask).toHaveBeenCalledWith('w-001', 't-abc123', {
      platform: 'codex',
      lockEpoch: 7,
    });
  });

  it('refuses secrets and invalid payloads before limits/hand_back without echoing', async () => {
    const secretCases: Array<Partial<LiveDispatchPlanInput>> = [
      itm({ id: SECRET }),
      itm({ openTaskId: SECRET }),
      itm({ createdBy: SECRET }),
      itm({ project: SECRET }),
      itm({ brief: `Use ${SECRET}` }),
      itm({ title: `Key ${SECRET}` }),
      itm({ issueRef: `owner/repo#1 ${SECRET}` }),
      rt({ model: SECRET }),
      rt({ effort: SECRET }),
      rt({ estimate: { window: SECRET, percent: 1 } }),
    ];
    for (const ov of secretCases) {
      const deps = makeDeps();
      const res = await run(ov, deps);
      expect(res.status).toBe('refused');
      if (res.status === 'refused') {
        expect(res.reason).toBe('secret_in_text');
        expect(res.message).not.toContain(SECRET);
        expect(res.itemId).not.toContain(SECRET);
      }
      expect(deps.createTask).not.toHaveBeenCalled();
    }

    const badCases: Array<Partial<LiveDispatchPlanInput>> = [
      itm({ createdBy: 'codex' }),
      itm({ createdBy: '' }),
      { ...itm({ project: '!!!' }), ...lim({ activeWriterProjects: new Set(['misc']) }) },
      { item: rawItem({ mode: 'invalid' }), ...ownRoute },
      itm({ title: 'a\nb' }),
      itm({ title: 'x'.repeat(121) }),
      itm({ brief: '   ' }),
      itm({ brief: 'x'.repeat(4001) }),
      { item: rawItem({ workType: 'bad' }) },
      { item: rawItem({ workTier: 'bad' }) },
      itm({ issueRef: 'not-an-issue' }),
      rt({ model: 'BAD MODEL' }),
      rt({ effort: 'BAD EFFORT' }),
      rt({ estimate: { window: '5-hour' } }),
      rt({ estimate: { window: 'x'.repeat(41), percent: 1 } }),
      rt({ estimate: { window: 'bad!', percent: 1 } }),
      rt({ estimate: { window: '5-hour', percent: 101 } }),
      rt({ estimate: { window: '5-hour', percent: -1 } }),
      rt({ estimate: { window: '5-hour', percent: Infinity } }),
      rt({ estimate: { tokens: 1.5 } }),
      rt({ estimate: { tokens: -1 } }),
    ];
    for (const ov of badCases) {
      const act = planLiveDispatch(input(ov));
      expect(act.action).toBe('refuse');
      if (act.action === 'refuse') expect(act.reason).toBe('invalid_payload');
    }
    const okMisc = {
      ...itm({ project: 'misc', workType: null, workTier: null, issueRef: null }),
      ...rt({ estimate: { tokens: 0 } }),
    };
    expect(planLiveDispatch(input(okMisc)).action).toBe('create_task');
  });

  it('returns sanitized errors across open-task, lock, creator, task-ID, and store failures', async () => {
    const openErr = makeDeps();
    openErr.store.getOpenTaskId.mockImplementationOnce(() => {
      throw new Error(`db ${SECRET}`);
    });
    const openMsg = 'Failed to check existing open task.';
    expect(await run({}, openErr)).toMatchObject(errOf('check_open_task', 'store_error', openMsg));
    expect(openErr.createTask).not.toHaveBeenCalled();

    const lockErr = makeDeps();
    const lockThrow = () => {
      throw new Error('lock down');
    };
    expect(await run({}, { ...lockErr, readLock: lockThrow })).toMatchObject(
      errOf('check_lock', 'lock_error', 'lock down'),
    );
    expect(lockErr.createTask).not.toHaveBeenCalled();

    const errCases: Array<[unknown, string]> = [
      [new Error('   '), 'Task creator failed.'],
      [42, 'Task creator failed.'],
      [new Error('x'.repeat(250)), 'x'.repeat(200)],
    ];
    for (const [thrown, expectedMsg] of errCases) {
      const d = makeDeps();
      d.createTask.mockRejectedValueOnce(thrown as Error);
      expect(await run({}, d)).toMatchObject(errOf('create_task', 'creator_error', expectedMsg));
    }

    const badIds = [
      null,
      { taskId: '' },
      { taskId: 'bad id' },
      { taskId: 'a\x00b' },
      { taskId: 't'.repeat(65) },
      { taskId: SECRET },
    ];
    for (const badResult of badIds) {
      const d = makeDeps();
      d.createTask.mockResolvedValueOnce(badResult as unknown as { taskId: string });
      expect(await run({}, d)).toMatchObject(errOf('create_task', 'invalid_task_id'));
      expect(d.store.recordCreatedTask).not.toHaveBeenCalled();
    }
    const t4 = makeDeps();
    t4.store.recordCreatedTask.mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });
    expect(await run({}, t4)).toMatchObject({
      ...errOf('record_task', 'store_error'),
      taskId: 't-abc123',
    });
  });
});
