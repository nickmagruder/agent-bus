import { wasClipped } from '../shared/hook-protocol.ts';
import { redactSessionKeys } from '../shared/session-key.ts';
import { localTime } from './digest.ts';
import type { GitHubApi, PullRequestHead } from './github.ts';
import { sessionStyle } from './session-style.ts';
import { errorMessage, type Logger } from './log.ts';
import { mergeQuestionPr, requests, type PrRef } from './merge-question.ts';
import type { MessageEditor } from './questions.ts';
import { quote, urgentText, type IdleAlertHooks } from './service.ts';
import { DM_TARGET, type SessionRecord, type Store } from './store.ts';

/**
 * Idle alerts (#341): a session that ends its turn on a question to me and
 * then sits idle gets me a DM, repeated until I answer, snooze or stop it, or
 * the session moves on. The final message decides, so it works when the agent
 * forgets `ask_human`. Rows live in SQLite, so alerts survive a restart,
 * and a long outage sends one DM, not a backlog. Nothing is ever answered for me.
 * A question about merging a PR ends once GitHub says the PR is merged or
 * closed (#490).
 */
export const IDLE_ALERT = {
  /** The first DM goes out this long after the turn ended. */
  afterMs: 5 * 60_000,
  repeatMs: 30 * 60_000,
  snoozeMs: 2 * 60 * 60_000,
  /** When the session's hourly caps are reached, try again this much later. */
  retryMs: 5 * 60_000,
  /** No DMs from this local hour until `quietToHour`; the first tick after it sends. */
  quietFromHour: 22,
  quietToHour: 7,
  tickMs: 30_000,
} as const;

/** The buttons' `action_id`; the block ID is the alert's ID. */
export const IDLE_ACTION = /^agentbus_idle_(snooze|stop)$/;

export type IdleChoice = 'snooze' | 'stop';
export type IdleOutcome = 'snoozed' | 'stopped' | 'closed' | 'not_human';

/** Feedback for a click that changed nothing, shown only to the clicker. */
export const IDLE_REPLIES: Partial<Record<IdleOutcome, string>> = {
  closed: 'That session already moved on, or its reminders were stopped: nothing to change.',
  not_human: 'Only Nick can change these reminders.',
};

/** Longest question kept and shown. */
const QUESTION_CHARS = 300;

/** A `?` ending a line, with any `(yes/no)`, closing quotes, brackets or Markdown marks after it. */
const ASKS = /[?？]["'”’»)\]*_`~]*(?:\s*[([]y(?:es)?\s?\/\s?no?[)\]][*_]*)?$/iu;
/** A `?` ending any sentence, for text that isn't shown: `Deploy too? I would.` */
const ASKED = /[?？]["'”’)\]*_]*(?=\s|$)/u;
const HEADING = /^#{1,6}\s/;
const FENCE = /^\s*(?:`{3,}[^`]*|~{3,}.*)$/;

/** `- x`, `1. x`, `A) x`, `Option A: x`, `**Option B (recommended):** x`. */
const LIST_LINE =
  /^\s*(?:[-*•]|\**(?:(?:option|choice)\s+)?(?:[a-z]|\d{1,2})(?:\s\(recommended\))?[.):*]+)\s/i;
const RECOMMENDS =
  /^\W*(?:(?:I(?:['’]d| would)? |my )?(?:recommend|suggest)|I['’]d (?:pick|go with))/i;

/** A list of options, or a recommendation, that may follow the question itself. */
function followsQuestion(paragraph: string): boolean {
  return (
    RECOMMENDS.test(paragraph) ||
    paragraph.split('\n').every((line) => LIST_LINE.test(line) || /^\s{2,}\S/.test(line))
  );
}

/** Drops fenced code. Reads from the end, since a long message may be cut inside a block. */
function withoutCode(message: string): string {
  let inside = false;
  return message
    .split('\n')
    .reverse()
    .filter((line) => {
      if (!FENCE.test(line)) return !inside;
      inside = !inside;
      return false;
    })
    .reverse()
    .join('\n');
}

/**
 * The question a final message leaves me with: its last paragraph, when a line
 * of it ends in a question mark. Options and a recommendation below it are
 * skipped, and code and headings never ask. Undefined when the turn just
 * finished. Keys are blanked first: half of one, after the cut, would not be.
 * It starts with `…` when what was left out above it asks for something too, and
 * ends with one when options or a longer recommendation follow it.
 */
export function closingQuestion(message: string | undefined): string | undefined {
  const paragraphs = withoutCode(redactSessionKeys(message ?? ''))
    .trim()
    .split(/\n\s*\n/);
  const at = paragraphs.findLastIndex((part) => asks(part) || !followsQuestion(part));
  const last = paragraphs[at];
  const asking = last
    ?.split('\n')
    .map((line) => line.trim())
    .filter(lineAsks);
  if (!last || !asking?.length) return undefined;
  const whole = last.length <= QUESTION_CHARS;
  const shown = whole ? last : (asking.at(-1) ?? last);
  const above = paragraphs.slice(0, at);
  const below = paragraphs.slice(at + 1);
  if (!whole) {
    // Only the asking line is shown of a long paragraph.
    const lines = last.split('\n');
    const line = lines.findLastIndex((text) => text.trim() === shown);
    above.push(...lines.slice(0, line));
    below.unshift(...lines.slice(line + 1));
  }
  // What the hook cut out may have asked for anything.
  const more = wasClipped(message ?? '') || above.some(wantsMore) || introducesProse(above);
  const end = below.every(plainAdvice) ? '' : ' …';
  const room = QUESTION_CHARS - end.length;
  if (shown.length <= room && !more) return shown + end;
  return `…${shown.slice(1 - room)}${end}`;
}

/** Text above the question that asks for something too, or is the first half of a choice. */
function wantsMore(text: string): boolean {
  const lines = text.split('\n').filter((line) => !HEADING.test(line.trim()));
  const asked = asks(text) || lines.some((line) => ASKED.test(line));
  return asked || requests(text) || /(?:\bor|,)$/i.test(text.trim());
}

/** `I can do one of two things:` above a paragraph, not a list: a choice may be spelled out there. */
function introducesProse(above: readonly string[]): boolean {
  return above.some((text, i) => {
    const next = above[i + 1];
    return next !== undefined && /:[*_]*$/.test(text.trim()) && !LIST_LINE.test(next);
  });
}

/** A recommendation of one sentence that asks for nothing: no loss when it isn't shown. */
function plainAdvice(text: string): boolean {
  if (text.split('\n').some((line) => LIST_LINE.test(line))) return false;
  return RECOMMENDS.test(text) && !/[.!?:;]\s+\S/.test(text) && !requests(text);
}

function asks(paragraph: string): boolean {
  return paragraph.split('\n').some((line) => lineAsks(line.trim()));
}

function lineAsks(line: string): boolean {
  return ASKS.test(line) && !HEADING.test(line);
}

type AlertState = 'open' | 'moved' | 'ended' | 'answered' | 'stopped';
type Closed = Exclude<AlertState, 'open'>;

interface Alert {
  id: number;
  sessionId: string;
  question: string;
  armedAt: string;
  dueAt: string;
  postId: number | null;
}

type Row = Record<string, unknown>;

const CLOSED_NOTE: Record<Closed, string> = {
  moved: ':white_check_mark: The session moved on.',
  ended: ':information_source: The session ended.',
  answered: ':white_check_mark: You answered in Slack. The session reads it at its next turn.',
  stopped: ':no_bell: Reminders stopped. The session is still waiting.',
};

export class IdleAlerts implements IdleAlertHooks {
  private readonly store: Store;
  private readonly queue: { kick(): void };
  private readonly allowed: (session: SessionRecord) => boolean;
  private readonly humanUserId: string | undefined;
  private readonly editor: MessageEditor | undefined;
  private readonly github: Pick<GitHubApi, 'getPullRequest'> | undefined;
  private readonly repos: readonly string[];
  /** Alerts whose PR is being read on GitHub right now. */
  private readonly reading = new Set<number>();
  private stopped = false;
  private readonly log: Logger | undefined;
  private readonly now: () => Date;
  private readonly timeZone: string;
  private timer: NodeJS.Timeout | undefined;

  constructor(options: {
    store: Store;
    queue: { kick(): void };
    /** Whether the session's hourly caps leave room for an urgent DM. */
    allowed: (session: SessionRecord) => boolean;
    humanUserId?: string;
    editor?: MessageEditor;
    /** Reads the PR a question asks me to merge; without it every reminder is sent. */
    github?: Pick<GitHubApi, 'getPullRequest'> | undefined;
    /** The repos the broker may read (`owner/name`): a PR anywhere else is never looked up. */
    repos?: readonly string[];
    log?: Logger;
    now?: () => Date;
    timeZone?: string;
  }) {
    this.store = options.store;
    this.queue = options.queue;
    this.allowed = options.allowed;
    this.humanUserId = options.humanUserId;
    this.editor = options.editor;
    this.github = options.github;
    this.repos = options.repos ?? [];
    this.log = options.log;
    this.now = options.now ?? (() => new Date());
    this.timeZone = options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  /** Runs a tick now (alerts that came due while the broker was off) and then every `tickMs`. */
  start(tickMs: number = IDLE_ALERT.tickMs): void {
    const tick = () => {
      try {
        this.tick();
      } catch (error) {
        this.log?.('error', 'idle alert tick failed', { error: errorMessage(error) });
      }
    };
    tick();
    this.timer = setInterval(tick, tickMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    clearInterval(this.timer);
  }

  /** A turn ended: starts a fresh timer when its final message asks me something. */
  arm(session: SessionRecord, message: string | undefined): void {
    const question = closingQuestion(message);
    this.guarded(() => {
      this.closeOpen(session.id, 'moved');
      if (question === undefined) return;
      const now = this.now();
      this.store.db
        .prepare(
          `INSERT INTO idle_alerts (session_id, question, armed_at, due_at) VALUES (?, ?, ?, ?)`,
        )
        .run(session.id, question, now.toISOString(), later(now, 'afterMs'));
      this.audit(session.id, 'idle.armed', {});
    });
  }

  /** The session did something, or ended: its alert is over. */
  clear(sessionId: string, outcome: 'moved' | 'ended'): void {
    this.guarded(() => this.closeOpen(sessionId, outcome));
  }

  private closeOpen(sessionId: string, outcome: Closed): void {
    const alert = this.open('session_id = ?', sessionId)[0];
    if (alert) this.close(alert, outcome);
  }

  /** An error here must not cost the hook its key context or my replies. */
  private guarded(work: () => void): void {
    try {
      this.store.transaction(work);
    } catch (error) {
      this.log?.('error', 'idle alert update failed', { error: errorMessage(error) });
    }
  }

  /** Sends the DMs that are due; returns how many. One that waits for GitHub goes out later. */
  tick(): number {
    return this.run(this.open('1 = 1'));
  }

  private run(alerts: Alert[], prChecked = false): number {
    let sent = 0;
    for (const alert of alerts) {
      // One alert that fails must not hold up the others, or the DMs already queued.
      try {
        if (this.store.transaction(() => this.step(alert, prChecked))) sent++;
      } catch (error) {
        this.log?.('error', 'idle alert failed', { alert: alert.id, error: errorMessage(error) });
      }
    }
    if (sent > 0) this.queue.kick();
    return sent;
  }

  /**
   * My Snooze or Stop click. Only my clicks count (T5): anyone else's is
   * dropped and audited. Neither answers the question for the agent.
   */
  decide(alertId: string, choice: IdleChoice, userId: string): IdleOutcome {
    if (userId !== this.humanUserId) {
      this.store.appendEvent({
        kind: 'inbound.dropped',
        data: { reason: 'not_human', user: userId.slice(0, 40), via: 'idle_button' },
      });
      return 'not_human';
    }
    return this.store.transaction(() => {
      const alert = this.open('id = ?', Number(alertId))[0];
      if (!alert) return 'closed';
      if (choice === 'stop') {
        this.close(alert, 'stopped');
        return 'stopped';
      }
      this.setDue(alert, later(this.now(), 'snoozeMs'));
      this.audit(alert.sessionId, 'idle.snoozed', { alert: alert.id });
      this.settle(alert, `:zzz: Snoozed for ${IDLE_ALERT.snoozeMs / 3_600_000} hours.`);
      return 'snoozed';
    });
  }

  /**
   * Reads the PR a due reminder is about, outside the tick so that a slow
   * GitHub holds up no other session. Merged ends the alert, whenever that was:
   * nobody can merge it again. So does closed since the turn began. One closed
   * before that was closed when the session asked, so it may want it reopened.
   * Any other answer, or none, sends the reminder.
   */
  private async checkPr(alert: Alert, pr: PrRef): Promise<void> {
    if (this.reading.has(alert.id)) return;
    this.reading.add(alert.id);
    let head: PullRequestHead | null | undefined;
    try {
      head = await this.github?.getPullRequest(pr.repo, pr.number);
    } catch (error) {
      const data = { repo: pr.repo, pr: pr.number, error: errorMessage(error) };
      this.log?.('warn', 'could not read the PR of an idle question', data);
    } finally {
      this.reading.delete(alert.id);
    }
    if (this.stopped) return;
    // Read again: the session may have moved on meanwhile.
    const current = this.open('id = ?', alert.id);
    const since = Date.parse(this.turnStart(alert) || alert.armedAt);
    const over = head?.merged === true || Date.parse(head?.closedAt ?? '') >= since;
    if (head?.state !== 'closed' || !over) {
      this.run(current, true);
      return;
    }
    this.guarded(() => {
      if (current[0]) this.close(current[0], 'answered', prNote(pr, head.merged === true));
    });
  }

  /** One alert's turn in a tick; true when it queued a DM. */
  private step(alert: Alert, prChecked: boolean): boolean {
    const now = this.now();
    const session = this.store.getSession(alert.sessionId);
    if (!session) return false;
    if (this.answered(alert)) {
      this.close(alert, 'answered');
      return false;
    }
    const last = alert.postId === null ? undefined : this.store.getPost(alert.postId);
    const { hour } = localTime(now, this.timeZone);
    if (hour >= IDLE_ALERT.quietFromHour || hour < IDLE_ALERT.quietToHour) {
      // One Slack was too slow to take must not arrive in the night.
      if (last?.state === 'queued') {
        this.settle(alert, ':zzz: Held until the morning.', true);
        this.setDue(alert, now.toISOString());
      }
      return false;
    }
    if (alert.dueAt > now.toISOString() || last?.state === 'queued') return false;
    // The last DM may have gone out late, and one I got about an open question
    // or task, or an urgent notify, is the first alert: 30 minutes from there.
    const heard = [last?.sentAt, this.lastAsked(alert)].filter((at) => typeof at === 'string');
    const next = heard
      .map((at) => later(new Date(at), 'repeatMs'))
      .sort()
      .at(-1);
    if (next !== undefined && next > now.toISOString()) {
      this.setDue(alert, next);
      return false;
    }
    if (!this.allowed(session)) {
      this.setDue(alert, later(now, 'retryMs'));
      return false;
    }
    const pr = this.github && !prChecked && mergeQuestionPr(alert.question, this.repos);
    if (pr) {
      void this.checkPr(alert, pr).catch((error: unknown) => {
        this.log?.('error', 'idle alert failed', { alert: alert.id, error: errorMessage(error) });
      });
      return false;
    }
    this.settle(alert, ':repeat: Still waiting: reminded again below.');
    this.send(alert, session, now);
    return true;
  }

  private send(alert: Alert, session: SessionRecord, now: Date): void {
    const minutes = Math.round((now.getTime() - Date.parse(alert.armedAt)) / 60_000);
    const message = idleMessage(alert, session, minutes);
    const post = this.store.enqueue({
      target: DM_TARGET,
      sessionId: session.id,
      text: message.text,
      blocks: message.blocks,
      ...sessionStyle(this.store, session),
    });
    this.store.db
      .prepare(
        'UPDATE idle_alerts SET post_id = ?, sent_count = sent_count + 1, due_at = ? WHERE id = ?',
      )
      .run(post.id, later(now, 'repeatMs'), alert.id);
    // Counts towards the session's caps, like every DM.
    this.audit(session.id, 'notify', {
      urgency: 'urgent',
      route: 'dm',
      source: 'hook',
      hook: 'idle',
    });
  }

  /** When the turn that ended on the question began: its prompt, as far as hooks told. */
  private turnStart(alert: Alert): string {
    const row = this.store.db
      .prepare(
        `SELECT MAX(at) AS at FROM events
         WHERE session_id = ? AND kind = 'hook' AND at <= ?
           AND (json_extract(data, '$.event') = 'UserPromptSubmit' OR
                (json_extract(data, '$.event') = 'SessionStart' AND
                 json_extract(data, '$.source') IS NOT 'compact'))`,
      )
      .get(alert.sessionId, alert.armedAt) as Row;
    return typeof row.at === 'string' ? row.at : '';
  }

  /**
   * Whether I replied in the session's threads since the turn ended, or
   * answered an `ask_human` from that turn. An older question's answer is
   * about something else.
   */
  private answered(alert: Alert): boolean {
    const row = this.store.db
      .prepare(
        `SELECT 1 FROM inbox LEFT JOIN questions ON questions.id = inbox.question_id
           WHERE inbox.session_id = :session AND inbox.created_at >= :since
             AND (questions.id IS NULL OR questions.created_at >= :turn)
         UNION ALL
         SELECT 1 FROM questions
           WHERE session_id = :session AND state = 'answered' AND closed_at >= :since
             AND created_at >= :turn`,
      )
      .get({ session: alert.sessionId, since: alert.armedAt, turn: this.turnStart(alert) });
    return row !== undefined;
  }

  /** When I was last DMed about an open question or task of the session's, or by its urgent notify this turn. */
  private lastAsked(alert: Alert): string | undefined {
    const row = this.store.db
      .prepare(
        `SELECT MAX(at) AS at FROM (
           SELECT COALESCE(reminded_at, created_at) AS at FROM questions
             WHERE session_id = :session AND state = 'open'
           UNION ALL
           SELECT created_at FROM tasks
             WHERE created_by = :session AND approval = 'pending' AND state = 'submitted'
           UNION ALL
           SELECT at FROM events
             WHERE session_id = :session AND kind = 'notify' AND at >= :turn
               AND json_extract(data, '$.urgency') = 'urgent'
               AND json_extract(data, '$.source') = 'mcp')`,
      )
      .get({ session: alert.sessionId, turn: this.turnStart(alert) }) as Row;
    return typeof row.at === 'string' ? row.at : undefined;
  }

  /** `prClosed`: the note for a question that ended because its PR did. */
  private close(alert: Alert, state: Closed, prClosed?: string): void {
    this.store.db
      .prepare('UPDATE idle_alerts SET state = ?, closed_at = ? WHERE id = ?')
      .run(state, this.now().toISOString(), alert.id);
    this.audit(alert.sessionId, 'idle.closed', {
      alert: alert.id,
      state,
      ...(prClosed !== undefined && { reason: 'pr_closed' }),
    });
    this.settle(alert, prClosed ?? CLOSED_NOTE[state], true);
  }

  /** Swaps the last DM's buttons for a note; one not sent yet is dropped when the alert is over. */
  private settle(alert: Alert, note: string, over = false): void {
    const post = alert.postId === null ? undefined : this.store.getPost(alert.postId);
    if (!post) return;
    const blocks = [...(post.blocks?.slice(0, 1) ?? []), context(note)];
    // The text changes too: one being sent right now then gets a correcting edit.
    const text = `${alert.sessionId}: ${note}`;
    if (this.store.updateQueuedPost(post.id, text, blocks)) {
      if (over) this.store.dropQueuedPost(post.id, 'the session no longer waits');
    } else if (post.state === 'sent' && post.slackChannelId && post.slackTs) {
      this.editor?.update(post.slackChannelId, post.slackTs, text, blocks);
    }
  }

  private setDue(alert: Alert, dueAt: string): void {
    this.store.db.prepare('UPDATE idle_alerts SET due_at = ? WHERE id = ?').run(dueAt, alert.id);
  }

  private open(where: string, ...params: (string | number)[]): Alert[] {
    const rows = this.store.db
      .prepare(`SELECT * FROM idle_alerts WHERE state = 'open' AND ${where} ORDER BY due_at, id`)
      .all(...params) as Row[];
    return rows.map((row) => ({
      id: Number(row.id),
      sessionId: String(row.session_id),
      question: String(row.question),
      armedAt: String(row.armed_at),
      dueAt: String(row.due_at),
      postId: row.post_id === null ? null : Number(row.post_id),
    }));
  }

  private audit(sessionId: string, kind: string, data: Record<string, unknown>): void {
    const platform = this.store.getSession(sessionId)?.platform;
    this.store.appendEvent({ kind, sessionId, ...(platform ? { platform } : {}), data });
  }
}

function later(from: Date, delay: 'afterMs' | 'repeatMs' | 'snoozeMs' | 'retryMs'): string {
  return new Date(from.getTime() + IDLE_ALERT[delay]).toISOString();
}

/** Why the reminders ended: "derailleur PR 25 is merged". */
function prNote({ repo, number }: PrRef, merged: boolean): string {
  const name = `${repo.split('/')[1] ?? repo} PR ${number}`;
  return (
    `:white_check_mark: <https://github.com/${repo}/pull/${number}|${name}> is ` +
    `${merged ? 'merged' : 'closed without a merge'}, so there are no more reminders.`
  );
}

function context(text: string): unknown {
  return { type: 'context', elements: [{ type: 'mrkdwn', text }] };
}

function button(choice: IdleChoice, label: string, alert: number): unknown {
  return {
    type: 'button',
    action_id: `agentbus_idle_${choice}`,
    text: { type: 'plain_text', text: label, emoji: false },
    value: String(alert),
  };
}

/** The DM: who waits, on what, and the two buttons. */
function idleMessage(
  alert: Alert,
  session: SessionRecord,
  minutes: number,
): { text: string; blocks: unknown[] } {
  const body = urgentText(
    session,
    `:hourglass_flowing_sand: Its turn ended ${minutes} minutes ago on a question, and nothing ` +
      `has happened since:\n${quote(alert.question)}`,
  );
  return {
    text: body,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text: body } },
      {
        type: 'actions',
        block_id: String(alert.id),
        elements: [
          button('snooze', `Snooze ${IDLE_ALERT.snoozeMs / 3_600_000} h`, alert.id),
          button('stop', 'Stop reminding', alert.id),
        ],
      },
      context(
        'Answer in the app. A reply in this thread also stops the reminders, but the session ' +
          'reads it only at its next turn.',
      ),
    ],
  };
}
