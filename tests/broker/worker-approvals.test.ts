import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import * as wa from '../../src/broker/worker-approvals.ts';

const T0 = new Date('2026-12-27T10:00:00.000Z').getTime();
const OWNER = 'U_OWNER_1';
const OTHER = 'U_OTHER_2';
const BASE = {
  workerRunId: 'w-11223344',
  sessionId: 'claude/agent-bus/aaaa',
  platform: 'claude' as const,
  toolName: 'Edit',
};
const TASK = 't-3f2a1b';
const WT = 'C:\\wt\\t-3f2a1b';
const DEADLINE = wa.WORKER_APPROVAL_WAIT.deadlineMs;
const flush = async () => {
  await Promise.resolve();
  await Promise.resolve();
};
const at = <T>(xs: readonly T[], i: number): T => {
  if (xs[i] === undefined) throw new Error(`missing item ${i}`);
  return xs[i];
};
const hasActions = (m: wa.WorkerApprovalMessage) =>
  m.blocks.some((b) => (b as { type: string }).type === 'actions');
const expectDeny = (d: wa.WorkerApprovalDecision, state: string, reason: string) =>
  expect(d).toMatchObject({ outcome: 'deny', state, reason });
const seed = (
  s: wa.InMemoryWorkerApprovalStore,
  id: string,
  tier: 'approvable' | 'deny_only' = 'approvable',
) => s.create({ id, ...BASE, tier, createdAt: new Date(T0), deadlineAt: new Date(T0 + DEADLINE) });
const req = (o?: Partial<wa.WorkerApprovalRequest>): wa.WorkerApprovalRequest => ({
  ...BASE,
  taskId: TASK,
  summary: 'src/broker/example.ts',
  tier: 'approvable',
  worktreePath: WT,
  ...o,
});
type Dm = { approval: wa.WorkerApprovalRecord; message: wa.WorkerApprovalMessage; postId: number };

function makeHarness(o?: Partial<wa.WorkerApprovalSlack>) {
  let now = T0;
  let seq = 1;
  const store = new wa.InMemoryWorkerApprovalStore();
  const dms: Dm[] = [];
  const edits: Dm[] = [];
  const notices: { taskId: string; line: string }[] = [];
  const slack: wa.WorkerApprovalSlack = {
    sendApprovalDm:
      o?.sendApprovalDm ??
      ((approval, message) => {
        const postId = seq++;
        dms.push({ approval, message, postId });
        return postId;
      }),
    updateApprovalDm:
      o?.updateApprovalDm ??
      ((approval, postId, message) => {
        edits.push({ approval, postId, message });
      }),
    postTaskThreadNotice:
      o?.postTaskThreadNotice ??
      ((taskId, line) => {
        notices.push({ taskId, line });
      }),
  };
  const gate = new wa.WorkerApprovals({
    store,
    slack,
    humanUserId: OWNER,
    clock: () => new Date(now),
    log: silentLogger,
  });
  return { store, gate, dms, edits, notices, advance: (ms: number) => (now += ms) };
}

describe('WorkerApprovals', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(T0);
  });
  afterEach(() => vi.useRealTimers());

  it('rejects empty humanUserId, invalid taskIds, and rolls back failed transactions', async () => {
    const empty = { sendApprovalDm: () => null, postTaskThreadNotice: () => undefined };
    expect(
      () =>
        new wa.WorkerApprovals({
          store: new wa.InMemoryWorkerApprovalStore(),
          slack: empty,
          humanUserId: '  ',
        }),
    ).toThrow(RangeError);
    const { gate, store } = makeHarness();
    await expect(gate.request(req({ taskId: 'bad;rm' }))).rejects.toThrow(RangeError);
    expect(() =>
      store.transaction(() => {
        seed(store, 'wa-000000000001');
        store.appendEvent({ kind: 'test', platform: 'claude', sessionId: 's-1', data: {} });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.get('wa-000000000001')).toBeUndefined();
    expect(store.events()).toHaveLength(0);
  });

  describe('approvable tier', () => {
    it.each([
      ['approve', 'approved', 'allow_once', 'approved', 'Approved once in Slack'],
      ['deny', 'denied', 'deny', 'denied', 'Denied in Slack'],
    ] as const)(
      'sends immediate DM and handles owner %s',
      async (choice, clicked, out, st, txt) => {
        const { gate, store, dms, edits, notices } = makeHarness();
        const pending = gate.request(req());
        await flush();
        expect(notices).toHaveLength(0);
        const dm = at(dms, 0);
        expect(wa.newWorkerApprovalId()).toMatch(/^wa-[0-9a-f]{12}$/);
        expect(dm.approval.id).toMatch(/^wa-[0-9a-f]{12}$/);
        expect(dm.approval.deadlineAt).toBe(new Date(T0 + DEADLINE).toISOString());
        const actions = dm.message.blocks[1] as {
          block_id: string;
          elements: { action_id: string }[];
        };
        expect(actions.block_id).toBe(dm.approval.id);
        expect(actions.elements.map((e) => e.action_id)).toEqual([
          'agentbus_worker_approval_approve',
          'agentbus_worker_approval_deny',
        ]);
        expect(actions.elements.every((e) => wa.WORKER_APPROVAL_ACTION.test(e.action_id))).toBe(
          true,
        );
        expect(gate.decideByButton(dm.approval.id, choice, OWNER)).toBe(clicked);
        expect(await pending).toMatchObject({
          approvalId: dm.approval.id,
          outcome: out,
          state: st,
          reason: 'button',
        });
        expect(store.get(dm.approval.id)).toMatchObject({
          state: st,
          reason: 'button',
          postId: dm.postId,
        });
        expect(hasActions(at(edits, 0).message)).toBe(false);
        expect(at(edits, 0).message.text).toContain(txt);
      },
    );

    it('fails closed on 10 min timeout and on tick()', async () => {
      const a = makeHarness();
      const p1 = a.gate.request(req());
      await flush();
      vi.advanceTimersByTime(DEADLINE);
      expectDeny(await p1, 'expired', 'deadline');
      expect(at(a.edits, 0).message.text).toContain('Expired and denied automatically');
      const b = makeHarness();
      const p2 = b.gate.request(req());
      await flush();
      b.advance(DEADLINE + 1);
      expect(b.gate.tick()).toBe(1);
      expectDeny(await p2, 'expired', 'deadline');
      expect(b.store.get(at(b.dms, 0).approval.id)?.state).toBe('expired');
    });

    it('fails closed on AbortSignal, cancelForRun(), and stop()', async () => {
      const { gate, dms } = makeHarness();
      const pre = new AbortController();
      pre.abort();
      expectDeny(await gate.request(req({ signal: pre.signal })), 'cancelled', 'aborted');
      expect(dms).toHaveLength(0);
      const mid = new AbortController();
      const [pMid, pRun, pStop] = [
        gate.request(req({ signal: mid.signal })),
        gate.request(req({ workerRunId: 'w-aaaaaaaa' })),
        gate.request(req({ workerRunId: 'w-bbbbbbbb' })),
      ];
      await flush();
      mid.abort();
      expectDeny(await pMid, 'cancelled', 'aborted');
      expect(gate.cancelForRun('w-aaaaaaaa', 'run_ended')).toBe(1);
      expectDeny(await pRun, 'cancelled', 'run_ended');
      gate.stop();
      expectDeny(await pStop, 'cancelled', 'broker_stop');
    });

    it.each([
      () => {
        throw new Error('down abk_secretvalue12345');
      },
      () => Promise.reject(new Error('rate_limited super-secret-token')),
    ])('fails closed and scrubs secrets on sendApprovalDm failure', async (sendApprovalDm) => {
      const { gate, store } = makeHarness({ sendApprovalDm });
      expectDeny(
        await gate.request(req({ secrets: ['super-secret-token'] })),
        'denied',
        'slack_error',
      );
      const err = String(
        store.events().find((e) => e.kind === 'worker_approval.slack_error')?.data.error,
      );
      expect(err).not.toMatch(/abk_secretvalue12345|super-secret-token/);
    });

    it('resolves cancel immediately and strips buttons on late sendApprovalDm', async () => {
      let resolveDm!: (postId: number) => void;
      const { gate, edits, store } = makeHarness({
        sendApprovalDm: () =>
          new Promise<number>((r) => {
            resolveDm = r;
          }),
      });
      const pending = gate.request(req());
      await flush();
      expect(gate.cancelForRun('w-11223344', 'turn_cancelled')).toBe(1);
      expectDeny(await pending, 'cancelled', 'turn_cancelled');
      resolveDm(42);
      await flush();
      expect(at(edits, 0).postId).toBe(42);
      expect(hasActions(at(edits, 0).message)).toBe(false);
      expect(store.waiting()).toHaveLength(0);
    });

    it('fails closed on restart recovery and denies waiterless clicks', () => {
      const { gate, store } = makeHarness();
      const stale = seed(store, 'wa-deadbeef0001');
      expect(gate.decideByButton(stale.id, 'approve', OWNER)).toBe('not_waiting');
      expect(store.get(stale.id)).toMatchObject({ state: 'denied', reason: 'no_waiter' });
      expect(wa.WORKER_APPROVAL_REPLIES.not_waiting).toBeDefined();
      const restart = seed(store, 'wa-deadbeef0002');
      expect(gate.failClosedAtStart()).toBe(1);
      expect(store.get(restart.id)).toMatchObject({ state: 'expired', reason: 'broker_restart' });
    });

    it('sanitizes mentions, newlines, backticks, keys, and secrets in DM', async () => {
      const { gate, dms } = makeHarness();
      const pending = gate.request(
        req({
          toolName: 'Edit\n<!channel>',
          summary: '`boom` <@U999> abk_abcdefgh12345678 secret-xyz',
          secrets: ['secret-xyz'],
        }),
      );
      await flush();
      const text = at(dms, 0).message.text;
      expect(text).not.toMatch(/<!channel>|<@U999>|abk_abcdefgh12345678|secret-xyz/);
      expect(text).toContain('&lt;!channel&gt;');
      expect(text).toContain('abk_[hidden]');
      expect(text).toContain('[redacted]');
      expect(text).toContain("'boom'");
      gate.cancelForRun('w-11223344');
      await pending;
    });
  });

  describe('deny_only tier', () => {
    it('auto-denies without DM and posts a sanitized one-line notice', async () => {
      const { gate, store, dms, notices } = makeHarness();
      const d = await gate.request(
        req({
          tier: 'deny_only',
          toolName: 'Bash',
          summary: 'git push\n<!here> abk_abcdefgh12345678 my-secret',
          secrets: ['my-secret'],
        }),
      );
      expect(dms).toHaveLength(0);
      expectDeny(d, 'denied', 'auto_deny');
      expect(d.outcome === 'deny' && d.message).toContain(`node scripts/resume-worker.ts ${TASK}`);
      expect(store.get(d.approvalId)).toMatchObject({
        tier: 'deny_only',
        state: 'denied',
        reason: 'auto_deny',
      });
      const notice = at(notices, 0);
      expect(notice.taskId).toBe(TASK);
      expect(notice.line).not.toMatch(/\n|<!here>|abk_abcdefgh12345678|my-secret/);
      expect(notice.line).toContain(`node scripts/resume-worker.ts ${TASK}`);
    });

    it('still denies when notice fails and blocks Approve on deny_only records', async () => {
      const { gate, store } = makeHarness({
        postTaskThreadNotice: () => Promise.reject(new Error('offline')),
      });
      expectDeny(
        await gate.request(req({ tier: 'deny_only', toolName: 'Bash', summary: 'gh pr create' })),
        'denied',
        'auto_deny',
      );
      expect(store.events().some((e) => e.kind === 'worker_approval.notice_failed')).toBe(true);
      const rec = seed(store, 'wa-denyonly0001', 'deny_only');
      expect(gate.decideByButton(rec.id, 'approve', OWNER)).toBe('not_approvable');
      expect(store.get(rec.id)?.state).toBe('waiting');
      expect(hasActions(wa.workerApprovalMessage(rec, TASK, 'git push'))).toBe(false);
    });
  });

  it('rejects and audits wrong user, unknown ID, duplicate, and expired clicks', async () => {
    const { gate, store, dms, advance } = makeHarness();
    const first = gate.request(req());
    await flush();
    const id = at(dms, 0).approval.id;
    expect(gate.decideByButton(id, 'approve', OTHER)).toBe('not_you');
    expect(wa.WORKER_APPROVAL_REPLIES.not_you).toBeUndefined();
    expect(gate.decideByButton('wa-missing00000', 'approve', OWNER)).toBe('unknown');
    expect(gate.decideByButton(id, 'approve', OWNER)).toBe('approved');
    expect(await first).toMatchObject({ outcome: 'allow_once' });
    expect(gate.decideByButton(id, 'deny', OWNER)).toBe('closed');
    const second = gate.request(req());
    await flush();
    advance(DEADLINE + 10);
    expect(gate.decideByButton(at(dms, 1).approval.id, 'approve', OWNER)).toBe('closed');
    expectDeny(await second, 'expired', 'deadline');
    const refused = store
      .events()
      .filter((e) => e.kind === 'worker_approval.refused')
      .map((e) => e.data.reason);
    expect(refused).toEqual(['not_human', 'unknown', 'already_closed', 'expired']);
  });

  it('formats T14-safe takeover notices and validates inputs', () => {
    const n = wa.formatWorkerTakeoverNotice(TASK, WT, 'git push\n<!channel> abk_abcdefgh12345678');
    expect(n).toContain(WT);
    expect(n).toContain(`node scripts/resume-worker.ts ${TASK}`);
    expect(n).not.toMatch(/\n|<!channel>|abk_abcdefgh12345678/);
    expect(n).toContain('abk_[hidden]');
    expect(wa.formatWorkerTakeoverNotice(TASK, WT)).not.toContain('()');
    expect(() => wa.formatWorkerTakeoverNotice('bad', WT)).toThrow(RangeError);
    expect(() => wa.formatWorkerTakeoverNotice(TASK, '  ')).toThrow(RangeError);
    expect(
      wa.formatWorkerTakeoverNotice(
        TASK,
        WT,
        'x'.repeat(wa.WORKER_APPROVAL_LIMITS.maxReasonChars + 50),
      ),
    ).toContain('…');
  });
});
