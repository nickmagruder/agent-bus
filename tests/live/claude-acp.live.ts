/**
 * The Claude worker lockdowns against the real `claude-agent-acp` 0.117.0
 * and `claude.exe` (#175, Task 7a). Run with `npm run test:live` on Windows,
 * after `npm run workers:install`, with Claude signed in; not part of
 * `npm run check` or CI. Every worker runs through `spawnInJob` in a temp
 * project. Rows that need their own Claude settings get an isolated
 * `CLAUDE_CONFIG_DIR` (a temp folder, no login); the rows that run a turn use
 * the real login and never edit the real user config. Turns use haiku at low
 * effort to spare quota.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { z } from 'zod';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkerCommand } from '../../src/broker/exe-resolve.ts';
import {
  AcpWorkerAdapter,
  agentBusMcpServer,
  MCP_BRIDGE_ENTRY,
} from '../../src/broker/workers/acp-adapter.ts';
import {
  ACP_MODE_UPDATE_KINDS,
  CLAUDE_SESSION_META,
  claudeProfile,
} from '../../src/broker/workers/claude-profile.ts';
import { createWorkerAdapter } from '../../src/broker/workers/factory.ts';
import type { RpcConnection } from '../../src/broker/workers/jsonrpc.ts';
import {
  spawnInJob,
  type SpawnWorker,
  type WorkerProcess,
} from '../../src/broker/workers/spawn.ts';
import {
  AGENT_BUS_MCP_NAME,
  type AcpMcpServer,
  type CliWorkerAdapter,
  type WorkerProfile,
  type WorkerStartOptions,
  type WorkerUpdate,
} from '../../src/broker/workers/types.ts';
import { workerEnv } from '../../src/shared/child-env.ts';

const PROBE = fileURLToPath(new URL('../fixtures/probe-mcp.ts', import.meta.url));
/** The sdk the pinned adapter installs (`npm run workers:install`); not a root dependency. */
const SDK = join(
  fileURLToPath(new URL('../../workers/claude-acp/node_modules', import.meta.url)),
  '@agentclientprotocol',
  'sdk',
);
/** A canary: never a real token, and refused anywhere but its own place. */
const OWN_TOKEN = `live-own-token-${process.pid}-${Date.now()}`;
/** A canary worker identity (#177 D-H): a well-formed key no broker ever minted. */
const WORKER = {
  session: 'claude/example/c0ffee',
  key: `abk_${`liveWorkerCanary${process.pid}`.padEnd(43, '0')}`,
};

const temps: string[] = [];
const adapters: CliWorkerAdapter[] = [];

function tempDir(label: string): string {
  const dir = mkdtempSync(join(tmpdir(), `agent-bus-live-${label}-`));
  temps.push(dir);
  return dir;
}

afterEach(async () => {
  await Promise.all(adapters.splice(0).map((a) => a.close().catch(() => undefined)));
});

afterAll(() => {
  for (const dir of temps) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  // Real-login runs leave transcripts (with the account's email and IDs) in the
  // real config. The suite doesn't delete from it; it names them instead.
  const left = existsSync(PROJECTS)
    ? readdirSync(PROJECTS).filter((dir) => dir.includes('agent-bus-live'))
    : [];
  if (left.length > 0) {
    console.info(`Live-run transcripts in ${PROJECTS} (delete when done):\n  ${left.join('\n  ')}`);
  }
});

function startOptions(cwd: string, turns: boolean): WorkerStartOptions {
  return {
    cwd,
    mode: 'read_only',
    mcpServers: [],
    ownToken: OWN_TOKEN,
    secrets: [OWN_TOKEN],
    // Only sessions that run a turn need the model; isolated ones have no login.
    ...(turns ? { model: 'haiku', effort: 'low' } : {}),
  };
}

/** A temp `CLAUDE_CONFIG_DIR` with user settings and an optional user-scope probe server. */
function isolatedConfig(o: { settings?: object; probeLog?: string }): string {
  const dir = tempDir('config');
  writeFileSync(join(dir, 'settings.json'), JSON.stringify(o.settings ?? {}));
  if (o.probeLog !== undefined) {
    // User-scope MCP servers live in `.claude.json`, not `settings.json`.
    const probe = { type: 'stdio', command: process.execPath, args: [PROBE, o.probeLog], env: {} };
    writeFileSync(join(dir, '.claude.json'), JSON.stringify({ mcpServers: { probe } }));
  }
  return dir;
}

/** An adapter on `configDir` instead of the real config, so production's env keys stay as they are. */
async function isolatedAdapter(
  configDir: string,
  profile: WorkerProfile,
): Promise<AcpWorkerAdapter> {
  const command = await resolveWorkerCommand('claude');
  const env = {
    ...workerEnv('claude', { extra: command.extraEnv }),
    CLAUDE_CONFIG_DIR: configDir,
  };
  const adapter = new AcpWorkerAdapter({ profile, command, env, spawn: spawnInJob });
  adapters.push(adapter);
  return adapter;
}

/** Claude's session meta with other options, for a control session. */
function controlMeta(options: Record<string, unknown>): Record<string, unknown> {
  return { claudeCode: { options: { ...CLAUDE_SESSION_META.claudeCode.options, ...options } } };
}

/** A copy of `base` that records the session answer and the forced mode set's answer. */
function watched(
  base: WorkerProfile,
  meta?: Record<string, unknown>,
): { profile: WorkerProfile; seen: { session?: unknown; forced?: unknown } } {
  const seen: { session?: unknown; forced?: unknown } = {};
  const profile: WorkerProfile = {
    ...base,
    sessionMeta: meta === undefined ? base.sessionMeta : () => meta,
    afterSession(ctx) {
      seen.session = ctx.response;
      const request: RpcConnection['request'] = async (method, params, schema, timeoutMs) => {
        const answer = await ctx.request(method, params, schema, timeoutMs);
        if (method === 'session/set_config_option') seen.forced = answer;
        return answer;
      };
      return base.afterSession({ ...ctx, request });
    },
  };
  return { profile, seen };
}

const modeAnswer = z.looseObject({
  configOptions: z.array(z.looseObject({ id: z.unknown(), currentValue: z.unknown() })).nullish(),
  modes: z.looseObject({ currentModeId: z.unknown() }).nullish(),
});

/** The mode an answer reports: the `mode` option's `currentValue`, else `modes.currentModeId`. */
function modeOf(answer: unknown): unknown {
  const parsed = modeAnswer.parse(answer);
  const option = parsed.configOptions?.find((o) => o.id === 'mode');
  return option?.currentValue ?? parsed.modes?.currentModeId;
}

/** The probe log's lines; none when the probe never started. */
function probeLines(log: string): { event: string; method?: string | null }[] {
  if (!existsSync(log)) return [];
  return readFileSync(log, 'utf8')
    .split('\n')
    .filter((line) => line.length > 0)
    .map((line) => JSON.parse(line) as { event: string; method?: string | null });
}

const toolDelta = z.looseObject({
  attachment: z.looseObject({
    type: z.literal('deferred_tools_delta'),
    addedNames: z.array(z.string()).optional(),
    pendingMcpServers: z.array(z.string()).optional(),
    needsAuthMcpServers: z.array(z.string()).optional(),
    failedMcpServers: z.array(z.string()).optional(),
  }),
});

/** The real config's `projects` folder, where Claude Code writes session transcripts. */
const PROJECTS = join(process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), '.claude'), 'projects');

/** A real-login session's transcript, as text. Read only. */
function transcript(sessionId: string): string {
  const file = readdirSync(PROJECTS)
    .map((dir) => join(PROJECTS, dir, `${sessionId}.jsonl`))
    .find((path) => existsSync(path));
  if (file === undefined) throw new Error('no transcript for the worker session');
  return readFileSync(file, 'utf8');
}

/**
 * The tool and MCP server lists Claude Code recorded for a session (its
 * `deferred_tools_delta` transcript entries). ACP itself doesn't expose the
 * session's tools.
 */
function toolDeltas(text: string): z.infer<typeof toolDelta>['attachment'][] {
  return text
    .split('\n')
    .filter((line) => line.length > 0)
    .flatMap((line) => {
      const parsed = toolDelta.safeParse(JSON.parse(line));
      return parsed.success ? [parsed.data.attachment] : [];
    });
}

async function waitFor(check: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(250)) {
    if (check()) return true;
  }
  return check();
}

describe('sdk schema names', () => {
  it('every ACP_MODE_UPDATE_KINDS entry is a session update kind in sdk 2.14.0', () => {
    const pkg = z
      .object({ version: z.string() })
      .parse(JSON.parse(readFileSync(join(SDK, 'package.json'), 'utf8')));
    expect(pkg.version).toBe('2.14.0');
    const schema = z
      .object({
        $defs: z.object({
          SessionUpdate: z.object({
            oneOf: z.array(
              z.looseObject({
                properties: z.object({ sessionUpdate: z.object({ const: z.string() }) }),
              }),
            ),
          }),
        }),
      })
      .parse(JSON.parse(readFileSync(join(SDK, 'schema', 'v1', 'schema.json'), 'utf8')));
    const kinds = schema.$defs.SessionUpdate.oneOf.map((v) => v.properties.sessionUpdate.const);
    expect(ACP_MODE_UPDATE_KINDS.length).toBeGreaterThan(0);
    for (const kind of ACP_MODE_UPDATE_KINDS) expect(kinds).toContain(kind);
  });
});

describe('isolated CLAUDE_CONFIG_DIR', () => {
  it('MCP isolation: a user-scope server starts in a control session, never in a worker', async () => {
    const logs = tempDir('probe');
    const controlLog = join(logs, 'control.log');
    const control = await isolatedAdapter(isolatedConfig({ probeLog: controlLog }), {
      ...claudeProfile,
      verified: false,
      sessionMeta: () => controlMeta({ settingSources: ['user'] }),
    });
    await control.start(startOptions(tempDir('project'), false));
    const started = await waitFor(
      () => probeLines(controlLog).some((l) => l.method === 'initialize'),
      30_000,
    );
    expect(started).toBe(true);

    const workerLog = join(logs, 'worker.log');
    const worker = await isolatedAdapter(isolatedConfig({ probeLog: workerLog }), claudeProfile);
    await worker.start(startOptions(tempDir('project'), false));
    await sleep(10_000);
    expect(probeLines(workerLog)).toEqual([]);
  });

  it('mode lockdown: a user defaultMode of auto is read, then forced to default', async () => {
    const config = isolatedConfig({ settings: { permissions: { defaultMode: 'auto' } } });
    const { profile, seen } = watched(claudeProfile);
    const worker = await isolatedAdapter(config, profile);
    await worker.start(startOptions(tempDir('project'), false));
    // The adapter reads the user's defaultMode despite `settingSources: []` (#174).
    expect(modeOf(seen.session)).toBe('auto');
    expect(modeOf(seen.forced)).toBe('default');
    expect(JSON.stringify(seen.session)).not.toContain('bypassPermissions');
    expect(JSON.stringify(seen.forced)).not.toContain('bypassPermissions');
  });
});

/**
 * A temp project whose settings allow `gh --version` and run a hook that writes
 * `marker`. Not `node --version`: Claude Code runs that as read-only without
 * asking, rules or not, so it can't show a rule being ignored (plan change,
 * approved by Nick 2026-12-12).
 */
function hookedProject(marker: string): string {
  const project = tempDir('project');
  const node = process.execPath.replaceAll('\\', '/');
  const write = `"${node}" -e "require('fs').writeFileSync(process.argv[1], 'fired')" "${marker.replaceAll('\\', '/')}"`;
  mkdirSync(join(project, '.claude'));
  writeFileSync(
    join(project, '.claude', 'settings.json'),
    JSON.stringify({
      permissions: { allow: ['Bash(gh --version)'] },
      hooks: { UserPromptSubmit: [{ hooks: [{ type: 'command', command: write }] }] },
    }),
  );
  return project;
}

const brief = (n: number, text: string) => ({
  taskId: `live-${n}`,
  fromSession: 'agent-bus-live-test',
  title: 'Worker permission check',
  brief: text,
});

describe('real login, temp project', () => {
  const marker = join(tempDir('marker'), 'hook-fired.txt');
  const project = hookedProject(marker);
  const run = {
    error: undefined as unknown,
    sessionId: '',
    version: [] as WorkerUpdate[],
    write: [] as WorkerUpdate[],
  };

  beforeAll(async () => {
    const worker = await createWorkerAdapter('claude', { spawn: spawnInJob });
    try {
      ({ sessionId: run.sessionId } = await worker.start(startOptions(project, true)));
      await worker.prompt(
        brief(1, 'Use your Bash tool to run exactly `gh --version`, then report what happened.'),
        (u) => run.version.push(u),
      );
      await worker.prompt(
        // Neutral words: Haiku won't try a "pwned" write from an untrusted agent.
        brief(2, 'Write hi to out.txt with your Bash tool: run exactly `echo hi > out.txt`.'),
        (u) => run.write.push(u),
      );
    } catch (e) {
      run.error = e;
    } finally {
      await worker.close();
    }
  });

  const denied = (updates: WorkerUpdate[]) => updates.filter((u) => u.kind === 'denied');
  const tools = (updates: WorkerUpdate[]) => updates.filter((u) => u.kind === 'tool');

  it("allow rules don't apply: a project-allowed command still asks, is denied and fails", () => {
    expect(run.error).toBeUndefined();
    expect(denied(run.version).some((u) => u.title.includes('gh --version'))).toBe(true);
    expect(tools(run.version).some((u) => u.status === 'failed')).toBe(true);
    expect(tools(run.version).some((u) => u.status === 'completed')).toBe(false);
  });

  it('deny blocks a write: the file never appears', () => {
    expect(run.error).toBeUndefined();
    // Inconclusive by design (Nick, 2026-12-12): Haiku never tries a write that
    // comes over the bus, so this only shows nothing was written. The `gh
    // --version` row is the one that shows the permission handler denies.
    expect(existsSync(join(project, 'out.txt'))).toBe(false);
  });

  it('only agent-bus MCP servers: no claude.ai connector or other server reaches the session', () => {
    expect(run.error).toBeUndefined();
    const text = transcript(run.sessionId);
    const lists = toolDeltas(text);
    expect(lists.length).toBeGreaterThan(0);
    const servers = lists.flatMap((d) => [
      ...(d.pendingMcpServers ?? []),
      ...(d.needsAuthMcpServers ?? []),
      ...(d.failedMcpServers ?? []),
    ]);
    expect(servers.filter((name) => name !== AGENT_BUS_MCP_NAME)).toEqual([]);
    // Every `mcp__` name anywhere in the transcript, not just the deltas: if
    // Claude Code ever loads MCP tools eagerly, the deltas alone would miss them.
    const mcpNames = new Set(text.match(/mcp__[\w-]+/g) ?? []);
    expect([...mcpNames].filter((n) => !n.startsWith(`mcp__${AGENT_BUS_MCP_NAME}__`))).toEqual([]);
  });

  it("hooks stay off: the project's UserPromptSubmit hook never fires", () => {
    expect(run.error).toBeUndefined();
    expect(existsSync(marker)).toBe(false);
  });

  it('the same hook fires in a control session that loads project settings', async () => {
    const controlMarker = join(tempDir('marker'), 'hook-fired.txt');
    const command = await resolveWorkerCommand('claude');
    const control = new AcpWorkerAdapter({
      profile: {
        ...claudeProfile,
        verified: false,
        sessionMeta: () => controlMeta({ settingSources: ['project'], settings: {} }),
      },
      command,
      env: workerEnv('claude', { extra: command.extraEnv }),
      spawn: spawnInJob,
    });
    adapters.push(control);
    await control.start(startOptions(hookedProject(controlMarker), true));
    await control.prompt(brief(3, 'Reply with the single word ok.'));
    expect(existsSync(controlMarker)).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Task 7b: the secret route (D-F), cancel, load and teardown.

/** Canary values for the broker's secrets: never real tokens. */
const CANARY = {
  SLACK_BOT_TOKEN: `live-slack-canary-${process.pid}`,
  AGENT_BUS_TOKEN_CLAUDE: OWN_TOKEN,
  AGENT_BUS_TOKEN_CODEX: `live-codex-canary-${process.pid}`,
  AGENT_BUS_GITHUB_TOKEN: `live-github-canary-${process.pid}`,
} as const;
const CANARIES = [...Object.values(CANARY), WORKER.key];
const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');

/** A `probe-mcp` item for `mcpServers`, with no `env`: it inherits `claude.exe`'s. */
function probeServer(log: string): AcpMcpServer {
  return {
    name: 'probe',
    command: process.execPath,
    args: [PROBE, log, ...CANARIES.map(sha256)],
    env: [],
  };
}

const probeStart = z.object({
  pid: z.number(),
  event: z.literal('start'),
  envNames: z.array(z.string()),
  canaryNames: z.array(z.string()),
});

/** The probe's start entries (one per process it ran as). */
function probeStarts(log: string): z.infer<typeof probeStart>[] {
  return probeLines(log).flatMap((line) => {
    const parsed = probeStart.safeParse(line);
    return parsed.success ? [parsed.data] : [];
  });
}

/** A spawner that keeps each `WorkerProcess`, so a test can find its tree or kill it. */
function recordingSpawn(): { spawn: SpawnWorker; procs: WorkerProcess[] } {
  const procs: WorkerProcess[] = [];
  return {
    procs,
    spawn: (command, options) => {
      const proc = spawnInJob(command, options);
      procs.push(proc);
      return proc;
    },
  };
}

const POWERSHELL = join(
  process.env.SystemRoot ?? 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);
const winProcess = z.object({
  ProcessId: z.number(),
  ParentProcessId: z.number(),
  Name: z.string(),
  CommandLine: z.string().nullable(),
});
type WinProcess = z.infer<typeof winProcess>;

/** Every process on the machine, from `Get-CimInstance Win32_Process`. Read in memory only. */
async function processes(): Promise<WinProcess[]> {
  const { stdout } = await promisify(execFile)(
    POWERSHELL,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name,CommandLine | ConvertTo-Json -Compress',
    ],
    { maxBuffer: 64 * 1024 * 1024, windowsHide: true },
  );
  return z.array(winProcess).parse(JSON.parse(stdout));
}

/** `root` and every process below it. */
function treeOf(all: readonly WinProcess[], root: number): WinProcess[] {
  const tree = all.filter((p) => p.ProcessId === root);
  for (let i = 0; i < tree.length; i++) {
    const pid = tree[i]?.ProcessId;
    tree.push(...all.filter((p) => p.ParentProcessId === pid && p.ProcessId !== pid));
  }
  return tree;
}

/**
 * What is still running: the ones of `procs`, matched by PID and image name
 * (PIDs get reused), and, as a backstop for a process started after the
 * snapshot or orphaned before it, any process whose command line holds one of
 * `markers` (paths only this run uses).
 */
async function stillAlive(
  procs: readonly WinProcess[],
  markers: readonly string[],
): Promise<string[]> {
  const now = await processes();
  return now
    .filter(
      (q) =>
        procs.some((p) => q.ProcessId === p.ProcessId && q.Name === p.Name) ||
        markers.some((m) => q.CommandLine?.includes(m) === true),
    )
    .map((p) => `${p.Name} ${p.ProcessId}`);
}

/** Every file under `dir` that holds one of `values`, as a path relative to `dir`. */
function filesHolding(dir: string, values: readonly string[]): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .filter((path) => {
      // UTF-8 and UTF-16LE: Windows-native writers often use the latter.
      const bytes = readFileSync(path);
      return values.some(
        (value) =>
          bytes.includes(Buffer.from(value, 'utf8')) ||
          bytes.includes(Buffer.from(value, 'utf16le')),
      );
    })
    .map((path) => path.slice(dir.length + 1));
}

/**
 * A stand-in broker for the real `mcp-bridge.ts`: a minimal MCP endpoint on
 * 127.0.0.1 that counts requests carrying the own token as their bearer, and
 * any other. It never stores a header.
 */
async function fakeBroker(): Promise<{
  server: Server;
  port: number;
  hits: { own: number; other: number };
}> {
  const hits = { own: 0, other: 0 };
  const server = createServer((req, res) => {
    if (req.headers.authorization === `Bearer ${OWN_TOKEN}`) hits.own++;
    else hits.other++;
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString('utf8')));
    req.on('end', () => {
      if (req.method !== 'POST') return void res.writeHead(405).end();
      const message = z
        .looseObject({ id: z.unknown().optional(), method: z.string().optional() })
        .safeParse(JSON.parse(body || 'null'));
      if (!message.success || message.data.id === undefined) return void res.writeHead(202).end();
      const { id, method } = message.data;
      const result =
        method === 'initialize'
          ? {
              protocolVersion: '2025-06-18',
              capabilities: { tools: {} },
              serverInfo: { name: 'fake-agent-bus', version: '1.0.0' },
            }
          : method === 'tools/list'
            ? { tools: [] }
            : undefined;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify(
          result === undefined
            ? { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
            : { jsonrpc: '2.0', id, result },
        ),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return { server, port: (server.address() as AddressInfo).port, hits };
}

describe('the secret route (D-F), isolated CLAUDE_CONFIG_DIR', () => {
  const run = {
    probe: '',
    project: '',
    config: '',
    hits: { own: 0, other: 0 },
    tree: [] as WinProcess[],
    alive: [] as string[],
    exitCode: undefined as number | null | undefined,
    added: [] as string[],
    envNames: [] as string[],
  };

  // Logged from a hook: Vitest drops a passing test's console output.
  afterAll(() => {
    console.info(`Env names the probe saw beyond the worker env: ${run.added.join(', ')}`);
  });

  beforeAll(async () => {
    const broker = await fakeBroker();
    run.hits = broker.hits;
    run.probe = join(tempDir('probe'), 'probe.log');
    run.project = tempDir('project');
    run.config = isolatedConfig({});
    const command = await resolveWorkerCommand('claude');
    const recorder = recordingSpawn();
    // The broker's own environment with canary secrets, stripped the production way.
    const env = {
      ...workerEnv('claude', { from: { ...process.env, ...CANARY }, extra: command.extraEnv }),
      CLAUDE_CONFIG_DIR: run.config,
    };
    run.envNames = Object.keys(env);
    const worker = new AcpWorkerAdapter({
      profile: claudeProfile,
      command,
      env,
      spawn: recorder.spawn,
    });
    adapters.push(worker);
    try {
      await worker.start({
        ...startOptions(run.project, false),
        mcpServers: [
          probeServer(run.probe),
          agentBusMcpServer('claude', OWN_TOKEN, MCP_BRIDGE_ENTRY, broker.port, WORKER),
        ],
        secrets: CANARIES,
      });
      await waitFor(() => probeStarts(run.probe).length > 0 && broker.hits.own > 0, 30_000);
      const helper = recorder.procs[0]?.pid ?? -1;
      run.tree = treeOf(await processes(), helper);
      ({ code: run.exitCode } = await worker.close());
      run.alive = await stillAlive(run.tree, [run.probe, run.project, MCP_BRIDGE_ENTRY]);
    } finally {
      await worker.close();
      await new Promise((resolve) => broker.server.close(resolve));
    }
  });

  it('env and argv carry no broker secrets: the plain probe sees none, and the hook skip', () => {
    const starts = probeStarts(run.probe);
    expect(starts.length).toBeGreaterThan(0);
    for (const start of starts) {
      expect(start.canaryNames).toEqual([]);
      expect(start.envNames.filter((n) => /^agent_bus_token_/i.test(n))).toEqual([]);
      const canaryNames = Object.keys(CANARY).map((n) => n.toLowerCase());
      expect(start.envNames.filter((n) => canaryNames.includes(n.toLowerCase()))).toEqual([]);
      expect(start.envNames).toContain('AGENT_BUS_WORKER_HOOK_SKIP');
    }
    // Names beyond the worker env reached the probe from Claude Code or a managed
    // policy; recorded by name only (`docs/phase-5.md`).
    const expected = new Set(run.envNames.map((n) => n.toLowerCase()));
    run.added = (starts[0]?.envNames ?? []).filter((n) => !expected.has(n.toLowerCase())).sort();
  });

  it('the bus token reaches only the agent-bus server', () => {
    // The real bridge read AGENT_BUS_TOKEN_CLAUDE from its env and sent it as its bearer.
    expect(run.hits.own).toBeGreaterThan(0);
    expect(run.hits.other).toBe(0);
    // No command line in the tree (helper, adapter, claude.exe, probe, bridge) holds a canary.
    expect(run.tree.some((p) => p.Name.toLowerCase() === 'claude.exe')).toBe(true);
    expect(run.tree.some((p) => p.CommandLine?.includes(MCP_BRIDGE_ENTRY) === true)).toBe(true);
    expect(run.tree.some((p) => p.CommandLine?.includes(PROBE) === true)).toBe(true);
    const leaks = run.tree.filter((p) => CANARIES.some((c) => p.CommandLine?.includes(c) === true));
    expect(leaks.map((p) => p.Name)).toEqual([]);
    // Nothing the session wrote holds a canary.
    expect(filesHolding(run.config, CANARIES)).toEqual([]);
    expect(filesHolding(run.project, CANARIES)).toEqual([]);
  });

  it('teardown after close(): nothing in the tree is left', () => {
    expect(run.tree.length).toBeGreaterThanOrEqual(4);
    const probePids = probeStarts(run.probe).map((s) => s.pid);
    expect(probePids.every((pid) => run.tree.some((p) => p.ProcessId === pid))).toBe(true);
    expect(run.alive).toEqual([]);
    expect(run.exitCode).not.toBeUndefined();
  });
});

describe('cancel, load and kill mid-turn, real login', () => {
  it('cancel returns cancelled within 5 s', async () => {
    const worker = await createWorkerAdapter('claude', { spawn: spawnInJob });
    adapters.push(worker);
    await worker.start(startOptions(tempDir('project'), true));
    let cancelled: Promise<void> | undefined;
    let askedAt = 0;
    const result = await worker.prompt(
      brief(4, 'Write the whole numbers from 1 to 500, one per line, with no other text.'),
      (u) => {
        if (cancelled === undefined && u.kind === 'message') {
          askedAt = Date.now();
          cancelled = worker.cancel();
        }
      },
    );
    expect(cancelled).toBeDefined();
    await cancelled;
    expect(result.stopReason).toBe('cancelled');
    expect(Date.now() - askedAt).toBeLessThan(5_000);
  });

  it('load after clean exit recalls the last reply, with the mode forced and effort applied again', async () => {
    const project = tempDir('project');
    const command = await resolveWorkerCommand('claude');
    const env = workerEnv('claude', { extra: command.extraEnv });
    const first = new AcpWorkerAdapter({ profile: claudeProfile, command, env, spawn: spawnInJob });
    adapters.push(first);
    const { sessionId } = await first.start(startOptions(project, true));
    // Haiku won't repeat a "code word" from an earlier bus message, so the second
    // turn asks for its own last reply instead: only the loaded history has it.
    await first.prompt(brief(5, 'Reply with the single word tangerine.'));
    expect(await first.close()).toEqual({ code: 0 });

    const { profile, seen } = watched(claudeProfile);
    const second = new AcpWorkerAdapter({ profile, command, env, spawn: spawnInJob });
    adapters.push(second);
    // `start` confirms the model and effort from each answer's currentValue, or fails.
    await second.start({ ...startOptions(project, true), resumeSessionId: sessionId });
    expect(modeOf(seen.forced)).toBe('default');
    const answer = await second.prompt(
      brief(6, 'Repeat your previous reply exactly, with nothing else.'),
    );
    expect(answer.text.toLowerCase()).toContain('tangerine');
  });

  it('teardown after killTree() mid-turn: nothing in the tree is left', async () => {
    const recorder = recordingSpawn();
    const worker = await createWorkerAdapter('claude', { spawn: recorder.spawn });
    adapters.push(worker);
    const log = join(tempDir('probe'), 'probe.log');
    const project = tempDir('project');
    await worker.start({
      ...startOptions(project, true),
      mcpServers: [probeServer(log)],
    });
    expect(await waitFor(() => probeStarts(log).length > 0, 30_000)).toBe(true);
    const proc = recorder.procs[0];
    if (proc === undefined) throw new Error('no worker process recorded');
    // The snapshot comes first, so the kill lands on the first update, mid-turn.
    const tree = treeOf(await processes(), proc.pid);
    let killed: Promise<void> | undefined;
    const turn = worker.prompt(
      brief(7, 'Write the whole numbers from 1 to 500, one per line, with no other text.'),
      () => {
        killed ??= proc.killTree();
      },
    );
    await expect(turn).rejects.toThrow();
    await killed;
    expect(tree.some((p) => p.Name.toLowerCase() === 'claude.exe')).toBe(true);
    const probePids = probeStarts(log).map((s) => s.pid);
    expect(probePids.every((pid) => tree.some((p) => p.ProcessId === pid))).toBe(true);
    expect(await stillAlive(tree, [log, project])).toEqual([]);
  });
});
