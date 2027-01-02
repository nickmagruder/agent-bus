import { redactSessionKeys } from '../shared/session-key.ts';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type { HookSurface } from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';

/**
 * Each entry upgrades the schema by one version (tracked in PRAGMA user_version).
 * Never edit a released migration; append a new one.
 */
export const MIGRATIONS: readonly string[] = [
  `
  CREATE TABLE sessions (
    id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    project TEXT NOT NULL,
    branch TEXT,
    purpose TEXT,
    channel TEXT NOT NULL,
    slack_channel_id TEXT,
    thread_ts TEXT,
    created_at TEXT NOT NULL,
    last_seen_at TEXT NOT NULL
  );

  CREATE TABLE events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    at TEXT NOT NULL,
    kind TEXT NOT NULL,
    platform TEXT,
    session_id TEXT,
    data TEXT NOT NULL DEFAULT '{}'
  );
  CREATE INDEX events_by_session ON events (session_id, kind, at);
  CREATE INDEX events_by_platform ON events (platform, kind, at);
  CREATE TRIGGER events_no_update BEFORE UPDATE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;
  CREATE TRIGGER events_no_delete BEFORE DELETE ON events
    BEGIN SELECT RAISE(ABORT, 'events are append-only'); END;

  CREATE TABLE outbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    idem_key TEXT UNIQUE,
    target TEXT NOT NULL,
    session_id TEXT,
    in_thread INTEGER NOT NULL DEFAULT 0,
    text TEXT NOT NULL,
    username TEXT,
    icon TEXT,
    state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'sent', 'failed')),
    attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    created_at TEXT NOT NULL,
    sent_at TEXT,
    slack_channel_id TEXT,
    slack_ts TEXT
  );
  CREATE INDEX outbox_queued ON outbox (state, target, id);
  `,
  // v2: hooks identify a session by the app's own session ID; sessions are
  // announced in Slack lazily, on their first post.
  `
  ALTER TABLE sessions ADD COLUMN app_session_id TEXT;
  ALTER TABLE sessions ADD COLUMN announced_at TEXT;
  UPDATE sessions SET announced_at = created_at;
  CREATE UNIQUE INDEX sessions_by_app_session ON sessions (platform, app_session_id)
    WHERE app_session_id IS NOT NULL;
  `,
  // v3: my Slack replies, routed to a session's inbox until the agent reads them.
  // One row per Slack message (channel + ts), so Slack's event retries are no-ops.
  `
  CREATE TABLE inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    sender TEXT NOT NULL CHECK (sender IN ('human')),
    slack_user TEXT NOT NULL,
    body TEXT NOT NULL,
    slack_channel_id TEXT NOT NULL,
    slack_ts TEXT NOT NULL,
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    delivered_via TEXT,
    UNIQUE (slack_channel_id, slack_ts)
  );
  CREATE INDEX inbox_undelivered ON inbox (session_id, delivered_at, id);
  CREATE INDEX sessions_by_thread ON sessions (slack_channel_id, thread_ts);
  CREATE INDEX outbox_by_slack_ts ON outbox (slack_channel_id, slack_ts);
  `,
  // v4: questions an agent asks me (ask_human), answered by button or reply,
  // reminded once and expired to the agent's own default. Posts can carry
  // Block Kit blocks (the question's buttons).
  `
  CREATE TABLE questions (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    text TEXT NOT NULL,
    options TEXT NOT NULL DEFAULT '[]',
    default_answer TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open' CHECK (state IN ('open', 'answered', 'expired')),
    answer TEXT,
    answered_by TEXT,
    answer_source TEXT CHECK (answer_source IN ('button', 'reply')),
    post_id INTEGER REFERENCES outbox (id),
    reminder_post_id INTEGER REFERENCES outbox (id),
    created_at TEXT NOT NULL,
    remind_at TEXT,
    reminded_at TEXT,
    expires_at TEXT NOT NULL,
    closed_at TEXT,
    delivered_at TEXT,
    delivered_via TEXT
  );
  CREATE INDEX questions_by_state ON questions (state, expires_at);
  CREATE INDEX questions_by_session ON questions (session_id, state);
  ALTER TABLE inbox ADD COLUMN question_id TEXT REFERENCES questions (id);
  ALTER TABLE outbox ADD COLUMN blocks TEXT;
  `,
  // v5: fyi notifications, held for the daily digest (Slack mrkdwn, escaped).
  `
  CREATE TABLE digest_items (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    digested_at TEXT
  );
  CREATE INDEX digest_items_pending ON digest_items (digested_at, id);
  `,
  // v6: approval DMs held for a grace period, dropped if I answer in the app first.
  `
  CREATE TABLE held_pings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    kind TEXT NOT NULL,
    text TEXT NOT NULL,
    created_at TEXT NOT NULL,
    due_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'held'
      CHECK (state IN ('held', 'sent', 'cancelled', 'throttled', 'stale')),
    closed_at TEXT
  );
  CREATE INDEX held_pings_due ON held_pings (state, due_at);
  CREATE INDEX held_pings_by_session ON held_pings (session_id, state);
  `,
  // v7: the hash of each session's secret key (#65); never the key itself.
  `
  ALTER TABLE sessions ADD COLUMN key_hash TEXT;
  ALTER TABLE sessions ADD COLUMN key_issued_at TEXT;
  `,
  // v8: Phase 3 records (#57), in minimal A2A v1.0 shapes. Tasks are the
  // record; task_inbox only points at them (grilling Q12). Agent cards are
  // the sessions table itself (Q6). See src/broker/task-store.ts.
  `
  CREATE TABLE tasks (
    id TEXT PRIMARY KEY,
    context_id TEXT NOT NULL,
    parent_id TEXT REFERENCES tasks (id),
    hops INTEGER NOT NULL DEFAULT 0 CHECK (hops >= 0),
    created_by TEXT NOT NULL REFERENCES sessions (id),
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    target_session TEXT REFERENCES sessions (id),
    target_platform TEXT NOT NULL,
    target_project TEXT NOT NULL,
    holder TEXT REFERENCES sessions (id),
    state TEXT NOT NULL DEFAULT 'submitted' CHECK (state IN
      ('submitted', 'working', 'input-required', 'completed', 'failed', 'canceled', 'rejected')),
    status_message TEXT,
    result TEXT CHECK (result IS NULL OR json_valid(result)),
    approval TEXT NOT NULL DEFAULT 'pending'
      CHECK (approval IN ('pending', 'approved', 'canceled', 'expired')),
    approval_expires_at TEXT NOT NULL,
    approved_at TEXT,
    approval_post_id INTEGER REFERENCES outbox (id),
    slack_channel_id TEXT,
    thread_ts TEXT,
    holder_seen_at TEXT,
    stuck_at TEXT,
    waiting_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    closed_at TEXT
  );
  CREATE INDEX tasks_by_target ON tasks (target_session, state);
  CREATE INDEX tasks_by_pool ON tasks (target_platform, target_project, state);
  CREATE INDEX tasks_by_creator ON tasks (created_by, created_at);
  CREATE INDEX tasks_by_holder ON tasks (holder, state);
  CREATE INDEX tasks_by_context ON tasks (context_id);
  CREATE INDEX tasks_by_thread ON tasks (slack_channel_id, thread_ts);
  CREATE INDEX tasks_by_parent ON tasks (parent_id);
  CREATE INDEX tasks_pending_approval ON tasks (approval_expires_at) WHERE approval = 'pending';

  CREATE TABLE task_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    sender TEXT NOT NULL CHECK (sender IN ('agent', 'human')),
    from_session TEXT REFERENCES sessions (id),
    slack_user TEXT,
    role TEXT NOT NULL CHECK (role IN ('user', 'agent')),
    body TEXT NOT NULL,
    slack_channel_id TEXT,
    slack_ts TEXT,
    created_at TEXT NOT NULL,
    CHECK ((sender = 'agent' AND from_session IS NOT NULL AND slack_user IS NULL)
        OR (sender = 'human' AND from_session IS NULL AND slack_user IS NOT NULL)),
    UNIQUE (slack_channel_id, slack_ts),
    UNIQUE (id, task_id)
  );
  CREATE INDEX task_messages_by_task ON task_messages (task_id, id);

  CREATE TABLE task_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    task_id TEXT NOT NULL REFERENCES tasks (id),
    kind TEXT NOT NULL CHECK (kind IN ('offer', 'message', 'notice')),
    message_id INTEGER REFERENCES task_messages (id),
    notice TEXT CHECK (notice IN
      ('approved', 'canceled', 'input-required', 'completed', 'failed', 'rejected')),
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    delivered_via TEXT,
    CHECK ((kind = 'message') = (message_id IS NOT NULL)),
    CHECK ((kind = 'notice') = (notice IS NOT NULL)),
    FOREIGN KEY (message_id, task_id) REFERENCES task_messages (id, task_id)
  );
  CREATE INDEX task_inbox_undelivered ON task_inbox (session_id, delivered_at, id);

  CREATE TABLE leases (
    repo TEXT PRIMARY KEY,
    holder TEXT NOT NULL REFERENCES sessions (id),
    source TEXT NOT NULL CHECK (source IN ('hook', 'tool')),
    claimed_at TEXT NOT NULL,
    renewed_at TEXT NOT NULL,
    expires_at TEXT NOT NULL
  );
  CREATE INDEX leases_by_holder ON leases (holder);
  `,
  // v9: tasks in Slack (#61). A post can reply under another post (a task's
  // thread in #agents); a task knows its thread's root post, and its one
  // approval reminder; mirrored lines are counted against a cap (Q17).
  `
  ALTER TABLE outbox ADD COLUMN reply_to INTEGER REFERENCES outbox (id);
  ALTER TABLE tasks ADD COLUMN thread_post_id INTEGER REFERENCES outbox (id);
  ALTER TABLE tasks ADD COLUMN approval_remind_at TEXT;
  ALTER TABLE tasks ADD COLUMN approval_reminded_at TEXT;
  ALTER TABLE tasks ADD COLUMN mirrored INTEGER NOT NULL DEFAULT 0;
  CREATE INDEX tasks_by_thread_post ON tasks (thread_post_id);
  `,
  // v10: stuck and unclaimed flags (#61, Q8, Q23). A flagged task DMs me
  // once per flag, with buttons; the task keeps that DM and which flag it was,
  // and when it last became open to claim (approved, or released).
  `
  ALTER TABLE tasks ADD COLUMN flag_post_id INTEGER REFERENCES outbox (id);
  ALTER TABLE tasks ADD COLUMN flag_kind TEXT CHECK (flag_kind IN ('stuck', 'waiting'));
  ALTER TABLE tasks ADD COLUMN open_since TEXT;
  `,
  // v11: edits of sent messages go through the outbox too (#105, #97), so
  // they're retried, survive a restart and commit with the change they show.
  // An edit row's target is the message's channel; edit_ts is its ts.
  // failing_since: the first network failure, so 24 h means 24 h of outage.
  `
  ALTER TABLE outbox ADD COLUMN edit_ts TEXT;
  ALTER TABLE outbox ADD COLUMN failing_since TEXT;
  `,
  // v12: each platform's quota left (#70): its latest reading, one row per
  // window. A new reading replaces the platform's rows; readings are audited.
  `
  CREATE TABLE platform_budget (
    platform TEXT NOT NULL,
    window TEXT NOT NULL,
    used_percent REAL NOT NULL CHECK (used_percent BETWEEN 0 AND 100),
    window_minutes INTEGER,
    resets_at TEXT,
    source TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (platform, window)
  );
  `,
  // v13: Phase 4 approvals waiting for a Slack answer. One per held approval
  // DM; a hook polls it until I click, the session moves on or the deadline
  // passes. Closed once (compare-and-swap on 'waiting'); reason says why.
  // At most one per held ping (UNIQUE, which also indexes the lookup), and a
  // row is closed exactly when it has a closed_at and a reason.
  `
  CREATE TABLE approvals (
    id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    platform TEXT NOT NULL,
    held_ping_id INTEGER NOT NULL UNIQUE REFERENCES held_pings (id),
    tier TEXT NOT NULL CHECK (tier IN ('approvable', 'deny_only')),
    state TEXT NOT NULL DEFAULT 'waiting'
      CHECK (state IN ('waiting', 'approved', 'denied', 'cancelled', 'expired')),
    reason TEXT,
    post_id INTEGER REFERENCES outbox (id),
    created_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL,
    closed_at TEXT,
    CHECK ((state = 'waiting') = (closed_at IS NULL)),
    CHECK ((state = 'waiting') = (reason IS NULL))
  );
  CREATE INDEX approvals_by_session ON approvals (session_id, state);
  CREATE INDEX approvals_due ON approvals (state, deadline_at);
  `,

  // v14 (Phase 5, Wave 1): where a session runs and whether a hook ever
  // reached the broker for it. An MCP register alone never sets hook_verified,
  // so a hookless Copilot Desktop session stays distinguishable from a Copilot
  // CLI one. Rows made by a hook (app_session_id set) are backfilled verified.
  `
  ALTER TABLE sessions ADD COLUMN surface TEXT NOT NULL DEFAULT 'desktop'
    CHECK (surface IN ('desktop', 'cli', 'worker'));
  ALTER TABLE sessions ADD COLUMN hook_verified INTEGER NOT NULL DEFAULT 0
    CHECK (hook_verified IN (0, 1));
  UPDATE sessions SET hook_verified = 1 WHERE app_session_id IS NOT NULL;
  `,

  // v15 (Phase 5, Wave 2, #177): a task's advisory mode and the model and
  // effort a worker should run it with, and one row per worker run. A run's
  // repo_root is the realpath'd AGENT_BUS_WORKER_REPOS entry (the per-repo
  // cap counts by it); worktree_path waits for Wave 3. cli_session_id is
  // private (T14): only WorkerRunStore.cliSessionId reads it. A run has an
  // ended_at exactly when it is in a final state.
  `
  ALTER TABLE tasks ADD COLUMN mode TEXT NOT NULL DEFAULT 'read_only'
    CHECK (mode IN ('read_only', 'workspace_edit'));
  ALTER TABLE tasks ADD COLUMN model TEXT;
  ALTER TABLE tasks ADD COLUMN effort TEXT;

  CREATE TABLE worker_runs (
    id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    session_id TEXT NOT NULL REFERENCES sessions (id),
    platform TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('read_only', 'workspace_edit')),
    model TEXT,
    effort TEXT,
    cli_session_id TEXT,
    repo_root TEXT NOT NULL,
    worktree_path TEXT,
    state TEXT NOT NULL CHECK (state IN ('starting', 'running', 'hibernating', 'hibernated',
      'resuming', 'completed', 'failed', 'canceled')),
    hibernated_at TEXT,
    hibernate_expires_at TEXT,
    resume_trigger TEXT
      CHECK (resume_trigger IN ('question', 'input_required', 'human_reply', 'creator_message')),
    resume_attempts INTEGER NOT NULL DEFAULT 0,
    last_error TEXT,
    usage_json TEXT,
    started_at TEXT NOT NULL,
    ended_at TEXT,
    CHECK ((state IN ('completed', 'failed', 'canceled')) = (ended_at IS NOT NULL))
  );
  CREATE INDEX worker_runs_by_task ON worker_runs (task_id);
  CREATE INDEX worker_runs_active ON worker_runs (state, repo_root);
  CREATE INDEX worker_runs_by_session ON worker_runs (session_id);
  `,

  // v16 (#262): tool identity on held approval DMs so PostToolUse/PreToolUse
  // only cancels the prompt for the same tool call, plus post_id to edit a
  // stale plain DM once the session resolves it late.
  `
  ALTER TABLE held_pings ADD COLUMN tool_name TEXT;
  ALTER TABLE held_pings ADD COLUMN tool_summary TEXT;
  ALTER TABLE held_pings ADD COLUMN tool_call_id TEXT;
  ALTER TABLE held_pings ADD COLUMN tool_input_hash TEXT;
  ALTER TABLE held_pings ADD COLUMN post_id INTEGER REFERENCES outbox (id);
  `,

  // v17 (#200): typed review task metadata. Existing tasks stay general.
  `
  ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'general'
    CHECK (kind IN ('general', 'review'));
  ALTER TABLE tasks ADD COLUMN review_json TEXT
    CHECK (review_json IS NULL OR json_valid(review_json));
  ALTER TABLE tasks ADD COLUMN auto_approved INTEGER NOT NULL DEFAULT 0
    CHECK (auto_approved IN (0, 1));
  `,

  // v18 (#306): a question closed because its worker's run ended. It stays
  // `expired` (closed without an answer); the reason says it never timed out.
  `
  ALTER TABLE questions ADD COLUMN close_reason TEXT CHECK (close_reason IN ('worker_ended'));
  `,

  // v19 (#341): a session that ended its turn on a question to me, and its
  // reminders. One open alert per session; a closed one says how it ended.
  `
  CREATE TABLE idle_alerts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    question TEXT NOT NULL,
    armed_at TEXT NOT NULL,
    due_at TEXT NOT NULL,
    state TEXT NOT NULL DEFAULT 'open'
      CHECK (state IN ('open', 'moved', 'ended', 'answered', 'stopped')),
    sent_count INTEGER NOT NULL DEFAULT 0,
    post_id INTEGER REFERENCES outbox (id),
    closed_at TEXT
  );
  CREATE UNIQUE INDEX idle_alerts_open ON idle_alerts (session_id) WHERE state = 'open';
  `,

  // v20 (#271): recent readings of each quota window's current period, for
  // the exhaustion estimate. Thinned and pruned on every reading (`BUDGET.history`).
  `
  CREATE TABLE platform_budget_history (
    platform TEXT NOT NULL,
    window TEXT NOT NULL,
    used_percent REAL NOT NULL CHECK (used_percent BETWEEN 0 AND 100),
    resets_at TEXT NOT NULL,
    observed_at TEXT NOT NULL,
    PRIMARY KEY (platform, window, observed_at)
  );
  `,

  // v21 (#273): one row per claim of a task, closed when the holder lets go,
  // plus what kind of work a task is. Tasks held right now get an open
  // attempt from their audit events; earlier attempts aren't recorded.
  `
  CREATE TABLE task_attempts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    attempt INTEGER NOT NULL CHECK (attempt >= 1),
    session_id TEXT NOT NULL REFERENCES sessions (id),
    platform TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    settings_source TEXT CHECK (settings_source IN ('self', 'worker')),
    started_at TEXT NOT NULL,
    ended_at TEXT,
    outcome TEXT CHECK (outcome IN ('completed', 'failed', 'canceled', 'released')),
    CHECK ((ended_at IS NULL) = (outcome IS NULL)),
    UNIQUE (task_id, attempt)
  );
  CREATE INDEX task_attempts_by_platform ON task_attempts (platform, started_at);
  ALTER TABLE tasks ADD COLUMN work_type TEXT;
  ALTER TABLE tasks ADD COLUMN work_tier TEXT
    CHECK (work_tier IN ('trivial', 'standard', 'hard'));
  ALTER TABLE tasks ADD COLUMN issue_ref TEXT;
  ALTER TABLE tasks ADD COLUMN estimate_json TEXT
    CHECK (estimate_json IS NULL OR json_valid(estimate_json));
  INSERT INTO task_attempts (task_id, attempt, session_id, platform, started_at)
    SELECT t.id, MAX(1, COUNT(e.id)), t.holder, t.target_platform,
      COALESCE(MAX(e.at), t.updated_at)
    FROM tasks t
    LEFT JOIN events e ON e.kind = 'task.state' AND json_extract(e.data, '$.task') = t.id
      AND json_extract(e.data, '$.from') = 'submitted'
      AND json_extract(e.data, '$.to') = 'working'
    WHERE t.state IN ('working', 'input-required') AND t.holder IS NOT NULL
    GROUP BY t.id;
  `,
  // v22: whether a session takes pool tasks from every project (#301).
  `ALTER TABLE sessions ADD COLUMN cross_project INTEGER NOT NULL DEFAULT 0;`,
  // v23: keep the term and human gate even when nobody holds the lock.
  `CREATE TABLE orchestrator_lock (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    holder TEXT REFERENCES sessions(id),
    epoch INTEGER NOT NULL DEFAULT 0,
    taken_at TEXT,
    last_active_at TEXT,
    needs_click INTEGER NOT NULL DEFAULT 0,
    candidate TEXT REFERENCES sessions(id),
    request_id TEXT,
    requested_at TEXT
  );
  INSERT INTO orchestrator_lock(singleton) VALUES (1);`,
  // v24 (Phase 5, Wave 3, #179): exclusive per-worktree locks (separate from
  // leases so locks survive > 2 h worker hibernation) and dedicated headless
  // worker approvals matching docs/phase-5.md and worker-approvals.ts (no
  // held_ping_id; desktop approvals stay untouched).
  `
  CREATE TABLE worktree_locks (
    worktree_path TEXT PRIMARY KEY,
    repo_root TEXT NOT NULL,
    task_id TEXT NOT NULL REFERENCES tasks (id),
    worker_run_id TEXT NOT NULL REFERENCES worker_runs (id),
    branch TEXT NOT NULL,
    acquired_at TEXT NOT NULL,
    released_at TEXT
  );
  CREATE INDEX worktree_locks_active ON worktree_locks (repo_root) WHERE released_at IS NULL;
  CREATE INDEX worktree_locks_by_task ON worktree_locks (task_id);
  CREATE INDEX worktree_locks_by_run ON worktree_locks (worker_run_id);

  CREATE TABLE worker_approvals (
    id TEXT PRIMARY KEY,
    worker_run_id TEXT NOT NULL REFERENCES worker_runs (id),
    session_id TEXT NOT NULL REFERENCES sessions (id),
    platform TEXT NOT NULL,
    tool_name TEXT NOT NULL,
    tier TEXT NOT NULL CHECK (tier IN ('approvable', 'deny_only')),
    state TEXT NOT NULL DEFAULT 'waiting'
      CHECK (state IN ('waiting', 'approved', 'denied', 'cancelled', 'expired')),
    reason TEXT,
    post_id INTEGER REFERENCES outbox (id),
    created_at TEXT NOT NULL,
    deadline_at TEXT NOT NULL,
    closed_at TEXT,
    CHECK ((state = 'waiting') = (closed_at IS NULL)),
    CHECK ((state = 'waiting') = (reason IS NULL)),
    CHECK (reason IS NULL OR trim(reason) != ''),
    CHECK (state != 'approved' OR tier = 'approvable'),
    CHECK (state != 'approved' OR reason = 'button')
  );
  CREATE INDEX worker_approvals_waiting ON worker_approvals (deadline_at)
    WHERE state = 'waiting';
  CREATE INDEX worker_approvals_by_run ON worker_approvals (worker_run_id, state);
  CREATE INDEX worker_approvals_by_session ON worker_approvals (session_id, state);
  `,
  // v25 (Dispatcher Step 3, #407, docs/dispatcher.md): persistent work queue
  // items and links to tasks. Task state stays in `tasks` and is never copied.
  `
  CREATE TABLE work_items (
    id TEXT PRIMARY KEY,
    request_id TEXT NOT NULL UNIQUE,
    created_by TEXT NOT NULL REFERENCES sessions (id),
    lock_epoch INTEGER NOT NULL CHECK (lock_epoch >= 1),
    title TEXT NOT NULL,
    brief TEXT NOT NULL,
    project TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('read_only', 'workspace_edit')),
    work_type TEXT,
    work_tier TEXT CHECK (work_tier IN ('trivial', 'standard', 'hard')),
    issue_ref TEXT,
    estimate_json TEXT CHECK (estimate_json IS NULL OR json_valid(estimate_json)),
    routes_json TEXT NOT NULL CHECK (json_valid(routes_json)),
    priority INTEGER NOT NULL CHECK (priority IN (1, 2, 3)),
    depends_on_json TEXT NOT NULL CHECK (json_valid(depends_on_json)),
    pr_repo TEXT,
    pr_number INTEGER CHECK (pr_number IS NULL OR pr_number >= 1),
    state TEXT NOT NULL CHECK (state IN ('queued', 'dispatched', 'reported', 'accepted', 'held', 'canceled')),
    reason TEXT,
    reason_code TEXT,
    outside_work INTEGER NOT NULL DEFAULT 0 CHECK (outside_work IN (0, 1)),
    last_decision_json TEXT CHECK (last_decision_json IS NULL OR json_valid(last_decision_json)),
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    CHECK ((pr_repo IS NULL) = (pr_number IS NULL))
  );
  CREATE INDEX work_items_by_state ON work_items (state, priority, created_at, id);
  CREATE INDEX work_items_by_project ON work_items (project, state);
  CREATE INDEX work_items_by_creator ON work_items (created_by, state);

  CREATE TABLE work_item_tasks (
    work_item_id TEXT NOT NULL REFERENCES work_items (id),
    task_id TEXT NOT NULL UNIQUE REFERENCES tasks (id),
    platform TEXT NOT NULL,
    model TEXT,
    effort TEXT,
    scores_json TEXT CHECK (scores_json IS NULL OR json_valid(scores_json)),
    created_at TEXT NOT NULL,
    PRIMARY KEY (work_item_id, task_id)
  );
  CREATE INDEX work_item_tasks_by_item ON work_item_tasks (work_item_id, created_at, task_id);
  `,
  // v26 (Dispatcher Step 6, #410): the 'unclaimed' notice. SQLite can't change
  // a CHECK, so the table is rebuilt; nothing refers to it.
  `
  CREATE TABLE task_inbox_v26 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    task_id TEXT NOT NULL REFERENCES tasks (id),
    kind TEXT NOT NULL CHECK (kind IN ('offer', 'message', 'notice')),
    message_id INTEGER REFERENCES task_messages (id),
    notice TEXT CHECK (notice IN ('approved', 'canceled', 'input-required', 'completed',
      'failed', 'rejected', 'unclaimed')),
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    delivered_via TEXT,
    CHECK ((kind = 'message') = (message_id IS NOT NULL)),
    CHECK ((kind = 'notice') = (notice IS NOT NULL)),
    FOREIGN KEY (message_id, task_id) REFERENCES task_messages (id, task_id)
  );
  INSERT INTO task_inbox_v26 (id, session_id, task_id, kind, message_id, notice, created_at,
      delivered_at, delivered_via)
    SELECT id, session_id, task_id, kind, message_id, notice, created_at, delivered_at,
      delivered_via FROM task_inbox;
  DROP TABLE task_inbox;
  ALTER TABLE task_inbox_v26 RENAME TO task_inbox;
  CREATE INDEX task_inbox_undelivered ON task_inbox (session_id, delivered_at, id);
  `,
  // v27 (Dispatcher Step 7, #411): the 'pr-closed' notice, by a rebuild like v26's.
  `
  CREATE TABLE task_inbox_v27 (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id TEXT NOT NULL REFERENCES sessions (id),
    task_id TEXT NOT NULL REFERENCES tasks (id),
    kind TEXT NOT NULL CHECK (kind IN ('offer', 'message', 'notice')),
    message_id INTEGER REFERENCES task_messages (id),
    notice TEXT CHECK (notice IN ('approved', 'canceled', 'input-required', 'completed',
      'failed', 'rejected', 'unclaimed', 'pr-closed')),
    created_at TEXT NOT NULL,
    delivered_at TEXT,
    delivered_via TEXT,
    CHECK ((kind = 'message') = (message_id IS NOT NULL)),
    CHECK ((kind = 'notice') = (notice IS NOT NULL)),
    FOREIGN KEY (message_id, task_id) REFERENCES task_messages (id, task_id)
  );
  INSERT INTO task_inbox_v27 (id, session_id, task_id, kind, message_id, notice, created_at,
      delivered_at, delivered_via)
    SELECT id, session_id, task_id, kind, message_id, notice, created_at, delivered_at,
      delivered_via FROM task_inbox;
  DROP TABLE task_inbox;
  ALTER TABLE task_inbox_v27 RENAME TO task_inbox;
  CREATE INDEX task_inbox_undelivered ON task_inbox (session_id, delivered_at, id);
  `,
  // v28 (#492): keys replaced since a compaction that the agent may still hold.
  `ALTER TABLE sessions ADD COLUMN old_key_hashes TEXT NOT NULL DEFAULT '[]';`,
  // v29 (#479): the Claude desktop app's ID for a session, for its link.
  `ALTER TABLE sessions ADD COLUMN host_session_id TEXT;`,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/** Replaced keys a session may have working at once (#492). */
export const MAX_OLD_SESSION_KEYS = 4;

/** A lease lapses this long after its holder's last activity (#31, Q22). */
export const LEASE_IDLE_MS = 2 * 60 * 60_000;

/** Outbox target for a DM to me; anything else is a channel name without `#`. */
export const DM_TARGET = '@me';

/** Where a session runs: an app (`desktop`), an interactive CLI, or a broker-spawned worker. */
export const SESSION_SURFACES = ['desktop', 'cli', 'worker'] as const;

export type SessionSurface = (typeof SESSION_SURFACES)[number];

export interface SessionRecord {
  id: string;
  platform: Platform;
  project: string;
  branch: string | null;
  purpose: string | null;
  /** Channel name the session posts to (`proj-x` or `agents`). */
  channel: string;
  slackChannelId: string | null;
  threadTs: string | null;
  /** The app's own session ID (from hooks), when known. */
  appSessionId: string | null;
  /** The Claude desktop app's own ID for the session (`local_…`), when its hook sent one. */
  hostSessionId: string | null;
  /** When the session's thread root was queued; null until its first post. */
  announcedAt: string | null;
  /** Where the session runs; `desktop` until a hook says otherwise. Internal: never on an AgentCard (T14). */
  surface: SessionSurface;
  /** Whether an authenticated `/hook` lifecycle event ever arrived for it. Internal (T14). */
  hookVerified: boolean;
  /** Registered with `scope: "all"`: its pool is its platform's tasks in every project (#301). */
  crossProject: boolean;
  createdAt: string;
  lastSeenAt: string;
}

export type HeldPingState = 'held' | 'sent' | 'cancelled' | 'throttled' | 'stale';

/** A hook ping (an approval DM) waiting out its grace period. */
export interface HeldPingRecord {
  id: number;
  sessionId: string;
  kind: string;
  /** Slack mrkdwn, already escaped. */
  text: string;
  /** Tool that asked for permission (redacted; for tool-scoped cancellation, #262). */
  toolName: string | null;
  /** Unambiguous summary of the tool call when no hash/call ID is available (#262). */
  toolSummary: string | null;
  /** Opaque invocation ID (`tool_use_id`, `call_id`, …) for exact correlation (#262). */
  toolCallId: string | null;
  /** SHA-256 hex digest of canonical `(toolName, toolInput)` (#262). */
  toolInputHash: string | null;
  /** Outbox row of the plain permission DM once sent, cleared once edited (#262). */
  postId: number | null;
  createdAt: string;
  dueAt: string;
  state: HeldPingState;
}

/** Whether a permission prompt can be approved from Slack, or only denied (Phase 4, A1). */
export type ApprovalTier = 'approvable' | 'deny_only';

/**
 * `approved` and `denied` are the answer I sent from Slack, which the hook
 * passes on; the app ignores it if I had already answered there (#181).
 */
export type ApprovalState = 'waiting' | 'approved' | 'denied' | 'cancelled' | 'expired';

/** A held permission prompt waiting for my answer in Slack (Phase 4). */
export interface ApprovalRecord {
  id: string;
  sessionId: string;
  platform: Platform;
  heldPingId: number;
  tier: ApprovalTier;
  state: ApprovalState;
  /** Why it closed (`button`, `stop`, `deadline`…); null while waiting. */
  reason: string | null;
  /** The outbox row of its DM, once the grace period ended. */
  postId: number | null;
  createdAt: string;
  deadlineAt: string;
  closedAt: string | null;
}

/**
 * An exclusive per-worktree lock for a Wave 3 edit worker (#179), independent
 * of leases. Callers must pass canonical `realpath` values for `worktreePath`
 * and `repoRoot` (matching `worker_runs.repo_root`): SQLite compares paths
 * with binary equality.
 */
export interface WorktreeLockRecord {
  worktreePath: string;
  repoRoot: string;
  taskId: string;
  workerRunId: string;
  branch: string;
  acquiredAt: string;
  releasedAt: string | null;
}

export interface NewWorktreeLock {
  worktreePath: string;
  repoRoot: string;
  taskId: string;
  workerRunId: string;
  branch: string;
}

/**
 * A dedicated headless approval record aligned with `docs/phase-5.md` and
 * `src/broker/worker-approvals.ts` (no `held_ping_id`, separate from Phase 4
 * `approvals`).
 */
export interface WorkerApprovalRecord {
  id: string;
  workerRunId: string;
  sessionId: string;
  platform: Platform;
  toolName: string;
  tier: ApprovalTier;
  state: ApprovalState;
  reason: string | null;
  postId: number | null;
  createdAt: string;
  deadlineAt: string;
  closedAt: string | null;
}

export interface NewWorkerApproval {
  id: string;
  workerRunId: string;
  sessionId: string;
  platform: Platform;
  toolName: string;
  tier: ApprovalTier;
  createdAt: Date;
  deadlineAt: Date;
}

/** An fyi notification waiting for the daily digest. */
export interface DigestItemRecord {
  id: number;
  sessionId: string;
  /** Slack mrkdwn, already escaped. */
  text: string;
  createdAt: string;
}

export interface NewEvent {
  kind: string;
  platform?: Platform | null;
  sessionId?: string | null;
  data?: Record<string, unknown>;
}

export interface OutboxRecord {
  id: number;
  target: string;
  sessionId: string | null;
  inThread: boolean;
  text: string;
  username: string | null;
  icon: string | null;
  state: 'queued' | 'sent' | 'failed';
  attempts: number;
  lastError: string | null;
  slackChannelId: string | null;
  slackTs: string | null;
  /** Block Kit blocks; `text` is the notification fallback. */
  blocks: unknown[] | null;
  /** Post this as a reply under that post (a task's thread), once it's sent. */
  replyTo: number | null;
  /** An edit: replaces message `editTs` in channel `target` rather than posting. */
  editTs: string | null;
  createdAt: string;
  sentAt: string | null;
  /** When the network first failed this post (#105); null while it hasn't. */
  failingSince: string | null;
}

export interface NewPost {
  blocks?: unknown[] | null;
  target: string;
  sessionId?: string | null;
  /** Post into the session's thread (or start it). */
  inThread?: boolean;
  text: string;
  username?: string | null;
  icon?: string | null;
  /** Repeating a key returns the existing post instead of queueing a duplicate. */
  idemKey?: string | null;
  /** Reply under this post (a task's thread root); posted top-level if it never got sent. */
  replyTo?: number | null;
}

/** How an inbox message or question outcome reached the agent. */
export type DeliveryVia =
  | 'check_inbox'
  | 'wait_for_reply'
  | 'ask_human'
  | 'stop_hook'
  /** Taken for a hibernated worker's resumed turn (#177, Task 7a); can still be put back. */
  | 'worker_resume'
  /** A `worker_resume` delivery whose turn ended: read, never put back (D-R). */
  | 'worker_resume_confirmed';

export type QuestionState = 'open' | 'answered' | 'expired';
export type AnswerSource = 'button' | 'reply';
/** Why a question closed without an answer before it timed out (#306). */
export type QuestionCloseReason = 'worker_ended';

export interface QuestionRecord {
  id: string;
  sessionId: string;
  text: string;
  options: string[];
  defaultAnswer: string;
  state: QuestionState;
  answer: string | null;
  answeredBy: string | null;
  answerSource: AnswerSource | null;
  postId: number | null;
  reminderPostId: number | null;
  createdAt: string;
  remindAt: string | null;
  remindedAt: string | null;
  expiresAt: string;
  closedAt: string | null;
  closeReason: QuestionCloseReason | null;
  deliveredAt: string | null;
  deliveredVia: DeliveryVia | null;
}

export interface NewQuestion {
  id: string;
  sessionId: string;
  text: string;
  options: readonly string[];
  defaultAnswer: string;
  remindAt: Date | null;
  expiresAt: Date;
}

export interface InboxRecord {
  id: number;
  sessionId: string;
  sender: 'human';
  slackUser: string;
  body: string;
  slackChannelId: string;
  slackTs: string;
  createdAt: string;
  deliveredAt: string | null;
  deliveredVia: DeliveryVia | null;
  /** Set when this reply answered a question; delivered with the question's outcome. */
  questionId: string | null;
}

export interface NewInboxMessage {
  questionId?: string | null;
  sessionId: string;
  slackUser: string;
  body: string;
  slackChannelId: string;
  slackTs: string;
}

type Row = Record<string, unknown>;

/** Whether a completion was matched to the ping `hp` by name and input (#465). */
const CALL_DONE = `EXISTS (SELECT 1 FROM events d WHERE d.session_id = hp.session_id AND d.kind = 'ping.done' AND json_extract(d.data, '$.pingId') = hp.id)`;

export class Store {
  readonly db: DatabaseSync;
  private readonly now: () => Date;

  /**
   * `readOnly` is for local scripts that read a running broker's database: it
   * must exist at this schema version, and nothing can be written or migrated.
   */
  constructor(file: string, options: { now?: () => Date; readOnly?: boolean } = {}) {
    this.now = options.now ?? (() => new Date());
    if (options.readOnly) {
      this.db = new DatabaseSync(file, { readOnly: true });
      this.db.exec('PRAGMA busy_timeout = 5000;');
      const version = this.schemaVersion;
      if (version !== SCHEMA_VERSION) {
        this.db.close();
        throw new Error(
          `Database schema v${version} doesn't match this checkout (v${SCHEMA_VERSION}).`,
        );
      }
      return;
    }
    if (file !== ':memory:') mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(
      'PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;',
    );
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  get schemaVersion(): number {
    const row = this.db.prepare('PRAGMA user_version').get() as Row;
    return Number(row.user_version);
  }

  private migrate(): void {
    const current = this.schemaVersion;
    if (current > SCHEMA_VERSION) {
      throw new Error(
        `Database schema v${current} is newer than this broker (v${SCHEMA_VERSION}); update agent-bus.`,
      );
    }
    if (current === SCHEMA_VERSION) return;
    // Batch all pending migrations in one transaction so a new DB commits once.
    this.transaction(() => {
      for (let version = current; version < SCHEMA_VERSION; version++) {
        this.db.exec(found(MIGRATIONS[version], `migration ${version + 1}`));
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      }
    });
  }

  /** Runs `work` in one transaction; a nested call joins the outer transaction. */
  transaction<T>(work: () => T): T {
    if (this.depth > 0) {
      this.depth++;
      try {
        return work();
      } finally {
        this.depth--;
      }
    }
    this.db.exec('BEGIN IMMEDIATE');
    this.depth = 1;
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    } finally {
      this.depth = 0;
    }
  }

  private depth = 0;

  private timestamp(): string {
    return this.now().toISOString();
  }

  // Sessions

  insertSession(
    session: Pick<
      SessionRecord,
      'id' | 'platform' | 'project' | 'branch' | 'purpose' | 'channel'
    > & {
      appSessionId?: string | null;
      surface?: SessionSurface;
      hookVerified?: boolean;
      crossProject?: boolean;
    },
  ): SessionRecord {
    const at = this.timestamp();
    this.db
      .prepare(
        `INSERT INTO sessions
           (id, platform, project, branch, purpose, channel, app_session_id, surface,
            hook_verified, cross_project, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        session.id,
        session.platform,
        session.project,
        session.branch,
        session.purpose,
        session.channel,
        session.appSessionId ?? null,
        session.surface ?? 'desktop',
        session.hookVerified ? 1 : 0,
        session.crossProject ? 1 : 0,
        at,
        at,
      );
    return found(this.getSession(session.id), `session ${session.id}`);
  }

  getSession(id: string): SessionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM sessions WHERE id = ?').get(id) as Row | undefined;
    return row && toSession(row);
  }

  findByAppSession(platform: Platform, appSessionId: string): SessionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE platform = ? AND app_session_id = ?')
      .get(platform, appSessionId) as Row | undefined;
    return row && toSession(row);
  }

  /**
   * Records that an authenticated hook event arrived for the session, and
   * where it runs when the hook said (otherwise the known surface stays; a
   * `worker` is never relabelled).
   */
  markHookVerified(id: string, surface?: HookSurface): void {
    this.db
      .prepare(
        `UPDATE sessions SET hook_verified = 1,
           surface = CASE WHEN surface = 'worker' THEN surface ELSE COALESCE(?, surface) END
         WHERE id = ?`,
      )
      .run(surface ?? null, id);
  }

  setHostSessionId(id: string, hostSessionId: string): void {
    this.db.prepare('UPDATE sessions SET host_session_id = ? WHERE id = ?').run(hostSessionId, id);
  }

  markAnnounced(id: string): void {
    this.db.prepare('UPDATE sessions SET announced_at = ? WHERE id = ?').run(this.timestamp(), id);
  }

  /** Updates purpose/branch when given, and marks the session as seen. */
  touchSession(id: string, changes: { purpose?: string; branch?: string } = {}): void {
    const at = this.now();
    this.db
      .prepare(
        `UPDATE sessions SET purpose = COALESCE(?, purpose), branch = COALESCE(?, branch),
         last_seen_at = ? WHERE id = ?`,
      )
      .run(changes.purpose ?? null, changes.branch ?? null, at.toISOString(), id);
    this.db
      .prepare(
        'UPDATE orchestrator_lock SET last_active_at = ? WHERE holder = ? AND last_active_at > ?',
      )
      .run(at.toISOString(), id, new Date(at.getTime() - LEASE_IDLE_MS).toISOString());
    // A session's activity keeps its leases (#31, Q22), but only ones still
    // live: a lapsed lease stays lapsed until it's claimed again.
    this.db
      .prepare(
        `UPDATE leases SET renewed_at = ?, expires_at = ?
         WHERE holder = ? AND expires_at > ?`,
      )
      .run(
        at.toISOString(),
        new Date(at.getTime() + LEASE_IDLE_MS).toISOString(),
        id,
        at.toISOString(),
      );
  }

  /** Turns a session's cross-project scope on or off (#301). */
  setCrossProject(id: string, crossProject: boolean): void {
    this.db
      .prepare('UPDATE sessions SET cross_project = ? WHERE id = ?')
      .run(crossProject ? 1 : 0, id);
  }

  /**
   * Deletes a session's undelivered offers from other projects than its own;
   * they're made again if its scope is turned back on (#301).
   */
  dropWaitingOffers(sessionId: string): void {
    this.db
      .prepare(
        `DELETE FROM task_inbox
         WHERE session_id = ? AND kind = 'offer' AND delivered_at IS NULL
           AND task_id IN (SELECT id FROM tasks
                           WHERE target_project != (SELECT project FROM sessions WHERE id = ?))`,
      )
      .run(sessionId, sessionId);
  }

  /** The project of each open task a session holds, one entry per task (#301). */
  openTaskProjects(sessionId: string): string[] {
    const rows = this.db
      .prepare(
        `SELECT target_project FROM tasks
         WHERE holder = ? AND state IN ('working', 'input-required') ORDER BY target_project`,
      )
      .all(sessionId) as Row[];
    return rows.map((row) => String(row.target_project));
  }

  /** A button issued to an old session credential cannot grant the new one a term. */
  private cancelCandidate(id: string): void {
    this.db
      .prepare(
        'UPDATE orchestrator_lock SET candidate = NULL, request_id = NULL, requested_at = NULL WHERE candidate = ?',
      )
      .run(id);
  }

  /**
   * Keep the hash out of SessionRecord so it cannot travel to a post or log (#65).
   * The key it replaces stops working at once, and so does any older one,
   * unless `keepOld` (#492).
   */
  setSessionKeyHash(id: string, keyHash: string, keepOld = false): void {
    const replaced = this.sessionKeyHash(id);
    const old = keepOld && replaced ? [...this.oldSessionKeyHashes(id), replaced] : [];
    // The oldest is the last one the agent used, or the first it was given if it used none
    // since: the one it most likely still has, so it's never the one to go.
    if (old.length > MAX_OLD_SESSION_KEYS) old.splice(1, old.length - MAX_OLD_SESSION_KEYS);
    this.cancelCandidate(id);
    this.db
      .prepare(
        'UPDATE sessions SET key_hash = ?, key_issued_at = ?, old_key_hashes = ? WHERE id = ?',
      )
      .run(keyHash, this.timestamp(), JSON.stringify(old), id);
  }

  /** Replaced keys that still work, oldest first (#492). */
  oldSessionKeyHashes(id: string): string[] {
    const row = this.db.prepare('SELECT old_key_hashes FROM sessions WHERE id = ?').get(id) as
      Row | undefined;
    return row ? (JSON.parse(String(row.old_key_hashes)) as string[]) : [];
  }

  /** Ends every replaced key but the newest `count` (#492). */
  keepOldSessionKeys(id: string, count: number): void {
    const old = this.oldSessionKeyHashes(id);
    if (old.length <= count) return;
    this.db
      .prepare('UPDATE sessions SET old_key_hashes = ? WHERE id = ?')
      .run(JSON.stringify(old.slice(old.length - count)), id);
  }

  clearSessionKey(id: string): void {
    this.cancelCandidate(id);
    this.db
      .prepare(
        "UPDATE sessions SET key_hash = NULL, key_issued_at = NULL, old_key_hashes = '[]' WHERE id = ?",
      )
      .run(id);
  }

  /** A session's current key hash; undefined when it has none yet. */
  sessionKeyHash(id: string): string | undefined {
    const row = this.db.prepare('SELECT key_hash FROM sessions WHERE id = ?').get(id) as
      Row | undefined;
    return nullableString(row?.key_hash) ?? undefined;
  }

  setThread(id: string, slackChannelId: string, threadTs: string): void {
    this.db
      .prepare('UPDATE sessions SET slack_channel_id = ?, thread_ts = ? WHERE id = ?')
      .run(slackChannelId, threadTs, id);
  }

  /** The session whose Slack thread starts at `threadTs` in `channelId`. */
  findByThread(channelId: string, threadTs: string): SessionRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE slack_channel_id = ? AND thread_ts = ?')
      .get(channelId, threadTs) as Row | undefined;
    return row && toSession(row);
  }

  /** The session a sent post belongs to (e.g. an urgent DM), by its Slack channel and ts. */
  findByPost(channelId: string, ts: string): SessionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT sessions.* FROM outbox JOIN sessions ON sessions.id = outbox.session_id
         WHERE outbox.slack_channel_id = ? AND outbox.slack_ts = ?`,
      )
      .get(channelId, ts) as Row | undefined;
    return row && toSession(row);
  }

  // Inbox

  /** Stores one of my messages for a session; `inserted` is false for a repeat of the same Slack message. */
  addToInbox(message: NewInboxMessage): { record: InboxRecord; inserted: boolean } {
    const result = this.db
      .prepare(
        `INSERT OR IGNORE INTO inbox
           (session_id, sender, slack_user, body, slack_channel_id, slack_ts, created_at, question_id)
         VALUES (?, 'human', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        message.sessionId,
        message.slackUser,
        message.body,
        message.slackChannelId,
        message.slackTs,
        this.timestamp(),
        message.questionId ?? null,
      );
    const row = this.db
      .prepare('SELECT * FROM inbox WHERE slack_channel_id = ? AND slack_ts = ?')
      .get(message.slackChannelId, message.slackTs) as Row;
    return { record: toInbox(row), inserted: Number(result.changes) === 1 };
  }

  inboxByIds(ids: readonly number[]): InboxRecord[] {
    const statement = this.db.prepare('SELECT * FROM inbox WHERE id = ?');
    return ids
      .map((id) => statement.get(id) as Row | undefined)
      .filter((row): row is Row => row !== undefined)
      .map(toInbox);
  }

  findInbox(channelId: string, ts: string): InboxRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM inbox WHERE slack_channel_id = ? AND slack_ts = ?')
      .get(channelId, ts) as Row | undefined;
    return row && toInbox(row);
  }

  /**
   * Undelivered plain messages for a session, oldest first. Replies that
   * answered a question are delivered with that question's outcome instead.
   */
  undelivered(sessionId: string, limit: number): InboxRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM inbox WHERE session_id = ? AND delivered_at IS NULL AND question_id IS NULL
         ORDER BY id LIMIT ?`,
      )
      .all(sessionId, limit) as Row[];
    return rows.map(toInbox);
  }

  countUndelivered(sessionId: string): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS n FROM inbox
         WHERE session_id = ? AND delivered_at IS NULL AND question_id IS NULL`,
      )
      .get(sessionId) as Row;
    return Number(row.n);
  }

  /** Inbox rows (replies) that answered a question. */
  questionReplies(questionId: string): InboxRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM inbox WHERE question_id = ? ORDER BY id')
      .all(questionId) as Row[];
    return rows.map(toInbox);
  }

  // Questions

  insertQuestion(question: NewQuestion): QuestionRecord {
    this.db
      .prepare(
        `INSERT INTO questions
           (id, session_id, text, options, default_answer, created_at, remind_at, expires_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        question.id,
        question.sessionId,
        question.text,
        JSON.stringify(question.options),
        question.defaultAnswer,
        this.timestamp(),
        question.remindAt?.toISOString() ?? null,
        question.expiresAt.toISOString(),
      );
    return found(this.getQuestion(question.id), `question ${question.id}`);
  }

  getQuestion(id: string): QuestionRecord | undefined {
    const row = this.db.prepare('SELECT * FROM questions WHERE id = ?').get(id) as Row | undefined;
    return row && toQuestion(row);
  }

  setQuestionPost(id: string, field: 'post' | 'reminder', postId: number): void {
    const column = field === 'post' ? 'post_id' : 'reminder_post_id';
    const extra = field === 'reminder' ? ', reminded_at = ?' : '';
    const params: SQLInputValue[] =
      field === 'reminder' ? [postId, this.timestamp(), id] : [postId, id];
    this.db.prepare(`UPDATE questions SET ${column} = ?${extra} WHERE id = ?`).run(...params);
  }

  openQuestions(sessionId: string): QuestionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM questions WHERE session_id = ? AND state = 'open' ORDER BY created_at",
      )
      .all(sessionId) as Row[];
    return rows.map(toQuestion);
  }

  /** The question whose DM (or reminder DM) was sent as this Slack message. */
  questionByPost(channelId: string, ts: string): QuestionRecord | undefined {
    const row = this.db
      .prepare(
        `SELECT questions.* FROM questions JOIN outbox
           ON outbox.id = questions.post_id OR outbox.id = questions.reminder_post_id
         WHERE outbox.slack_channel_id = ? AND outbox.slack_ts = ?`,
      )
      .get(channelId, ts) as Row | undefined;
    return row && toQuestion(row);
  }

  /**
   * Closes an open question (compare-and-swap on `state = 'open'`). Returns
   * false when it was already answered or expired: the first answer wins.
   */
  closeQuestion(
    id: string,
    outcome:
      | { state: 'answered'; answer: string; answeredBy: string; source: AnswerSource }
      | { state: 'expired'; reason?: QuestionCloseReason },
  ): boolean {
    const answered = outcome.state === 'answered' ? outcome : undefined;
    const reason = outcome.state === 'expired' ? outcome.reason : undefined;
    const result = this.db
      .prepare(
        `UPDATE questions SET state = ?, answer = ?, answered_by = ?, answer_source = ?, closed_at = ?,
           close_reason = ?
         WHERE id = ? AND state = 'open'`,
      )
      .run(
        outcome.state,
        answered?.answer ?? null,
        answered?.answeredBy ?? null,
        answered?.source ?? null,
        this.timestamp(),
        reason ?? null,
        id,
      );
    return Number(result.changes) === 1;
  }

  /** Open questions whose reminder is due and hasn't been sent. */
  dueReminders(now: Date): QuestionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions WHERE state = 'open' AND reminded_at IS NULL
         AND remind_at IS NOT NULL AND remind_at <= ? AND expires_at > ? ORDER BY remind_at`,
      )
      .all(now.toISOString(), now.toISOString()) as Row[];
    return rows.map(toQuestion);
  }

  dueExpiries(now: Date): QuestionRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM questions WHERE state = 'open' AND expires_at <= ? ORDER BY expires_at",
      )
      .all(now.toISOString()) as Row[];
    return rows.map(toQuestion);
  }

  /**
   * Answered or expired questions whose outcome the agent hasn't been given.
   * One closed because its worker ended (#306) has nobody to give it to.
   */
  undeliveredOutcomes(sessionId: string): QuestionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions WHERE session_id = ? AND state != 'open' AND delivered_at IS NULL
           AND close_reason IS NULL
         ORDER BY closed_at`,
      )
      .all(sessionId) as Row[];
    return rows.map(toQuestion);
  }

  /**
   * My answers a worker never finished a turn with (#306): not delivered, or
   * taken for a resumed turn that hasn't confirmed them.
   */
  unfinishedAnswers(sessionId: string): QuestionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions WHERE session_id = ? AND state = 'answered'
           AND (delivered_at IS NULL OR delivered_via = 'worker_resume')
         ORDER BY closed_at`,
      )
      .all(sessionId) as Row[];
    return rows.map(toQuestion);
  }

  /** Marks an outcome delivered, with the replies that answered it. */
  markQuestionDelivered(id: string, via: DeliveryVia): void {
    const at = this.timestamp();
    this.db
      .prepare(
        'UPDATE questions SET delivered_at = ?, delivered_via = ? WHERE id = ? AND delivered_at IS NULL',
      )
      .run(at, via, id);
    this.db
      .prepare(
        'UPDATE inbox SET delivered_at = ?, delivered_via = ? WHERE question_id = ? AND delivered_at IS NULL',
      )
      .run(at, via, id);
  }

  /**
   * Marks a worker's resumed inputs read once their turn ended (#177, Task
   * 7a): `worker_resume` becomes `worker_resume_confirmed`, with a
   * question's replies, so restart reconciliation (D-R) puts back only what
   * a turn never finished with.
   */
  confirmWorkerResume(messageIds: readonly number[], questionIds: readonly string[]): void {
    const confirmed: DeliveryVia = 'worker_resume_confirmed';
    this.transaction(() => {
      const message = this.db.prepare(
        "UPDATE inbox SET delivered_via = ? WHERE id = ? AND delivered_via = 'worker_resume'",
      );
      for (const id of messageIds) message.run(confirmed, id);
      const question = this.db.prepare(
        "UPDATE questions SET delivered_via = ? WHERE id = ? AND delivered_via = 'worker_resume'",
      );
      const replies = this.db.prepare(
        "UPDATE inbox SET delivered_via = ? WHERE question_id = ? AND delivered_via = 'worker_resume'",
      );
      for (const id of questionIds) {
        question.run(confirmed, id);
        replies.run(confirmed, id);
      }
    });
  }

  /**
   * What a session was given via `via` and hasn't confirmed: message and
   * question IDs, as `undelivered` and `undeliveredOutcomes` would give them
   * (a question's replies go with it). For restart reconciliation (#177, D-R).
   */
  deliveredVia(
    sessionId: string,
    via: DeliveryVia,
  ): { messageIds: number[]; questionIds: string[] } {
    const messages = this.db
      .prepare(
        `SELECT id FROM inbox
         WHERE session_id = ? AND delivered_via = ? AND question_id IS NULL ORDER BY id`,
      )
      .all(sessionId, via) as Row[];
    const questions = this.db
      .prepare('SELECT id FROM questions WHERE session_id = ? AND delivered_via = ? ORDER BY id')
      .all(sessionId, via) as Row[];
    return {
      messageIds: messages.map((row) => Number(row.id)),
      questionIds: questions.map((row) => String(row.id)),
    };
  }

  /**
   * Undoes a delivery the agent never received (a Stop hook whose response
   * didn't reach the app). Only rows delivered via `via` are touched.
   */
  /** Returns how many rows changed. */
  markUndelivered(ids: readonly number[], via: DeliveryVia): number {
    const statement = this.db.prepare(
      'UPDATE inbox SET delivered_at = NULL, delivered_via = NULL WHERE id = ? AND delivered_via = ?',
    );
    let changed = 0;
    for (const id of ids) changed += Number(statement.run(id, via).changes);
    return changed;
  }

  /** The question counterpart of markUndelivered, with the replies that answered it. */
  markQuestionUndelivered(id: string, via: DeliveryVia): number {
    const question = this.db
      .prepare(
        'UPDATE questions SET delivered_at = NULL, delivered_via = NULL WHERE id = ? AND delivered_via = ?',
      )
      .run(id, via);
    const replies = this.db
      .prepare(
        'UPDATE inbox SET delivered_at = NULL, delivered_via = NULL WHERE question_id = ? AND delivered_via = ?',
      )
      .run(id, via);
    return Number(question.changes) + Number(replies.changes);
  }

  markDelivered(ids: readonly number[], via: DeliveryVia): void {
    const statement = this.db.prepare(
      'UPDATE inbox SET delivered_at = ?, delivered_via = ? WHERE id = ? AND delivered_at IS NULL',
    );
    const at = this.timestamp();
    for (const id of ids) statement.run(at, via, id);
  }

  // Audit log

  appendEvent(event: NewEvent): number {
    const result = this.db
      .prepare('INSERT INTO events (at, kind, platform, session_id, data) VALUES (?, ?, ?, ?, ?)')
      .run(
        this.timestamp(),
        event.kind,
        event.platform ?? null,
        event.sessionId ?? null,
        JSON.stringify(event.data ?? {}),
      );
    return Number(result.lastInsertRowid);
  }

  /** The newest event of a kind for a session, optionally matching a top-level `data` field. */
  latestEvent(filter: {
    kind: string;
    sessionId: string;
    /** One value, or any of several. */
    dataField?: { name: string; value: string | readonly string[] };
  }): Record<string, unknown> | undefined {
    const where = ['kind = ?', 'session_id = ?'];
    const params: SQLInputValue[] = [filter.kind, filter.sessionId];
    if (filter.dataField) {
      const { name, value } = filter.dataField;
      const values = typeof value === 'string' ? [value] : value;
      where.push(`json_extract(data, ?) IN (${values.map(() => '?').join(', ')})`);
      params.push(`$.${name}`, ...values);
    }
    const row = this.db
      .prepare(
        `SELECT id, at, data FROM events WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT 1`,
      )
      .get(...params) as Row | undefined;
    return row
      ? {
          ...(JSON.parse(String(row.data)) as Record<string, unknown>),
          eventId: Number(row.id),
          eventAt: String(row.at),
        }
      : undefined;
  }

  /** Counts a session's events of a kind logged after event `afterId` (0: all of them). */
  countEventsAfter(filter: {
    kind: string;
    sessionId: string;
    afterId: number;
    dataField?: { name: string; value: string };
  }): number {
    const where = ['kind = ?', 'session_id = ?', 'id > ?'];
    const params: SQLInputValue[] = [filter.kind, filter.sessionId, filter.afterId];
    if (filter.dataField) {
      where.push('json_extract(data, ?) = ?');
      params.push(`$.${filter.dataField.name}`, filter.dataField.value);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM events WHERE ${where.join(' AND ')}`)
      .get(...params) as Row;
    return Number(row.n);
  }

  /** The newest event of a kind across all sessions, with its time. */
  latestEventOfKind(kind: string): { at: string; data: Record<string, unknown> } | undefined {
    const row = this.db
      .prepare('SELECT at, data FROM events WHERE kind = ? ORDER BY id DESC LIMIT 1')
      .get(kind) as Row | undefined;
    if (!row) return undefined;
    return { at: String(row.at), data: JSON.parse(String(row.data)) as Record<string, unknown> };
  }

  // Held pings (approval DMs in their grace period)

  holdPing(ping: {
    sessionId: string;
    kind: string;
    text: string;
    dueAt: Date;
    toolName?: string | null;
    toolSummary?: string | null;
    toolCallId?: string | null;
    toolInputHash?: string | null;
  }): HeldPingRecord {
    const result = this.db
      .prepare(
        `INSERT INTO held_pings
           (session_id, kind, text, tool_name, tool_summary, tool_call_id, tool_input_hash,
            created_at, due_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        ping.sessionId,
        ping.kind,
        ping.text,
        ping.toolName ?? null,
        ping.toolSummary ?? null,
        ping.toolCallId ?? null,
        ping.toolInputHash ?? null,
        this.timestamp(),
        ping.dueAt.toISOString(),
      );
    return found(this.heldPing(Number(result.lastInsertRowid)), 'new held ping');
  }

  heldPing(id: number): HeldPingRecord | undefined {
    const row = this.db.prepare('SELECT * FROM held_pings WHERE id = ?').get(id) as Row | undefined;
    return row ? toHeldPing(row) : undefined;
  }

  /** A session's pings still in their grace period. */
  heldPings(sessionId: string): HeldPingRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM held_pings WHERE session_id = ? AND state = 'held' ORDER BY id")
      .all(sessionId) as Row[];
    return rows.map(toHeldPing);
  }

  /** Held pings whose grace period is over, oldest first. */
  duePings(now: Date): HeldPingRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM held_pings WHERE state = 'held' AND due_at <= ? ORDER BY id")
      .all(now.toISOString()) as Row[];
    return rows.map(toHeldPing);
  }

  /** Closes a held ping once (compare-and-swap on `held`); false if already closed. */
  closeHeldPing(id: number, state: Exclude<HeldPingState, 'held'>): boolean {
    const result = this.db
      .prepare("UPDATE held_pings SET state = ?, closed_at = ? WHERE id = ? AND state = 'held'")
      .run(state, this.timestamp(), id);
    return Number(result.changes) === 1;
  }

  /** Links a sent plain permission DM's outbox row (or clears it once edited, #262). */
  setHeldPingPost(id: number, postId: number | null): void {
    this.db.prepare('UPDATE held_pings SET post_id = ? WHERE id = ?').run(postId, id);
  }

  /**
   * Plain permission DMs for a session sent since `since` that still have
   * their `post_id` (not yet edited to say it no longer waits, #262).
   */
  sentHeldPingsWithPost(sessionId: string, since: Date): HeldPingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM held_pings
         WHERE session_id = ? AND state = 'sent' AND post_id IS NOT NULL AND created_at >= ?
         ORDER BY id`,
      )
      .all(sessionId, since.toISOString()) as Row[];
    return rows.map(toHeldPing);
  }

  /**
   * Active permission pings held on other hook-verified sessions of the same
   * platform, for correlating an unlinked sibling session's keyed own-tool MCP
   * call back to the hook session whose `PermissionRequest` fired (#444).
   */
  siblingHeldPings(platform: Platform, excludeSessionId: string): HeldPingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT hp.* FROM held_pings hp
         JOIN sessions s ON s.id = hp.session_id
         WHERE s.platform = ? AND hp.session_id != ?
           AND s.hook_verified = 1 AND s.app_session_id IS NOT NULL
           AND hp.state = 'held' AND hp.kind = 'permission'
         ORDER BY hp.id`,
      )
      .all(platform, excludeSessionId) as Row[];
    return rows.map(toHeldPing);
  }

  /**
   * Recently sent plain permission DMs (with `post_id` still set) on other
   * hook-verified sessions of the same platform (#444).
   */
  siblingSentHeldPingsWithPost(
    platform: Platform,
    excludeSessionId: string,
    since: Date,
  ): HeldPingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT hp.* FROM held_pings hp
         JOIN sessions s ON s.id = hp.session_id
         WHERE s.platform = ? AND hp.session_id != ?
           AND s.hook_verified = 1 AND s.app_session_id IS NOT NULL
           AND hp.state = 'sent' AND hp.kind = 'permission'
           AND hp.post_id IS NOT NULL AND hp.created_at >= ?
         ORDER BY hp.id`,
      )
      .all(platform, excludeSessionId, since.toISOString()) as Row[];
    return rows.map(toHeldPing);
  }

  /**
   * Pings of a session cancelled or cleared since `since` without a matching
   * tool completion (superseded, Stop, a new prompt, an agent-bus call, etc.).
   * Their tool call may still be running even though no alert row is left for
   * it, so their fingerprints still count as other invocations (#262, #398).
   */
  cancelledInFlightPings(sessionId: string, since: Date): HeldPingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT hp.* FROM held_pings hp
         WHERE hp.session_id = ? AND hp.id IN (
           SELECT json_extract(e.data, '$.pingId') FROM events e
           WHERE e.session_id = ? AND e.kind IN ('ping.cancelled', 'ping.cleared') AND e.at >= ?
             AND json_extract(e.data, '$.reason') IS NOT 'PostToolUse')
           AND NOT ${CALL_DONE}
         ORDER BY hp.id`,
      )
      .all(sessionId, sessionId, since.toISOString()) as Row[];
    return rows.map(toHeldPing);
  }

  /**
   * Pings since `since` whose tool call may still be running although no
   * editable alert row is left for it: a plain DM throttled or rate limited
   * (never sent), and a flushed Phase 4 approval (`post_id` unset) whose
   * approval still waits, was approved in Slack, expired into the app prompt or
   * was cancelled without a matching tool completion (#262, #398).
   */
  inFlightPings(sessionId: string, since: Date): HeldPingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT hp.* FROM held_pings hp
         WHERE hp.session_id = ? AND hp.created_at >= ? AND (
           hp.state = 'throttled'
           OR (hp.state = 'sent' AND hp.post_id IS NULL AND EXISTS (
             SELECT 1 FROM approvals a
             WHERE a.held_ping_id = hp.id AND (
               a.state IN ('waiting', 'approved', 'expired')
               OR (a.state = 'cancelled' AND a.reason IS NOT 'PostToolUse'))))
         ) AND NOT ${CALL_DONE}
         ORDER BY hp.id`,
      )
      .all(sessionId, since.toISOString()) as Row[];
    return rows.map(toHeldPing);
  }

  /**
   * A session's permission pings for this tool name and input hash, of any age
   * and state, whose call hasn't been seen to finish (#465).
   */
  unfinishedPings(sessionId: string, toolName: string, toolInputHash: string): HeldPingRecord[] {
    const rows = this.db
      .prepare(
        `SELECT hp.* FROM held_pings hp
         WHERE hp.session_id = ? AND hp.kind = 'permission'
           AND hp.tool_name = ? AND hp.tool_input_hash = ?
           AND NOT ${CALL_DONE}
           AND NOT EXISTS (
             SELECT 1 FROM events e
             WHERE e.session_id = hp.session_id AND e.kind IN ('ping.cancelled', 'ping.cleared')
               AND json_extract(e.data, '$.pingId') = hp.id
               AND json_extract(e.data, '$.reason') IS 'PostToolUse')
           AND NOT EXISTS (
             SELECT 1 FROM approvals a
             WHERE a.held_ping_id = hp.id AND a.state = 'cancelled' AND a.reason IS 'PostToolUse')
         ORDER BY hp.id`,
      )
      .all(sessionId, toolName, toolInputHash) as Row[];
    return rows.map(toHeldPing);
  }

  // Approvals (Phase 4: permission prompts answered from Slack)

  createApproval(a: {
    id: string;
    sessionId: string;
    platform: Platform;
    heldPingId: number;
    tier: ApprovalTier;
    deadlineAt: Date;
  }): ApprovalRecord {
    this.db
      .prepare(
        `INSERT INTO approvals
           (id, session_id, platform, held_ping_id, tier, created_at, deadline_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        a.id,
        a.sessionId,
        a.platform,
        a.heldPingId,
        a.tier,
        this.timestamp(),
        a.deadlineAt.toISOString(),
      );
    return found(this.getApproval(a.id), 'new approval');
  }

  getApproval(id: string): ApprovalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  approvalForPing(heldPingId: number): ApprovalRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM approvals WHERE held_ping_id = ?')
      .get(heldPingId) as Row | undefined;
    return row ? toApproval(row) : undefined;
  }

  /** Approvals still waiting, oldest first: one session's, or all when omitted. */
  waitingApprovals(sessionId?: string): ApprovalRecord[] {
    const rows = (
      sessionId === undefined
        ? this.db
            .prepare("SELECT * FROM approvals WHERE state = 'waiting' ORDER BY created_at, id")
            .all()
        : this.db
            .prepare(
              "SELECT * FROM approvals WHERE session_id = ? AND state = 'waiting' ORDER BY created_at, id",
            )
            .all(sessionId)
    ) as Row[];
    return rows.map(toApproval);
  }

  /** Waiting approvals past their deadline, oldest first. */
  overdueApprovals(now: Date): ApprovalRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM approvals WHERE state = 'waiting' AND deadline_at <= ? ORDER BY deadline_at, id",
      )
      .all(now.toISOString()) as Row[];
    return rows.map(toApproval);
  }

  /** Closes an approval once (compare-and-swap on `waiting`); false if already closed. */
  closeApproval(id: string, state: Exclude<ApprovalState, 'waiting'>, reason: string): boolean {
    const result = this.db
      .prepare(
        "UPDATE approvals SET state = ?, reason = ?, closed_at = ? WHERE id = ? AND state = 'waiting'",
      )
      .run(state, reason, this.timestamp(), id);
    return Number(result.changes) === 1;
  }

  setApprovalPost(id: string, postId: number): void {
    this.db.prepare('UPDATE approvals SET post_id = ? WHERE id = ?').run(postId, id);
  }

  // Worktree locks (Phase 5 Wave 3, #179: separate from AGENT_BUS_LEASE_REPOS)

  private assertWorkerRunOwner(
    workerRunId: string,
    expected: { taskId?: string; sessionId?: string; platform?: Platform },
  ): void {
    const row = this.db
      .prepare('SELECT task_id, session_id, platform FROM worker_runs WHERE id = ?')
      .get(workerRunId) as Row | undefined;
    if (!row) {
      throw new Error(`agent-bus store: worker run ${workerRunId} not found`);
    }
    if (expected.taskId !== undefined && String(row.task_id) !== expected.taskId) {
      throw new Error(`agent-bus store: worker run ${workerRunId} belongs to another task`);
    }
    if (expected.sessionId !== undefined && String(row.session_id) !== expected.sessionId) {
      throw new Error(`agent-bus store: worker run ${workerRunId} belongs to another session`);
    }
    if (expected.platform !== undefined && String(row.platform) !== expected.platform) {
      throw new Error(`agent-bus store: worker run ${workerRunId} belongs to another platform`);
    }
  }

  /**
   * Acquires an exclusive active lock for `worktreePath`, reusing a released
   * row if one exists. Returns `undefined` when another active lock holds it.
   * Callers must pass canonical `realpath` values for `worktreePath` and
   * `repoRoot`.
   */
  acquireWorktreeLock(lock: NewWorktreeLock): WorktreeLockRecord | undefined {
    if (!lock.worktreePath.trim()) {
      throw new Error('agent-bus store: worktreePath is required');
    }
    if (!lock.repoRoot.trim()) {
      throw new Error('agent-bus store: repoRoot is required');
    }
    if (!lock.branch.trim()) {
      throw new Error('agent-bus store: branch is required');
    }
    return this.transaction(() => {
      this.assertWorkerRunOwner(lock.workerRunId, { taskId: lock.taskId });
      const at = this.timestamp();
      const result = this.db
        .prepare(
          `INSERT INTO worktree_locks
             (worktree_path, repo_root, task_id, worker_run_id, branch, acquired_at, released_at)
           VALUES (?, ?, ?, ?, ?, ?, NULL)
           ON CONFLICT (worktree_path) DO UPDATE SET
             repo_root = excluded.repo_root,
             task_id = excluded.task_id,
             worker_run_id = excluded.worker_run_id,
             branch = excluded.branch,
             acquired_at = excluded.acquired_at,
             released_at = NULL
           WHERE worktree_locks.released_at IS NOT NULL`,
        )
        .run(lock.worktreePath, lock.repoRoot, lock.taskId, lock.workerRunId, lock.branch, at);
      if (Number(result.changes) !== 1) return undefined;
      return found(
        this.getActiveWorktreeLock(lock.worktreePath),
        `worktree lock ${lock.worktreePath}`,
      );
    });
  }

  /**
   * Releases an active worktree lock owned by `workerRunId`
   * (compare-and-swap on `released_at IS NULL` and `worker_run_id`).
   */
  releaseWorktreeLock(worktreePath: string, workerRunId: string): boolean {
    if (!workerRunId.trim()) {
      throw new Error('agent-bus store: workerRunId is required');
    }
    const result = this.db
      .prepare(
        `UPDATE worktree_locks SET released_at = ?
         WHERE worktree_path = ? AND worker_run_id = ? AND released_at IS NULL`,
      )
      .run(this.timestamp(), worktreePath, workerRunId);
    return Number(result.changes) === 1;
  }

  /** Unconditionally releases an active worktree lock (broker cleanup/recovery). */
  forceReleaseWorktreeLock(worktreePath: string): boolean {
    const result = this.db
      .prepare(
        'UPDATE worktree_locks SET released_at = ? WHERE worktree_path = ? AND released_at IS NULL',
      )
      .run(this.timestamp(), worktreePath);
    return Number(result.changes) === 1;
  }

  getActiveWorktreeLock(worktreePath: string): WorktreeLockRecord | undefined {
    const row = this.db
      .prepare('SELECT * FROM worktree_locks WHERE worktree_path = ? AND released_at IS NULL')
      .get(worktreePath) as Row | undefined;
    return row ? toWorktreeLock(row) : undefined;
  }

  /** Active worktree locks, oldest first; optionally filtered to one `repoRoot`. */
  listActiveWorktreeLocks(repoRoot?: string): WorktreeLockRecord[] {
    const rows = (
      repoRoot === undefined
        ? this.db
            .prepare(
              'SELECT * FROM worktree_locks WHERE released_at IS NULL ORDER BY acquired_at, worktree_path',
            )
            .all()
        : this.db
            .prepare(
              'SELECT * FROM worktree_locks WHERE repo_root = ? AND released_at IS NULL ORDER BY acquired_at, worktree_path',
            )
            .all(repoRoot)
    ) as Row[];
    return rows.map(toWorktreeLock);
  }

  // Worker approvals (Phase 5 Wave 3, #179: headless, matches WorkerApprovalStore)

  createWorkerApproval(approval: NewWorkerApproval): WorkerApprovalRecord {
    if (!approval.id.trim()) {
      throw new Error('agent-bus store: worker approval id is required');
    }
    if (!approval.toolName.trim()) {
      throw new Error('agent-bus store: worker approval toolName is required');
    }
    return this.transaction(() => {
      this.assertWorkerRunOwner(approval.workerRunId, {
        sessionId: approval.sessionId,
        platform: approval.platform,
      });
      this.db
        .prepare(
          `INSERT INTO worker_approvals
             (id, worker_run_id, session_id, platform, tool_name, tier, state, created_at, deadline_at)
           VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)`,
        )
        .run(
          approval.id,
          approval.workerRunId,
          approval.sessionId,
          approval.platform,
          approval.toolName,
          approval.tier,
          approval.createdAt.toISOString(),
          approval.deadlineAt.toISOString(),
        );
      return found(this.getWorkerApproval(approval.id), `worker approval ${approval.id}`);
    });
  }

  getWorkerApproval(id: string): WorkerApprovalRecord | undefined {
    const row = this.db.prepare('SELECT * FROM worker_approvals WHERE id = ?').get(id) as
      Row | undefined;
    return row ? toWorkerApproval(row) : undefined;
  }

  /** Waiting worker approvals, oldest first: one run's, or all when omitted. */
  waitingWorkerApprovals(workerRunId?: string): WorkerApprovalRecord[] {
    const rows = (
      workerRunId === undefined
        ? this.db
            .prepare(
              "SELECT * FROM worker_approvals WHERE state = 'waiting' ORDER BY created_at, id",
            )
            .all()
        : this.db
            .prepare(
              "SELECT * FROM worker_approvals WHERE worker_run_id = ? AND state = 'waiting' ORDER BY created_at, id",
            )
            .all(workerRunId)
    ) as Row[];
    return rows.map(toWorkerApproval);
  }

  /** Waiting worker approvals past their deadline, oldest first. */
  overdueWorkerApprovals(now: Date): WorkerApprovalRecord[] {
    const rows = this.db
      .prepare(
        "SELECT * FROM worker_approvals WHERE state = 'waiting' AND deadline_at <= ? ORDER BY created_at, id",
      )
      .all(now.toISOString()) as Row[];
    return rows.map(toWorkerApproval);
  }

  /**
   * Closes a waiting worker approval once (compare-and-swap on `state = 'waiting'`).
   * Refuses `approved` for `deny_only` rows or any reason other than `'button'`.
   */
  closeWorkerApproval(
    id: string,
    state: Exclude<ApprovalState, 'waiting'>,
    reason: string,
    closedAt?: Date,
  ): boolean {
    if (!reason.trim()) {
      throw new Error('agent-bus store: worker approval reason is required');
    }
    const result = this.db
      .prepare(
        `UPDATE worker_approvals
         SET state = ?, reason = ?, closed_at = ?
         WHERE id = ? AND state = 'waiting'
           AND (? != 'approved' OR (tier = 'approvable' AND ? = 'button'))`,
      )
      .run(state, reason, (closedAt ?? this.now()).toISOString(), id, state, reason);
    return Number(result.changes) === 1;
  }

  setWorkerApprovalPost(id: string, postId: number): void {
    this.db.prepare('UPDATE worker_approvals SET post_id = ? WHERE id = ?').run(postId, id);
  }

  /**
   * Startup recovery: closes every waiting worker approval as `expired` with
   * reason `broker_restart` (matching `WorkerApprovals.failClosedAtStart` and
   * Phase 4 `Approvals`, where the worker outcome is fail-closed `deny`),
   * appends one audit event per row, and returns the closed rows so callers
   * can strip buttons from stale Slack DMs via `postId`.
   */
  failClosedWorkerApprovals(closedAt?: Date): WorkerApprovalRecord[] {
    const at = (closedAt ?? this.now()).toISOString();
    return this.transaction(() => {
      const closed: WorkerApprovalRecord[] = [];
      for (const row of this.waitingWorkerApprovals()) {
        const result = this.db
          .prepare(
            `UPDATE worker_approvals
             SET state = 'expired', reason = 'broker_restart', closed_at = ?
             WHERE id = ? AND state = 'waiting'`,
          )
          .run(at, row.id);
        if (Number(result.changes) !== 1) continue;
        const updated = found(this.getWorkerApproval(row.id), `worker approval ${row.id}`);
        this.appendEvent({
          kind: 'worker_approval.expired',
          platform: updated.platform,
          sessionId: updated.sessionId,
          data: {
            approvalId: updated.id,
            workerRunId: updated.workerRunId,
            tier: updated.tier,
            reason: 'broker_restart',
          },
        });
        closed.push(updated);
      }
      return closed;
    });
  }

  // Daily digest

  addDigestItem(sessionId: string, text: string): void {
    this.db
      .prepare('INSERT INTO digest_items (session_id, text, created_at) VALUES (?, ?, ?)')
      .run(sessionId, text, this.timestamp());
  }

  /** fyi items not yet in a digest, oldest first. */
  pendingDigestItems(): DigestItemRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM digest_items WHERE digested_at IS NULL ORDER BY id')
      .all() as Row[];
    return rows.map((row) => ({
      id: Number(row.id),
      sessionId: String(row.session_id),
      text: String(row.text),
      createdAt: String(row.created_at),
    }));
  }

  markDigested(ids: readonly number[]): void {
    const statement = this.db.prepare(
      'UPDATE digest_items SET digested_at = ? WHERE id = ? AND digested_at IS NULL',
    );
    const at = this.timestamp();
    for (const id of ids) statement.run(at, id);
  }

  /** Questions still open, and those that expired at or after `since`. */
  digestQuestions(since: Date): QuestionRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM questions
         WHERE state = 'open' OR (state = 'expired' AND closed_at >= ?)
         ORDER BY created_at`,
      )
      .all(since.toISOString()) as Row[];
    return rows.map(toQuestion);
  }

  /**
   * Sessions seen at or after `since`, most recent first, narrowed in SQL
   * (agent cards, #58): never one of `excludeIds`, optionally one project or
   * platform, at most `limit`. A project's sessions include those that take
   * tasks from every project (#301).
   */
  sessionsSeenFiltered(filter: {
    since: Date;
    excludeIds: readonly string[];
    project?: string | undefined;
    platform?: Platform | undefined;
    limit: number;
  }): SessionRecord[] {
    const { excludeIds } = filter;
    const where = ['last_seen_at >= ?', `id NOT IN (${excludeIds.map(() => '?').join(', ')})`];
    const values: SQLInputValue[] = [filter.since.toISOString(), ...excludeIds];
    if (filter.project !== undefined) {
      where.push('(project = ? OR cross_project = 1)');
      values.push(filter.project);
    }
    if (filter.platform !== undefined) {
      where.push('platform = ?');
      values.push(filter.platform);
    }
    const rows = this.db
      .prepare(
        `SELECT * FROM sessions WHERE ${where.join(' AND ')} ORDER BY last_seen_at DESC LIMIT ?`,
      )
      .all(...values, filter.limit) as Row[];
    return rows.map(toSession);
  }

  /** Whether any session, past or present, worked in this project. */
  projectSeen(project: string): boolean {
    return (
      this.db.prepare('SELECT 1 FROM sessions WHERE project = ? LIMIT 1').get(project) !== undefined
    );
  }

  /** Sessions active at or after `since`, most recent first. */
  sessionsSeenSince(since: Date): SessionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM sessions WHERE last_seen_at >= ? ORDER BY last_seen_at DESC')
      .all(since.toISOString()) as Row[];
    return rows.map(toSession);
  }

  /** A session's newest event among `kinds`, with its kind. */
  latestSessionEvent(
    sessionId: string,
    kinds: readonly string[],
  ): { kind: string; data: Record<string, unknown> } | undefined {
    if (kinds.length === 0) return undefined;
    const row = this.db
      .prepare(
        `SELECT kind, data FROM events WHERE session_id = ? AND kind IN (${kinds.map(() => '?').join(', ')})
         ORDER BY id DESC LIMIT 1`,
      )
      .get(sessionId, ...kinds) as Row | undefined;
    if (!row) return undefined;
    return {
      kind: String(row.kind),
      data: JSON.parse(String(row.data)) as Record<string, unknown>,
    };
  }

  /** Counts events since a time, optionally matching a top-level `data` field. */
  countEvents(filter: {
    kind: string;
    since: Date;
    sessionId?: string;
    platform?: Platform;
    dataField?: { name: string; value: string };
  }): number {
    const where = ['kind = ?', 'at >= ?'];
    const params: SQLInputValue[] = [filter.kind, filter.since.toISOString()];
    if (filter.sessionId !== undefined) {
      where.push('session_id = ?');
      params.push(filter.sessionId);
    }
    if (filter.platform !== undefined) {
      where.push('platform = ?');
      params.push(filter.platform);
    }
    if (filter.dataField) {
      where.push('json_extract(data, ?) = ?');
      params.push(`$.${filter.dataField.name}`, filter.dataField.value);
    }
    const row = this.db
      .prepare(`SELECT COUNT(*) AS n FROM events WHERE ${where.join(' AND ')}`)
      .get(...params) as Row;
    return Number(row.n);
  }

  /** `activeSessionsIn` for one span. */
  activeSessions(platform: Platform, from: string, to: string, openTurnMs: number): string[] {
    return this.activeSessionsIn(platform, [{ from, to }], openTurnMs)[0] ?? [];
  }

  /**
   * For each span, the platform's sessions that may have used quota from `from`
   * to `to` (#273, docs/task-usage.md "Attribution"): those with an event in
   * that time, those probably mid-turn when it began (the last hook event in the
   * `openTurnMs` before it isn't an idle one), and those of worker runs that
   * hadn't ended, as Claude workers run with hooks off.
   *
   * Spans overlap, so time is cut at every span's edges and each piece is read
   * once, however many spans it is in (#365). Last means the highest ID, taken
   * over the pieces: `at` can step back with the system clock.
   */
  activeSessionsIn(
    platform: Platform,
    spans: readonly { from: string; to: string }[],
    openTurnMs: number,
  ): string[][] {
    // Pieces leave out their end, so a span's last millisecond needs the edge after it.
    const bounds = spans.map(({ from, to }) => {
      const start = Date.parse(from);
      return { open: start - openTurnMs, start, end: Date.parse(to) + 1 };
    });
    const edges = [...new Set(bounds.flatMap((at) => Object.values(at)))].sort((x, y) => x - y);
    const indexOf = new Map(edges.map((edge, index) => [edge, index]));

    // Left to choose, SQLite may take the session index and visit every session.
    const readPiece = this.db.prepare(
      `SELECT session_id, MAX(CASE WHEN kind IN ('hook', 'hook.subagent_start') THEN id END) AS last_hook
       FROM events INDEXED BY events_by_platform
       WHERE platform = ? AND kind IN ('hook', 'hook.subagent_start', 'session.used', 'budget.reading')
         AND at >= ? AND at < ? AND session_id IS NOT NULL
       GROUP BY session_id`,
    );
    const pieces = new Map<number, { id: string; lastHook: number | null }[]>();
    const piecesBetween = (start: number, end: number) => {
      const found = [];
      for (let i = indexOf.get(start) ?? 0; i < (indexOf.get(end) ?? 0); i += 1) {
        let piece = pieces.get(i);
        if (!piece) {
          const [from, to] = [edges[i], edges[i + 1]].map((at) => new Date(at ?? 0).toISOString());
          piece = (readPiece.all(platform, from ?? '', to ?? '') as Row[]).map((row) => ({
            id: String(row.session_id),
            lastHook: row.last_hook === null ? null : Number(row.last_hook),
          }));
          pieces.set(i, piece);
        }
        found.push(piece);
      }
      return found;
    };

    const seen = bounds.map(({ open, start, end }) => {
      const lastHooks = new Map<string, number>();
      for (const piece of piecesBetween(open, start)) {
        for (const { id, lastHook } of piece) {
          if (lastHook !== null && lastHook > (lastHooks.get(id) ?? 0)) lastHooks.set(id, lastHook);
        }
      }
      return { lastHooks, during: piecesBetween(start, end).flat() };
    });
    const midTurn = this.midTurnEvents(seen.flatMap(({ lastHooks }) => [...lastHooks.values()]));
    const runsBetween = this.db.prepare(
      `SELECT session_id FROM worker_runs
       WHERE platform = ?1 AND started_at <= ?3 AND (ended_at IS NULL OR ended_at >= ?2)`,
    );
    return spans.map(({ from, to }, index) => {
      const active = new Set(
        (runsBetween.all(platform, from, to) as Row[]).map((row) => String(row.session_id)),
      );
      for (const { id } of seen[index]?.during ?? []) active.add(id);
      for (const [id, event] of seen[index]?.lastHooks ?? [])
        if (midTurn.has(event)) active.add(id);
      return [...active].sort();
    });
  }

  /** Those of the given hook events that leave their session mid-turn. */
  private midTurnEvents(ids: readonly number[]): Set<number> {
    const rows = this.db
      .prepare(
        `SELECT id FROM events
         WHERE id IN (SELECT value FROM json_each(?))
           AND NOT CASE json_extract(data, '$.event')
             WHEN 'SessionEnd' THEN 1
             WHEN 'Stop' THEN COALESCE(json_extract(data, '$.action'), '') <> 'blocked'
               AND json_extract(data, '$.subagent') IS NULL
             WHEN 'SessionStart' THEN COALESCE(json_extract(data, '$.source'), '') <> 'compact'
             ELSE 0 END`,
      )
      .all(JSON.stringify([...new Set(ids)])) as Row[];
    return new Set(rows.map((row) => Number(row.id)));
  }

  // Outbox

  enqueue(post: NewPost): OutboxRecord {
    if (post.idemKey) {
      const existing = this.db
        .prepare('SELECT * FROM outbox WHERE idem_key = ?')
        .get(post.idemKey) as Row | undefined;
      if (existing) return toOutbox(existing);
    }
    const result = this.db
      .prepare(
        `INSERT INTO outbox
           (idem_key, target, session_id, in_thread, text, username, icon, created_at, blocks,
            reply_to)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        post.idemKey ?? null,
        post.target,
        post.sessionId ?? null,
        post.inThread ? 1 : 0,
        redactSessionKeys(post.text),
        post.username ?? null,
        post.icon ?? null,
        this.timestamp(),
        slackBlocks(post.blocks ?? null),
        post.replyTo ?? null,
      );
    return found(this.getPost(Number(result.lastInsertRowid)), 'new outbox post');
  }

  /**
   * Queues an edit of a message already in Slack (#105). A newer edit of the
   * same message replaces one still queued: only the latest text matters (it
   * keeps that row's age). One being sent right then is sent again with the
   * new text, since `markEdited` only marks the text it sent.
   */
  enqueueEdit(edit: {
    channel: string;
    ts: string;
    text: string;
    blocks: unknown[] | null;
  }): OutboxRecord {
    const blocks = slackBlocks(edit.blocks);
    const text = redactSessionKeys(edit.text);
    const queued = this.db
      .prepare(
        `SELECT id FROM outbox WHERE state = 'queued' AND target = ? AND edit_ts = ?
         ORDER BY id DESC LIMIT 1`,
      )
      .get(edit.channel, edit.ts) as Row | undefined;
    if (queued) {
      this.db
        .prepare('UPDATE outbox SET text = ?, blocks = ? WHERE id = ?')
        .run(text, blocks, Number(queued.id));
      return found(this.getPost(Number(queued.id)), 'queued edit');
    }
    const result = this.db
      .prepare(
        `INSERT INTO outbox (target, text, blocks, edit_ts, created_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run(edit.channel, text, blocks, edit.ts, this.timestamp());
    return found(this.getPost(Number(result.lastInsertRowid)), 'new outbox edit');
  }

  /**
   * An edit went through. Its channel and ts stay on the message it edited,
   * not here. False, and left queued, when a newer edit replaced its text
   * while it was being sent: that one still has to go.
   */
  markEdited(id: number, sent: { text: string; blocks: unknown[] | null }): boolean {
    const result = this.db
      .prepare(
        `UPDATE outbox SET state = 'sent', attempts = attempts + 1, sent_at = ?, last_error = NULL
         WHERE id = ? AND state = 'queued' AND text = ? AND blocks IS ?`,
      )
      .run(this.timestamp(), id, sent.text, slackBlocks(sent.blocks));
    return Number(result.changes) === 1;
  }

  /** Rewrites a post that hasn't been sent yet; false once it's sent (edit it in Slack instead). */
  updateQueuedPost(id: number, text: string, blocks: unknown[] | null): boolean {
    const result = this.db
      .prepare("UPDATE outbox SET text = ?, blocks = ? WHERE id = ? AND state = 'queued'")
      .run(redactSessionKeys(text), slackBlocks(blocks), id);
    return Number(result.changes) === 1;
  }

  /** Gives up on a post that hasn't been sent yet; does nothing once it's sent. */
  dropQueuedPost(id: number, reason: string): void {
    this.db
      .prepare(
        "UPDATE outbox SET state = 'failed', last_error = ? WHERE id = ? AND state = 'queued'",
      )
      .run(reason, id);
  }

  /** The post sent as this Slack message. */
  postIdAt(channelId: string, ts: string): number | undefined {
    const row = this.db
      .prepare('SELECT id FROM outbox WHERE slack_channel_id = ? AND slack_ts = ?')
      .get(channelId, ts) as Row | undefined;
    return row && Number(row.id);
  }

  getPost(id: number): OutboxRecord | undefined {
    const row = this.db.prepare('SELECT * FROM outbox WHERE id = ?').get(id) as Row | undefined;
    return row && toOutbox(row);
  }

  /** Targets with queued posts, so the queue can start one lane per target. */
  queuedTargets(): string[] {
    const rows = this.db
      .prepare("SELECT DISTINCT target FROM outbox WHERE state = 'queued'")
      .all() as Row[];
    return rows.map((row) => String(row.target));
  }

  nextQueued(target: string): OutboxRecord | undefined {
    const row = this.db
      .prepare("SELECT * FROM outbox WHERE state = 'queued' AND target = ? ORDER BY id LIMIT 1")
      .get(target) as Row | undefined;
    return row && toOutbox(row);
  }

  /** Once a task's thread root is sent, the task knows its thread (for routing my replies). */
  linkTaskThread(postId: number, slackChannelId: string, slackTs: string): void {
    this.db
      .prepare('UPDATE tasks SET slack_channel_id = ?, thread_ts = ? WHERE thread_post_id = ?')
      .run(slackChannelId, slackTs, postId);
  }

  /**
   * Marks a post sent. When `sent` is given and the queued row's text or blocks
   * were rewritten while delivery was in flight (e.g. a resolved permission DM,
   * #262), enqueues a corrective edit in the same transaction and returns true.
   */
  markSent(
    id: number,
    slackChannelId: string,
    slackTs: string,
    sent?: { text: string; blocks: unknown[] | null },
  ): boolean {
    const current = sent ? this.getPost(id) : undefined;
    this.db
      .prepare(
        `UPDATE outbox SET state = 'sent', attempts = attempts + 1, sent_at = ?,
         slack_channel_id = ?, slack_ts = ?, last_error = NULL WHERE id = ?`,
      )
      .run(this.timestamp(), slackChannelId, slackTs, id);
    if (
      sent &&
      current &&
      (current.text !== sent.text || slackBlocks(current.blocks) !== slackBlocks(sent.blocks))
    ) {
      this.enqueueEdit({
        channel: slackChannelId,
        ts: slackTs,
        text: current.text,
        blocks: current.blocks,
      });
      return true;
    }
    return false;
  }

  /** Records a failed attempt; `final` gives up on the post; `network` starts its outage clock. */
  markAttemptFailed(id: number, error: string, final: boolean, network = false): void {
    this.db
      .prepare(
        `UPDATE outbox SET attempts = attempts + 1, last_error = ?,
         state = CASE WHEN ? THEN 'failed' ELSE state END,
         failing_since = CASE WHEN ? THEN COALESCE(failing_since, ?) ELSE failing_since END
         WHERE id = ?`,
      )
      .run(error, final ? 1 : 0, network ? 1 : 0, this.timestamp(), id);
  }
}

/** Blocks as stored for Slack, with any session key blanked (#107). */
function slackBlocks(blocks: unknown[] | null): string | null {
  return blocks ? redactSessionKeys(JSON.stringify(blocks)) : null;
}

function toSession(row: Row): SessionRecord {
  return {
    id: String(row.id),
    platform: row.platform as Platform,
    project: String(row.project),
    branch: nullableString(row.branch),
    purpose: nullableString(row.purpose),
    channel: String(row.channel),
    slackChannelId: nullableString(row.slack_channel_id),
    threadTs: nullableString(row.thread_ts),
    appSessionId: nullableString(row.app_session_id),
    hostSessionId: nullableString(row.host_session_id),
    announcedAt: nullableString(row.announced_at),
    surface: row.surface as SessionSurface,
    hookVerified: Number(row.hook_verified) === 1,
    crossProject: Number(row.cross_project) === 1,
    createdAt: String(row.created_at),
    lastSeenAt: String(row.last_seen_at),
  };
}

function toOutbox(row: Row): OutboxRecord {
  return {
    id: Number(row.id),
    target: String(row.target),
    sessionId: nullableString(row.session_id),
    inThread: Number(row.in_thread) === 1,
    text: String(row.text),
    username: nullableString(row.username),
    icon: nullableString(row.icon),
    state: row.state as OutboxRecord['state'],
    attempts: Number(row.attempts),
    lastError: nullableString(row.last_error),
    slackChannelId: nullableString(row.slack_channel_id),
    slackTs: nullableString(row.slack_ts),
    blocks:
      row.blocks === null || row.blocks === undefined
        ? null
        : (JSON.parse(String(row.blocks)) as unknown[]),
    replyTo: row.reply_to === null || row.reply_to === undefined ? null : Number(row.reply_to),
    editTs: nullableString(row.edit_ts),
    createdAt: String(row.created_at),
    sentAt: nullableString(row.sent_at),
    failingSince: nullableString(row.failing_since),
  };
}

function toHeldPing(row: Row): HeldPingRecord {
  return {
    id: Number(row.id),
    sessionId: String(row.session_id),
    kind: String(row.kind),
    text: String(row.text),
    toolName: nullableString(row.tool_name),
    toolSummary: nullableString(row.tool_summary),
    toolCallId: nullableString(row.tool_call_id),
    toolInputHash: nullableString(row.tool_input_hash),
    postId: row.post_id === null || row.post_id === undefined ? null : Number(row.post_id),
    createdAt: String(row.created_at),
    dueAt: String(row.due_at),
    state: String(row.state) as HeldPingState,
  };
}

function toApproval(row: Row): ApprovalRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    platform: row.platform as Platform,
    heldPingId: Number(row.held_ping_id),
    tier: String(row.tier) as ApprovalTier,
    state: String(row.state) as ApprovalState,
    reason: row.reason === null ? null : String(row.reason),
    postId: row.post_id === null ? null : Number(row.post_id),
    createdAt: String(row.created_at),
    deadlineAt: String(row.deadline_at),
    closedAt: row.closed_at === null ? null : String(row.closed_at),
  };
}

function toWorktreeLock(row: Row): WorktreeLockRecord {
  return {
    worktreePath: String(row.worktree_path),
    repoRoot: String(row.repo_root),
    taskId: String(row.task_id),
    workerRunId: String(row.worker_run_id),
    branch: String(row.branch),
    acquiredAt: String(row.acquired_at),
    releasedAt: nullableString(row.released_at),
  };
}

function toWorkerApproval(row: Row): WorkerApprovalRecord {
  return {
    id: String(row.id),
    workerRunId: String(row.worker_run_id),
    sessionId: String(row.session_id),
    platform: row.platform as Platform,
    toolName: String(row.tool_name),
    tier: String(row.tier) as ApprovalTier,
    state: String(row.state) as ApprovalState,
    reason: nullableString(row.reason),
    postId: row.post_id === null || row.post_id === undefined ? null : Number(row.post_id),
    createdAt: String(row.created_at),
    deadlineAt: String(row.deadline_at),
    closedAt: nullableString(row.closed_at),
  };
}

function toQuestion(row: Row): QuestionRecord {
  return {
    id: String(row.id),
    sessionId: String(row.session_id),
    text: String(row.text),
    options: JSON.parse(String(row.options)) as string[],
    defaultAnswer: String(row.default_answer),
    state: row.state as QuestionState,
    answer: nullableString(row.answer),
    answeredBy: nullableString(row.answered_by),
    answerSource: nullableString(row.answer_source) as AnswerSource | null,
    postId: row.post_id === null || row.post_id === undefined ? null : Number(row.post_id),
    reminderPostId:
      row.reminder_post_id === null || row.reminder_post_id === undefined
        ? null
        : Number(row.reminder_post_id),
    createdAt: String(row.created_at),
    remindAt: nullableString(row.remind_at),
    remindedAt: nullableString(row.reminded_at),
    expiresAt: String(row.expires_at),
    closedAt: nullableString(row.closed_at),
    closeReason: nullableString(row.close_reason) as QuestionCloseReason | null,
    deliveredAt: nullableString(row.delivered_at),
    deliveredVia: nullableString(row.delivered_via) as DeliveryVia | null,
  };
}

function toInbox(row: Row): InboxRecord {
  return {
    id: Number(row.id),
    sessionId: String(row.session_id),
    sender: 'human',
    slackUser: String(row.slack_user),
    body: String(row.body),
    slackChannelId: String(row.slack_channel_id),
    slackTs: String(row.slack_ts),
    createdAt: String(row.created_at),
    deliveredAt: nullableString(row.delivered_at),
    deliveredVia: nullableString(row.delivered_via) as DeliveryVia | null,
    questionId: nullableString(row.question_id),
  };
}

/** For rows that must exist (just inserted, or checked earlier in the same call). */
export function found<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`agent-bus store: ${what} not found`);
  return value;
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}
