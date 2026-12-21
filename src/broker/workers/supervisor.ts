import { brokerSecrets, type BrokerConfig } from '../../shared/config.ts';
import type { WorkerPlatform } from '../../shared/platform.ts';
import type { Logger } from '../log.ts';
import type { BusService } from '../service.ts';
import type { Store } from '../store.ts';
import { agentText, type TaskSlack } from '../task-slack.ts';
import { TaskStore, type TaskRecord, type TaskResult } from '../task-store.ts';
import { holdsSecret, TASK_LIMITS, type TaskService } from '../tasks.ts';
import { agentBusMcpServer } from './acp-adapter.ts';
import { isVerifiedWorker, type AdapterFactory } from './factory.ts';
import { ManagedPolicyError } from './managed-policy.ts';
import type { WorkerRepo, WorkerRepos } from './repos.ts';
import type { WorkerRunState, WorkerRunStore } from './run-store.ts';
import {
  WORKER_CAPS,
  WORKER_LIMITS,
  WORKER_MILESTONES,
  WorkerFailure,
  type CliWorkerAdapter,
  type WorkerUpdate,
} from './types.ts';

/** Why a task can't get a worker now (D-J: a click spawns or refuses, never queues). */
export type SpawnRefusal =
  | 'not_verified'
  | 'not_pool'
  | 'no_repo'
  | 'repo_busy'
  | 'global_cap'
  | 'hourly_cap'
  | 'not_pending'
  | 'unavailable';

/** What a worker's ask_human or input-required returns, at once (D-P). */
export const WORKER_HIBERNATE_TEXT =
  "agent-bus: your question is with Nick. End your turn now: don't call wait_for_reply or keep " +
  'working on anything that depends on the answer. This session resumes with his answer when it comes.';

export class SpawnRefusedError extends Error {
  readonly refusal: SpawnRefusal;

  constructor(refusal: SpawnRefusal) {
    super(`The worker can't start: ${refusal}.`);
    this.name = 'SpawnRefusedError';
    this.refusal = refusal;
  }
}

export interface SupervisorDeps {
  store: Store;
  runs: WorkerRunStore;
  tasks: TaskService;
  taskSlack: TaskSlack;
  service: BusService;
  repos: WorkerRepos;
  config: BrokerConfig;
  /** Production: `createWorkerAdapter` with the Job Object spawn; tests inject a fake. */
  factory: AdapterFactory;
  checkPolicy: (platform: WorkerPlatform) => Promise<void>;
  now: () => Date;
  /** The stdio bridge the worker's `agent-bus` item starts, and the broker's port. */
  bridgeEntry: string;
  port: number;
  log: Logger;
}

const HOUR_MS = 60 * 60_000;
const MAX_RESULT_LINKS = 20;

/** A run with a process (or one being made) in this broker. */
interface LiveRun {
  runId: string;
  taskId: string;
  sessionId: string;
  platform: WorkerPlatform;
  startedAt: number;
  turns: number;
  usage: { used: number; size: number } | undefined;
  milestoneAt: number | undefined;
  result: TaskResult | undefined;
  secrets: string[];
  adapter: CliWorkerAdapter | undefined;
  /**
   * The run's one teardown, set by whatever ends it first; everything else
   * that ends it awaits the same promise. Once set, the run's own turn
   * moves nothing.
   */
  finishing: Promise<void> | undefined;
  closed: Promise<void> | undefined;
}

/**
 * Owns every worker run (#177, Tasks 4a–b): admits a task against the caps
 * (D-M), registers the worker's bus session (D-H), claims the task for it,
 * starts the adapter read-only in the task's repo, runs the first turn, and
 * ends the run (adapter closed, key revoked, task result and usage recorded).
 * A worker that asks hibernates at its turn's end (Task 6, D-P); resume
 * comes in Task 7.
 */
export class WorkerSupervisor {
  private readonly deps: SupervisorDeps;
  private readonly records: TaskStore;
  private readonly live = new Map<string, LiveRun>();
  private stopping = false;

  constructor(deps: SupervisorDeps) {
    this.deps = deps;
    this.records = new TaskStore(deps.store, deps.now);
    deps.tasks.setWorkerTextGuard((sessionId, text) => {
      const live = [...this.live.values()].find((run) => run.sessionId === sessionId);
      return live !== undefined && sensitive(text, live.secrets);
    });
    deps.service.setWorkerHibernate((sessionId, trigger) => this.hibernate(sessionId, trigger));
  }

  /**
   * A worker asked (D-P): `running → hibernating` with the trigger; true
   * with nothing to move when already `hibernating`. False in any other
   * state, and the tool is refused (never held).
   */
  hibernate(sessionId: string, trigger: 'question' | 'input_required'): boolean {
    const run = this.deps.runs.bySession(sessionId);
    if (run?.state === 'hibernating') return true;
    if (run?.state !== 'running') return false;
    const moved = this.deps.runs.move(run.id, 'running', 'hibernating', {
      resumeTrigger: trigger,
      reason: trigger,
    });
    return moved !== undefined;
  }

  /** Why `task` can't get a worker at click time (its approval still pending), if it can't. */
  canSpawn(task: TaskRecord): SpawnRefusal | undefined {
    return this.stopping ? 'unavailable' : this.refusal(task, 'pending');
  }

  /** Before approval: only the ephemeral reply may carry details from the typed refusal. */
  async preflight(task: TaskRecord): Promise<{ refused: string } | undefined> {
    if (this.stopping || !isVerifiedWorker(task.targetPlatform)) return undefined;
    try {
      await this.deps.checkPolicy(task.targetPlatform);
    } catch (error) {
      if (this.stopping) return undefined; // The store may already be closed.
      const policy = error instanceof ManagedPolicyError ? error : undefined;
      const reason =
        policy?.kind === 'present' ? 'managed policy present' : 'managed policy unreadable';
      const data = { taskId: task.id, reason };
      this.deps.store.appendEvent({ kind: 'worker.spawn_refused', data });
      this.deps.log('warn', 'worker spawn refused', data);
      return { refused: policy?.message ?? reason };
    }
    return undefined;
  }

  /**
   * Starts a worker for a task just approved (Task 5 calls it inside the
   * click's transaction): registers its session, records the run, claims
   * the task for it, then starts the adapter once that has committed: a
   * click transaction that rolls back after this returns starts nothing.
   * Throws SpawnRefusedError, changing nothing, if the task or caps refuse.
   */
  spawn(task: TaskRecord): { runId: string } {
    if (this.stopping) throw new SpawnRefusedError('unavailable');
    const current = this.records.getTask(task.id) ?? task;
    const refusal = this.refusal(current, 'approved');
    if (refusal) throw new SpawnRefusedError(refusal);
    const platform = current.targetPlatform as WorkerPlatform;
    const repo = this.deps.repos.forProject(current.targetProject) as WorkerRepo;
    const made = this.deps.store.transaction(() => {
      const { session, key } = this.deps.service.registerWorker({
        platform,
        project: current.targetProject,
        taskId: current.id,
      });
      const run = this.deps.runs.insert({
        taskId: current.id,
        sessionId: session.id,
        platform,
        mode: 'read_only',
        model: current.model ?? null,
        effort: current.effort ?? null,
        repoRoot: repo.root,
      });
      if (!this.deps.tasks.claimForWorker(current.id, session.id)) {
        throw new SpawnRefusedError('not_pending');
      }
      return { run, key };
    });
    const live: LiveRun = {
      runId: made.run.id,
      taskId: current.id,
      sessionId: made.run.sessionId,
      platform,
      startedAt: this.deps.now().getTime(),
      turns: 0,
      usage: undefined,
      milestoneAt: undefined,
      result: undefined,
      secrets: [...brokerSecrets(this.deps.config), made.key],
      adapter: undefined,
      finishing: undefined,
      closed: undefined,
    };
    this.live.set(live.runId, live);
    this.drive(live, current, platform, repo.root, made.key).catch((error: unknown) => {
      // Only a store read can get here: end the run fail-closed.
      this.deps.log('error', 'worker run failed', { runId: live.runId, error: nameOf(error) });
      void this.finish(live, 'failed', 'worker failed: store error');
    });
    return { runId: made.run.id };
  }

  /** Ends a task's live run as canceled: the turn canceled, the process closed, the key revoked. */
  async cancelForTask(taskId: string, reason: string): Promise<void> {
    for (const live of [...this.live.values()]) {
      if (live.taskId === taskId) await this.finish(live, 'canceled', reason, true);
    }
  }

  /** Cancels a live run whose task was canceled meanwhile (by Nick or its creator). */
  tick(): void {
    for (const live of [...this.live.values()]) {
      if (live.finishing || this.records.getTask(live.taskId)?.state !== 'canceled') continue;
      this.cancelForTask(live.taskId, 'task canceled').catch((error: unknown) => {
        this.deps.log('error', 'worker cancel failed', { runId: live.runId, error: nameOf(error) });
      });
    }
  }

  /**
   * Broker shutdown: every live run fails as `broker stopped`, and this
   * resolves only once every process is closed, a teardown already under
   * way included.
   */
  async stopAll(): Promise<void> {
    this.stopping = true;
    await Promise.all(
      [...this.live.values()].map((live) => this.finish(live, 'failed', 'broker stopped', false)),
    );
  }

  private refusal(task: TaskRecord, approval: 'pending' | 'approved'): SpawnRefusal | undefined {
    if (!isVerifiedWorker(task.targetPlatform)) return 'not_verified';
    if (task.targetSession !== null) return 'not_pool';
    const repo = this.deps.repos.forProject(task.targetProject);
    if (!repo) return 'no_repo';
    if (task.approval !== approval || task.state !== 'submitted' || task.holder !== null) {
      return 'not_pending';
    }
    const active = this.deps.runs.active();
    const root = repo.root.toLowerCase();
    const inRepo = active.filter((run) => run.repoRoot.toLowerCase() === root).length;
    if (inRepo >= WORKER_CAPS.perRepo) return 'repo_busy';
    if (active.length >= WORKER_CAPS.global) return 'global_cap';
    if (this.startsThisHour() >= WORKER_CAPS.startsPerHour) return 'hourly_cap';
    return undefined;
  }

  /** Process starts in the last hour: spawns (`worker.starting`) and resumes (`worker.resuming`). */
  private startsThisHour(): number {
    const since = new Date(this.deps.now().getTime() - HOUR_MS);
    return ['worker.starting', 'worker.resuming'].reduce(
      (sum, kind) => sum + this.deps.store.countEvents({ kind, since }),
      0,
    );
  }

  /**
   * Starts the adapter and runs the first turn; whatever ends it goes
   * through `finish`. After every await it checks that nothing ended the
   * run meanwhile, and that the task wasn't canceled before the tick saw it.
   */
  private async drive(
    live: LiveRun,
    task: TaskRecord,
    platform: WorkerPlatform,
    cwd: string,
    key: string,
  ): Promise<void> {
    // `spawn` may run inside the click's transaction: by the first await it
    // has committed or rolled back. A rolled-back run never starts.
    await Promise.resolve();
    if (live.finishing) return;
    if (this.deps.runs.get(live.runId)?.state !== 'starting') return this.abandon(live);
    let adapter: CliWorkerAdapter;
    try {
      const ownToken = this.deps.config.tokens[platform];
      if (!ownToken) throw new WorkerFailure('refused', `No bus token for ${platform}.`);
      adapter = await this.deps.factory(platform);
      live.adapter = adapter;
      if (this.stopped(live)) return await this.close(live);
      const { sessionId } = await adapter.start({
        cwd,
        mode: 'read_only',
        mcpServers: [
          agentBusMcpServer(platform, ownToken, this.deps.bridgeEntry, this.deps.port, {
            session: live.sessionId,
            key,
          }),
        ],
        ...(task.model === undefined ? {} : { model: task.model }),
        ...(task.effort === undefined ? {} : { effort: task.effort }),
        ownToken,
        secrets: [...brokerSecrets(this.deps.config), key],
      });
      if (this.stopped(live)) return;
      this.deps.runs.setCliSessionId(live.runId, sessionId);
      live.secrets.push(sessionId);
      if (!this.deps.runs.move(live.runId, 'starting', 'running')) return this.abandon(live);
    } catch (error) {
      if (!this.stopped(live)) {
        await this.finish(live, 'failed', startFailureReason(error));
      }
      return;
    }
    try {
      live.turns++;
      const result = await adapter.prompt(
        { taskId: task.id, fromSession: task.createdBy, title: task.title, brief: task.brief },
        (update) => this.onUpdate(live, update),
      );
      if (this.stopped(live)) return;
      if (result.stopReason !== 'end_turn') {
        return await this.finish(live, 'failed', `worker stopped: ${result.stopReason}`);
      }
      const state = this.records.getTask(task.id)?.state;
      const asked = this.deps.runs.get(live.runId)?.state === 'hibernating';
      if (asked && (state === 'working' || state === 'input-required')) {
        return await this.sleep(live);
      }
      if (state === 'input-required') {
        return await this.finish(live, 'failed', 'worker ended its turn without a result');
      }
      if (state === 'working') {
        const recorded = workerResult(result.text, result.truncated);
        if ([result.text, ...recorded.links].some((text) => sensitive(text, live.secrets))) {
          return await this.finish(live, 'failed', 'worker result contained sensitive data');
        }
        live.result = recorded;
      }
      await this.finish(live, 'completed', 'turn ended');
    } catch (error) {
      if (!this.stopped(live)) {
        await this.finish(live, 'failed', `worker failed: ${reasonOf(error)}`);
      }
    }
  }

  /**
   * The turn ended after the worker asked (D-P): close the process, then
   * `hibernating → hibernated` until the answer or the 24 h expiry. The key
   * stays for the resume. A CLI whose exit wasn't seen may still hold the
   * session, so its run fails instead.
   */
  private sleep(live: LiveRun): Promise<void> {
    live.finishing ??= this.hibernateClosed(live).finally(() => this.live.delete(live.runId));
    return live.finishing;
  }

  private async hibernateClosed(live: LiveRun): Promise<void> {
    const exit = (live.adapter?.close() ?? Promise.resolve({ code: null })).then(
      ({ code }) => code,
      (error: unknown) => {
        this.deps.log('warn', 'worker close failed', { runId: live.runId, error: nameOf(error) });
        return null;
      },
    );
    live.closed = exit.then(() => undefined);
    const code = await exit;
    if (code === null) return this.end(live, 'failed', 'worker close failed', false);
    const now = this.deps.now();
    try {
      // A cancel that came during the close ends the run, key and all.
      if (this.records.getTask(live.taskId)?.state === 'canceled') {
        return await this.end(live, 'canceled', 'task canceled', false);
      }
      const moved = this.deps.runs.move(live.runId, 'hibernating', 'hibernated', {
        hibernatedAt: now,
        hibernateExpiresAt: new Date(now.getTime() + WORKER_CAPS.hibernateTtlMs),
        ...(code === 0 ? {} : { lastError: String(code) }),
        reason: 'turn ended',
      });
      if (moved) return;
    } catch (error) {
      this.deps.log('error', 'worker move failed', { runId: live.runId, error: nameOf(error) });
    }
    await this.end(live, 'failed', 'worker hibernation failed', false);
  }

  private onUpdate(live: LiveRun, update: WorkerUpdate): void {
    if (live.finishing) return;
    if (update.kind === 'usage') {
      live.usage = { used: update.used, size: update.size };
      return;
    }
    if (update.kind !== 'denied' && (update.kind !== 'tool' || update.status !== 'completed'))
      return;
    const now = this.deps.now().getTime();
    if (live.milestoneAt !== undefined && now - live.milestoneAt < WORKER_MILESTONES.minGapMs)
      return;
    if (sensitive(update.title, live.secrets)) return;
    const task = this.records.getTask(live.taskId);
    if (task?.state !== 'working' || task.holder !== live.sessionId) return;
    live.milestoneAt = now;
    const prefix = update.kind === 'denied' ? ':no_entry: denied:' : ':gear:';
    this.deps.taskSlack.workerLine(task, prefix + agentText(update.title, 80));
  }

  /**
   * True when the run's own turn must stop here: something already ends
   * it, or its task was canceled (which this starts ending as canceled).
   */
  private stopped(live: LiveRun): boolean {
    if (live.finishing) return true;
    let canceled: boolean;
    try {
      canceled = this.records.getTask(live.taskId)?.state === 'canceled';
    } catch (error) {
      // Fail closed: a task that can't be read ends the run.
      this.deps.log('error', 'worker task read failed', {
        runId: live.runId,
        error: nameOf(error),
      });
      void this.finish(live, 'failed', 'worker failed: store error');
      return true;
    }
    if (!canceled) return false;
    void this.finish(live, 'canceled', 'task canceled', true);
    return true;
  }

  /** Drops a run the store no longer has in `starting` (its spawn rolled back): closed, forgotten. */
  private abandon(live: LiveRun): Promise<void> {
    live.finishing ??= this.close(live).finally(() => this.live.delete(live.runId));
    return live.finishing;
  }

  /**
   * Ends a run once (D-O); a second caller gets the same promise. `reason`
   * is a broker label, never adapter or worker text.
   */
  private finish(
    live: LiveRun,
    to: Extract<WorkerRunState, 'completed' | 'failed' | 'canceled'>,
    reason: string,
    cancelTurn = false,
  ): Promise<void> {
    live.finishing ??= this.end(live, to, reason, cancelTurn).finally(() =>
      this.live.delete(live.runId),
    );
    return live.finishing;
  }

  /**
   * Moves the run to `to`, revokes the key at once, closes the task if the
   * worker still holds it, then cancels the turn (when asked and running)
   * and closes the process. Each step runs even if an earlier one throws,
   * so a failed bookkeeping write never leaves a live key or process.
   */
  private async end(
    live: LiveRun,
    to: Extract<WorkerRunState, 'completed' | 'failed' | 'canceled'>,
    reason: string,
    cancelTurn: boolean,
  ): Promise<void> {
    let from: WorkerRunState | undefined;
    // Fail closed: a run whose state can't be read is treated as this broker's.
    let owned = true;
    let readFailed = false;
    try {
      from = this.deps.runs.get(live.runId)?.state;
      owned = from === 'starting' || from === 'running' || from === 'hibernating';
    } catch (error) {
      readFailed = true;
      this.deps.log('error', 'worker read failed', { runId: live.runId, error: nameOf(error) });
    }
    const patch = {
      ...(to === 'failed' ? { lastError: reason } : {}),
      // A worker that finished after asking waits for nothing now.
      ...(from === 'hibernating' ? { resumeTrigger: null } : {}),
      reason,
    };
    if (from === 'starting' || from === 'running' || from === 'hibernating') {
      try {
        owned = this.deps.runs.move(live.runId, from, to, patch) !== undefined;
      } catch (error) {
        // The run's state is unknown now: still revoke and close below.
        this.deps.log('error', 'worker move failed', { runId: live.runId, error: nameOf(error) });
      }
    } else if (readFailed) {
      // The read may have failed only once: try the final move from each
      // state this broker can leave a run in, so a dead run doesn't hold a
      // cap slot (D-M) until the broker restarts.
      const candidates: WorkerRunState[] =
        to === 'completed' ? ['running', 'hibernating'] : ['running', 'hibernating', 'starting'];
      for (const state of candidates) {
        try {
          const final = { ...patch, ...(state === 'hibernating' ? { resumeTrigger: null } : {}) };
          if (this.deps.runs.move(live.runId, state, to, final)) {
            from = state;
            break;
          }
        } catch (error) {
          this.deps.log('error', 'worker move failed', { runId: live.runId, error: nameOf(error) });
          break;
        }
      }
    }
    if (owned) {
      this.guard(live, 'key revoke', () => this.deps.service.revokeKey(live.sessionId));
      this.guard(live, 'task close', () => {
        if (to === 'completed') {
          if (live.result)
            this.deps.tasks.completeForWorker(live.taskId, live.sessionId, live.result);
        } else {
          this.deps.tasks.failForWorker(live.taskId, live.sessionId, reason);
        }
      });
      this.guard(live, 'usage audit', () => {
        this.deps.store.appendEvent({
          kind: 'worker.usage',
          platform: live.platform,
          data: {
            runId: live.runId,
            taskId: live.taskId,
            platform: live.platform,
            turns: live.turns,
            used: live.usage?.used ?? null,
            size: live.usage?.size ?? null,
            durationMs: Math.max(0, this.deps.now().getTime() - live.startedAt),
          },
        });
      });
    }
    if (to === 'failed') this.deps.log('warn', 'worker run failed', { runId: live.runId, reason });
    // An unreadable state may be running: cancel its turn too (fail closed).
    if (cancelTurn && from !== 'starting' && live.adapter) {
      await live.adapter.cancel().catch((error: unknown) => {
        this.deps.log('warn', 'worker cancel failed', { runId: live.runId, error: nameOf(error) });
      });
    }
    await this.close(live);
  }

  /** Runs one teardown step, logging (by error name only) instead of throwing. */
  private guard(live: LiveRun, step: string, work: () => void): void {
    try {
      work();
    } catch (error) {
      this.deps.log('error', `worker ${step} failed`, { runId: live.runId, error: nameOf(error) });
    }
  }

  /** Closes the run's process once it has one (stdin, grace, then the tree). */
  private async close(live: LiveRun): Promise<void> {
    const adapter = live.adapter;
    if (!adapter) return;
    live.closed ??= adapter.close().then(
      () => undefined,
      (error: unknown) => {
        this.deps.log('warn', 'worker close failed', { runId: live.runId, error: nameOf(error) });
      },
    );
    await live.closed;
  }
}

/** A failure's reason word, never its message (which may name paths or settings, D-T). */
function reasonOf(error: unknown): string {
  return error instanceof WorkerFailure ? error.reason : 'error';
}

function startFailureReason(error: unknown): string {
  if (!(error instanceof WorkerFailure) || error.reason !== 'refused') {
    return `worker start failed: ${reasonOf(error)}`;
  }
  if (error.refusal === 'policy_present') return 'managed policy present';
  if (error.refusal === 'policy_unreadable') return 'managed policy unreadable';
  return 'worker start refused';
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : 'unknown';
}

/** Result and milestone text are worker data, never a route for secrets or the CLI session ID. */
function sensitive(text: string, secrets: readonly string[]): boolean {
  return holdsSecret(text) || secrets.some((secret) => secret !== '' && text.includes(secret));
}

/** Apply the worker's D-O result bounds without changing the attended-task limits. */
function workerResult(text: string, truncated: boolean): TaskResult {
  const bounded = text.slice(0, WORKER_LIMITS.maxResultChars);
  const links: string[] = [];
  const clipped = truncated || text.length > bounded.length;
  for (const match of bounded.matchAll(/https:\/\/[^\s<>"'`]+/g)) {
    if (clipped && match.index + match[0].length === bounded.length) break;
    let candidate = match[0].replace(/[.,;!?]+$/, '');
    for (const [open, close] of [
      ['(', ')'],
      ['[', ']'],
      ['{', '}'],
    ] as const) {
      while (
        candidate.endsWith(close) &&
        candidate.split(close).length > candidate.split(open).length
      ) {
        candidate = candidate.slice(0, -1);
      }
    }
    const plain = [...candidate].every((char) => {
      const code = char.codePointAt(0) ?? 0;
      return code > 0x1f && code !== 0x7f;
    });
    if (candidate.length > TASK_LIMITS.linkMax || !plain) continue;
    const url = URL.parse(candidate);
    if (
      !url ||
      url.protocol !== 'https:' ||
      url.username ||
      url.password ||
      url.href.length > TASK_LIMITS.linkMax
    )
      continue;
    links.push(url.href);
    if (links.length === MAX_RESULT_LINKS) break;
  }
  return { text: bounded, links };
}
