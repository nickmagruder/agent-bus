import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { App } from '@slack/bolt';
import {
  APPROVAL_REPLIES,
  APPROVAL_WAIT,
  Approvals,
  approvalMessage,
} from '../../src/broker/approvals.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { registerApprovalActions, toApprovalClick } from '../../src/broker/slack/inbound.ts';
import { APPROVAL, LIMITS, type HookInput } from '../../src/broker/service.ts';
import { Store, type ApprovalRecord, type SessionRecord } from '../../src/broker/store.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

const T0 = new Date('2026-12-04T10:00:00.000Z').getTime();
const DM = `D_${USER_ID}`;

interface Block {
  type: string;
  block_id?: string;
  elements?: { action_id?: string; text?: unknown }[];
}

const actionIds = (blocks: unknown): string[] =>
  ((blocks ?? []) as Block[])
    .filter((block) => block.type === 'actions')
    .flatMap((block) => (block.elements ?? []).map((element) => element.action_id ?? ''));

describe('approval DMs in Slack', () => {
  let dir: string;
  let now: number;
  let slack: FakeSlack;
  const running: Broker[] = [];

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-approval-slack-'));
    now = T0;
    slack = new FakeSlack();
  });

  afterEach(async () => {
    for (const broker of running.splice(0)) await broker.stop();
    await rm(dir, { recursive: true, force: true });
  });

  async function start(remoteApprovals: Platform[] = ['claude']): Promise<Broker> {
    const broker = await startBroker(
      {
        port: 0,
        dataDir: dir,
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
        remoteApprovals,
      },
      {
        log: silentLogger,
        slackApi: slack,
        connection: null,
        queueOptions: { minIntervalMs: 0 },
        digest: null,
        now: () => new Date(now),
        // Ticks are driven by hand.
        heldPingTickMs: 3_600_000,
        tickMs: 3_600_000,
      },
    );
    running.push(broker);
    return broker;
  }

  const permission = (fields: Partial<HookInput> = {}): HookInput => ({
    event: 'PermissionRequest',
    appSessionId: 'app-1',
    project: 'agent-bus',
    toolName: 'Bash',
    toolSummary: 'git status',
    ...fields,
  });

  /** Ends the grace, sends the held DMs and waits for Slack. */
  async function flush(broker: Broker): Promise<number> {
    now += APPROVAL.graceMs + 1000;
    const sent = broker.service.flushHeldPings();
    await broker.queue.idle();
    return sent;
  }

  /** Lets a close's wake run, then waits for Slack. */
  async function settle(broker: Broker): Promise<void> {
    await Promise.resolve();
    // The editor kicks the queue from a setImmediate.
    await new Promise((resolve) => setImmediate(resolve));
    await broker.queue.idle();
  }

  const dms = () => slack.posts.filter((post) => post.channel === DM);
  const notifies = (broker: Broker, session: string) =>
    broker.store.countEvents({ kind: 'notify', sessionId: session, since: new Date(0) });

  it('posts the approval DM with both buttons after the grace', async () => {
    const broker = await start();
    const { approvalId, session } = broker.service.hook('claude', permission());
    const before = notifies(broker, session);
    expect(await flush(broker)).toBe(1);

    expect(dms()).toHaveLength(1);
    const [dm] = dms();
    expect(actionIds(dm?.blocks)).toEqual(['agentbus_approval_approve', 'agentbus_approval_deny']);
    const actions = (dm?.blocks as Block[]).find((block) => block.type === 'actions');
    expect(actions?.block_id).toBe(approvalId);
    expect(dm?.text).toContain('git status');
    expect(dm?.text).toContain('Answer here or in the app.');

    const approval = broker.store.getApproval(approvalId ?? '');
    expect(approval?.state).toBe('waiting');
    expect(approval?.postId).not.toBeNull();
    expect(broker.store.heldPing(approval?.heldPingId ?? -1)?.state).toBe('sent');
    expect(notifies(broker, session)).toBe(before + 1);
  });

  it('a deny_only DM has Deny only', async () => {
    const broker = await start();
    broker.service.hook('claude', permission({ toolSummary: 'git push' }));
    await flush(broker);
    const [dm] = dms();
    expect(actionIds(dm?.blocks)).toEqual(['agentbus_approval_deny']);
    expect(dm?.text).toContain('Approve in the app; you can deny here.');
  });

  it('an approval DM is not throttled, and a newer prompt edits the last', async () => {
    const broker = await start();
    const first = broker.service.hook('claude', permission());
    await flush(broker);
    now += 30_000;
    broker.service.hook('claude', permission({ toolSummary: 'npm test' }));
    await settle(broker);
    await flush(broker);

    expect(dms()).toHaveLength(2);
    expect(dms()[1]?.text).toContain('npm test');
    expect(broker.store.getApproval(first.approvalId ?? '')?.reason).toBe('superseded');
    const edit = slack.updates.at(-1);
    expect(edit?.ts).toBe(dms()[0]?.ts);
    expect(edit?.text).toContain('Replaced by a newer prompt');
    expect(actionIds(edit?.blocks)).toEqual([]);
  });

  it.each([
    ['the urgent cap', LIMITS.urgentPerSession, 'urgent'],
    ['the overall cap', LIMITS.notifyPerSession, 'fyi'],
  ] as const)(
    'an approval DM stops at %s: no DM, the approval cancelled, audited',
    async (_cap, count, urgency) => {
      const broker = await start();
      const { approvalId, session } = broker.service.hook('claude', permission());
      // One transaction: up to 60 separate commits each wait on the disk,
      // which under a loaded full run pushed this test past its 5 s limit (#187).
      broker.store.transaction(() => {
        for (let i = 0; i < count; i++) {
          broker.store.appendEvent({
            kind: 'notify',
            platform: 'claude',
            sessionId: session,
            data: { urgency, route: 'digest' },
          });
        }
      });
      const waiting = broker.approvals.wait(
        approvalId ?? '',
        'claude',
        new AbortController().signal,
      );
      expect(await flush(broker)).toBe(0);
      expect(dms()).toEqual([]);
      const approval = broker.store.getApproval(approvalId ?? '');
      expect(approval).toMatchObject({ state: 'cancelled', reason: 'rate_limited', postId: null });
      expect(await waiting).toBe('cancelled');
      expect(broker.store.heldPing(approval?.heldPingId ?? -1)?.state).toBe('throttled');
      const denied = broker.store.db
        .prepare("SELECT data FROM events WHERE kind = 'denied' AND session_id = ?")
        .all(session) as { data: string }[];
      expect(denied.map((row) => JSON.parse(row.data) as unknown)).toEqual([
        { action: 'approval', reason: 'rate_limited' },
      ]);
    },
  );

  it('an approval past its deadline but not yet ticked expires and posts the plain DM', async () => {
    const broker = await start();
    const { approvalId } = broker.service.hook('claude', permission());
    // Past the 11 min deadline, still under APPROVAL.staleMs.
    now = T0 + APPROVAL.graceMs + 10 * 60_000 + 1000;
    expect(now - T0).toBeLessThan(APPROVAL.staleMs);
    broker.service.flushHeldPings();
    await settle(broker);
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'expired',
      reason: 'deadline',
      postId: null,
    });
    const [dm] = dms();
    expect(dm?.text).toContain('Answer in the app.');
    expect(actionIds(dm?.blocks)).toEqual([]);
  });

  it('a flush that rolls back sends no DM', async () => {
    const broker = await start();
    const { approvalId } = broker.service.hook('claude', permission());
    now += APPROVAL.graceMs + 1000;
    vi.spyOn(broker.store, 'closeHeldPing').mockImplementation(() => {
      throw new Error('disk full');
    });
    expect(() => broker.service.flushHeldPings()).toThrow('disk full');
    await settle(broker);
    expect(dms()).toEqual([]);
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'waiting',
      postId: null,
    });
  });

  it('held DMs without an approval post as before', async () => {
    const broker = await start([]);
    broker.service.hook('claude', permission());
    expect(await flush(broker)).toBe(1);
    const [dm] = dms();
    expect(dm?.text).toContain('Answer in the app.');
    expect(dm?.blocks ?? null).toBeNull();
  });

  it('edits the DM when the session moves on', async () => {
    const broker = await start();
    broker.service.hook('claude', permission());
    await flush(broker);
    broker.service.hook('claude', { event: 'Stop', appSessionId: 'app-1' });
    await settle(broker);
    const edit = slack.updates.at(-1);
    expect(edit?.ts).toBe(dms()[0]?.ts);
    expect(edit?.text).toContain('No longer waiting: the session moved on');
    expect(edit?.text).not.toContain('Answered in the app');
    expect(actionIds(edit?.blocks)).toEqual([]);
  });

  it.each(['Stop', 'Interrupt'])(
    "removes the buttons on Codex's %s without claiming an in-app answer",
    async (event) => {
      const broker = await start(['codex']);
      const { approvalId } = broker.service.hook('codex', permission());
      await flush(broker);
      expect(actionIds(dms()[0]?.blocks)).not.toEqual([]);
      broker.service.hook('codex', { event, appSessionId: 'app-1' });
      await settle(broker);
      expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
        state: 'cancelled',
        reason: event,
      });
      const edit = slack.updates.at(-1);
      expect(edit?.ts).toBe(dms()[0]?.ts);
      expect(edit?.text).toContain('No longer waiting: the session moved on');
      expect(edit?.text).not.toContain('Answered in the app');
      expect(actionIds(edit?.blocks)).toEqual([]);
    },
  );

  it('edits the DM on expiry', async () => {
    const broker = await start();
    broker.service.hook('claude', permission());
    await flush(broker);
    now = T0 + APPROVAL.graceMs + 10 * 60_000;
    broker.approvals.tick();
    await settle(broker);
    expect(slack.updates.at(-1)?.text).toContain('Expired: answer in the app');
  });

  describe('an approval whose hook stops during the grace', () => {
    /** One round, ended early, then a tick after `liveMs`. */
    async function abandon(broker: Broker): Promise<string> {
      const { approvalId, session } = broker.service.hook('claude', permission());
      const controller = new AbortController();
      const wait = broker.approvals.wait(approvalId ?? '', 'claude', controller.signal);
      controller.abort();
      await wait;
      now += APPROVAL_WAIT.liveMs;
      broker.approvals.tick();
      expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
        state: 'expired',
        reason: 'no_hook',
      });
      return session;
    }

    it('still stops at the urgent cap', async () => {
      const broker = await start();
      const session = await abandon(broker);
      broker.store.transaction(() => {
        for (let i = 0; i < LIMITS.urgentPerSession; i++) {
          broker.store.appendEvent({
            kind: 'notify',
            platform: 'claude',
            sessionId: session,
            data: { urgency: 'urgent', route: 'digest' },
          });
        }
      });
      expect(await flush(broker)).toBe(0);
      expect(dms()).toEqual([]);
      const pings = broker.store.db.prepare('SELECT state FROM held_pings').all();
      expect(pings).toMatchObject([{ state: 'throttled' }]);
    });

    it('still gets a plain DM, which a later event can edit', async () => {
      const broker = await start();
      await abandon(broker);
      expect(await flush(broker)).toBe(1);
      expect(actionIds(dms()[0]?.blocks)).toEqual([]);
      expect(dms()[0]?.text).toContain('The app stopped waiting: if it still asks, answer there.');
      expect(dms()[0]?.text).not.toContain('Answer in the app.');
      broker.service.hook('claude', { event: 'Stop', appSessionId: 'app-1' });
      await settle(broker);
      expect(slack.updates.at(-1)?.text).toContain('No longer waiting: the session moved on');
      expect(slack.updates.at(-1)?.text).not.toContain('The app stopped waiting');
    });

    it('is not throttled by another permission DM just before it', async () => {
      const broker = await start();
      broker.service.hook('claude', permission({ toolSummary: 'git log' }));
      expect(await flush(broker)).toBe(1);
      now += 5000;
      await abandon(broker);
      expect(await flush(broker)).toBe(1);
      expect(dms()).toHaveLength(2);
    });
  });

  it("a Codex completion that names no call doesn't claim an in-app answer", async () => {
    const broker = await start(['codex']);
    broker.service.hook('codex', permission());
    await flush(broker);
    broker.service.hook('codex', { event: 'PostToolUse', appSessionId: 'app-1' });
    await settle(broker);
    expect(slack.updates.at(-1)?.text).toContain('No longer waiting: the session moved on');
    expect(actionIds(slack.updates.at(-1)?.blocks)).toEqual([]);
  });

  describe('clicks', () => {
    /** An approval whose DM went out, with a hook listening unless `listening` is false. */
    async function sent(fields: Partial<HookInput> = {}, listening = true) {
      const broker = await start();
      const { approvalId, session } = broker.service.hook('claude', permission(fields));
      await flush(broker);
      const id = approvalId ?? '';
      const controller = new AbortController();
      const wait = listening ? broker.approvals.wait(id, 'claude', controller.signal) : undefined;
      return { broker, id, session, wait, controller };
    }

    const refusals = (broker: Broker) =>
      (
        broker.store.db
          .prepare("SELECT data FROM events WHERE kind = 'approval.refused'")
          .all() as { data: string }[]
      ).map((row) => JSON.parse(row.data) as Record<string, unknown>);

    const answersSent = (broker: Broker) =>
      (
        broker.store.db
          .prepare("SELECT data FROM events WHERE kind = 'approval.answer_sent' ORDER BY id")
          .all() as { data: string }[]
      ).map((row) => JSON.parse(row.data) as Record<string, unknown>);

    it('approve decides while a hook listens, and edits the DM', async () => {
      const { broker, id, wait } = await sent();
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('approved');
      expect(await wait).toBe('approved');
      expect(broker.store.getApproval(id)).toMatchObject({ state: 'approved', reason: 'button' });
      await settle(broker);
      const edit = slack.updates.at(-1);
      expect(edit?.ts).toBe(dms()[0]?.ts);
      expect(edit?.text).toContain(
        'Approve sent to the app; if you already answered there, that answer wins',
      );
      expect(edit?.text).not.toContain('Approved');
      expect(answersSent(broker)).toEqual([
        { approvalId: id, reason: 'button', answer: 'approve' },
      ]);
      expect(broker.store.countEvents({ kind: 'approval.approved', since: new Date(0) })).toBe(0);
      expect(actionIds(edit?.blocks)).toEqual([]);
    });

    it('deny decides, on either tier', async () => {
      const approvable = await sent();
      expect(approvable.broker.approvals.decideByButton(approvable.id, 'deny', USER_ID)).toBe(
        'denied',
      );
      expect(await approvable.wait).toBe('denied');
      await settle(approvable.broker);
      expect(slack.updates.at(-1)?.text).toContain(
        'Deny sent to the app; if you already answered there, that answer wins',
      );
      expect(slack.updates.at(-1)?.text).not.toContain('Denied');
      expect(answersSent(approvable.broker)).toEqual([
        { approvalId: approvable.id, reason: 'button', answer: 'deny' },
      ]);

      const denyOnly = await sent({ appSessionId: 'app-2', toolSummary: 'git push' });
      expect(denyOnly.broker.approvals.decideByButton(denyOnly.id, 'deny', USER_ID)).toBe('denied');
      expect(await denyOnly.wait).toBe('denied');
    });

    it('refuses approve on deny_only, leaving it waiting', async () => {
      const { broker, id } = await sent({ toolSummary: 'git push' });
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('not_approvable');
      expect(broker.store.getApproval(id)?.state).toBe('waiting');
    });

    it('a click with no hook listening closes it as expired', async () => {
      const { broker, id, wait, controller } = await sent();
      controller.abort();
      expect(await wait).toBe('waiting');
      now += APPROVAL_WAIT.liveMs + 1000;
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('no_hook');
      expect(broker.store.getApproval(id)).toMatchObject({ state: 'expired', reason: 'no_hook' });
      await settle(broker);
      expect(slack.updates.at(-1)?.text).toContain('The app stopped waiting');
      expect(answersSent(broker)).toEqual([]);
      expect(broker.store.countEvents({ kind: 'approval.expired', since: new Date(0) })).toBe(1);
    });

    it('the tick removes the buttons once no hook is listening', async () => {
      const { broker, id, wait, controller } = await sent();
      controller.abort();
      await wait;
      now += APPROVAL_WAIT.liveMs - 1;
      broker.approvals.tick();
      expect(broker.store.getApproval(id)?.state).toBe('waiting');
      now += 1;
      broker.approvals.tick();
      expect(broker.store.getApproval(id)).toMatchObject({ state: 'expired', reason: 'no_hook' });
      await settle(broker);
      expect(slack.updates.at(-1)?.text).toContain('The app stopped waiting');
      expect(actionIds(slack.updates.at(-1)?.blocks)).toEqual([]);
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('closed');
      expect(answersSent(broker)).toEqual([]);
    });

    it('a click just after a round ended still decides', async () => {
      const { broker, id, wait, controller } = await sent();
      controller.abort();
      await wait;
      now += APPROVAL_WAIT.liveMs - 1000;
      expect(broker.approvals.decideByButton(id, 'deny', USER_ID)).toBe('denied');
    });

    it('ignores clicks from another user, auditing them without text', async () => {
      const { broker, id, session } = await sent();
      expect(broker.approvals.decideByButton(id, 'approve', 'U999OTHER')).toBe('not_you');
      expect(broker.store.getApproval(id)?.state).toBe('waiting');
      expect(refusals(broker)).toEqual([
        { reason: 'not_human', user: 'U999OTHER', approvalId: id },
      ]);
      const row = broker.store.db
        .prepare("SELECT session_id FROM events WHERE kind = 'approval.refused'")
        .get() as { session_id: string };
      expect(row.session_id).toBe(session);
    });

    it('another user learns nothing about an ID, and long IDs are cut in the audit', async () => {
      const broker = await start();
      const long = `ap-${'f'.repeat(200)}`;
      expect(broker.approvals.decideByButton(long, 'approve', `U${'9'.repeat(100)}`)).toBe(
        'not_you',
      );
      const [refusal] = refusals(broker);
      expect(String(refusal?.approvalId)).toHaveLength(20);
      expect(String(refusal?.user)).toHaveLength(40);
    });

    it('a click on a closed approval is too late', async () => {
      const { broker, id } = await sent();
      broker.service.hook('claude', { event: 'Stop', appSessionId: 'app-1' });
      await settle(broker);
      expect(slack.updates.at(-1)?.text).toContain('No longer waiting');
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('closed');
      expect(broker.store.getApproval(id)).toMatchObject({ state: 'cancelled', reason: 'Stop' });
      expect(answersSent(broker)).toEqual([]);
      expect(broker.store.countEvents({ kind: 'approval.cancelled', since: new Date(0) })).toBe(1);
    });

    it.each(['approve', 'deny'] as const)(
      'keeps saying my %s was only sent when the session then shows an in-app answer',
      async (choice) => {
        const { broker, id } = await sent();
        broker.approvals.decideByButton(id, choice, USER_ID);
        await settle(broker);
        // I had answered in the app first; its next event comes too late to cancel.
        broker.service.hook('claude', { event: 'Stop', appSessionId: 'app-1' });
        await settle(broker);
        expect(slack.updates.at(-1)?.text).toContain('if you already answered there');
        expect(answersSent(broker)).toEqual([{ approvalId: id, reason: 'button', answer: choice }]);
        expect(broker.store.countEvents({ kind: 'approval.cancelled', since: new Date(0) })).toBe(
          0,
        );
      },
    );

    it('a click past the deadline, before the tick, expires it instead', async () => {
      const { broker, id } = await sent();
      now = T0 + APPROVAL.graceMs + APPROVAL_WAIT.afterGraceMs;
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('closed');
      expect(broker.store.getApproval(id)).toMatchObject({ state: 'expired', reason: 'deadline' });
    });

    it('a second click is too late and keeps the first decision', async () => {
      const { broker, id, wait } = await sent();
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('approved');
      expect(await wait).toBe('approved');
      expect(broker.approvals.decideByButton(id, 'deny', USER_ID)).toBe('closed');
      expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('closed');
      expect(broker.store.getApproval(id)).toMatchObject({ state: 'approved', reason: 'button' });
      expect(answersSent(broker)).toHaveLength(1);
      expect(answersSent(broker)[0]).toMatchObject({ answer: 'approve' });
    });

    it('a click on an unknown approval', async () => {
      const broker = await start();
      expect(broker.approvals.decideByButton('ap-000000000000', 'deny', USER_ID)).toBe('unknown');
    });
  });
});

describe('approvalMessage', () => {
  const session = { id: 'claude/agent-bus/0001' } as SessionRecord;
  const pingText = ':lock: Waiting for your approval to use `Bash`\nAnswer in the app.';
  const approval = (fields: Partial<ApprovalRecord>): ApprovalRecord => ({
    id: 'ap-0123456789ab',
    sessionId: session.id,
    platform: 'claude',
    heldPingId: 1,
    tier: 'approvable',
    state: 'waiting',
    reason: null,
    postId: 1,
    createdAt: '',
    deadlineAt: '',
    closedAt: null,
    ...fields,
  });

  it.each([
    [
      { state: 'approved', reason: 'button' },
      'Approve sent to the app; if you already answered there, that answer wins',
    ],
    [
      { state: 'denied', reason: 'button' },
      'Deny sent to the app; if you already answered there, that answer wins',
    ],
    [{ state: 'cancelled', reason: 'PostToolUse' }, 'Answered in the app'],
    [{ state: 'cancelled', reason: 'Stop' }, 'No longer waiting: the session moved on'],
    [{ state: 'cancelled', reason: 'mcp' }, 'No longer waiting: the session moved on'],
    [{ state: 'cancelled', reason: 'superseded' }, 'Replaced by a newer prompt'],
    [{ state: 'expired', reason: 'deadline' }, 'Expired: answer in the app'],
    [{ state: 'expired', reason: 'broker_restart' }, 'Expired: answer in the app'],
    [
      { state: 'expired', reason: 'no_hook' },
      'The app stopped waiting: if it still asks, answer there',
    ],
  ] as const)('a closed DM says what happened: %o', (fields, outcome) => {
    const message = approvalMessage(session, approval(fields), pingText);
    expect(message.text).toContain(outcome);
    expect(message.text).not.toContain('Answer in the app.');
    expect(actionIds(message.blocks)).toEqual([]);
  });

  it('a waiting DM replaces the last line by tier', () => {
    expect(approvalMessage(session, approval({}), pingText).text).toMatch(
      /Answer here or in the app\.$/,
    );
    expect(approvalMessage(session, approval({ tier: 'deny_only' }), pingText).text).toMatch(
      /Approve in the app; you can deny here\.$/,
    );
  });
});

describe('approval DM edits without the queue running', () => {
  const sessionId = 'claude/x/0001';
  let store: Store;
  let approvals: Approvals;
  let edits: unknown[];
  let approvalId: string;
  let postId: number;

  beforeEach(() => {
    store = new Store(':memory:', { now: () => new Date(T0) });
    store.insertSession({
      id: sessionId,
      platform: 'claude',
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'proj-x',
    });
    const ping = store.holdPing({
      sessionId,
      kind: 'permission',
      text: ':lock: Run `git status`?\nAnswer in the app.',
      dueAt: new Date(T0 + 60_000),
    });
    edits = [];
    approvals = new Approvals({
      store,
      clock: () => new Date(T0),
      enabled: new Set<Platform>(['claude']),
      // Never sends: the DM stays queued.
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
      editor: { update: (...args) => edits.push(args) },
    });
    const session = store.getSession(sessionId);
    if (!session) throw new Error('no session');
    const approval = approvals.open(
      session,
      {
        event: 'PermissionRequest',
        appSessionId: 'a',
        toolName: 'Bash',
        toolSummary: 'git status',
      },
      ping.id,
    );
    if (!approval) throw new Error('no approval');
    expect(approvals.post(approval, ping, session, true)).toBe('sent');
    approvalId = approval.id;
    postId = store.getApproval(approvalId)?.postId ?? -1;
  });

  afterEach(() => {
    approvals.stop();
    store.close();
  });

  it('a close rewrites the DM while it is still queued', async () => {
    approvals.close(approvalId, 'denied', 'button');
    await Promise.resolve();
    const post = store.getPost(postId);
    expect(post?.state).toBe('queued');
    expect(post?.text).toContain('Deny sent to the app');
    expect(actionIds(post?.blocks)).toEqual([]);
    expect(edits).toEqual([]);
  });

  it('a rolled-back close leaves the DM as it was', async () => {
    const before = store.getPost(postId);
    expect(() =>
      store.transaction(() => {
        approvals.close(approvalId, 'approved', 'button');
        throw new Error('roll back');
      }),
    ).toThrow('roll back');
    await Promise.resolve();
    expect(store.getPost(postId)).toEqual(before);
    expect(actionIds(before?.blocks)).toEqual([
      'agentbus_approval_approve',
      'agentbus_approval_deny',
    ]);
    expect(edits).toEqual([]);
  });
});

describe('approval buttons in Slack', () => {
  const body = { user: { id: USER_ID } };
  const button = (fields: Record<string, unknown> = {}) => ({
    type: 'button',
    action_id: 'agentbus_approval_approve',
    block_id: 'ap-0123456789ab',
    ...fields,
  });

  it('toApprovalClick parses only approval buttons', () => {
    expect(toApprovalClick(body, button())).toEqual({
      approvalId: 'ap-0123456789ab',
      choice: 'approve',
      userId: USER_ID,
    });
    expect(toApprovalClick(body, button({ action_id: 'agentbus_approval_deny' }))?.choice).toBe(
      'deny',
    );
    expect(toApprovalClick(body, button({ action_id: 'agentbus_answer_1' }))).toBeUndefined();
    expect(toApprovalClick(body, button({ action_id: 'agentbus_approval_maybe' }))).toBeUndefined();
    expect(toApprovalClick(body, button({ block_id: undefined }))).toBeUndefined();
    expect(toApprovalClick(body, button({ type: 'static_select' }))).toBeUndefined();
    expect(toApprovalClick({}, button())).toBeUndefined();
    expect(toApprovalClick(body, null)).toBeUndefined();
  });

  type Handler = (args: {
    ack: () => Promise<void>;
    body: unknown;
    action: unknown;
    respond: (message: unknown) => Promise<void>;
  }) => Promise<void>;

  function register(decide: Approvals['decideByButton']) {
    let handler: Handler | undefined;
    const app = {
      action: (_pattern: unknown, registered: Handler) => {
        handler = registered;
      },
    } as unknown as App;
    const log = vi.fn();
    const calls: string[] = [];
    const approvals = {
      decideByButton: (...args: Parameters<Approvals['decideByButton']>) => {
        calls.push('decide');
        return decide(...args);
      },
    } as Approvals;
    registerApprovalActions(app, approvals, log);
    const click = async (action: unknown) => {
      calls.length = 0;
      const replies: unknown[] = [];
      await handler?.({
        ack: async () => {
          calls.push('ack');
        },
        body,
        action,
        respond: async (message) => {
          calls.push('respond');
          replies.push(message);
        },
      });
      return { calls, replies };
    };
    return { click, log };
  }

  it('acks, then decides; a decision gets no reply', async () => {
    const decide = vi.fn<Approvals['decideByButton']>(() => 'approved');
    const { click, log } = register(decide);
    const { calls, replies } = await click(button());
    expect(calls).toEqual(['ack', 'decide']);
    expect(replies).toEqual([]);
    expect(decide).toHaveBeenCalledWith('ap-0123456789ab', 'approve', USER_ID);
    expect(log).toHaveBeenCalledWith('info', 'approve sent to the app by button', {
      approval: 'ap-0123456789ab',
    });
  });

  it.each(['closed', 'not_approvable', 'no_hook', 'unknown'] as const)(
    'answers %s with an ephemeral reply',
    async (outcome) => {
      const { click } = register(() => outcome);
      const { calls, replies } = await click(button());
      expect(calls).toEqual(['ack', 'decide', 'respond']);
      expect(replies).toEqual([
        { response_type: 'ephemeral', replace_original: false, text: APPROVAL_REPLIES[outcome] },
      ]);
    },
  );

  it('says nothing to another user', async () => {
    const { click, log } = register(() => 'not_you');
    expect((await click(button())).replies).toEqual([]);
    expect(log).not.toHaveBeenCalled();
  });

  it('ignores a payload that is not an approval click', async () => {
    const decide = vi.fn<Approvals['decideByButton']>();
    const { click } = register(decide);
    expect((await click(button({ action_id: 'agentbus_answer_0' }))).calls).toEqual(['ack']);
    expect(decide).not.toHaveBeenCalled();
  });

  it('a failure is logged and answered, never thrown', async () => {
    const { click, log } = register(() => {
      throw new Error('disk full');
    });
    const { calls, replies } = await click(button());
    expect(calls).toEqual(['ack', 'decide', 'respond']);
    expect(JSON.stringify(replies)).toContain('nothing was decided');
    expect(log).toHaveBeenCalledWith('error', 'Slack approval button handling failed', {
      error: 'disk full',
    });
  });
});
