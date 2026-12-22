import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Inbox } from '../../../src/broker/inbox.ts';
import { Notifier, Questions } from '../../../src/broker/questions.ts';
import { BusService } from '../../../src/broker/service.ts';
import { CLICK_REPLIES } from '../../../src/broker/slack/inbound.ts';
import { DM_TARGET, Store, type QuestionRecord } from '../../../src/broker/store.ts';
import { TaskInbox } from '../../../src/broker/task-inbox.ts';
import { TaskSlack } from '../../../src/broker/task-slack.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../../src/broker/task-store.ts';
import { TaskService } from '../../../src/broker/tasks.ts';
import { WORKER_KEY_NAME, WORKER_SESSION_NAME } from '../../../src/broker/workers/acp-adapter.ts';
import { WorkerRepos } from '../../../src/broker/workers/repos.ts';
import {
  WorkerRunStore,
  type WorkerRunRecord,
  type WorkerRunState,
} from '../../../src/broker/workers/run-store.ts';
import { WorkerSupervisor } from '../../../src/broker/workers/supervisor.ts';
import { WORKER_CAPS, WorkerFailure } from '../../../src/broker/workers/types.ts';
import { FakeAdapter, type FakeScript } from './fake-adapter.ts';
import { TOKENS, USER_ID } from '../fakes.ts';

// #306: a worker's questions close with its run, whatever ends it.

const REPO = 'C:\\repos\\example';
const DM = 'D_NICK';
const ANSWER = 'Start with tasks.ts';

let store: Store;
let service: BusService;
let tasks: TaskService;
let records: TaskStore;
let runs: WorkerRunStore;
let questions: Questions;
let inbox: Inbox;
let deps: ConstructorParameters<typeof WorkerSupervisor>[0];
let supervisor: WorkerSupervisor;
let now: Date;
let creator: { platform: 'codex'; session: string; key: string };
let scripts: FakeScript[];
let adapters: FakeAdapter[];
let nextTs: number;
const update =
  vi.fn<(channel: string, ts: string, text: string, blocks: unknown[] | null) => void>();
const reactions = vi.fn<(channel: string, ts: string, name: string) => void>();
const logs = vi.fn();

beforeEach(() => {
  now = new Date('2026-12-21T20:00:00Z');
  nextTs = 1;
  scripts = [];
  adapters = [];
  update.mockReset();
  reactions.mockReset();
  logs.mockReset();
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  records = new TaskStore(store, () => now);
  runs = new WorkerRunStore(store, () => now);
  const notifier = new Notifier();
  const common = {
    store,
    queue: { kick: () => undefined },
    editor: { update },
    humanUserId: USER_ID,
    log: logs,
    now: () => now,
  };
  questions = new Questions({ ...common, notifier });
  const taskInbox = new TaskInbox(store, () => now);
  inbox = new Inbox({ ...common, reactions: { add: reactions }, questions, notifier, taskInbox });
  const taskSlack = new TaskSlack({ ...common, service });
  const wake = (id: string) => notifier.notify(id);
  tasks = new TaskService(store, service, () => now, taskSlack, wake);
  const made = service.register({ platform: 'codex', purpose: 'Planning', project: 'agent-bus' });
  creator = { platform: 'codex', session: made.session.id, key: made.key };
  deps = {
    store,
    runs,
    tasks,
    taskSlack,
    service,
    repos: new WorkerRepos([{ root: REPO, project: 'agent-bus' }]),
    config: {
      port: 4123,
      dataDir: 'C:\\data',
      tokens: { claude: TOKENS.claude },
      slack: { botToken: 'xoxb-test-bot', appToken: 'xapp-test-app', userId: USER_ID },
    },
    checkPolicy: () => Promise.resolve(),
    factory: () => {
      const adapter = new FakeAdapter(scripts.shift() ?? {});
      adapters.push(adapter);
      return Promise.resolve(adapter);
    },
    now: () => now,
    bridgeEntry: 'C:\\repos\\agent-bus\\src\\cli\\mcp-bridge.ts',
    port: 4123,
    log: logs,
    inbox,
    taskInbox,
    notifier,
    questions,
    realpath: (p) => p,
  };
  supervisor = new WorkerSupervisor(deps);
});

afterEach(async () => {
  await supervisor.stopAll();
  store.close();
});

/** The newest worker's bus identity, as its bridge stamps it into each call. */
function asWorker(): { platform: 'claude'; session: string; key: string | undefined } {
  const items = adapters.at(-1)?.startOptions?.mcpServers[0]?.env.map((e) => [e.name, e.value]);
  const env = new Map(items as [string, string][]);
  return {
    platform: 'claude',
    session: env.get(WORKER_SESSION_NAME) ?? '',
    key: env.get(WORKER_KEY_NAME),
  };
}

function ask(): void {
  const asked = service.ask({
    ...asWorker(),
    question: 'Which file first?',
    options: ['service.ts', 'tasks.ts'],
    defaultAnswer: 'service.ts',
  });
  if (asked.postId !== null) sent(asked.postId);
}

/** Slack has the post now; returns its ts. */
function sent(postId: number): string {
  const ts = `9.${nextTs++}`;
  store.markSent(postId, DM, ts);
  return ts;
}

interface Asked {
  task: TaskRecord;
  run: WorkerRunRecord;
  question: QuestionRecord;
}

/** A worker that asked in its first turn, once its run is in `state`. */
async function asked(
  state: WorkerRunState = 'hibernated',
  first: FakeScript = {},
  ...later: FakeScript[]
): Promise<Asked> {
  scripts.push({ onPrompt: () => ask(), ...first }, ...later);
  const made = records.insertTask({
    createdBy: creator.session,
    title: 'Read the code',
    brief: 'Read src/broker and report.',
    targetSession: null,
    targetPlatform: 'claude',
    targetProject: 'agent-bus',
    approvalExpiresAt: new Date(now.getTime() + 8 * 60 * 60_000),
  });
  deps.taskSlack.created(made);
  const task = records.decideApproval(made.id, 'approved', ACTOR.nick);
  if (!task) throw new Error('approval failed');
  const run = await settled(supervisor.spawn(task).runId, state);
  const row = store.db
    .prepare('SELECT id FROM questions WHERE session_id = ?')
    .get(run.sessionId) as { id: string };
  return { task, run, question: reload(row.id) };
}

async function settled(runId: string, state: WorkerRunState): Promise<WorkerRunRecord> {
  await vi.waitFor(() => expect(runs.get(runId)?.state).toBe(state));
  return runs.get(runId) as WorkerRunRecord;
}

function reload(id: string): QuestionRecord {
  const question = store.getQuestion(id);
  if (!question) throw new Error(`no question ${id}`);
  return question;
}

/** The question DM's blocks as Slack last got them. */
function shown(question: QuestionRecord): string {
  const ts = store.getPost(question.postId ?? -1)?.slackTs;
  return JSON.stringify(update.mock.calls.filter((call) => call[1] === ts).at(-1)?.[3]);
}

function reminders(): string[] {
  const rows = store.db
    .prepare("SELECT text FROM outbox WHERE text LIKE '%Reminder:%' AND state != 'failed'")
    .all() as { text: string }[];
  return rows.map((row) => row.text);
}

function later(ms: number): void {
  now = new Date(now.getTime() + ms);
}

function cancelByCreator(task: TaskRecord): void {
  tasks.updateTask({ ...creator, task: task.id, state: 'canceled' });
}

/** Restarted broker: a new supervisor over the same store, the old one never stopped. */
function restart(options: Partial<typeof deps> = {}): void {
  supervisor = new WorkerSupervisor({ ...deps, ...options });
  supervisor.reconcile();
}

function keyWorks(who: ReturnType<typeof asWorker>): boolean {
  try {
    tasks.listTasks(who);
    return true;
  } catch {
    return false;
  }
}

async function expireAnd(run: WorkerRunRecord, action: 'release' | 'cancel'): Promise<void> {
  later(WORKER_CAPS.hibernateTtlMs);
  supervisor.tick();
  const wait = runs.get(run.id)?.hibernateExpiresAt ?? '';
  supervisor.decideExpiry(run.id, action, USER_ID, wait);
  await settled(run.id, 'canceled');
}

describe("a worker's open questions close with its run", () => {
  const endings: [string, WorkerRunState, () => Promise<Asked>][] = [
    [
      'it completes its task after asking',
      'completed',
      () =>
        asked('completed', {
          onPrompt: (brief) => {
            ask();
            tasks.updateTask({
              ...asWorker(),
              task: brief.taskId,
              state: 'completed',
              result: { text: 'All read.', links: [] },
            });
          },
        }),
    ],
    [
      'its turn crashes',
      'failed',
      () => asked('failed', { prompt: new WorkerFailure('exited', 'gone') }),
    ],
    ["its exit isn't seen", 'failed', () => asked('failed', { exitCode: null })],
    [
      'its task is canceled during the turn',
      'canceled',
      async () => {
        const made = await asked('hibernating', { prompt: 'hang' });
        cancelByCreator(made.task);
        supervisor.tick();
        return made;
      },
    ],
    [
      'its task is canceled while it sleeps',
      'canceled',
      async () => {
        const made = await asked();
        cancelByCreator(made.task);
        supervisor.tick();
        return made;
      },
    ],
    [
      'the broker stops during the turn',
      'failed',
      async () => {
        const made = await asked('hibernating', { prompt: 'hang' });
        await supervisor.stopAll();
        return made;
      },
    ],
    [
      'the next broker finds it hibernating',
      'failed',
      async () => {
        const made = await asked('hibernating', { prompt: 'hang' });
        restart();
        return made;
      },
    ],
  ];

  it.each(endings)('when %s', async (_name, state, end) => {
    const { run, question } = await end();
    await settled(run.id, state);
    expect(store.openQuestions(run.sessionId)).toEqual([]);
    expect(reload(question.id)).toMatchObject({ state: 'expired', closeReason: 'worker_ended' });
    expect(shown(question)).toContain("the worker's run has ended");
    expect(shown(question)).not.toContain('"actions"');
    // A late click changes nothing and says why; no reminder and no expiry follow.
    expect(questions.answerByButton(question.id, 1, USER_ID)).toBe('closed');
    expect(CLICK_REPLIES.closed).toContain('its worker has ended');
    const edits = update.mock.calls.length;
    later(60 * 60_000);
    questions.tick();
    expect(reminders()).toEqual([]);
    expect(update.mock.calls.length).toBe(edits);
    expect(reload(question.id).answer).toBeNull();
  });

  it('a second question still open past the expiry DM closes on Release and on Cancel', async () => {
    for (const action of ['release', 'cancel'] as const) {
      const { run } = await asked();
      // Only an unexpired question can still be open after 24 h: give it a longer life.
      store.db.exec("UPDATE questions SET expires_at = '2027-01-01T00:00:00.000Z'");
      await expireAnd(run, action);
      expect(store.openQuestions(run.sessionId)).toEqual([]);
    }
  });

  it('a hibernated run keeps its question open, and the answer resumes the worker', async () => {
    const { run, question } = await asked();
    restart(); // Reconciliation keeps hibernated runs, and their questions.
    expect(reload(question.id).state).toBe('open');
    later(15 * 60_000);
    questions.tick();
    expect(reminders()).toHaveLength(1);
    expect(questions.answerByButton(question.id, 1, USER_ID)).toBe('answered');
    await settled(run.id, 'completed');
    expect(adapters.at(-1)?.resumes).toEqual([
      [{ from: 'verified-human', kind: 'answer', text: 'tasks.ts' }],
    ]);
    // The worker finished its turn with the answer: the DM just says answered.
    expect(shown(question)).toContain('Answered (button)');
    expect(shown(question)).not.toContain("worker's run ended");
  });

  it("another session's questions stay open", async () => {
    const attended = service.ask({ ...creator, question: 'Ship it?', defaultAnswer: 'wait' });
    const { run } = await asked('failed', { exitCode: null });
    expect(store.openQuestions(run.sessionId)).toEqual([]);
    expect(reload(attended.id).state).toBe('open');
  });

  it('a reminder Slack never got is dropped, and a DM it never got goes out closed', async () => {
    const { task, run, question } = await asked();
    store.db.prepare("UPDATE outbox SET state = 'queued' WHERE id = ?").run(question.postId);
    later(15 * 60_000);
    questions.tick();
    expect(reminders()).toHaveLength(1);
    cancelByCreator(task);
    supervisor.tick();
    await settled(run.id, 'canceled');
    expect(reminders()).toEqual([]);
    const post = store.getPost(question.postId ?? -1);
    expect(post?.state).toBe('queued');
    expect(JSON.stringify(post?.blocks)).toContain("the worker's run has ended");
    expect(JSON.stringify(post?.blocks)).not.toContain('"actions"');
  });

  it('the close and the end commit together', async () => {
    const { task, run, question } = await asked();
    vi.spyOn(store, 'closeQuestion').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    cancelByCreator(task);
    supervisor.tick();
    await vi.waitFor(() => expect(logs).toHaveBeenCalled());
    expect(runs.get(run.id)?.state).toBe('hibernated');
    expect(reload(question.id).state).toBe('open');
    supervisor.tick();
    await settled(run.id, 'canceled');
    expect(reload(question.id).state).toBe('expired');
  });

  it.each([
    ['the close', () => vi.spyOn(store, 'closeQuestion')],
    ['the run read, then the close', () => vi.spyOn(runs, 'get')],
  ])('a live run whose end fails at %s is ended by the next tick', async (_name, spy) => {
    const { task, run, question } = await asked('hibernating', { prompt: 'hang' });
    const fail = () => {
      throw new Error('database is locked');
    };
    spy().mockImplementationOnce(fail);
    vi.spyOn(store, 'closeQuestion').mockImplementationOnce(fail);
    await supervisor.cancelForTask(task.id, 'canceled by Nick');
    expect(runs.active()).toHaveLength(1);
    supervisor.tick(); // Fails again if a refusal is left, and is kept.
    supervisor.tick();
    expect(runs.active()).toEqual([]);
    expect(runs.get(run.id)).toMatchObject({ state: 'canceled', resumeTrigger: null });
    expect(reload(question.id).closeReason).toBe('worker_ended');
    expect(shown(question)).not.toContain('"actions"');
    const ends = store.countEvents({ kind: 'worker.canceled', since: new Date(0) });
    expect(ends).toBe(1);
  });

  describe('when the store refuses every write as a live run ends', () => {
    /** The store turns read-only just before the run's final move; returns how to lift it. */
    function refuseTheEnd(): () => void {
      const move = runs.move.bind(runs);
      const spy = vi.spyOn(runs, 'move').mockImplementation((id, from, to, patch) => {
        if (['completed', 'failed', 'canceled'].includes(to)) {
          store.db.exec('PRAGMA query_only = ON');
        }
        return move(id, from, to, patch);
      });
      return () => {
        spy.mockRestore();
        store.db.exec('PRAGMA query_only = OFF');
      };
    }

    const hangs: FakeScript = { resume: ['hang'] };
    const crashes: FakeScript = { resume: [new WorkerFailure('exited', 'gone')] };
    it.each([
      ['canceled', hangs, 'canceled by Nick'],
      ['failed', crashes, 'worker failed: exited'],
    ] as [WorkerRunState, FakeScript, string][])(
      'a %s run ends whole on the next tick: key, task and inputs',
      async (state, second, reason) => {
        const { task, run, question } = await asked('hibernated', {}, second);
        // No resume attempts left, so a crash is final.
        store.db.exec(`UPDATE worker_runs SET resume_attempts = ${WORKER_CAPS.maxResumeAttempts}`);
        const lift = refuseTheEnd();
        questions.closeWithAnswer(question, ANSWER, 'reply');
        questions.afterClose(question.id);
        if (state === 'canceled') {
          await settled(run.id, 'running');
          await supervisor.cancelForTask(task.id, reason);
        }
        await vi.waitFor(() => expect(adapters[1]?.closed).toBe(true));
        const who = asWorker();
        supervisor.tick(); // Still refused: kept.
        lift();
        expect(runs.get(run.id)?.state).toBe('running');
        expect(keyWorks(who)).toBe(true);
        supervisor.tick();
        expect(runs.get(run.id)?.state).toBe(state);
        expect(keyWorks(who)).toBe(false);
        expect(records.getTask(task.id)?.state).toBe('failed');
        expect(records.getTask(task.id)?.statusMessage).toContain(reason);
        expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
        expect(shown(question)).toContain("worker's run ended before it finished a turn");
        const notices = store.db
          .prepare("SELECT id FROM outbox WHERE target = ? AND text LIKE '%couldn''t resume%'")
          .all(DM_TARGET);
        expect(notices).toHaveLength(state === 'failed' ? 1 : 0);
        // Done for good: another tick or a restart changes nothing.
        const events = store.countEvents({ kind: `worker.${state}`, since: new Date(0) });
        supervisor.tick();
        restart();
        expect(events).toBe(1);
        expect(store.countEvents({ kind: `worker.${state}`, since: new Date(0) })).toBe(1);
      },
    );

    it('a completed run still records its result', async () => {
      const { run, task, question } = await asked();
      const lift = refuseTheEnd();
      questions.answerByButton(question.id, 1, USER_ID);
      await vi.waitFor(() => expect(adapters[1]?.closed).toBe(true));
      lift();
      expect(records.getTask(task.id)?.state).toBe('working');
      supervisor.tick();
      expect(runs.get(run.id)?.state).toBe('completed');
      expect(records.getTask(task.id)).toMatchObject({
        state: 'completed',
        result: { text: 'done', links: [] },
      });
      // Its turn finished with the answer: nothing goes back.
      expect(store.undeliveredOutcomes(run.sessionId)).toEqual([]);
    });

    it('a key the retry cannot reach is revoked on its own', async () => {
      const { task, run } = await asked('hibernating', { prompt: 'hang' });
      const who = asWorker();
      const lift = refuseTheEnd();
      await supervisor.cancelForTask(task.id, 'canceled by Nick');
      lift();
      const close = vi.spyOn(tasks, 'failForWorker').mockImplementationOnce(() => {
        throw new Error('database is locked');
      });
      supervisor.tick();
      expect(close).toHaveBeenCalledOnce();
      expect(runs.get(run.id)?.state).toBe('hibernating');
      expect(keyWorks(who)).toBe(false);
      supervisor.tick();
      expect(runs.get(run.id)?.state).toBe('canceled');
      expect(records.getTask(task.id)?.state).toBe('failed');
    });
  });

  it("a DM that can't be redrawn doesn't keep the run or the question open", async () => {
    const { task, run, question } = await asked();
    update.mockImplementationOnce(() => {
      throw new Error('no outbox');
    });
    cancelByCreator(task);
    supervisor.tick();
    await settled(run.id, 'canceled');
    expect(reload(question.id).closeReason).toBe('worker_ended');
  });
});

// #329: nothing looks at a final run again, so an end that fails part-way must be rolled back and retried.
describe("when one step of a run's end fails once", () => {
  const refuse = () => {
    throw new Error('database is locked');
  };
  const steps: [string, () => unknown][] = [
    ['the move', () => vi.spyOn(runs, 'move').mockImplementationOnce(refuse)],
    ['the key revoke', () => vi.spyOn(service, 'revokeKey').mockImplementationOnce(refuse)],
    ['the task close', () => vi.spyOn(tasks, 'failForWorker').mockImplementationOnce(refuse)],
  ];
  const untake: [string, () => unknown] = [
    'the input put-back',
    () => vi.spyOn(inbox, 'untakeIds').mockImplementationOnce(refuse),
  ];
  const next: [string, () => void][] = [
    ['a tick', () => supervisor.tick()],
    ['a restart', () => restart()],
  ];
  const cases = (from: typeof steps) =>
    from.flatMap(([step, fail]) => next.map(([name, go]) => [step, name, fail, go] as const));

  const count = (kind: string) => store.countEvents({ kind, since: new Date(0) });
  const finals = () => ['completed', 'failed', 'canceled'].map((s) => count(`worker.${s}`));

  it.each(cases([...steps, untake]))(
    'a live run is ended whole: %s, then %s',
    async (_step, _next, fail, go) => {
      const { task, run, question } = await asked('hibernated', {}, { resume: ['hang'] });
      questions.closeWithAnswer(question, ANSWER, 'reply');
      questions.afterClose(question.id);
      await settled(run.id, 'running');
      await vi.waitFor(() => expect(adapters[1]?.resumes).toHaveLength(1));
      const who = asWorker();
      expect(keyWorks(who)).toBe(true);
      fail();
      await supervisor.cancelForTask(task.id, 'canceled by Nick');
      // Not final yet, but its key and process are already gone.
      expect(adapters[1]?.closed).toBe(true);
      expect(runs.get(run.id)?.state).toBe('running');
      expect(keyWorks(who)).toBe(false);
      expect(records.getTask(task.id)?.state).toBe('working');
      go();
      expect(['canceled', 'failed']).toContain(runs.get(run.id)?.state);
      expect(keyWorks(who)).toBe(false);
      expect(records.getTask(task.id)?.state).toBe('failed');
      expect(store.undeliveredOutcomes(run.sessionId).map((q) => q.answer)).toEqual([ANSWER]);
      supervisor.tick();
      restart();
      expect(finals().reduce((a, b) => a + b)).toBe(1);
      expect(count('worker.usage')).toBe(1);
      expect(count('session.key_revoked')).toBe(1);
    },
  );

  it('a failed resume notice is saved whole or not at all, then sent by the tick', async () => {
    const refused = new WorkerFailure('refused', 'policy', 'policy_present');
    const { task, run, question } = await asked('hibernated', {}, { start: refused });
    const notices = () =>
      store.db.prepare("SELECT id FROM outbox WHERE text LIKE '%couldn''t resume%'").all().length;
    const enqueue = store.enqueue.bind(store);
    let failed = false;
    // Only the DM, which follows the thread line, and only once.
    vi.spyOn(store, 'enqueue').mockImplementation((post) => {
      if (!failed && post.target === DM_TARGET && post.text.includes("couldn't resume")) {
        failed = true;
        return refuse();
      }
      return enqueue(post);
    });
    questions.closeWithAnswer(question, ANSWER, 'reply');
    questions.afterClose(question.id);
    await vi.waitFor(() => expect(adapters[1]?.closed).toBe(true));
    expect(failed).toBe(true);
    expect(keyWorks(asWorker())).toBe(false);
    expect(notices()).toBe(0);
    expect(records.getTask(task.id)?.state).toBe('working');
    supervisor.tick();
    expect(runs.get(run.id)?.state).toBe('failed');
    expect(records.getTask(task.id)?.state).toBe('failed');
    supervisor.tick();
    expect(notices()).toBe(2);
  });

  it.each(next)(
    'a completed run still records its result: the task close, then %s',
    async (name, go) => {
      const { task, run, question } = await asked();
      const close = vi.spyOn(tasks, 'completeForWorker').mockImplementationOnce(refuse);
      questions.answerByButton(question.id, 1, USER_ID);
      await vi.waitFor(() => expect(adapters[1]?.closed).toBe(true));
      expect(close).toHaveBeenCalledOnce();
      expect(keyWorks(asWorker())).toBe(false);
      expect(records.getTask(task.id)?.state).toBe('working');
      go();
      // A restart no longer has the result: the task fails, with how to take it over.
      const state = name === 'a tick' ? 'completed' : 'failed';
      expect(runs.get(run.id)?.state).toBe(state);
      expect(records.getTask(task.id)?.state).toBe(state);
    },
  );

  it.each(cases(steps))(
    'a hibernated run is ended whole: %s, then %s',
    async (_step, _next, fail, go) => {
      const { task, run } = await asked();
      const who = asWorker();
      expect(keyWorks(who)).toBe(true);
      await supervisor.stopAll();
      // Its repo is no longer allowed, so the next wake ends it as failed.
      deps = { ...deps, repos: new WorkerRepos([]) };
      supervisor = new WorkerSupervisor(deps);
      fail();
      supervisor.tick();
      await vi.waitFor(() => expect(keyWorks(who)).toBe(false));
      expect(runs.get(run.id)?.state).toBe('hibernated');
      expect(records.getTask(task.id)?.state).toBe('working');
      go();
      supervisor.tick(); // A restart keeps hibernated runs: its first tick ends this one.
      await settled(run.id, 'failed');
      expect(keyWorks(who)).toBe(false);
      expect(records.getTask(task.id)).toMatchObject({
        state: 'failed',
        statusMessage: 'worker repo not allowed',
      });
      supervisor.tick();
      expect(finals()).toEqual([0, 1, 0]);
      expect(count('session.key_revoked')).toBe(1);
    },
  );

  it('the key of a run whose end keeps failing is revoked once', async () => {
    const { run } = await asked();
    await supervisor.stopAll();
    supervisor = new WorkerSupervisor({ ...deps, repos: new WorkerRepos([]) });
    const close = vi.spyOn(tasks, 'failForWorker').mockImplementation(refuse);
    for (let tries = 1; tries <= 3; tries++) {
      supervisor.tick();
      await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(tries));
    }
    expect(runs.get(run.id)?.state).toBe('hibernated');
    expect(count('session.key_revoked')).toBe(1);
  });

  it('a normal end is one move, one failure notice and one usage event', async () => {
    const { run } = await asked('failed', { exitCode: null });
    supervisor.tick();
    restart();
    expect(runs.get(run.id)?.state).toBe('failed');
    expect(finals()).toEqual([0, 1, 0]);
    expect(count('task.notice')).toBe(1);
    expect(count('worker.usage')).toBe(1);
    expect(count('session.key_revoked')).toBe(1);
  });
});

describe('an answer the worker never finished a turn with', () => {
  const unused = "The worker's run ended before it finished a turn with this answer.";

  function expectPointer(task: TaskRecord, question: QuestionRecord): void {
    const { state, statusMessage } = records.getTask(task.id) ?? {};
    expect(state).toBe('failed');
    expect(statusMessage).toContain(`Nick's answer to ${question.id}`);
    // The notice also reaches the task's creator: it names the question, never the answer.
    expect(statusMessage).not.toContain(ANSWER);
    expect(shown(question)).toContain(ANSWER);
    expect(shown(question)).toContain(unused);
  }

  function answer(question: QuestionRecord): void {
    questions.closeWithAnswer(question, ANSWER, 'reply');
    questions.afterClose(question.id);
  }

  it('is pointed to when a resume is refused for good', async () => {
    const { task, run, question } = await asked();
    await supervisor.stopAll();
    supervisor = new WorkerSupervisor({ ...deps, repos: new WorkerRepos([]) });
    answer(question);
    await settled(run.id, 'failed');
    expectPointer(task, question);
  });

  it('is pointed to in the failed resume DM and thread line', async () => {
    const refused = new WorkerFailure('refused', 'policy', 'policy_present');
    const { task, run, question } = await asked('hibernated', {}, { start: refused });
    answer(question);
    await settled(run.id, 'failed');
    expectPointer(task, question);
    const lines = store.db
      .prepare("SELECT text FROM outbox WHERE text LIKE '%couldn''t resume%'")
      .all() as { text: string }[];
    expect(lines).toHaveLength(2);
    for (const { text } of lines) {
      expect(text).toContain(question.id);
      expect(text).not.toContain(ANSWER);
    }
  });

  it('is pointed to after a broker restart, beside the takeover command', async () => {
    const { task, run, question } = await asked('hibernated', {}, { resume: ['hang'] });
    answer(question);
    await settled(run.id, 'running');
    restart();
    expectPointer(task, question);
    expect(records.getTask(task.id)?.statusMessage).toMatch(
      new RegExp(`node scripts/resume-worker\\.ts ${task.id}$`),
    );
  });

  it('shows on its DM when the task was canceled, with no failure notice', async () => {
    const { task, run, question } = await asked('hibernating', { prompt: 'hang' });
    answer(question);
    cancelByCreator(task);
    supervisor.tick();
    await settled(run.id, 'canceled');
    expect(shown(question)).toContain(unused);
  });

  it("a failure to look it up doesn't keep the task open", async () => {
    const { task, run, question } = await asked();
    await supervisor.stopAll();
    supervisor = new WorkerSupervisor({ ...deps, repos: new WorkerRepos([]) });
    vi.spyOn(questions, 'unfinishedNote').mockImplementationOnce(() => {
      throw new Error('database is locked');
    });
    answer(question);
    await settled(run.id, 'failed');
    expect(records.getTask(task.id)).toMatchObject({
      state: 'failed',
      statusMessage: 'worker repo not allowed',
    });
  });
});

describe('a reply to a worker whose run has ended', () => {
  function replyUnder(threadTs: string, ts: string) {
    return inbox.receive({
      channel: DM,
      channelType: 'im',
      ts,
      threadTs,
      user: USER_ID,
      text: ANSWER,
      hasFiles: false,
    });
  }

  function notices(): { text: string; replyTo: number | null }[] {
    return store.db
      .prepare(
        `SELECT text, reply_to AS replyTo FROM outbox
         WHERE target = ? AND text LIKE '%Not delivered%' ORDER BY id`,
      )
      .all(DM_TARGET) as { text: string; replyTo: number | null }[];
  }

  const tsOf = (question: QuestionRecord) =>
    store.getPost(question.postId ?? -1)?.slackTs ?? 'none';

  it("isn't stored: Nick is told once, under his reply, where to reply instead", async () => {
    const { task, run, question } = await asked('failed', { exitCode: null });
    const reply = () => replyUnder(tsOf(question), '20.1');
    expect(reply()).toEqual({ action: 'dropped', reason: 'worker_ended' });
    expect(reply()).toEqual({ action: 'dropped', reason: 'worker_ended' });
    expect(store.countUndelivered(run.sessionId)).toBe(0);
    expect(reactions).not.toHaveBeenCalled();
    expect(notices()).toHaveLength(1);
    expect(notices()[0]?.replyTo).toBe(question.postId);
    expect(notices()[0]?.text).toContain(`\`${task.id}\` is failed`);
    expect(notices()[0]?.text).toContain(`thread of \`${creator.session}\``);
  });

  it("points to the task's thread while the task is still open", async () => {
    const { task, run, question } = await asked();
    await expireAnd(run, 'release');
    expect(records.getTask(task.id)?.state).toBe('submitted');
    replyUnder(tsOf(question), '20.1');
    expect(notices()[0]?.text).toContain(`thread of its task \`${task.id}\` in #agents`);
  });

  it('covers its notify_human and expiry DMs', async () => {
    const { run } = await asked();
    await expireAnd(run, 'cancel');
    const expiry = store.db
      .prepare("SELECT id FROM outbox WHERE text LIKE '%has waited 24 h%'")
      .get() as { id: number };
    const ping = store.enqueue({ target: DM_TARGET, sessionId: run.sessionId, text: 'Halfway.' });
    for (const [i, id] of [expiry.id, ping.id].entries()) {
      expect(replyUnder(sent(id), `20.${i}`)).toMatchObject({ reason: 'worker_ended' });
    }
    expect(notices()).toHaveLength(2);
  });

  it('a retry of a reply stored before the end is still a duplicate', async () => {
    const { task, run, question } = await asked('hibernating', { prompt: 'hang' });
    expect(replyUnder(tsOf(question), '20.1')).toMatchObject({ action: 'routed' });
    cancelByCreator(task);
    supervisor.tick();
    await settled(run.id, 'canceled');
    expect(replyUnder(tsOf(question), '20.1')).toMatchObject({ action: 'duplicate' });
    expect(notices()).toEqual([]);
  });

  it("another user's reply gets no notice", async () => {
    const { question } = await asked('failed', { exitCode: null });
    const outcome = inbox.receive({
      channel: DM,
      channelType: 'im',
      ts: '20.1',
      threadTs: tsOf(question),
      user: 'U_OTHER',
      text: ANSWER,
      hasFiles: false,
    });
    expect(outcome).toEqual({ action: 'dropped', reason: 'not_human' });
    expect(notices()).toEqual([]);
  });

  it('replies to attended sessions and hibernated workers are still routed', async () => {
    const { run, question } = await asked();
    const post = store.enqueue({ target: DM_TARGET, sessionId: creator.session, text: 'Done.' });
    expect(replyUnder(sent(post.id), '20.1')).toMatchObject({
      action: 'routed',
      sessionId: creator.session,
    });
    expect(replyUnder(tsOf(question), '20.2')).toMatchObject({
      action: 'routed',
      sessionId: run.sessionId,
      questionId: question.id,
    });
  });
});
