import { fromSlackText } from '../shared/slack-text.ts';
import { TERMINAL_TASK_STATES } from '../shared/task-states.ts';
import type { Notifier, Questions } from './questions.ts';
import type { TaskInbox } from './task-inbox.ts';
import {
  DM_TARGET,
  type DeliveryVia,
  type InboxRecord,
  type QuestionRecord,
  type SessionRecord,
  type Store,
} from './store.ts';
import type { TaskRecord } from './task-store.ts';

/** A Slack `message` event, reduced to what routing needs (see slack/inbound.ts). */
export interface InboundMessage {
  channel: string;
  /** `im` for my DM with the bot. */
  channelType: string;
  ts: string;
  /** Set for replies in a thread (and on a thread's root, where it equals `ts`). */
  threadTs?: string | undefined;
  user?: string | undefined;
  botId?: string | undefined;
  subtype?: string | undefined;
  text: string;
  hasFiles: boolean;
}

export type DropReason =
  | 'bot'
  | 'subtype'
  | 'not_human'
  | 'empty'
  | 'task_closed'
  /** Under a post of a worker whose run is over (#306). */
  | 'worker_ended';

export type InboundOutcome =
  | { action: 'routed' | 'duplicate'; sessionId: string; inboxId: number; questionId?: string }
  /** A reply in a task's thread (#61): to the task's creator and its other side. */
  | { action: 'task' | 'task_duplicate'; taskId: string; recipients: string[] }
  | { action: 'dropped'; reason: DropReason }
  | { action: 'unrouted'; hinted: boolean };

/** Adds an emoji reaction; fire-and-forget (failures are only logged). */
export interface Reactions {
  add(channel: string, ts: string, name: string): void;
}

/** Reactions on my message: routed to a session's inbox, then read by the agent. */
export const REACTION = { routed: 'inbox_tray', delivered: 'white_check_mark' } as const;

/** Longer messages are cut, with a note, before an agent sees them. */
export const MAX_BODY_CHARS = 4000;
/** Messages handed out per check_inbox call. */
export const TAKE_LIMIT = 20;
/** At most one "reply in a thread" hint per hour. */
export const HINT_THROTTLE_MS = 60 * 60_000;

/** Subtypes that are still a person typing a message. Edits, deletes, joins etc. are dropped. */
const MESSAGE_SUBTYPES = new Set([undefined, 'thread_broadcast', 'file_share']);

export const HINT_TEXT =
  ':information_source: I only pass on replies in a thread. To reach an agent, reply under ' +
  "its session's post in the channel, or under the DM it sent you.";

/**
 * Routes my Slack messages to session inboxes. Only messages from
 * `humanUserId` count; everything else is dropped and audited. Only text I
 * typed ever enters an inbox, so agents can treat inbox messages as mine.
 */
/** What one take handed over, and how many messages still wait. */
export interface InboxTake {
  messages: InboxRecord[];
  outcomes: QuestionRecord[];
  remaining: number;
}

export class Inbox {
  private readonly store: Store;
  private readonly queue: { kick(): void };
  private readonly humanUserId: string;
  private readonly reactions: Reactions;
  private readonly now: () => Date;

  private readonly questions: Questions;
  private readonly notifier: Notifier;
  private readonly taskInbox: TaskInbox | undefined;
  private endedWorkerTask: ((sessionId: string) => TaskRecord | undefined) | undefined;

  constructor(options: {
    store: Store;
    queue: { kick(): void };
    humanUserId: string;
    reactions: Reactions;
    questions: Questions;
    notifier: Notifier;
    /** Routes my replies in task threads (#61); without it they're unrouted. */
    taskInbox?: TaskInbox;
    now?: () => Date;
  }) {
    this.store = options.store;
    this.taskInbox = options.taskInbox;
    this.queue = options.queue;
    this.questions = options.questions;
    this.notifier = options.notifier;
    this.humanUserId = options.humanUserId;
    this.reactions = options.reactions;
    this.now = options.now ?? (() => new Date());
  }

  /** The supervisor says whose replies reach nobody: a worker whose run is over, by its task (#306). */
  setEndedWorkerTask(lookup: (sessionId: string) => TaskRecord | undefined): void {
    this.endedWorkerTask = lookup;
  }

  receive(message: InboundMessage): InboundOutcome {
    const reason = this.dropReason(message);
    if (reason) {
      this.store.appendEvent({
        kind: 'inbound.dropped',
        data: {
          reason,
          channel: message.channel,
          ts: message.ts,
          ...(message.subtype ? { subtype: message.subtype } : {}),
          ...(reason === 'not_human' && message.user ? { user: message.user } : {}),
        },
      });
      return { action: 'dropped', reason };
    }

    const task = this.taskReply(message);
    if (task) return task;
    const session = this.sessionFor(message);
    if (!session) return this.unrouted(message);
    const endedTask = this.endedWorkerTask?.(session.id);
    // A Slack retry of a reply stored while the worker still ran is a duplicate, below.
    if (endedTask && !this.store.findInbox(message.channel, message.ts)) {
      return this.workerEnded(session, endedTask, message);
    }

    const body = messageBody(message);
    const { record, inserted, questionId } = this.store.transaction(() => {
      // A Slack retry of a message already stored must not answer anything again.
      const existing = this.store.findInbox(message.channel, message.ts);
      if (existing) return { record: existing, inserted: false, questionId: undefined };

      const threadTs = message.threadTs ?? message.ts;
      const question = this.questions.matchReply(session, message.channel, threadTs);
      const answered =
        question && this.questions.closeWithAnswer(question, body, 'reply')
          ? question.id
          : undefined;
      const added = this.store.addToInbox({
        sessionId: session.id,
        slackUser: this.humanUserId,
        body,
        slackChannelId: message.channel,
        slackTs: message.ts,
        questionId: answered ?? null,
      });
      this.store.appendEvent({
        kind: 'inbound.routed',
        platform: session.platform,
        sessionId: session.id,
        data: {
          inboxId: added.record.id,
          channel: message.channel,
          ts: message.ts,
          ...(answered ? { questionId: answered } : {}),
        },
      });
      return { record: added.record, inserted: added.inserted, questionId: answered };
    });
    if (!inserted) return { action: 'duplicate', sessionId: session.id, inboxId: record.id };
    this.reactions.add(message.channel, message.ts, REACTION.routed);
    this.notifier.notify(session.id);
    if (questionId) this.questions.afterClose(questionId);
    return {
      action: 'routed',
      sessionId: session.id,
      inboxId: record.id,
      ...(questionId ? { questionId } : {}),
    };
  }

  /**
   * Hands a session its undelivered messages (oldest first, at most `limit`)
   * and question outcomes, and marks them delivered. The caller has already
   * checked ownership. With `react: false` the ✅ reactions wait for
   * `confirm` (the Stop hook adds them once its response is written).
   */
  take(
    session: SessionRecord,
    via: DeliveryVia = 'check_inbox',
    limit = TAKE_LIMIT,
    options: { react?: boolean } = {},
  ): InboxTake {
    const result = this.store.transaction(() => {
      const outcomes = this.questions.takeOutcomes(session.id, via);
      const messages = this.store.undelivered(session.id, limit);
      if (messages.length > 0) {
        this.store.markDelivered(
          messages.map((m) => m.id),
          via,
        );
        this.store.appendEvent({
          kind: 'inbox.delivered',
          platform: session.platform,
          sessionId: session.id,
          data: { via, ids: messages.map((m) => m.id) },
        });
      }
      return { messages, outcomes, remaining: this.store.countUndelivered(session.id) };
    });
    if (options.react ?? true) this.confirm(result);
    return result;
  }

  /** ✅ on everything a take handed over: the agent has it now. */
  confirm(taken: InboxTake): void {
    this.reactDelivered(taken.messages);
    for (const outcome of taken.outcomes)
      this.reactDelivered(this.store.questionReplies(outcome.id));
  }

  /**
   * Puts a take back: the agent never received it (a Stop hook's response
   * didn't reach the app), so the next stop or check_inbox hands it over
   * again. The delivery events stay in the append-only audit log; this adds
   * an `inbox.undelivered` event after them.
   */
  untake(session: SessionRecord, taken: InboxTake, via: DeliveryVia): void {
    this.untakeIds(
      session,
      taken.messages.map((m) => m.id),
      taken.outcomes.map((q) => q.id),
      via,
    );
  }

  /** `untake` by IDs (only rows still delivered via `via` change). */
  untakeIds(
    session: SessionRecord,
    messageIds: readonly number[],
    questionIds: readonly string[],
    via: DeliveryVia,
  ): void {
    if (messageIds.length === 0 && questionIds.length === 0) return;
    const changed = this.store.transaction(() => {
      let n = this.store.markUndelivered(messageIds, via);
      for (const id of questionIds) n += this.store.markQuestionUndelivered(id, via);
      // Only record (and wake waiters for) an undelivery that happened.
      if (n > 0) {
        this.store.appendEvent({
          kind: 'inbox.undelivered',
          platform: session.platform,
          sessionId: session.id,
          data: { via, ids: messageIds, questionIds },
        });
      }
      return n;
    });
    if (changed > 0) this.notifier.notify(session.id);
  }

  /** ✅ on the replies with these IDs, and on those that answered these questions. */
  confirmIds(messageIds: readonly number[], questionIds: readonly string[]): void {
    this.reactDelivered(this.store.inboxByIds(messageIds));
    for (const id of questionIds) this.reactDelivered(this.store.questionReplies(id));
  }

  /** ✅ on my messages the agent (every agent, for a task-thread reply) has now read. */
  reactDelivered(
    messages: readonly { slackChannelId: string | null; slackTs: string | null }[],
  ): void {
    for (const message of messages) {
      if (!message.slackChannelId || !message.slackTs) continue;
      this.reactions.add(message.slackChannelId, message.slackTs, REACTION.delivered);
    }
  }

  /**
   * A reply in a task's thread (#61): my message on the task, for both
   * sides. It's sender-gated like every reply (dropReason ran first), so it's
   * labelled as mine when handed over.
   */
  private taskReply(message: InboundMessage): InboundOutcome | undefined {
    const { threadTs, channel, ts } = message;
    if (!this.taskInbox || !threadTs || threadTs === ts) return undefined;
    const routed = this.taskInbox.routeNickReply({
      slackChannelId: channel,
      threadTs,
      slackTs: ts,
      slackUser: this.humanUserId,
      body: messageBody(message),
    });
    if (!routed) return undefined;
    if (routed.closed) {
      this.queue.kick();
      return { action: 'dropped', reason: 'task_closed' };
    }
    const outcome = { taskId: routed.task.id, recipients: routed.recipients };
    if (!routed.inserted) return { action: 'task_duplicate', ...outcome };
    this.reactions.add(channel, ts, REACTION.routed);
    for (const sessionId of routed.recipients) this.notifier.notify(sessionId);
    return { action: 'task', ...outcome };
  }

  /**
   * My reply to a worker whose run is over (#306): nobody would read it, so
   * it isn't stored. I'm told so under it, with where to reply instead, once
   * per reply.
   */
  private workerEnded(
    session: SessionRecord,
    task: TaskRecord,
    message: InboundMessage,
  ): InboundOutcome {
    const { channel, ts, threadTs } = message;
    this.store.transaction(() => {
      this.store.appendEvent({
        kind: 'inbound.dropped',
        platform: session.platform,
        sessionId: session.id,
        data: { reason: 'worker_ended', task: task.id, channel, ts },
      });
      this.store.enqueue({
        target: DM_TARGET,
        // A Slack retry of the same reply gets no second notice.
        idemKey: `worker-ended-${channel}-${ts}`,
        replyTo: this.store.postIdAt(channel, threadTs ?? ts) ?? null,
        text: workerEndedText(session, task),
      });
    });
    this.queue.kick();
    return { action: 'dropped', reason: 'worker_ended' };
  }

  private dropReason(message: InboundMessage): DropReason | undefined {
    if (message.botId || message.subtype === 'bot_message') return 'bot';
    if (!MESSAGE_SUBTYPES.has(message.subtype)) return 'subtype';
    if (message.user !== this.humanUserId) return 'not_human';
    if (!message.text.trim() && !message.hasFiles) return 'empty';
    return undefined;
  }

  /** A reply in a session's thread, or in the thread of a post a session sent (e.g. an urgent DM). */
  private sessionFor(message: InboundMessage): SessionRecord | undefined {
    const { threadTs, channel, ts } = message;
    if (!threadTs || threadTs === ts) return undefined;
    return this.store.findByThread(channel, threadTs) ?? this.store.findByPost(channel, threadTs);
  }

  /** Top-level messages and unknown threads aren't routed; in my DM I get a (throttled) hint. */
  private unrouted(message: InboundMessage): InboundOutcome {
    const hint = message.channelType === 'im' && this.hintDue();
    this.store.transaction(() => {
      this.store.appendEvent({
        kind: 'inbound.unrouted',
        data: {
          channel: message.channel,
          ts: message.ts,
          channelType: message.channelType,
          threaded: Boolean(message.threadTs && message.threadTs !== message.ts),
          hinted: hint,
        },
      });
      if (hint) {
        this.store.appendEvent({ kind: 'inbound.hint', data: { channel: message.channel } });
        this.store.enqueue({ target: DM_TARGET, text: HINT_TEXT });
      }
    });
    if (hint) this.queue.kick();
    return { action: 'unrouted', hinted: hint };
  }

  private hintDue(): boolean {
    const since = new Date(this.now().getTime() - HINT_THROTTLE_MS);
    return this.store.countEvents({ kind: 'inbound.hint', since }) === 0;
  }
}

/** Where I can reply instead of to an ended worker (#306). */
function workerEndedText(session: SessionRecord, task: TaskRecord): string {
  const where = TERMINAL_TASK_STATES.has(task.state)
    ? `Its task \`${task.id}\` is ${task.state} too: reply in the thread of \`${task.createdBy}\`, ` +
      'which created it, instead.'
    : `Reply in the thread of its task \`${task.id}\` in #agents instead.`;
  return `:warning: Not delivered: the worker \`${session.id}\` has ended. ${where}`;
}

function messageBody(message: InboundMessage): string {
  let body = fromSlackText(message.text).trim();
  if (message.hasFiles) {
    body = `${body}${body ? '\n' : ''}(Nick attached files; agent-bus doesn't forward them.)`;
  }
  if (body.length > MAX_BODY_CHARS) {
    body = `${body.slice(0, MAX_BODY_CHARS - 40).trimEnd()}\n… (cut: the message was too long)`;
  }
  return body;
}
