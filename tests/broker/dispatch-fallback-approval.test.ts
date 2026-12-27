import { describe, expect, it } from 'vitest';
import {
  FALLBACK_APPROVAL_LIMITS,
  FALLBACK_INTENTS,
  FALLBACK_REVOCATION_REASONS,
  InMemoryFallbackGrantStore,
  formatFallbackRoutesSummary,
  hashFallbackBrief,
  issueFallbackGrant,
  revokeFallbackGrant,
  verifyAndConsumeFallbackGrant,
  type FallbackApprovalGrant,
  type FallbackGrantStore,
  type FallbackIntent,
  type FallbackRefusalReason,
  type FallbackRevocationReason,
  type FallbackRoute,
  type VerifyFallbackGrantInput,
} from '../../src/broker/dispatch-fallback-approval.ts';
import { TASK_LIMITS } from '../../src/broker/tasks.ts';

const START_MS = Date.parse('2026-12-27T12:00:00.000Z');
const BRIEF = 'Run read-only audit on src/broker/tasks.ts and report findings.';
const PROJECT = 'agent-bus';
const CODEX_HIGH: FallbackRoute = { platform: 'codex', model: 'gpt-5', effort: 'high' };
const CLAUDE_MED: FallbackRoute = { platform: 'claude', model: 'sonnet', effort: 'medium' };
const ROUTES: readonly FallbackRoute[] = [CODEX_HIGH, CLAUDE_MED, { platform: 'antigravity' }];

function makeClock(initialMs = START_MS) {
  let currentMs = initialMs;
  return {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
  };
}

function setup(overrides?: { routes?: readonly FallbackRoute[]; ttlMs?: number }) {
  const store = new InMemoryFallbackGrantStore();
  const clock = makeClock();
  const grant = issueFallbackGrant(
    {
      brief: BRIEF,
      project: PROJECT,
      routes: overrides?.routes ?? ROUTES,
      approvedBy: 'U0123ABCD',
      ttlMs: overrides?.ttlMs,
    },
    { store, now: clock.now, idGenerator: () => 'fag_test0001' },
  );
  const verify = (
    patch: Partial<VerifyFallbackGrantInput> = {},
    altStore: FallbackGrantStore = store,
  ) =>
    verifyAndConsumeFallbackGrant(
      {
        grantId: grant.id,
        brief: BRIEF,
        project: PROJECT,
        route: CODEX_HIGH,
        intent: 'claim',
        ...patch,
      },
      { store: altStore, now: clock.now },
    );
  return { store, clock, grant, verify };
}

describe('dispatch-fallback-approval', () => {
  it('matches TASK_LIMITS for the 8-hour TTL and brief cap', () => {
    expect(FALLBACK_APPROVAL_LIMITS.ttlMs).toBe(TASK_LIMITS.approvalTtlMs);
    expect(FALLBACK_APPROVAL_LIMITS.maxBriefChars).toBe(TASK_LIMITS.textMax);
    expect(FALLBACK_INTENTS).toEqual(['claim', 'retry', 'start_worker']);
    expect(FALLBACK_REVOCATION_REASONS).toEqual(['brief_changed', 'project_changed', 'manual']);
  });

  it('issues an immutable grant with SHA-256 digest, 8-hour TTL, and allowWorkerStart false', () => {
    const { store, grant } = setup();
    expect(grant).toMatchObject({
      id: 'fag_test0001',
      briefSha256: hashFallbackBrief(BRIEF),
      project: PROJECT,
      routes: ROUTES,
      approvedBy: 'U0123ABCD',
      approvedAt: '2026-12-27T12:00:00.000Z',
      expiresAt: '2026-12-27T20:00:00.000Z',
      claimsUsed: 0,
      retriesUsed: 0,
      revoked: false,
      allowWorkerStart: false,
      version: 1,
    });
    expect(grant.briefSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(Object.isFrozen(grant)).toBe(true);
    expect(Object.isFrozen(grant.routes)).toBe(true);
    expect(() => store.save(grant)).toThrow(/already exists/);
  });

  it('validates route allowlist, id, clock, and 8-hour TTL cap on issue', () => {
    const store = new InMemoryFallbackGrantStore();
    const deps = { store, now: makeClock().now };
    const base = { brief: BRIEF, project: PROJECT, routes: ROUTES, approvedBy: 'U0123ABCD' };

    expect(() => issueFallbackGrant({ ...base, routes: [] }, deps)).toThrow();
    expect(() =>
      issueFallbackGrant({ ...base, routes: [{ platform: 'codex' }, { platform: 'codex' }] }, deps),
    ).toThrow();
    expect(() =>
      issueFallbackGrant(
        {
          ...base,
          routes: [
            { platform: 'codex' },
            { platform: 'claude' },
            { platform: 'copilot' },
            { platform: 'antigravity' },
            { platform: 'codex', model: 'gpt-5' },
          ],
        },
        deps,
      ),
    ).toThrow();
    expect(() =>
      issueFallbackGrant({ ...base, ttlMs: FALLBACK_APPROVAL_LIMITS.ttlMs + 1 }, deps),
    ).toThrow();
    expect(() => issueFallbackGrant({ ...base, ttlMs: 0 }, deps)).toThrow();
    expect(() => issueFallbackGrant(base, { ...deps, idGenerator: () => 'bad id!' })).toThrow();
    expect(() => issueFallbackGrant(base, { ...deps, now: () => new Date(Number.NaN) })).toThrow();

    const shorter = issueFallbackGrant(
      { ...base, approvedBy: 'nick', routes: [{ platform: 'codex' }], ttlMs: 60_000 },
      { ...deps, idGenerator: () => 'fag_short' },
    );
    expect(shorter.expiresAt).toBe('2026-12-27T12:01:00.000Z');
  });

  it.each([
    ['empty brief', { brief: '' }],
    ['oversized brief', { brief: 'x'.repeat(TASK_LIMITS.textMax + 1) }],
    ['invalid project', { project: 'Bad Project' }],
    ['invalid approvedBy', { approvedBy: 'bad user!' }],
    ['invalid model', { routes: [{ platform: 'codex' as const, model: 'BAD MODEL' }] }],
    ['invalid effort', { routes: [{ platform: 'codex' as const, effort: 'x'.repeat(41) }] }],
    ['negative ttlMs', { ttlMs: -1 }],
    ['non-integer ttlMs', { ttlMs: 1.5 }],
  ])('rejects %s on issue', (_label, patch) => {
    const store = new InMemoryFallbackGrantStore();
    const base = { brief: BRIEF, project: PROJECT, routes: ROUTES, approvedBy: 'U0123ABCD' };
    expect(() =>
      issueFallbackGrant({ ...base, ...patch }, { store, now: makeClock().now }),
    ).toThrow();
  });

  it('allows one claim and one retry on listed routes, then refuses any repeat', () => {
    const { verify } = setup();
    const claim = verify();
    expect(claim.allowed).toBe(true);
    expect(claim.workerStartAllowed).toBe(false);
    if (claim.allowed) {
      expect(claim.matchedRouteIndex).toBe(0);
      expect(claim.matchedRoute).toEqual(CODEX_HIGH);
      expect(claim.grant.claimsUsed).toBe(1);
    }
    expect(verify()).toMatchObject({
      allowed: false,
      reason: 'claim_limit_exceeded' satisfies FallbackRefusalReason,
      grantCanceled: false,
      workerStartAllowed: false,
    });

    const retry = verify({ route: CLAUDE_MED, intent: 'retry' });
    expect(retry.allowed).toBe(true);
    expect(retry.workerStartAllowed).toBe(false);
    if (retry.allowed) {
      expect(retry.matchedRouteIndex).toBe(1);
      expect(retry.grant).toMatchObject({ claimsUsed: 1, retriesUsed: 1, version: 3 });
    }
    expect(verify({ route: { platform: 'antigravity' }, intent: 'retry' })).toMatchObject({
      allowed: false,
      reason: 'retry_limit_exceeded' satisfies FallbackRefusalReason,
      grantCanceled: false,
      workerStartAllowed: false,
    });
  });

  it('cancels and revokes immediately on any brief or project edit', () => {
    const briefCase = setup();
    expect(briefCase.verify({ brief: `${BRIEF} ` })).toMatchObject({
      allowed: false,
      reason: 'brief_changed' satisfies FallbackRefusalReason,
      grantCanceled: true,
      workerStartAllowed: false,
    });
    expect(briefCase.store.get(briefCase.grant.id)).toMatchObject({
      revoked: true,
      revokedReason: 'brief_changed' satisfies FallbackRevocationReason,
      claimsUsed: 0,
      retriesUsed: 0,
    });
    expect(briefCase.verify()).toMatchObject({
      allowed: false,
      reason: 'grant_revoked' satisfies FallbackRefusalReason,
      workerStartAllowed: false,
    });

    const projCase = setup();
    expect(projCase.verify({ project: 'clankers' })).toMatchObject({
      allowed: false,
      reason: 'project_changed' satisfies FallbackRefusalReason,
      grantCanceled: true,
      workerStartAllowed: false,
    });
    expect(projCase.store.get(projCase.grant.id)?.revokedReason).toBe('project_changed');
    expect(projCase.verify()).toMatchObject({
      allowed: false,
      reason: 'grant_revoked',
      workerStartAllowed: false,
    });
  });

  it('refuses unlisted platform, model, or effort fail-closed without mutating counts', () => {
    const { store, grant, verify } = setup();
    const unlisted: readonly FallbackRoute[] = [
      { platform: 'copilot' },
      { platform: 'codex', model: 'gpt-5.1', effort: 'high' },
      { platform: 'codex', model: 'gpt-5', effort: 'low' },
      { platform: 'codex', model: 'gpt-5' },
      { platform: 'antigravity', model: 'gemini-3-pro' },
      { platform: 'antigravity', effort: 'high' },
      { platform: 'unknown' as FallbackRoute['platform'] },
    ];
    for (const route of unlisted) {
      expect(verify({ route })).toMatchObject({
        allowed: false,
        reason: 'route_not_allowed' satisfies FallbackRefusalReason,
        grantCanceled: false,
        workerStartAllowed: false,
      });
    }
    expect(store.get(grant.id)).toMatchObject({ claimsUsed: 0, retriesUsed: 0, revoked: false });
  });

  it('refuses clock rollback, exact 8-hour boundary, and post-expiry calls', () => {
    const { clock, verify } = setup();
    clock.advanceMs(-1);
    expect(verify()).toMatchObject({
      allowed: false,
      reason: 'grant_not_yet_valid',
      grantCanceled: false,
      workerStartAllowed: false,
    });

    clock.advanceMs(FALLBACK_APPROVAL_LIMITS.ttlMs);
    expect(verify()).toMatchObject({ allowed: true, workerStartAllowed: false });

    clock.advanceMs(1);
    expect(verify({ route: CLAUDE_MED, intent: 'retry' })).toMatchObject({
      allowed: false,
      reason: 'grant_expired',
      grantCanceled: false,
      workerStartAllowed: false,
    });
    clock.advanceMs(60_000);
    expect(verify({ route: CLAUDE_MED, intent: 'retry' })).toMatchObject({
      allowed: false,
      reason: 'grant_expired',
      workerStartAllowed: false,
    });
  });

  it('strictly refuses start_worker, unknown intents, and tampered store grants', () => {
    const { store, grant, verify } = setup();
    expect(verify({ intent: 'start_worker' })).toMatchObject({
      allowed: false,
      reason: 'worker_start_forbidden',
      grantCanceled: false,
      workerStartAllowed: false,
    });
    expect(store.get(grant.id)).toMatchObject({ claimsUsed: 0, retriesUsed: 0 });
    expect(verify({ intent: 'sudo' as FallbackIntent })).toMatchObject({
      allowed: false,
      reason: 'invalid_request',
      workerStartAllowed: false,
    });

    const tamperedStore: FallbackGrantStore = {
      get: () => ({ ...grant, allowWorkerStart: true }) as unknown as FallbackApprovalGrant,
      save: () => undefined,
      compareAndSwap: () => false,
    };
    expect(verify({}, tamperedStore)).toMatchObject({
      allowed: false,
      reason: 'invalid_grant',
      grantCanceled: false,
      workerStartAllowed: false,
    });
  });

  it('allows pre-claim retry while leaving claim available and rejecting a second retry', () => {
    const { verify } = setup();
    expect(verify({ route: CLAUDE_MED, intent: 'retry' })).toMatchObject({
      allowed: true,
      workerStartAllowed: false,
      grant: { claimsUsed: 0, retriesUsed: 1 },
    });
    expect(verify({ intent: 'claim' })).toMatchObject({
      allowed: true,
      workerStartAllowed: false,
      grant: { claimsUsed: 1, retriesUsed: 1 },
    });
    expect(verify({ route: { platform: 'antigravity' }, intent: 'retry' })).toMatchObject({
      allowed: false,
      reason: 'retry_limit_exceeded',
      workerStartAllowed: false,
    });
  });

  it.each([
    ['ttl > 8h', (g: FallbackApprovalGrant) => ({ ...g, expiresAt: '2026-12-27T20:00:01.000Z' })],
    ['expiresAt <= approvedAt', (g: FallbackApprovalGrant) => ({ ...g, expiresAt: g.approvedAt })],
    ['non-ISO date', (g: FallbackApprovalGrant) => ({ ...g, expiresAt: 'Dec 27 2026 20:00 GMT' })],
    ['unparseable date', (g: FallbackApprovalGrant) => ({ ...g, approvedAt: 'not-a-date' })],
    ['claimsUsed > 1', (g: FallbackApprovalGrant) => ({ ...g, claimsUsed: 2 })],
    ['retriesUsed > 1', (g: FallbackApprovalGrant) => ({ ...g, retriesUsed: 2 })],
    [
      'duplicate routes',
      (g: FallbackApprovalGrant) => ({ ...g, routes: [CODEX_HIGH, CODEX_HIGH] }),
    ],
    ['invalid briefSha256', (g: FallbackApprovalGrant) => ({ ...g, briefSha256: 'abc' })],
    ['revoked missing metadata', (g: FallbackApprovalGrant) => ({ ...g, revoked: true })],
    [
      'active with revoked metadata',
      (g: FallbackApprovalGrant) => ({ ...g, revokedAt: g.approvedAt, revokedReason: 'manual' }),
    ],
  ])('rejects corrupted stored grant: %s', (_label, corrupt) => {
    const { grant, verify } = setup();
    const badStore: FallbackGrantStore = {
      get: () => corrupt(grant) as unknown as FallbackApprovalGrant,
      save: () => undefined,
      compareAndSwap: () => false,
    };
    expect(verify({}, badStore)).toMatchObject({
      allowed: false,
      reason: 'invalid_grant',
      grantCanceled: false,
      workerStartAllowed: false,
    });
  });

  it('rejects non-string brief/project and still revokes edits after expiry or start_worker', () => {
    const { verify } = setup();
    expect(verify({ brief: 42 as unknown as string })).toMatchObject({
      allowed: false,
      reason: 'invalid_request',
      workerStartAllowed: false,
    });
    expect(verify({ project: null as unknown as string })).toMatchObject({
      allowed: false,
      reason: 'invalid_request',
      workerStartAllowed: false,
    });

    const expired = setup();
    expired.clock.advanceMs(FALLBACK_APPROVAL_LIMITS.ttlMs + 1);
    expect(expired.verify({ brief: 'edited' })).toMatchObject({
      allowed: false,
      reason: 'brief_changed',
      grantCanceled: true,
    });

    const workerEdit = setup();
    expect(workerEdit.verify({ project: 'other', intent: 'start_worker' })).toMatchObject({
      allowed: false,
      reason: 'project_changed',
      grantCanceled: true,
      workerStartAllowed: false,
    });
  });

  it('handles explicit revocation, missing/invalid ids, and CAS conflicts fail-closed', () => {
    const { store, clock, grant, verify } = setup();
    expect(verify({ grantId: 'missing' })).toMatchObject({
      allowed: false,
      reason: 'grant_not_found',
      workerStartAllowed: false,
    });
    expect(verify({ grantId: 'bad id!' })).toMatchObject({
      allowed: false,
      reason: 'invalid_request',
      workerStartAllowed: false,
    });

    const losingStore: FallbackGrantStore = {
      get: (id) => store.get(id),
      save: (g) => store.save(g),
      compareAndSwap: () => false,
    };
    expect(verify({}, losingStore)).toMatchObject({ allowed: false, reason: 'conflict' });
    expect(verify({ brief: 'edited' }, losingStore)).toMatchObject({
      allowed: false,
      reason: 'conflict',
    });
    expect(verify({ project: 'other' }, losingStore)).toMatchObject({
      allowed: false,
      reason: 'conflict',
    });

    expect(revokeFallbackGrant('missing', { store, now: clock.now })).toBeUndefined();
    expect(revokeFallbackGrant('bad id!', { store, now: clock.now })).toBeUndefined();
    expect(revokeFallbackGrant(grant.id, { store: losingStore, now: clock.now })).toBeUndefined();
    const corruptStore: FallbackGrantStore = {
      get: () => ({ ...grant, allowWorkerStart: true }) as unknown as FallbackApprovalGrant,
      save: () => undefined,
      compareAndSwap: () => true,
    };
    expect(revokeFallbackGrant(grant.id, { store: corruptStore, now: clock.now })).toBeUndefined();
    const revoked = revokeFallbackGrant(grant.id, { store, now: clock.now });
    expect(revoked).toMatchObject({ revoked: true, revokedReason: 'manual' });
    expect(revokeFallbackGrant(grant.id, { store, now: clock.now })?.version).toBe(
      revoked?.version,
    );
    expect(verify()).toMatchObject({ allowed: false, reason: 'grant_revoked' });
  });

  it('formats Slack DM route summaries with escaping, control-char stripping, and bounds', () => {
    expect(formatFallbackRoutesSummary([])).toBe('(none)');
    expect(formatFallbackRoutesSummary(ROUTES)).toBe(
      '1. codex (gpt-5, high) → 2. claude (sonnet, medium) → 3. antigravity (default)',
    );
    expect(
      formatFallbackRoutesSummary([
        { platform: 'codex', model: 'gpt-5' },
        { platform: 'claude', effort: 'low' },
      ]),
    ).toBe('1. codex (gpt-5) → 2. claude (effort: low)');

    const injected = formatFallbackRoutesSummary([
      { platform: 'codex', model: '<!channel>\n\u202e<@U999>\u200b&x', effort: 'high\r\t\u0007' },
    ]);
    expect(injected).not.toMatch(/[<>\n\u202e\u200b]/);
    expect(injected).toContain('&lt;!channel&gt;');
    expect(injected).toContain('&amp;x');

    const maxRoutes: FallbackRoute[] = (['1', '2', '3', '4'] as const).map((n) => ({
      platform: 'antigravity',
      model: `${n}${'m'.repeat(39)}`,
      effort: `${n}${'e'.repeat(39)}`,
    }));
    const maxSummary = formatFallbackRoutesSummary(maxRoutes);
    expect(maxSummary.length).toBe(405);
    expect(maxSummary).not.toContain('…');
    expect(maxSummary).toContain(`4${'e'.repeat(39)}`);

    const overflowRoutes = [...maxRoutes, { platform: 'codex' as const, model: 'extra' }];
    const overflow = formatFallbackRoutesSummary(overflowRoutes);
    expect(overflow.length).toBeLessThanOrEqual(FALLBACK_APPROVAL_LIMITS.maxSummaryChars);
    expect(overflow.endsWith('(+1 more)')).toBe(true);
    const forcedOverflow = formatFallbackRoutesSummary(overflowRoutes, 80);
    expect(forcedOverflow.length).toBeLessThanOrEqual(80);
    expect(forcedOverflow.endsWith('(+1 more)')).toBe(true);
    expect(formatFallbackRoutesSummary(overflowRoutes, 5).length).toBe(5);

    expect(formatFallbackRoutesSummary(ROUTES, 1)).toBe('…');
    expect(formatFallbackRoutesSummary(ROUTES, 0)).toBe('…');
    expect(formatFallbackRoutesSummary(ROUTES, Number.NaN)).toBe(
      formatFallbackRoutesSummary(ROUTES),
    );
    expect(formatFallbackRoutesSummary(ROUTES, Number.POSITIVE_INFINITY)).toBe(
      formatFallbackRoutesSummary(ROUTES),
    );
    for (const cap of [14, 15, 16]) {
      const entityEdge = formatFallbackRoutesSummary([{ platform: 'codex', model: 'ab<c' }], cap);
      expect(entityEdge.length).toBeLessThanOrEqual(cap);
      expect(entityEdge).not.toMatch(/&[a-z]*…$/);
    }
    const astral = formatFallbackRoutesSummary([
      { platform: 'codex', model: `${'x'.repeat(46)}😀y` },
    ]);
    expect(astral).toContain(`${'x'.repeat(46)}…`);
    expect(astral).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
    const astralCut = formatFallbackRoutesSummary([{ platform: 'codex', model: 'ab😀c' }], 14);
    expect(astralCut.length).toBeLessThanOrEqual(14);
    expect(astralCut).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
  });
});
