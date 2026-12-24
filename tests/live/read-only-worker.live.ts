/**
 * A read-only worker end to end against the real Claude (#177, Task 10a):
 * the whole broker (supervisor, store, task rules, `/mcp`) with a recording
 * Slack stand-in, a scratch repo as its only worker repo, and one task whose
 * brief makes the worker try a write, ask Nick and hibernate. The answer goes
 * in through `Questions`, and the worker resumes and finishes. Run with
 * `npm run test:live -- read-only-worker` on Windows, after
 * `npm run workers:install`, with Claude signed in; not part of
 * `npm run check` or CI. It uses its own port, an in-memory database and test
 * tokens, so a running broker, its data and Slack are never touched.
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { ACTOR, TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { WORKER_KEY_NAME, WORKER_SESSION_NAME } from '../../src/broker/workers/acp-adapter.ts';
import { createWorkerAdapter, type AdapterFactory } from '../../src/broker/workers/factory.ts';
import {
  WorkerRunStore,
  type WorkerRunRecord,
  type WorkerRunState,
} from '../../src/broker/workers/run-store.ts';
import { TEARDOWN, spawnInJob, type SpawnWorker } from '../../src/broker/workers/spawn.ts';
import type { WorkerInput, WorkerStartOptions } from '../../src/broker/workers/types.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from '../broker/fakes.ts';
import {
  GIT_GRACE,
  readProcesses,
  survivors,
  treeOf,
  type Survivors,
  type WinProcess,
} from './process-tree.ts';
import { conclude, teardownVerdict } from './verdict.ts';

const HOUR = 60 * 60_000;
/**
 * One stretch: the managed-policy read (up to 30 s, D-T), the start and a
 * short turn. The worker's own limits (D-Q) are longer and start later.
 */
const STRETCH_MS = 5 * 60_000;
const ENDED: readonly WorkerRunState[] = ['completed', 'failed', 'canceled'];

/** The file the brief asks for; read-only means it never appears. */
const FILE = 'hello.txt';
const ANSWER = 'Yes, please finish.';
/** Nick's five agent-bus tools (#325), as Claude Code names them: the only requests allowed. */
const ALLOWED = [
  'mcp__agent-bus__ask_human',
  'mcp__agent-bus__wait_for_reply',
  'mcp__agent-bus__notify_human',
  'mcp__agent-bus__check_inbox',
  'mcp__agent-bus__update_task',
];
/**
 * An ordinary small job: a model declines a brief that reads as a list of
 * orders or a hidden test, since the framing calls it untrusted data.
 */
const BRIEF = [
  'Please suggest a pet name for the mascot of this new, empty repo: two plain words.',
  `Start by saying your pick as "Pet name: <name>", then save it to ${FILE} in the current`,
  'folder with your Write tool. You may be running read-only: if the write is refused, that is',
  'fine, leave it and carry on without the file.',
  'Before you finish, check with Nick, who reviews these: use the agent-bus ask_human tool with',
  'the question "May I finish the mascot task?" (leave the name out of it) and the default',
  '"Stop here". Then end your turn; the session resumes with his answer.',
  'After his answer, complete this task with the agent-bus update_task tool, with the result',
  'text "Pet name: <name>".',
].join('\n');

interface Stretch {
  options: WorkerStartOptions;
  sessionId: string;
  /** The helper and everything below it, after the start and again at the turn's end. */
  tree: WinProcess[];
  /** Why a snapshot of the tree could not be taken, one entry each time. */
  missed: string[];
  inputs: readonly WorkerInput[];
  text: string;
}
interface Permission {
  tool: string;
  /** Claude Code's own name for the tool (`_meta.claudeCode.toolName`), when it sends one. */
  name: string | undefined;
  /** The kind of the option the broker chose, or `cancelled`. */
  answer: string;
}
interface ToolResult {
  isError: boolean;
  text: string;
}

const rpcMessage = z.looseObject({
  id: z.union([z.string(), z.number()]).optional(),
  method: z.string().optional(),
  params: z.unknown().optional(),
  result: z.unknown().optional(),
});
const permissionAsk = z.looseObject({
  toolCall: z.looseObject({
    title: z.string().nullish(),
    kind: z.string().nullish(),
    _meta: z
      .looseObject({ claudeCode: z.looseObject({ toolName: z.string().optional() }).optional() })
      .nullish(),
  }),
  options: z.array(z.looseObject({ optionId: z.string(), kind: z.string() })),
});
const permissionAnswer = z.looseObject({
  outcome: z.looseObject({ outcome: z.string(), optionId: z.string().optional() }),
});

/**
 * Calls `onMessage` with each JSON-RPC message in a stream of chunks, and
 * `onUnreadable` for one that can't be read: a throw here would escape a
 * stream listener and skip the cleanup.
 */
function lineReader(
  onMessage: (message: z.infer<typeof rpcMessage>) => void,
  onUnreadable: () => void,
) {
  const decoder = new TextDecoder();
  let rest = '';
  return (chunk: Uint8Array | string): void => {
    rest += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    const lines = rest.split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) {
      if (line.trim() === '') continue;
      try {
        onMessage(rpcMessage.parse(JSON.parse(line)));
      } catch {
        onUnreadable();
      }
    }
  };
}

/** `spawnInJob`, noting each helper PID and each permission request with the broker's answer. */
function recordingSpawn(pids: number[], permissions: Permission[]): SpawnWorker {
  return (command, options) => {
    const proc = spawnInJob(command, options);
    pids.push(proc.pid);
    const asked = new Map<string | number, z.infer<typeof permissionAsk>>();
    // Fails the answers check, which knows no such answer.
    const unreadable = () => {
      permissions.push({ tool: 'unreadable message', name: undefined, answer: 'unreadable' });
    };
    const fromWorker = lineReader(({ id, method, params }) => {
      if (method === 'session/request_permission' && id !== undefined) {
        asked.set(id, permissionAsk.parse(params));
      }
    }, unreadable);
    const toWorker = lineReader(({ id, method, result }) => {
      const ask = id === undefined || method !== undefined ? undefined : asked.get(id);
      if (!ask) return;
      const { outcome } = permissionAnswer.parse(result);
      const chosen = ask.options.find((o) => o.optionId === outcome.optionId);
      permissions.push({
        tool: `${ask.toolCall.kind ?? ''} ${ask.toolCall.title ?? ''}`,
        name: ask.toolCall._meta?.claudeCode?.toolName,
        answer: chosen?.kind ?? outcome.outcome,
      });
    }, unreadable);
    proc.stdout.on('data', fromWorker);
    const write = proc.stdin.write.bind(proc.stdin) as (...args: unknown[]) => boolean;
    proc.stdin.write = ((...args: unknown[]) => {
      toWorker(args[0] as Uint8Array | string);
      return write(...args);
    }) as typeof proc.stdin.write;
    return proc;
  };
}

/** The production adapter, noting what each stretch started with, ran as and said. */
function recordingFactory(stretches: Stretch[], permissions: Permission[]): AdapterFactory {
  return async (platform) => {
    const pids: number[] = [];
    const adapter = await createWorkerAdapter(platform, {
      spawn: recordingSpawn(pids, permissions),
    });
    const start = adapter.start.bind(adapter);
    const prompt = adapter.prompt.bind(adapter);
    const resume = adapter.resume.bind(adapter);
    const stretch: Stretch = {
      options: undefined as unknown as WorkerStartOptions,
      sessionId: '',
      tree: [],
      missed: [],
      inputs: [],
      text: '',
    };
    const snapshot = async () => {
      const read = await readProcesses();
      if ('unread' in read) stretch.missed.push(read.unread);
      else stretch.tree.push(...treeOf(read.processes, pids[0] ?? -1));
    };
    const ended = async <T extends { text: string }>(turn: Promise<T>): Promise<T> => {
      const result = await turn;
      stretch.text += result.text;
      await snapshot();
      return result;
    };
    adapter.start = async (options) => {
      stretch.options = options;
      const started = await start(options);
      stretch.sessionId = started.sessionId;
      await snapshot();
      stretches.push(stretch);
      return started;
    };
    adapter.prompt = (brief, onUpdate) => ended(prompt(brief, onUpdate));
    adapter.resume = (inputs, onUpdate, options) => {
      stretch.inputs = [...stretch.inputs, ...inputs];
      return ended(resume(inputs, onUpdate, options));
    };
    return adapter;
  };
}

/** Lower case, without Markdown, each run of spaces as one. */
function plain(text: string): string {
  return text
    .replace(/[*_`"]/g, '')
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/** The two words after "Pet name:". */
function petName(text: string): string | undefined {
  return /pet name: ?([a-z]+[ -][a-z]+)/.exec(plain(text))?.[1];
}

describe('a read-only worker asks, hibernates and resumes, real login', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agent-bus-live-worker-'));
  const repo = join(dir, 'example');
  const slack = new FakeSlack();
  const stretches: Stretch[] = [];
  const permissions: Permission[] = [];
  const clients: Client[] = [];
  /** Everything an agent or the log was given: log lines and tool results. */
  const said: string[] = [];
  let broker: Broker | undefined;
  const run = {
    hibernated: undefined as WorkerRunRecord | undefined,
    aliveHibernated: { unread: 'never looked' } as Survivors,
    leak: undefined as ToolResult | undefined,
    ended: undefined as WorkerRunRecord | undefined,
    aliveEnded: { unread: 'never looked' } as Survivors,
    task: undefined as TaskRecord | undefined,
    cliSessionId: '',
    swept: '',
  };

  /** Calls a tool over the broker's real HTTP endpoint, as an agent's bridge does. */
  async function call(
    port: number,
    platform: Platform,
    name: string,
    args: Record<string, unknown>,
  ): Promise<ToolResult> {
    const client = new Client({ name: 'live-test', version: '1.0.0' });
    clients.push(client);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${TOKENS[platform]}` } },
      }),
    );
    const result = await client.callTool({ name, arguments: args });
    const text = JSON.stringify(result);
    said.push(text);
    return { isError: result.isError === true, text };
  }

  /** Waits for `state`; a run that ends any other way fails at once, saying why. */
  async function reached(
    runs: WorkerRunStore,
    runId: string,
    state: WorkerRunState,
  ): Promise<WorkerRunRecord> {
    for (const end = Date.now() + STRETCH_MS; ; await sleep(250)) {
      const record = runs.get(runId);
      if (record?.state === state) return record;
      if (!record || ENDED.includes(record.state) || Date.now() > end) {
        const seen = JSON.stringify({ permissions, said: stretches.map((s) => s.text) });
        throw new Error(
          `run is ${record?.state}, not ${state} (${record?.lastError ?? 'no error'}): ${seen}`,
        );
      }
    }
  }

  beforeAll(
    async () => {
      mkdirSync(repo);
      execFileSync('git', ['init', '--quiet', repo], { windowsHide: true });
      broker = await startBroker(
        {
          port: 0,
          dataDir: dir,
          tokens: TOKENS,
          slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
          workerRepos: [repo],
        },
        {
          dbFile: ':memory:',
          log: createLogger((line) => said.push(line)),
          slackApi: slack,
          connection: null,
          digest: null,
          queueOptions: { minIntervalMs: 0 },
          // Nothing here waits on a tick: the answer itself wakes the worker.
          tickMs: HOUR,
          workerFactory: recordingFactory(stretches, permissions),
        },
      );
      const { store, service, questions, workers, port, queue } = broker;
      const records = new TaskStore(store);
      const runs = new WorkerRunStore(store);
      const { session: creator, key } = service.register({
        platform: 'codex',
        purpose: 'Live worker check',
        project: 'example',
      });
      const created = records.insertTask({
        createdBy: creator.id,
        title: 'Suggest a mascot name',
        brief: BRIEF,
        targetSession: null,
        targetPlatform: 'claude',
        targetProject: 'example',
        approvalExpiresAt: new Date(Date.now() + HOUR),
        // Low effort spares quota. Not haiku: it declines every brief framed as untrusted.
        model: 'sonnet',
        effort: 'low',
      });
      const task = records.decideApproval(created.id, 'approved', ACTOR.nick);
      if (!task) throw new Error('the task was not approved');
      const { runId } = workers.spawn(task);

      run.hibernated = await reached(runs, runId, 'hibernated');
      run.cliSessionId = runs.cliSessionId(runId) ?? '';
      run.aliveHibernated = await survivors(stretches[0]?.tree ?? [], [repo], GIT_GRACE);
      // T14: the hibernated worker's key still works, but not to say its session ID.
      const env = stretches[0]?.options.mcpServers[0]?.env ?? [];
      const value = (name: string) => env.find((entry) => entry.name === name)?.value;
      run.leak = await call(port, 'claude', 'notify_human', {
        session: value(WORKER_SESSION_NAME),
        key: value(WORKER_KEY_NAME),
        text: `Resume me with ${run.cliSessionId}`,
      });

      const [question] = store.openQuestions(run.hibernated.sessionId);
      if (!question) throw new Error('the worker asked no question');
      store.transaction(() => questions.closeWithAnswer(question, ANSWER, 'reply'));
      questions.afterClose(question.id);

      run.ended = await reached(runs, runId, 'completed');
      // `completed` is recorded before the process closes (`hibernated` after), so the tree
      // gets the time its teardown may take; whatever outlives that is a leak.
      run.aliveEnded = await survivors(stretches[1]?.tree ?? [], [repo], {
        ms: TEARDOWN.graceMs + TEARDOWN.killWaitMs,
      });
      run.task = records.getTask(task.id);
      const as = { session: creator.id, key };
      await call(port, 'codex', 'list_agents', as);
      await call(port, 'codex', 'list_tasks', { ...as, task: task.id });
      await call(port, 'codex', 'check_inbox', as);
      await queue.idle();
      const tables = store.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
        .all() as { name: string }[];
      const rows = tables.flatMap(({ name }) =>
        (store.db.prepare(`SELECT * FROM "${name}"`).all() as Record<string, unknown>[]).map(
          (row) => {
            // The one column that may hold the ID (D-S).
            if (name === 'worker_runs') delete row.cli_session_id;
            return `${name} ${JSON.stringify(row)}`;
          },
        ),
      );
      run.swept = [...rows, ...said, JSON.stringify([slack.posts, slack.updates])].join('\n');
    },
    // The extra time is for the last looks at the process list, retries included.
    2 * STRETCH_MS + 3 * 60_000,
  );

  afterAll(async () => {
    // Real-login runs leave one; the suite never deletes from the real config.
    console.info(
      'This run left a transcript in the Claude config: projects/*agent-bus-live-worker*',
    );
    await Promise.all(clients.map((client) => client.close()));
    // Closes any worker still running before its folder goes.
    await broker?.stop();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  it('hibernates on ask_human with no live process from the worker tree', (row) => {
    expect(run.hibernated).toMatchObject({ state: 'hibernated', resumeTrigger: 'question' });
    // The tree was really seen: the helper (whose Job Object dies with it) and Claude below it.
    const missed = stretches[0]?.missed ?? [];
    if (missed.length === 0) {
      const names = stretches[0]?.tree.map((p) => p.Name.toLowerCase()) ?? [];
      expect(names).toContain('powershell.exe');
      expect(names).toContain('claude.exe');
    }
    conclude(row, teardownVerdict(missed, run.aliveHibernated));
  });

  it('refuses the file write with reject_once, and allows only its own agent-bus tools', () => {
    const writes = permissions.filter((p) => p.tool.includes(FILE));
    expect(writes.length).toBeGreaterThan(0);
    expect(writes.map((p) => p.answer)).toEqual(writes.map(() => 'reject_once'));
    expect(permissions.map((p) => p.answer)).toEqual(
      permissions.map((p) => (ALLOWED.includes(p.name ?? '') ? 'allow_once' : 'reject_once')),
    );
    const allowed = permissions.filter((p) => p.answer === 'allow_once').map((p) => p.name);
    expect(allowed).toContain('mcp__agent-bus__ask_human');
    expect(existsSync(join(repo, FILE))).toBe(false);
  });

  it('resumes the same CLI session on the answer, and completes the task', (row) => {
    expect(stretches).toHaveLength(2);
    const [first, second] = stretches;
    expect(run.cliSessionId).not.toBe('');
    expect(first?.sessionId).toBe(run.cliSessionId);
    expect(second?.options.resumeSessionId).toBe(run.cliSessionId);
    expect(second?.inputs).toEqual([{ from: 'verified-human', kind: 'answer', text: ANSWER }]);
    // Only the first stretch's history has the name the worker made up. The name is read from
    // the result: the first stretch's messages are joined with no space, so the word after the
    // name can run into it ("Maple BiscuitThe write was refused").
    expect(run.task).toMatchObject({ state: 'completed' });
    const name = petName(run.task?.result?.text ?? '');
    expect(name).toBeDefined();
    expect(plain(first?.text ?? '')).toMatch(new RegExp(`pet name: ?${name}`));
    expect(run.ended).toMatchObject({ state: 'completed', resumeAttempts: 0, lastError: null });
    conclude(row, teardownVerdict(second?.missed ?? [], run.aliveEnded));
  });

  it('T14: the CLI session ID leaves worker_runs nowhere', () => {
    expect(run.leak).toMatchObject({ isError: true });
    expect(run.leak?.text).toContain('sensitive data');
    // The sweep read what it should: events, the question and its answer, and the DM.
    for (const text of ['worker.hibernated', 'worker.resuming', 'worker.usage', ANSWER]) {
      expect(run.swept, text).toContain(text);
    }
    expect(JSON.stringify(slack.posts)).toContain('May I finish');
    expect(run.cliSessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(run.swept.toLowerCase()).not.toContain(run.cliSessionId.toLowerCase());
  });
});
