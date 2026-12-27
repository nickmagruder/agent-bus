import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_LIVE_DISPATCH_MODE,
  executeLiveDispatch,
  LIVE_DISPATCH_LIMITS,
  LIVE_DISPATCH_MODES,
  planLiveDispatch,
  type LiveDispatchLock,
  type LiveDispatchMode,
  type LiveDispatchPlanInput,
  type LiveDispatchRoute,
  type LiveDispatchSkipReason,
  type LiveDispatchTaskPayload,
  type LiveDispatchWorkItem,
  type TaskCreator,
} from '../../src/broker/dispatch-live.ts';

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

const routes = (): LiveDispatchRoute[] => [
  {
    platform: 'codex',
    eligible: true,
    model: 'gpt-5.4',
    effort: 'high',
    estimate: { window: '5-hour', percent: 25, tokens: 12000 },
    score: 42,
  },
  { platform: 'antigravity', eligible: true, score: 30 },
];

const input = (o: Partial<LiveDispatchPlanInput> = {}): LiveDispatchPlanInput => ({
  mode: 'live',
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

describe('dispatch-live planner and executor (#409 Part 1)', () => {
  it('defaults mode to off and gates creation strictly to live', async () => {
    expect(DEFAULT_LIVE_DISPATCH_MODE).toBe('off');
    expect(LIVE_DISPATCH_MODES).toEqual(['off', 'shadow', 'live']);
    expect(LIVE_DISPATCH_LIMITS.maxWriters).toBe(3);

    const modes: readonly LiveDispatchMode[] = ['off', 'shadow', 'on' as LiveDispatchMode];
    for (const mode of modes) {
      const deps = makeDeps();
      const res = await executeLiveDispatch(input({ mode }), deps);
      expect(res).toEqual({ status: 'skipped', itemId: 'w-001', reason: 'mode_disabled' });
      expect(deps.createTask).not.toHaveBeenCalled();
      expect(deps.store.recordCreatedTask).not.toHaveBeenCalled();
    }
  });

  it('hands back own-platform winners as held and handles hold errors', async () => {
    const deps = makeDeps();
    const res = await executeLiveDispatch(
      input({ rankedRoutes: [{ platform: 'claude', eligible: true }] }),
      deps,
    );
    expect(res).toEqual({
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

    const creatorMatch = planLiveDispatch(
      input({
        lock: lock({ holderPlatform: 'antigravity' }),
        item: item({ createdBy: 'codex/clankers/c3d4' }),
        rankedRoutes: [{ platform: 'codex', eligible: true }],
      }),
    );
    expect(creatorMatch.action).toBe('hand_back');

    deps.store.holdItem.mockImplementationOnce(() => {
      throw new Error('hold failed abk_123456789012345678901234');
    });
    const failed = await executeLiveDispatch(
      input({ rankedRoutes: [{ platform: 'claude', eligible: true }] }),
      deps,
    );
    expect(failed).toMatchObject({
      status: 'error',
      stage: 'hold_item',
      errorMessage: 'Failed to hold work item.',
    });
  });

  it('skips idempotently when item or store already has an open task', async () => {
    expect(planLiveDispatch(input({ item: item({ openTaskId: 't-old' }) }))).toEqual({
      action: 'skip',
      itemId: 'w-001',
      reason: 'already_has_open_task',
      existingTaskId: 't-old',
    });

    const deps = makeDeps();
    deps.store.getOpenTaskId.mockReturnValueOnce('t-race');
    const res = await executeLiveDispatch(input(), deps);
    expect(res).toEqual({
      status: 'skipped',
      itemId: 'w-001',
      reason: 'already_has_open_task',
      existingTaskId: 't-race',
    });
    expect(deps.createTask).not.toHaveBeenCalled();
    expect(deps.store.recordCreatedTask).not.toHaveBeenCalled();
  });

  it('skips for state, lock, limits (edits only), routes, and lock races', async () => {
    const cases: Array<[Partial<LiveDispatchPlanInput>, LiveDispatchSkipReason]> = [
      [{ item: item({ state: 'held' }) }, 'item_not_queued'],
      [{ lock: lock({ live: false }) }, 'no_live_lock'],
      [{ lock: lock({ epoch: 8 }) }, 'lock_epoch_mismatch'],
      [{ limits: { awaitingApprovalCount: 3 } }, 'approval_limit_reached'],
      [{ limits: { activeWriters: 3 } }, 'writer_limit_reached'],
      [{ limits: { activeWriterProjects: new Set(['agent-bus']) } }, 'project_writer_busy'],
      [{ rankedRoutes: [{ platform: 'codex', eligible: false }] }, 'no_eligible_route'],
    ];
    for (const [override, reason] of cases) {
      expect(planLiveDispatch(input(override))).toEqual({
        action: 'skip',
        itemId: 'w-001',
        reason,
      });
    }
    const readOnly = planLiveDispatch(
      input({
        item: item({ mode: 'read_only' }),
        limits: { activeWriters: 3, activeWriterProjects: new Set(['agent-bus']) },
      }),
    );
    expect(readOnly.action).toBe('create_task');

    const deps = makeDeps();
    for (const next of [lock({ epoch: 8 }), null]) {
      const res = await executeLiveDispatch(input(), { ...deps, readLock: () => next });
      expect(res).toEqual({ status: 'skipped', itemId: 'w-001', reason: 'lock_changed' });
    }
    expect(deps.createTask).not.toHaveBeenCalled();
  });

  it('creates once with a frozen sanitized payload and never auto-approves', async () => {
    const deps = makeDeps();
    const dirty = {
      ...item({ title: '  Add planner  ' }),
      auto_approved: true,
      spawn_worker: true,
      to_session: 'codex/agent-bus/1111',
    } as LiveDispatchWorkItem;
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
    const res = await executeLiveDispatch(
      input({ item: dirty, rankedRoutes: [{ platform: 'copilot', eligible: false }, ...routes()] }),
      deps,
    );
    expect(res).toEqual({
      status: 'created',
      itemId: 'w-001',
      taskId: 't-abc123',
      lockEpoch: 7,
      payload: expected,
    });
    expect(deps.createTask).toHaveBeenCalledTimes(1);
    const [sent, ctx] = deps.createTask.mock.calls[0] ?? [];
    expect(sent).toEqual(expected);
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

  it('refuses secrets and invalid payloads fail-closed without echoing them', async () => {
    const key = 'abk_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234';
    const secretCases: Array<Partial<LiveDispatchPlanInput>> = [
      { item: item({ brief: `Use ${key}` }) },
      { item: item({ title: `Key ${key}` }) },
      { item: item({ issueRef: `owner/repo#1 ${key}` }) },
      { rankedRoutes: [{ platform: 'codex', eligible: true, model: key }] },
      { rankedRoutes: [{ platform: 'codex', eligible: true, effort: key }] },
      {
        rankedRoutes: [
          { platform: 'codex', eligible: true, estimate: { window: key, percent: 1 } },
        ],
      },
    ];
    for (const override of secretCases) {
      const deps = makeDeps();
      const res = await executeLiveDispatch(input(override), deps);
      expect(res.status).toBe('refused');
      if (res.status === 'refused') {
        expect(res.reason).toBe('secret_in_text');
        expect(res.message).not.toContain(key);
      }
      expect(deps.createTask).not.toHaveBeenCalled();
    }

    const badCases: Array<Partial<LiveDispatchPlanInput>> = [
      { item: item({ project: '!!!' }) },
      { item: item({ title: 'a\nb' }) },
      { item: item({ title: 'x'.repeat(121) }) },
      { item: item({ brief: '   ' }) },
      { item: item({ brief: 'x'.repeat(4001) }) },
      { item: item({ issueRef: 'not-an-issue' }) },
      { rankedRoutes: [{ platform: 'codex', eligible: true, model: 'BAD MODEL' }] },
      { rankedRoutes: [{ platform: 'codex', eligible: true, estimate: { window: '5-hour' } }] },
      { rankedRoutes: [{ platform: 'codex', eligible: true, estimate: { tokens: -1 } }] },
      {
        rankedRoutes: [
          { platform: 'codex', eligible: true, estimate: { window: '5-hour', percent: NaN } },
        ],
      },
    ];
    for (const override of badCases) {
      const act = planLiveDispatch(input(override));
      expect(act.action).toBe('refuse');
      if (act.action === 'refuse') expect(act.reason).toBe('invalid_payload');
    }
    const okMisc = planLiveDispatch(
      input({
        item: item({ project: 'misc', workType: null, workTier: null, issueRef: null }),
        rankedRoutes: [{ platform: 'codex', eligible: true, estimate: { tokens: 0 } }],
      }),
    );
    expect(okMisc.action).toBe('create_task');
  });

  it('returns structured errors on creator throws, bad IDs, and store failures', async () => {
    const t1 = makeDeps();
    t1.createTask.mockRejectedValueOnce(new Error('ECONNRESET'));
    expect(await executeLiveDispatch(input(), t1)).toMatchObject({
      status: 'error',
      stage: 'create_task',
      errorCode: 'creator_error',
      errorMessage: 'ECONNRESET',
    });
    expect(t1.store.recordCreatedTask).not.toHaveBeenCalled();

    const t2 = makeDeps();
    t2.createTask.mockRejectedValueOnce(new Error('bad abk_ABCDEFGHIJKLMNOPQRSTUVWXYZ1234'));
    expect(await executeLiveDispatch(input(), t2)).toMatchObject({
      status: 'error',
      errorCode: 'creator_error',
      errorMessage: 'Task creator failed.',
    });

    const t3 = makeDeps();
    t3.createTask.mockResolvedValueOnce({ taskId: 'bad id' });
    expect(await executeLiveDispatch(input(), t3)).toMatchObject({
      status: 'error',
      errorCode: 'invalid_task_id',
    });
    expect(t3.store.recordCreatedTask).not.toHaveBeenCalled();

    const t4 = makeDeps();
    t4.store.recordCreatedTask.mockImplementationOnce(() => {
      throw new Error('SQLITE_BUSY');
    });
    expect(await executeLiveDispatch(input(), t4)).toMatchObject({
      status: 'error',
      stage: 'record_task',
      errorCode: 'store_error',
      taskId: 't-abc123',
    });
  });
});
