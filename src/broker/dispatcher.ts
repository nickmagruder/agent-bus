import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { DISPATCH_MODES, type DispatchMode } from '../shared/config.ts';
import { PLATFORMS, type Platform } from '../shared/platform.ts';
import { errorMessage, silentLogger, type Logger } from './log.ts';

/** Supported `AGENT_BUS_DISPATCH` modes. */
export { DISPATCH_MODES, type DispatchMode };

/** Timing and error thresholds for the dispatcher loop. */
export const DISPATCH_DEFAULTS = { tickMs: 30_000, maxConsecutiveErrors: 3 } as const;

const MAX_REASON_LENGTH = 240;
const INVALID_MODE_WARNING =
  'Invalid AGENT_BUS_DISPATCH value; falling back to "off". Expected "off", "shadow" or "on".';

const nonEmpty = z.string().refine((v) => v.trim().length > 0);
const platformSchema = z.enum(PLATFORMS);
const routeSchema = z.object({
  platform: platformSchema,
  model: z.string().optional(),
  effort: z.string().optional(),
  estimate: z.number().finite().optional(),
});
const itemSchema = z.object({
  id: nonEmpty.transform((v) => v.trim()),
  project: nonEmpty,
  priority: z.number().finite(),
  creatorPlatform: platformSchema.optional(),
  dependsOn: z.array(z.string()).optional(),
  routes: z.array(routeSchema).min(1),
});
const scoreResultSchema = z.object({
  ranked: z.array(
    z.object({
      platform: platformSchema,
      model: z.string().optional(),
      effort: z.string().optional(),
      score: z.number().finite().nullable().optional(),
      reason: z.string().optional(),
    }),
  ),
  skipped: z.array(
    z.object({ platform: platformSchema, reasonCode: nonEmpty, reason: z.string() }),
  ),
  earliestResetAt: z.string().nullable().optional(),
});

/**
 * Parses `AGENT_BUS_DISPATCH` fail-closed: unset, blank, `'off'` and any
 * unknown value return `'off'`. Omits the raw value from warnings.
 */
export function parseDispatchMode(
  envValue?: string,
  warn: (message: string) => void = (message) => console.warn(message),
): DispatchMode {
  if (envValue === undefined) return 'off';
  const normalized = envValue.trim().toLowerCase();
  if (normalized === '' || normalized === 'off') return 'off';
  if (normalized === 'shadow' || normalized === 'on') return normalized;
  warn(INVALID_MODE_WARNING);
  return 'off';
}

export type QueuedWorkItem = z.infer<typeof itemSchema>;
export type RouteScoreResult = z.infer<typeof scoreResultSchema>;
export type SkippedRouteDecision = RouteScoreResult['skipped'][number];

export interface WorkQueueReader {
  listEligible(now: Date): readonly QueuedWorkItem[] | Promise<readonly QueuedWorkItem[]>;
}

export interface RouteScorer {
  score(
    item: QueuedWorkItem,
    context: { readonly now: Date },
  ): RouteScoreResult | Promise<RouteScoreResult>;
}

/** `hold_own_platform` (`own_platform`) is only read back from decisions made before #455. */
export type ShadowDecisionOutcome = 'would_dispatch' | 'wait' | 'hold_own_platform' | 'error';
export type ShadowDecisionReasonCode =
  | 'route_selected'
  | 'own_platform'
  | 'no_eligible_route'
  | 'malformed_item'
  | 'evaluation_error'
  | 'internal_error';

export interface ShadowDecision {
  readonly id: string;
  readonly itemId: string;
  readonly mode: 'shadow' | 'on';
  readonly outcome: ShadowDecisionOutcome;
  readonly chosenPlatform: Platform | null;
  readonly chosenModel: string | null;
  readonly chosenEffort: string | null;
  readonly fallbackOrder: readonly Platform[];
  readonly skipped: readonly SkippedRouteDecision[];
  readonly reasonCode: ShadowDecisionReasonCode;
  readonly reason: string;
  readonly earliestResetAt: string | null;
  readonly consecutiveErrors: number;
  readonly decidedAt: string;
}

export interface ShadowDecisionStore {
  record(decision: ShadowDecision): void | Promise<void>;
  listAll(): readonly ShadowDecision[];
  listForItem(itemId: string): readonly ShadowDecision[];
  latestForItem(itemId: string): ShadowDecision | undefined;
}

export interface DispatchTickResult {
  readonly ran: boolean;
  readonly mode: DispatchMode;
  readonly evaluated: number;
  readonly recorded: number;
  readonly errors: number;
  readonly skippedOverlap: boolean;
}

interface DispatcherOptions {
  mode: DispatchMode;
  queue: WorkQueueReader;
  scorer: RouteScorer;
  store: ShadowDecisionStore;
  /** Makes a recorded choice a task (#409). Called in `on` mode only. */
  dispatch?: ((decision: ShadowDecision) => void) | undefined;
  tickMs?: number;
  maxConsecutiveErrors?: number;
  now?: () => Date;
  log?: Logger;
}

function sanitizeText(raw: string): string {
  let cleaned = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    cleaned += code < 32 || code === 127 ? ' ' : raw[i];
  }
  const collapsed = cleaned.replace(/\s+/g, ' ').trim();
  return collapsed.length <= MAX_REASON_LENGTH
    ? collapsed
    : `${collapsed.slice(0, MAX_REASON_LENGTH - 3)}...`;
}

const freezeDecision = (decision: ShadowDecision): ShadowDecision =>
  Object.freeze({
    ...decision,
    fallbackOrder: Object.freeze([...decision.fallbackOrder]),
    skipped: Object.freeze(decision.skipped.map((entry) => Object.freeze({ ...entry }))),
  });

const makeDecision = (
  itemId: string,
  tickNow: Date,
  fields: Pick<ShadowDecision, 'outcome' | 'reasonCode' | 'reason'> &
    Partial<Omit<ShadowDecision, 'id' | 'itemId' | 'mode' | 'decidedAt'>>,
): ShadowDecision => ({
  id: randomUUID(),
  itemId,
  mode: 'shadow',
  chosenPlatform: fields.chosenPlatform ?? null,
  chosenModel: fields.chosenModel ?? null,
  chosenEffort: fields.chosenEffort ?? null,
  fallbackOrder: fields.fallbackOrder ?? [],
  skipped: fields.skipped ?? [],
  outcome: fields.outcome,
  reasonCode: fields.reasonCode,
  reason: sanitizeText(fields.reason),
  earliestResetAt: fields.earliestResetAt ?? null,
  consecutiveErrors: fields.consecutiveErrors ?? 0,
  decidedAt: tickNow.toISOString(),
});

function buildFallbackOrder(chosen: Platform, ranked: RouteScoreResult['ranked']): Platform[] {
  const seen = new Set<Platform>([chosen]);
  const fallbacks: Platform[] = [];
  for (const candidate of ranked) {
    if (!seen.has(candidate.platform)) {
      seen.add(candidate.platform);
      fallbacks.push(candidate.platform);
    }
  }
  return fallbacks;
}

/** Reference in-memory decision store for tests and standalone shadow runs. */
export class InMemoryShadowDecisionStore implements ShadowDecisionStore {
  private readonly decisions: ShadowDecision[] = [];

  record(decision: ShadowDecision): void {
    this.decisions.push(freezeDecision(decision));
  }

  listAll(): readonly ShadowDecision[] {
    return Object.freeze(this.decisions.map(freezeDecision));
  }

  listForItem(itemId: string): readonly ShadowDecision[] {
    return Object.freeze(this.decisions.filter((d) => d.itemId === itemId).map(freezeDecision));
  }

  latestForItem(itemId: string): ShadowDecision | undefined {
    const match = this.decisions.findLast((d) => d.itemId === itemId);
    return match ? freezeDecision(match) : undefined;
  }
}

/**
 * Standalone shadow-mode dispatcher loop (#408 Part 1). Reads eligible items,
 * scores routes, and records decisions without any capability to create tasks,
 * approve them, or start workers.
 */
export class Dispatcher {
  private readonly mode: DispatchMode;
  private readonly queue: WorkQueueReader;
  private readonly scorer: RouteScorer;
  private readonly store: ShadowDecisionStore;
  private readonly dispatch: DispatcherOptions['dispatch'];
  private readonly tickMs: number;
  private readonly maxConsecutiveErrors: number;
  private readonly now: () => Date;
  private readonly log: Logger;
  private readonly consecutiveErrors = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;
  private inFlight = false;
  private soon = false;
  private again = false;
  private stopped = false;

  constructor(options: DispatcherOptions) {
    const tickMs = options.tickMs ?? DISPATCH_DEFAULTS.tickMs;
    if (!Number.isFinite(tickMs) || tickMs <= 0) {
      throw new RangeError('Dispatcher tickMs must be a positive finite number.');
    }
    const maxConsecutiveErrors =
      options.maxConsecutiveErrors ?? DISPATCH_DEFAULTS.maxConsecutiveErrors;
    if (!Number.isInteger(maxConsecutiveErrors) || maxConsecutiveErrors <= 0) {
      throw new RangeError('Dispatcher maxConsecutiveErrors must be a positive integer.');
    }
    this.mode = options.mode;
    this.queue = options.queue;
    this.scorer = options.scorer;
    this.store = options.store;
    this.dispatch = options.dispatch;
    this.tickMs = tickMs;
    this.maxConsecutiveErrors = maxConsecutiveErrors;
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? silentLogger;
  }

  /** Runs an immediate tick followed by a repeating interval, unless `off`. */
  start(): void {
    if (this.mode === 'off' || this.timer !== undefined) return;
    this.stopped = false;
    this.safeTick();
    this.timer = setInterval(() => {
      this.safeTick();
    }, this.tickMs);
    this.timer.unref();
  }

  /**
   * An item, a task or the lock changed: ticks once the current call is done,
   * and once more after a tick that is still running. `on` mode only.
   */
  tickSoon(): void {
    if (this.mode !== 'on' || this.timer === undefined || this.soon) return;
    this.soon = true;
    setImmediate(() => {
      this.soon = false;
      if (this.inFlight) this.again = true;
      else this.safeTick();
    });
  }

  private safeTick(): void {
    this.tickOnce().catch((error: unknown) => {
      this.log('error', 'dispatcher tick failed', { error: sanitizeText(errorMessage(error)) });
    });
  }

  /** Stops the interval and halts remaining work in any active tick. */
  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  listDecisions(): readonly ShadowDecision[] {
    return this.store.listAll();
  }

  latestDecision(itemId: string): ShadowDecision | undefined {
    return this.store.latestForItem(itemId);
  }

  /** Evaluates eligible items once without overlapping a prior running tick. */
  async tickOnce(): Promise<DispatchTickResult> {
    if (this.mode === 'off' || this.stopped) return this.result(false, 0, 0, 0, false);
    if (this.inFlight) {
      this.log('debug', 'dispatcher tick skipped; previous tick still running');
      return this.result(false, 0, 0, 0, true);
    }

    this.inFlight = true;
    let evaluated = 0;
    let recorded = 0;
    let errors = 0;
    try {
      const tickNow = this.now();
      let items: readonly unknown[];
      try {
        const fetched = await this.queue.listEligible(tickNow);
        if (!Array.isArray(fetched)) throw new Error('Work queue returned a non-array list.');
        items = fetched;
      } catch (error) {
        this.log('error', 'dispatcher queue read failed', {
          error: sanitizeText(errorMessage(error)),
        });
        return this.result(true, 0, 0, 1, false);
      }

      const seenIds = new Set<string>();
      for (const rawItem of items) {
        if (this.stopped) break;
        const outcome = await this.evaluateItem(rawItem, tickNow, seenIds);
        if (outcome === 'stopped') break;
        evaluated += 1;
        if (outcome.recorded) recorded += 1;
        if (outcome.error) errors += 1;
      }
      if (!this.stopped) {
        for (const id of this.consecutiveErrors.keys()) {
          if (!seenIds.has(id)) this.consecutiveErrors.delete(id);
        }
      }
      return this.result(true, evaluated, recorded, errors, false);
    } finally {
      this.inFlight = false;
      if (this.again) {
        this.again = false;
        this.tickSoon();
      }
    }
  }

  private result(
    ran: boolean,
    evaluated: number,
    recorded: number,
    errors: number,
    skippedOverlap: boolean,
  ): DispatchTickResult {
    return { ran, mode: this.mode, evaluated, recorded, errors, skippedOverlap };
  }

  private async evaluateItem(
    rawItem: unknown,
    tickNow: Date,
    seenIds: Set<string>,
  ): Promise<'stopped' | { recorded: boolean; error: boolean }> {
    const parsedItem = itemSchema.safeParse(rawItem);
    if (!parsedItem.success) {
      const rawId =
        typeof rawItem === 'object' && rawItem !== null && 'id' in rawItem
          ? nonEmpty.safeParse((rawItem as { id: unknown }).id)
          : null;
      const itemId = rawId?.success ? rawId.data.trim() : 'unknown';
      const hasId = Boolean(rawId?.success);
      if (hasId) seenIds.add(itemId);
      const count = hasId ? this.bumpError(itemId) : 1;
      const reasonCode: ShadowDecisionReasonCode =
        count >= this.maxConsecutiveErrors ? 'internal_error' : 'malformed_item';
      const detail = parsedItem.error.issues[0]?.path.join('.') || 'item';
      this.log('warn', 'dispatcher skipped malformed item', {
        itemId,
        reasonCode,
        consecutiveErrors: count,
      });
      const decision = makeDecision(itemId, tickNow, {
        outcome: 'error',
        reasonCode,
        reason: `Queued item failed validation at ${detail}.`,
        consecutiveErrors: count,
      });
      return { recorded: await this.tryRecord(decision), error: true };
    }

    const item = parsedItem.data;
    seenIds.add(item.id);
    try {
      const rawScore = await this.scorer.score(item, { now: tickNow });
      if (this.stopped) return 'stopped';
      const parsedScore = scoreResultSchema.safeParse(rawScore);
      if (!parsedScore.success) {
        const field = parsedScore.error.issues[0]?.path.join('.') || 'result';
        throw new Error(`Route scorer returned invalid ${field}.`);
      }
      const decision = this.buildDecision(item, parsedScore.data, tickNow);
      const recorded = await this.tryRecord(decision);
      if (recorded && this.mode === 'on' && decision.outcome === 'would_dispatch') {
        // Stopping or Break during the write above is caught here or by `dispatch`.
        if (this.stopped) return 'stopped';
        this.dispatch?.(decision);
      }
      this.consecutiveErrors.delete(item.id);
      return { recorded, error: !recorded };
    } catch (error) {
      if (this.stopped) return 'stopped';
      const count = this.bumpError(item.id);
      const reasonCode: ShadowDecisionReasonCode =
        count >= this.maxConsecutiveErrors ? 'internal_error' : 'evaluation_error';
      const reason = sanitizeText(errorMessage(error));
      this.log('error', 'dispatcher failed to evaluate item', {
        itemId: item.id,
        reasonCode,
        consecutiveErrors: count,
        error: reason,
      });
      const decision = makeDecision(item.id, tickNow, {
        outcome: 'error',
        reasonCode,
        reason,
        consecutiveErrors: count,
      });
      return { recorded: await this.tryRecord(decision), error: true };
    }
  }

  private buildDecision(
    item: QueuedWorkItem,
    scored: RouteScoreResult,
    tickNow: Date,
  ): ShadowDecision {
    const skipped = scored.skipped.map((entry) => ({
      ...entry,
      reason: sanitizeText(entry.reason),
    }));
    const earliestResetAt = scored.earliestResetAt ?? null;
    const top = scored.ranked[0];
    if (!top) {
      const resetNote = earliestResetAt ? ` Earliest reset: ${earliestResetAt}.` : '';
      return makeDecision(item.id, tickNow, {
        outcome: 'wait',
        skipped,
        reasonCode: 'no_eligible_route',
        reason: `No eligible route (${skipped.length} route(s) skipped).${resetNote}`,
        earliestResetAt,
      });
    }

    const chosen = {
      chosenPlatform: top.platform,
      chosenModel: top.model ?? null,
      chosenEffort: top.effort ?? null,
      fallbackOrder: buildFallbackOrder(top.platform, scored.ranked),
      skipped,
      earliestResetAt,
    };
    const scoreNote = top.score !== undefined && top.score !== null ? ` (score ${top.score})` : '';
    return makeDecision(item.id, tickNow, {
      ...chosen,
      outcome: 'would_dispatch',
      reasonCode: 'route_selected',
      reason: top.reason ?? `Selected ${top.platform}${scoreNote}.`,
    });
  }

  private bumpError(itemId: string): number {
    const next = (this.consecutiveErrors.get(itemId) ?? 0) + 1;
    this.consecutiveErrors.set(itemId, next);
    return next;
  }

  private async tryRecord(decision: ShadowDecision): Promise<boolean> {
    try {
      await this.store.record(this.mode === 'on' ? { ...decision, mode: 'on' } : decision);
      return true;
    } catch (error) {
      this.log('error', 'dispatcher failed to record decision', {
        itemId: decision.itemId,
        reasonCode: decision.reasonCode,
        error: sanitizeText(errorMessage(error)),
      });
      return false;
    }
  }
}
