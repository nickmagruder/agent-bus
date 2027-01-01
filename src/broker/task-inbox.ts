import { TERMINAL_TASK_STATES } from '../shared/task-states.ts';
import { AGENT_CARDS } from './service.ts';
import { FALLBACK_CHANNEL } from './slack/directory.ts';
import type { DeliveryVia, SessionRecord, Store } from './store.ts';
import {
  TaskStore,
  barredClaimers,
  inPool,
  POOL_SQL,
  poolParams,
  type TaskMessageRecord,
  type TaskNotice,
  type TaskRecord,
} from './task-store.ts';

/**
 * Getting task work to agents (#60). Agents can't be pushed to, so each
 * session has a task inbox of pointers (`task_inbox`, Q12): an offer of a
 * task it may claim, a message on a task it's part of, or one of the fixed
 * broker notices (D3, Q21). Tasks stay the record; a pointer only says
 * "look at this". Taking marks pointers delivered; a held call that's
 * cancelled, or a Stop-hook block that never reached the agent, puts them
 * back.
 */

export type TaskInboxKind = 'offer' | 'message' | 'notice';

export interface TaskInboxItem {
  /** The pointer's ID. */
  id: number;
  kind: TaskInboxKind;
  task: TaskRecord;
  /** For a message. */
  message?: TaskMessageRecord;
  /** For a notice. */
  notice?: TaskNotice;
  createdAt: string;
}

export interface TaskInboxTake {
  items: TaskInboxItem[];
  /** Pointers still waiting after this take. */
  remaining: number;
}

/** Items in one take: other agents' text, so kept small (review of #89). */
export const TASK_INBOX_TAKE = 10;

/** Brief characters in an offer; the whole brief is one list_tasks call away. */
export const OFFER_BRIEF_CHARS = 300;

type Row = Record<string, unknown>;

/**
 * `delivered_via` of a Stop-hook pointer once the app confirmed the block
 * reached the agent. Only `task_inbox` uses it, and nothing reads the column
 * back as a `DeliveryVia`.
 */
const STOP_CONFIRMED = 'stop_hook_confirmed';

/** A task item that is my own reply in the task's Slack thread: my words, not an agent's. */
export function isNickReply(item: TaskInboxItem): boolean {
  return item.kind === 'message' && item.message?.sender === 'human';
}

/**
 * Who hears my reply in a task's thread: its creator, and whoever holds it,
 * or (before a claim) its named target once I've approved it. A pool task
 * nobody has claimed has no other side yet.
 */
export function replyRecipients(task: TaskRecord): string[] {
  const other = task.holder ?? (task.approval === 'approved' ? task.targetSession : null);
  return other && other !== task.createdBy ? [task.createdBy, other] : [task.createdBy];
}

export class TaskInbox {
  private readonly store: Store;
  private readonly tasks: TaskStore;
  private readonly now: () => Date;
  private readonly overseer: (task: TaskRecord) => string | null;

  /** `overseer`: the lock holder, for a work item's task (TaskService.overseer). */
  constructor(
    store: Store,
    now: () => Date = () => new Date(),
    overseer: (task: TaskRecord) => string | null = () => null,
  ) {
    this.overseer = overseer;
    this.store = store;
    this.tasks = new TaskStore(store, now);
    this.now = now;
  }

  /**
   * Takes a session's undelivered pointers, oldest first, marking them
   * delivered via `via`. First it offers the session, once each, the
   * approved and unclaimed tasks in its pool (`inPool`; D7, Q13):
   * a pool has no session to address until one checks in. A session that
   * created the task, or one above it, gets no offer (#455). `stopSafe` limits
   * what's taken to what may ride the Stop hook (notices and my replies,
   * never agent text, D3), skipping all notices when the session has no
   * active key and skipping terminal notices older than
   * `AGENT_CARDS.seenWithinMs` (#286; skipped rows stay undelivered for
   * `check_inbox`); `task` limits it to one task (wait_for_reply's `task`),
   * and `messagesOnly` to messages.
   */
  take(
    caller: SessionRecord,
    via: DeliveryVia,
    options: { limit?: number; stopSafe?: boolean; task?: string; messagesOnly?: boolean } = {},
  ): TaskInboxTake {
    return this.store.transaction(() => {
      // A held call's record can be older than a scope change (#301).
      const session = this.store.getSession(caller.id) ?? caller;
      // A narrowed take (one task, or the Stop hook's) creates no offers:
      // they'd wait undelivered and could go stale.
      if (!options.task && !options.stopSafe) this.offerPoolTasks(session);
      const where = ['session_id = ?', 'delivered_at IS NULL'];
      const values: (string | number)[] = [session.id];
      if (options.stopSafe) {
        // Only what may ride the Stop hook (D3): the broker's fixed notices
        // and my own replies in task threads, never agent text.
        // Without an active session key the agent cannot call list_tasks, so
        // skip notices and leave them for check_inbox (#286).
        const humanReplySql = `(kind = 'message' AND EXISTS (SELECT 1 FROM task_messages m
          WHERE m.id = task_inbox.message_id AND m.sender = 'human'))`;
        if (this.store.sessionKeyHash(session.id) === undefined) {
          where.push(humanReplySql);
        } else {
          // Skip terminal notices older than AGENT_CARDS.seenWithinMs (#286);
          // rows stay undelivered so check_inbox can still return them.
          const cutoff = new Date(this.now().getTime() - AGENT_CARDS.seenWithinMs).toISOString();
          const terminal = [...TERMINAL_TASK_STATES];
          const placeholders = terminal.map(() => '?').join(', ');
          where.push(
            `((kind = 'notice' AND (notice NOT IN (${placeholders}) OR created_at >= ?))
              OR ${humanReplySql})`,
          );
          values.push(...terminal, cutoff);
        }
      }
      // A worker's resume (#177) takes only messages: notices aren't inputs.
      if (options.messagesOnly) where.push("kind = 'message'");
      if (options.task !== undefined) {
        where.push('task_id = ?');
        values.push(options.task);
      }
      const rows = this.store.db
        .prepare(`SELECT * FROM task_inbox WHERE ${where.join(' AND ')} ORDER BY id`)
        .all(...values) as Row[];
      const limit = options.limit ?? TASK_INBOX_TAKE;
      const taken = rows.slice(0, limit);
      const at = this.now().toISOString();
      const mark = this.store.db.prepare(
        'UPDATE task_inbox SET delivered_at = ?, delivered_via = ? WHERE id = ?',
      );
      const items: TaskInboxItem[] = [];
      const dropped: number[] = [];
      for (const row of taken) {
        mark.run(at, via, Number(row.id));
        const item = this.toItem(row, session);
        if (item) items.push(item);
        else dropped.push(Number(row.id));
      }
      if (dropped.length > 0) {
        // An offer for a task that's no longer open to this session (claimed,
        // canceled), or a pointer whose task or message is gone: handled, not shown.
        this.store.appendEvent({
          kind: 'task_inbox.dropped',
          platform: session.platform,
          sessionId: session.id,
          data: { via, ids: dropped },
        });
      }
      if (items.length > 0) {
        this.store.appendEvent({
          kind: 'task_inbox.delivered',
          platform: session.platform,
          sessionId: session.id,
          data: { via, ids: items.map((item) => item.id) },
        });
      }
      return { items, remaining: rows.length - taken.length };
    });
  }

  /**
   * My reply in a task's Slack thread (#61): stored once as my message on
   * the task and pointed at each side, the creator and whoever holds it (or
   * the named target of an approved task before a claim). Undefined when the
   * thread isn't a task's. A Slack retry of a stored reply changes nothing
   * (`inserted: false`, with the recipients it went to then). A reply on a
   * closed task isn't passed on (`closed: true`): the agents have moved on,
   * so it would only wake them or block a Stop. Its thread gets one line
   * saying so, and the drop is audited.
   */
  routeNickReply(reply: {
    slackChannelId: string;
    threadTs: string;
    slackTs: string;
    slackUser: string;
    body: string;
  }): { task: TaskRecord; recipients: string[]; inserted: boolean; closed?: true } | undefined {
    return this.store.transaction(() => {
      const task = this.tasks.findByThread(reply.slackChannelId, reply.threadTs);
      if (!task) return undefined;
      const stored = this.tasks.findSlackMessage(reply.slackChannelId, reply.slackTs);
      if (stored) {
        return { task, recipients: this.pointedAt(stored.id), inserted: false };
      }
      if (TERMINAL_TASK_STATES.has(task.state)) {
        // A Slack retry of a reply already dropped adds nothing.
        const seen = this.store.db
          .prepare(
            `SELECT 1 FROM events WHERE kind = 'inbound.dropped'
               AND json_extract(data, '$.reason') = 'task_closed'
               AND json_extract(data, '$.channel') = ? AND json_extract(data, '$.ts') = ?`,
          )
          .get(reply.slackChannelId, reply.slackTs);
        if (seen) return { task, recipients: [], inserted: false, closed: true };
        this.store.appendEvent({
          kind: 'inbound.dropped',
          sessionId: task.createdBy,
          data: {
            reason: 'task_closed',
            task: task.id,
            channel: reply.slackChannelId,
            ts: reply.slackTs,
          },
        });
        if (task.threadPostId !== null) {
          this.store.enqueue({
            target: FALLBACK_CHANNEL,
            replyTo: task.threadPostId,
            text:
              `:information_source: \`${task.id}\` is ${task.state}, so replies here aren't ` +
              'passed on to the agents.',
          });
        }
        return { task, recipients: [], inserted: false, closed: true };
      }
      const recipients = replyRecipients(task);
      const message = this.tasks.addTaskMessage({
        taskId: task.id,
        sender: 'human',
        slackUser: reply.slackUser,
        role: 'user',
        body: reply.body,
        slackChannelId: reply.slackChannelId,
        slackTs: reply.slackTs,
      });
      for (const sessionId of recipients) {
        this.tasks.addMessagePointer(sessionId, task.id, message.id);
      }
      this.store.appendEvent({
        kind: 'inbound.routed',
        sessionId: task.createdBy,
        data: {
          task: task.id,
          message: message.id,
          recipients,
          channel: reply.slackChannelId,
          ts: reply.slackTs,
        },
      });
      return { task, recipients, inserted: true };
    });
  }

  /** My replies among these items that every recipient now has (each earns its ✅). */
  fullyDeliveredReplies(items: readonly TaskInboxItem[]): TaskMessageRecord[] {
    return this.tasks.fullyDeliveredReplies(
      items.filter(isNickReply).map((item) => item.message?.id ?? -1),
    );
  }

  /**
   * Marks Stop-hook pointers as read: the app confirmed the block reached the
   * agent. Until then a Stop-hook delivery can still be put back, so it
   * doesn't count toward a reply's ✅ (review of #94).
   */
  confirmStop(pointerIds: readonly number[]): void {
    this.confirmVia(pointerIds, 'stop_hook', STOP_CONFIRMED);
  }

  /** Marks a worker's resumed pointers read once their turn ended (#177, Task 7a; D-R). */
  confirmWorkerResume(pointerIds: readonly number[]): void {
    this.confirmVia(pointerIds, 'worker_resume', 'worker_resume_confirmed');
  }

  /** Whether messages on `taskId` wait for this session: a worker's next resume input (#177). */
  hasMessages(sessionId: string, taskId: string): boolean {
    const row = this.store.db
      .prepare(
        `SELECT 1 FROM task_inbox
         WHERE session_id = ? AND task_id = ? AND kind = 'message' AND delivered_at IS NULL`,
      )
      .get(sessionId, taskId);
    return row !== undefined;
  }

  /** Pointers a session was given via `via` and hasn't confirmed (#177, D-R). */
  deliveredVia(sessionId: string, via: DeliveryVia): number[] {
    const rows = this.store.db
      .prepare('SELECT id FROM task_inbox WHERE session_id = ? AND delivered_via = ? ORDER BY id')
      .all(sessionId, via) as Row[];
    return rows.map((row) => Number(row.id));
  }

  private confirmVia(pointerIds: readonly number[], from: string, to: string): void {
    if (pointerIds.length === 0) return;
    this.store.db
      .prepare(
        `UPDATE task_inbox SET delivered_via = ?
         WHERE id IN (${pointerIds.map(() => '?').join(', ')}) AND delivered_via = ?`,
      )
      .run(to, ...pointerIds, from);
  }

  /** `fullyDeliveredReplies` for pointer IDs (a confirmed Stop-hook offer). */
  fullyDeliveredRepliesByPointer(pointerIds: readonly number[]): TaskMessageRecord[] {
    if (pointerIds.length === 0) return [];
    const rows = this.store.db
      .prepare(
        `SELECT message_id FROM task_inbox
         WHERE id IN (${pointerIds.map(() => '?').join(', ')}) AND message_id IS NOT NULL`,
      )
      .all(...pointerIds) as Row[];
    return this.tasks.fullyDeliveredReplies(rows.map((row) => Number(row.message_id)));
  }

  /** The sessions a stored message was pointed at. */
  private pointedAt(messageId: number): string[] {
    const rows = this.store.db
      .prepare('SELECT session_id FROM task_inbox WHERE message_id = ? ORDER BY id')
      .all(messageId) as Row[];
    return rows.map((row) => String(row.session_id));
  }

  /** Puts pointers back as undelivered; only ones delivered via `via` (a cancelled call or block). */
  untakeIds(session: SessionRecord, ids: readonly number[], via: DeliveryVia): void {
    if (ids.length === 0) return;
    this.store.transaction(() => {
      const put = this.store.db.prepare(
        `UPDATE task_inbox SET delivered_at = NULL, delivered_via = NULL
         WHERE id = ? AND session_id = ? AND delivered_via = ?`,
      );
      let n = 0;
      for (const id of ids) n += Number(put.run(id, session.id, via).changes);
      // Turned off since the take: drop it, so turning it on offers it again (#301).
      if (this.store.getSession(session.id)?.crossProject === false) {
        this.store.dropWaitingOffers(session.id);
      }
      if (n > 0) {
        this.store.appendEvent({
          kind: 'task_inbox.undelivered',
          platform: session.platform,
          sessionId: session.id,
          data: { via, ids: [...ids] },
        });
      }
    });
  }

  /** Runs work in one transaction with the task inbox (so a take of Nick's replies and of task items commit together). */
  together<T>(work: () => T): T {
    return this.store.transaction(work);
  }

  private offerPoolTasks(session: SessionRecord): void {
    const rows = this.store.db
      .prepare(
        `SELECT id FROM tasks
         WHERE ${POOL_SQL}
           AND approval = 'approved' AND state = 'submitted'
           AND NOT EXISTS (SELECT 1 FROM task_inbox
                           WHERE task_inbox.task_id = tasks.id AND task_inbox.session_id = ?
                             AND task_inbox.kind = 'offer')
         ORDER BY created_at, id`,
      )
      .all(...poolParams(session), session.id) as Row[];
    const at = this.now().toISOString();
    const insert = this.store.db.prepare(
      `INSERT INTO task_inbox (session_id, task_id, kind, created_at) VALUES (?, ?, 'offer', ?)`,
    );
    for (const row of rows) {
      const task = this.tasks.getTask(String(row.id));
      if (!task || barredClaimers(this.tasks, task).has(session.id)) continue;
      insert.run(session.id, task.id, at);
    }
  }

  /**
   * Whether a re-route since `at` took the task from this session (#202). It
   * dropped the session's unread messages, but one a Stop hook or a held call
   * had taken can be put back later.
   */
  private reroutedAway(task: TaskRecord, sessionId: string, at: string): boolean {
    const own = [task.createdBy, task.holder, task.targetSession, this.overseer(task)];
    if (own.includes(sessionId)) return false;
    const row = this.store.db
      .prepare(
        // The event has no platform; saying so lets the query use an index.
        `SELECT 1 FROM events WHERE platform IS NULL AND kind = 'task.rerouted' AND at >= ?
           AND json_extract(data, '$.task') = ?`,
      )
      .get(at, task.id);
    return row !== undefined;
  }

  /**
   * A pointer as an item, or undefined when there's nothing to hand over. An
   * offer is re-checked when it's handed over, not only when it was made: a
   * pool task claimed or canceled meanwhile is no longer open (T7).
   */
  private toItem(row: Row, session: SessionRecord): TaskInboxItem | undefined {
    const task = this.tasks.getTask(String(row.task_id));
    if (!task) return undefined;
    const kind = row.kind as TaskInboxKind;
    if (kind === 'offer') {
      const open =
        task.approval === 'approved' &&
        task.state === 'submitted' &&
        inPool(task, session) &&
        !barredClaimers(this.tasks, task).has(session.id);
      if (!open) return undefined;
    }
    // An approval for a task sent elsewhere since (#202), or an auto-approved
    // review that moved on to another reviewer or closed (#200).
    if (
      kind === 'notice' &&
      row.notice === 'approved' &&
      (task.targetSession !== session.id ||
        (task.autoApproved && task.state !== 'submitted') ||
        // The target may have become one of the PR's authors since (#460).
        (task.state === 'submitted' && barredClaimers(this.tasks, task).has(session.id)))
    ) {
      return undefined;
    }
    // Someone claimed or closed it before the holder read this (#410).
    if (kind === 'notice' && row.notice === 'unclaimed' && task.state !== 'submitted') {
      return undefined;
    }
    // The task ended before the holder read this (#411).
    if (kind === 'notice' && row.notice === 'pr-closed' && TERMINAL_TASK_STATES.has(task.state)) {
      return undefined;
    }
    // What only the lock holder's oversight of a work item's task gave it ends
    // with the lock (#409): these notices otherwise go to the creator alone.
    if (
      kind === 'notice' &&
      row.notice !== 'approved' &&
      row.notice !== 'canceled' &&
      task.createdBy !== session.id &&
      this.overseer(task) !== session.id
    ) {
      return undefined;
    }
    // A message put back after its task was re-routed (#382). The pointer goes,
    // as the re-route's unread ones did: left as a Stop-hook delivery nobody
    // confirms, it would hold back the reply's ✅ for good.
    if (kind === 'message' && this.reroutedAway(task, session.id, String(row.created_at))) {
      this.store.db.prepare('DELETE FROM task_inbox WHERE id = ?').run(Number(row.id));
      return undefined;
    }
    const base = { id: Number(row.id), kind, task, createdAt: String(row.created_at) };
    if (kind === 'message') {
      const message = this.tasks
        .taskMessages(task.id)
        .find((candidate) => candidate.id === Number(row.message_id));
      // A worker's own words, which only the creator and the lock holder get (#409).
      const reply = message?.sender === 'agent' && message.role === 'agent';
      const mayRead = task.createdBy === session.id || this.overseer(task) === session.id;
      return message && (!reply || mayRead) ? { ...base, message } : undefined;
    }
    if (kind === 'notice') return { ...base, notice: row.notice as TaskNotice };
    return base;
  }
}
