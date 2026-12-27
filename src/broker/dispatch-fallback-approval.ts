import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { PLATFORMS, type Platform } from '../shared/platform.ts';
import { PROJECT_PATTERN } from '../shared/session-id.ts';
import { escapeSlackText } from '../shared/slack-text.ts';
import { MODEL_NAME } from '../shared/task-usage.ts';
import { TASK_LIMITS } from './tasks.ts';

/**
 * Standalone Approve-with-fallbacks policy engine (Step 9, #412, decision Q1
 * in docs/dispatcher.md). Part 1 has no SQLite migration or Slack button
 * wiring; callers inject the store and clock.
 */
export const FALLBACK_APPROVAL_LIMITS = {
  /** Reused from `TASK_LIMITS.approvalTtlMs` (8 hours); enforced as a hard cap. */
  ttlMs: TASK_LIMITS.approvalTtlMs,
  maxClaims: 1,
  maxRetries: 1,
  maxRoutes: 4,
  /** Reused from `TASK_LIMITS.textMax`. */
  maxBriefChars: TASK_LIMITS.textMax,
  /** Fits 4 max-length valid `MODEL_NAME` routes (405 chars) plus overflow suffix. */
  maxSummaryChars: 512,
  maxFieldChars: 48,
} as const;

export const FALLBACK_INTENTS = ['claim', 'retry', 'start_worker'] as const;
export type FallbackIntent = (typeof FALLBACK_INTENTS)[number];

export const FALLBACK_REVOCATION_REASONS = ['brief_changed', 'project_changed', 'manual'] as const;
export type FallbackRevocationReason = (typeof FALLBACK_REVOCATION_REASONS)[number];

export type FallbackRefusalReason =
  | 'grant_not_found'
  | 'grant_revoked'
  | 'invalid_grant'
  | 'invalid_request'
  | 'brief_changed'
  | 'project_changed'
  | 'grant_expired'
  | 'grant_not_yet_valid'
  | 'worker_start_forbidden'
  | 'route_not_allowed'
  | 'claim_limit_exceeded'
  | 'retry_limit_exceeded'
  | 'conflict';

export interface FallbackRoute {
  readonly platform: Platform;
  readonly model?: string | undefined;
  readonly effort?: string | undefined;
}

export interface FallbackApprovalGrant {
  readonly id: string;
  readonly briefSha256: string;
  readonly project: string;
  readonly routes: readonly FallbackRoute[];
  readonly approvedBy: string;
  readonly approvedAt: string;
  readonly expiresAt: string;
  readonly claimsUsed: number;
  readonly retriesUsed: number;
  readonly revoked: boolean;
  readonly revokedAt?: string | undefined;
  readonly revokedReason?: FallbackRevocationReason | undefined;
  /** Structurally pinned false: this approval never authorizes worker start. */
  readonly allowWorkerStart: false;
  readonly version: number;
}

export interface FallbackGrantStore {
  get(grantId: string): FallbackApprovalGrant | undefined;
  save(grant: FallbackApprovalGrant): void;
  compareAndSwap(grantId: string, expectedVersion: number, next: FallbackApprovalGrant): boolean;
}

export interface IssueFallbackGrantInput {
  brief: string;
  project: string;
  routes: readonly FallbackRoute[];
  approvedBy: string;
  ttlMs?: number | undefined;
}

export interface IssueFallbackGrantDeps {
  store: FallbackGrantStore;
  now?: (() => Date) | undefined;
  idGenerator?: (() => string) | undefined;
}

export interface VerifyFallbackGrantInput {
  grantId: string;
  brief: string;
  project: string;
  route: FallbackRoute;
  intent: FallbackIntent;
}

export interface VerifyFallbackGrantDeps {
  store: FallbackGrantStore;
  now?: (() => Date) | undefined;
}

export type FallbackVerificationResult =
  | {
      readonly allowed: true;
      readonly workerStartAllowed: false;
      readonly grant: FallbackApprovalGrant;
      readonly matchedRoute: FallbackRoute;
      readonly matchedRouteIndex: number;
    }
  | {
      readonly allowed: false;
      readonly reason: FallbackRefusalReason;
      readonly grantCanceled: boolean;
      readonly workerStartAllowed: false;
      readonly grant?: FallbackApprovalGrant | undefined;
    };

const APPROVED_BY_PATTERN = /^[A-Za-z0-9._:@-]{1,64}$/;
const GRANT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;
const ELLIPSIS = '…';

const FallbackRouteSchema = z
  .object({
    platform: z.enum(PLATFORMS),
    model: z.string().regex(MODEL_NAME).optional(),
    effort: z.string().regex(MODEL_NAME).optional(),
  })
  .strict();

const routeKey = (r: FallbackRoute) => `${r.platform}\0${r.model ?? ''}\0${r.effort ?? ''}`;

const RoutesSchema = z
  .array(FallbackRouteSchema)
  .min(1)
  .max(FALLBACK_APPROVAL_LIMITS.maxRoutes)
  .refine(
    (routes) => new Set(routes.map(routeKey)).size === routes.length,
    'Fallback routes must not contain duplicates',
  );

const IssueInputSchema = z
  .object({
    brief: z.string().min(1).max(FALLBACK_APPROVAL_LIMITS.maxBriefChars),
    project: z.string().regex(PROJECT_PATTERN),
    routes: RoutesSchema,
    approvedBy: z.string().regex(APPROVED_BY_PATTERN),
    ttlMs: z.number().int().positive().max(FALLBACK_APPROVAL_LIMITS.ttlMs).optional(),
  })
  .strict();

const StoredGrantSchema = z
  .object({
    id: z.string().regex(GRANT_ID_PATTERN),
    briefSha256: z.string().regex(SHA256_HEX_PATTERN),
    project: z.string().regex(PROJECT_PATTERN),
    routes: RoutesSchema,
    approvedBy: z.string().regex(APPROVED_BY_PATTERN),
    approvedAt: z.iso.datetime({ offset: true }),
    expiresAt: z.iso.datetime({ offset: true }),
    claimsUsed: z.number().int().min(0).max(FALLBACK_APPROVAL_LIMITS.maxClaims),
    retriesUsed: z.number().int().min(0).max(FALLBACK_APPROVAL_LIMITS.maxRetries),
    revoked: z.boolean(),
    revokedAt: z.iso.datetime({ offset: true }).optional(),
    revokedReason: z.enum(FALLBACK_REVOCATION_REASONS).optional(),
    allowWorkerStart: z.literal(false),
    version: z.number().int().min(1),
  })
  .strict()
  .refine((g) => {
    const start = Date.parse(g.approvedAt);
    const end = Date.parse(g.expiresAt);
    const revokedOk = g.revoked
      ? g.revokedAt !== undefined && g.revokedReason !== undefined
      : g.revokedAt === undefined && g.revokedReason === undefined;
    return (
      revokedOk &&
      Number.isFinite(start) &&
      Number.isFinite(end) &&
      end > start &&
      end - start <= FALLBACK_APPROVAL_LIMITS.ttlMs
    );
  }, 'Stored grant timestamps or revocation fields are invalid');

const normalizeRoute = (r: FallbackRoute): FallbackRoute =>
  Object.freeze({
    platform: r.platform,
    ...(r.model !== undefined ? { model: r.model } : {}),
    ...(r.effort !== undefined ? { effort: r.effort } : {}),
  });

const cloneGrant = (g: FallbackApprovalGrant): FallbackApprovalGrant =>
  Object.freeze({
    ...g,
    routes: Object.freeze(g.routes.map(normalizeRoute)),
    ...(g.revokedAt !== undefined ? { revokedAt: g.revokedAt } : {}),
    ...(g.revokedReason !== undefined ? { revokedReason: g.revokedReason } : {}),
    allowWorkerStart: false,
  });

function validClockDate(now: () => Date): Date {
  const date = now();
  if (!(date instanceof Date) || !Number.isFinite(date.getTime())) {
    throw new Error('Clock returned an invalid Date');
  }
  return date;
}

function digestsEqual(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  return a.length === b.length && timingSafeEqual(a, b);
}

const refuse = (
  reason: FallbackRefusalReason,
  grantCanceled: boolean,
  grant?: FallbackApprovalGrant,
): FallbackVerificationResult => ({
  allowed: false,
  reason,
  grantCanceled,
  workerStartAllowed: false,
  ...(grant !== undefined ? { grant: cloneGrant(grant) } : {}),
});

function cancelGrant(
  store: FallbackGrantStore,
  grant: FallbackApprovalGrant,
  nowIso: string,
  reason: FallbackRevocationReason,
): FallbackApprovalGrant | undefined {
  const next = cloneGrant({
    ...grant,
    revoked: true,
    revokedAt: nowIso,
    revokedReason: reason,
    version: grant.version + 1,
  });
  return store.compareAndSwap(grant.id, grant.version, next) ? next : undefined;
}

/** Computes the lowercase SHA-256 hex digest of the exact UTF-8 brief string. */
export const hashFallbackBrief = (brief: string): string =>
  createHash('sha256').update(brief, 'utf8').digest('hex');

/** Reference in-memory grant store returning frozen snapshot copies. */
export class InMemoryFallbackGrantStore implements FallbackGrantStore {
  private readonly grants = new Map<string, FallbackApprovalGrant>();

  get(grantId: string): FallbackApprovalGrant | undefined {
    const grant = this.grants.get(grantId);
    return grant ? cloneGrant(grant) : undefined;
  }

  save(grant: FallbackApprovalGrant): void {
    if (this.grants.has(grant.id)) {
      throw new Error(`Fallback approval grant already exists: ${grant.id}`);
    }
    this.grants.set(grant.id, cloneGrant(grant));
  }

  compareAndSwap(grantId: string, expectedVersion: number, next: FallbackApprovalGrant): boolean {
    const current = this.grants.get(grantId);
    if (!current || current.version !== expectedVersion || next.id !== grantId) return false;
    this.grants.set(grantId, cloneGrant(next));
    return true;
  }
}

/** Issues a new grant bound to the exact brief digest, project, 1..4 unique routes, and <= 8 h TTL. */
export function issueFallbackGrant(
  input: IssueFallbackGrantInput,
  deps: IssueFallbackGrantDeps,
): FallbackApprovalGrant {
  const parsed = IssueInputSchema.parse(input);
  const now = validClockDate(deps.now ?? (() => new Date()));
  const id = (deps.idGenerator ?? (() => `fag_${randomBytes(8).toString('hex')}`))();
  if (!GRANT_ID_PATTERN.test(id)) {
    throw new Error('Generated fallback grant ID does not match the allowed format');
  }
  const ttlMs = parsed.ttlMs ?? FALLBACK_APPROVAL_LIMITS.ttlMs;
  const grant = cloneGrant({
    id,
    briefSha256: hashFallbackBrief(parsed.brief),
    project: parsed.project,
    routes: parsed.routes,
    approvedBy: parsed.approvedBy,
    approvedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + ttlMs).toISOString(),
    claimsUsed: 0,
    retriesUsed: 0,
    revoked: false,
    allowWorkerStart: false,
    version: 1,
  });
  deps.store.save(grant);
  return grant;
}

/** Manually revokes an existing valid grant (idempotent once revoked). */
export function revokeFallbackGrant(
  grantId: string,
  deps: VerifyFallbackGrantDeps,
): FallbackApprovalGrant | undefined {
  if (!GRANT_ID_PATTERN.test(grantId)) return undefined;
  const stored = deps.store.get(grantId);
  if (!stored) return undefined;
  const parsed = StoredGrantSchema.safeParse(stored);
  if (!parsed.success) return undefined;
  if (parsed.data.revoked) return cloneGrant(parsed.data);
  const nowIso = validClockDate(deps.now ?? (() => new Date())).toISOString();
  return cancelGrant(deps.store, parsed.data, nowIso, 'manual');
}

/**
 * Verifies a fallback grant fail-closed: brief/project edits revoke it at once,
 * unlisted routes and `start_worker` intents are refused, expiry (>= 8 h) and
 * exceeding 1 claim + 1 retry are refused. `retry` is independent of
 * `claimsUsed` so Part 2 can consume it for either a pre-claim timeout re-route
 * or a retry after a failed claim. `workerStartAllowed` is always false.
 */
export function verifyAndConsumeFallbackGrant(
  input: VerifyFallbackGrantInput,
  deps: VerifyFallbackGrantDeps,
): FallbackVerificationResult {
  if (
    !GRANT_ID_PATTERN.test(input.grantId) ||
    typeof input.brief !== 'string' ||
    typeof input.project !== 'string'
  ) {
    return refuse('invalid_request', false);
  }
  const stored = deps.store.get(input.grantId);
  if (!stored) return refuse('grant_not_found', false);

  const parsedGrant = StoredGrantSchema.safeParse(stored);
  if (!parsedGrant.success) return refuse('invalid_grant', false);
  const grant = parsedGrant.data;
  if (grant.revoked) return refuse('grant_revoked', false, grant);

  const now = validClockDate(deps.now ?? (() => new Date()));
  const nowMs = now.getTime();
  const nowIso = now.toISOString();

  // Check brief and project integrity first so edits revoke immediately.
  if (!digestsEqual(hashFallbackBrief(input.brief), grant.briefSha256)) {
    const canceled = cancelGrant(deps.store, grant, nowIso, 'brief_changed');
    return canceled ? refuse('brief_changed', true, canceled) : refuse('conflict', false);
  }
  if (input.project !== grant.project) {
    const canceled = cancelGrant(deps.store, grant, nowIso, 'project_changed');
    return canceled ? refuse('project_changed', true, canceled) : refuse('conflict', false);
  }

  if (nowMs < Date.parse(grant.approvedAt)) return refuse('grant_not_yet_valid', false, grant);
  if (nowMs >= Date.parse(grant.expiresAt)) return refuse('grant_expired', false, grant);
  if (input.intent === 'start_worker') return refuse('worker_start_forbidden', false, grant);
  if (input.intent !== 'claim' && input.intent !== 'retry') {
    return refuse('invalid_request', false, grant);
  }

  const parsedRoute = FallbackRouteSchema.safeParse(input.route);
  if (!parsedRoute.success) return refuse('route_not_allowed', false, grant);
  const requestedKey = routeKey(parsedRoute.data);
  const matchedRouteIndex = grant.routes.findIndex((r) => routeKey(r) === requestedKey);
  const rawMatched = grant.routes[matchedRouteIndex];
  if (matchedRouteIndex === -1 || !rawMatched) return refuse('route_not_allowed', false, grant);

  if (input.intent === 'claim' && grant.claimsUsed >= FALLBACK_APPROVAL_LIMITS.maxClaims) {
    return refuse('claim_limit_exceeded', false, grant);
  }
  if (input.intent === 'retry' && grant.retriesUsed >= FALLBACK_APPROVAL_LIMITS.maxRetries) {
    return refuse('retry_limit_exceeded', false, grant);
  }

  const next = cloneGrant({
    ...grant,
    claimsUsed: input.intent === 'claim' ? grant.claimsUsed + 1 : grant.claimsUsed,
    retriesUsed: input.intent === 'retry' ? grant.retriesUsed + 1 : grant.retriesUsed,
    version: grant.version + 1,
  });
  if (!deps.store.compareAndSwap(grant.id, grant.version, next)) {
    return refuse('conflict', false);
  }
  return {
    allowed: true,
    workerStartAllowed: false,
    grant: next,
    matchedRoute: normalizeRoute(rawMatched),
    matchedRouteIndex,
  };
}

const isUnsafeCodePoint = (c: number) =>
  c <= 0x1f ||
  (c >= 0x7f && c <= 0x9f) ||
  (c >= 0x200b && c <= 0x200f) ||
  (c >= 0x202a && c <= 0x202e) ||
  (c >= 0x2060 && c <= 0x206f) ||
  c === 0xfeff;

function slicePrefixByUnits(text: string, maxUnits: number): string {
  let used = 0;
  let out = '';
  for (const ch of text) {
    if (used + ch.length > maxUnits) break;
    out += ch;
    used += ch.length;
  }
  return out;
}

function sanitizePreviewField(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let cleaned = '';
  for (const ch of raw) {
    const code = ch.codePointAt(0);
    if (code !== undefined) cleaned += isUnsafeCodePoint(code) ? ' ' : ch;
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  const bounded =
    collapsed.length > FALLBACK_APPROVAL_LIMITS.maxFieldChars
      ? `${slicePrefixByUnits(collapsed, FALLBACK_APPROVAL_LIMITS.maxFieldChars - 1)}${ELLIPSIS}`
      : collapsed;
  return escapeSlackText(bounded);
}

function truncateSummary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return ELLIPSIS.slice(0, maxChars);
  let slice = slicePrefixByUnits(text, maxChars - 1);
  // Avoid cutting inside an HTML entity produced by escapeSlackText (`&lt;`, `&gt;`, `&amp;`).
  const amp = slice.lastIndexOf('&');
  if (amp !== -1 && slice.indexOf(';', amp) === -1) slice = slice.slice(0, amp);
  return `${slice}${ELLIPSIS}`;
}

/** Formats an ordered route allowlist for Slack DM previews (sanitized, bounded). */
export function formatFallbackRoutesSummary(
  routes: readonly FallbackRoute[],
  maxChars: number = FALLBACK_APPROVAL_LIMITS.maxSummaryChars,
): string {
  const effectiveMax = Number.isFinite(maxChars)
    ? Math.max(1, Math.min(Math.floor(maxChars), FALLBACK_APPROVAL_LIMITS.maxSummaryChars))
    : FALLBACK_APPROVAL_LIMITS.maxSummaryChars;
  if (!Array.isArray(routes) || routes.length === 0) return truncateSummary('(none)', effectiveMax);
  const visible = routes.slice(0, FALLBACK_APPROVAL_LIMITS.maxRoutes).map((route, index) => {
    const platform = sanitizePreviewField(route.platform) || 'unknown';
    const model = sanitizePreviewField(route.model);
    const effort = sanitizePreviewField(route.effort);
    const detail =
      model && effort ? `${model}, ${effort}` : model || (effort ? `effort: ${effort}` : 'default');
    return `${index + 1}. ${platform} (${detail})`;
  });
  const overflow = routes.length - FALLBACK_APPROVAL_LIMITS.maxRoutes;
  const suffix = overflow > 0 ? ` (+${overflow} more)` : '';
  const body = visible.join(' → ');
  if (body.length + suffix.length <= effectiveMax) return `${body}${suffix}`;
  if (!suffix || effectiveMax <= suffix.length)
    return truncateSummary(`${body}${suffix}`, effectiveMax);
  return `${truncateSummary(body, effectiveMax - suffix.length)}${suffix}`;
}
