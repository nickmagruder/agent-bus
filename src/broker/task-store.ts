import { randomBytes } from 'node:crypto';
import type { Platform } from '../shared/platform.ts';
import { canMoveTask, TERMINAL_TASK_STATES, type TaskState } from '../shared/task-states.ts';
import type { TaskWork, TaskWorkInput, UsageEstimate } from '../shared/task-usage.ts';
import { errorMessage, type Logger } from './log.ts';
import type { ReviewRefusal } from './review-tasks.ts';
import type { SessionRecord, Store } from './store.ts';
import { TaskAttempts, type AttemptOutcome, type AttemptSettings } from './task-attempts.ts';

/**
 * Phase 3 records (#57): tasks and task messages, on the broker's SQLite
 * store (migration 8). Every change to a task's state or approval is a
 * compare-and-swap written to the audit log in the same transaction, so two
 * agents racing for one task can't both win and nothing changes unrecorded.
 * Who may make which change (holder, creator, me) is the tools' rule (#59);
 * the store refuses only moves that make no sense (TASK_TRANSITIONS).
 */

export type TaskApproval = 'pending' | 'approved' | 'canceled' | 'expired';

export const TASK_KINDS = ['general', 'review'] as const;
export type TaskKind = (typeof TASK_KINDS)[number];

export interface ReviewAttempt {
  platform: Platform;
  route: 'session' | 'worker';
  startedAt: string;
  endedAt?: string;
  outcome?:
    | 'claimed'
    | 'completed'
    | 'skipped_queue'
    | 'skipped_quota'
    | 'skipped_unavailable'
    | 'claim_timeout'
    | 'review_timeout'
    | 'worker_failed';
}

export interface ReviewMetadata {
  repo: string;
  prNumber: number;
  headSha: string;
  authorPlatform: Platform;
  rule?: string;
  /** Why it waited for Nick instead of being auto-approved (#480). */
  refusal?: ReviewRefusal;
  attempts: ReviewAttempt[];
}

/**
 * What the creator says a task needs (#177, v15). Advisory: a spawned
 * worker always runs read-only in Wave 2, whatever this says (P5-7).
 */
export const TASK_MODES = ['read_only', 'workspace_edit'] as const;
export type TaskMode = (typeof TASK_MODES)[number];

/** A task's result: one A2A artifact with a text part and a URL part per link (grilling Q19). */
export interface TaskResult {
  text: string;
  links: string[];
}

/** A review's ID in its page's URL, or in its API URL. */
const REVIEW_ID = /(?:#pullrequestreview-|\/pulls\/\d+\/reviews\/)(\d+)/gi;

/**
 * The IDs of the GitHub reviews a result reports, by their URLs: those in its
 * links, or in its text if no link names one. So a text may cite an earlier
 * review next to its own link.
 */
export function reviewIdsIn({ text, links }: TaskResult): number[] {
  const idsOf = (from: string) => [
    ...new Set([...from.matchAll(REVIEW_ID)].map(([, id]) => Number(id))),
  ];
  const linked = idsOf(links.join('\n'));
  return linked.length > 0 ? linked : idsOf(text);
}

export interface TaskRecord {
  /** `t-` and 6 hex characters. */
  id: string;
  /** A2A `contextId`: the root task's ID, shared by a task and its sub-task. */
  contextId: string;
  parentId: string | null;
  /**
   * 0 for a task, 1 for its sub-task. The store records any depth; the hop
   * limit (D5) and loop refusal (Q18) are create_task's rules (#59).
   */
  hops: number;
  createdBy: string;
  title: string;
  brief: string;
  /** The named target, or null for "any session of targetPlatform in targetProject". */
  targetSession: string | null;
  targetPlatform: Platform;
  targetProject: string;
  /** The session that claimed it, while it's being worked on. */
  holder: string | null;
  state: TaskState;
  /** A2A status message: the last `update_task` note. */
  statusMessage: string | null;
  result: TaskResult | null;
  approval: TaskApproval;
  kind: TaskKind;
  review: ReviewMetadata | null;
  autoApproved: boolean;
  approvalExpiresAt: string;
  approvedAt: string | null;
  approvalPostId: number | null;
  slackChannelId: string | null;
  threadTs: string | null;
  /** Last sign of life from the holder, for the stuck flag (Q8). */
  holderSeenAt: string | null;
  /** When it was flagged stuck (holder silent > 4 h, Q8). */
  stuckAt: string | null;
  /** When it was flagged as waiting unclaimed (> 24 h, Q23). */
  waitingAt: string | null;
  createdAt: string;
  /** A2A status timestamp: the last change. */
  updatedAt: string;
  closedAt: string | null;
  /** The task's thread root in #agents (#61). */
  threadPostId: number | null;
  /** When the one approval reminder is due, and when it went out (#61). */
  approvalRemindAt: string | null;
  approvalRemindedAt: string | null;
  /** Lines mirrored into the task's thread so far (capped, Q17). */
  mirrored: number;
  /** The DM of the task's latest flag (stuck or waiting), and which flag it was (#61). */
  flagPostId: number | null;
  flagKind: TaskFlag | null;
  /** When it last became open to claim: approved, or given back (the waiting clock, Q23). */
  openSince: string | null;
  /** The creator's advisory mode (#177); `read_only` unless it asked otherwise. */
  mode: TaskMode;
  /** The model and effort a spawned worker should set (#177), each matching `MODEL_NAME`. */
  model?: string;
  effort?: string;
  /** What its creator said about the work (#273); each part null when not given. */
  work: TaskWork;
}

/** Stuck: its holder silent too long (Q8). Waiting: approved and unclaimed too long (Q23). */
export type TaskFlag = 'stuck' | 'waiting';

export interface NewTask {
  createdBy: string;
  title: string;
  brief: string;
  targetSession: string | null;
  targetPlatform: Platform;
  targetProject: string;
  /** The task the creator holds, set by the broker (Q4), never by the agent. */
  parentId?: string | null;
  approvalExpiresAt: Date;
  kind?: TaskKind;
  review?: ReviewMetadata;
  /** Checked by create_task (#177); `read_only` when left out. */
  mode?: TaskMode;
  model?: string;
  effort?: string;
  /** Checked by create_task (#273). */
  work?: TaskWorkInput;
  /** Created by the dispatcher in the creator's name (#409); only marks the audit entry. */
  dispatched?: boolean;
}

/** Who made a change: a session ID, me, the broker (expiry, stuck flags) or its dispatcher. */
export type TaskActor = string;
export const ACTOR = {
  nick: 'nick',
  broker: 'agent-bus',
  dispatcher: 'agent-bus-dispatcher',
} as const;

export interface TaskMove {
  from: TaskState;
  to: TaskState;
  by: TaskActor;
  /** The claiming session, for submitted → working. */
  holder?: string;
  /**
   * For moves out of working or input-required: the holder the caller read.
   * Checked in the same statement as the state, so a holder whose task was
   * released and claimed by another can't close it with a late call (ABA).
   */
  expectedHolder?: string;
  statusMessage?: string | null;
  result?: TaskResult | null;
  /** The model and effort the claimer runs with, for submitted → working (#273). */
  settings?: AttemptSettings | undefined;
}

/** States that have a holder: moves out of them check it (TaskMove.expectedHolder). */
const HELD_STATES: ReadonlySet<TaskState> = new Set(['working', 'input-required']);

/**
 * What a move does to the holder: a claim sets it, a release (back to
 * submitted) clears it, anything else keeps it (undefined).
 */
function holderAfter(move: TaskMove): string | null | undefined {
  if (move.to === 'submitted') return null;
  if (move.from === 'submitted' && move.to === 'working') return move.holder ?? null;
  return undefined;
}

/** How a move ends the holder's attempt (#273); undefined when it doesn't. */
function attemptOutcome(move: TaskMove): AttemptOutcome | undefined {
  if (!HELD_STATES.has(move.from)) return undefined;
  if (move.to === 'submitted') return 'released';
  if (move.to === 'completed' || move.to === 'failed' || move.to === 'canceled') return move.to;
  return undefined;
}

/** The fixed notices the broker writes (D3, Q21): never agent text. */
export type TaskNotice =
  | 'approved'
  | 'canceled'
  | 'input-required'
  | 'completed'
  | 'failed'
  | 'rejected'
  | 'unclaimed'
  | 'pr-closed';

export type TaskMessageSender = 'agent' | 'human';

export interface TaskMessageRecord {
  id: number;
  taskId: string;
  sender: TaskMessageSender;
  /** The sending session, stamped by the broker; null for my messages. */
  fromSession: string | null;
  slackUser: string | null;
  /** A2A role: `user` for the side that asked, `agent` for the side doing it. */
  role: 'user' | 'agent';
  body: string;
  slackChannelId: string | null;
  slackTs: string | null;
  createdAt: string;
}

export type NewTaskMessage =
  | { taskId: string; sender: 'agent'; fromSession: string; role: 'user' | 'agent'; body: string }
  | {
      taskId: string;
      sender: 'human';
      slackUser: string;
      role: 'user' | 'agent';
      body: string;
      slackChannelId: string;
      slackTs: string;
    };

export class TaskMoveError extends Error {
  constructor(from: TaskState, to: TaskState) {
    super(`A task can't move from ${from} to ${to}.`);
    this.name = 'TaskMoveError';
  }
}

type Row = Record<string, unknown>;

type AttemptListener = (platform: Platform) => void;

/**
 * Who is told when an attempt starts or ends (#273). Kept per database: the
 * broker makes several TaskStores over one Store, and any of them may move a task.
 */
const attemptListeners = new WeakMap<Store, { listener: AttemptListener; log: Logger }[]>();

type ChangeListener = (taskId: string) => void;
/** Who is told when a task's state, approval or target changes (#409); per database, as above. */
const changeListeners = new WeakMap<Store, { listener: ChangeListener; log: Logger }[]>();

/** The tasks of work items that aren't finished: what the lock holder may read (#409). */
const OPEN_WORK_TASKS_SQL = `SELECT task_id FROM work_item_tasks
  JOIN work_items ON work_items.id = work_item_tasks.work_item_id
  WHERE work_items.state IN ('queued', 'dispatched', 'reported', 'held')`;

/** What decides a session's pool: its platform, and its project unless it takes every project's tasks. */
export type PoolMember = Pick<SessionRecord, 'platform' | 'project' | 'crossProject'>;

/**
 * Whether a pool task is in this session's pool (D7, #301). The one rule for
 * seeing, claiming and being offered pool tasks; POOL_SQL is its SQL form.
 */
export function inPool(task: TaskRecord, session: PoolMember): boolean {
  return (
    task.targetSession === null &&
    task.targetPlatform === session.platform &&
    (session.crossProject || task.targetProject === session.project)
  );
}

/** `inPool` as a condition on `tasks`; its parameters come from `poolParams`. */
export const POOL_SQL =
  '(target_session IS NULL AND target_platform = ? AND (? = 1 OR target_project = ?))';

export function poolParams(session: PoolMember): [string, number, string] {
  return [session.platform, session.crossProject ? 1 : 0, session.project];
}

/**
 * Every session that created `task` or a task above it in its chain. None of
 * them is offered it or may claim it (#301, #455): work never comes back to a
 * session that handed it out.
 */
export function chainCreators(
  tasks: Pick<TaskStore, 'getTask'>,
  task: TaskRecord,
): ReadonlySet<string> {
  const creators = new Set<string>();
  for (let above: TaskRecord | undefined = task; above;) {
    creators.add(above.createdBy);
    above = above.parentId ? tasks.getTask(above.parentId) : undefined;
  }
  return creators;
}

/**
 * Every session that may not take `task`, so isn't offered it and can't claim
 * it: its chain's creators and, for a typed review, the sessions known to have
 * worked on its PR (#460).
 */
export function barredClaimers(
  tasks: Pick<TaskStore, 'getTask' | 'prWorkers'>,
  task: TaskRecord,
): ReadonlySet<string> {
  const barred = new Set(chainCreators(tasks, task));
  if (task.review) {
    for (const session of tasks.prWorkers(task.review)) barred.add(session);
  }
  return barred;
}

export class TaskStore {
  private readonly store: Store;
  private readonly now: () => Date;
  private readonly attempts: TaskAttempts;

  constructor(store: Store, now: () => Date = () => new Date()) {
    this.attempts = new TaskAttempts(store);
    this.store = store;
    this.now = now;
  }

  /**
   * The sessions that ever claimed a task whose result links this PR: they
   * worked on it (#460). Review tasks don't count, nor does a link to one of
   * the PR's reviews, so an earlier reviewer can review it again.
   */
  prWorkers({ repo, prNumber }: Pick<ReviewMetadata, 'repo' | 'prNumber'>): string[] {
    const link = new RegExp(
      `github\\.com/${repo.replaceAll('.', '\\.')}/pull/${String(prNumber)}(?!\\d|#pullrequestreview-)`,
      'i',
    );
    const rows = this.store.db
      .prepare(
        `SELECT a.session_id, t.result FROM tasks t
         JOIN task_attempts a ON a.task_id = t.id
         WHERE t.kind <> 'review' AND t.result LIKE ?`,
      )
      .all(`%/pull/${String(prNumber)}%`) as Row[];
    const worked = rows.filter((row) =>
      (JSON.parse(String(row.result)) as TaskResult).links.some((url) => link.test(url)),
    );
    return [...new Set(worked.map((row) => String(row.session_id)))];
  }

  /**
   * Calls `listener` with a task's platform whenever an attempt at it starts
   * or ends, through any TaskStore on the same Store. It runs after the move,
   * which it can't undo or fail. An outer transaction may still roll the move
   * back, so a listener must only do what is harmless then.
   */
  onAttempt(listener: AttemptListener, log: Logger): void {
    const listeners = attemptListeners.get(this.store) ?? [];
    attemptListeners.set(this.store, [...listeners, { listener, log }]);
  }

  private tellAttempt(platform: Platform): void {
    for (const { listener, log } of attemptListeners.get(this.store) ?? []) {
      try {
        listener(platform);
      } catch (error) {
        log('warn', 'could not follow up a task attempt', { platform, error: errorMessage(error) });
      }
    }
  }

  /**
   * Calls `listener` after a task's state, approval or target changes, inside
   * the change's transaction, so what it writes commits or rolls back with the
   * change. It can't undo or fail the change.
   */
  onChange(listener: ChangeListener, log: Logger): void {
    const listeners = changeListeners.get(this.store) ?? [];
    changeListeners.set(this.store, [...listeners, { listener, log }]);
  }

  private tellChange(task: string): void {
    for (const { listener, log } of changeListeners.get(this.store) ?? []) {
      try {
        listener(task);
      } catch (error) {
        log('warn', 'could not follow up a task change', { task, error: errorMessage(error) });
      }
    }
  }

  /** Records a new task (submitted, awaiting my approval) and audits it. */
  insertTask(task: NewTask): TaskRecord {
    return this.insertRow(task, false);
  }

  /** Records a new auto-approved task (submitted, approved by broker) and audits it. */
  insertAutoApprovedTask(task: NewTask): TaskRecord {
    return this.insertRow(task, true);
  }

  private insertRow(task: NewTask, autoApproved: boolean): TaskRecord {
    const kind = task.kind ?? 'general';
    const review = task.review ?? null;
    if ((kind === 'review') !== (review !== null)) {
      throw new Error('A task requires review metadata exactly when its kind is review');
    }
    if (autoApproved && kind !== 'review') {
      throw new Error('Only typed review tasks may be inserted as auto-approved');
    }
    return this.store.transaction(() => {
      const parent = task.parentId ? this.getTask(task.parentId) : undefined;
      if (task.parentId && !parent) throw new Error(`Unknown parent task ${task.parentId}`);
      const id = this.newTaskId();
      const at = this.timestamp();
      this.store.db
        .prepare(
          `INSERT INTO tasks
             (id, context_id, parent_id, hops, created_by, title, brief, target_session,
              target_platform, target_project, approval, auto_approved, approved_at, open_since,
              approval_expires_at, created_at, updated_at, mode, model, effort, kind, review_json,
              work_type, work_tier, issue_ref, estimate_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          parent?.contextId ?? id,
          parent?.id ?? null,
          parent ? parent.hops + 1 : 0,
          task.createdBy,
          task.title,
          task.brief,
          task.targetSession,
          task.targetPlatform,
          task.targetProject,
          autoApproved ? 'approved' : 'pending',
          autoApproved ? 1 : 0,
          autoApproved ? at : null,
          autoApproved ? at : null,
          task.approvalExpiresAt.toISOString(),
          at,
          at,
          task.mode ?? 'read_only',
          task.model ?? null,
          task.effort ?? null,
          kind,
          review === null ? null : JSON.stringify(review),
          task.work?.workType ?? null,
          task.work?.workTier ?? null,
          task.work?.issueRef ?? null,
          task.work?.estimate ? JSON.stringify(task.work.estimate) : null,
        );
      this.store.appendEvent({
        kind: 'task.created',
        sessionId: task.createdBy,
        data: {
          task: id,
          target: task.targetSession ?? `${task.targetPlatform}/${task.targetProject}`,
          parent: parent?.id ?? null,
          hops: parent ? parent.hops + 1 : 0,
          ...(task.dispatched && { by: ACTOR.dispatcher }),
        },
      });
      if (autoApproved) {
        this.store.appendEvent({
          kind: 'task.approval',
          sessionId: null,
          data: { task: id, from: 'pending', to: 'approved', by: ACTOR.broker },
        });
      }
      return found(this.getTask(id), id);
    });
  }

  getTask(id: string): TaskRecord | undefined {
    const row = this.store.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id) as
      Row | undefined;
    return row && toTask(row);
  }

  /**
   * Moves a task from `from` to `to` if it's still in `from` (compare and
   * swap); returns the updated task, or undefined when another change got
   * there first. The same statement also checks:
   * - a claim (submitted → working): the task is approved (D2), and sets the holder;
   * - a failure while unclaimed (submitted → failed): the task is an auto-approved review (#200);
   * - a move out of working or input-required: the holder is still
   *   `expectedHolder`, so a stale holder can't close a re-claimed task.
   * A release (back to submitted) clears the holder; a final state stamps
   * `closedAt` and clears the stuck and waiting flags. Throws TaskMoveError
   * for a move that's never allowed. Audited as `task.state`.
   */
  moveTask(id: string, move: TaskMove): TaskRecord | undefined {
    if (!canMoveTask(move.from, move.to)) throw new TaskMoveError(move.from, move.to);
    const claim = move.from === 'submitted' && move.to === 'working';
    if (claim && !move.holder) throw new Error('Claiming a task needs the holder');
    if (HELD_STATES.has(move.from) && !move.expectedHolder) {
      throw new Error(`Moving a task out of ${move.from} needs the holder it expects`);
    }
    const outcome = attemptOutcome(move);
    const moved = this.store.transaction(() => {
      const at = this.timestamp();
      const holder = holderAfter(move);
      const sets = ['state = ?', 'updated_at = ?'];
      const values: (string | null)[] = [move.to, at];
      if (holder !== undefined) {
        sets.push('holder = ?', 'holder_seen_at = ?');
        values.push(holder, holder ? at : null);
      }
      if (move.to === 'submitted') {
        // Given back: open to claim again from now (the waiting clock).
        sets.push('open_since = ?');
        values.push(at);
      }
      if (move.statusMessage !== undefined) {
        sets.push('status_message = ?');
        values.push(move.statusMessage);
      }
      if (move.result !== undefined) {
        sets.push('result = ?');
        values.push(move.result ? JSON.stringify(move.result) : null);
      }
      if (TERMINAL_TASK_STATES.has(move.to)) {
        sets.push('closed_at = ?');
        values.push(at);
      }
      if (
        move.to === 'submitted' ||
        move.from === 'submitted' ||
        TERMINAL_TASK_STATES.has(move.to)
      ) {
        // A claim or release starts the stuck and waiting clocks over; a
        // closed task is neither.
        sets.push('stuck_at = NULL', 'waiting_at = NULL');
      }
      const where = ['id = ?', 'state = ?'];
      const whereValues: string[] = [id, move.from];
      if (claim) where.push("approval = 'approved'");
      // Only an auto-approved review fails unclaimed: no reviewer had room (#200).
      if (move.from === 'submitted' && move.to === 'failed') where.push('auto_approved = 1');
      if (HELD_STATES.has(move.from)) {
        where.push('holder = ?');
        whereValues.push(move.expectedHolder ?? '');
      }
      const changed = this.store.db
        .prepare(`UPDATE tasks SET ${sets.join(', ')} WHERE ${where.join(' AND ')}`)
        .run(...values, ...whereValues).changes;
      if (changed === 0) return undefined;
      this.store.appendEvent({
        kind: 'task.state',
        sessionId: isSession(move.by) ? move.by : null,
        data: { task: id, from: move.from, to: move.to, by: move.by },
      });
      const task = found(this.getTask(id), id);
      if (claim && move.holder) {
        this.attempts.start({ id, platform: task.targetPlatform }, move.holder, at, move.settings);
      }
      if (outcome && move.expectedHolder) {
        this.attempts.end(id, move.expectedHolder, at, outcome);
      }
      this.tellChange(id);
      return task;
    });
    if (moved && (claim || outcome)) this.tellAttempt(moved.targetPlatform);
    return moved;
  }

  /** Auto-approved reviews that aren't finished, oldest first (#200, Task 4b). */
  listOpenAutoReviewTasks(): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE auto_approved = 1 AND kind = 'review'
           AND state IN ('submitted', 'working', 'input-required')
         ORDER BY created_at, id`,
      )
      .all() as Row[];
    return rows.map(toTask);
  }

  /**
   * The other completed review tasks of a review task's PR, to tell whose a
   * GitHub review is. Leaves out a review approved by hand that a worker did
   * (#333): its result is the worker's text, so a review that names is only
   * cited. A closed task keeps its holder, and tasks are never deleted.
   */
  completedReviewsOfPr(task: TaskRecord): TaskRecord[] {
    if (!task.review) return [];
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE kind = 'review' AND state = 'completed' AND id <> ?
           AND lower(json_extract(review_json, '$.repo')) = lower(?)
           AND json_extract(review_json, '$.prNumber') = ?
           AND NOT (auto_approved = 0 AND EXISTS (
             SELECT 1 FROM sessions WHERE sessions.id = tasks.holder AND surface = 'worker'))`,
      )
      .all(task.id, task.review.repo, task.review.prNumber) as Row[];
    return rows.map(toTask);
  }

  /** Whether a GitHub review already completed another task: one review, one task (#321). */
  reviewTaken(task: TaskRecord, reviewId: number): boolean {
    return this.completedReviewsOfPr(task).some(
      ({ result }) => result !== null && reviewIdsIn(result).includes(reviewId),
    );
  }

  /**
   * When a held task's holder last claimed it, from the audit log: its notes
   * and state changes don't move this, unlike `holderSeenAt` and `updatedAt`.
   */
  claimedAt(id: string, holder: string): string | undefined {
    const row = this.store.db
      .prepare(
        `SELECT at FROM events WHERE session_id = ? AND kind = 'task.state'
           AND json_extract(data, '$.task') = ? AND json_extract(data, '$.from') = 'submitted'
           AND json_extract(data, '$.to') = 'working'
         ORDER BY id DESC LIMIT 1`,
      )
      .get(holder, id) as Row | undefined;
    return row && String(row.at);
  }

  /**
   * Adds to an open auto-approved review's attempts if it still has
   * `expectedAttemptCount` of them (compare and swap); undefined when
   * another change got there first.
   */
  recordReviewAttempts(
    id: string,
    expectedAttemptCount: number,
    ...attempts: ReviewAttempt[]
  ): TaskRecord | undefined {
    return this.store.transaction(() => {
      const review = this.getTask(id)?.review;
      if (!review) return undefined;
      const changed = this.store.db
        .prepare(
          `UPDATE tasks SET review_json = ?, updated_at = ?
           WHERE id = ? AND auto_approved = 1
             AND state IN ('submitted', 'working', 'input-required')
             AND json_array_length(review_json, '$.attempts') = ?`,
        )
        .run(
          JSON.stringify({ ...review, attempts: [...review.attempts, ...attempts] }),
          this.timestamp(),
          id,
          expectedAttemptCount,
        ).changes;
      return changed === 0 ? undefined : found(this.getTask(id), id);
    });
  }

  /**
   * Sends an unclaimed auto-approved review to the next platform's pool and
   * records why (#200, Task 4b): `attempts` holds the one that ended and any
   * platform skipped on the way. The same compare and swap as
   * `recordReviewAttempts`. The claim clock starts over, and the named
   * session, model, effort and estimate go: they were for the platform it leaves.
   * TaskEvents.reviewFallback audits the change.
   */
  advanceReviewTarget(
    id: string,
    expectedAttemptCount: number,
    nextPlatform: Platform,
    ...attempts: ReviewAttempt[]
  ): TaskRecord | undefined {
    return this.store.transaction(() => {
      const task = this.getTask(id);
      if (task?.state !== 'submitted') return undefined;
      if (!this.recordReviewAttempts(id, expectedAttemptCount, ...attempts)) return undefined;
      const at = this.timestamp();
      this.store.db
        .prepare(
          `UPDATE tasks SET target_platform = ?, target_session = NULL, model = NULL,
             effort = NULL, estimate_json = NULL, open_since = ?, updated_at = ? WHERE id = ?`,
        )
        .run(nextPlatform, at, at, id);
      return found(this.getTask(id), id);
    });
  }

  /**
   * Opens an unclaimed auto-approved review sent to a named session to its
   * platform's pool, so a worker can take it (#315). Undefined when it was
   * claimed, closed or already a pool task.
   */
  openReviewToPool(id: string): TaskRecord | undefined {
    const changed = this.store.db
      .prepare(
        `UPDATE tasks SET target_session = NULL, updated_at = ?
         WHERE id = ? AND state = 'submitted' AND auto_approved = 1
           AND target_session IS NOT NULL`,
      )
      .run(this.timestamp(), id).changes;
    return changed === 0 ? undefined : found(this.getTask(id), id);
  }

  /**
   * Completes an unclaimed auto-approved review whose review turned up after
   * its reviewer ran out of time (#200). Broker-only, and apart from
   * `moveTask`: every other task completes from working. Compare and swap;
   * undefined when it was claimed or closed first. Audited as `task.state`.
   */
  completeUnclaimedReview(
    id: string,
    statusMessage: string,
    result: TaskResult,
  ): TaskRecord | undefined {
    return this.store.transaction(() => {
      const at = this.timestamp();
      const changed = this.store.db
        .prepare(
          `UPDATE tasks SET state = 'completed', status_message = ?, result = ?,
             updated_at = ?, closed_at = ?
           WHERE id = ? AND state = 'submitted' AND auto_approved = 1`,
        )
        .run(statusMessage, JSON.stringify(result), at, at, id).changes;
      if (changed === 0) return undefined;
      this.store.appendEvent({
        kind: 'task.state',
        sessionId: null,
        data: { task: id, from: 'submitted', to: 'completed', by: ACTOR.broker },
      });
      return found(this.getTask(id), id);
    });
  }

  /**
   * Decides a pending approval (compare and swap on `pending` and on the task
   * still being submitted); undefined when it was already decided or the task
   * moved on. Canceling or expiring the approval cancels the task in the same
   * transaction, so a refused task can never look claimable. Audited as
   * `task.approval` (and `task.state` when the task is canceled).
   */
  decideApproval(
    id: string,
    to: Exclude<TaskApproval, 'pending'>,
    by: TaskActor,
  ): TaskRecord | undefined {
    return this.store.transaction(() => {
      const at = this.timestamp();
      const approved = to === 'approved';
      const changed = this.store.db
        .prepare(
          `UPDATE tasks SET approval = ?, approved_at = ?, open_since = ?, updated_at = ?,
             state = ?, closed_at = ?, stuck_at = NULL, waiting_at = NULL
           WHERE id = ? AND approval = 'pending' AND state = 'submitted'`,
        )
        .run(
          to,
          approved ? at : null,
          approved ? at : null,
          at,
          approved ? 'submitted' : 'canceled',
          approved ? null : at,
          id,
        ).changes;
      if (changed === 0) return undefined;
      const sessionId = isSession(by) ? by : null;
      this.store.appendEvent({
        kind: 'task.approval',
        sessionId,
        data: { task: id, from: 'pending', to, by },
      });
      if (!approved) {
        this.store.appendEvent({
          kind: 'task.state',
          sessionId,
          data: { task: id, from: 'submitted', to: 'canceled', by },
        });
      }
      this.tellChange(id);
      return found(this.getTask(id), id);
    });
  }

  /**
   * Sends a task flagged as waiting (Q23) to another pool in its project
   * (#202), back to waiting for my approval, so the new target can't see it
   * until I approve it again. Compare and swap; undefined when it was
   * claimed, closed or re-routed first. Never an auto-approved review.
   *
   * The model, effort and estimate were for the platform it leaves, so they
   * go when the platform changes. The flag's record goes too: its DM is
   * finished, and a later flag gets its own. So do the old pool's offers: a
   * session is offered a task once, and it may come back to that pool. Unread
   * messages go too, except the creator's: one would show the old target the
   * task, though it can no longer claim it.
   */
  rerouteTask(
    id: string,
    platform: Platform,
    by: TaskActor,
    approvalExpiresAt: Date,
  ): TaskRecord | undefined {
    return this.store.transaction(() => {
      const before = this.getTask(id);
      if (!before) return undefined;
      const same = before.targetPlatform === platform ? 1 : 0;
      const changed = this.store.db
        .prepare(
          `UPDATE tasks SET target_platform = ?, target_session = NULL,
             model = IIF(?, model, NULL), effort = IIF(?, effort, NULL),
             estimate_json = IIF(?, estimate_json, NULL),
             approval = 'pending', approved_at = NULL, open_since = NULL,
             approval_expires_at = ?, approval_reminded_at = NULL,
             waiting_at = NULL, flag_kind = NULL, flag_post_id = NULL, updated_at = ?
           WHERE id = ? AND approval = 'approved' AND state = 'submitted'
             AND waiting_at IS NOT NULL AND auto_approved = 0`,
        )
        .run(
          platform,
          same,
          same,
          same,
          approvalExpiresAt.toISOString(),
          this.timestamp(),
          id,
        ).changes;
      if (changed === 0) return undefined;
      this.store.db
        .prepare(
          `DELETE FROM task_inbox WHERE task_id = ? AND (kind = 'offer'
             OR (kind = 'message' AND delivered_at IS NULL AND session_id != ?))`,
        )
        .run(id, before.createdBy);
      this.store.appendEvent({
        kind: 'task.rerouted',
        sessionId: isSession(by) ? by : null,
        data: {
          task: id,
          from: before.targetSession ?? before.targetPlatform,
          to: platform,
          by,
        },
      });
      this.tellChange(id);
      return found(this.getTask(id), id);
    });
  }

  /**
   * Adds a message to a task's discussion; audited as `task.message`
   * (without the body). One of my Slack messages is stored once: a Slack
   * retry of the same channel and ts returns the stored message and changes
   * nothing.
   */
  addTaskMessage(message: NewTaskMessage): TaskMessageRecord {
    return this.store.transaction(() => {
      const at = this.timestamp();
      const human = message.sender === 'human';
      if (human) {
        const existing = this.store.db
          .prepare('SELECT * FROM task_messages WHERE slack_channel_id = ? AND slack_ts = ?')
          .get(message.slackChannelId, message.slackTs) as Row | undefined;
        if (existing) return toTaskMessage(existing);
      }
      const result = this.store.db
        .prepare(
          `INSERT INTO task_messages
             (task_id, sender, from_session, slack_user, role, body, slack_channel_id, slack_ts, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          message.taskId,
          message.sender,
          human ? null : message.fromSession,
          human ? message.slackUser : null,
          message.role,
          message.body,
          human ? message.slackChannelId : null,
          human ? message.slackTs : null,
          at,
        );
      const id = Number(result.lastInsertRowid);
      this.store.db.prepare('UPDATE tasks SET updated_at = ? WHERE id = ?').run(at, message.taskId);
      this.store.appendEvent({
        kind: 'task.message',
        sessionId: human ? null : message.fromSession,
        data: { task: message.taskId, message: id, sender: message.sender, role: message.role },
      });
      return found(this.taskMessage(id), String(id));
    });
  }

  /**
   * A progress note from the holder without a state change: sets the status
   * message and marks the holder as seen (for the stuck flag, Q8). Compare
   * and swap on the holder and a held state; undefined when either changed.
   * Audited as `task.note` (without the note).
   */
  noteTask(id: string, holder: string, note: string): TaskRecord | undefined {
    return this.store.transaction(() => {
      const at = this.timestamp();
      const changed = this.store.db
        .prepare(
          `UPDATE tasks SET status_message = ?, holder_seen_at = ?, updated_at = ?, stuck_at = NULL
           WHERE id = ? AND holder = ? AND state IN ('working', 'input-required')`,
        )
        .run(note, at, at, id, holder).changes;
      if (changed === 0) return undefined;
      this.store.appendEvent({ kind: 'task.note', sessionId: holder, data: { task: id } });
      return found(this.getTask(id), id);
    });
  }

  /**
   * Queues one of the fixed broker notices (D3, Q21) for a session: a pointer
   * in its task inbox, delivered by #60. Audited as `task.notice`.
   */
  addNotice(sessionId: string, taskId: string, notice: TaskNotice): void {
    this.store.transaction(() => {
      this.store.db
        .prepare(
          `INSERT INTO task_inbox (session_id, task_id, kind, notice, created_at)
           VALUES (?, ?, 'notice', ?, ?)`,
        )
        .run(sessionId, taskId, notice, this.timestamp());
      this.store.appendEvent({
        kind: 'task.notice',
        sessionId,
        data: { task: taskId, notice },
      });
    });
  }

  /** Whether a session was ever sent this notice about a task, read or not. */
  hasNotice(sessionId: string, taskId: string, notice: TaskNotice): boolean {
    const row = this.store.db
      .prepare('SELECT 1 FROM task_inbox WHERE session_id = ? AND task_id = ? AND notice = ?')
      .get(sessionId, taskId, notice);
    return row !== undefined;
  }

  /** Points a session at a new message on a task (#60). */
  addMessagePointer(sessionId: string, taskId: string, messageId: number): void {
    this.store.db
      .prepare(
        `INSERT INTO task_inbox (session_id, task_id, kind, message_id, created_at)
         VALUES (?, ?, 'message', ?, ?)`,
      )
      .run(sessionId, taskId, messageId, this.timestamp());
  }

  /** Agents' messages on a task so far, for the per-task cap (Q17); Nick's replies don't count. */
  countMessages(taskId: string): number {
    const row = this.store.db
      .prepare("SELECT COUNT(*) AS n FROM task_messages WHERE task_id = ? AND sender = 'agent'")
      .get(taskId) as Row;
    return Number(row.n);
  }

  /** A session's queued notices, oldest first. */
  notices(sessionId: string): { taskId: string; notice: TaskNotice }[] {
    const rows = this.store.db
      .prepare(
        `SELECT task_id, notice FROM task_inbox WHERE session_id = ? AND kind = 'notice'
         ORDER BY id`,
      )
      .all(sessionId) as Row[];
    return rows.map((row) => ({ taskId: String(row.task_id), notice: row.notice as TaskNotice }));
  }

  /** Records a task's Slack posts: its thread root, its approval DM, and when to remind me (#61). */
  setSlackPosts(
    id: string,
    posts: { threadPostId: number | null; approvalPostId: number; approvalRemindAt: Date },
  ): void {
    this.store.db
      .prepare(
        `UPDATE tasks SET thread_post_id = ?, approval_post_id = ?, approval_remind_at = ?
         WHERE id = ?`,
      )
      .run(posts.threadPostId, posts.approvalPostId, posts.approvalRemindAt.toISOString(), id);
  }

  /** Auto-approved tasks have a thread root without an approval DM or reminder. */
  setThreadPost(taskId: string, threadPostId: number): void {
    this.store.db
      .prepare('UPDATE tasks SET thread_post_id = ? WHERE id = ?')
      .run(threadPostId, taskId);
  }

  /** Every task shown on one approval DM (one, unless batched), in creation order. */
  tasksOnApprovalPost(postId: number): TaskRecord[] {
    const rows = this.store.db
      .prepare('SELECT * FROM tasks WHERE approval_post_id = ? ORDER BY rowid')
      .all(postId) as Row[];
    return rows.map(toTask);
  }

  /** Tasks still awaiting my approval whose one reminder is due. */
  dueApprovalReminders(now: Date): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE approval = 'pending' AND state = 'submitted'
           AND approval_reminded_at IS NULL AND approval_remind_at <= ?
         ORDER BY approval_remind_at, id`,
      )
      .all(now.toISOString()) as Row[];
    return rows.map(toTask);
  }

  /** Marks the reminder sent; false if another tick already did (compare and swap). */
  markApprovalReminded(id: string): boolean {
    return (
      this.store.db
        .prepare(
          'UPDATE tasks SET approval_reminded_at = ? WHERE id = ? AND approval_reminded_at IS NULL',
        )
        .run(this.timestamp(), id).changes === 1
    );
  }

  /** Tasks whose approval wait (8 h, Q15) has run out. */
  dueApprovalExpiries(now: Date): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE approval = 'pending' AND state = 'submitted'
           AND approval_expires_at <= ? ORDER BY approval_expires_at, id`,
      )
      .all(now.toISOString()) as Row[];
    return rows.map(toTask);
  }

  /**
   * Counts one more line mirrored into a task's thread, if it's still under
   * `cap`; false once the cap is reached (Q17).
   */
  countMirrored(id: string, cap: number): boolean {
    return (
      this.store.db
        .prepare('UPDATE tasks SET mirrored = mirrored + 1 WHERE id = ? AND mirrored < ?')
        .run(id, cap).changes === 1
    );
  }

  /** Counts one more mirrored line only if exactly `at` were counted (the one "no more notes" line). */
  countMirroredAt(id: string, at: number): boolean {
    return (
      this.store.db
        .prepare('UPDATE tasks SET mirrored = mirrored + 1 WHERE id = ? AND mirrored = ?')
        .run(id, at).changes === 1
    );
  }

  /** Tasks a session holds and is still working on (working or input-required), newest first. */
  heldTasks(sessionId: string): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE holder = ? AND state IN ('working', 'input-required')
         ORDER BY updated_at DESC, id`,
      )
      .all(sessionId) as Row[];
    return rows.map(toTask);
  }

  /**
   * Open (not final) tasks for one target: a named session, or a platform +
   * project pool. A task flagged as waiting (Q23) doesn't count: nobody there
   * is taking it, and it must not keep new tasks out (#202).
   */
  countOpenForTarget(
    target: { session: string } | { platform: Platform; project: string },
    creatorPlatform: Platform,
  ): number {
    // Open: not final. A canceled or expired approval already canceled the
    // task (decideApproval), so it doesn't count. Only tasks from the
    // creator's platform count, so one platform can't block another's.
    const open = `tasks.state NOT IN ('completed', 'failed', 'canceled', 'rejected')
      AND NOT (tasks.state = 'submitted' AND tasks.waiting_at IS NOT NULL)
      AND sessions.platform = ?`;
    const from = 'FROM tasks JOIN sessions ON sessions.id = tasks.created_by';
    const row =
      'session' in target
        ? this.store.db
            .prepare(`SELECT COUNT(*) AS n ${from} WHERE tasks.target_session = ? AND ${open}`)
            .get(target.session, creatorPlatform)
        : this.store.db
            .prepare(
              `SELECT COUNT(*) AS n ${from} WHERE tasks.target_session IS NULL
               AND tasks.target_platform = ? AND tasks.target_project = ? AND ${open}`,
            )
            .get(target.platform, target.project, creatorPlatform);
    return Number((row as Row).n);
  }

  /** Tasks created by sessions of one platform that still wait for my approval. */
  countAwaitingApproval(creatorPlatform: Platform): number {
    const row = this.store.db
      .prepare(
        `SELECT COUNT(*) AS n FROM tasks JOIN sessions ON sessions.id = tasks.created_by
         WHERE sessions.platform = ? AND tasks.approval = 'pending' AND tasks.state = 'submitted'`,
      )
      .get(creatorPlatform) as Row;
    return Number(row.n);
  }

  /**
   * The tasks a session may see, most recently changed first (#59, T7): ones
   * it created or holds; approved ones named for it; and approved, unclaimed
   * ones in its pool (POOL_SQL). Nothing else. Open tasks come before closed
   * ones, so old closed work can't push an open task past `limit` (#301).
   * `overseer`: also every task of an open work item, for the holder of the
   * Orchestrator lock (#409).
   */
  visibleTasks(
    session: PoolMember & { id: string },
    limit: number,
    overseer = false,
  ): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE created_by = ? OR holder = ?
           OR (approval = 'approved' AND (target_session = ?
             OR (${POOL_SQL} AND state = 'submitted')))
           ${overseer ? `OR id IN (${OPEN_WORK_TASKS_SQL})` : ''}
         ORDER BY state NOT IN ('submitted', 'working', 'input-required'),
           updated_at DESC, id LIMIT ?`,
      )
      .all(session.id, session.id, session.id, ...poolParams(session), limit) as Row[];
    return rows.map(toTask);
  }

  /** Whether the task belongs to a work item that isn't finished (#409). */
  hasOpenWorkItem(id: string): boolean {
    return (
      this.store.db.prepare(`${OPEN_WORK_TASKS_SQL} AND task_id = ? LIMIT 1`).get(id) !== undefined
    );
  }

  /**
   * Held tasks whose holder has shown no sign of life since `cutoff`: no
   * claim or note on the task (`holder_seen_at`) and no tool call or hook
   * from its session (`last_seen_at`, which its messages and moves also
   * touch). Not yet flagged (Q8). A worker whose newest run is hibernating
   * or hibernated is waiting on Nick, not stuck (#177, Task 6). An
   * auto-approved review never flags: ReviewRouter moves it on (#200).
   */
  dueStuckFlags(cutoff: Date): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT tasks.* FROM tasks JOIN sessions ON sessions.id = tasks.holder
         WHERE tasks.state IN ('working', 'input-required') AND tasks.stuck_at IS NULL
           AND tasks.auto_approved = 0
           AND COALESCE(tasks.holder_seen_at, tasks.updated_at) < ?
           AND sessions.last_seen_at < ?
           AND NOT EXISTS (
             SELECT 1 FROM worker_runs AS run
             WHERE run.session_id = tasks.holder AND run.state IN ('hibernating', 'hibernated')
               AND run.rowid = (SELECT MAX(rowid) FROM worker_runs WHERE session_id = tasks.holder))
         ORDER BY tasks.updated_at, tasks.id`,
      )
      .all(cutoff.toISOString(), cutoff.toISOString()) as Row[];
    return rows.map(toTask);
  }

  /** Flagged-stuck tasks whose holder has shown a sign of life since `cutoff`. */
  revivedStuckFlags(cutoff: Date): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT tasks.* FROM tasks JOIN sessions ON sessions.id = tasks.holder
         WHERE tasks.state IN ('working', 'input-required') AND tasks.stuck_at IS NOT NULL
           AND (COALESCE(tasks.holder_seen_at, tasks.updated_at) >= ? OR sessions.last_seen_at >= ?)
         ORDER BY tasks.id`,
      )
      .all(cutoff.toISOString(), cutoff.toISOString()) as Row[];
    return rows.map(toTask);
  }

  /**
   * Approved tasks open to claim since before `cutoff` (Q23), not yet
   * flagged. The clock runs from approval or the last give-back; messages
   * and replies don't reset it. Never an auto-approved review (#200).
   */
  dueWaitingFlags(cutoff: Date): TaskRecord[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE approval = 'approved' AND state = 'submitted'
           AND auto_approved = 0
           AND waiting_at IS NULL AND COALESCE(open_since, approved_at, updated_at) < ?
         ORDER BY updated_at, id`,
      )
      .all(cutoff.toISOString()) as Row[];
    return rows.map(toTask);
  }

  /**
   * Sets a flag if the task is still in the state the flag is about and not
   * flagged yet (compare and swap); audited as `task.flagged`. Returns the
   * flagged task, or undefined when something changed first.
   */
  setFlag(id: string, flag: TaskFlag): TaskRecord | undefined {
    const at = this.timestamp();
    const sql =
      flag === 'stuck'
        ? `UPDATE tasks SET stuck_at = ?, flag_kind = 'stuck'
           WHERE id = ? AND stuck_at IS NULL AND state IN ('working', 'input-required')`
        : `UPDATE tasks SET waiting_at = ?, flag_kind = 'waiting'
           WHERE id = ? AND waiting_at IS NULL AND state = 'submitted' AND approval = 'approved'`;
    return this.store.transaction(() => {
      if (this.store.db.prepare(sql).run(at, id).changes === 0) return undefined;
      this.store.appendEvent({ kind: 'task.flagged', data: { task: id, flag } });
      return found(this.getTask(id), id);
    });
  }

  /** Clears a stuck flag whose holder came back; audited as `task.unflagged`. */
  clearStuck(id: string): TaskRecord | undefined {
    return this.store.transaction(() => {
      const changed = this.store.db
        .prepare('UPDATE tasks SET stuck_at = NULL WHERE id = ? AND stuck_at IS NOT NULL')
        .run(id).changes;
      if (changed === 0) return undefined;
      this.store.appendEvent({ kind: 'task.unflagged', data: { task: id, flag: 'stuck' } });
      return found(this.getTask(id), id);
    });
  }

  /** Records the DM sent for a task's latest flag. */
  setFlagPost(id: string, postId: number): void {
    this.store.db.prepare('UPDATE tasks SET flag_post_id = ? WHERE id = ?').run(postId, id);
  }

  /** The task whose thread root is this Slack post (for routing my replies there, #61). */
  findByThread(slackChannelId: string, threadTs: string): TaskRecord | undefined {
    const row = this.store.db
      .prepare('SELECT * FROM tasks WHERE slack_channel_id = ? AND thread_ts = ?')
      .get(slackChannelId, threadTs) as Row | undefined;
    return row && toTask(row);
  }

  /** One of my Slack messages already stored on a task (a Slack retry of it). */
  findSlackMessage(slackChannelId: string, slackTs: string): TaskMessageRecord | undefined {
    const row = this.store.db
      .prepare('SELECT * FROM task_messages WHERE slack_channel_id = ? AND slack_ts = ?')
      .get(slackChannelId, slackTs) as Row | undefined;
    return row && toTaskMessage(row);
  }

  /**
   * Of these messages, mine whose every recipient has now read it: the ones
   * that earn their ✅. A pointer counts once delivered, except a Stop-hook
   * delivery the app hasn't confirmed yet, or a worker's resumed turn that
   * hasn't ended (#177): either can still be put back.
   */
  fullyDeliveredReplies(messageIds: readonly number[]): TaskMessageRecord[] {
    if (messageIds.length === 0) return [];
    const rows = this.store.db
      .prepare(
        `SELECT * FROM task_messages m
         WHERE m.id IN (${messageIds.map(() => '?').join(', ')}) AND m.sender = 'human'
           AND NOT EXISTS (SELECT 1 FROM task_inbox i
                           WHERE i.message_id = m.id
                             AND (i.delivered_at IS NULL
                                  OR i.delivered_via IN ('stop_hook', 'worker_resume')))
         ORDER BY m.id`,
      )
      .all(...messageIds) as Row[];
    return rows.map(toTaskMessage);
  }

  /**
   * Tasks for the daily digest: those opened or closed since `since`, and
   * every task still open, whenever it was opened.
   */
  digestTasks(since: Date): TaskRecord[] {
    const at = since.toISOString();
    const rows = this.store.db
      .prepare(
        `SELECT * FROM tasks WHERE created_at >= ? OR closed_at >= ? OR closed_at IS NULL
         ORDER BY created_at, id`,
      )
      .all(at, at) as Row[];
    return rows.map(toTask);
  }

  /** A task's messages, oldest first. */
  taskMessages(taskId: string): TaskMessageRecord[] {
    const rows = this.store.db
      .prepare('SELECT * FROM task_messages WHERE task_id = ? ORDER BY id')
      .all(taskId) as Row[];
    return rows.map(toTaskMessage);
  }

  private taskMessage(id: number): TaskMessageRecord | undefined {
    const row = this.store.db.prepare('SELECT * FROM task_messages WHERE id = ?').get(id) as
      Row | undefined;
    return row && toTaskMessage(row);
  }

  private newTaskId(): string {
    for (;;) {
      const id = `t-${randomBytes(3).toString('hex')}`;
      if (!this.getTask(id)) return id;
    }
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

/** Session IDs have slashes; `nick` and `agent-bus` don't. */
function isSession(actor: TaskActor): boolean {
  return actor.includes('/');
}

function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`Missing ${what}`);
  return value;
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toTask(row: Row): TaskRecord {
  const result = text(row.result);
  const review = text(row.review_json);
  const model = text(row.model);
  const effort = text(row.effort);
  const estimate = text(row.estimate_json);
  return {
    id: String(row.id),
    contextId: String(row.context_id),
    parentId: text(row.parent_id),
    hops: Number(row.hops),
    createdBy: String(row.created_by),
    title: String(row.title),
    brief: String(row.brief),
    targetSession: text(row.target_session),
    targetPlatform: row.target_platform as Platform,
    targetProject: String(row.target_project),
    holder: text(row.holder),
    state: row.state as TaskState,
    statusMessage: text(row.status_message),
    result: result ? (JSON.parse(result) as TaskResult) : null,
    approval: row.approval as TaskApproval,
    kind: row.kind as TaskKind,
    review: review === null ? null : (JSON.parse(review) as ReviewMetadata),
    autoApproved: row.auto_approved === 1,
    approvalExpiresAt: String(row.approval_expires_at),
    approvedAt: text(row.approved_at),
    approvalPostId: row.approval_post_id === null ? null : Number(row.approval_post_id),
    slackChannelId: text(row.slack_channel_id),
    threadTs: text(row.thread_ts),
    holderSeenAt: text(row.holder_seen_at),
    stuckAt: text(row.stuck_at),
    waitingAt: text(row.waiting_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
    closedAt: text(row.closed_at),
    threadPostId:
      row.thread_post_id === null || row.thread_post_id === undefined
        ? null
        : Number(row.thread_post_id),
    approvalRemindAt: text(row.approval_remind_at),
    approvalRemindedAt: text(row.approval_reminded_at),
    mirrored: Number(row.mirrored ?? 0),
    flagPostId:
      row.flag_post_id === null || row.flag_post_id === undefined ? null : Number(row.flag_post_id),
    flagKind: (text(row.flag_kind) as TaskFlag | null) ?? null,
    openSince: text(row.open_since),
    mode: row.mode as TaskMode,
    ...(model !== null && { model }),
    ...(effort !== null && { effort }),
    work: {
      workType: text(row.work_type) as TaskWork['workType'],
      workTier: text(row.work_tier) as TaskWork['workTier'],
      issueRef: text(row.issue_ref),
      estimate: estimate === null ? null : (JSON.parse(estimate) as UsageEstimate),
    },
  };
}

function toTaskMessage(row: Row): TaskMessageRecord {
  return {
    id: Number(row.id),
    taskId: String(row.task_id),
    sender: row.sender as TaskMessageSender,
    fromSession: text(row.from_session),
    slackUser: text(row.slack_user),
    role: row.role as 'user' | 'agent',
    body: String(row.body),
    slackChannelId: text(row.slack_channel_id),
    slackTs: text(row.slack_ts),
    createdAt: String(row.created_at),
  };
}
