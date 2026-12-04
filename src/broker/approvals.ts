import { randomBytes } from 'node:crypto';
import type { ApprovalOutcome } from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';
import { classifyApproval } from './approval-tier.ts';
import { errorMessage, type Logger } from './log.ts';
import type { MessageEditor } from './questions.ts';
import { APPROVAL, type HookInput } from './service.ts';
import type { ApprovalRecord, ApprovalState, SessionRecord, Store } from './store.ts';

/**
 * Phase 4 timing (A3, A10). An approval waits the 60 s grace (APPROVAL) plus
 * `afterGraceMs` for my answer. The hook asks in rounds of at most `roundMs`,
 * and counts as listening for `liveMs` after a round ends, so a click only
 * decides while a hook is still there to hand the answer to the app.
 */
export const APPROVAL_WAIT = {
  afterGraceMs: 10 * 60_000,
  roundMs: 50_000,
  liveMs: 15_000,
  tickMs: 10_000,
} as const;

export function newApprovalId(): string {
  return `ap-${randomBytes(6).toString('hex')}`;
}

/**
 * Approvals for held permission prompts: opened beside the held DM, closed
 * once (my click, the session moving on, the deadline or a restart), and
 * waited on by the hook in rounds.
 *
 * A close never hands an outcome to a waiter directly: it schedules a wake,
 * and the woken waiter re-reads the stored state. So a close inside a
 * transaction that rolls back can't give a hook an answer the database
 * doesn't have.
 */
export class Approvals {
  private readonly store: Store;
  private readonly clock: () => Date;
  private readonly enabled: ReadonlySet<Platform>;
  private readonly log: Logger | undefined;
  /** For the Slack side (Task 4): the post queue, who may click, and message edits. */
  readonly slack: { queue: { kick(): void }; humanUserId: string; editor?: MessageEditor };

  /** Recheck callbacks of the open rounds, per approval. */
  private readonly waiters = new Map<string, Set<() => void>>();
  /** Every open round's finish, so stop() can end them. */
  private readonly rounds = new Set<(outcome: ApprovalOutcome) => void>();
  /** When each approval's last round ended (clock ms), for isListening. */
  private readonly lastRoundEnd = new Map<string, number>();
  private timer: NodeJS.Timeout | undefined;

  constructor(options: {
    store: Store;
    clock: () => Date;
    enabled: ReadonlySet<Platform>;
    queue: { kick(): void };
    humanUserId: string;
    editor?: MessageEditor;
    log?: Logger;
  }) {
    this.store = options.store;
    this.clock = options.clock;
    this.enabled = options.enabled;
    this.log = options.log;
    this.slack = {
      queue: options.queue,
      humanUserId: options.humanUserId,
      ...(options.editor ? { editor: options.editor } : {}),
    };
  }

  /**
   * Opens an approval for a held permission prompt, closing the session's
   * other waiting ones first (A8: a new prompt means the last was answered).
   * Undefined when the session's platform isn't enabled.
   */
  open(session: SessionRecord, input: HookInput, heldPingId: number): ApprovalRecord | undefined {
    if (!this.enabled.has(session.platform)) return undefined;
    return this.store.transaction(() => {
      for (const waiting of this.store.waitingApprovals(session.id)) {
        this.close(waiting.id, 'cancelled', 'superseded');
      }
      const tier = classifyApproval(session.platform, input);
      const record = this.store.createApproval({
        id: newApprovalId(),
        sessionId: session.id,
        platform: session.platform,
        heldPingId,
        tier,
        deadlineAt: new Date(
          this.clock().getTime() + APPROVAL.graceMs + APPROVAL_WAIT.afterGraceMs,
        ),
      });
      this.store.appendEvent({
        kind: 'approval.opened',
        platform: session.platform,
        sessionId: session.id,
        data: { approvalId: record.id, pingId: heldPingId, tier },
      });
      return record;
    });
  }

  /**
   * One round of a hook's wait: the closed state at once when closed;
   * otherwise up to `roundMs`, then `waiting` (ask again). `unknown` for a
   * missing ID or another platform's. An aborted signal ends the round as
   * `waiting` and closes nothing.
   */
  wait(id: string, platform: Platform, signal: AbortSignal): Promise<ApprovalOutcome> {
    const approval = this.store.getApproval(id);
    if (!approval || approval.platform !== platform) return Promise.resolve('unknown');
    if (approval.state !== 'waiting') return Promise.resolve(approval.state);
    if (signal.aborted) {
      this.lastRoundEnd.set(id, this.clock().getTime());
      return Promise.resolve('waiting');
    }
    return new Promise((resolve) => {
      const callbacks = this.waiters.get(id) ?? new Set<() => void>();
      this.waiters.set(id, callbacks);
      let done = false;
      const finish = (outcome: ApprovalOutcome): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        callbacks.delete(recheck);
        if (callbacks.size === 0 && this.waiters.get(id) === callbacks) this.waiters.delete(id);
        this.rounds.delete(finish);
        this.lastRoundEnd.set(id, this.clock().getTime());
        resolve(outcome);
      };
      const recheck = (): void => {
        const current = this.store.getApproval(id);
        if (!current) finish('unknown');
        else if (current.state !== 'waiting') finish(current.state);
      };
      const onAbort = (): void => {
        finish('waiting');
      };
      const timer = setTimeout(() => {
        finish('waiting');
      }, APPROVAL_WAIT.roundMs);
      signal.addEventListener('abort', onAbort, { once: true });
      callbacks.add(recheck);
      this.rounds.add(finish);
    });
  }

  /**
   * Whether a hook is waiting on this approval: a round is open, or one ended
   * under `liveMs` ago. False once the approval is closed and its waiters woken.
   */
  isListening(id: string): boolean {
    if ((this.waiters.get(id)?.size ?? 0) > 0) return true;
    const ended = this.lastRoundEnd.get(id);
    return ended !== undefined && this.clock().getTime() - ended < APPROVAL_WAIT.liveMs;
  }

  /** Closes an approval once, audited; false if it was already closed. Wakes its waiters after. */
  close(id: string, state: Exclude<ApprovalState, 'waiting'>, reason: string): boolean {
    const closed = this.store.transaction(() => {
      if (!this.store.closeApproval(id, state, reason)) return undefined;
      const approval = this.store.getApproval(id);
      this.store.appendEvent({
        kind: `approval.${state}`,
        platform: approval?.platform ?? null,
        sessionId: approval?.sessionId ?? null,
        data: { approvalId: id, reason },
      });
      return approval;
    });
    if (!closed) return false;
    queueMicrotask(() => {
      this.recheck(id);
    });
    return true;
  }

  /** Cancels a session's waiting approvals: it moved on (`reason` says how). */
  cancelForSession(sessionId: string, reason: string): void {
    const waiting = this.store.waitingApprovals(sessionId);
    if (waiting.length === 0) return;
    this.store.transaction(() => {
      for (const approval of waiting) this.close(approval.id, 'cancelled', reason);
    });
  }

  /** Expires waiting approvals past their deadline. */
  tick(): void {
    this.expireEach(this.store.overdueApprovals(this.clock()), 'deadline');
  }

  /** At start: no hook from before the restart is still listening, so none can be answered. */
  expireWaitingAtStart(): void {
    this.expireEach(this.store.waitingApprovals(), 'broker_restart');
  }

  /** Expires each approval on its own, so one that fails to close leaves the rest unaffected. */
  private expireEach(approvals: readonly ApprovalRecord[], reason: string): void {
    for (const approval of approvals) {
      try {
        this.close(approval.id, 'expired', reason);
      } catch (error) {
        this.log?.('error', 'approval expiry failed', {
          approvalId: approval.id,
          reason,
          error: errorMessage(error),
        });
      }
    }
  }

  start(tickMs: number = APPROVAL_WAIT.tickMs): void {
    this.safeTick();
    this.timer = setInterval(() => {
      this.safeTick();
    }, tickMs);
    this.timer.unref();
  }

  /** Stops the tick and ends open rounds as `waiting`, closing nothing. */
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    for (const finish of [...this.rounds]) finish('waiting');
  }

  private safeTick(): void {
    try {
      this.tick();
    } catch (error) {
      this.log?.('error', 'approval tick failed', { error: errorMessage(error) });
    }
  }

  private recheck(id: string): void {
    for (const callback of [...(this.waiters.get(id) ?? [])]) callback();
    // Once closed, whether a hook is listening no longer matters: drop the round's end time.
    if (this.store.getApproval(id)?.state !== 'waiting') this.lastRoundEnd.delete(id);
  }
}
