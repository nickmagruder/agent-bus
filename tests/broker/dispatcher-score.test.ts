import { describe, expect, it } from 'vitest';
import {
  BUDGET,
  type BudgetSource,
  type PlatformQuota,
  type QuotaSnapshot,
  type QuotaWindow,
  type UsageSample,
} from '../../src/broker/budget.ts';
import {
  DISPATCH_SCORING,
  scoreRoutes,
  type DispatchRoute,
  type OpenItemLoad,
  type ScoreRoutesInput,
  type TriedRoute,
} from '../../src/broker/dispatcher-score.ts';
import type { UsageGroup } from '../../src/broker/task-usage.ts';
import { TASK_LIMITS } from '../../src/broker/tasks.ts';
import type { Platform } from '../../src/shared/platform.ts';

const NOW = new Date('2026-12-26T20:00:00.000Z');
const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

const isoOffset = (ms: number, from: Date = NOW): string =>
  new Date(from.getTime() + ms).toISOString();

function makeWindow(
  window: string,
  usedPercent: number,
  over: Partial<QuotaWindow> = {},
): QuotaWindow {
  return {
    window,
    usedPercent,
    windowMinutes: window.includes('5-hour')
      ? 5 * 60
      : window.includes('weekly')
        ? 7 * 24 * 60
        : null,
    resetsAt: window.includes('5-hour') ? isoOffset(2.5 * HOUR_MS) : isoOffset(3.5 * DAY_MS),
    source: 'codex-app-server',
    observedAt: NOW.toISOString(),
    stale: false,
    incomplete: false,
    ...over,
  };
}

function makePlatformQuota(
  platform: Platform,
  windows: readonly QuotaWindow[],
  source?: BudgetSource,
): PlatformQuota {
  const list = source ? windows.map((w) => ({ ...w, source })) : [...windows];
  const live = list.filter((w) => !w.stale);
  const tightest = live.reduce<QuotaWindow | undefined>(
    (most, w) => (!most || w.usedPercent > most.usedPercent ? w : most),
    undefined,
  );
  return {
    platform,
    headroom: tightest
      ? {
          platform,
          state: 'known',
          window: tightest.window,
          percentLeft: Math.round(100 - tightest.usedPercent),
          resetsAt: tightest.resetsAt,
          observedAt: tightest.observedAt,
          source: tightest.source,
          stale: tightest.stale,
        }
      : { platform, state: 'unknown' },
    windows: list,
  };
}

function agyWindows(
  geminiUsed: number,
  over: Partial<QuotaWindow> = {},
  claudeUsed = 20,
  windowName = 'weekly',
): QuotaWindow[] {
  return [
    makeWindow(`Gemini ${windowName}`, geminiUsed, { source: 'agy-usage', ...over }),
    makeWindow(`Claude and GPT ${windowName}`, claudeUsed, {
      source: 'agy-usage',
      resetsAt:
        over.resetsAt ??
        (windowName === '5-hour' ? isoOffset(2.5 * HOUR_MS) : isoOffset(3.5 * DAY_MS)),
      observedAt: over.observedAt ?? NOW.toISOString(),
      stale: over.stale ?? false,
    }),
  ];
}

function makeSnapshot(
  platforms: readonly PlatformQuota[],
  history: readonly UsageSample[] = [],
  now: Date = NOW,
): QuotaSnapshot {
  return { now, platforms: [...platforms], history: [...history] };
}

function makeUsageGroup(
  over: Partial<UsageGroup> & {
    platform: Platform;
    windows: UsageGroup['windows'];
  },
): UsageGroup {
  return {
    model: 'unknown',
    effort: 'unknown',
    workType: 'unknown',
    tier: 'unknown',
    attempts: 3,
    retries: 0,
    open: 0,
    outcomes: { completed: 3, failed: 0, canceled: 0, released: 0 },
    medianMinutes: 20,
    estimates: [],
    medianTokens: null,
    tokenEstimate: { compared: 0, medianEstimate: null, medianActual: null },
    ...over,
  };
}

function makeSample(
  platform: Platform,
  window: string,
  usedPercent: number,
  offsetMs: number,
  resetsAt: string,
): UsageSample {
  return {
    platform,
    window,
    usedPercent,
    resetsAt,
    observedAt: isoOffset(offsetMs),
  };
}

function makeInput(
  over: Partial<ScoreRoutesInput> & Pick<ScoreRoutesInput, 'routes' | 'snapshot'>,
): ScoreRoutesInput {
  return {
    mode: 'workspace_edit',
    tier: 'standard',
    workType: 'feature',
    ...over,
  };
}

describe('scoreRoutes', () => {
  describe('logged #189 scenarios (entries 10, 16, 17 and 18)', () => {
    const scenarios: {
      name: string;
      input: () => ScoreRoutesInput;
      expectedRanked: Platform[];
      expectedSkipped: { platform: Platform; reason: string }[];
      check?: (result: ReturnType<typeof scoreRoutes>) => void;
    }[] = [
      {
        name: 'entry 10: Codex at 98% of 30-day window is skipped, Antigravity wins',
        input: () =>
          makeInput({
            routes: [
              { platform: 'codex', estimate: { window: '30-day', percent: 0 } },
              { platform: 'antigravity', estimate: { window: 'Gemini weekly', percent: 5 } },
            ],
            snapshot: makeSnapshot([
              makePlatformQuota('codex', [
                makeWindow('30-day', 98, {
                  windowMinutes: 30 * 24 * 60,
                  resetsAt: isoOffset(10 * DAY_MS),
                }),
              ]),
              makePlatformQuota('antigravity', agyWindows(35)),
            ]),
          }),
        expectedRanked: ['antigravity'],
        expectedSkipped: [{ platform: 'codex', reason: 'hard_stop' }],
      },
      {
        name: 'entry 16 (with cost): agy Gemini -26 pp beats Codex -32 pp while Claude 94% + 5% hits hard stop',
        input: () =>
          makeInput({
            routes: [
              { platform: 'claude', estimate: { window: 'weekly', percent: 5 } },
              { platform: 'codex', estimate: { window: 'weekly', percent: 0 } },
              { platform: 'antigravity', estimate: { window: 'Gemini weekly', percent: 0 } },
            ],
            snapshot: makeSnapshot([
              makePlatformQuota('claude', [makeWindow('weekly', 94, { source: 'self-reported' })]),
              makePlatformQuota('codex', [makeWindow('weekly', 82)]),
              makePlatformQuota('antigravity', agyWindows(76)),
            ]),
          }),
        expectedRanked: ['antigravity', 'codex'],
        expectedSkipped: [{ platform: 'claude', reason: 'hard_stop' }],
        check: (result) => {
          expect(result.ranked[0]?.score).toBe(-26);
          expect(result.ranked[1]?.score).toBe(-32);
        },
      },
      {
        name: 'entry 16 (zero cost): agy Gemini -26 pp beats Codex -32 pp and Claude -44 pp on balance',
        input: () =>
          makeInput({
            routes: [
              { platform: 'claude', estimate: { window: 'weekly', percent: 0 } },
              { platform: 'codex', estimate: { window: 'weekly', percent: 0 } },
              { platform: 'antigravity', estimate: { window: 'Gemini weekly', percent: 0 } },
            ],
            snapshot: makeSnapshot([
              makePlatformQuota('claude', [makeWindow('weekly', 94, { source: 'self-reported' })]),
              makePlatformQuota('codex', [makeWindow('weekly', 82)]),
              makePlatformQuota('antigravity', agyWindows(76)),
            ]),
          }),
        expectedRanked: ['antigravity', 'codex', 'claude'],
        expectedSkipped: [],
        check: (result) => {
          expect(result.ranked.map((r) => r.score)).toEqual([-26, -32, -44]);
        },
      },
      {
        name: 'entry 17 (history median): actual 80 pp median overrides 40 pp guess and skips Codex',
        input: () =>
          makeInput({
            tier: 'hard',
            routes: [
              {
                platform: 'codex',
                model: 'gpt-6.2-astra',
                effort: 'high',
                estimate: { window: '5-hour', percent: 40 },
              },
              {
                platform: 'antigravity',
                model: 'gemini-pro',
                effort: 'medium',
                estimate: { window: 'Gemini 5-hour', percent: 25 },
              },
            ],
            usageGroups: [
              makeUsageGroup({
                platform: 'codex',
                model: 'gpt-6.2-astra',
                effort: 'high',
                workType: 'feature',
                tier: 'hard',
                windows: [
                  {
                    window: '5-hour',
                    observed: 3,
                    shared: 0,
                    unknown: 0,
                    medianPoints: 80,
                    maxPoints: 85,
                  },
                ],
              }),
            ],
            snapshot: makeSnapshot([
              makePlatformQuota('codex', [
                makeWindow('5-hour', 20, { resetsAt: isoOffset(4 * HOUR_MS) }),
              ]),
              makePlatformQuota(
                'antigravity',
                agyWindows(20, { resetsAt: isoOffset(4 * HOUR_MS) }, 10, '5-hour'),
              ),
            ]),
          }),
        expectedRanked: ['antigravity'],
        expectedSkipped: [{ platform: 'codex', reason: 'hard_stop' }],
        check: (result) => {
          const codexWindow = result.skipped[0]?.windows.find((w) => w.window === '5-hour');
          expect(codexWindow?.costSource).toBe('history');
          expect(codexWindow?.costPercent).toBe(80);
          expect(codexWindow?.projectedUsedPercent).toBe(100);
        },
      },
      {
        name: 'entry 17 (open estimate): other open item estimate counts in full and blocks Codex',
        input: () =>
          makeInput({
            routes: [
              { platform: 'codex', estimate: { window: '5-hour', percent: 40 } },
              { platform: 'antigravity', estimate: { window: 'Gemini 5-hour', percent: 20 } },
            ],
            openItems: [{ platform: 'codex', estimate: { window: '5-hour', percent: 40 } }],
            snapshot: makeSnapshot([
              makePlatformQuota('codex', [
                makeWindow('5-hour', 20, { resetsAt: isoOffset(3 * HOUR_MS) }),
              ]),
              makePlatformQuota(
                'antigravity',
                agyWindows(20, { resetsAt: isoOffset(3 * HOUR_MS) }, 10, '5-hour'),
              ),
            ]),
          }),
        expectedRanked: ['antigravity'],
        expectedSkipped: [{ platform: 'codex', reason: 'hard_stop' }],
        check: (result) => {
          const codexWindow = result.skipped[0]?.windows.find((w) => w.window === '5-hour');
          expect(codexWindow?.openEstimatePercent).toBe(40);
          expect(codexWindow?.projectedUsedPercent).toBe(100);
        },
      },
      {
        name: 'entry 18 (90% stop): hard item skips Claude 77% + 15%, Codex 82% + 15% and Copilot 100% when window resets after 5h',
        input: () =>
          makeInput({
            tier: 'hard',
            routes: [
              { platform: 'claude', estimate: { window: 'weekly', percent: 15 } },
              { platform: 'codex', estimate: { window: 'weekly', percent: 15 } },
              { platform: 'copilot', estimate: { window: 'monthly', percent: 15 } },
              { platform: 'antigravity', estimate: { window: 'Gemini weekly', percent: 15 } },
            ],
            snapshot: makeSnapshot([
              makePlatformQuota('claude', [
                makeWindow('weekly', 77, {
                  source: 'self-reported',
                  resetsAt: isoOffset(3 * DAY_MS),
                }),
              ]),
              makePlatformQuota('codex', [
                makeWindow('weekly', 82, { resetsAt: isoOffset(3 * DAY_MS) }),
              ]),
              makePlatformQuota('copilot', [
                makeWindow('monthly', 100, {
                  source: 'github-billing',
                  windowMinutes: 31 * 24 * 60,
                  resetsAt: '2027-01-01T00:00:00.000Z',
                }),
              ]),
              makePlatformQuota('antigravity', agyWindows(40, { resetsAt: isoOffset(3 * DAY_MS) })),
            ]),
          }),
        expectedRanked: ['antigravity'],
        expectedSkipped: [
          { platform: 'claude', reason: 'hard_stop' },
          { platform: 'codex', reason: 'hard_stop' },
          { platform: 'copilot', reason: 'hard_stop' },
        ],
        check: (result) => {
          expect(result.skipped.every((s) => s.windows[0]?.hardStopPercent === 90)).toBe(true);
        },
      },
      {
        name: 'entry 18 (13:21 PT resets before 5h): hard item uses 95% stop when 5h resets at 15:40/15:49 PT',
        input: () => {
          const at = new Date('2026-12-21T21:21:00.000Z');
          return makeInput({
            tier: 'hard',
            routes: [
              { platform: 'claude', estimate: { window: '5-hour', percent: 18 } },
              { platform: 'codex', estimate: { window: '5-hour', percent: 18 } },
              { platform: 'copilot', estimate: { window: 'monthly', percent: 0 } },
              { platform: 'antigravity', estimate: { window: 'Gemini 5-hour', percent: 18 } },
            ],
            snapshot: makeSnapshot(
              [
                makePlatformQuota('claude', [
                  makeWindow('5-hour', 77, {
                    source: 'self-reported',
                    observedAt: at.toISOString(),
                    resetsAt: '2026-12-21T23:40:00.000Z',
                  }),
                ]),
                makePlatformQuota('codex', [
                  makeWindow('5-hour', 82, {
                    observedAt: at.toISOString(),
                    resetsAt: '2026-12-21T23:49:00.000Z',
                  }),
                ]),
                makePlatformQuota('copilot', [
                  makeWindow('monthly', 100, {
                    source: 'github-billing',
                    observedAt: at.toISOString(),
                    windowMinutes: 31 * 24 * 60,
                    resetsAt: '2027-01-01T00:00:00.000Z',
                  }),
                ]),
                makePlatformQuota(
                  'antigravity',
                  agyWindows(
                    40,
                    { observedAt: at.toISOString(), resetsAt: '2026-12-22T01:00:00.000Z' },
                    20,
                    '5-hour',
                  ),
                ),
              ],
              [],
              at,
            ),
          });
        },
        expectedRanked: ['antigravity'],
        expectedSkipped: [
          { platform: 'claude', reason: 'hard_stop' },
          { platform: 'codex', reason: 'hard_stop' },
          { platform: 'copilot', reason: 'hard_stop' },
        ],
        check: (result) => {
          expect(result.skipped[0]?.windows[0]?.hardStopPercent).toBe(95);
          expect(result.skipped[1]?.windows[0]?.hardStopPercent).toBe(95);
          expect(result.skipped[2]?.windows[0]?.hardStopPercent).toBe(90);
        },
      },
    ];

    it.each(scenarios)('$name', ({ input, expectedRanked, expectedSkipped, check }) => {
      const result = scoreRoutes(input());
      expect(result.ranked.map((r) => r.route.platform)).toEqual(expectedRanked);
      expect(result.skipped.map((s) => ({ platform: s.route.platform, reason: s.reason }))).toEqual(
        expectedSkipped,
      );
      check?.(result);
    });
  });

  describe('hard stop boundaries (95% and 90%)', () => {
    const cases = [
      {
        name: 'standard at 94.9% fits',
        tier: 'standard' as const,
        resetOffsetMs: 6 * HOUR_MS,
        used: 80,
        cost: 14.9,
        fits: true,
        stop: 95,
      },
      {
        name: 'standard at 95.0% skipped (float noise)',
        tier: 'standard' as const,
        resetOffsetMs: 6 * HOUR_MS,
        used: 80.1,
        cost: 14.9,
        fits: false,
        stop: 95,
      },
      {
        name: 'trivial at 94.9% fits',
        tier: 'trivial' as const,
        resetOffsetMs: 10 * HOUR_MS,
        used: 94.9,
        cost: 0,
        fits: true,
        stop: 95,
      },
      {
        name: 'null tier at 95.0% skipped',
        tier: null,
        resetOffsetMs: 10 * HOUR_MS,
        used: 95,
        cost: 0,
        fits: false,
        stop: 95,
      },
      {
        name: 'hard with reset > 5h at 89.9% fits',
        tier: 'hard' as const,
        resetOffsetMs: 5 * HOUR_MS + 1,
        used: 79.9,
        cost: 10,
        fits: true,
        stop: 90,
      },
      {
        name: 'hard with reset === 5h at 90.0% skipped (float noise)',
        tier: 'hard' as const,
        resetOffsetMs: DISPATCH_SCORING.hardTierDurationMs,
        used: 79.9,
        cost: 10.1,
        fits: false,
        stop: 90,
      },
      {
        name: 'hard with reset < 5h uses 95% stop (92% fits)',
        tier: 'hard' as const,
        resetOffsetMs: 5 * HOUR_MS - 1,
        used: 77,
        cost: 15,
        fits: true,
        stop: 95,
      },
      {
        name: 'hard with resetsAt null uses 90% stop',
        tier: 'hard' as const,
        resetOffsetMs: null,
        used: 90,
        cost: 0,
        fits: false,
        stop: 90,
      },
      {
        name: 'hard with resetsAt null at 89.9% fits under 90% stop',
        tier: 'hard' as const,
        resetOffsetMs: null,
        used: 89.9,
        cost: 0,
        fits: true,
        stop: 90,
      },
    ];

    it.each(cases)('$name', ({ tier, resetOffsetMs, used, cost, fits, stop }) => {
      const resetsAt = resetOffsetMs === null ? null : isoOffset(resetOffsetMs);
      const result = scoreRoutes(
        makeInput({
          tier,
          routes: [{ platform: 'codex', estimate: { window: 'weekly', percent: cost } }],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [makeWindow('weekly', used, { resetsAt })]),
          ]),
        }),
      );
      if (fits) {
        expect(result.ranked).toHaveLength(1);
        expect(result.skipped).toHaveLength(0);
        expect(result.ranked[0]?.windows[0]?.hardStopPercent).toBe(stop);
      } else {
        expect(result.ranked).toHaveLength(0);
        expect(result.skipped).toHaveLength(1);
        expect(result.skipped[0]?.reason).toBe('hard_stop');
        expect(result.skipped[0]?.windows[0]?.hardStopPercent).toBe(stop);
      }
    });
  });

  describe('unknown and stale quota', () => {
    it('ranks missing platform reading after known fits and records unknown reason', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
            { platform: 'copilot', estimate: { window: 'monthly', percent: 5 } },
            { platform: 'claude', estimate: { window: 'weekly', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('claude', [makeWindow('weekly', 80, { source: 'self-reported' })]),
            makePlatformQuota('copilot', []),
          ]),
        }),
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual(['claude', 'codex', 'copilot']);
      expect(result.ranked[0]?.quotaUnknown).toBe(false);
      expect(result.ranked[1]?.quotaUnknown).toBe(true);
      expect(result.ranked[1]?.score).toBeNull();
      expect(result.ranked[1]?.windows[0]?.unknownReason).toBe('no_reading');
      expect(result.ranked[2]?.quotaUnknown).toBe(true);
      expect(result.ranked[2]?.windows[0]?.unknownReason).toBe('no_reading');
      expect(result.ranked[1]?.notes.length).toBeGreaterThan(0);
    });

    it('marks Antigravity unknown when one of its two pools has no reading', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'antigravity', estimate: { window: 'Gemini weekly', percent: 5 } },
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('antigravity', [
              makeWindow('Gemini weekly', 10, { source: 'agy-usage' }),
            ]),
            makePlatformQuota('codex', [makeWindow('weekly', 70)]),
          ]),
        }),
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual(['codex', 'antigravity']);
      expect(result.ranked[1]?.quotaUnknown).toBe(true);
      expect(result.ranked[1]?.windows.some((w) => w.unknownReason === 'no_reading')).toBe(true);
    });

    it('treats unstarted window (0% and resetsAt null) as known with balance 0 minus cost', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex', estimate: { window: '5-hour', percent: 10 } }],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [makeWindow('5-hour', 0, { resetsAt: null })]),
          ]),
        }),
      );
      expect(result.ranked[0]?.quotaUnknown).toBe(false);
      expect(result.ranked[0]?.score).toBe(-10);
    });

    it('treats non-unstarted window with resetsAt null as unknown balance while still checking hard stop', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
            { platform: 'claude', estimate: { window: 'weekly', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [makeWindow('weekly', 40, { resetsAt: null })]),
            makePlatformQuota('claude', [makeWindow('weekly', 80, { source: 'self-reported' })]),
          ]),
        }),
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual(['claude', 'codex']);
      expect(result.ranked[1]?.quotaUnknown).toBe(true);
      expect(result.ranked[1]?.score).toBeNull();
      expect(result.ranked[1]?.windows[0]?.unknownReason).toBe('no_balance');
    });

    it('handles stale readings accurately across age, future dates, resets and unreset hard stops', () => {
      const oldPolled = isoOffset(-(BUDGET.staleMs['codex-app-server'] + 1000));
      const future = isoOffset(60_000);
      const pastReset = isoOffset(-60_000);
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
            { platform: 'claude', estimate: { window: 'weekly', percent: 5 } },
            { platform: 'copilot', estimate: { window: 'monthly', percent: 5 } },
            { platform: 'antigravity', estimate: { window: 'Gemini weekly', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            // Stale by age, unreset, already at 96% -> still blocked at hard stop.
            makePlatformQuota('codex', [
              makeWindow('weekly', 96, {
                observedAt: oldPolled,
                stale: true,
                resetsAt: isoOffset(DAY_MS),
              }),
            ]),
            // Stale by age, unreset, below stop -> unknown, ranked behind fresh fit.
            makePlatformQuota('claude', [
              makeWindow('weekly', 50, {
                source: 'self-reported',
                observedAt: isoOffset(-(BUDGET.staleMs['self-reported'] + 1000)),
                stale: true,
                resetsAt: isoOffset(DAY_MS),
              }),
            ]),
            // Future-dated reading (#402) -> stale/unknown, even at 98%.
            makePlatformQuota('copilot', [
              makeWindow('monthly', 98, {
                source: 'github-billing',
                observedAt: future,
                stale: true,
                windowMinutes: 31 * 24 * 60,
                resetsAt: isoOffset(5 * DAY_MS),
              }),
            ]),
            // Reset since observed -> unknown (old usage no longer applies).
            makePlatformQuota(
              'antigravity',
              agyWindows(98, { observedAt: oldPolled, resetsAt: pastReset, stale: true }),
            ),
          ]),
        }),
      );
      expect(result.skipped.map((s) => ({ platform: s.route.platform, reason: s.reason }))).toEqual(
        [{ platform: 'codex', reason: 'hard_stop' }],
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual([
        'claude',
        'copilot',
        'antigravity',
      ]);
      expect(result.ranked.every((r) => r.quotaUnknown)).toBe(true);
      expect(result.ranked[0]?.windows[0]?.unknownReason).toBe('stale');
      expect(result.ranked[1]?.windows[0]?.unknownReason).toBe('stale');
      expect(result.ranked[2]?.windows[0]?.unknownReason).toBe('reset_since_observed');
    });

    it('treats stale reading at 98% with resetsAt null as stale unknown, not a permanent hard stop', () => {
      const old = isoOffset(-(BUDGET.staleMs['codex-app-server'] + 1000));
      const result = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex', estimate: { window: 'weekly', percent: 0 } }],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [
              makeWindow('weekly', 98, { observedAt: old, stale: true, resetsAt: null }),
            ]),
          ]),
        }),
      );
      expect(result.skipped).toHaveLength(0);
      expect(result.ranked[0]?.quotaUnknown).toBe(true);
      expect(result.ranked[0]?.windows[0]?.unknownReason).toBe('stale');
    });

    it('still skips a platform if one window is fresh and over hard stop while another is stale', () => {
      const old = isoOffset(-(BUDGET.staleMs['codex-app-server'] + 1000));
      const result = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex', estimate: { window: '5-hour', percent: 0 } }],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [
              makeWindow('5-hour', 97),
              makeWindow('weekly', 20, { observedAt: old, stale: true }),
            ]),
          ]),
        }),
      );
      expect(result.ranked).toHaveLength(0);
      expect(result.skipped[0]?.reason).toBe('hard_stop');
    });
  });

  describe('multiple windows and burn-rate projection', () => {
    it('uses the lowest adjusted balance across all windows as the score', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'codex', estimate: { window: '5-hour', percent: 15 } },
            { platform: 'claude', estimate: { window: '5-hour', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [
              // 5-hour: left 90, timeLeft 50 -> +40, minus 15 = +25
              makeWindow('5-hour', 10, { resetsAt: isoOffset(2.5 * HOUR_MS) }),
              // weekly: left 30, timeLeft 50 -> -20, minus 0 = -20 (binding!)
              makeWindow('weekly', 70, { resetsAt: isoOffset(3.5 * DAY_MS) }),
            ]),
            makePlatformQuota('claude', [
              // 5-hour: left 50, timeLeft 50 -> 0, minus 5 = -5 (binding!)
              makeWindow('5-hour', 50, {
                source: 'self-reported',
                resetsAt: isoOffset(2.5 * HOUR_MS),
              }),
              // weekly: left 60, timeLeft 50 -> +10
              makeWindow('weekly', 40, {
                source: 'self-reported',
                resetsAt: isoOffset(3.5 * DAY_MS),
              }),
            ]),
          ]),
        }),
      );
      expect(result.ranked.map((r) => ({ p: r.route.platform, score: r.score }))).toEqual([
        { p: 'claude', score: -5 },
        { p: 'codex', score: -20 },
      ]);
      expect(result.ranked[1]?.resetsAt).toBe(isoOffset(3.5 * DAY_MS));
    });

    it('projects recent burn rate times hours to reset and skips when projection hits hard stop', () => {
      const resetsAt = isoOffset(2 * HOUR_MS);
      const result = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex', estimate: { window: '5-hour', percent: 5 } }],
          snapshot: makeSnapshot(
            [makePlatformQuota('codex', [makeWindow('5-hour', 60, { resetsAt })])],
            [
              // 10% burn over 1h -> 10 pp/h * 2h = 20 pp; 60 + 20 + 5 = 85 (fits)
              // Wait: 16% burn over 1h -> 16 pp/h * 2h = 32 pp; 60 + 32 + 5 = 97 >= 95 (skipped!)
              makeSample('codex', '5-hour', 44, -HOUR_MS, resetsAt),
            ],
          ),
        }),
      );
      expect(result.ranked).toHaveLength(0);
      expect(result.skipped[0]?.reason).toBe('hard_stop');
      expect(result.skipped[0]?.windows[0]?.burnToResetPercent).toBe(32);
      expect(result.skipped[0]?.windows[0]?.projectedUsedPercent).toBe(97);
    });

    it('applies minSpan (30m short, 6h long), minRisePoints (2), and ignores prior-period or flat samples', () => {
      const shortReset = isoOffset(2 * HOUR_MS);
      const longReset = isoOffset(4 * DAY_MS);
      const result = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex', estimate: { window: '5-hour', percent: 5 } }],
          snapshot: makeSnapshot(
            [
              makePlatformQuota('codex', [
                makeWindow('5-hour', 50, { resetsAt: shortReset }),
                makeWindow('weekly', 50, { resetsAt: longReset }),
              ]),
            ],
            [
              // Too recent for short (15m < 30m)
              makeSample('codex', '5-hour', 20, -15 * 60_000, shortReset),
              // Flat at 1h ago (rise 0 < 2)
              makeSample('codex', '5-hour', 50, -HOUR_MS, shortReset),
              // Too recent for long (2h < 6h)
              makeSample('codex', 'weekly', 10, -2 * HOUR_MS, longReset),
              // Prior reset period on weekly (1 day off)
              makeSample('codex', 'weekly', 5, -DAY_MS, isoOffset(3 * DAY_MS)),
            ],
          ),
        }),
      );
      expect(result.ranked).toHaveLength(1);
      expect(result.ranked[0]?.windows.every((w) => w.burnToResetPercent === 0)).toBe(true);
    });

    it('uses the most recent eligible sample rather than an older burst', () => {
      const resetsAt = isoOffset(2 * HOUR_MS);
      const result = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex', estimate: { window: '5-hour', percent: 5 } }],
          snapshot: makeSnapshot(
            [makePlatformQuota('codex', [makeWindow('5-hour', 50, { resetsAt })])],
            [
              makeSample('codex', '5-hour', 10, -3 * HOUR_MS, resetsAt),
              makeSample('codex', '5-hour', 46, -HOUR_MS, resetsAt),
            ],
          ),
        }),
      );
      expect(result.ranked).toHaveLength(1);
      // Recent rate: (50 - 46) / 1h = 4 pp/h; * 2h = 8 pp.
      expect(result.ranked[0]?.windows[0]?.burnToResetPercent).toBe(8);
    });
  });

  describe('ties', () => {
    it('breaks balance ties by earlier binding reset, then recent session, then route order', () => {
      // All have timeLeft = 50% (wait: to keep timeLeft = 50% with different resetsAt, vary observedAt!)
      const observedEarlier = isoOffset(-HOUR_MS);
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'claude', estimate: { window: '5-hour', percent: 0 } },
            { platform: 'codex', estimate: { window: '5-hour', percent: 0 } },
            { platform: 'copilot', estimate: { window: '5-hour', percent: 0 } },
            { platform: 'antigravity', estimate: { window: 'Gemini 5-hour', percent: 0 } },
          ],
          recentSessions: { copilot: true },
          snapshot: makeSnapshot([
            // Claude: 50% left, 50% time left (0 pp), resets at NOW + 2.5h, no recent session, index 0
            makePlatformQuota('claude', [
              makeWindow('5-hour', 50, {
                source: 'self-reported',
                resetsAt: isoOffset(2.5 * HOUR_MS),
              }),
            ]),
            // Codex: 50% left, 50% time left (0 pp), resets at NOW + 2.5h, no recent session, index 1
            makePlatformQuota('codex', [
              makeWindow('5-hour', 50, { resetsAt: isoOffset(2.5 * HOUR_MS) }),
            ]),
            // Copilot: 50% left, 50% time left (0 pp), resets at NOW + 2.5h, recent session = true, index 2
            makePlatformQuota('copilot', [
              makeWindow('5-hour', 50, {
                source: 'github-billing',
                resetsAt: isoOffset(2.5 * HOUR_MS),
              }),
            ]),
            // Antigravity: observed 1h ago, resets at NOW + 1.5h (so still 2.5h = 50% left at observation!)
            makePlatformQuota(
              'antigravity',
              agyWindows(
                50,
                { observedAt: observedEarlier, resetsAt: isoOffset(1.5 * HOUR_MS) },
                50,
                '5-hour',
              ),
            ),
          ]),
        }),
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual([
        'antigravity', // earlier reset wins over recentSession and route order
        'copilot', // recentSession beats route order
        'claude', // route index 0
        'codex', // route index 1
      ]);
    });

    it('sorts known reset before null reset and picks earlier reset among tied binding windows on one platform', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'claude', estimate: { window: '5-hour', percent: 0 } },
            { platform: 'codex', estimate: { window: '5-hour', percent: 0 } },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('claude', [
              makeWindow('5-hour', 0, { source: 'self-reported', resetsAt: null }),
            ]),
            makePlatformQuota('codex', [
              makeWindow('weekly', 50, { resetsAt: isoOffset(3.5 * DAY_MS) }),
              makeWindow('5-hour', 50, { resetsAt: isoOffset(2.5 * HOUR_MS) }),
            ]),
          ]),
        }),
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual(['codex', 'claude']);
      expect(result.ranked[0]?.resetsAt).toBe(isoOffset(2.5 * HOUR_MS));
    });

    it('breaks ties between two null resets by recent session instead of route order', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'claude', estimate: { window: '5-hour', percent: 0 } },
            { platform: 'codex', estimate: { window: '5-hour', percent: 0 } },
          ],
          recentSessions: { codex: true },
          snapshot: makeSnapshot([
            makePlatformQuota('claude', [
              makeWindow('5-hour', 0, { source: 'self-reported', resetsAt: null }),
            ]),
            makePlatformQuota('codex', [makeWindow('5-hour', 0, { resetsAt: null })]),
          ]),
        }),
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual(['codex', 'claude']);
      expect(result.ranked.map((r) => r.score)).toEqual([0, 0]);
      expect(result.ranked.map((r) => r.resetsAt)).toEqual([null, null]);
      expect(result.ranked.map((r) => r.recentSession)).toEqual([true, false]);
    });
  });

  describe('queue limits, tried routes, retries and cost rules', () => {
    it('skips a platform at openPerTarget before checking quota', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
            { platform: 'claude', estimate: { window: 'weekly', percent: 5 } },
          ],
          openCounts: {
            codex: TASK_LIMITS.openPerTarget,
            claude: TASK_LIMITS.openPerTarget - 1,
          },
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [makeWindow('weekly', 99)]),
            makePlatformQuota('claude', [makeWindow('weekly', 20, { source: 'self-reported' })]),
          ]),
        }),
      );
      expect(result.ranked.map((r) => r.route.platform)).toEqual(['claude']);
      expect(result.skipped).toMatchObject([
        { route: { platform: 'codex' }, reason: 'queue_full' },
      ]);
    });

    it('skips tried routes for workspace_edit even when isRetry is true', () => {
      const tried: TriedRoute[] = [{ platform: 'codex', model: 'm1', effort: 'high' }];
      const result = scoreRoutes(
        makeInput({
          mode: 'workspace_edit',
          isRetry: true,
          tried,
          routes: [
            {
              platform: 'codex',
              model: 'm1',
              effort: 'high',
              estimate: { window: 'weekly', percent: 5 },
            },
            {
              platform: 'codex',
              model: 'm1',
              effort: 'low',
              estimate: { window: 'weekly', percent: 5 },
            },
          ],
          snapshot: makeSnapshot([makePlatformQuota('codex', [makeWindow('weekly', 20)])]),
        }),
      );
      expect(result.ranked.map((r) => r.route.effort)).toEqual(['low']);
      expect(result.skipped).toMatchObject([
        { route: { platform: 'codex', effort: 'high' }, reason: 'already_tried' },
      ]);
    });

    it('skips a tried route on read_only retry when an untried route fits', () => {
      const result = scoreRoutes(
        makeInput({
          mode: 'read_only',
          isRetry: true,
          tried: [{ platform: 'codex' }],
          routes: [
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
            { platform: 'claude', estimate: { window: 'weekly', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            // Codex has better balance (+35) but was tried; Claude fits (+15).
            makePlatformQuota('codex', [makeWindow('weekly', 10)]),
            makePlatformQuota('claude', [makeWindow('weekly', 30, { source: 'self-reported' })]),
          ]),
        }),
      );
      expect(
        result.ranked.map((r) => ({ p: r.route.platform, fallback: r.triedFallback })),
      ).toEqual([{ p: 'claude', fallback: false }]);
      expect(result.skipped).toMatchObject([
        { route: { platform: 'codex' }, routeIndex: 0, reason: 'already_tried', resetsAt: null },
      ]);
      expect(result.skipped[0]?.windows).toHaveLength(1);
    });

    it('picks the tried route on read_only retry when no untried route fits', () => {
      const result = scoreRoutes(
        makeInput({
          mode: 'read_only',
          isRetry: true,
          tried: [{ platform: 'codex' }],
          routes: [
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
            { platform: 'claude', estimate: { window: 'weekly', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [makeWindow('weekly', 20)]),
            makePlatformQuota('claude', [makeWindow('weekly', 95, { source: 'self-reported' })]),
          ]),
        }),
      );
      expect(
        result.ranked.map((r) => ({ p: r.route.platform, fallback: r.triedFallback })),
      ).toEqual([{ p: 'codex', fallback: true }]);
      expect(result.skipped).toMatchObject([
        { route: { platform: 'claude' }, reason: 'hard_stop' },
      ]);
    });

    it('blocks unknown cost beside another unknown-cost open item, but allows it alone or with known cost', () => {
      const openUnknown: OpenItemLoad[] = [{ platform: 'codex' }];
      const routes: DispatchRoute[] = [
        { platform: 'codex', estimate: { tokens: 50_000 } }, // tokens only -> percent cost unknown
        { platform: 'claude' }, // no estimate, no open unknown item -> allowed
        { platform: 'copilot', estimate: { window: 'monthly', percent: 10 } }, // mismatched window -> unknown
      ];
      const snapshot = makeSnapshot([
        makePlatformQuota('codex', [makeWindow('weekly', 20)]),
        makePlatformQuota('claude', [makeWindow('weekly', 20, { source: 'self-reported' })]),
        makePlatformQuota('copilot', [makeWindow('5-hour', 20, { source: 'github-billing' })]),
      ]);
      const result = scoreRoutes(makeInput({ routes, openItems: openUnknown, snapshot }));
      expect(result.skipped).toMatchObject([
        { route: { platform: 'codex' }, reason: 'unknown_cost_conflict' },
      ]);
      // Both tie at +30 balance; Copilot's 5-hour window resets sooner than Claude's weekly.
      expect(
        result.ranked.map((r) => ({ p: r.route.platform, costUnknown: r.costUnknown })),
      ).toEqual([
        { p: 'copilot', costUnknown: true },
        { p: 'claude', costUnknown: true },
      ]);

      // Known-cost route CAN still run beside an unknown-cost open item.
      const known = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex', estimate: { window: 'weekly', percent: 10 } }],
          openItems: openUnknown,
          snapshot,
        }),
      );
      expect(known.ranked).toHaveLength(1);
      expect(known.ranked[0]?.costUnknown).toBe(false);
    });

    it('prefers hard_stop over unknown_cost_conflict and computes earliestResetAt correctly', () => {
      const r1 = isoOffset(2 * HOUR_MS);
      const r2 = isoOffset(4 * DAY_MS);
      const r3 = isoOffset(6 * HOUR_MS);
      const result = scoreRoutes(
        makeInput({
          routes: [{ platform: 'codex' }, { platform: 'claude' }],
          openItems: [{ platform: 'codex' }],
          snapshot: makeSnapshot([
            // Blocked by both 5-hour (2h) and weekly (4d) -> route unblocks at 4d.
            makePlatformQuota('codex', [
              makeWindow('5-hour', 96, { resetsAt: r1 }),
              makeWindow('weekly', 97, { resetsAt: r2 }),
            ]),
            // Blocked by 5-hour (6h) -> earliest across routes is 6h.
            makePlatformQuota('claude', [
              makeWindow('5-hour', 98, { source: 'self-reported', resetsAt: r3 }),
            ]),
          ]),
        }),
      );
      expect(result.ranked).toHaveLength(0);
      expect(result.skipped.map((s) => ({ p: s.route.platform, reason: s.reason }))).toEqual([
        { p: 'codex', reason: 'hard_stop' },
        { p: 'claude', reason: 'hard_stop' },
      ]);
      expect(result.skipped[0]?.resetsAt).toBe(r2);
      expect(result.skipped[1]?.resetsAt).toBe(r3);
      expect(result.earliestResetAt).toBe(r3);
    });

    it('does not mutate its inputs and treats negative or non-finite estimates as unknown cost', () => {
      const routes: DispatchRoute[] = [
        { platform: 'codex', estimate: { window: 'weekly', percent: -10 } },
        { platform: 'claude', estimate: { window: 'weekly', percent: Number.NaN } },
      ];
      const snapshot = makeSnapshot([
        makePlatformQuota('codex', [makeWindow('weekly', 20)]),
        makePlatformQuota('claude', [makeWindow('weekly', 20, { source: 'self-reported' })]),
      ]);
      const before = JSON.stringify({ routes, snapshot });
      const result = scoreRoutes(makeInput({ routes, snapshot }));
      expect(JSON.stringify({ routes, snapshot })).toBe(before);
      expect(result.ranked.every((r) => r.costUnknown && r.windows[0]?.costPercent === 0)).toBe(
        true,
      );
    });

    it('resolves open items through usageGroups medians too and requires exact 5-key match', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            {
              platform: 'codex',
              model: 'm1',
              effort: 'high',
              estimate: { window: '5-hour', percent: 20 },
            },
          ],
          openItems: [
            {
              platform: 'codex',
              model: 'm1',
              effort: 'high',
              workType: 'bug-fix',
              tier: 'standard',
              estimate: { window: '5-hour', percent: 10 },
            },
            // Different effort should not match the usageGroup.
            {
              platform: 'codex',
              model: 'm1',
              effort: 'low',
              workType: 'bug-fix',
              tier: 'standard',
              estimate: { window: '5-hour', percent: 10 },
            },
          ],
          usageGroups: [
            makeUsageGroup({
              platform: 'codex',
              model: 'm1',
              effort: 'high',
              workType: 'bug-fix',
              tier: 'standard',
              windows: [
                {
                  window: '5-hour',
                  observed: 3,
                  shared: 0,
                  unknown: 0,
                  medianPoints: 60,
                  maxPoints: 70,
                },
              ],
            }),
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('codex', [
              makeWindow('5-hour', 10, { resetsAt: isoOffset(3 * HOUR_MS) }),
            ]),
          ]),
        }),
      );
      // 10 used + 60 (open high median) + 10 (open low estimate) + 20 (route estimate) = 100 >= 95
      expect(result.skipped[0]?.reason).toBe('hard_stop');
      expect(result.skipped[0]?.windows[0]?.openEstimatePercent).toBe(70);
      expect(result.skipped[0]?.windows[0]?.projectedUsedPercent).toBe(100);
    });
  });

  describe('Antigravity pool matching (#446)', () => {
    it('does not block an Antigravity Gemini route when Claude and GPT weekly is exhausted but Gemini weekly has ample quota', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            {
              platform: 'antigravity',
              model: 'gemini-4-neon-medium',
              effort: 'medium',
              estimate: { window: 'Gemini weekly', percent: 5 },
            },
            { platform: 'codex', estimate: { window: 'weekly', percent: 5 } },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('antigravity', agyWindows(20, {}, 100, 'weekly')),
            makePlatformQuota('codex', [makeWindow('weekly', 60)]),
          ]),
        }),
      );

      expect(result.skipped).toHaveLength(0);
      expect(result.ranked.map((r) => r.route.platform)).toEqual(['antigravity', 'codex']);
      // Gemini weekly: 80% left - 50% time left - 5% estimate = +25 pp.
      expect(result.ranked[0]?.score).toBe(25);
      expect(result.ranked[0]?.windows.map((w) => w.window)).toEqual(['Gemini weekly']);
    });

    it('matches Claude and GPT models to the Claude and GPT pool and isolates them from Gemini exhaustion', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            {
              platform: 'antigravity',
              model: 'claude-sonnet-4-6',
              estimate: { window: 'Claude and GPT weekly', percent: 5 },
            },
            {
              platform: 'antigravity',
              model: 'gpt-5',
              estimate: { window: 'Claude and GPT weekly', percent: 5 },
            },
            {
              platform: 'antigravity',
              model: 'gemini-4-neon-medium',
              estimate: { window: 'Gemini weekly', percent: 5 },
            },
          ],
          snapshot: makeSnapshot([
            // Gemini weekly is exhausted (100%), Claude and GPT weekly has ample quota (20% used).
            makePlatformQuota('antigravity', agyWindows(100, {}, 20, 'weekly')),
          ]),
        }),
      );

      expect(result.ranked.map((r) => r.route.model)).toEqual(['claude-sonnet-4-6', 'gpt-5']);
      expect(
        result.ranked.every(
          (r) =>
            r.score === 25 &&
            r.windows.length === 1 &&
            r.windows[0]?.window === 'Claude and GPT weekly',
        ),
      ).toBe(true);
      expect(result.skipped).toMatchObject([
        { route: { platform: 'antigravity', model: 'gemini-4-neon-medium' }, reason: 'hard_stop' },
      ]);
    });

    it('fails safe across all Antigravity pools when model is omitted, unknown, or ambiguous', () => {
      const result = scoreRoutes(
        makeInput({
          routes: [
            { platform: 'antigravity', estimate: { window: 'Gemini weekly', percent: 5 } },
            {
              platform: 'antigravity',
              model: 'custom-unknown-model',
              estimate: { window: 'Gemini weekly', percent: 5 },
            },
            {
              platform: 'antigravity',
              model: 'gemini-claude-hybrid',
              estimate: { window: 'Gemini weekly', percent: 5 },
            },
          ],
          snapshot: makeSnapshot([
            makePlatformQuota('antigravity', agyWindows(20, {}, 100, 'weekly')),
          ]),
        }),
      );

      expect(result.ranked).toHaveLength(0);
      expect(result.skipped).toHaveLength(3);
      expect(result.skipped.every((s) => s.reason === 'hard_stop')).toBe(true);
    });

    it('isolates open-item loads between Antigravity pools while keeping unspecified-model loads conservative', () => {
      const snapshot = makeSnapshot([
        makePlatformQuota('antigravity', agyWindows(20, {}, 20, 'weekly')),
      ]);

      // An unknown-cost Claude/GPT open item must not conflict with an unknown-cost Gemini route.
      const isolated = scoreRoutes(
        makeInput({
          routes: [{ platform: 'antigravity', model: 'gemini-4-neon-medium' }],
          openItems: [{ platform: 'antigravity', model: 'claude-opus-4-6' }],
          snapshot,
        }),
      );
      expect(isolated.skipped).toHaveLength(0);
      expect(isolated.ranked).toHaveLength(1);
      expect(isolated.ranked[0]?.score).toBe(30);

      // An unspecified-model Antigravity open item still conflicts conservatively with a Gemini route.
      const conservative = scoreRoutes(
        makeInput({
          routes: [{ platform: 'antigravity', model: 'gemini-4-neon-medium' }],
          openItems: [{ platform: 'antigravity' }],
          snapshot,
        }),
      );
      expect(conservative.ranked).toHaveLength(0);
      expect(conservative.skipped).toMatchObject([
        { route: { platform: 'antigravity' }, reason: 'unknown_cost_conflict' },
      ]);
    });
  });
});
