import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Budget, BUDGET, type BudgetWindow } from '../../src/broker/budget.ts';
import {
  rankReviewCandidates,
  REVIEW_PLATFORM_TIEBREAK,
  REVIEW_THRESHOLDS,
  ReviewRouter,
} from '../../src/broker/review-router.ts';
import { BusService } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskStore } from '../../src/broker/task-store.ts';
import { TASK_LIMITS } from '../../src/broker/tasks.ts';
import { PLATFORMS, type Platform } from '../../src/shared/platform.ts';

let store: Store;
let service: BusService;
let budget: Budget;
let records: TaskStore;
let now: Date;

beforeEach(() => {
  now = new Date('2026-12-21T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  budget = new Budget(store, () => now);
  records = new TaskStore(store, () => now);
});

afterEach(() => store.close());

const window = (usedPercent: number, over: Partial<BudgetWindow> = {}): BudgetWindow => ({
  window: 'weekly',
  usedPercent,
  windowMinutes: null,
  resetsAt: null,
  ...over,
});
const read = (platform: Platform, ...windows: BudgetWindow[]) =>
  budget.record(platform, 'self-reported', windows);
const rank = (
  author: Platform,
  tried: Platform[] = [],
  openCounts: Partial<Record<Platform, number>> = {},
) => rankReviewCandidates(author, new Set(tried), budget, openCounts);

describe('rankReviewCandidates', () => {
  it('ranks by the tightest window, not the average, with the most room first', () => {
    read('codex', window(10), window(70, { window: '5-hour' }));
    read('antigravity', window(50), window(50, { window: '5-hour' }));
    read('copilot', window(60));
    expect(rank('claude')).toEqual({ ranked: ['antigravity', 'copilot', 'codex'], skipped: [] });
  });

  it('decides on unrounded percentages: 80.0% fits, 80.4% does not', () => {
    read('codex', window(80.0));
    read('antigravity', window(80.4));
    read('copilot', window(100));
    expect(rank('claude')).toEqual({
      ranked: ['codex'],
      skipped: [
        { platform: 'antigravity', outcome: 'skipped_quota' },
        { platform: 'copilot', outcome: 'skipped_quota' },
      ],
    });
  });

  it('compares unrounded percentages between candidates', () => {
    read('antigravity', window(50.4));
    read('codex', window(50.3));
    expect(rank('claude', ['copilot']).ranked).toEqual(['codex', 'antigravity']);
  });

  it('ranks unknown and stale quota behind every known fit, however full the stale one was', () => {
    read('antigravity', window(95));
    now = new Date(now.getTime() + BUDGET.staleMs['self-reported'] + 1);
    read('copilot', window(80));
    expect(rank('claude')).toEqual({ ranked: ['copilot', 'antigravity', 'codex'], skipped: [] });
  });

  it('ignores a window that reset since it was read, and keeps the live ones', () => {
    const resetsAt = new Date(now.getTime() + 60_000).toISOString();
    read('codex', window(99, { window: '5-hour', resetsAt }), window(30));
    read('antigravity', window(99, { resetsAt }));
    read('copilot', window(40));
    now = new Date(now.getTime() + 120_000);
    expect(rank('claude').ranked).toEqual(['codex', 'copilot', 'antigravity']);
  });

  it('breaks ties, and orders all-unknown candidates, by REVIEW_PLATFORM_TIEBREAK', () => {
    expect(rank('claude').ranked).toEqual(['antigravity', 'codex', 'copilot']);
    for (const platform of PLATFORMS) read(platform, window(20));
    expect(rank('copilot').ranked).toEqual(['antigravity', 'codex', 'claude']);
    expect([...REVIEW_PLATFORM_TIEBREAK].sort()).toEqual([...PLATFORMS].sort());
  });

  it('skips a platform at the open-task cap, before looking at its quota', () => {
    read('codex', window(99));
    expect(
      rank('claude', [], {
        codex: TASK_LIMITS.openPerTarget,
        antigravity: TASK_LIMITS.openPerTarget - 1,
      }),
    ).toEqual({
      ranked: ['antigravity', 'copilot'],
      skipped: [{ platform: 'codex', outcome: 'skipped_queue' }],
    });
  });

  it.each(PLATFORMS)('never returns the author platform %s or one already tried', (author) => {
    read(author, window(0));
    const all = rank(author);
    expect(all.ranked).toHaveLength(PLATFORMS.length - 1);
    expect(all.ranked).not.toContain(author);
    const [first] = all.ranked;
    if (!first) throw new Error('no candidate');
    expect(rank(author, [first]).ranked).toEqual(all.ranked.slice(1));
    expect(rank(author, [...PLATFORMS])).toEqual({ ranked: [], skipped: [] });
  });
});

describe('ReviewRouter.selectInitialTarget', () => {
  const pool = (platform: Platform, project = 'agent-bus') => ({ platform, project });
  const router = () => new ReviewRouter({ tasks: records, budget, now: () => now });

  function fill(author: Platform, target: Platform, session: string | null = null): void {
    const creator = service.register({ platform: author, purpose: 'x', project: 'agent-bus' });
    for (let i = 0; i < TASK_LIMITS.openPerTarget; i++) {
      records.insertTask({
        createdBy: creator.session.id,
        title: 'Open',
        brief: 'Wait.',
        targetSession: session,
        targetPlatform: target,
        targetProject: 'agent-bus',
        approvalExpiresAt: now,
      });
    }
  }
  const skipped = (platform: Platform, outcome: string) => ({
    platform,
    route: 'session',
    startedAt: now.toISOString(),
    endedAt: now.toISOString(),
    outcome,
  });

  it('keeps a requested target that fits, even when another has more room', () => {
    read('codex', window(REVIEW_THRESHOLDS.maxUsedPercent));
    read('antigravity', window(0));
    expect(router().selectInitialTarget(pool('codex'), 'claude', 'agent-bus')).toEqual({
      target: pool('codex'),
      attempts: [],
    });
  });

  it('moves a full queue to the next ranked platform and records skipped_queue', () => {
    fill('claude', 'codex');
    read('antigravity', window(50));
    read('copilot', window(10));
    expect(router().selectInitialTarget(pool('codex'), 'claude', 'agent-bus')).toEqual({
      target: pool('copilot'),
      attempts: [skipped('codex', 'skipped_queue')],
    });
  });

  it("counts a named session's own queue and falls back to another platform's pool", () => {
    const agy = service.register({ platform: 'antigravity', purpose: 'x', project: 'agent-bus' });
    const target = { session: agy.session.id, ...pool('antigravity') };
    fill('claude', 'antigravity');
    expect(router().selectInitialTarget(target, 'claude', 'agent-bus').target).toEqual(target);
    fill('claude', 'antigravity', agy.session.id);
    expect(router().selectInitialTarget(target, 'claude', 'agent-bus')).toEqual({
      target: pool('codex'),
      attempts: [skipped('antigravity', 'skipped_queue')],
    });
  });

  it('records every platform it passed over, and never picks a barred one', () => {
    read('antigravity', window(80.4));
    read('codex', window(81));
    const selection = router().selectInitialTarget(
      pool('antigravity'),
      'claude',
      'agent-bus',
      new Set<Platform>(['copilot']),
    );
    expect(selection).toEqual({
      target: null,
      attempts: [
        skipped('antigravity', 'skipped_quota'),
        skipped('copilot', 'skipped_unavailable'),
        skipped('codex', 'skipped_quota'),
      ],
    });
  });

  it('is exhausted, never the author, when every other platform is full or over quota', () => {
    read('claude', window(0));
    fill('claude', 'antigravity');
    read('codex', window(90));
    read('copilot', window(100));
    const { target, attempts } = router().selectInitialTarget(pool('codex'), 'claude', 'agent-bus');
    expect(target).toBeNull();
    expect(attempts.map((a) => [a.platform, a.outcome])).toEqual([
      ['codex', 'skipped_quota'],
      ['antigravity', 'skipped_queue'],
      ['copilot', 'skipped_quota'],
    ]);
    expect(
      router().selectInitialTarget(pool('claude'), 'claude', 'agent-bus').attempts[0],
    ).toMatchObject({ platform: 'claude', outcome: 'skipped_unavailable' });
  });
});
