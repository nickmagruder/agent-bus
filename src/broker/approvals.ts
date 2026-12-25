import { randomBytes } from 'node:crypto';
import type { ApprovalOutcome } from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';
import { classifyApproval } from './approval-tier.ts';
import { sessionStyle } from './session-style.ts';
import { errorMessage, type Logger } from './log.ts';
import type { MessageEditor } from './questions.ts';
import { APPROVAL, movedOnLine, urgentText, type HookInput } from './service.ts';
import {
  DM_TARGET,
  type ApprovalRecord,
  type ApprovalState,
  type HeldPingRecord,
  type SessionRecord,
  type Store,
} from './store.ts';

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

/** The approval DM's buttons; the block ID is the approval ID. */
export const APPROVAL_ACTION = /^agentbus_approval_(approve|deny)$/;

export type ApprovalClickOutcome =
  'approved' | 'denied' | 'not_you' | 'closed' | 'not_approvable' | 'no_hook' | 'unknown';

/** The ephemeral reply to a click that didn't decide; a decision shows on the DM instead. */
export const APPROVAL_REPLIES: Partial<Record<ApprovalClickOutcome, string>> = {
  closed: 'Too late: this prompt was already answered or expired.',
  not_approvable: 'This one can only be approved in the app.',
  no_hook: 'The app stopped waiting: if it still asks, answer there.',
  unknown: 'This approval no longer exists.',
};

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
   * A hook's `/approval` round: `wait`, but only on an approval of the
   * caller's own app session. Any other is `unknown`, so one session can't
   * hold another's approval open (and keep a click deciding) with the
   * platform's shared token.
   */
  waitForHook(
    id: string,
    platform: Platform,
    appSessionId: string,
    signal: AbortSignal,
  ): Promise<ApprovalOutcome> {
    const session = this.store.findByAppSession(platform, appSessionId);
    const approval = this.store.getApproval(id);
    if (!session || approval?.sessionId !== session.id) return Promise.resolve('unknown');
    return this.wait(id, platform, signal);
  }

  /**
   * My Approve or Deny click on an approval DM (A4, A5, A10). Checks, in
   * order: only my clicks count (others are audited, and learn nothing about
   * the approval); it must exist and still be waiting; past its deadline it
   * expires now rather than wait for the tick; Approve needs the approvable
   * tier; and a hook must still be listening, or the answer could never
   * reach the app, so it expires as `no_hook`. Only then does it decide.
   */
  decideByButton(id: string, choice: 'approve' | 'deny', userId: string): ApprovalClickOutcome {
    if (userId !== this.slack.humanUserId) {
      const approval = this.store.getApproval(id);
      this.store.appendEvent({
        kind: 'approval.refused',
        platform: approval?.platform ?? null,
        sessionId: approval?.sessionId ?? null,
        // Both come from the clicker's payload: audit cut strings, never text.
        data: { reason: 'not_human', user: userId.slice(0, 40), approvalId: id.slice(0, 20) },
      });
      return 'not_you';
    }
    const approval = this.store.getApproval(id);
    if (!approval) return 'unknown';
    if (approval.state !== 'waiting') return 'closed';
    if (Date.parse(approval.deadlineAt) <= this.clock().getTime()) {
      this.close(id, 'expired', 'deadline');
      return 'closed';
    }
    if (choice === 'approve' && approval.tier !== 'approvable') return 'not_approvable';
    if (!this.isListening(id)) {
      this.close(id, 'expired', 'no_hook');
      return 'no_hook';
    }
    const state = choice === 'approve' ? 'approved' : 'denied';
    return this.close(id, state, 'button') ? state : 'closed';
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

  /**
   * Closes an approval once, audited; false if it was already closed. Wakes
   * its waiters after. My Approve or Deny is audited as an answer sent, not as
   * what happened: the app ignores it if I had already answered there (#181).
   */
  close(id: string, state: Exclude<ApprovalState, 'waiting'>, reason: string): boolean {
    const answer = sentAnswer(state);
    const closed = this.store.transaction(() => {
      if (!this.store.closeApproval(id, state, reason)) return undefined;
      const approval = this.store.getApproval(id);
      this.store.appendEvent({
        kind: answer ? 'approval.answer_sent' : `approval.${state}`,
        platform: approval?.platform ?? null,
        sessionId: approval?.sessionId ?? null,
        data: { approvalId: id, reason, ...(answer ? { answer } : {}) },
      });
      return approval;
    });
    if (!closed) return false;
    queueMicrotask(() => {
      this.recheck(id);
    });
    return true;
  }

  /**
   * Posts the approval DM for a held prompt whose grace is over, in place of
   * the plain one. Counts toward the session's caps like any urgent post
   * (`allowed` is false once they're reached: the approval then closes
   * `rate_limited` and no DM goes out), but isn't throttled: A8 bounds it to
   * one waiting approval per session. Call inside the transaction that
   * closes the held ping, and kick the post queue only after it commits.
   */
  post(
    approval: ApprovalRecord,
    ping: HeldPingRecord,
    session: SessionRecord,
    allowed: boolean,
  ): 'sent' | 'rate_limited' {
    if (!allowed) {
      this.close(approval.id, 'cancelled', 'rate_limited');
      return 'rate_limited';
    }
    const message = approvalMessage(session, approval, ping.text);
    this.store.transaction(() => {
      this.store.touchSession(session.id);
      this.store.appendEvent({
        kind: 'notify',
        platform: session.platform,
        sessionId: session.id,
        data: {
          urgency: 'urgent',
          route: 'dm',
          source: 'hook',
          hook: 'permission',
          approvalId: approval.id,
        },
      });
      const post = this.store.enqueue({
        target: DM_TARGET,
        sessionId: session.id,
        text: message.text,
        blocks: message.blocks,
        ...sessionStyle(this.store, session),
      });
      this.store.setApprovalPost(approval.id, post.id);
    });
    return 'sent';
  }

  /** Cancels a session's waiting approvals: it moved on (`reason` says how). */
  cancelForSession(
    sessionId: string,
    reason: string,
    matchesPing?: (pingId: number) => boolean,
  ): void {
    const waiting = this.store
      .waitingApprovals(sessionId)
      .filter((approval) => !matchesPing || matchesPing(approval.heldPingId));
    if (waiting.length === 0) return;
    this.store.transaction(() => {
      for (const approval of waiting) this.close(approval.id, 'cancelled', reason);
    });
  }

  /**
   * Expires waiting approvals past their deadline, and those whose hook asked
   * and then stopped (the app ended it): no click could reach the app, so the
   * buttons go now (#369).
   */
  tick(): void {
    this.expireEach(this.store.overdueApprovals(this.clock()), 'deadline');
    const abandoned = this.store
      .waitingApprovals()
      .filter(({ id }) => this.lastRoundEnd.has(id) && !this.isListening(id));
    this.expireEach(abandoned, 'no_hook');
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

  /**
   * After a close commits (or rolls back): wakes the waiters, and once the
   * approval is closed, forgets its last round and shows the outcome on its
   * DM. Runs from a microtask, so it must not throw.
   */
  private recheck(id: string): void {
    try {
      for (const callback of [...(this.waiters.get(id) ?? [])]) callback();
      const approval = this.store.getApproval(id);
      if (approval?.state === 'waiting') return;
      // Whether a hook is listening no longer matters once it's closed.
      this.lastRoundEnd.delete(id);
      if (approval) this.refreshMessage(approval);
    } catch (error) {
      this.log?.('error', 'approval recheck failed', {
        approvalId: id,
        error: errorMessage(error),
      });
    }
  }

  /** Shows the approval's state on its DM: rewrites it while queued, else edits it in Slack. */
  private refreshMessage(approval: ApprovalRecord): void {
    if (approval.postId === null) return;
    const session = this.store.getSession(approval.sessionId);
    const ping = this.store.heldPing(approval.heldPingId);
    if (!session || !ping) return;
    const message = approvalMessage(session, approval, ping.text);
    if (this.store.updateQueuedPost(approval.postId, message.text, message.blocks)) return;
    const post = this.store.getPost(approval.postId);
    if (post?.state === 'sent' && post.slackChannelId && post.slackTs) {
      this.slack.editor?.update(post.slackChannelId, post.slackTs, message.text, message.blocks);
    }
  }
}

const BUTTONS = {
  approve: { action_id: 'agentbus_approval_approve', text: 'Approve', style: 'primary' },
  deny: { action_id: 'agentbus_approval_deny', text: 'Deny', style: 'danger' },
} as const;

/** The approval DM's last line while it waits, by tier (A1). */
const WAITING_LINE = {
  approvable: 'Answer here or in the app.',
  deny_only: 'Approve in the app; you can deny here.',
} as const;

/** The button behind a state that I decided in Slack; undefined for any other close. */
function sentAnswer(state: ApprovalState): 'approve' | 'deny' | undefined {
  if (state === 'approved') return 'approve';
  return state === 'denied' ? 'deny' : undefined;
}

/**
 * What a closed approval's DM says happened. The broker can't see whether the
 * app used my answer, so a decision says only that it was sent (#181).
 */
function outcomeLine(approval: ApprovalRecord): string {
  switch (approval.state) {
    case 'approved':
      return ':outbox_tray: Approve sent to the app; if you already answered there, that answer wins';
    case 'denied':
      return ':outbox_tray: Deny sent to the app; if you already answered there, that answer wins';
    case 'expired':
      return approval.reason === 'no_hook'
        ? ':hourglass: The app stopped waiting: if it still asks, answer there'
        : ':hourglass: Expired: answer in the app';
    default:
      return approval.reason === 'superseded'
        ? ':arrows_counterclockwise: Replaced by a newer prompt'
        : movedOnLine(approval.reason ?? '');
  }
}

/**
 * The approval DM (Phase 4): the held prompt's text with Approve (approvable
 * tier only) and Deny buttons while it waits; once closed, the text and what
 * happened, without buttons. `pingText` is the held DM's escaped mrkdwn,
 * whose last line ("Answer in the app.") this replaces.
 */
export function approvalMessage(
  session: SessionRecord,
  approval: ApprovalRecord,
  pingText: string,
): { text: string; blocks: unknown[] } {
  const lines = pingText.split('\n');
  const body = lines.length > 1 ? lines.slice(0, -1).join('\n') : pingText;
  if (approval.state === 'waiting') {
    const text = urgentText(session, `${body}\n${WAITING_LINE[approval.tier]}`);
    const choices =
      approval.tier === 'approvable' ? (['approve', 'deny'] as const) : (['deny'] as const);
    return {
      text,
      blocks: [
        { type: 'section', text: { type: 'mrkdwn', text } },
        {
          type: 'actions',
          block_id: approval.id,
          elements: choices.map((choice) => ({
            type: 'button',
            action_id: BUTTONS[choice].action_id,
            text: { type: 'plain_text', text: BUTTONS[choice].text, emoji: false },
            style: BUTTONS[choice].style,
            value: choice,
          })),
        },
      ],
    };
  }
  const text = urgentText(session, body);
  const outcome = outcomeLine(approval);
  return {
    text: `${text}\n${outcome}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: outcome }] },
    ],
  };
}
