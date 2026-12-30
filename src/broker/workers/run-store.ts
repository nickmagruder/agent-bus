import { randomBytes } from 'node:crypto';
import type { Platform } from '../../shared/platform.ts';
import { found, type Store } from '../store.ts';
import type { TaskMode } from '../task-store.ts';

/**
 * Worker runs (#177, migration v15): one row per spawned worker, driven by
 * the supervisor through the states below. Every move is a compare-and-swap
 * audited in the same transaction as `worker.<to>`. `cli_session_id` is
 * private (T14, D-S): no record or event carries it, and only
 * `cliSessionId(id)` reads it.
 */

export const WORKER_RUN_STATES = [
  'starting',
  'running',
  'hibernating',
  'hibernated',
  'resuming',
  'completed',
  'failed',
  'canceled',
] as const;
export type WorkerRunState = (typeof WORKER_RUN_STATES)[number];

/** What a hibernating run waits for (P5-9). */
export const RESUME_TRIGGERS = [
  'question',
  'input_required',
  'human_reply',
  'creator_message',
] as const;
export type ResumeTrigger = (typeof RESUME_TRIGGERS)[number];

/**
 * The moves a run may make. `running → hibernated` is only for a resumed
 * run whose first prompt failed with retries left (Task 7b);
 * `hibernating → completed` for a worker that finishes after asking (D-O);
 * `resuming → hibernated` when a retry is still allowed. Final states move
 * nowhere.
 */
export const WORKER_RUN_MOVES: Record<WorkerRunState, readonly WorkerRunState[]> = {
  starting: ['running', 'failed', 'canceled'],
  running: ['hibernating', 'hibernated', 'completed', 'failed', 'canceled'],
  hibernating: ['hibernated', 'completed', 'failed', 'canceled'],
  hibernated: ['resuming', 'failed', 'canceled'],
  resuming: ['running', 'hibernated', 'failed', 'canceled'],
  completed: [],
  failed: [],
  canceled: [],
};

const FINAL_STATES: ReadonlySet<WorkerRunState> = new Set(['completed', 'failed', 'canceled']);
const ACTIVE_STATES = ['starting', 'running', 'hibernating', 'resuming'] as const;

/** Every `worker_runs` column but `cli_session_id` (T14). */
export interface WorkerRunRecord {
  /** `w-` and 8 hex characters. */
  id: string;
  taskId: string;
  /** The run's own `surface = 'worker'` bus session (D-H). */
  sessionId: string;
  platform: Platform;
  mode: TaskMode;
  model: string | null;
  effort: string | null;
  /** The realpath'd `AGENT_BUS_WORKER_REPOS` entry (D-I). */
  repoRoot: string;
  /** Wave 3; always null in Wave 2. */
  worktreePath: string | null;
  state: WorkerRunState;
  hibernatedAt: string | null;
  hibernateExpiresAt: string | null;
  resumeTrigger: ResumeTrigger | null;
  resumeAttempts: number;
  lastError: string | null;
  usageJson: string | null;
  startedAt: string;
  /** Set exactly when the run is in a final state. */
  endedAt: string | null;
}

export interface NewWorkerRun {
  taskId: string;
  sessionId: string;
  platform: Platform;
  mode: TaskMode;
  model?: string | null;
  effort?: string | null;
  repoRoot: string;
  worktreePath?: string | null;
}

/** Whether a run is a review in a temporary checkout, which is removed when it ends (#485). */
export function isCheckoutRun(run: Pick<WorkerRunRecord, 'mode' | 'worktreePath'>): boolean {
  return run.mode === 'read_only' && run.worktreePath !== null;
}

/** Columns a move may set (undefined: unchanged), and the audit reason. */
export interface WorkerRunPatch {
  hibernatedAt?: Date | null;
  hibernateExpiresAt?: Date | null;
  resumeTrigger?: ResumeTrigger | null;
  resumeAttempts?: number;
  lastError?: string | null;
  usageJson?: string | null;
  /** A short broker label for the `worker.<to>` event; never agent text. */
  reason?: string;
}

export class WorkerRunMoveError extends Error {
  constructor(from: WorkerRunState, to: WorkerRunState) {
    super(`A worker run can't move from ${from} to ${to}.`);
    this.name = 'WorkerRunMoveError';
  }
}

const COLUMNS = `id, task_id, session_id, platform, mode, model, effort, repo_root, worktree_path,
  state, hibernated_at, hibernate_expires_at, resume_trigger, resume_attempts, last_error,
  usage_json, started_at, ended_at`;

type Row = Record<string, unknown>;

export class WorkerRunStore {
  private readonly store: Store;
  private readonly now: () => Date;
  private onEnd: ((run: WorkerRunRecord) => void) | undefined;

  constructor(store: Store, now: () => Date = () => new Date()) {
    this.store = store;
    this.now = now;
  }

  /**
   * What else ends with a run (#306), called inside the transaction that
   * moves it to a final state, whoever ends it: if this throws, the run
   * hasn't ended.
   */
  setOnEnd(onEnd: (run: WorkerRunRecord) => void): void {
    this.onEnd = onEnd;
  }

  /** Records a new run in `starting`; audited as `worker.starting`. */
  insert(run: NewWorkerRun): WorkerRunRecord {
    return this.store.transaction(() => {
      const id = this.newId();
      this.store.db
        .prepare(
          `INSERT INTO worker_runs
             (id, task_id, session_id, platform, mode, model, effort, repo_root, worktree_path, state, started_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'starting', ?)`,
        )
        .run(
          id,
          run.taskId,
          run.sessionId,
          run.platform,
          run.mode,
          run.model ?? null,
          run.effort ?? null,
          run.repoRoot,
          run.worktreePath ?? null,
          this.timestamp(),
        );
      const record = found(this.get(id), id);
      this.audit(record, null, undefined);
      return record;
    });
  }

  get(id: string): WorkerRunRecord | undefined {
    const row = this.store.db.prepare(`SELECT ${COLUMNS} FROM worker_runs WHERE id = ?`).get(id) as
      Row | undefined;
    return row && toRun(row);
  }

  /** A task's runs, oldest first. */
  forTask(taskId: string): WorkerRunRecord[] {
    return this.select('task_id = ?', taskId);
  }

  /** The run a worker session belongs to (one run per session, D-H). */
  bySession(sessionId: string): WorkerRunRecord | undefined {
    return this.select('session_id = ?', sessionId).at(-1);
  }

  /** Runs that count against the caps (D-M); a `hibernated` run has no process. */
  active(): WorkerRunRecord[] {
    return this.select(`state IN (${ACTIVE_STATES.map(() => '?').join(', ')})`, ...ACTIVE_STATES);
  }

  /** Every `hibernated` run, oldest first (the supervisor's tick retries their resumes, D-M). */
  hibernated(): WorkerRunRecord[] {
    return this.select("state = 'hibernated'");
  }

  /** `hibernated` runs whose expiry is at or before `now`. */
  hibernatedDue(now: Date): WorkerRunRecord[] {
    return this.select("state = 'hibernated' AND hibernate_expires_at <= ?", now.toISOString());
  }

  /**
   * True when this run's last non-start hibernation followed a failed resumed
   * turn (Task 7b): the next resume must frame its inputs as a re-send, even
   * across a later start failure or broker restart.
   */
  needsResend(id: string): boolean {
    const sessionId = this.get(id)?.sessionId;
    if (!sessionId) return false;
    const row = this.store.db
      .prepare(
        `SELECT json_extract(data, '$.from') AS from_state
           FROM events
          WHERE session_id = ?
            AND kind = 'worker.hibernated'
            AND json_extract(data, '$.runId') = ?
            AND json_extract(data, '$.from') IN ('hibernating', 'running')
          ORDER BY id DESC
          LIMIT 1`,
      )
      .get(sessionId, id) as { from_state: string } | undefined;
    return row?.from_state === 'running';
  }

  /** Records the expiry DM (an outbox post) sent for the run's current wait (Task 8). */
  recordExpiryDm(run: WorkerRunRecord, postId: number): void {
    this.store.appendEvent({
      kind: 'worker.expiry_dm',
      platform: run.platform,
      sessionId: run.sessionId,
      data: {
        runId: run.id,
        taskId: run.taskId,
        post: postId,
        expiresAt: run.hibernateExpiresAt,
      },
    });
  }

  /**
   * The expiry DM's outbox post for the run's current wait, if one went out
   * (Task 8). Each hibernation has its own expiry, so a worker that asks
   * again after a late answer can get another; a retried resume keeps both
   * its expiry and its DM.
   */
  expiryPost(run: WorkerRunRecord): number | undefined {
    const row = this.store.db
      .prepare(
        `SELECT json_extract(data, '$.post') AS post
           FROM events
          WHERE session_id = ?
            AND kind = 'worker.expiry_dm'
            AND json_extract(data, '$.runId') = ?
            AND json_extract(data, '$.expiresAt') = ?
          ORDER BY id DESC
          LIMIT 1`,
      )
      .get(run.sessionId, run.id, run.hibernateExpiresAt) as { post: number } | undefined;
    return row && Number(row.post);
  }

  /**
   * Moves a run from `from` to `to` if it's still in `from` (compare and
   * swap); undefined when it isn't (or there's no such run). Throws
   * WorkerRunMoveError for a move WORKER_RUN_MOVES doesn't list. A final
   * state stamps `ended_at` and runs the `setOnEnd` hook. A move to `hibernated` needs
   * `hibernateExpiresAt`, or the run would never expire. `lastError` is
   * stored with the run's CLI session ID redacted (D-S). Audited as
   * `worker.<to>`.
   */
  move(
    id: string,
    from: WorkerRunState,
    to: WorkerRunState,
    patch: WorkerRunPatch = {},
  ): WorkerRunRecord | undefined {
    if (!WORKER_RUN_MOVES[from].includes(to)) throw new WorkerRunMoveError(from, to);
    if (to === 'hibernated' && !patch.hibernateExpiresAt) {
      throw new Error('A move to hibernated needs hibernateExpiresAt');
    }
    return this.store.transaction(() => {
      const sets = ['state = ?'];
      const values: (string | number | null)[] = [to];
      const set = (column: string, value: string | number | null | undefined) => {
        if (value === undefined) return;
        sets.push(`${column} = ?`);
        values.push(value);
      };
      set('hibernated_at', iso(patch.hibernatedAt));
      set('hibernate_expires_at', iso(patch.hibernateExpiresAt));
      set('resume_trigger', patch.resumeTrigger);
      set('resume_attempts', patch.resumeAttempts);
      set('last_error', this.redacted(id, patch.lastError));
      set('usage_json', patch.usageJson);
      if (FINAL_STATES.has(to)) set('ended_at', this.timestamp());
      const changed = this.store.db
        .prepare(`UPDATE worker_runs SET ${sets.join(', ')} WHERE id = ? AND state = ?`)
        .run(...values, id, from).changes;
      if (changed === 0) return undefined;
      const record = found(this.get(id), id);
      this.audit(record, from, patch.reason);
      if (FINAL_STATES.has(to)) this.onEnd?.(record);
      return record;
    });
  }

  /**
   * Records the CLI's session ID for resume; false for an unknown or ended
   * run. Not audited: its value is private (T14).
   */
  setCliSessionId(id: string, value: string): boolean {
    return (
      this.store.db
        .prepare('UPDATE worker_runs SET cli_session_id = ? WHERE id = ? AND ended_at IS NULL')
        .run(value, id).changes > 0
    );
  }

  /**
   * The only reader of `cli_session_id` (D-S): the supervisor (to resume, and
   * to keep it out of the worker's text) and `scripts/resume-worker.ts`.
   */
  cliSessionId(id: string): string | undefined {
    const row = this.store.db
      .prepare('SELECT cli_session_id FROM worker_runs WHERE id = ?')
      .get(id) as { cli_session_id: string | null } | undefined;
    return row?.cli_session_id ?? undefined;
  }

  /** `text` with the run's CLI session ID replaced, so no error carries it (D-S). */
  private redacted(id: string, text: string | null | undefined): string | null | undefined {
    const secret = text ? this.cliSessionId(id) : undefined;
    return secret ? text?.replaceAll(secret, '[cli session]') : text;
  }

  private select(where: string, ...values: string[]): WorkerRunRecord[] {
    const rows = this.store.db
      .prepare(`SELECT ${COLUMNS} FROM worker_runs WHERE ${where} ORDER BY started_at, rowid`)
      .all(...values) as Row[];
    return rows.map(toRun);
  }

  /** `worker.<state>`, with only these five fields: never `cli_session_id` (D-S). */
  private audit(run: WorkerRunRecord, from: WorkerRunState | null, reason: string | undefined) {
    this.store.appendEvent({
      kind: `worker.${run.state}`,
      platform: run.platform,
      sessionId: run.sessionId,
      data: {
        runId: run.id,
        taskId: run.taskId,
        platform: run.platform,
        from,
        reason: reason ?? null,
      },
    });
  }

  private newId(): string {
    for (;;) {
      const id = `w-${randomBytes(4).toString('hex')}`;
      if (!this.get(id)) return id;
    }
  }

  private timestamp(): string {
    return this.now().toISOString();
  }
}

function iso(value: Date | null | undefined): string | null | undefined {
  return value == null ? value : value.toISOString();
}

function text(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function toRun(row: Row): WorkerRunRecord {
  return {
    id: String(row.id),
    taskId: String(row.task_id),
    sessionId: String(row.session_id),
    platform: row.platform as Platform,
    mode: row.mode as TaskMode,
    model: text(row.model),
    effort: text(row.effort),
    repoRoot: String(row.repo_root),
    worktreePath: text(row.worktree_path),
    state: row.state as WorkerRunState,
    hibernatedAt: text(row.hibernated_at),
    hibernateExpiresAt: text(row.hibernate_expires_at),
    resumeTrigger: text(row.resume_trigger) as ResumeTrigger | null,
    resumeAttempts: Number(row.resume_attempts),
    lastError: text(row.last_error),
    usageJson: text(row.usage_json),
    startedAt: String(row.started_at),
    endedAt: text(row.ended_at),
  };
}
