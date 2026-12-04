import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_WAIT, Approvals } from '../../src/broker/approvals.ts';
import { APPROVAL } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { USER_ID } from './fakes.ts';

const T0 = new Date('2026-12-03T10:00:00.000Z').getTime();
describe('Approvals', () => {
  let store: Store;
  let now: number;
  let approvals: Approvals;
  let pingId: number;

  beforeEach(() => {
    now = T0;
    store = new Store(':memory:', { now: () => new Date(now) });
    store.insertSession({
      id: 'claude/x/0001',
      platform: 'claude',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    });
    pingId = store.holdPing({
      sessionId: 'claude/x/0001',
      kind: 'permission',
      text: 'Run?',
      dueAt: new Date(T0 + 60_000),
    }).id;
    approvals = new Approvals({
      store,
      clock: () => new Date(now),
      enabled: new Set<Platform>(['claude']),
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
    });
  });

  afterEach(() => {
    approvals.stop();
    store.close();
    vi.useRealTimers();
  });

  const openOne = (): string => {
    const session = store.getSession('claude/x/0001');
    if (!session) throw new Error('no session');
    const record = approvals.open(
      session,
      {
        event: 'PermissionRequest',
        appSessionId: 'app-1',
        toolName: 'Bash',
        toolSummary: 'git status',
      },
      pingId,
    );
    if (!record) throw new Error('no approval');
    return record.id;
  };

  const signal = () => new AbortController().signal;

  it('wait answers unknown for a missing or foreign ID', async () => {
    const id = openOne();
    expect(await approvals.wait('ap-000000000000', 'claude', signal())).toBe('unknown');
    expect(await approvals.wait(id, 'codex', signal())).toBe('unknown');
    expect(store.getApproval(id)?.state).toBe('waiting');
  });

  it('wait answers at once when already closed', async () => {
    const id = openOne();
    expect(approvals.close(id, 'denied', 'button')).toBe(true);
    expect(await approvals.wait(id, 'claude', signal())).toBe('denied');
  });

  it('a close wakes an open wait with the stored outcome', async () => {
    const id = openOne();
    const waiting = approvals.wait(id, 'claude', signal());
    approvals.close(id, 'approved', 'button');
    expect(await waiting).toBe('approved');
  });

  it('a round ends as waiting', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const id = openOne();
    const waiting = approvals.wait(id, 'claude', signal());
    await vi.advanceTimersByTimeAsync(APPROVAL_WAIT.roundMs - 1);
    let settled = false;
    void waiting.then(() => {
      settled = true;
    });
    await Promise.resolve();
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await waiting).toBe('waiting');
    expect(store.getApproval(id)?.state).toBe('waiting');
  });

  it('an aborted wait leaves the approval waiting', async () => {
    const id = openOne();
    const controller = new AbortController();
    const waiting = approvals.wait(id, 'claude', controller.signal);
    controller.abort();
    expect(await waiting).toBe('waiting');
    expect(store.getApproval(id)?.state).toBe('waiting');

    const aborted = new AbortController();
    aborted.abort();
    expect(await approvals.wait(id, 'claude', aborted.signal)).toBe('waiting');
  });

  it('isListening follows rounds', async () => {
    const id = openOne();
    expect(approvals.isListening(id)).toBe(false);
    const controller = new AbortController();
    const waiting = approvals.wait(id, 'claude', controller.signal);
    expect(approvals.isListening(id)).toBe(true);
    controller.abort();
    await waiting;
    now += 10_000;
    expect(approvals.isListening(id)).toBe(true);
    now += 6_000;
    expect(approvals.isListening(id)).toBe(false);
  });

  it('a rolled-back close wakes no one with an outcome', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const id = openOne();
    const waiting = approvals.wait(id, 'claude', signal());
    let outcome: string | undefined;
    void waiting.then((value) => {
      outcome = value;
    });
    expect(() =>
      store.transaction(() => {
        approvals.close(id, 'approved', 'x');
        throw new Error('roll back');
      }),
    ).toThrow('roll back');
    await vi.advanceTimersByTimeAsync(1000);
    expect(outcome).toBeUndefined();
    expect(store.getApproval(id)?.state).toBe('waiting');
    await vi.advanceTimersByTimeAsync(APPROVAL_WAIT.roundMs);
    expect(outcome).toBe('waiting');
  });

  it('close runs once', () => {
    const id = openOne();
    expect(approvals.close(id, 'approved', 'button')).toBe(true);
    expect(approvals.close(id, 'denied', 'button')).toBe(false);
    expect(store.getApproval(id)?.state).toBe('approved');
    const events = store.db
      .prepare("SELECT kind FROM events WHERE kind LIKE 'approval.%' AND kind <> 'approval.opened'")
      .all() as { kind: string }[];
    expect(events.map((event) => event.kind)).toEqual(['approval.approved']);
  });

  it('opens nothing for a platform that is not enabled', () => {
    store.insertSession({
      id: 'codex/x/0001',
      platform: 'codex',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    });
    const session = store.getSession('codex/x/0001');
    if (!session) throw new Error('no session');
    expect(
      approvals.open(session, { event: 'PermissionRequest', appSessionId: 'c' }, pingId),
    ).toBeUndefined();
  });

  const newPing = (sessionId = 'claude/x/0001'): number =>
    store.holdPing({ sessionId, kind: 'permission', text: 'Run?', dueAt: new Date(now + 60_000) })
      .id;

  const openFor = (sessionId: string, heldPingId: number): string => {
    const session = store.getSession(sessionId);
    if (!session) throw new Error('no session');
    const record = approvals.open(
      session,
      { event: 'PermissionRequest', appSessionId: sessionId, toolName: 'Bash', toolSummary: 'ls' },
      heldPingId,
    );
    if (!record) throw new Error('no approval');
    return record.id;
  };

  const events = (kind: string) =>
    (
      store.db.prepare('SELECT data FROM events WHERE kind = ? ORDER BY id').all(kind) as {
        data: string;
      }[]
    ).map((row) => JSON.parse(row.data) as Record<string, unknown>);

  it('opens with a deadline after the grace and the wait, audited with its tier', () => {
    const id = openOne();
    const record = store.getApproval(id);
    expect(APPROVAL.graceMs + APPROVAL_WAIT.afterGraceMs).toBe(660_000);
    expect(record?.deadlineAt).toBe(new Date(T0 + 660_000).toISOString());
    expect(events('approval.opened')).toEqual([{ approvalId: id, pingId, tier: record?.tier }]);
  });

  it('tick expires only approvals at or past their deadline, waking their waits', async () => {
    const first = openOne();
    store.insertSession({
      id: 'claude/x/0002',
      platform: 'claude',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    });
    now = T0 + 100_000;
    const second = openFor('claude/x/0002', newPing('claude/x/0002'));
    const waiting = approvals.wait(first, 'claude', signal());

    now = T0 + 660_000 - 1;
    approvals.tick();
    expect(store.getApproval(first)?.state).toBe('waiting');

    now = T0 + 660_000;
    approvals.tick();
    expect(store.getApproval(first)).toMatchObject({ state: 'expired', reason: 'deadline' });
    expect(store.getApproval(second)?.state).toBe('waiting');
    expect(await waiting).toBe('expired');
    expect(events('approval.expired')).toEqual([{ approvalId: first, reason: 'deadline' }]);
  });

  it('a new prompt supersedes the waiting approval and wakes its wait', async () => {
    const first = openOne();
    const waiting = approvals.wait(first, 'claude', signal());
    const second = openFor('claude/x/0001', newPing());
    expect(store.getApproval(first)).toMatchObject({ state: 'cancelled', reason: 'superseded' });
    expect(store.getApproval(second)?.state).toBe('waiting');
    expect(await waiting).toBe('cancelled');
  });

  it("cancelForSession closes the session's waiting approvals, audited with the reason", async () => {
    const id = openOne();
    const waiting = approvals.wait(id, 'claude', signal());
    approvals.cancelForSession('claude/x/0001', 'stop');
    expect(store.getApproval(id)).toMatchObject({ state: 'cancelled', reason: 'stop' });
    expect(await waiting).toBe('cancelled');
    expect(events('approval.cancelled')).toEqual([{ approvalId: id, reason: 'stop' }]);

    approvals.cancelForSession('claude/x/0001', 'stop');
    expect(events('approval.cancelled')).toHaveLength(1);
  });

  it('expireWaitingAtStart expires every waiting approval as a restart', () => {
    const id = openOne();
    approvals.expireWaitingAtStart();
    expect(store.getApproval(id)).toMatchObject({ state: 'expired', reason: 'broker_restart' });
  });

  it('one approval failing to expire leaves the rest expired and is logged', () => {
    const log = vi.fn();
    approvals = new Approvals({
      store,
      clock: () => new Date(now),
      enabled: new Set<Platform>(['claude']),
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
      log,
    });
    const first = openOne();
    store.insertSession({
      id: 'claude/x/0002',
      platform: 'claude',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    });
    const second = openFor('claude/x/0002', newPing('claude/x/0002'));
    const closeApproval = store.closeApproval.bind(store);
    vi.spyOn(store, 'closeApproval').mockImplementation((id, state, reason) => {
      if (id === first) throw new Error('disk full');
      return closeApproval(id, state, reason);
    });

    expect(() => {
      approvals.expireWaitingAtStart();
    }).not.toThrow();
    expect(store.getApproval(first)?.state).toBe('waiting');
    expect(store.getApproval(second)).toMatchObject({ state: 'expired', reason: 'broker_restart' });
    expect(log).toHaveBeenCalledWith('error', 'approval expiry failed', {
      approvalId: first,
      reason: 'broker_restart',
      error: 'disk full',
    });
  });

  it('isListening is false once the approval is closed', async () => {
    const id = openOne();
    const controller = new AbortController();
    const waiting = approvals.wait(id, 'claude', controller.signal);
    controller.abort();
    await waiting;
    expect(approvals.isListening(id)).toBe(true);
    approvals.close(id, 'denied', 'button');
    await Promise.resolve();
    expect(approvals.isListening(id)).toBe(false);
  });

  it('start ticks now and on the interval; a failing tick is logged, not thrown', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const log = vi.fn();
    approvals = new Approvals({
      store,
      clock: () => new Date(now),
      enabled: new Set<Platform>(['claude']),
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
      log,
    });
    const tick = vi
      .spyOn(approvals, 'tick')
      .mockImplementationOnce(() => {
        throw new Error('locked');
      })
      .mockImplementation(() => undefined);

    approvals.start(1000);
    expect(tick).toHaveBeenCalledTimes(1);
    expect(log).toHaveBeenCalledWith('error', 'approval tick failed', { error: 'locked' });
    await vi.advanceTimersByTimeAsync(2000);
    expect(tick).toHaveBeenCalledTimes(3);

    approvals.stop();
    await vi.advanceTimersByTimeAsync(5000);
    expect(tick).toHaveBeenCalledTimes(3);
  });

  it('stop ends open rounds as waiting', async () => {
    const id = openOne();
    const waiting = approvals.wait(id, 'claude', signal());
    approvals.stop();
    expect(await waiting).toBe('waiting');
    expect(store.getApproval(id)?.state).toBe('waiting');
  });
});
