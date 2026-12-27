import { describe, expect, it } from 'vitest';
import {
  DISPATCH_FOLLOWUP_THRESHOLDS,
  DispatchFollowup,
  DispatchFollowupError,
  InMemoryFollowupStore,
  type ClaimOrWithdrawRequest,
  type ClaimOrWithdrawResult,
  type ClaimWindowRecord,
  type FollowupItemRecord,
  type FollowupStore,
} from '../../src/broker/dispatch-followup.ts';

const M = 60_000;
const S = 1_000;

function setup(
  opts: {
    startMs?: number;
    brokerOnline?: boolean;
    brokerStartedAtMs?: number;
    hasAlternateRoute?: (item: FollowupItemRecord) => boolean;
    hasLockAuthority?: (item: FollowupItemRecord) => boolean;
    store?: FollowupStore;
  } = {},
) {
  let now = opts.startMs ?? 0;
  const store = opts.store ?? new InMemoryFollowupStore();
  const notices: Array<{ taskId: string; workItemId: string; elapsedMs: number }> = [];
  const engine = new DispatchFollowup({
    store,
    clock: () => now,
    hasAlternateRoute: opts.hasAlternateRoute ?? (() => true),
    hasLockAuthority: opts.hasLockAuthority ?? (() => true),
    onNotice: (n) => notices.push(n),
    brokerOnline: opts.brokerOnline,
    brokerStartedAtMs: opts.brokerStartedAtMs,
  });
  const setTime = (ms: number) => (now = ms);
  const tickAt = (ms: number) => (setTime(ms), engine.tick().events);
  return { setTime, tickAt, store, notices, engine };
}

function seed(
  eng: DispatchFollowup,
  id = 'w-1',
  tid = 't-1',
  mode: FollowupItemRecord['mode'] = 'read_only',
  openAt = 0,
) {
  eng.registerItem({ workItemId: id, mode, lockEpoch: 1, createdBy: 'claude/agent-bus/a' });
  return eng.openTask({ workItemId: id, taskId: tid, platform: 'codex', openSinceMs: openAt });
}
const claim = (s: FollowupStore, id: string, v: number, claimer: string, atMs: number) =>
  s.tryClaimOrWithdraw({ action: 'claim', taskId: id, expectedVersion: v, claimer, atMs });
const withdraw = (s: FollowupStore, id: string, v: number, atMs: number) =>
  s.tryClaimOrWithdraw({ action: 'withdraw', taskId: id, expectedVersion: v, atMs });
const open = (eng: DispatchFollowup, id: string, platform: 'claude' | 'copilot', ms: number) =>
  eng.openTask({ workItemId: 'w-1', taskId: id, platform, openSinceMs: ms });
const outcome = (
  eng: DispatchFollowup,
  id: string,
  o: 'completed' | 'failed' | 'rejected' | 'canceled' | 'approval_expired',
  by?: 'nick' | 'creator',
  atMs?: number,
) =>
  eng.handleTaskOutcome(
    o === 'canceled'
      ? { taskId: id, outcome: o, canceledBy: by ?? 'creator', atMs }
      : { taskId: id, outcome: o, atMs },
  );
const evt = (kind: string, taskId: string, workItemId: string, elapsedMs: number) => ({
  kind,
  taskId,
  workItemId,
  elapsedMs,
});
const nEvt = (t: string, w: string, ms: number) => evt('claim_notice', t, w, ms);
const wEvt = (t: string, w: string, ms: number) => evt('withdrawn_for_reroute', t, w, ms);
const stale = { action: 'ignored', reason: 'stale_task' } as const;
const patchItem = (store: FollowupStore, patch: Partial<FollowupItemRecord>) => {
  const item = store.getItem('w-1');
  if (!item) throw new Error('expected item');
  store.saveItem({ ...item, ...patch });
};

describe('dispatch-followup', () => {
  it('defines the expected thresholds', () => {
    expect(DISPATCH_FOLLOWUP_THRESHOLDS).toEqual({
      claimNoticeMs: 15 * M,
      claimWithdrawMs: 45 * M,
      approvalWaitMs: 8 * 60 * M,
      silentHolderMs: 4 * 60 * M,
      orchestratorIdleMs: 2 * 60 * M,
      maxClaimedTasks: 2,
      maxReadOnlyRetries: 1,
    });
  });

  it('emits one 15-min notice and withdraws at 45 min only when another route fits', () => {
    const a = setup();
    seed(a.engine);
    expect(a.tickAt(15 * M - S)).toEqual([]);
    expect(a.tickAt(15 * M)).toEqual([nEvt('t-1', 'w-1', 15 * M)]);
    expect(a.notices).toHaveLength(1);
    expect(a.store.getWindow('t-1')?.status).toBe('open');
    expect(a.tickAt(25 * M)).toEqual([]);
    expect(a.tickAt(45 * M - S)).toEqual([]);
    expect(a.tickAt(45 * M)).toEqual([wEvt('t-1', 'w-1', 45 * M)]);
    expect(a.store.getItem('w-1')).toMatchObject({
      state: 'queued',
      reasonCode: 'requeued',
      activeTaskId: null,
      triedPlatforms: ['codex'],
    });

    const b = setup({ hasAlternateRoute: () => false });
    seed(b.engine);
    expect(b.tickAt(45 * M).map((e) => e.kind)).toEqual(['claim_notice', 'held_no_route']);
    expect(b.store.getWindow('t-1')).toMatchObject({ status: 'open', windowHandled: true });
    expect(b.store.getItem('w-1')?.state).toBe('held');
    expect(b.store.getItem('w-1')?.reasonCode).toBe('unclaimed');
    expect(b.store.getItem('w-1')?.activeTaskId).toBe('t-1');
    expect(b.tickAt(60 * M)).toEqual([]);
    expect(b.engine.attemptClaim('t-1', 'c/b', 1).won).toBe(true);
    expect(b.store.getItem('w-1')?.state).toBe('dispatched');
    expect(b.store.getItem('w-1')?.reasonCode).toBe('claimed_late');
    expect(b.store.getItem('w-1')?.claimedTaskIds).toEqual(['t-1']);

    let live = false;
    const c = setup({ hasLockAuthority: () => live });
    seed(c.engine);
    expect(c.tickAt(45 * M)).toEqual([nEvt('t-1', 'w-1', 45 * M)]);
    expect(c.store.getWindow('t-1')).toMatchObject({ status: 'open', windowHandled: false });
    live = true;
    expect(c.engine.tick().events).toEqual([wEvt('t-1', 'w-1', 45 * M)]);
  });

  it('excludes broker downtime, crash gaps, pre-start time, and offline opens', () => {
    const a = setup();
    seed(a.engine);
    expect(a.tickAt(10 * M)).toEqual([]);
    a.engine.markBrokerOffline(10 * M);
    expect(a.tickAt(70 * M)).toEqual([]);
    expect(a.store.getWindow('t-1')?.activeElapsedMs).toBe(10 * M);
    a.engine.markBrokerOnline(70 * M);
    expect(a.tickAt(75 * M - S)).toEqual([]);
    expect(a.tickAt(75 * M)).toEqual([nEvt('t-1', 'w-1', 15 * M)]);
    a.engine.markBrokerOffline(80 * M);
    a.engine.markBrokerOnline(200 * M);
    expect(a.tickAt(225 * M - S)).toEqual([]);
    expect(a.tickAt(225 * M)).toEqual([wEvt('t-1', 'w-1', 45 * M)]);

    const c = setup();
    seed(c.engine);
    c.tickAt(10 * M);
    c.setTime(190 * M);
    c.engine.onBrokerRestart(190 * M);
    expect(c.engine.tick().events).toEqual([]);
    expect(c.store.getWindow('t-1')?.activeElapsedMs).toBe(10 * M);
    expect(c.tickAt(195 * M)).toEqual([nEvt('t-1', 'w-1', 15 * M)]);

    const late = setup({ brokerStartedAtMs: 20 * M, startMs: 20 * M });
    seed(late.engine, 'w-l', 't-l', 'read_only', 0);
    expect(late.tickAt(34 * M)).toEqual([]);
    expect(late.tickAt(35 * M)).toEqual([nEvt('t-l', 'w-l', 15 * M)]);

    const off = setup({ brokerOnline: false, startMs: 0 });
    seed(off.engine);
    expect(off.tickAt(60 * M)).toEqual([]);
    expect(off.store.getWindow('t-1')?.segmentStartedAtMs).toBeNull();
    off.engine.markBrokerOnline(60 * M);
    expect(off.tickAt(74 * M)).toEqual([]);
    expect(off.tickAt(75 * M)).toEqual([nEvt('t-1', 'w-1', 15 * M)]);
  });

  it.each([
    ['claim-first', true, 'claim', 'already_claimed'],
    ['withdraw-first', false, 'withdraw', 'canceled'],
    ['claim-claim', 'both', 'claim', 'already_claimed'],
  ] as const)('guarantees one winner on %s race', (_name, mode, winner, reason) => {
    const { store, engine } = setup();
    const v = seed(engine).version;
    const f =
      mode === false ? withdraw(store, 't-1', v, 45 * M) : claim(store, 't-1', v, 'c1', 45 * M);
    const s =
      mode === true ? withdraw(store, 't-1', v, 45 * M) : claim(store, 't-1', v, 'c2', 45 * M);
    expect(f).toMatchObject({ won: true, winner });
    expect(s).toMatchObject({ won: false, reason });
  });

  it('keeps lifecycle version intact on notice and preserves racing claims during tick', () => {
    const a = setup();
    const wA = seed(a.engine);
    a.tickAt(15 * M);
    expect(a.engine.attemptClaim('t-1', 'codex/1', wA.version)).toMatchObject({
      won: true,
      winner: 'claim',
    });

    class RacingStore extends InMemoryFollowupStore {
      override tryClaimOrWithdraw(req: ClaimOrWithdrawRequest): ClaimOrWithdrawResult {
        if (req.action === 'withdraw')
          claim(this, req.taskId, req.expectedVersion, 'codex/r', req.atMs);
        return super.tryClaimOrWithdraw(req);
      }
    }
    const b = setup({ store: new RacingStore() });
    seed(b.engine);
    expect(b.tickAt(45 * M)).toContainEqual({
      kind: 'withdraw_lost_race',
      taskId: 't-1',
      workItemId: 'w-1',
      reason: 'already_claimed',
    });
    expect(b.store.getWindow('t-1')?.status).toBe('claimed');
    expect(b.store.getItem('w-1')?.state).toBe('dispatched');
  });

  it('resets to a full 45-min window on give-back without double-counting claims', () => {
    const { tickAt, store, notices, engine } = setup();
    const w = seed(engine);
    expect(tickAt(15 * M)).toHaveLength(1);
    const c = engine.attemptClaim('t-1', 'codex/1', w.version);
    if (!c.won) throw new Error('expected claim');
    expect(engine.handleTaskGivenBack('t-1', w.version, 30 * M)).toEqual({
      ok: false,
      reason: 'version_mismatch',
    });
    const gb = engine.handleTaskGivenBack('t-1', c.window.version, 30 * M);
    if (!gb.ok) throw new Error('expected give-back');
    expect(store.getWindow('t-1')).toMatchObject({
      status: 'open',
      openSinceMs: 30 * M,
      activeElapsedMs: 0,
      segmentStartedAtMs: 30 * M,
      noticeSent: false,
      windowHandled: false,
      claimedBy: null,
      claimedAtMs: null,
      version: c.window.version + 1,
    });
    expect(withdraw(store, 't-1', w.version, 45 * M)).toMatchObject({
      won: false,
      reason: 'version_mismatch',
    });
    expect(tickAt(45 * M - S)).toEqual([]);
    expect(tickAt(45 * M)).toEqual([nEvt('t-1', 'w-1', 15 * M)]);
    expect(notices).toHaveLength(2);
    expect(tickAt(75 * M - S)).toEqual([]);
    expect(tickAt(75 * M)).toEqual([wEvt('t-1', 'w-1', 45 * M)]);

    const r = setup();
    const rw = seed(r.engine);
    const c1 = r.engine.attemptClaim('t-1', 'codex/1', rw.version);
    if (!c1.won) throw new Error('expected claim');
    const gb2 = r.engine.handleTaskGivenBack('t-1', c1.window.version, 5 * M);
    if (!gb2.ok) throw new Error('expected give-back');
    expect(r.engine.attemptClaim('t-1', 'codex/2', gb2.window.version).won).toBe(true);
    expect(r.store.getItem('w-1')?.claimedTaskIds).toEqual(['t-1']);
    expect(r.engine.handleTaskGivenBack('missing', 1, 5 * M)).toEqual({
      ok: false,
      reason: 'not_found',
    });
    const u = setup();
    expect(u.engine.handleTaskGivenBack('t-1', seed(u.engine).version, 5 * M)).toEqual({
      ok: false,
      reason: 'not_claimed',
    });
  });

  it('retries failed read_only once (excluding unclaimed withdrawals) and holds on second failure', () => {
    const { tickAt, store, engine } = setup();
    seed(engine);
    tickAt(45 * M);
    expect(store.getItem('w-1')?.claimedTaskIds).toEqual([]);
    const w2 = open(engine, 't-2', 'claude', 46 * M);
    engine.attemptClaim('t-2', 'claude/1', w2.version);
    const r1 = outcome(engine, 't-2', 'failed', undefined, 50 * M);
    expect(r1).toMatchObject({ action: 'retry', state: 'queued', reasonCode: 'requeued' });
    expect(r1).toMatchObject({ retryAllowed: true, allowSameRouteFallback: true, final: false });
    const w3 = open(engine, 't-3', 'copilot', 51 * M);
    engine.attemptClaim('t-3', 'copilot/2', w3.version);
    const r2 = outcome(engine, 't-3', 'failed', undefined, 55 * M);
    expect(r2).toMatchObject({
      action: 'hold',
      reasonCode: 'retry_exhausted',
      retryAllowed: false,
    });
    expect(store.getItem('w-1')).toMatchObject({ state: 'held', claimedTaskIds: ['t-2', 't-3'] });
  });

  it('holds failed edit, lockless read_only failure, and final-holds Nick cancel', () => {
    const noLock = setup({ hasLockAuthority: () => false });
    noLock.engine.attemptClaim('t-1', 'codex/1', seed(noLock.engine).version);
    expect(outcome(noLock.engine, 't-1', 'failed').action).toBe('hold');
    expect(noLock.store.getItem('w-1')).toMatchObject({
      state: 'held',
      reasonCode: 'lock_missing',
    });
    const edit = setup();
    edit.engine.attemptClaim(
      't-e',
      'c/1',
      seed(edit.engine, 'w-e', 't-e', 'workspace_edit').version,
    );
    expect(outcome(edit.engine, 't-e', 'failed')).toMatchObject({
      action: 'hold',
      reasonCode: 'task_failed',
    });
    expect(edit.store.getItem('w-e')?.retryCount).toBe(0);
    const nick = setup();
    seed(nick.engine);
    const nRes = outcome(nick.engine, 't-1', 'canceled', 'nick');
    expect(nRes).toMatchObject({ action: 'hold', reasonCode: 'canceled_by_nick', final: true });
    expect(nick.store.getItem('w-1')).toMatchObject({
      state: 'held',
      finalHold: true,
      activeTaskId: null,
    });
    expect(nick.store.getWindow('t-1')?.status).toBe('closed');
    expect(() => open(nick.engine, 't-2', 'claude', 6 * M)).toThrow(DispatchFollowupError);
  });

  it('handles terminal outcomes, stale updates, and invalid inputs', () => {
    const { tickAt, store, engine } = setup();
    for (const [k, o, by, action, state, reasonCode] of [
      ['c', 'canceled', 'creator', 'hold', 'held', 'task_refused'],
      ['r', 'rejected', undefined, 'hold', 'held', 'task_refused'],
      ['e', 'approval_expired', undefined, 'hold', 'held', 'approval_expired'],
      ['d', 'completed', undefined, 'report', 'reported', 'task_completed'],
    ] as const) {
      seed(engine, `w-${k}`, `t-${k}`);
      expect(outcome(engine, `t-${k}`, o, by)).toMatchObject({
        action,
        reasonCode,
        retryAllowed: false,
      });
      expect(store.getItem(`w-${k}`)?.state).toBe(state);
    }
    seed(engine);
    expect(() => open(engine, 't-2', 'claude', 0)).toThrow(DispatchFollowupError);
    expect(() => open(engine, 't-bad', 'claude', Number.NaN)).toThrow(DispatchFollowupError);
    tickAt(45 * M);
    expect(outcome(engine, 't-1', 'failed')).toEqual({ action: 'ignored', reason: 'stale_task' });
  });

  it('blocks backward segmentStartedAtMs and non-queued openTask', () => {
    const pre = setup({ brokerStartedAtMs: 20 * M, startMs: 20 * M });
    seed(pre.engine, 'w-p', 't-p', 'read_only', 0);
    expect([pre.tickAt(5 * M), pre.store.getWindow('t-p')?.segmentStartedAtMs]).toEqual([
      [],
      20 * M,
    ]);
    expect([pre.tickAt(20 * M), pre.tickAt(35 * M)]).toEqual([[], [nEvt('t-p', 'w-p', 15 * M)]]);
    const back = setup();
    seed(back.engine);
    expect([back.tickAt(10 * M), back.tickAt(5 * M), back.tickAt(10 * M)]).toEqual([[], [], []]);
    expect(back.store.getWindow('t-1')).toMatchObject({
      activeElapsedMs: 10 * M,
      segmentStartedAtMs: 10 * M,
    });
    for (const state of ['held', 'reported', 'accepted', 'canceled'] as const) {
      const { store, engine } = setup();
      engine.registerItem({ workItemId: 'w-1', mode: 'read_only', lockEpoch: 1, createdBy: 'c/1' });
      patchItem(store, { state, activeTaskId: null });
      expect(() => open(engine, 't-2', 'claude', 0)).toThrow(DispatchFollowupError);
    }
  });

  it('guards terminal outcomes, withdrawn windows, finalHold, missing canceledBy, and close CAS', () => {
    for (const [state, o] of [
      ['canceled', 'failed'],
      ['canceled', 'completed'],
      ['accepted', 'failed'],
      ['reported', 'failed'],
    ] as const) {
      const { store, engine } = setup();
      engine.attemptClaim('t-1', 'codex/1', seed(engine).version);
      patchItem(store, { state });
      expect(outcome(engine, 't-1', o)).toEqual(stale);
      expect([store.getWindow('t-1')?.status, store.getItem('w-1')?.state]).toEqual([
        'closed',
        state,
      ]);
    }
    const wd = setup();
    withdraw(wd.store, 't-1', seed(wd.engine).version, 45 * M);
    expect([outcome(wd.engine, 't-1', 'failed'), wd.store.getItem('w-1')?.retryCount]).toEqual([
      stale,
      0,
    ]);
    for (const o of ['completed', 'rejected', 'approval_expired', 'canceled'] as const) {
      const { store, engine } = setup();
      seed(engine);
      patchItem(store, { state: 'held', reasonCode: 'canceled_by_nick', finalHold: true });
      expect(outcome(engine, 't-1', o, 'creator')).toMatchObject({
        action: 'hold',
        reasonCode: 'canceled_by_nick',
        final: true,
      });
      expect(store.getItem('w-1')).toMatchObject({
        state: 'held',
        finalHold: true,
        activeTaskId: null,
      });
    }
    const miss = setup();
    seed(miss.engine);
    const bad = { taskId: 't-1', outcome: 'canceled' } as unknown as Parameters<
      DispatchFollowup['handleTaskOutcome']
    >[0];
    expect(() => miss.engine.handleTaskOutcome(bad)).toThrow(
      expect.objectContaining({ code: 'invalid_input' }),
    );
    expect(miss.store.getItem('w-1')?.state).toBe('dispatched');
    class ContendedStore extends InMemoryFollowupStore {
      override compareAndSwapWindow = () => undefined;
    }
    const c = setup({ store: new ContendedStore() });
    seed(c.engine);
    expect(() => outcome(c.engine, 't-1', 'failed')).toThrow(
      expect.objectContaining({ code: 'conflict' }),
    );
    expect(c.store.getItem('w-1')?.activeTaskId).toBe('t-1');
    class RacingCloseStore extends InMemoryFollowupStore {
      override compareAndSwapWindow(
        id: string,
        ver: number,
        next: Omit<ClaimWindowRecord, 'version'>,
      ) {
        const cur = this.getWindow(id);
        if (cur) super.compareAndSwapWindow(id, cur.version, { ...cur, status: 'withdrawn' });
        return super.compareAndSwapWindow(id, ver, next);
      }
    }
    const r = setup({ store: new RacingCloseStore() });
    seed(r.engine);
    expect(outcome(r.engine, 't-1', 'failed')).toEqual(stale);
  });
});
