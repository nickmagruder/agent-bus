/**
 * agent-bus broker: the single Slack connection plus a local MCP endpoint
 * for Claude Code, Codex, Copilot and Antigravity sessions. Run with `npm run broker`.
 */
import path from 'node:path';
import { defaultDataDir, loadBrokerConfig, type BrokerConfig } from '../shared/config.ts';
import { HOOK_SKIP } from '../shared/child-env.ts';
import type { Platform } from '../shared/platform.ts';
import { startHttpServer, type RunningHttpServer } from './http.ts';
import { createAgyLimitsReader } from './agy-limits.ts';
import { Budget } from './budget.ts';
import { BudgetPoller, type BudgetReader, type RefreshOutcome } from './budget-poller.ts';
import { ClosedPrs } from './closed-prs.ts';
import { createCodexLimitsReader, type CodexLimitsReader } from './codex-limits.ts';
import { createCopilotBillingReader } from './copilot-billing.ts';
import { Digest } from './digest.ts';
import { DISPATCH_DEFAULTS, parseDispatchMode, type Dispatcher } from './dispatcher.ts';
import { DispatchTasks } from './dispatch-tasks.ts';
import { createShadowDispatcher } from './dispatcher-wiring.ts';
import { createGitHubApi, type GitHubApi } from './github.ts';
import { Approvals } from './approvals.ts';
import { HeldCalls } from './held-calls.ts';
import { IdleAlerts } from './idle-alerts.ts';
import { Inbox } from './inbox.ts';
import { Leases } from './leases.ts';
import { createFileWriter, createLogger, errorMessage, type Logger } from './log.ts';
import { APPROVAL, BusService } from './service.ts';
import { createWebSlackApi, type SlackApi } from './slack/api.ts';
import { createSlackConnection, type SlackConnection } from './slack/connection.ts';
import { ChannelDirectory } from './slack/directory.ts';
import {
  registerActions,
  registerApprovalActions,
  registerFlagActions,
  registerInbound,
  registerIdleActions,
  registerLeaseActions,
  registerOrchestratorActions,
  registerTaskActions,
  registerWorkerActions,
} from './slack/inbound.ts';
import { Notifier, Questions } from './questions.ts';
import { PostQueue } from './slack/queue.ts';
import { makeShutdown } from './shutdown.ts';
import { createReviewApp, type ReviewApp } from './github-app.ts';
import { ReviewPoster } from './review-poster.ts';
import { ReviewRouter, servesReview } from './review-router.ts';
import { SlackWatchdog } from './slack/watchdog.ts';
import { Store } from './store.ts';
import { TaskInbox } from './task-inbox.ts';
import { TASK_SLACK, TaskSlack } from './task-slack.ts';
import { TaskStore } from './task-store.ts';
import { TaskService } from './tasks.ts';
import {
  createWorkQueue,
  createWorkTaskGateway,
  SqliteWorkQueueStore,
} from './work-queue-store.ts';
import { MCP_BRIDGE_ENTRY } from './workers/acp-adapter.ts';
import {
  checkWorkerPolicy,
  createWorkerAdapter,
  isVerifiedWorker,
  type AdapterFactory,
} from './workers/factory.ts';
import { resolveWorkerRepos, WorkerRepos, WorkerReposError } from './workers/repos.ts';
import { WorkerRunStore } from './workers/run-store.ts';
import { spawnInJob } from './workers/spawn.ts';
import { WorkerSupervisor, type SupervisorDeps } from './workers/supervisor.ts';

/**
 * Exit code for problems a restart can't fix (invalid environment, port
 * already taken); `scripts/run-broker.ps1` stops retrying on it. Other
 * failures exit 1 and are retried.
 */
export const EXIT_CONFIG = 78;

export class PortInUseError extends Error {
  constructor(port: number) {
    super(
      `Port ${port} is in use: is the broker already running (login task or another terminal)?`,
    );
    this.name = 'PortInUseError';
  }
}

export interface Broker {
  port: number;
  store: Store;
  queue: PostQueue;
  service: BusService;
  inbox: Inbox;
  questions: Questions;
  notifier: Notifier;
  heldCalls: HeldCalls;
  approvals: Approvals;
  /** The folders read-only workers may run in (#177), resolved at start. */
  workerRepos: WorkerRepos;
  /** Read-only worker runs (#177). */
  workers: WorkerSupervisor;
  /** Shadow-mode dispatcher loop (#408). */
  dispatcher: Dispatcher;
  stop: () => Promise<void>;
}

export interface BrokerDeps {
  /**
   * Builds read-only workers (#177). Unset: `createWorkerAdapter` with the
   * Job Object spawn; tests inject a fake.
   */
  workerFactory?: AdapterFactory;
  /** Makes review workers' checkouts (#485); tests inject a fake that fetches nothing. */
  reviewCheckouts?: SupervisorDeps['reviewCheckouts'];
  /** Overrides the SQLite file path (tests pass `':memory:'` to skip disk I/O). */
  dbFile?: string;
  /** The broker's clock (tests drive time with it); defaults to the real one. */
  now?: () => Date;
  /** ask_human / wait_for_reply hold limit (tests shorten it). */
  holdMs?: number;
  /** Progress heartbeat interval during held calls (tests shorten it). */
  heartbeatMs?: number;
  /** Reminder/expiry check interval. */
  tickMs?: number;
  /** Shadow dispatcher tick interval (tests shorten it); defaults to 30 s. */
  dispatchTickMs?: number;
  log?: Logger;
  /** Replaced by a fake in tests. */
  slackApi?: SlackApi;
  /** `null` skips the Socket Mode connection (tests). */
  connection?: SlackConnection | null;
  /**
   * Socket Mode stuck off `connected` (#106): the process entry point exits
   * so the launcher restarts the broker. Unset: logged and DMed only.
   */
  onSlackStuck?: () => void;
  /** Socket Mode watchdog timing (tests shorten it). */
  watchdog?: { tickMs?: number; stuckAfterMs?: number };
  queueOptions?: Partial<ConstructorParameters<typeof PostQueue>[3]>;
  /** How often held approval DMs are checked (tests shorten it). */
  heldPingTickMs?: number;
  /**
   * Reads Codex's quota left (#70). Unset: not read (tests); the process
   * entry point passes the real reader.
   */
  codexLimits?: CodexLimitsReader;
  /** How often Codex's quota is read (tests shorten it). */
  codexLimitsIntervalMs?: number;
  /**
   * Reads Copilot's quota left (#121). Unset: built from
   * `config.copilotBilling` when it's there, else not read.
   */
  copilotBilling?: BudgetReader;
  /** Reads Antigravity's quota left (#180). Unset: not read (the entry point passes the real one). */
  agyLimits?: BudgetReader;
  /** Read-only GitHub client override (tests); shared by typed reviews and the daily digest. */
  github?: GitHubApi;
  /** The GitHub App that posts workers' reviews (tests); unset, built from `config.githubApp`. */
  reviewApp?: ReviewApp;
  /** Daily digest settings (tests); `null` turns the scheduler off. */
  digest?: {
    timeZone?: string;
    hour?: number;
    tickMs?: number;
    now?: () => Date;
    github?: Pick<GitHubApi, 'mergedPullRequests'>;
    /** The `fetch` the real GitHub client uses (tests). */
    fetch?: typeof fetch;
  } | null;
}

export async function startBroker(config: BrokerConfig, deps: BrokerDeps = {}): Promise<Broker> {
  const log = deps.log ?? createLogger();
  // Before anything opens: a bad entry stops the start, naming it (D-I).
  const workerRepos = new WorkerRepos(resolveWorkerRepos(config.workerRepos ?? []));
  const holdMs =
    deps.holdMs ?? (config.holdSeconds === undefined ? undefined : config.holdSeconds * 1000);
  if (config.holdSeconds !== undefined) {
    log('info', 'hold limit set by AGENT_BUS_HOLD_SECONDS', { seconds: config.holdSeconds });
  }
  // Worker-only (P5-6): never log the value, only that it is set.
  if (process.env[HOOK_SKIP]) {
    log(
      'warn',
      `${HOOK_SKIP} is set in the broker's own environment; it is only for spawned workers. Agent-bus hooks that inherit it can go silent: remove it, then restart the broker and any agent app or terminal that inherited it`,
    );
  }
  const now = deps.now ?? (() => new Date());
  const dbFile = deps.dbFile ?? path.join(config.dataDir, 'bus.db');
  const store = new Store(dbFile, { now });
  const slackApi = deps.slackApi ?? createWebSlackApi(config.slack.botToken);
  const directory = new ChannelDirectory(slackApi, config.slack.userId);
  const queue = new PostQueue(store, slackApi, directory, { log, ...deps.queueOptions });
  const service = new BusService(store, queue, now, directory);
  const notifier = new Notifier();
  const heldCalls = new HeldCalls();
  // Each platform's quota left (#70), on agent cards and approval DMs.
  const budget = new Budget(store, service.clock);
  service.useBudget(budget);
  const codexPoller = deps.codexLimits
    ? new BudgetPoller({
        platform: 'codex',
        source: 'codex-app-server',
        what: 'Codex rate limits',
        budget,
        reader: deps.codexLimits,
        log,
        now: service.clock,
      })
    : undefined;
  const copilotReader =
    deps.copilotBilling ??
    (config.copilotBilling
      ? createCopilotBillingReader({
          token: config.copilotBilling.token,
          allowance: config.copilotBilling.credits,
          now: service.clock,
        })
      : undefined);
  const copilotPoller = copilotReader
    ? new BudgetPoller({
        platform: 'copilot',
        source: 'github-billing',
        what: 'Copilot billing usage',
        budget,
        reader: copilotReader,
        log,
        now: service.clock,
      })
    : undefined;
  const agyPoller = deps.agyLimits
    ? new BudgetPoller({
        platform: 'antigravity',
        source: 'agy-usage',
        what: 'Antigravity usage',
        budget,
        reader: deps.agyLimits,
        log,
        now: service.clock,
      })
    : undefined;
  const pollers = { codex: codexPoller, copilot: copilotPoller, antigravity: agyPoller } as const;
  const refreshBudget = (target: Platform): Promise<boolean> =>
    target === 'claude'
      ? Promise.resolve(false)
      : (pollers[target]?.refresh() ?? Promise.resolve(false));
  const refreshOutcome = (target: Platform): Promise<RefreshOutcome> =>
    (target === 'claude' ? undefined : pollers[target]?.refreshOutcome()) ??
    Promise.resolve('not_polled');
  const turnEnded = (target: Platform): void => {
    // Claude Code has no source to read: its sessions report their own.
    if (target !== 'claude') pollers[target]?.turnEnded();
  };
  // A reading either side of each task attempt, to work out what it used (#273).
  const taskStore = new TaskStore(store, service.clock);
  taskStore.onAttempt(turnEnded, log);
  /**
   * Edits a message the bot sent (a question, task, flag or lease DM's
   * outcome) through the outbox, so it's retried and survives a restart
   * (#105). Callers edit inside their store transaction; the send starts
   * after it commits, so an edit never shows a change that rolled back (#97).
   */
  const editor = {
    update(channel: string, ts: string, text: string, blocks: unknown[] | null) {
      store.enqueueEdit({ channel, ts, text, blocks });
      setImmediate(() => {
        queue.kick();
      });
    },
  };
  service.useEditor(editor);
  // Phase 4: held permission prompts answered from Slack, for enabled platforms.
  const approvals = new Approvals({
    store,
    clock: service.clock,
    enabled: new Set(config.remoteApprovals ?? []),
    queue,
    humanUserId: config.slack.userId,
    editor,
    log,
  });
  service.useApprovals(approvals);
  const questions = new Questions({
    store,
    queue,
    notifier,
    humanUserId: config.slack.userId,
    log,
    editor,
  });
  const taskSlack = new TaskSlack({
    store,
    service,
    queue,
    editor,
    humanUserId: config.slack.userId,
    log,
    wake: (sessionId) => notifier.notify(sessionId),
    budget: {
      headroom: (platform) => budget.headroom(platform),
      refresh: refreshBudget,
    },
  });
  const hasDigestRepos = (config.github?.repos.length ?? 0) > 0;
  const hasReviewRepos = (config.reviewRepos?.length ?? 0) > 0;
  const reviewAuthors = config.reviewAuthors ?? [];
  const { prAuthorApp } = config;
  if (hasReviewRepos && reviewAuthors.length === 0) {
    log('warn', 'AGENT_BUS_REVIEW_AUTHORS is not set: no review on GitHub completes a task');
  }
  const github =
    deps.github ??
    (hasDigestRepos || hasReviewRepos
      ? createGitHubApi({ token: config.github?.token, fetch: deps.digest?.fetch })
      : undefined);
  /** The repos the broker may read on GitHub. */
  const readableRepos = [...(config.github?.repos ?? []), ...(config.reviewRepos ?? [])];
  const reviewApp = deps.reviewApp ?? (config.githubApp && createReviewApp(config.githubApp));
  const tasks = new TaskService(
    store,
    service,
    undefined,
    taskSlack,
    (sessionId) => notifier.notify(sessionId),
    { github, reviewRepos: config.reviewRepos, prAuthorApp },
  );
  // A review worker needs the GitHub App to post with, a verified profile and
  // a configured repo, as in `WorkerSupervisor.canSpawnApproved`.
  const canStartReviewWorker = (platform: Platform, project: string) =>
    Boolean(github && reviewApp) &&
    isVerifiedWorker(platform) &&
    workerRepos.forProject(project) !== undefined;
  tasks.setReviewWorkers(canStartReviewWorker);
  const taskInbox = new TaskInbox(store, service.clock, (task) => tasks.overseer(task));
  const workQueueStore = new SqliteWorkQueueStore(store);
  const workQueue = createWorkQueue(
    store,
    service.orchestrator,
    createWorkTaskGateway(store, taskStore, taskSlack, (sessionId) => notifier.notify(sessionId)),
    service.clock,
    () => {
      dispatcher.tickSoon();
    },
  );
  const dispatchMode = parseDispatchMode(config.dispatchMode, (message) => log('warn', message));
  const dispatchTasks = new DispatchTasks({
    store,
    orchestrator: service.orchestrator,
    workQueue,
    workQueueStore,
    taskStore,
    tasks,
    closedPrs:
      github &&
      new ClosedPrs({
        github,
        repos: readableRepos,
        now: service.clock,
        log,
      }),
    on: dispatchMode === 'on',
    startedAt: service.clock(),
    now: service.clock,
    wake: (sessionId) => notifier.notify(sessionId),
    log,
  });
  const dispatcher = createShadowDispatcher({
    mode: dispatchMode,
    store,
    workQueue,
    workQueueStore,
    taskStore,
    budget,
    now: service.clock,
    tickMs: deps.dispatchTickMs,
    log,
    live: {
      tasks: dispatchTasks,
      hasLiveLock: () => service.orchestrator.current().holder !== null,
      refreshQuota: refreshBudget,
    },
  });
  // In every mode, so turning dispatch off never loses an outcome.
  taskStore.onChange((taskId) => {
    dispatchTasks.followTask(taskId);
    dispatcher.tickSoon();
  }, log);
  service.orchestrator.onChange(() => {
    dispatcher.tickSoon();
  });
  const leases = new Leases({
    store,
    queue,
    repos: config.leaseRepos ?? [],
    humanUserId: config.slack.userId,
    editor,
    log,
    now: service.clock,
  });
  service.useLeases(leases);
  // A session left idle on a question to me gets me a DM (#341).
  const idleAlerts = new IdleAlerts({
    store,
    queue,
    allowed: (session) => service.urgentDmAllowed(session, 'idle_alert'),
    humanUserId: config.slack.userId,
    editor,
    github,
    repos: readableRepos,
    log,
    now: service.clock,
    timeZone: deps.digest?.timeZone,
  });
  service.useIdleAlerts(idleAlerts);
  const inbox = new Inbox({
    store,
    queue,
    questions,
    notifier,
    taskInbox,
    humanUserId: config.slack.userId,
    reactions: {
      add(channel, ts, name) {
        slackApi.addReaction(channel, ts, name).catch((error: unknown) => {
          log('warn', 'could not add a Slack reaction', { name, error: errorMessage(error) });
        });
      },
    },
  });
  const connection =
    deps.connection === undefined
      ? createSlackConnection({
          botToken: config.slack.botToken,
          appToken: config.slack.appToken,
          store,
          log,
        })
      : deps.connection;
  if (connection) {
    registerInbound(connection.app, inbox, log);
    registerActions(connection.app, questions, log);
    registerTaskActions(connection.app, taskSlack, log);
    registerFlagActions(connection.app, taskSlack, log);
    registerLeaseActions(connection.app, leases, log);
    registerOrchestratorActions(connection.app, service.orchestrator, config.slack.userId, log);
    registerIdleActions(connection.app, idleAlerts, log);
    registerApprovalActions(connection.app, approvals, log);
  }

  let http: RunningHttpServer | undefined;
  let workerSupervisor: WorkerSupervisor | undefined;
  try {
    http = await startHttpServer({
      port: config.port,
      tokens: config.tokens,
      service,
      store,
      inbox,
      questions,
      notifier,
      tasks,
      taskInbox,
      workQueue,
      leases,
      budget,
      refreshBudget: refreshOutcome,
      turnEnded,
      holdMs,
      heartbeatMs: deps.heartbeatMs,
      heldCalls,
      approvals,
      log,
      health: () => ({ slack: connection?.state ?? 'disabled' }),
    });
    // No hook from before a restart is still listening, so none of its
    // approvals can be answered. Only once the port is ours: a second broker
    // that fails with EADDRINUSE must not expire the running one's. This runs
    // in the listen callback's continuation, before any request is read.
    approvals.expireWaitingAtStart();
    // Requests can arrive while Slack connects. Wire worker admission before
    // yielding back to the event loop so their approval DMs are complete.
    const workerDeps = { spawn: spawnInJob, from: process.env };
    workerSupervisor = new WorkerSupervisor({
      store,
      runs: new WorkerRunStore(store, now),
      tasks,
      taskSlack,
      service,
      repos: workerRepos,
      config,
      factory: deps.workerFactory ?? ((platform) => createWorkerAdapter(platform, workerDeps)),
      checkPolicy: (platform) => checkWorkerPolicy(platform, workerDeps),
      now,
      bridgeEntry: MCP_BRIDGE_ENTRY,
      port: http.port,
      log,
      inbox,
      taskInbox,
      notifier,
      questions,
      reviewCheckouts: deps.reviewCheckouts,
      reviews:
        github &&
        reviewApp &&
        new ReviewPoster(github, reviewApp, {
          authors: reviewAuthors,
          prAuthorApp,
          tasks: new TaskStore(store, service.clock),
        }),
    });
    taskSlack.useWorkers(workerSupervisor);
    // Like the approvals above, only once the port is ours, and before any
    // request or click: runs the last broker left behind have no process here (D-R).
    const reconciled = workerSupervisor.reconcile();
    if (reconciled.failed > 0) log('warn', 'worker runs failed by the restart', reconciled);
    if (connection) registerWorkerActions(connection.app, workerSupervisor, log);
    await connection?.start();
  } catch (error) {
    taskSlack.stop();
    await workerSupervisor?.stopAll();
    await http?.close();
    store.close();
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE')
      throw new PortInUseError(config.port);
    throw error;
  }

  const workers = workerSupervisor;
  const tickWorkers = () => {
    try {
      workers.tick();
    } catch (error) {
      log('error', 'worker tick failed', { error: errorMessage(error) });
    }
  };
  const workerTimer = setInterval(tickWorkers, deps.tickMs ?? TASK_SLACK.tickMs);
  workerTimer.unref();

  // Lets new sessions pick #agents up front when their project has no channel.
  directory.refresh().catch((error: unknown) => {
    log('warn', 'could not load the Slack channel list', { error: errorMessage(error) });
  });

  store.appendEvent({ kind: 'broker.started', data: { port: http.port } });
  // Posts queued before a restart go out now; reminders and expiries missed while off run now.
  queue.kick();
  questions.start(deps.tickMs);
  taskSlack.start(deps.tickMs);
  // Auto-approved reviews nobody claims or finishes in time go to a read-only
  // worker, then to the next reviewer (#200).
  const reviewRouter = new ReviewRouter({
    tasks: new TaskStore(store, service.clock),
    budget,
    now: service.clock,
    serves: servesReview(store, service.clock, canStartReviewWorker),
    followUp: {
      store,
      events: taskSlack,
      github,
      reviewAuthors,
      prAuthorApp,
      wake: (sessionId) => notifier.notify(sessionId),
      log,
      onClaimTimeout: (task) => workers.takeUnclaimedReview(task),
      workerEnded: (sessionId) => workers.hasEnded(sessionId),
    },
  });
  reviewRouter.start(deps.tickMs);
  dispatchTasks.followAll();
  dispatcher.start();
  if (dispatchMode !== 'off') {
    log('info', dispatchMode === 'on' ? 'dispatcher started' : 'shadow dispatcher started', {
      tickMs: deps.dispatchTickMs ?? DISPATCH_DEFAULTS.tickMs,
    });
  }
  // Approval DMs whose grace period ran out (including while the broker was off).
  const flushHeldPings = () => {
    try {
      service.flushHeldPings();
    } catch (error) {
      log('error', 'held ping flush failed', { error: errorMessage(error) });
    }
  };
  flushHeldPings();
  const heldPingTimer = setInterval(flushHeldPings, deps.heldPingTickMs ?? APPROVAL.tickMs);
  heldPingTimer.unref();
  approvals.start(deps.tickMs);
  idleAlerts.start(deps.tickMs);
  // A digest slot missed while the broker was off is caught up now.
  const digest =
    deps.digest === null
      ? undefined
      : new Digest({
          store,
          queue,
          log,
          repos: config.github?.repos ?? [],
          leases: () => leases.held(),
          github: deps.digest?.github ?? (hasDigestRepos ? github : undefined),
          ...deps.digest,
        });
  digest?.start(deps.digest?.tickMs);
  // Socket Mode stuck reconnecting drops my clicks silently: DM me and restart (#106).
  const watchdog = connection
    ? new SlackWatchdog({
        connection,
        store,
        kick: () => queue.kick(),
        log,
        onStuck: deps.onSlackStuck,
        stuckAfterMs: deps.watchdog?.stuckAfterMs,
      })
    : undefined;
  watchdog?.start(deps.watchdog?.tickMs);
  codexPoller?.start(deps.codexLimitsIntervalMs);
  copilotPoller?.start();
  agyPoller?.start();
  log('info', 'agent-bus broker listening', { url: `http://127.0.0.1:${http.port}/mcp` });

  const server = http;
  return {
    port: server.port,
    store,
    queue,
    service,
    inbox,
    questions,
    notifier,
    heldCalls,
    approvals,
    workerRepos,
    workers,
    dispatcher,
    async stop() {
      // Before the store closes: each live run fails as "broker stopped".
      clearInterval(workerTimer);
      dispatcher.stop();
      taskSlack.stop();
      reviewRouter.stop();
      await workers.stopAll();
      approvals.stop();
      idleAlerts.stop();
      questions.stop();
      clearInterval(heldPingTimer);
      digest?.stop();
      watchdog?.stop();
      codexPoller?.stop();
      copilotPoller?.stop();
      agyPoller?.stop();
      // Held calls answer "pending" before their connections close, so an
      // agent isn't left waiting out its tool timeout (it calls
      // wait_for_reply again once the broker is back).
      heldCalls.cancelAll('agent-bus is restarting');
      await heldCalls.drained(1000);
      await server.close();
      await queue.stop();
      await connection?.stop();
      store.appendEvent({ kind: 'broker.stopped' });
      store.close();
    },
  };
}

if (import.meta.main) {
  // --log-to-file: also write daily files under <data dir>/logs (used by the login task).
  const toFile = process.argv.includes('--log-to-file');
  // Set up before validating the environment, so a bad config is logged too.
  const dataDir = process.env.AGENT_BUS_DATA_DIR ?? defaultDataDir(process.env.LOCALAPPDATA);
  const log = toFile
    ? createLogger((line) => console.log(line), createFileWriter(path.join(dataDir, 'logs')))
    : createLogger();
  let config: BrokerConfig;
  try {
    config = loadBrokerConfig();
  } catch (error) {
    log('error', 'broker failed to start', { error: errorMessage(error) });
    process.exit(EXIT_CONFIG);
  }
  try {
    // Crash loudly: the login launcher restarts the broker after a failed exit.
    process.on('uncaughtException', (error) => {
      log('error', 'uncaught exception', { error: errorMessage(error) });
      process.exit(1);
    });
    process.on('unhandledRejection', (reason) => {
      log('error', 'unhandled rejection', { error: errorMessage(reason) });
      process.exit(1);
    });
    // Set once started; a shutdown asked for before then has nothing to stop.
    const running: { broker?: Broker } = {};
    // Exit 0 stops the launcher; 1 makes it restart the broker.
    const shutdown = makeShutdown({
      stop: () => running.broker?.stop() ?? Promise.resolve(),
      exit: (code) => process.exit(code),
      setExitCode: (code) => {
        process.exitCode = code;
      },
      log,
    });
    running.broker = await startBroker(config, {
      log,
      codexLimits: createCodexLimitsReader(),
      agyLimits: createAgyLimitsReader(),
      onSlackStuck: () => {
        shutdown('Slack link stuck', 1);
      },
    });
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  } catch (error) {
    log('error', 'broker failed to start', { error: errorMessage(error) });
    // Another broker has the port, or a worker repo is wrong: restarting won't help.
    const config = error instanceof PortInUseError || error instanceof WorkerReposError;
    process.exit(config ? EXIT_CONFIG : 1);
  }
}
