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
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { resolveWorkerCommand } from '../../src/broker/exe-resolve.ts';
import { AcpWorkerAdapter, createWorkerAdapter } from '../../src/broker/workers/acp-adapter.ts';
import {
  ACP_MODE_UPDATE_KINDS,
  CLAUDE_SESSION_META,
  claudeProfile,
} from '../../src/broker/workers/claude-profile.ts';
import type { RpcConnection } from '../../src/broker/workers/jsonrpc.ts';
import { spawnInJob } from '../../src/broker/workers/spawn.ts';
import {
  AGENT_BUS_MCP_NAME,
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
