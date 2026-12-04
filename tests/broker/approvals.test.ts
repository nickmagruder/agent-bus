import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_WAIT, Approvals } from '../../src/broker/approvals.ts';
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

  it('stop ends open rounds as waiting', async () => {
    const id = openOne();
    const waiting = approvals.wait(id, 'claude', signal());
    approvals.stop();
    expect(await waiting).toBe('waiting');
    expect(store.getApproval(id)?.state).toBe('waiting');
  });
});
