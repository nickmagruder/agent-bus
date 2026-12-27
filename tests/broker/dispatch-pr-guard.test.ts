import { describe, expect, it, vi } from 'vitest';
import {
  formatPrRef,
  InMemoryClosedPrNoticeStore,
  reconcileClosedPrs,
  type ClaimedTaskNotice,
  type ClosedPrGuardActions,
  type GuardLinkedTask,
  type GuardWorkItem,
  type PrStateReader,
  type PrStateResult,
  type WithdrawAndHoldRequest,
  type WithdrawAndHoldResult,
} from '../../src/broker/dispatch-pr-guard.ts';
import type { Logger } from '../../src/broker/log.ts';

const NOW = new Date('2026-12-27T12:00:00.000Z');
const REPOS = ['nickmagruder/agent-bus', 'nickmagruder/clankers'] as const;
const OWNER = 'claude/clankers/orch';
const PR = { repo: 'nickmagruder/agent-bus', number: 411 } as const;

function makeItem(
  overrides: Partial<GuardWorkItem> = {},
  taskOverrides: Partial<GuardLinkedTask> = {},
): GuardWorkItem {
  const id = overrides.id ?? 'w-100001';
  const ownerSession = overrides.ownerSession ?? OWNER;
  const task: GuardLinkedTask | null =
    overrides.task === null
      ? null
      : {
          taskId: 't-100001',
          state: 'submitted',
          createdBy: ownerSession,
          dispatcherOwned: true,
          workItemId: id,
          ...overrides.task,
          ...taskOverrides,
        };
  return { id, state: 'dispatched', ownerSession, pr: PR, ...overrides, task };
}

function makeHarness(
  items: GuardWorkItem[],
  options: {
    allowedRepos?: readonly string[];
    prStates?: Record<string, PrStateResult | Error>;
    readStateImpl?: PrStateReader['readState'];
    withdrawImpl?: (request: WithdrawAndHoldRequest) => WithdrawAndHoldResult | Error;
    notifyImpl?: (notice: ClaimedTaskNotice) => void | Promise<void>;
    listImpl?: () => GuardWorkItem[];
  } = {},
) {
  const withdrawn: WithdrawAndHoldRequest[] = [];
  const notified: ClaimedTaskNotice[] = [];
  const logs: Array<{ level: string; message: string; data?: Record<string, unknown> }> = [];
  const readCalls: string[] = [];
  const notices = new InMemoryClosedPrNoticeStore();

  const prReader: PrStateReader = {
    readState: (pr) => {
      const ref = formatPrRef(pr);
      readCalls.push(ref);
      if (options.readStateImpl) return options.readStateImpl(pr);
      const entry =
        options.prStates?.[ref] ?? options.prStates?.[`${pr.repo.toLowerCase()}#${pr.number}`];
      if (entry instanceof Error) throw entry;
      return entry ?? { state: 'open' };
    },
  };
  const actions: ClosedPrGuardActions = {
    listWorkItems: () => (options.listImpl ? options.listImpl() : items),
    withdrawTaskAndHoldItem: (request) => {
      if (options.withdrawImpl) {
        const result = options.withdrawImpl(request);
        if (result instanceof Error) throw result;
        if (result.outcome === 'withdrawn_and_held') withdrawn.push(request);
        return result;
      }
      withdrawn.push(request);
      return { outcome: 'withdrawn_and_held' };
    },
    notifyClaimedTask: async (notice) => {
      if (options.notifyImpl) await options.notifyImpl(notice);
      notified.push(notice);
    },
  };
  const log: Logger = (level, message, data) => {
    logs.push({ level, message, ...(data ? { data } : {}) });
  };
  const run = () =>
    reconcileClosedPrs({
      allowedRepos: options.allowedRepos ?? REPOS,
      prReader,
      actions,
      notices,
      now: () => NOW,
      log,
    });
  return { run, withdrawn, notified, logs, readCalls, notices };
}

describe('dispatch-pr-guard', () => {
  it('withdraws unclaimed dispatcher task and holds item when PR is merged', async () => {
    const h = makeHarness([makeItem()], {
      prStates: { 'nickmagruder/agent-bus#411': { state: 'merged' } },
    });
    const result = await h.run();
    const expectedReason =
      'PR nickmagruder/agent-bus#411 is merged; unclaimed task t-100001 withdrawn.';
    expect(result.counts).toEqual({
      inspected: 1,
      withdrawn: 1,
      notified: 0,
      alreadyNotified: 0,
      open: 0,
      unreadable: 0,
      skipped: 0,
      errors: 0,
    });
    expect(result.outcomes).toEqual([
      {
        itemId: 'w-100001',
        taskId: 't-100001',
        pr: 'nickmagruder/agent-bus#411',
        outcome: 'withdrawn',
        reasonCode: 'pr_merged',
        detail: expectedReason,
      },
    ]);
    expect(h.withdrawn).toEqual([
      {
        itemId: 'w-100001',
        taskId: 't-100001',
        ownerSession: OWNER,
        pr: PR,
        prState: 'merged',
        reasonCode: 'pr_merged',
        reason: expectedReason,
      },
    ]);
    expect(h.notified).toHaveLength(0);
  });

  it('withdraws unclaimed dispatcher task and holds item when PR is closed', async () => {
    const item = makeItem({ id: 'w-2' }, { taskId: 't-2' });
    const h = makeHarness([item], {
      prStates: { 'nickmagruder/agent-bus#411': { state: 'closed' } },
    });
    const result = await h.run();
    expect(result.counts.withdrawn).toBe(1);
    expect(h.withdrawn[0]).toMatchObject({
      prState: 'closed',
      reasonCode: 'pr_closed',
      reason: 'PR nickmagruder/agent-bus#411 is closed; unclaimed task t-2 withdrawn.',
    });
    expect(h.notified).toHaveLength(0);
  });

  it('also withdraws an unclaimed dispatcher task still open on a held item', async () => {
    const h = makeHarness([makeItem({ state: 'held' })], {
      prStates: { 'nickmagruder/agent-bus#411': { state: 'merged' } },
    });
    const result = await h.run();
    expect(result.counts.withdrawn).toBe(1);
    expect(h.withdrawn).toHaveLength(1);
  });

  it.each(['working', 'input-required'] as const)(
    'posts a single idempotent notice without withdrawing when task is claimed (%s)',
    async (taskState) => {
      const h = makeHarness([makeItem({}, { taskId: 't-claimed', state: taskState })], {
        prStates: { 'nickmagruder/agent-bus#411': { state: 'merged' } },
      });
      const first = await h.run();
      const second = await h.run();
      expect(first.counts.notified).toBe(1);
      expect(first.outcomes[0]).toMatchObject({
        outcome: 'notified_claimed',
        reasonCode: 'pr_merged',
      });
      expect(second.counts.alreadyNotified).toBe(1);
      expect(second.outcomes[0]?.outcome).toBe('already_notified');
      expect(h.withdrawn).toHaveLength(0);
      expect(h.notified).toHaveLength(1);
      expect(h.notified[0]?.reason).toBe(
        'PR nickmagruder/agent-bus#411 is merged while task t-claimed is claimed; left untouched.',
      );
      expect(h.notices.has('t-claimed', 'merged')).toBe(true);
      expect(h.notices.has('t-claimed', 'closed')).toBe(false);
    },
  );

  it('notifies once per distinct PR state when a closed PR later merges', async () => {
    let current: PrStateResult = { state: 'closed' };
    const h = makeHarness([makeItem({}, { taskId: 't-reopen', state: 'working' })], {
      readStateImpl: () => current,
    });
    await h.run();
    await h.run();
    current = { state: 'merged' };
    const afterMerge = await h.run();
    const repeatMerge = await h.run();
    expect(h.notified.map((n) => n.reasonCode)).toEqual(['pr_closed', 'pr_merged']);
    expect(afterMerge.counts.notified).toBe(1);
    expect(repeatMerge.counts.alreadyNotified).toBe(1);
    expect(h.withdrawn).toHaveLength(0);
  });

  it('retries a claimed-task notice if delivery fails on the first tick', async () => {
    let failOnce = true;
    const h = makeHarness(
      [
        makeItem({}, { taskId: 't-flaky', state: 'working' }),
        makeItem(
          { id: 'w-2', pr: { repo: 'nickmagruder/clankers', number: 55 } },
          { taskId: 't-2' },
        ),
      ],
      {
        prStates: {
          'nickmagruder/agent-bus#411': { state: 'closed' },
          'nickmagruder/clankers#55': { state: 'merged' },
        },
        notifyImpl: () => {
          if (failOnce) {
            failOnce = false;
            throw new Error('slack offline\nsecret');
          }
        },
      },
    );
    const first = await h.run();
    expect(first.counts.errors).toBe(1);
    expect(first.counts.withdrawn).toBe(1);
    expect(h.notices.has('t-flaky', 'closed')).toBe(false);

    const second = await h.run();
    expect(second.counts.notified).toBe(1);
    expect(h.notices.has('t-flaky', 'closed')).toBe(true);
    expect(
      h.logs.some((l) => l.level === 'error' && l.data?.error === 'slack offline secret'),
    ).toBe(true);
  });

  it('leaves open PR tasks untouched', async () => {
    const h = makeHarness([makeItem()], {
      prStates: { 'nickmagruder/agent-bus#411': { state: 'open' } },
    });
    const result = await h.run();
    expect(result.counts.open).toBe(1);
    expect(result.outcomes[0]?.outcome).toBe('open_untouched');
    expect(h.withdrawn).toHaveLength(0);
    expect(h.notified).toHaveLength(0);
  });

  it('handles unreadable PRs, thrown errors, and invalid responses without crashing other items', async () => {
    const items = [1, 2, 3, 9].map((num) =>
      makeItem(
        {
          id: `w-${num}`,
          pr: { repo: num === 9 ? 'nickmagruder/clankers' : PR.repo, number: num },
        },
        { taskId: `t-${num}` },
      ),
    );
    const h = makeHarness(items, {
      readStateImpl: (pr) => {
        if (pr.number === 1) return { state: 'unreadable', reason: 'rate limited\r\n403' };
        if (pr.number === 2) throw new Error('network timeout');
        if (pr.number === 3) return { state: 'mystery' } as unknown as PrStateResult;
        return { state: 'merged' };
      },
    });
    const result = await h.run();
    expect(result.counts).toEqual({
      inspected: 4,
      withdrawn: 1,
      notified: 0,
      alreadyNotified: 0,
      open: 0,
      unreadable: 3,
      skipped: 0,
      errors: 0,
    });
    expect(result.outcomes.map((o) => [o.outcome, o.detail])).toEqual([
      ['unreadable', 'rate limited 403'],
      ['unreadable', 'network timeout'],
      ['unreadable', 'PR reader returned an invalid state.'],
      ['withdrawn', 'PR nickmagruder/clankers#9 is merged; unclaimed task t-9 withdrawn.'],
    ]);
    expect(h.withdrawn.map((w) => w.taskId)).toEqual(['t-9']);
    expect(h.logs.filter((l) => l.level === 'warn')).toHaveLength(3);
  });

  it('never touches non-dispatcher or other-session tasks and skips GitHub calls for them', async () => {
    const items = [
      makeItem({ id: 'w-1' }, { taskId: 't-1', dispatcherOwned: false }),
      makeItem({ id: 'w-2' }, { taskId: 't-2', createdBy: 'codex/agent-bus/9999' }),
      makeItem({ id: 'w-3' }, { taskId: 't-3', workItemId: 'w-someone-else' }),
      makeItem({ id: 'w-4', ownerSession: '   ' }, { taskId: 't-4', createdBy: '   ' }),
    ];
    const h = makeHarness(items, {
      prStates: { 'nickmagruder/agent-bus#411': { state: 'merged' } },
    });
    const result = await h.run();
    expect(result.counts.skipped).toBe(4);
    expect(result.outcomes.map((o) => o.outcome)).toEqual([
      'skipped_not_dispatcher_owned',
      'skipped_ownership_mismatch',
      'skipped_ownership_mismatch',
      'skipped_ownership_mismatch',
    ]);
    expect(h.readCalls).toHaveLength(0);
    expect(h.withdrawn).toHaveLength(0);
    expect(h.notified).toHaveLength(0);
  });

  it('skips repos outside allowlist, invalid PR refs, inactive items, missing links, and terminal tasks', async () => {
    const items = [
      makeItem({ id: 'w-1', state: 'queued' }),
      makeItem({ id: 'w-2', state: 'accepted' }),
      makeItem({ id: 'w-3', task: null }),
      makeItem({ id: 'w-4' }, { state: 'completed' }),
      makeItem({ id: 'w-5', pr: null }),
      makeItem({ id: 'w-6', pr: { repo: '../evil/repo', number: 0 } }),
      makeItem({ id: 'w-7', pr: { repo: 'someone/else', number: 42 } }),
    ];
    const h = makeHarness(items, { allowedRepos: ['nickmagruder/agent-bus', 'not a repo'] });
    const result = await h.run();
    expect(result.counts.skipped).toBe(7);
    expect(result.outcomes.map((o) => o.outcome)).toEqual([
      'skipped_inactive_item',
      'skipped_inactive_item',
      'skipped_no_task',
      'skipped_terminal_task',
      'skipped_no_pr',
      'skipped_invalid_pr',
      'skipped_repo_not_allowed',
    ]);
    expect(h.readCalls).toHaveLength(0);
    expect(h.withdrawn).toHaveLength(0);
  });

  it('caches PR state reads within a single tick with case-insensitive repo allowlist matching', async () => {
    const h = makeHarness(
      [
        makeItem(
          { id: 'w-a', pr: { repo: 'NickMagruder/Agent-Bus', number: 411 } },
          { taskId: 't-a' },
        ),
        makeItem({ id: 'w-b' }, { taskId: 't-b', state: 'working' }),
      ],
      { prStates: { 'nickmagruder/agent-bus#411': { state: 'merged' } } },
    );
    const result = await h.run();
    expect(h.readCalls).toHaveLength(1);
    expect(result.counts.withdrawn).toBe(1);
    expect(result.counts.notified).toBe(1);
  });

  it('falls back to a single claimed notice on claimed_race and handles other withdraw outcomes safely', async () => {
    const items = ['race', 'closed', 'mismatch', 'boom'].map((k) =>
      makeItem({ id: `w-${k}` }, { taskId: `t-${k}` }),
    );
    const h = makeHarness(items, {
      prStates: { 'nickmagruder/agent-bus#411': { state: 'merged' } },
      withdrawImpl: (req) => {
        if (req.taskId === 't-race') return { outcome: 'claimed_race' };
        if (req.taskId === 't-closed') return { outcome: 'already_closed' };
        if (req.taskId === 't-mismatch') return { outcome: 'ownership_mismatch' };
        throw new Error('sqlite busy');
      },
    });
    const result = await h.run();
    expect(result.outcomes.map((o) => o.outcome)).toEqual([
      'notified_claimed',
      'skipped_terminal_task',
      'skipped_ownership_mismatch',
      'error',
    ]);
    expect(result.counts).toMatchObject({ notified: 1, skipped: 2, errors: 1 });
    expect(h.notified.map((n) => n.taskId)).toEqual(['t-race']);
    expect(h.logs.some((l) => l.level === 'warn')).toBe(true);
    expect(h.logs.some((l) => l.level === 'error')).toBe(true);
  });

  it('catches listWorkItems failures and handles empty lists without calling PR reader', async () => {
    const failing = makeHarness([], {
      listImpl: () => {
        throw new Error('store unavailable');
      },
    });
    const failed = await failing.run();
    expect(failed.outcomes).toEqual([]);
    expect(failed.counts.errors).toBe(1);
    expect(failed.listError).toBe('store unavailable');
    expect(failing.logs.some((l) => l.level === 'error')).toBe(true);

    const readSpy = vi.fn(() => ({ state: 'open' as const }));
    const empty = makeHarness([], { readStateImpl: readSpy });
    const emptyResult = await empty.run();
    expect(emptyResult.counts.inspected).toBe(0);
    expect(emptyResult.outcomes).toEqual([]);
    expect(readSpy).not.toHaveBeenCalled();
  });
});
