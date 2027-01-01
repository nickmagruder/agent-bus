import type { Platform } from '../shared/platform.ts';
import { TERMINAL_TASK_STATES } from '../shared/task-states.ts';
import type { TaskWork, UsageEstimate } from '../shared/task-usage.ts';
import type { OrchestratorLock } from './orchestrator-lock.ts';
import type { Store } from './store.ts';
import type { TaskEvents } from './task-slack.ts';
import { ACTOR, type TaskMode, type TaskStore } from './task-store.ts';
import {
  WorkQueue,
  WorkQueueError,
  type WorkItem,
  type WorkItemDecision,
  type WorkItemReasonCode,
  type WorkItemState,
  type WorkItemTask,
  type WorkPriority,
  type WorkQueueStore,
  type WorkRoute,
  type WorkRouteScore,
  type WorkTaskGateway,
} from './work-queue.ts';

type Row = Record<string, unknown>;

/** An item that holds a place under a live-dispatch limit. */
export interface LimitHolder {
  id: string;
  project: string;
  mode: TaskMode;
  awaitingApproval: number;
}

const TERMINAL = [...TERMINAL_TASK_STATES];
/** A `tasks t` row that is still open; takes `TERMINAL` as its parameters. */
const OPEN_TASK = `t.state NOT IN (${TERMINAL.map(() => '?').join(', ')})`;
const nStr = (v: unknown): string | null => (v == null ? null : String(v));
const nJson = <T>(v: unknown): T | null => (v == null ? null : (JSON.parse(String(v)) as T));
const toJson = (v: unknown): string | null => (v == null ? null : JSON.stringify(v));
const isUnique = (e: unknown): boolean => e instanceof Error && /UNIQUE/i.test(e.message);

const MUTABLE_COLS =
  'created_by,lock_epoch,title,brief,project,mode,work_type,work_tier,issue_ref,estimate_json,' +
  'routes_json,priority,depends_on_json,pr_repo,pr_number,state,reason,reason_code,outside_work,' +
  'last_decision_json,updated_at';
const COLS = MUTABLE_COLS.split(',');
const INSERT_SQL = `INSERT INTO work_items (id, request_id, ${MUTABLE_COLS}, created_at) VALUES (${COLS.concat(['', '', '']).fill('?').join(', ')})`;
const UPDATE_SQL = `UPDATE work_items SET ${COLS.map((c) => `${c} = ?`).join(', ')} WHERE id = ? AND request_id = ?`;

const itemVals = (i: WorkItem) => [
  i.createdBy,
  i.lockEpoch,
  i.title,
  i.brief,
  i.project,
  i.mode,
  i.work.workType,
  i.work.workTier,
  i.work.issueRef,
  toJson(i.work.estimate),
  JSON.stringify(i.routes),
  i.priority,
  JSON.stringify(i.dependsOn),
  i.pr?.repo ?? null,
  i.pr?.number ?? null,
  i.state,
  i.reason,
  i.reasonCode,
  i.outsideWork ? 1 : 0,
  toJson(i.lastDecision),
  i.updatedAt,
];

function toWorkItem(r: Row): WorkItem {
  const prRepo = nStr(r.pr_repo);
  const prNum = r.pr_number == null ? null : Number(r.pr_number);
  return {
    id: String(r.id),
    requestId: String(r.request_id),
    createdBy: String(r.created_by),
    lockEpoch: Number(r.lock_epoch),
    title: String(r.title),
    brief: String(r.brief),
    project: String(r.project),
    mode: String(r.mode) as TaskMode,
    work: {
      workType: nStr(r.work_type) as TaskWork['workType'],
      workTier: nStr(r.work_tier) as TaskWork['workTier'],
      issueRef: nStr(r.issue_ref),
      estimate: nJson<UsageEstimate>(r.estimate_json),
    },
    routes: JSON.parse(String(r.routes_json)) as WorkRoute[],
    priority: Number(r.priority) as WorkPriority,
    dependsOn: JSON.parse(String(r.depends_on_json)) as string[],
    pr: prRepo !== null && prNum !== null ? { repo: prRepo, number: prNum } : null,
    state: String(r.state) as WorkItemState,
    reason: nStr(r.reason),
    reasonCode: nStr(r.reason_code) as WorkItemReasonCode | null,
    outsideWork: Number(r.outside_work) === 1,
    lastDecision: nJson<WorkItemDecision>(r.last_decision_json),
    createdAt: String(r.created_at),
    updatedAt: String(r.updated_at),
  };
}

function toWorkItemTask(r: Row): WorkItemTask {
  return {
    workItemId: String(r.work_item_id),
    taskId: String(r.task_id),
    platform: String(r.platform) as Platform,
    model: nStr(r.model),
    effort: nStr(r.effort),
    scores: nJson<WorkRouteScore[]>(r.scores_json),
    createdAt: String(r.created_at),
  };
}

/** SQLite-backed `WorkQueueStore` over the broker's schema v25 tables (#407). */
export class SqliteWorkQueueStore implements WorkQueueStore {
  private readonly store: Store;
  constructor(store: Store) {
    this.store = store;
  }

  getById(id: string): WorkItem | undefined {
    const r = this.store.db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as
      Row | undefined;
    return r ? toWorkItem(r) : undefined;
  }

  getByRequestId(requestId: string): WorkItem | undefined {
    const r = this.store.db
      .prepare('SELECT * FROM work_items WHERE request_id = ?')
      .get(requestId) as Row | undefined;
    return r ? toWorkItem(r) : undefined;
  }

  list(): WorkItem[] {
    const rows = this.store.db
      .prepare('SELECT * FROM work_items ORDER BY priority, created_at, id')
      .all() as Row[];
    return rows.map(toWorkItem);
  }

  /**
   * The ids of the items the dispatcher still follows, in the queue's order: not
   * `accepted`, and a `canceled` one only while a task of it is open.
   */
  listToFollow(): string[] {
    const rows = this.store.db
      .prepare(
        `SELECT id FROM work_items w WHERE state <> 'accepted' AND (state <> 'canceled' OR
           EXISTS (SELECT 1 FROM work_item_tasks l JOIN tasks t ON t.id = l.task_id
             WHERE l.work_item_id = w.id AND ${OPEN_TASK}))
         ORDER BY priority, created_at, id`,
      )
      .all(...TERMINAL) as Row[];
    return rows.map((r) => String(r.id));
  }

  /** The items with an open task, or work that is out or unchecked, in one read. */
  listLimitHolders(): LimitHolder[] {
    const rows = this.store.db
      .prepare(
        `SELECT w.id, w.project, w.mode,
           COUNT(*) FILTER (WHERE t.approval = 'pending') AS awaiting
         FROM work_items w
         LEFT JOIN work_item_tasks l ON l.work_item_id = w.id
         LEFT JOIN tasks t ON t.id = l.task_id AND ${OPEN_TASK}
         GROUP BY w.id
         HAVING COUNT(t.id) > 0 OR w.state IN ('dispatched', 'reported')`,
      )
      .all(...TERMINAL) as Row[];
    return rows.map((r) => ({
      id: String(r.id),
      project: String(r.project),
      mode: String(r.mode) as TaskMode,
      awaitingApproval: Number(r.awaiting),
    }));
  }

  insert(item: WorkItem): void {
    try {
      this.store.db
        .prepare(INSERT_SQL)
        .run(item.id, item.requestId, ...itemVals(item), item.createdAt);
    } catch (e) {
      if (isUnique(e)) throw new WorkQueueError('invalid_input', 'Duplicate id or request_id.');
      throw e;
    }
    this.store.appendEvent({
      kind: 'work_item.queued',
      sessionId: item.createdBy,
      data: {
        item: item.id,
        state: item.state,
        reasonCode: item.reasonCode,
        epoch: item.lockEpoch,
      },
    });
  }

  update(item: WorkItem): void {
    const prev = this.getById(item.id);
    if (!prev) throw new WorkQueueError('not_found', 'Unknown work item.');
    if (prev.requestId !== item.requestId) {
      throw new WorkQueueError('invalid_input', 'request_id is immutable.');
    }
    const res = this.store.db.prepare(UPDATE_SQL).run(...itemVals(item), item.id, item.requestId);
    if (Number(res.changes) !== 1) throw new WorkQueueError('not_found', 'Unknown work item.');
    this.store.appendEvent({
      kind: 'work_item.updated',
      sessionId: null,
      data: {
        item: item.id,
        from: prev.state,
        to: item.state,
        reasonCode: item.reasonCode,
        epoch: item.lockEpoch,
      },
    });
  }

  listTasks(workItemId: string): WorkItemTask[] {
    const rows = this.store.db
      .prepare('SELECT * FROM work_item_tasks WHERE work_item_id = ? ORDER BY created_at, rowid')
      .all(workItemId) as Row[];
    return rows.map(toWorkItemTask);
  }

  itemOfTask(taskId: string): string | undefined {
    const row = this.store.db
      .prepare('SELECT work_item_id FROM work_item_tasks WHERE task_id = ?')
      .get(taskId) as Row | undefined;
    return row ? String(row.work_item_id) : undefined;
  }

  /** How many of the item's tasks someone has claimed, given back or not. */
  countClaimedTasks(workItemId: string): number {
    const row = this.store.db
      .prepare(
        `SELECT COUNT(DISTINCT task_id) AS n FROM task_attempts
         WHERE task_id IN (SELECT task_id FROM work_item_tasks WHERE work_item_id = ?)`,
      )
      .get(workItemId) as Row;
    return Number(row.n);
  }

  /** Where Nick moved the item's tasks from: platforms, or sessions they were named to. */
  reroutedFrom(workItemId: string): string[] {
    const rows = this.store.db
      .prepare(
        `SELECT json_extract(data, '$.from') AS origin FROM events
         WHERE kind = 'task.rerouted' AND json_extract(data, '$.task') IN
           (SELECT task_id FROM work_item_tasks WHERE work_item_id = ?) ORDER BY id`,
      )
      .all(workItemId) as Row[];
    return rows.map((row) => String(row.origin));
  }

  /** Whether the Orchestrator released the item from `held` after its last task was made. */
  releasedSinceLastTask(workItemId: string): boolean {
    const row = this.store.db
      .prepare(
        `SELECT kind FROM events WHERE session_id IS NULL
           AND kind IN ('work_item.task_linked', 'work_item.updated')
           AND json_extract(data, '$.item') = ?
           AND (kind = 'work_item.task_linked' OR
             (json_extract(data, '$.from') = 'held' AND json_extract(data, '$.to') = 'queued'))
         ORDER BY id DESC LIMIT 1`,
      )
      .get(workItemId) as Row | undefined;
    return row?.kind === 'work_item.updated';
  }

  addTaskLink(link: WorkItemTask): void {
    if (!this.getById(link.workItemId)) throw new WorkQueueError('not_found', 'Unknown work item.');
    try {
      this.store.db
        .prepare(
          'INSERT INTO work_item_tasks (work_item_id, task_id, platform, model, effort, scores_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          link.workItemId,
          link.taskId,
          link.platform,
          link.model,
          link.effort,
          toJson(link.scores),
          link.createdAt,
        );
    } catch (e) {
      if (isUnique(e)) {
        throw new WorkQueueError('invalid_input', 'Task is already linked to a work item.');
      }
      throw e;
    }
    this.store.appendEvent({
      kind: 'work_item.task_linked',
      sessionId: null,
      data: { item: link.workItemId, task: link.taskId, platform: link.platform },
    });
  }

  moveTaskLink(workItemId: string, taskId: string, platform: Platform): void {
    const { changes } = this.store.db
      .prepare(
        'UPDATE work_item_tasks SET platform = ?, model = NULL, effort = NULL WHERE work_item_id = ? AND task_id = ?',
      )
      .run(platform, workItemId, taskId);
    if (Number(changes) !== 1) throw new WorkQueueError('not_found', 'Unknown task link.');
    this.store.appendEvent({
      kind: 'work_item.task_moved',
      sessionId: null,
      data: { item: workItemId, task: taskId, platform },
    });
  }

  transaction<T>(fn: () => T): T {
    return this.store.transaction(fn);
  }
}

/** Task open/withdraw bridge backed by the broker's SQLite `tasks` table. */
export function createWorkTaskGateway(
  store: Store,
  taskStore: TaskStore,
  events?: Pick<TaskEvents, 'moved'>,
  wake?: (sessionId: string) => void,
): WorkTaskGateway {
  return {
    isOpen(taskId) {
      const task = taskStore.getTask(taskId);
      return task !== undefined && !TERMINAL_TASK_STATES.has(task.state);
    },
    withdrawUnclaimed(taskId) {
      return store.transaction(() => {
        const task = taskStore.getTask(taskId);
        if (!task || TERMINAL_TASK_STATES.has(task.state)) return 'already_closed';
        if (task.state !== 'submitted') return 'claimed';
        const after =
          task.approval === 'pending'
            ? taskStore.decideApproval(taskId, 'canceled', ACTOR.broker)
            : taskStore.moveTask(taskId, { from: 'submitted', to: 'canceled', by: ACTOR.broker });
        if (!after) {
          const latest = taskStore.getTask(taskId);
          return !latest || TERMINAL_TASK_STATES.has(latest.state) ? 'already_closed' : 'claimed';
        }
        if (after.approval === 'approved' && after.targetSession) {
          taskStore.addNotice(after.targetSession, after.id, 'canceled');
          if (wake) {
            const target = after.targetSession;
            setImmediate(() => wake(target));
          }
        }
        events?.moved(after, 'submitted', ACTOR.broker, 'Withdrawn by the work queue.');
        return 'withdrawn';
      });
    },
  };
}

/** Builds a `WorkQueue` wired to SQLite and the live `OrchestratorLock`. */
export function createWorkQueue(
  store: Store,
  orchestrator: OrchestratorLock,
  tasks: WorkTaskGateway,
  now?: () => Date,
  onChange?: () => void,
): WorkQueue {
  return new WorkQueue({
    store: new SqliteWorkQueueStore(store),
    lock: {
      current: () => {
        const cur = orchestrator.current();
        return cur.holder === null ? null : { session: cur.holder, epoch: cur.epoch };
      },
    },
    tasks,
    now,
    onChange,
  });
}
