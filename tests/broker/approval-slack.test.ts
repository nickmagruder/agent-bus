import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { approvalMessage } from '../../src/broker/approvals.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { APPROVAL, LIMITS, type HookInput } from '../../src/broker/service.ts';
import type { ApprovalRecord, SessionRecord } from '../../src/broker/store.ts';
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

  it('an approval DM stops at the cap: no DM, the approval cancelled', async () => {
    const broker = await start();
    const { approvalId, session } = broker.service.hook('claude', permission());
    for (let i = 0; i < LIMITS.urgentPerSession; i++) {
      broker.store.appendEvent({
        kind: 'notify',
        platform: 'claude',
        sessionId: session,
        data: { urgency: 'urgent', route: 'dm' },
      });
    }
    expect(await flush(broker)).toBe(0);
    expect(dms()).toEqual([]);
    expect(broker.store.getApproval(approvalId ?? '')).toMatchObject({
      state: 'cancelled',
      reason: 'rate_limited',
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
    expect(edit?.text).toContain('Answered in the app');
    expect(actionIds(edit?.blocks)).toEqual([]);
  });

  it('edits the DM on expiry', async () => {
    const broker = await start();
    broker.service.hook('claude', permission());
    await flush(broker);
    now = T0 + APPROVAL.graceMs + 10 * 60_000;
    broker.approvals.tick();
    await settle(broker);
    expect(slack.updates.at(-1)?.text).toContain('Expired: answer in the app');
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
    [{ state: 'approved', reason: 'button' }, 'Approved from Slack'],
    [{ state: 'denied', reason: 'button' }, 'Denied from Slack'],
    [{ state: 'cancelled', reason: 'stop' }, 'Answered in the app'],
    [{ state: 'cancelled', reason: 'superseded' }, 'Replaced by a newer prompt'],
    [{ state: 'expired', reason: 'deadline' }, 'Expired: answer in the app'],
    [{ state: 'expired', reason: 'broker_restart' }, 'Expired: answer in the app'],
    [{ state: 'expired', reason: 'no_hook' }, 'The app stopped waiting: answer in the app'],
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
