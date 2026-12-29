import { describe, expect, it } from 'vitest';
import {
  DEFAULT_LIVE_DISPATCH_MODE,
  LIVE_DISPATCH_LIMITS,
  LIVE_DISPATCH_MODES,
  planLiveDispatch,
  type LiveDispatchLimits,
  type LiveDispatchLock,
  type LiveDispatchMode,
  type LiveDispatchPlanInput,
  type LiveDispatchRoute,
  type LiveDispatchSkipReason,
  type LiveDispatchTaskPayload,
  type LiveDispatchWorkItem,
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
const plan = (ov: Partial<LiveDispatchPlanInput> = {}) => planLiveDispatch(input(ov));
const ownRoute = { rankedRoutes: route({ platform: 'claude' }) };
const rawItem = (o: Record<string, unknown>) =>
  ({ ...item(), ...o }) as unknown as LiveDispatchWorkItem;
const itm = (o: Partial<LiveDispatchWorkItem>) => ({ item: item(o) });
const lk = (o: Partial<LiveDispatchLock>) => ({ lock: lock(o) });
const lim = (o: LiveDispatchLimits) => ({ limits: o });
const rt = (o: Partial<LiveDispatchRoute>) => ({ rankedRoutes: route(o) });
const skipOf = (reason: LiveDispatchSkipReason, existingTaskId?: string) => ({
  action: 'skip',
  itemId: 'w-001',
  reason,
  ...(existingTaskId ? { existingTaskId } : {}),
});

describe('dispatch-live planner (#409)', () => {
  it('defaults mode to off and gates creation strictly to on', () => {
    expect(DEFAULT_LIVE_DISPATCH_MODE).toBe('off');
    expect(LIVE_DISPATCH_MODES).toEqual(['off', 'shadow', 'on']);
    expect(LIVE_DISPATCH_LIMITS.maxWriters).toBe(3);

    const modes: readonly LiveDispatchMode[] = ['off', 'shadow', 'live' as LiveDispatchMode];
    for (const mode of modes) {
      expect(plan({ mode })).toEqual(skipOf('mode_disabled'));
    }
    expect(plan({ mode: 'off', ...itm({ id: SECRET }) })).toEqual({
      action: 'skip',
      itemId: '[redacted]',
      reason: 'mode_disabled',
    });
  });

  it('plans the task when the winner is the creator’s or the Orchestrator’s platform (#455)', () => {
    expect(plan(ownRoute)).toMatchObject({
      action: 'create_task',
      payload: { to_platform: 'claude' },
    });
    const creatorWin = {
      ...lk({ holderSessionId: 'antigravity/clankers/b2c3', holderPlatform: 'antigravity' }),
      ...itm({ createdBy: 'codex/clankers/c3d4' }),
      ...rt({}),
    };
    expect(plan(creatorWin).action).toBe('create_task');
  });

  it('skips idempotently when the item already has an open task', () => {
    expect(plan(itm({ openTaskId: 't-old' }))).toEqual({
      action: 'skip',
      itemId: 'w-001',
      reason: 'already_has_open_task',
      existingTaskId: 't-old',
    });
  });

  it('skips fail-closed for state, lock, limits and routes', () => {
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
      expect(plan(ov)).toEqual({ action: 'skip', itemId: 'w-001', reason });
    }
    const readOnly = {
      ...itm({ mode: 'read_only' }),
      ...lim({ activeWriters: 3, activeWriterProjects: new Set(['Agent Bus']) }),
    };
    expect(plan(readOnly).action).toBe('create_task');
    expect(plan(lim({ activeWriters: 1, maxWriters: 2 })).action).toBe('create_task');
  });

  it('plans a frozen sanitized payload that never auto-approves', () => {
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
    const planned = plan({ item: dirty, rankedRoutes });
    expect(planned).toEqual({
      action: 'create_task',
      itemId: 'w-001',
      lockEpoch: 7,
      createdBy: 'claude/clankers/a1b2',
      payload: expected,
    });
    const sent = planned.action === 'create_task' ? planned.payload : undefined;
    expect(Object.isFrozen(sent)).toBe(true);
    expect(Object.isFrozen(sent?.estimate)).toBe(true);
    expect(sent).not.toHaveProperty('auto_approved');
    expect(sent).not.toHaveProperty('spawn_worker');
    expect(sent).not.toHaveProperty('to_session');
  });

  it('refuses secrets and invalid payloads before limits without echoing', () => {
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
      const res = plan(ov);
      expect(res.action).toBe('refuse');
      if (res.action === 'refuse') {
        expect(res.reason).toBe('secret_in_text');
        expect(res.message).not.toContain(SECRET);
        expect(res.itemId).not.toContain(SECRET);
      }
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
      const act = plan(ov);
      expect(act.action).toBe('refuse');
      if (act.action === 'refuse') expect(act.reason).toBe('invalid_payload');
    }
    const okMisc = {
      ...itm({ project: 'misc', workType: null, workTier: null, issueRef: null }),
      ...rt({ estimate: { tokens: 0 } }),
    };
    expect(plan(okMisc).action).toBe('create_task');
  });
});
