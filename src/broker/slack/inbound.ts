import type { App } from '@slack/bolt';
import type { OrchestratorLock } from '../orchestrator-lock.ts';
import { escapeSlackText } from '../../shared/slack-text.ts';
import { APPROVAL_ACTION, APPROVAL_REPLIES, type Approvals } from '../approvals.ts';
import { IDLE_ACTION, IDLE_REPLIES, type IdleAlerts, type IdleChoice } from '../idle-alerts.ts';
import type { InboundMessage, Inbox } from '../inbox.ts';
import { BREAK_REPLIES, LEASE_ACTION, type Leases } from '../leases.ts';
import { errorMessage, type Logger } from '../log.ts';
import { ANSWER_ACTION, type ButtonOutcome, type Questions } from '../questions.ts';
import {
  BATCH_ACTION,
  batchClickReply,
  FLAG_ACTION,
  FLAG_CLICK_REPLIES,
  type FlagClickAction,
  TASK_ACTION,
  TASK_CLICK_REPLIES,
  type ClickedMessage,
  type TaskClickAction,
  type TaskSlack,
  WORKER_ACTION,
  WORKER_CLICK_REPLIES,
  type WorkerExpiryAction,
} from '../task-slack.ts';
import type { WorkerSupervisor } from '../workers/supervisor.ts';

/**
 * Reduces a Slack `message` event to the fields the inbox routes on.
 * Returns undefined for events without a channel or ts.
 */
export function toInboundMessage(event: unknown): InboundMessage | undefined {
  if (typeof event !== 'object' || event === null) return undefined;
  const e = event as Record<string, unknown>;
  const channel = str(e.channel);
  const ts = str(e.ts);
  if (!channel || !ts) return undefined;
  return {
    channel,
    channelType: str(e.channel_type) ?? 'unknown',
    ts,
    threadTs: str(e.thread_ts),
    user: str(e.user),
    botId: str(e.bot_id),
    subtype: str(e.subtype),
    text: str(e.text) ?? '',
    hasFiles: Array.isArray(e.files) && e.files.length > 0,
  };
}

/**
 * Listens for messages in channels the bot is in and in my DM with it.
 * Needs the `message.channels` and `message.im` event subscriptions (and
 * `message.groups` for private channels). Bolt acknowledges each event;
 * routing is synchronous SQLite work, so nothing slow runs before the ack.
 */
export function registerInbound(app: App, inbox: Inbox, log: Logger): void {
  app.event('message', async ({ event }) => {
    const message = toInboundMessage(event);
    if (!message) return;
    try {
      const outcome = inbox.receive(message);
      if (outcome.action === 'routed') {
        log('info', 'Slack reply routed', { session: outcome.sessionId });
      } else if (outcome.action === 'task') {
        log('info', 'Slack reply routed to a task', { task: outcome.taskId });
      }
    } catch (error) {
      log('error', 'Slack message handling failed', { error: errorMessage(error) });
    }
  });
}

export interface ButtonClick {
  questionId: string;
  optionIndex: number;
  userId: string;
}

/** Reads a question button click from a `block_actions` payload. */
export function toButtonClick(body: unknown, action: unknown): ButtonClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const match = ANSWER_ACTION.exec(str(a.action_id) ?? '');
  const questionId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  if (a.type !== 'button' || !match || !questionId || typeof user !== 'string') return undefined;
  return { questionId, optionIndex: Number(match[1]), userId: user };
}

/** Feedback for a click that didn't answer, shown only to the clicker. */
export const CLICK_REPLIES: Partial<Record<ButtonOutcome, string>> = {
  closed: 'This question is closed: it was answered, it expired or its worker has ended.',
  not_human: 'Only Nick can answer agent questions.',
  unknown: 'agent-bus no longer knows this question.',
  invalid: 'That option is not part of this question.',
};

/**
 * Handles question buttons. Needs Interactivity turned on in the Slack app
 * (Socket Mode delivers the clicks). Acks first, then answers.
 */
export function registerActions(app: App, questions: Questions, log: Logger): void {
  app.action(ANSWER_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toButtonClick(body, action);
    if (!click) return;
    try {
      const outcome = questions.answerByButton(click.questionId, click.optionIndex, click.userId);
      const reply = CLICK_REPLIES[outcome];
      if (reply)
        await respond({ response_type: 'ephemeral', replace_original: false, text: reply });
      else log('info', 'question answered by button', { question: click.questionId });
    } catch (error) {
      log('error', 'Slack button handling failed', { error: errorMessage(error) });
    }
  });
}

export interface TaskClick {
  taskId: string;
  action: TaskClickAction;
  userId: string;
  message: ClickedMessage;
}

/**
 * The message a click came from. Slack's own fields, not the button's: they
 * tell a task's current DM from an older one with the same block ID (#202).
 */
function clickedMessage(body: unknown): ClickedMessage | undefined {
  const container = (body as { container?: Record<string, unknown> } | null)?.container;
  const channel = str(container?.channel_id);
  const ts = str(container?.message_ts);
  return channel && ts ? { channel, ts } : undefined;
}

/** Reads a task Approve, Spawn Read-Only or Cancel click from a `block_actions` payload. */
export function toTaskClick(body: unknown, action: unknown): TaskClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const match = TASK_ACTION.exec(str(a.action_id) ?? '');
  const taskId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  const message = clickedMessage(body);
  if (a.type !== 'button' || !match || !taskId || typeof user !== 'string') return undefined;
  if (!message) return undefined;
  return {
    taskId,
    action: match[1] === 'spawn_ro' ? 'spawn_ro' : match[1] === 'approve' ? 'approve' : 'cancel',
    userId: user,
    message,
  };
}

/**
 * Handles the task approval buttons on DMs (#61). The
 * task comes from the block ID and the decision from the action ID; only
 * Nick's clicks count (T5). Acks first, then decides.
 */
export function registerTaskActions(app: App, taskSlack: TaskSlack, log: Logger): void {
  registerBatchActions(app, taskSlack, log);
  app.action(TASK_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toTaskClick(body, action);
    if (!click) return;
    try {
      const outcome = await taskSlack.decideByButton(
        click.taskId,
        click.action,
        click.userId,
        click.message,
      );
      if (typeof outcome !== 'string') {
        // A Slack response error may include its payload; keep the policy text
        // ephemeral even if sending it fails.
        await respond({
          response_type: 'ephemeral',
          replace_original: false,
          text: escapeSlackText(outcome.text),
        }).catch(() => log('warn', 'could not send worker policy refusal', { task: click.taskId }));
        return;
      }
      const reply = TASK_CLICK_REPLIES[outcome];
      if (reply)
        await respond({ response_type: 'ephemeral', replace_original: false, text: reply });
      else log('info', `task ${outcome} by button`, { task: click.taskId });
    } catch (error) {
      log('error', 'Slack task button handling failed', { error: errorMessage(error) });
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Something went wrong; the task is unchanged. Try again, or see the broker log.',
      }).catch(() => undefined);
    }
  });
}

export interface BatchClick {
  /** The click's block ID, `batch-<post>`; the tasks come from the broker's records of it. */
  blockId: string;
  action: 'approve' | 'cancel';
  userId: string;
}

/** Reads an Approve all or Cancel all click from a `block_actions` payload (#188). */
export function toBatchClick(body: unknown, action: unknown): BatchClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const match = BATCH_ACTION.exec(str(a.action_id) ?? '');
  const blockId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  if (a.type !== 'button' || !match || !blockId || typeof user !== 'string') return undefined;
  return { blockId, action: match[1] === 'approve' ? 'approve' : 'cancel', userId: user };
}

/** Handles Approve all and Cancel all on batched approval DMs (#188). Acks first, then decides. */
function registerBatchActions(app: App, taskSlack: TaskSlack, log: Logger): void {
  app.action(BATCH_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toBatchClick(body, action);
    if (!click) return;
    try {
      const result = taskSlack.decideBatchByButton(click.blockId, click.action, click.userId);
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: batchClickReply(result),
      });
      log('info', 'task batch decided by button', { outcome: result.outcome });
    } catch (error) {
      log('error', 'Slack batch button handling failed', { error: errorMessage(error) });
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Something went wrong; check each task below. Try again, or see the broker log.',
      }).catch(() => undefined);
    }
  });
}

export interface FlagClick {
  taskId: string;
  action: FlagClickAction;
  userId: string;
  message: ClickedMessage;
}

/** Reads a flag DM's Cancel, Release or Re-route click from a `block_actions` payload. */
export function toFlagClick(body: unknown, action: unknown): FlagClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const match = FLAG_ACTION.exec(str(a.action_id) ?? '');
  const taskId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  const message = clickedMessage(body);
  if (a.type !== 'button' || !match || !taskId || typeof user !== 'string') return undefined;
  if (!message) return undefined;
  return { taskId, action: match[1] as FlagClickAction, userId: user, message };
}

/**
 * Handles Cancel, Release and Re-route on stuck and waiting flag DMs (#61, #202).
 * The task comes from the block ID and the action from the action ID; only
 * Nick's clicks count (T5). Acks first, then acts.
 */
export function registerFlagActions(app: App, taskSlack: TaskSlack, log: Logger): void {
  app.action(FLAG_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toFlagClick(body, action);
    if (!click) return;
    try {
      const outcome = taskSlack.flagByButton(
        click.taskId,
        click.action,
        click.userId,
        click.message,
      );
      const reply = FLAG_CLICK_REPLIES[outcome];
      if (reply)
        await respond({ response_type: 'ephemeral', replace_original: false, text: reply });
      else log('info', `task ${outcome} by flag button`, { task: click.taskId });
    } catch (error) {
      log('error', 'Slack flag button handling failed', { error: errorMessage(error) });
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Something went wrong; the task is unchanged. Try again, or see the broker log.',
      }).catch(() => undefined);
    }
  });
}

export interface WorkerClick {
  runId: string;
  action: WorkerExpiryAction;
  userId: string;
  /** The wait the DM was about (its expiry), from the button's value. */
  wait: string;
}

/** Reads a worker expiry DM's Resume, Release or Cancel click from a `block_actions` payload. */
export function toWorkerClick(body: unknown, action: unknown): WorkerClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const match = WORKER_ACTION.exec(str(a.action_id) ?? '');
  const runId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  const wait = str(a.value);
  if (a.type !== 'button' || !match || !runId || !wait || typeof user !== 'string')
    return undefined;
  return { runId, action: match[1] as WorkerExpiryAction, userId: user, wait };
}

/**
 * Handles Resume, Release and Cancel on a hibernated worker's expiry DM
 * (#177, Task 8). The run comes from the block ID and the action from the
 * action ID; only Nick's clicks count (T5). Acks first, then acts.
 */
export function registerWorkerActions(
  app: App,
  workers: Pick<WorkerSupervisor, 'decideExpiry'>,
  log: Logger,
): void {
  app.action(WORKER_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toWorkerClick(body, action);
    if (!click) return;
    try {
      const outcome = workers.decideExpiry(click.runId, click.action, click.userId, click.wait);
      const reply = WORKER_CLICK_REPLIES[outcome];
      if (reply)
        await respond({ response_type: 'ephemeral', replace_original: false, text: reply });
      else log('info', `worker ${outcome} by button`, { run: click.runId });
    } catch (error) {
      log('error', 'Slack worker button handling failed', { error: errorMessage(error) });
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Something went wrong; the worker is unchanged. Try again, or see the broker log.',
      }).catch(() => undefined);
    }
  });
}

export interface BreakClick {
  /** `<repo>|<holder>`: the lease the DM was about. */
  blockId: string;
  userId: string;
}

/** Reads a lease Break click from a `block_actions` payload. */
export function toBreakClick(body: unknown, action: unknown): BreakClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const blockId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  if (a.type !== 'button' || !LEASE_ACTION.test(str(a.action_id) ?? '')) return undefined;
  if (!blockId || typeof user !== 'string') return undefined;
  return { blockId, userId: user };
}

/**
 * Handles Break on lease DMs (#31). The lease comes from the block ID; only
 * Nick's clicks count (T5). Acks first, then breaks.
 */
export function registerLeaseActions(app: App, leases: Leases, log: Logger): void {
  app.action(LEASE_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toBreakClick(body, action);
    if (!click) return;
    try {
      const outcome = leases.breakByButton(click.blockId, click.userId);
      const reply = BREAK_REPLIES[outcome];
      if (reply)
        await respond({ response_type: 'ephemeral', replace_original: false, text: reply });
      else log('info', 'lease broken by button', { repo: click.blockId.split('|')[0] });
    } catch (error) {
      log('error', 'Slack lease button handling failed', { error: errorMessage(error) });
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Something went wrong; the lease is unchanged. Try again, or see the broker log.',
      }).catch(() => undefined);
    }
  });
}

export function registerOrchestratorActions(
  app: App,
  lock: OrchestratorLock,
  owner: string,
  log: Logger,
): void {
  app.action(/^agentbus_orchestrator_(break|allow)$/, async ({ ack, body, action, respond }) => {
    await ack();
    try {
      if (
        action.type !== 'button' ||
        !('block_id' in action) ||
        !action.block_id ||
        action.value !== action.block_id
      ) {
        lock.rejectClick('invalid_button');
        return;
      }
      const text = lock.click(action.action_id, action.block_id, body.user.id, owner);
      await respond({ response_type: 'ephemeral', replace_original: false, text });
    } catch (error) {
      log('error', 'Orchestrator button handling failed', { error: errorMessage(error) });
    }
  });
}

export interface IdleClick {
  alertId: string;
  choice: IdleChoice;
  userId: string;
}

/** Reads an idle alert's Snooze or Stop click from a `block_actions` payload (#341). */
export function toIdleClick(body: unknown, action: unknown): IdleClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const match = IDLE_ACTION.exec(str(a.action_id) ?? '');
  const alertId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  if (a.type !== 'button' || !match || !alertId || typeof user !== 'string') return undefined;
  return { alertId, choice: match[1] === 'stop' ? 'stop' : 'snooze', userId: user };
}

/** Handles the buttons on idle alerts (#341); only Nick's clicks count (T5). */
export function registerIdleActions(app: App, alerts: IdleAlerts, log: Logger): void {
  app.action(IDLE_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toIdleClick(body, action);
    if (!click) return;
    try {
      const outcome = alerts.decide(click.alertId, click.choice, click.userId);
      const reply = IDLE_REPLIES[outcome];
      if (reply)
        await respond({ response_type: 'ephemeral', replace_original: false, text: reply });
      else log('info', `idle alert ${outcome} by button`, { alert: click.alertId });
    } catch (error) {
      log('error', 'Slack idle alert button handling failed', { error: errorMessage(error) });
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Something went wrong; the reminders are unchanged. Try again, or see the broker log.',
      }).catch(() => undefined);
    }
  });
}

export interface ApprovalClick {
  approvalId: string;
  choice: 'approve' | 'deny';
  userId: string;
}

/** Reads an approval DM's Approve or Deny click from a `block_actions` payload (Phase 4). */
export function toApprovalClick(body: unknown, action: unknown): ApprovalClick | undefined {
  if (typeof action !== 'object' || action === null) return undefined;
  const a = action as Record<string, unknown>;
  const match = APPROVAL_ACTION.exec(str(a.action_id) ?? '');
  const approvalId = str(a.block_id);
  const user = (body as { user?: { id?: unknown } } | null)?.user?.id;
  if (a.type !== 'button' || !match || !approvalId || typeof user !== 'string') return undefined;
  return { approvalId, choice: match[1] === 'approve' ? 'approve' : 'deny', userId: user };
}

/**
 * Handles Approve and Deny on approval DMs (Phase 4). The approval comes
 * from the block ID and the choice from the action ID; only Nick's clicks
 * count. Acks first, then decides; a decision shows as the DM's edit, and
 * anything else gets an ephemeral reply.
 */
export function registerApprovalActions(app: App, approvals: Approvals, log: Logger): void {
  app.action(APPROVAL_ACTION, async ({ ack, body, action, respond }) => {
    await ack();
    const click = toApprovalClick(body, action);
    if (!click) return;
    try {
      const outcome = approvals.decideByButton(click.approvalId, click.choice, click.userId);
      const reply = APPROVAL_REPLIES[outcome];
      if (reply)
        await respond({ response_type: 'ephemeral', replace_original: false, text: reply });
      // Only a decision is logged: a stranger's click (not_you) is audited, never
      // logged, since its block ID is the clicker's own text.
      else if (outcome === 'approved' || outcome === 'denied')
        log('info', `${click.choice} sent to the app by button`, { approval: click.approvalId });
    } catch (error) {
      log('error', 'Slack approval button handling failed', { error: errorMessage(error) });
      await respond({
        response_type: 'ephemeral',
        replace_original: false,
        text: 'Something went wrong; nothing was decided. Answer in the app, or see the broker log.',
      }).catch(() => undefined);
    }
  });
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined;
}
