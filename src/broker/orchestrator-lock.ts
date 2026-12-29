import { randomUUID } from 'node:crypto';
import { DM_TARGET, LEASE_IDLE_MS, type Store } from './store.ts';

const CLICK_MS = 10 * 60_000;
interface LockRow {
  holder: string | null;
  epoch: number;
  last_active_at: string | null;
  needs_click: number;
  candidate: string | null;
  request_id: string | null;
  requested_at: string | null;
}

/** The broker serializes decisions with BEGIN IMMEDIATE, including the Slack outbox write. */
export class OrchestratorLock {
  private readonly store: Store;
  private readonly queue: { kick(): void };
  private readonly now: () => Date;
  private changed: () => void = () => undefined;

  constructor(store: Store, queue: { kick(): void }, now: () => Date) {
    this.store = store;
    this.queue = queue;
    this.now = now;
  }

  /** Called after the lock is taken, released or broken (#409). */
  onChange(listener: () => void): void {
    this.changed = listener;
  }

  private row(): LockRow {
    return this.store.db
      .prepare('SELECT * FROM orchestrator_lock WHERE singleton = 1')
      .get() as unknown as LockRow;
  }

  private live(row: LockRow, at: number): boolean {
    return (
      row.holder !== null &&
      row.last_active_at !== null &&
      Date.parse(row.last_active_at) > at - LEASE_IDLE_MS
    );
  }

  current() {
    const row = this.row();
    return { holder: this.live(row, this.now().getTime()) ? row.holder : null, epoch: row.epoch };
  }

  private pending(row: LockRow, at: number): boolean {
    return row.requested_at !== null && Date.parse(row.requested_at) > at - CLICK_MS;
  }

  take(session: string) {
    const result = this.store.transaction(() => {
      const row = this.row();
      const now = this.now();
      if (this.live(row, now.getTime())) {
        return {
          holder: row.holder,
          epoch: row.epoch,
          status: row.holder === session ? 'held' : 'busy',
        };
      }
      if (row.needs_click) {
        if (!this.pending(row, now.getTime())) {
          const request = randomUUID();
          this.store.db
            .prepare(
              'UPDATE orchestrator_lock SET candidate = ?, request_id = ?, requested_at = ? WHERE singleton = 1',
            )
            .run(session, request, now.toISOString());
          this.post(session, 'allow', request);
        }
        return { holder: null, epoch: row.epoch, status: 'approval_required' };
      }
      return this.acquire(session, row.epoch, now);
    });
    this.queue.kick();
    this.changed();
    return result;
  }

  private acquire(session: string, epoch: number, now: Date) {
    const stamp = now.toISOString();
    const result = this.store.db
      .prepare(
        `UPDATE orchestrator_lock SET holder = ?, epoch = epoch + 1, taken_at = ?, last_active_at = ?,
        needs_click = 0, candidate = NULL, request_id = NULL, requested_at = NULL
       WHERE singleton = 1 AND epoch = ? AND (holder IS NULL OR last_active_at <= ?)`,
      )
      .run(session, stamp, stamp, epoch, new Date(now.getTime() - LEASE_IDLE_MS).toISOString());
    if (!result.changes) throw new Error('Orchestrator lock changed');
    this.post(session, 'break', String(epoch + 1));
    return { holder: session, epoch: epoch + 1, status: 'held' };
  }

  release(session: string, epoch: number): boolean {
    const released =
      this.store.db
        .prepare(
          `UPDATE orchestrator_lock SET holder = NULL WHERE holder = ? AND epoch = ? AND last_active_at > ?`,
        )
        .run(session, epoch, new Date(this.now().getTime() - LEASE_IDLE_MS).toISOString())
        .changes === 1;
    this.changed();
    return released;
  }

  /** Only fixed reason codes go in the audit trail. */
  rejectClick(reason: 'wrong_user' | 'invalid_button' | 'stale'): void {
    this.store.appendEvent({ kind: 'orchestrator.rejected', data: { reason } });
  }

  /** Bind each human decision to the exact term or request shown in the DM. */
  click(action: string, token: string, user: string, owner: string): string {
    if (!owner || user !== owner) {
      this.rejectClick('wrong_user');
      return 'Only the configured owner can change the lock.';
    }
    const changed = this.store.transaction(() => {
      const row = this.row();
      const now = this.now();
      if (
        action === 'agentbus_orchestrator_break' &&
        row.holder &&
        this.live(row, now.getTime()) &&
        token === String(row.epoch)
      ) {
        this.store.db.exec('UPDATE orchestrator_lock SET holder = NULL, needs_click = 1');
        return 'Lock broken. The next holder needs your approval.';
      }
      if (
        action === 'agentbus_orchestrator_allow' &&
        row.needs_click &&
        row.candidate &&
        row.request_id === token &&
        this.pending(row, now.getTime()) &&
        this.store.sessionKeyHash(row.candidate)
      ) {
        this.acquire(row.candidate, row.epoch, now);
        return 'Approved. The new holder has the lock.';
      }
      this.rejectClick('stale');
      return 'This button is stale.';
    });
    this.queue.kick();
    this.changed();
    return changed;
  }

  private post(session: string, action: 'break' | 'allow', token: string): void {
    const text =
      action === 'break'
        ? `Orchestrator: ${session} (epoch ${token})`
        : `Allow ${session} to take the Orchestrator lock? This expires in 10 minutes.`;
    this.store.enqueue({
      target: DM_TARGET,
      text,
      blocks: [
        { type: 'section', text: { type: 'plain_text', text } },
        {
          type: 'actions',
          block_id: token,
          elements: [
            {
              type: 'button',
              action_id: 'agentbus_orchestrator_' + action,
              value: token,
              text: { type: 'plain_text', text: action === 'break' ? 'Break' : 'Allow' },
            },
          ],
        },
      ],
    });
  }
}
