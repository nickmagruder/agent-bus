import { describe, expect, it } from 'vitest';
import {
  canMoveWorkItem,
  InMemoryWorkQueueStore,
  newWorkItemId,
  WORK_ITEM_OPEN_STATES,
  WORK_ITEM_STATES,
  WORK_ITEM_TRANSITIONS,
  WORK_PRIORITIES,
  WORK_QUEUE_LIMITS,
  WorkQueue,
  WorkQueueError,
  type LockCaller,
  type LockHolder,
  type QueueWorkInput,
  type UpdateWorkInput,
  type WorkItemDecision,
  type WorkItemState,
  type WorkTaskGateway,
} from '../../src/broker/work-queue.ts';

function fakeEnv(initialLock: LockHolder | null = { session: 'claude/agent-bus/aaaa', epoch: 1 }) {
  let holder = initialLock;
  let tick = 0;
  let seq = 0;
  const openTasks = new Set<string>();
  const withdrawMode = new Map<string, 'withdrawn' | 'claimed' | 'already_closed'>();
  const store = new InMemoryWorkQueueStore();
  const tasks: WorkTaskGateway = {
    isOpen: (id) => openTasks.has(id),
    withdrawUnclaimed: (id) => {
      const outcome = withdrawMode.get(id) ?? 'withdrawn';
      if (outcome !== 'claimed') openTasks.delete(id);
      return outcome;
    },
  };
  const queue = new WorkQueue({
    store,
    lock: { current: () => holder },
    tasks,
    now: () => new Date(Date.parse('2026-12-27T12:00:00.000Z') + tick++ * 1000),
    idGenerator: () => `w-00000${++seq}`,
  });
  const setLock = (next: LockHolder | null) => (holder = next);
  const h = () => holder as LockHolder;
  const add = (o: Partial<QueueWorkInput> = {}, who: LockCaller = h()) =>
    queue.queueWork(who, inp(o));
  const upd = (input: UpdateWorkInput, who: LockCaller = h()) => queue.updateWork(who, input);
  const disp = (id: string, taskId: string, platform: 'codex' | 'claude' = 'codex') =>
    queue.dispatchTask(id, { taskId, platform });
  const out = (id: string, kind: Parameters<WorkQueue['recordTaskOutcome']>[1]) =>
    queue.recordTaskOutcome(id, kind);
  return {
    store,
    queue,
    openTasks,
    withdrawMode,
    setLock,
    current: () => holder,
    add,
    upd,
    disp,
    out,
  };
}

const inp = (o: Partial<QueueWorkInput> = {}): QueueWorkInput => ({
  requestId: 'req-1',
  title: 'Queue core',
  brief: 'Private brief.',
  project: 'agent-bus',
  routes: [{ platform: 'codex', model: 'gpt-5', effort: 'medium' }],
  priority: 2,
  ...o,
});
const dec: WorkItemDecision = {
  at: '2026-12-27T12:00:00.000Z',
  selectedPlatform: 'codex',
  reasonCode: 'waiting_quota',
  reason: 'Shadow decision.',
  scores: [{ platform: 'codex', balance: 40, reason: null }],
};
function expectCode(fn: () => unknown, code: WorkQueueError['code']) {
  try {
    fn();
    expect.unreachable(`Expected ${code}`);
  } catch (err) {
    expect(err).toBeInstanceOf(WorkQueueError);
    expect((err as WorkQueueError).code).toBe(code);
  }
}

describe('work-queue', () => {
  it('matches the transition matrix, generates w- IDs, and rolls back txns', () => {
    expect([WORK_PRIORITIES, WORK_QUEUE_LIMITS.maxRoutes]).toEqual([[1, 2, 3], 4]);
    expect(newWorkItemId()).toMatch(/^w-[0-9a-f]{6}$/);
    expect(WORK_ITEM_OPEN_STATES).toEqual(new Set(['queued', 'dispatched', 'reported', 'held']));
    for (const f of WORK_ITEM_STATES) {
      for (const t of WORK_ITEM_STATES) {
        expect(canMoveWorkItem(f, t)).toBe(WORK_ITEM_TRANSITIONS[f].includes(t));
      }
    }
    const { store, add } = fakeEnv();
    const created = add();
    const saved = store.getById(created.id);
    expect(saved).toBeDefined();
    expect(() =>
      store.transaction(() => {
        if (saved) store.update({ ...saved, title: 'Mutated' });
        throw new Error('boom');
      }),
    ).toThrow('boom');
    expect(store.getById(created.id)?.title).toBe('Queue core');
  });

  it('deduplicates requestId, refuses secrets, validates bounds and auth', () => {
    const { add, upd, store, setLock } = fakeEnv();
    const holder = { session: 'claude/agent-bus/aaaa', epoch: 1 };
    const first = add({ requestId: 'idem' }, holder);
    expect(add({ requestId: 'idem', title: 'Other' }, holder).id).toBe(first.id);
    expect(store.list()).toHaveLength(1);
    const key = 'abk_' + 'a'.repeat(24);
    for (const s of [
      { requestId: key },
      { title: `t ${key}` },
      { brief: `b ${key}` },
      { project: key },
      { pr: { repo: `o/${key}`, number: 1 } },
      { work: { issueRef: `o/${key}#1` } },
      { work: { estimate: { window: key, percent: 10 } } },
      { routes: [{ platform: 'codex', model: key }] },
      { routes: [{ platform: 'codex', effort: key }] },
    ] satisfies Array<Partial<QueueWorkInput>>) {
      expectCode(() => add(s, holder), 'secret_in_text');
    }
    const bad: Array<[Partial<QueueWorkInput>, WorkQueueError['code']]> = [
      [{ requestId: 'a b' }, 'invalid_input'],
      [{ requestId: 'r0', routes: [] }, 'invalid_input'],
      [
        { requestId: 'r1', routes: [{ platform: 'codex' }, { platform: 'codex' }] },
        'invalid_input',
      ],
      [{ requestId: 'r2', pr: { repo: 'bad', number: 1 } }, 'invalid_input'],
      [{ requestId: 'r3', title: 'x'.repeat(121) }, 'too_long'],
      [{ requestId: 'r4', brief: 'x'.repeat(4001) }, 'too_long'],
      [{ requestId: 'r5', work: { estimate: { window: '5-hour' } } }, 'invalid_input'],
      [{ requestId: 'r6', priority: 4 as 1 }, 'invalid_input'],
    ];
    for (const [o, c] of bad) expectCode(() => add(o, holder), c);
    for (const who of [
      { session: 'codex/agent-bus/bbbb' },
      { session: holder.session, epoch: 9 },
    ]) {
      expectCode(() => add({ requestId: 'x' }, who), 'not_lock_holder');
      expectCode(() => upd({ id: first.id, action: 'hold' }, who), 'not_lock_holder');
    }
    setLock(null);
    expectCode(() => upd({ id: first.id, action: 'cancel' }, holder), 'not_lock_holder');
    expectCode(() => add({ requestId: 'x' }, holder), 'not_lock_holder');
    // Unchecked `id` and `dependsOn` values must never echo in error messages.
    setLock(holder);
    expect(() => upd({ id: key, action: 'hold' }, holder)).toThrow(/secret/i);
    expect(() => upd({ id: key, action: 'hold' }, holder)).not.toThrow(key);
    expect(() => add({ requestId: 'sec-dep', dependsOn: [key] }, holder)).not.toThrow(key);
    expect(() => upd({ id: 'w-missing', action: 'hold' }, holder)).not.toThrow('w-missing');
    expectCode(
      () => upd({ id: first.id, action: 'hold', reasonCode: 'bogus' as 'own_platform' }, holder),
      'invalid_input',
    );
  });

  it('enforces accepted-only dependencies and rejects self-dep/cycles', () => {
    const env = fakeEnv();
    const h = env.current() as LockHolder;
    const a = env.add({ requestId: 'a' });
    const b = env.add({ requestId: 'b', dependsOn: [a.id] });
    const c = env.add({ requestId: 'c', dependsOn: [b.id] });
    expect(b.blockedBy).toEqual([a.id]);
    env.queue.recordDecision(b.id, dec);
    expectCode(() => env.upd({ id: b.id, action: 'mark_outside' }), 'bad_state');
    expectCode(() => env.disp(b.id, 't1'), 'bad_state');
    expectCode(() => env.upd({ id: a.id, action: 'update', dependsOn: [a.id] }), 'cycle');
    expectCode(() => env.upd({ id: a.id, action: 'update', dependsOn: [c.id] }), 'cycle');
    expectCode(() => env.add({ requestId: 'm', dependsOn: ['w-none'] }), 'not_found');
    expectCode(() => env.add({ requestId: 'd', dependsOn: [a.id, a.id] }), 'invalid_input');
    const selfEnv = fakeEnv();
    const seed = selfEnv.add({ requestId: 's1' });
    const dupId = new WorkQueue({
      store: selfEnv.store,
      lock: { current: selfEnv.current },
      idGenerator: () => seed.id,
    });
    expectCode(() => dupId.queueWork(h, inp({ requestId: 's2', dependsOn: [seed.id] })), 'cycle');
    env.upd({ id: c.id, action: 'cancel' });
    const blocked = env.add({ requestId: 'd2', dependsOn: [c.id] });
    expectCode(() => env.disp(blocked.id, 'td'), 'bad_state');
    env.disp(a.id, 'ta');
    env.out(a.id, 'completed');
    expectCode(() => env.disp(b.id, 'tb'), 'bad_state');
    env.upd({ id: a.id, action: 'accept' });
    expect(env.disp(b.id, 'tb').state).toBe('dispatched');
    // `claimed_late` succeeds even if an unaccepted dep was added while held.
    const extra = env.add({ requestId: 'extra' });
    env.openTasks.add('tb');
    env.out(b.id, 'unclaimed');
    env.upd({ id: b.id, action: 'update', dependsOn: [a.id, extra.id] });
    expect(env.out(b.id, 'claimed_late').state).toBe('dispatched');
  });

  it('validates transitions, shadow gate, release race, and terminal locks', () => {
    const env = fakeEnv();
    const h = env.current() as LockHolder;
    const make = (state: WorkItemState) => {
      const it = env.add({ requestId: `st-${state}-${Math.random()}` });
      if (state === 'queued') return it.id;
      if (state === 'held')
        return env.upd({ id: it.id, action: 'hold', reasonCode: 'own_platform' }).id;
      env.disp(it.id, `t-${it.id}`);
      env.openTasks.add(`t-${it.id}`);
      if (state === 'dispatched') return it.id;
      env.out(it.id, 'completed');
      env.openTasks.delete(`t-${it.id}`);
      if (state === 'reported') return it.id;
      return env.upd({ id: it.id, action: state === 'accepted' ? 'accept' : 'cancel' }).id;
    };
    const q = make('queued');
    expectCode(() => env.upd({ id: q, action: 'mark_outside' }), 'bad_state');
    expectCode(() => env.disp(q, 'tx', 'claude'), 'invalid_input');
    env.queue.recordDecision(q, dec);
    expect(env.upd({ id: q, action: 'mark_outside' }).outsideWork).toBe(true);
    for (const k of ['completed', 'requeue', 'failed'] as const)
      expectCode(() => env.out(q, k), 'bad_state');
    expect(env.upd({ id: q, action: 'report_outside_done' }).state).toBe('reported');
    expectCode(() => env.upd({ id: q, action: 'update', priority: 1 }), 'bad_state');
    expect(env.upd({ id: q, action: 'reject' }).state).toBe('held');
    expectCode(() => env.out(q, 'claimed_late'), 'bad_state');
    expect(env.upd({ id: q, action: 'mark_outside' }).outsideWork).toBe(true);
    expect(env.upd({ id: q, action: 'report_outside_done' }).state).toBe('reported');
    expect(env.upd({ id: q, action: 'reject' }).state).toBe('held');
    expect(env.upd({ id: q, action: 'release' }).state).toBe('queued');
    const d = make('dispatched');
    expect(env.queue.recordDecision(d, dec).reasonCode).toBe('dispatched_task');
    expect(env.upd({ id: d, action: 'update', priority: 1 }).priority).toBe(1);
    expectCode(
      () => env.upd({ id: d, action: 'update', routes: [{ platform: 'claude' }] }),
      'bad_state',
    );
    expectCode(() => env.upd({ id: d, action: 'update', dependsOn: [] }), 'bad_state');
    expectCode(() => env.upd({ id: d, action: 'mark_outside' }), 'bad_state');
    expectCode(() => env.upd({ id: d, action: 'release' }), 'bad_state');
    expectCode(() => env.disp(d, 'tdup'), 'bad_state');
    expectCode(() => env.out(d, 'requeue'), 'bad_state');
    env.setLock(null);
    expect(env.out(d, 'failed').state).toBe('held');
    env.setLock(h);
    expect(env.out(d, 'claimed_late').state).toBe('dispatched');
    env.out(d, 'unclaimed');
    env.withdrawMode.set(`t-${d}`, 'claimed');
    expectCode(() => env.upd({ id: d, action: 'release' }), 'task_claimed');
    expect(env.store.getById(d)?.state).toBe('dispatched');
    env.out(d, 'refused');
    env.withdrawMode.set(`t-${d}`, 'withdrawn');
    expect(env.upd({ id: d, action: 'release' }).state).toBe('queued');
    const r = make('dispatched');
    env.openTasks.delete(`t-${r}`);
    expect(env.out(r, 'requeue').state).toBe('queued');
    const blocked = [
      'accept',
      'reject',
      'hold',
      'release',
      'cancel',
      'mark_outside',
      'report_outside_done',
    ] as const;
    for (const id of [make('accepted'), make('canceled')]) {
      for (const action of blocked) expectCode(() => env.upd({ id, action }), 'bad_state');
      expectCode(() => env.upd({ id, action: 'update', priority: 1 }), 'bad_state');
      expectCode(() => env.queue.recordDecision(id, dec), 'bad_state');
    }
    for (const action of ['accept', 'reject', 'release'] as const) {
      expectCode(() => env.upd({ id: q, action }), 'bad_state');
    }
  });

  it('redacts briefs, sorts/filters listWork, and hands over every state', () => {
    const oldH = { session: 'claude/agent-bus/old1', epoch: 1 };
    const newH = { session: 'codex/agent-bus/new2', epoch: 2 };
    const other = { session: 'copilot/agent-bus/oth3' };
    const env = fakeEnv(oldH);
    const q = env.add({ requestId: 'hq', priority: 3, project: 'clankers' });
    const d = env.add({ requestId: 'hd', priority: 1 });
    env.disp(d.id, 'td');
    env.openTasks.add('td');
    const r = env.add({ requestId: 'hr' });
    env.disp(r.id, 'tr');
    env.out(r.id, 'completed');
    const h = env.add({ requestId: 'hh' });
    env.upd({ id: h.id, action: 'hold' });
    const acc = env.add({ requestId: 'ha' });
    env.disp(acc.id, 'ta');
    env.out(acc.id, 'completed');
    env.upd({ id: acc.id, action: 'accept' });
    const can = env.add({ requestId: 'hc' });
    env.upd({ id: can.id, action: 'cancel' });
    expect(env.queue.listWork(oldH, { project: 'clankers' }).map((i) => i.id)).toEqual([q.id]);
    expect(env.queue.listWork(oldH, { state: 'queued', limit: 1 })).toHaveLength(1);
    expect(env.queue.listWork(oldH)[0]?.id).toBe(d.id);
    for (const item of env.queue.listWork(other)) expect('brief' in item).toBe(false);
    expect(env.queue.listWork(oldH, { state: ['queued', 'held'] })).toHaveLength(2);
    expectCode(() => env.queue.listWork(other, { state: 'bogus' as 'queued' }), 'invalid_input');
    expectCode(() => env.queue.listWork(other, { project: 'BAD PROJECT' }), 'invalid_input');
    expectCode(() => env.queue.listWork(other, { limit: 0 }), 'invalid_input');
    env.setLock(newH);
    for (const item of env.queue.listWork(oldH)) expect('brief' in item).toBe(false);
    expectCode(() => env.upd({ id: q.id, action: 'hold' }, oldH), 'not_lock_holder');
    expectCode(() => env.upd({ id: q.id, action: 'mark_outside' }, newH), 'bad_state');
    expect('brief' in env.add({ requestId: 'ha' }, newH)).toBe(false);
    const seen = new Map(env.queue.listWork(newH).map((item) => [item.id, item]));
    for (const id of [q.id, d.id, r.id, h.id]) expect(seen.get(id)?.brief).toBe('Private brief.');
    for (const id of [acc.id, can.id]) expect('brief' in (seen.get(id) ?? {})).toBe(false);
    expectCode(() => env.disp(q.id, 'tq'), 'not_lock_holder');
    expect(env.upd({ id: q.id, action: 'release' }).lockEpoch).toBe(2);
    expect(env.disp(q.id, 'tq').state).toBe('dispatched');
    expect(env.upd({ id: d.id, action: 'release' }).lockEpoch).toBe(2);
    env.openTasks.delete('td');
    expect(env.out(d.id, 'requeue').state).toBe('queued');
    expect(env.upd({ id: r.id, action: 'accept' }).state).toBe('accepted');
    expect(env.upd({ id: h.id, action: 'release' }).state).toBe('queued');
    // Handover release preserves waiting_dependency when blocked, and requires gateway for linked tasks.
    const dep = env.add({ requestId: 'h-dep', dependsOn: [q.id] }, newH);
    env.upd({ id: dep.id, action: 'hold' }, newH);
    expect(env.upd({ id: dep.id, action: 'release' }, newH).reasonCode).toBe('waiting_dependency');
    const noGw = new WorkQueue({ store: env.store, lock: { current: env.current } });
    env.upd({ id: d.id, action: 'hold' }, newH);
    expectCode(() => noGw.updateWork(newH, { id: d.id, action: 'release' }), 'bad_state');
  });
});
