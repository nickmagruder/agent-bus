import { randomBytes } from 'node:crypto';
import type { Platform } from '../shared/platform.ts';
import { redactSessionKeys } from '../shared/session-key.ts';
import { escapeSlackText } from '../shared/slack-text.ts';
import { SHOWN_CHARS } from './approval-tier.ts';
import { errorMessage, type Logger } from './log.ts';
import type { ApprovalState, ApprovalTier } from './store.ts';

/**
 * Wave 3 headless worker approval gate (#179, docs/phase-5.md P5-11/P5-12).
 * Immediate Slack DM (no 60 s grace, no `/approval` poll), fail-closed deny on
 * every non-happy path, and immediate auto-deny + `#agents` notice for
 * `deny_only`. Standalone until Part 4 wires SQLite (`worker_approvals`) + Bolt.
 */
export const WORKER_APPROVAL_WAIT = { deadlineMs: 10 * 60_000, tickMs: 10_000 } as const;
export const WORKER_APPROVAL_LIMITS = {
  maxSummaryChars: SHOWN_CHARS,
  maxToolNameChars: 120,
  maxReasonChars: 200,
  maxPathChars: 300,
  maxAuditIdChars: 20,
  maxAuditUserChars: 40,
} as const;
const L = WORKER_APPROVAL_LIMITS;
export const WORKER_APPROVAL_ACTION = /^agentbus_worker_approval_(approve|deny)$/;
const TASK_ID_RE = /^t-[0-9a-f]{6}$/;
type ClosedState = Exclude<ApprovalState, 'waiting'>;
type EventData = Record<string, unknown>;
type MaybePromise<T> = Promise<T> | T;
export const newWorkerApprovalId = (): string => `wa-${randomBytes(6).toString('hex')}`;

export type WorkerApprovalClickOutcome =
  'approved' | 'denied' | 'not_you' | 'closed' | 'not_approvable' | 'not_waiting' | 'unknown';
/** Ephemeral replies for non-deciding clicks; `not_you` intentionally reveals nothing. */
export const WORKER_APPROVAL_REPLIES: Partial<Record<WorkerApprovalClickOutcome, string>> = {
  closed: 'Too late: this worker approval was already answered, cancelled, or expired.',
  not_approvable: 'This request is deny-only and cannot be approved from Slack.',
  not_waiting: 'No active worker wait is listening for this approval; it has been denied.',
  unknown: 'This worker approval no longer exists.',
};

/** Mirrors the `worker_approvals` schema in #179 / `docs/phase-5.md`. */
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
export type NewWorkerApproval = Pick<
  WorkerApprovalRecord,
  'id' | 'workerRunId' | 'sessionId' | 'platform' | 'toolName' | 'tier'
> & { createdAt: Date; deadlineAt: Date };
export interface WorkerApprovalEvent {
  kind: string;
  platform: Platform | null;
  sessionId: string | null;
  data: EventData;
}
export interface WorkerApprovalStore {
  transaction<T>(fn: () => T): T;
  create(input: NewWorkerApproval): WorkerApprovalRecord;
  get(id: string): WorkerApprovalRecord | undefined;
  waiting(workerRunId?: string): WorkerApprovalRecord[];
  overdue(now: Date): WorkerApprovalRecord[];
  close(id: string, state: ClosedState, reason: string, closedAt: Date): boolean;
  setPost(id: string, postId: number): void;
  appendEvent(event: WorkerApprovalEvent): void;
}
export interface WorkerApprovalMessage {
  text: string;
  blocks: unknown[];
}
export interface WorkerApprovalSlack {
  sendApprovalDm(a: WorkerApprovalRecord, m: WorkerApprovalMessage): MaybePromise<number | null>;
  updateApprovalDm?(
    a: WorkerApprovalRecord,
    p: number,
    m: WorkerApprovalMessage,
  ): MaybePromise<void>;
  postTaskThreadNotice(taskId: string, line: string): MaybePromise<void>;
}
export interface WorkerApprovalRequest {
  workerRunId: string;
  taskId: string;
  sessionId: string;
  platform: Platform;
  toolName: string;
  summary: string;
  tier: ApprovalTier;
  worktreePath?: string;
  signal?: AbortSignal;
  secrets?: readonly string[];
}
export type WorkerApprovalDecision =
  | { approvalId: string; outcome: 'allow_once'; state: 'approved'; reason: 'button' }
  | { approvalId: string; outcome: 'deny'; state: ClosedState; reason: string; message: string };

/** In-memory reference `WorkerApprovalStore` with rollback semantics for tests. */
export class InMemoryWorkerApprovalStore implements WorkerApprovalStore {
  private records = new Map<string, WorkerApprovalRecord>();
  private eventLog: WorkerApprovalEvent[] = [];
  private depth = 0;

  transaction<T>(fn: () => T): T {
    if (this.depth > 0) return fn();
    const snap = new Map([...this.records].map(([id, r]) => [id, { ...r }]));
    const count = this.eventLog.length;
    this.depth += 1;
    try {
      return fn();
    } catch (error) {
      this.records = snap;
      this.eventLog.length = count;
      throw error;
    } finally {
      this.depth -= 1;
    }
  }
  create(input: NewWorkerApproval): WorkerApprovalRecord {
    if (this.records.has(input.id)) throw new Error(`worker approval exists: ${input.id}`);
    const rec: WorkerApprovalRecord = {
      ...input,
      state: 'waiting',
      reason: null,
      postId: null,
      createdAt: input.createdAt.toISOString(),
      deadlineAt: input.deadlineAt.toISOString(),
      closedAt: null,
    };
    this.records.set(rec.id, rec);
    return { ...rec };
  }
  get(id: string): WorkerApprovalRecord | undefined {
    const r = this.records.get(id);
    return r ? { ...r } : undefined;
  }
  waiting(runId?: string): WorkerApprovalRecord[] {
    return [...this.records.values()]
      .filter((r) => r.state === 'waiting' && (runId === undefined || r.workerRunId === runId))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
      .map((r) => ({ ...r }));
  }
  overdue(now: Date): WorkerApprovalRecord[] {
    const iso = now.toISOString();
    return this.waiting().filter((r) => r.deadlineAt <= iso);
  }
  close(id: string, state: ClosedState, reason: string, closedAt: Date): boolean {
    const r = this.records.get(id);
    if (!r || r.state !== 'waiting') return false;
    Object.assign(r, { state, reason, closedAt: closedAt.toISOString() });
    return true;
  }
  setPost(id: string, postId: number): void {
    const r = this.records.get(id);
    if (r) r.postId = postId;
  }
  appendEvent(event: WorkerApprovalEvent): void {
    this.eventLog.push({ ...event, data: { ...event.data } });
  }
  events(): readonly WorkerApprovalEvent[] {
    return this.eventLog.map((e) => ({ ...e, data: { ...e.data } }));
  }
}

export class WorkerApprovals {
  private readonly store: WorkerApprovalStore;
  private readonly slack: WorkerApprovalSlack;
  private readonly clock: () => Date;
  private readonly humanUserId: string;
  private readonly deadlineMs: number;
  private readonly log: Logger | undefined;
  private readonly waiters = new Map<string, () => void>();
  private readonly contexts = new Map<string, { taskId: string; summary: string; path?: string }>();
  private readonly dmInFlight = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(opts: {
    store: WorkerApprovalStore;
    slack: WorkerApprovalSlack;
    humanUserId: string;
    clock?: () => Date;
    deadlineMs?: number;
    log?: Logger;
  }) {
    if (!opts.humanUserId.trim()) throw new RangeError('humanUserId must be non-empty');
    this.store = opts.store;
    this.slack = opts.slack;
    this.humanUserId = opts.humanUserId;
    this.clock = opts.clock ?? (() => new Date());
    this.deadlineMs = opts.deadlineMs ?? WORKER_APPROVAL_WAIT.deadlineMs;
    this.log = opts.log;
  }

  async request(req: WorkerApprovalRequest): Promise<WorkerApprovalDecision> {
    assertTaskId(req.taskId);
    const tool = sanitizeInline(req.toolName, L.maxToolNameChars, req.secrets);
    const summary = sanitizeInline(req.summary, L.maxSummaryChars, req.secrets);
    const wt = req.worktreePath
      ? sanitizeInline(req.worktreePath, L.maxPathChars, req.secrets)
      : undefined;
    const now = this.clock();
    if (req.tier !== 'approvable') return this.autoDeny(req, tool, summary, now);
    if (req.signal?.aborted) {
      const rec = this.openAndClose(req, tool, now, 'cancelled', 'aborted');
      return toDeny(rec.id, 'cancelled', 'aborted', tool, req.taskId);
    }
    const rec = this.store.transaction(() => this.openRecord(req, tool, now));
    this.contexts.set(rec.id, { taskId: req.taskId, summary, ...(wt ? { path: wt } : {}) });
    const pending = this.awaitDecision(rec.id, tool, req.taskId, req.signal);
    // Keep waiting non-blocking on slow/hung Slack sends; late postIds still strip buttons.
    void this.deliverDm(rec, workerApprovalMessage(rec, req.taskId, summary, wt), req.secrets);
    return pending;
  }

  decideByButton(
    id: string,
    choice: 'approve' | 'deny',
    userId: string,
  ): WorkerApprovalClickOutcome {
    const safeId = id.slice(0, L.maxAuditIdChars);
    const rec = this.store.get(id);
    if (userId !== this.humanUserId) {
      return this.refuse(rec, safeId, 'not_human', 'not_you', userId.slice(0, L.maxAuditUserChars));
    }
    if (!rec) return this.refuse(undefined, safeId, 'unknown', 'unknown');
    if (rec.state !== 'waiting') return this.refuse(rec, safeId, 'already_closed', 'closed');
    if (Date.parse(rec.deadlineAt) <= this.clock().getTime()) {
      this.close(id, 'expired', 'deadline');
      return this.refuse(rec, safeId, 'expired', 'closed');
    }
    if (choice === 'approve' && rec.tier !== 'approvable') {
      return this.refuse(rec, safeId, 'not_approvable', 'not_approvable');
    }
    if (!this.waiters.has(id)) {
      this.close(id, 'denied', 'no_waiter');
      return this.refuse(rec, safeId, 'no_waiter', 'not_waiting');
    }
    const next = choice === 'approve' ? 'approved' : 'denied';
    return this.close(id, next, 'button')
      ? next
      : this.refuse(rec, safeId, 'already_closed', 'closed');
  }

  close(id: string, state: ClosedState, reason: string): boolean {
    const now = this.clock();
    if (!this.store.transaction(() => this.closeInTx(id, state, reason, now))) return false;
    queueMicrotask(() => this.recheck(id));
    return true;
  }

  cancelForRun(workerRunId: string, reason = 'cancelled'): number {
    const waiting = this.store.waiting(workerRunId);
    if (waiting.length === 0) return 0;
    const now = this.clock();
    const ids: string[] = [];
    this.store.transaction(() => {
      for (const a of waiting) if (this.closeInTx(a.id, 'cancelled', reason, now)) ids.push(a.id);
    });
    if (ids.length > 0) queueMicrotask(() => ids.forEach((id) => this.recheck(id)));
    return ids.length;
  }

  tick(): number {
    return this.expireEach(this.store.overdue(this.clock()), 'deadline');
  }
  /** Restart recovery: no waiter survives a restart, so fail closed immediately. */
  failClosedAtStart(): number {
    return this.expireEach(this.store.waiting(), 'broker_restart');
  }
  start(tickMs: number = WORKER_APPROVAL_WAIT.tickMs): void {
    const run = () => {
      try {
        this.tick();
      } catch (error) {
        this.log?.('error', 'worker approval tick failed', { error: errorMessage(error) });
      }
    };
    run();
    this.timer = setInterval(run, tickMs);
    this.timer.unref();
  }
  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
    this.expireEach(this.store.waiting(), 'broker_stop', 'cancelled');
  }

  private emit(kind: string, rec: WorkerApprovalRecord | undefined, data: EventData) {
    this.store.appendEvent({
      kind,
      platform: rec?.platform ?? null,
      sessionId: rec?.sessionId ?? null,
      data,
    });
  }
  private refuse(
    rec: WorkerApprovalRecord | undefined,
    approvalId: string,
    reason: string,
    out: WorkerApprovalClickOutcome,
    user?: string,
  ) {
    const data: EventData = {
      reason,
      approvalId,
      ...(user !== undefined ? { user } : {}),
      ...(rec ? { workerRunId: rec.workerRunId, state: rec.state } : {}),
    };
    this.emit('worker_approval.refused', rec, data);
    return out;
  }
  private openAndClose(
    req: WorkerApprovalRequest,
    tool: string,
    now: Date,
    st: ClosedState,
    why: string,
  ) {
    return this.store.transaction(() => {
      const rec = this.openRecord(req, tool, now);
      this.closeInTx(rec.id, st, why, now);
      return this.store.get(rec.id) ?? rec;
    });
  }
  private openRecord(req: WorkerApprovalRequest, toolName: string, now: Date) {
    const rec = this.store.create({
      id: newWorkerApprovalId(),
      workerRunId: req.workerRunId,
      sessionId: req.sessionId,
      platform: req.platform,
      toolName,
      tier: req.tier,
      createdAt: now,
      deadlineAt: new Date(now.getTime() + this.deadlineMs),
    });
    this.emit('worker_approval.opened', rec, {
      approvalId: rec.id,
      workerRunId: req.workerRunId,
      tier: req.tier,
    });
    return rec;
  }
  private closeInTx(id: string, state: ClosedState, reason: string, now: Date): boolean {
    if (!this.store.close(id, state, reason, now)) return false;
    const r = this.store.get(id);
    this.emit(`worker_approval.${state}`, r, {
      approvalId: id,
      ...(r ? { workerRunId: r.workerRunId, tier: r.tier } : {}),
      reason,
    });
    return true;
  }
  private async deliverDm(
    rec: WorkerApprovalRecord,
    dm: WorkerApprovalMessage,
    secrets?: readonly string[],
  ) {
    this.dmInFlight.add(rec.id);
    try {
      const postId = await this.slack.sendApprovalDm(rec, dm);
      if (postId !== null) this.store.setPost(rec.id, postId);
    } catch (e) {
      this.close(rec.id, 'denied', 'slack_error');
      this.recordFailure('worker_approval.slack_error', rec, e, secrets);
    } finally {
      this.dmInFlight.delete(rec.id);
      const cur = this.store.get(rec.id);
      if (cur && cur.state !== 'waiting') this.refreshMessage(cur);
    }
  }
  private async autoDeny(req: WorkerApprovalRequest, tool: string, summary: string, now: Date) {
    const rec = this.openAndClose(req, tool, now, 'denied', 'auto_deny');
    const line = `:no_entry_sign: Auto-denied \`${tool}\` (${summary}) on \`${req.taskId}\` (deny-only). Local takeover: \`node scripts/resume-worker.ts ${req.taskId}\``;
    try {
      await this.slack.postTaskThreadNotice(req.taskId, line);
    } catch (e) {
      this.recordFailure('worker_approval.notice_failed', rec, e, req.secrets);
    }
    return toDeny(rec.id, 'denied', 'auto_deny', tool, req.taskId);
  }
  private recordFailure(
    kind: string,
    rec: WorkerApprovalRecord,
    e: unknown,
    secrets?: readonly string[],
  ) {
    const error = sanitizeInline(errorMessage(e), L.maxReasonChars, secrets);
    try {
      this.emit(kind, rec, { approvalId: rec.id, workerRunId: rec.workerRunId, error });
    } catch (auditErr) {
      this.log?.('error', 'audit failed', { id: rec.id, err: errorMessage(auditErr) });
    }
    this.log?.('error', kind, { id: rec.id, err: error });
  }
  private awaitDecision(
    id: string,
    tool: string,
    taskId: string,
    signal?: AbortSignal,
  ): Promise<WorkerApprovalDecision> {
    return new Promise((resolve) => {
      let done = false;
      const finish = (d: WorkerApprovalDecision): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.waiters.delete(id);
        resolve(d);
      };
      const check = (): void => {
        const cur = this.store.get(id);
        if (!cur) return finish(toDeny(id, 'cancelled', 'missing', tool, taskId));
        if (cur.state === 'waiting') return;
        if (cur.state === 'approved' && cur.tier === 'approvable' && cur.reason === 'button') {
          return finish({
            approvalId: id,
            outcome: 'allow_once',
            state: 'approved',
            reason: 'button',
          });
        }
        const st = cur.state === 'approved' ? 'cancelled' : cur.state;
        finish(toDeny(id, st, cur.reason ?? st, tool, taskId));
      };
      const onAbort = (): void => {
        this.close(id, 'cancelled', 'aborted');
      };
      const timer = setTimeout(() => this.close(id, 'expired', 'deadline'), this.deadlineMs);
      timer.unref();
      this.waiters.set(id, check);
      signal?.addEventListener('abort', onAbort, { once: true });
      check();
    });
  }
  private expireEach(
    list: readonly WorkerApprovalRecord[],
    reason: string,
    st: 'expired' | 'cancelled' = 'expired',
  ) {
    let count = 0;
    for (const a of list) {
      try {
        if (this.close(a.id, st, reason)) count += 1;
      } catch (e) {
        this.log?.('error', 'close failed', { id: a.id, reason, err: errorMessage(e) });
      }
    }
    return count;
  }
  private recheck(id: string): void {
    try {
      this.waiters.get(id)?.();
      const rec = this.store.get(id);
      if (rec && rec.state !== 'waiting') this.refreshMessage(rec);
    } catch (e) {
      this.log?.('error', 'recheck failed', { id, err: errorMessage(e) });
    }
  }
  private refreshMessage(rec: WorkerApprovalRecord): void {
    const ctx = this.contexts.get(rec.id);
    const update = this.slack.updateApprovalDm;
    if (!ctx) return;
    if (rec.postId === null || !update) {
      if (!this.dmInFlight.has(rec.id)) this.contexts.delete(rec.id);
      return;
    }
    this.contexts.delete(rec.id);
    const postId = rec.postId;
    const msg = workerApprovalMessage(rec, ctx.taskId, ctx.summary, ctx.path);
    void Promise.resolve()
      .then(() => update.call(this.slack, rec, postId, msg))
      .catch((e: unknown) =>
        this.log?.('warn', 'DM update failed', { id: rec.id, err: errorMessage(e) }),
      );
  }
}

/** T14-safe local takeover notice (`worktreePath` + `node scripts/resume-worker.ts <taskId>`). */
export function formatWorkerTakeoverNotice(taskId: string, wt: string, reason?: string): string {
  assertTaskId(taskId);
  const pathText = sanitizeInline(wt, L.maxPathChars);
  if (!pathText) throw new RangeError('worktreePath must be non-empty');
  const why = reason !== undefined ? sanitizeInline(reason, L.maxReasonChars) : '';
  return `:wrench: Local takeover for \`${taskId}\`${why ? ` (${why})` : ''}. Worktree: \`${pathText}\` · Resume: \`node scripts/resume-worker.ts ${taskId}\``;
}

/** Builds the Slack DM payload (buttons only while waiting and approvable). */
export function workerApprovalMessage(
  a: WorkerApprovalRecord,
  taskId: string,
  summary: string,
  worktreePath?: string,
): WorkerApprovalMessage {
  const lines = [
    `*Worker approval needed* (\`${a.platform}\` · \`${escapeSlackText(taskId)}\`)`,
    `Tool: \`${a.toolName}\` · ${summary}`,
    ...(worktreePath ? [`Worktree: \`${worktreePath}\``] : []),
  ];
  const wait = a.state === 'waiting' && a.tier === 'approvable';
  if (wait) lines.push('Approve allows this call once; Deny refuses it (10 min, fail-closed).');
  const text = lines.join('\n');
  const btn = (id: string, lbl: string, style: string, value: string) => ({
    type: 'button',
    action_id: id,
    text: { type: 'plain_text', text: lbl, emoji: false },
    style,
    value,
  });
  const outcome = outcomeLine(a);
  return {
    text: wait ? text : `${text}\n${outcome}`,
    blocks: [
      { type: 'section', text: { type: 'mrkdwn', text } },
      wait
        ? {
            type: 'actions',
            block_id: a.id,
            elements: [
              btn('agentbus_worker_approval_approve', 'Approve', 'primary', 'approve'),
              btn('agentbus_worker_approval_deny', 'Deny', 'danger', 'deny'),
            ],
          }
        : { type: 'context', elements: [{ type: 'mrkdwn', text: outcome }] },
    ],
  };
}

const OUTCOMES: Record<string, string> = {
  'denied:auto_deny': ':no_entry_sign: Auto-denied (deny-only)',
  'denied:slack_error': ':warning: Denied automatically (approval DM failed to send)',
  'denied:no_waiter': ':no_entry_sign: Denied automatically (no active wait)',
  'expired:broker_restart': ':hourglass: Denied after broker restart (fail-closed)',
};
function outcomeLine(a: WorkerApprovalRecord): string {
  if (a.state === 'approved') return ':white_check_mark: Approved once in Slack';
  const hit = OUTCOMES[`${a.state}:${a.reason ?? ''}`];
  if (hit) return hit;
  if (a.state === 'denied') return ':no_entry_sign: Denied in Slack';
  return a.state === 'expired'
    ? ':hourglass: Expired and denied automatically (10 min deadline)'
    : ':no_entry_sign: Cancelled and denied automatically';
}

function toDeny(
  id: string,
  state: ClosedState,
  reason: string,
  tool: string,
  taskId: string,
): WorkerApprovalDecision {
  const d: Record<string, string> = {
    auto_deny: `this action is deny-only and cannot be approved remotely. Pivot, call ask_human, or finish local edits for takeover via node scripts/resume-worker.ts ${taskId}.`,
    deadline: 'approval timed out after 10 minutes without a Slack response.',
    slack_error: 'approval DM could not be delivered (fail-closed).',
    broker_restart: 'broker restarted before approval completed (fail-closed).',
    button: 'rejected by user in Slack.',
  };
  return {
    approvalId: id,
    outcome: 'deny',
    state,
    reason,
    message: `Denied (${tool}): ${d[reason] ?? `approval was cancelled (${reason}).`}`,
  };
}

function assertTaskId(taskId: string): void {
  if (!TASK_ID_RE.test(taskId)) throw new RangeError('invalid taskId: expected t-<6 hex chars>');
}

/** Single-line, key-redacted, secret-scrubbed, backtick-safe, Slack-escaped, capped text. */
function sanitizeInline(text: string, maxChars: number, secrets: readonly string[] = []): string {
  let clean = redactSessionKeys(text);
  for (const s of [...new Set(secrets.filter((v) => v.length > 0))].sort(
    (a, b) => b.length - a.length,
  )) {
    clean = clean.replaceAll(s, '[redacted]');
  }
  let out = '';
  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    out += code <= 0x1f || code === 0x7f ? ' ' : (clean[i] ?? '');
  }
  clean = out.replaceAll('`', "'").replace(/ {2,}/g, ' ').trim();
  return escapeSlackText(clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean);
}
