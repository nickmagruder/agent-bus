import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_WAIT, Approvals } from '../../src/broker/approvals.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { PortInUseError, startBroker, type Broker } from '../../src/broker/main.ts';
import { APPROVAL, type HookInput } from '../../src/broker/service.ts';
import { Store, type HeldPingRecord } from '../../src/broker/store.ts';
import { hashSessionKey, mintSessionKey } from '../../src/shared/session-key.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, holdTask, TOKENS, USER_ID } from './fakes.ts';

const T0 = new Date('2026-12-03T10:00:00.000Z').getTime();

describe('approvals through the broker', () => {
  let now: number;
  const running: Broker[] = [];

  beforeEach(() => {
    now = T0;
  });

  afterEach(async () => {
    for (const broker of running.splice(0)) await broker.stop();
  });

  async function start(
    remoteApprovals: Platform[] | null = ['claude'],
    port = 0,
    dataDir?: string,
  ): Promise<Broker> {
    const broker = await startBroker(
      {
        port,
        dataDir: dataDir ?? 'unused',
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
        ...(remoteApprovals ? { remoteApprovals } : {}),
      },
      {
        ...(dataDir ? {} : { dbFile: ':memory:' }),
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection: null,
        queueOptions: { minIntervalMs: 0 },
        digest: null,
        now: () => new Date(now),
        // Ticks are driven by hand.
        heldPingTickMs: 3_600_000,
      },
    );
    running.push(broker);
    return broker;
  }

  async function stop(broker: Broker): Promise<void> {
    running.splice(running.indexOf(broker), 1);
    await broker.stop();
  }

  const permission = (fields: Partial<HookInput> = {}): HookInput => ({
    event: 'PermissionRequest',
    appSessionId: 'app-1',
    project: 'agent-bus',
    toolName: 'Bash',
    toolSummary: 'git status',
    ...fields,
  });

  const approvalRows = (broker: Broker) =>
    broker.store.db.prepare('SELECT * FROM approvals ORDER BY created_at, id').all() as {
      id: string;
      state: string;
      reason: string | null;
      tier: string;
    }[];

  it('opens an approval for a held prompt when the platform is enabled', async () => {
    const broker = await start();
    const result = broker.service.hook('claude', permission());
    expect(result.action).toBe('held');
    expect(result.approvalId).toMatch(/^ap-[0-9a-f]{12}$/);
    const stored = broker.store.getApproval(result.approvalId ?? '');
    expect(stored).toMatchObject({
      tier: 'approvable',
      state: 'waiting',
      platform: 'claude',
      sessionId: result.session,
      deadlineAt: new Date(T0 + APPROVAL.graceMs + APPROVAL_WAIT.afterGraceMs).toISOString(),
    });
    expect(broker.store.approvalForPing(stored?.heldPingId ?? -1)?.id).toBe(result.approvalId);
  });

  it('records a deny_only tier for a prompt outside the lists', async () => {
    const broker = await start();
    const result = broker.service.hook('claude', permission({ toolSummary: 'git push' }));
    expect(broker.store.getApproval(result.approvalId ?? '')?.tier).toBe('deny_only');
  });

  it('opens no approval when the platform is not enabled', async () => {
    const off = await start([]);
    const result = off.service.hook('claude', permission());
    expect(result.action).toBe('held');
    expect(result).not.toHaveProperty('approvalId');
    expect(approvalRows(off)).toEqual([]);
    await stop(off);

    const claudeOnly = await start(['claude']);
    const codex = claudeOnly.service.hook('codex', permission({ appSessionId: 'codex-1' }));
    expect(codex.action).toBe('held');
    expect(codex).not.toHaveProperty('approvalId');
    expect(approvalRows(claudeOnly)).toEqual([]);
  });

  it('opens no approval for read-only prompts', async () => {
    const broker = await start();
    const result = broker.service.hook(
      'claude',
      permission({ toolName: 'Read', toolSummary: '/repo/a.ts' }),
    );
    expect(result.action).toBe('read_only');
    expect(result).not.toHaveProperty('approvalId');
    expect(approvalRows(broker)).toEqual([]);
  });

  it("Claude's Notification joins the held prompt without a second approval", async () => {
    const broker = await start();
    const first = broker.service.hook('claude', permission());
    const note = broker.service.hook('claude', {
      event: 'Notification',
      appSessionId: 'app-1',
      notificationType: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
    });
    expect(note.action).toBe('held');
    expect(note).not.toHaveProperty('approvalId');
    expect(approvalRows(broker)).toEqual([
      expect.objectContaining({ id: first.approvalId, state: 'waiting' }),
    ]);
  });

  it('a Notification alone opens no approval', async () => {
    const broker = await start();
    const note = broker.service.hook('claude', {
      event: 'Notification',
      appSessionId: 'app-1',
      notificationType: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
    });
    expect(note.action).toBe('held');
    expect(note).not.toHaveProperty('approvalId');
    expect(broker.store.heldPings(note.session)).toHaveLength(1);
    expect(approvalRows(broker)).toEqual([]);
  });

  it('a new prompt supersedes the waiting approval', async () => {
    const broker = await start();
    const first = broker.service.hook('claude', permission());
    const firstId = first.approvalId ?? '';
    const waiting = broker.approvals.wait(firstId, 'claude', new AbortController().signal);
    const second = broker.service.hook('claude', permission({ toolSummary: 'npm test' }));
    expect(await waiting).toBe('cancelled');
    expect(broker.store.getApproval(firstId)).toMatchObject({
      state: 'cancelled',
      reason: 'superseded',
    });
    expect(broker.store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
  });

  it("cancels on the session's next hook event, during the grace", async () => {
    const broker = await start();
    const { approvalId } = broker.service.hook('claude', permission());
    broker.service.hook('claude', { event: 'Stop', appSessionId: 'app-1' });
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'cancelled',
      reason: 'Stop',
    });
  });

  it('cancels after the DM was sent, by Stop', async () => {
    const broker = await start();
    const { approvalId, session } = broker.service.hook('claude', permission());
    now += APPROVAL.graceMs + 1000;
    expect(broker.service.flushHeldPings()).toBe(1);
    expect(broker.store.heldPings(session)).toEqual([]);
    expect(broker.store.getApproval(approvalId ?? '')?.state).toBe('waiting');
    broker.service.hook('claude', { event: 'Stop', appSessionId: 'app-1' });
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'cancelled',
      reason: 'Stop',
    });
  });

  it('cancels after the DM was sent, by an MCP call', async () => {
    const broker = await start();
    const { approvalId, session } = broker.service.hook('claude', permission());
    now += APPROVAL.graceMs + 1000;
    expect(broker.service.flushHeldPings()).toBe(1);
    const key = mintSessionKey();
    broker.store.setSessionKeyHash(session, hashSessionKey(key));
    broker.service.notify({
      platform: 'claude',
      session,
      key,
      text: 'carrying on',
      urgency: 'fyi',
    });
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'cancelled',
      reason: 'mcp',
    });
  });

  // A subagent's compaction arrives as the parent's SessionStart (#309).
  describe.each([
    { when: 'during the grace', sent: false },
    { when: 'after the DM was sent', sent: true },
  ])('a SessionStart $when', ({ sent }) => {
    async function waitingApproval() {
      const broker = await start();
      const { approvalId = '', session } = broker.service.hook(
        'claude',
        permission({ subagent: true }),
      );
      const outcome = broker.approvals.wait(approvalId, 'claude', new AbortController().signal);
      if (sent) {
        now += APPROVAL.graceMs + 1000;
        expect(broker.service.flushHeldPings()).toBe(1);
      }
      expect(broker.store.heldPings(session)).toHaveLength(sent ? 0 : 1);
      return { broker, approvalId, session, outcome };
    }

    it.each(['approve', 'deny'] as const)(
      'from a subagent leaves the approval waiting, and my %s reaches its own hook',
      async (choice) => {
        const { broker, approvalId, session, outcome } = await waitingApproval();
        broker.service.hook('claude', {
          event: 'SessionStart',
          appSessionId: 'app-1',
          source: 'compact',
          subagent: true,
        });
        expect(approvalRows(broker)).toEqual([
          expect.objectContaining({ id: approvalId, state: 'waiting' }),
        ]);
        expect(broker.store.heldPings(session)).toHaveLength(sent ? 0 : 1);
        const decided = choice === 'approve' ? 'approved' : 'denied';
        expect(broker.approvals.decideByButton(approvalId, choice, USER_ID)).toBe(decided);
        expect(await outcome).toBe(decided);
      },
    );

    it('from the main conversation cancels the approval and wakes its hook', async () => {
      const { broker, approvalId, outcome } = await waitingApproval();
      broker.service.hook('claude', {
        event: 'SessionStart',
        appSessionId: 'app-1',
        source: 'compact',
      });
      expect(await outcome).toBe('cancelled');
      expect(broker.store.getApproval(approvalId)).toMatchObject({
        state: 'cancelled',
        reason: 'SessionStart',
      });
      expect(broker.approvals.decideByButton(approvalId, 'approve', USER_ID)).toBe('closed');
    });
  });

  it('cancels when the session ends', async () => {
    const broker = await start();
    const { approvalId } = broker.service.hook('claude', permission());
    broker.service.hook('claude', { event: 'SessionEnd', appSessionId: 'app-1' });
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'cancelled',
      reason: 'SessionEnd',
    });
  });

  it('expires at the deadline', async () => {
    const broker = await start();
    const { approvalId } = broker.service.hook('claude', permission());
    now += APPROVAL.graceMs + APPROVAL_WAIT.afterGraceMs - 1000;
    broker.approvals.tick();
    expect(broker.store.getApproval(approvalId ?? '')?.state).toBe('waiting');
    now += 1000;
    broker.approvals.tick();
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'expired',
      reason: 'deadline',
    });
  });

  it('opens no approval when remoteApprovals is unset', async () => {
    const broker = await start(null);
    const result = broker.service.hook('claude', permission());
    expect(result.action).toBe('held');
    expect(result).not.toHaveProperty('approvalId');
    expect(approvalRows(broker)).toEqual([]);
  });

  it('a read-only prompt leaves a waiting approval waiting', async () => {
    const broker = await start();
    const { approvalId } = broker.service.hook('claude', permission());
    const read = broker.service.hook(
      'claude',
      permission({ toolName: 'Read', toolSummary: '/repo/a.ts' }),
    );
    expect(read.action).toBe('read_only');
    expect(broker.store.getApproval(approvalId ?? '')?.state).toBe('waiting');
  });

  it('a rejected MCP call cancels nothing', async () => {
    const broker = await start();
    const { approvalId, session } = broker.service.hook('claude', permission());
    now += APPROVAL.graceMs + 1000;
    expect(broker.service.flushHeldPings()).toBe(1);
    broker.store.setSessionKeyHash(session, hashSessionKey(mintSessionKey()));
    const notify = (platform: Platform, key: string) => () =>
      broker.service.notify({ platform, session, key, text: 'hi', urgency: 'fyi' });
    expect(notify('claude', mintSessionKey())).toThrow();
    expect(notify('codex', mintSessionKey())).toThrow();
    expect(broker.store.getApproval(approvalId ?? '')?.state).toBe('waiting');
  });

  it('a failure opening the approval rolls back the held prompt', async () => {
    const broker = await start();
    const first = broker.service.hook('claude', permission());
    const heldBefore = broker.store.heldPings(first.session);
    vi.spyOn(broker.approvals, 'open').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => broker.service.hook('claude', permission({ toolSummary: 'npm test' }))).toThrow(
      'disk full',
    );
    expect(broker.store.heldPings(first.session)).toEqual(heldBefore);
    expect(approvalRows(broker)).toEqual([
      expect.objectContaining({ id: first.approvalId, state: 'waiting' }),
    ]);
  });

  it('a second broker on a taken port expires nothing', async () => {
    const first = await start();
    const { approvalId } = first.service.hook('claude', permission());
    await expect(start(['claude'], first.port)).rejects.toBeInstanceOf(PortInUseError);
    expect(first.store.getApproval(approvalId ?? '')?.state).toBe('waiting');
  });

  it('expires waiting approvals at start', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-approvals-'));
    try {
      const first = await start(['claude'], 0, dir);
      const { approvalId } = first.service.hook('claude', permission());
      await stop(first);
      const second = await start(['claude'], 0, dir);
      expect(second.store.getApproval(approvalId ?? '')).toMatchObject({
        state: 'expired',
        reason: 'broker_restart',
      });
      await stop(second);
    } finally {
      for (const broker of running.splice(0)) await broker.stop();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('Approvals', () => {
  let store: Store;
  let now: number;
  let approvals: Approvals;
  let ping: HeldPingRecord;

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
    ping = store.holdPing({
      sessionId: 'claude/x/0001',
      kind: 'permission',
      text: 'Run?',
      dueAt: new Date(T0 + 60_000),
    });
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
      ping.id,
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

  it("the DM carries the held task's project (#301)", () => {
    holdTask(store, { id: 'claude/x/0001', platform: 'claude' }, 'crashmap');
    const id = openOne();
    const [approval, session] = [store.getApproval(id), store.getSession('claude/x/0001')];
    if (!approval || !session) throw new Error('nothing to post');
    expect(approvals.post(approval, ping, session, true)).toBe('sent');
    const post = store.getPost(store.getApproval(id)?.postId ?? -1);
    expect(post?.username).toBe('Claude Code · crashmap');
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

  it('the tick keeps an approval whose hook is mid-round or has not asked yet', async () => {
    const id = openOne();
    now += APPROVAL_WAIT.liveMs * 2;
    approvals.tick();
    expect(store.getApproval(id)?.state).toBe('waiting');

    // An earlier round ended long ago, but a new one is open.
    const first = new AbortController();
    const ended = approvals.wait(id, 'claude', first.signal);
    first.abort();
    await ended;
    const second = new AbortController();
    const open = approvals.wait(id, 'claude', second.signal);
    now += APPROVAL_WAIT.liveMs * 2;
    approvals.tick();
    expect(store.getApproval(id)?.state).toBe('waiting');
    second.abort();
    await open;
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
    expect(events.map((event) => event.kind)).toEqual(['approval.answer_sent']);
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
      approvals.open(session, { event: 'PermissionRequest', appSessionId: 'c' }, ping.id),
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
    expect(events('approval.opened')).toEqual([
      { approvalId: id, pingId: ping.id, tier: record?.tier },
    ]);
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
