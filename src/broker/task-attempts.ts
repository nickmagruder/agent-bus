import type { Platform } from '../shared/platform.ts';
import type { Store } from './store.ts';

/**
 * Task attempts (#273, docs/task-usage.md): one row per claim of a task, from
 * the claim until the holder lets go. `TaskStore.moveTask` writes them in the
 * transaction of the move, so an attempt and its task's state always agree.
 * Nothing here can stop a move: closing a missing row does nothing.
 */

export type AttemptOutcome = 'completed' | 'failed' | 'canceled' | 'released';

/** Who said which model ran: the agent itself, or the app of a spawned worker. */
export type SettingsSource = 'self' | 'worker';

export interface AttemptSettings {
  model?: string | undefined;
  effort?: string | undefined;
  source: SettingsSource;
}

export interface TaskAttempt {
  taskId: string;
  /** 1 for a task's first claim, then one more per claim. */
  attempt: number;
  sessionId: string;
  platform: Platform;
  /** What the claimer ran with, never what the task asked for; null is unknown. */
  model: string | null;
  effort: string | null;
  settingsSource: SettingsSource | null;
  startedAt: string;
  /** Null, like `outcome`, while the holder still has the task. */
  endedAt: string | null;
  outcome: AttemptOutcome | null;
}

type Row = Record<string, unknown>;

export class TaskAttempts {
  private readonly store: Store;

  constructor(store: Store) {
    this.store = store;
  }

  start(
    task: { id: string; platform: Platform },
    sessionId: string,
    at: string,
    settings?: AttemptSettings,
  ): void {
    const model = settings?.model ?? null;
    const effort = settings?.effort ?? null;
    const source = settings && (model !== null || effort !== null) ? settings.source : null;
    this.store.db
      .prepare(
        `INSERT INTO task_attempts
           (task_id, attempt, session_id, platform, model, effort, settings_source, started_at)
         SELECT ?, COALESCE(MAX(attempt), 0) + 1, ?, ?, ?, ?, ?, ?
         FROM task_attempts WHERE task_id = ?`,
      )
      .run(task.id, sessionId, task.platform, model, effort, source, at, task.id);
  }

  /** Closes this session's open attempt at the task, if there is one. */
  end(taskId: string, sessionId: string, at: string, outcome: AttemptOutcome): void {
    this.store.db
      .prepare(
        `UPDATE task_attempts SET ended_at = ?, outcome = ?
         WHERE task_id = ? AND session_id = ? AND ended_at IS NULL`,
      )
      .run(at, outcome, taskId, sessionId);
  }

  /** The model a spawned worker's app reports, known only after its claim. */
  setWorkerModel(taskId: string, sessionId: string, model: string): void {
    this.store.db
      .prepare(
        `UPDATE task_attempts SET model = ?, settings_source = 'worker'
         WHERE task_id = ? AND session_id = ? AND ended_at IS NULL`,
      )
      .run(model, taskId, sessionId);
  }

  /** Attempts still open, or ended at or after `since`; newest first. */
  since(since: Date, limit: number, platform?: Platform): TaskAttempt[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM task_attempts
         WHERE (ended_at IS NULL OR ended_at >= ?) AND platform = COALESCE(?, platform)
         ORDER BY started_at DESC, id DESC LIMIT ?`,
      )
      .all(since.toISOString(), platform ?? null, limit) as Row[];
    return rows.map(toAttempt);
  }

  /**
   * A platform's attempts that touch the time from `from` to `to`, oldest
   * first. An open attempt runs on, and an end that only touches counts.
   */
  overlapping(platform: Platform, from: string, to: string): TaskAttempt[] {
    const rows = this.store.db
      .prepare(
        `SELECT * FROM task_attempts
         WHERE platform = ? AND started_at <= ? AND (ended_at IS NULL OR ended_at >= ?)
         ORDER BY started_at, id`,
      )
      .all(platform, to, from) as Row[];
    return rows.map(toAttempt);
  }

  /** Every attempt a session has made, oldest first. */
  forSession(sessionId: string): TaskAttempt[] {
    const rows = this.store.db
      .prepare('SELECT * FROM task_attempts WHERE session_id = ? ORDER BY id')
      .all(sessionId) as Row[];
    return rows.map(toAttempt);
  }
}

function toAttempt(row: Row): TaskAttempt {
  return {
    taskId: String(row.task_id),
    attempt: Number(row.attempt),
    sessionId: String(row.session_id),
    platform: String(row.platform) as Platform,
    model: row.model === null ? null : String(row.model),
    effort: row.effort === null ? null : String(row.effort),
    settingsSource:
      row.settings_source === null ? null : (String(row.settings_source) as SettingsSource),
    startedAt: String(row.started_at),
    endedAt: row.ended_at === null ? null : String(row.ended_at),
    outcome: row.outcome === null ? null : (String(row.outcome) as AttemptOutcome),
  };
}
