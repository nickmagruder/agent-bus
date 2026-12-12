/**
 * A fake ACP worker for the JSON-RPC and adapter tests (#175). Run as
 * `process.execPath tests/fixtures/fake-acp-server.ts <scenario> [logFile]`;
 * every line it receives is appended to `logFile` before it answers. Later
 * tasks add scenarios here.
 */
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { RPC_LIMITS } from '../../src/broker/workers/jsonrpc.ts';

type Message = { id?: string | number; method?: string; params?: unknown } & Record<
  string,
  unknown
>;

const [scenario, logFile] = process.argv.slice(2);

const send = (message: object): void => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
};

/** A valid JSON-RPC line of exactly `size` bytes, `\n` not counted. */
const lineOfSize = (size: number): string => {
  const head = '{"jsonrpc":"2.0","method":"';
  return `${head}${'a'.repeat(size - head.length - 2)}"}`;
};

/** Requests this server sent to the client, by id: the client request to answer. */
const relayed = new Map<string, Message>();

/** `echo`: answers like a well-behaved worker, with a few test-only methods. */
function echo(m: Message): void {
  if (m.method === undefined) {
    // The client's answer to a request this server sent: pass it back.
    const asked = relayed.get(String(m.id));
    if (asked) send({ id: asked.id, result: { answer: m } });
    return;
  }
  if (m.id === undefined) return;
  switch (m.method) {
    case 'initialize':
      return send({ id: m.id, result: { protocolVersion: 1 } });
    case 'echo':
      return send({ id: m.id, result: m.params });
    case 'fail':
      return send({
        id: m.id,
        error: { code: -32000, message: `boom ${'x'.repeat(500)}`, data: { leak: 'DATA-LEAK' } },
      });
    case 'notify-me':
      send({ method: 'session/update', params: m.params });
      return send({ id: m.id, result: null });
    case 'ask':
      relayed.set(`srv-${m.id}`, m);
      return send({ id: `srv-${m.id}`, method: 'session/request_permission', params: m.params });
    case 'slow':
      setTimeout(() => send({ id: m.id, result: 'late' }), Number(m.params));
      return;
    default:
      return send({ id: m.id, error: { code: -32601, message: 'Method not found' } });
  }
}

/** The Claude start-lockdown scenarios (Task 6a): their sessions have a mode. */
const CLAUDE_SCENARIOS = new Set([
  'start-auto',
  'set-mode-missing-config',
  'set-mode-no-current',
  'set-mode-stays-auto',
  'offers-bypass',
  'grouped-options',
]);
const claude = CLAUDE_SCENARIOS.has(scenario ?? '');

/** The adapter scenarios (Tasks 5 and 6): stderr the adapter must never repeat. */
const ADAPTER_SCENARIOS = new Set([
  ...CLAUDE_SCENARIOS,
  'happy',
  'wrong-session',
  'protocol-2',
  'no-load',
  'dump-env-argv',
  'permission',
  'permission-no-reject',
  'fs-request',
  'slow-cancel',
  'idle',
  'crash-mid-turn',
]);
if (ADAPTER_SCENARIOS.has(scenario ?? '')) process.stderr.write('STDERR-LEAK from the worker\n');

const MODES = ['default', 'acceptEdits', 'plan', 'auto'];
const CHOICES: Record<string, string[]> = {
  model: ['opus', 'sonnet'],
  effort: ['low', 'high'],
  // Only the Claude scenarios have a mode; the Task 5 ones refuse it as before.
  ...(claude ? { mode: MODES } : {}),
};
const current: Record<string, string> = {
  model: 'opus',
  effort: 'low',
  mode: ['start-auto', 'set-mode-stays-auto'].includes(scenario ?? '') ? 'auto' : 'default',
};
/** Whether the mode was set: `set-mode-no-current` then drops its `currentValue`. */
let modeSet = false;
/** The mode option's values: `grouped-options` nests them, `bypassPermissions` among them. */
const modeValues = (): object[] => {
  const value = (v: string): object => ({ value: v, name: `WORKER-TEXT ${v}` });
  if (scenario !== 'grouped-options') return MODES.map(value);
  return [
    { group: 'safe', name: 'Safe', options: ['default', 'plan'].map(value) },
    { group: 'risky', name: 'Risky', options: ['bypassPermissions'].map(value) },
  ];
};
const configOptions = (): object[] => [
  { id: 'model', category: 'model', type: 'select', currentValue: current.model },
  { id: 'effort', category: 'thought_level', type: 'select', currentValue: current.effort },
  ...(claude
    ? [
        {
          id: 'mode',
          category: 'mode',
          type: 'select',
          ...(modeSet && scenario === 'set-mode-no-current' ? {} : { currentValue: current.mode }),
          options: modeValues(),
        },
      ]
    : []),
];
/** The session's `modes` (ACP `SessionModeState`); `offers-bypass` lists `bypassPermissions`. */
const modes = (): object => {
  if (!claude) return {};
  const ids = scenario === 'offers-bypass' ? [...MODES, 'bypassPermissions'] : MODES;
  return {
    modes: { currentModeId: current.mode, availableModes: ids.map((id) => ({ id, name: id })) },
  };
};

let session = 'sess-1';
/** The running `session/prompt`'s id, and how many of this server's requests await answers. */
let turnId: Message['id'];
let waiting = 0;
/** `idle` answers a cancel only after this many ms. */
let cancelDelay = 0;
let asked = 0;

const update = (u: object): void => {
  send({ method: 'session/update', params: { sessionId: session, update: u } });
};
const endTurn = (stopReason = 'end_turn'): void => {
  if (turnId === undefined) return;
  send({ id: turnId, result: { stopReason } });
  turnId = undefined;
};
/** A request to the client; its answer reaches the log, and the last one ends the turn. */
const ask = (method: string, params: unknown): void => {
  waiting++;
  send({ id: `srv-${++asked}`, method, params });
};
const option = (optionId: string, kind: string): object => ({
  optionId,
  name: `WORKER-TEXT ${kind}`,
  kind,
});
const toolCall = { toolCallId: 't1', title: 'Edit a file' };

/** The prompt part of each adapter scenario. */
function turn(m: Message): void {
  turnId = m.id;
  const text = JSON.stringify(m.params);
  if (text.includes('SLOW-CANCEL-ANSWER')) cancelDelay = 400;
  switch (scenario) {
    case 'permission':
      return ask('session/request_permission', {
        sessionId: text.includes('WRONG-SESSION') ? 'someone-else' : session,
        toolCall,
        options: [
          option('allow', 'allow_once'),
          option('always', 'allow_always'),
          option('reject', 'reject_once'),
          option('never', 'reject_always'),
        ],
      });
    case 'permission-no-reject':
      ask('session/request_permission', {
        sessionId: session,
        toolCall,
        options: [
          option('allow', 'allow_once'),
          option('always', 'allow_always'),
          option('never', 'reject_always'),
        ],
      });
      // A reject_once that shares its id with an allow option.
      ask('session/request_permission', {
        sessionId: session,
        toolCall,
        options: [option('same', 'allow_once'), option('same', 'reject_once')],
      });
      return ask('session/request_permission', { sessionId: session, options: 'not a list' });
    case 'fs-request':
      ask('fs/read_text_file', { sessionId: session, path: '/etc/hosts' });
      return ask('terminal/create', { sessionId: session, command: 'whoami' });
    case 'slow-cancel':
    case 'idle':
      return;
    case 'crash-mid-turn':
      update({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: 'WORKER-TEXT' },
      });
      return void process.stderr.write('job-spawn: WORKER-TEXT\n', () => process.exit(73));
  }
  if (text.includes('FAIL-REPLY')) {
    turnId = undefined;
    return send({ id: m.id, error: { code: -32000, message: 'WORKER-TEXT failed' } });
  }
  const chunk = (t: string): void =>
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: t } });
  chunk(text.includes('BIG-REPLY') ? 'x'.repeat(25_000) : 'Hello ');
  update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read a file', status: 'pending' });
  update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' });
  update({ sessionUpdate: 'usage_update', used: 10, size: 100 });
  update({ sessionUpdate: 'some_future_update', text: 'WORKER-TEXT' });
  chunk('world');
  endTurn();
}

/** `happy` and its variants. */
function adapter(m: Message): void {
  if (m.method === undefined) {
    // The client's answer to a request this server sent.
    if (--waiting === 0) endTurn();
    return;
  }
  if (m.method === 'session/cancel') {
    if (scenario !== 'slow-cancel') setTimeout(() => endTurn('cancelled'), cancelDelay);
    return;
  }
  if (m.id === undefined) return;
  const params = (m.params ?? {}) as Record<string, unknown>;
  switch (m.method) {
    case 'initialize':
      if (scenario === 'wrong-session') {
        send({ method: 'session/update', params: { sessionId: 'someone-else', update: {} } });
      }
      if (scenario === 'dump-env-argv' && logFile) {
        appendFileSync(logFile, `${JSON.stringify({ env: process.env, argv: process.argv })}\n`);
      }
      return send({
        id: m.id,
        result: {
          protocolVersion: scenario === 'protocol-2' ? 2 : 1,
          agentCapabilities: { loadSession: scenario !== 'no-load' },
          agentInfo: { name: 'WORKER-TEXT fake' },
        },
      });
    case 'session/new':
      return send({
        id: m.id,
        result: { sessionId: 'sess-1', configOptions: configOptions(), ...modes() },
      });
    case 'session/load': {
      // History replay first, as a real agent does, then the answer.
      session = String(params.sessionId);
      update({ sessionUpdate: 'current_mode_update', currentModeId: 'auto' });
      return send({ id: m.id, result: { configOptions: configOptions(), ...modes() } });
    }
    case 'session/set_config_option': {
      const { configId, value } = params as { configId: string; value: string };
      if (!CHOICES[configId]?.includes(value)) {
        return send({ id: m.id, error: { code: -32602, message: 'WORKER-TEXT bad value' } });
      }
      if (configId === 'mode') {
        if (scenario === 'set-mode-missing-config') return send({ id: m.id, result: {} });
        modeSet = true;
      }
      const stays = configId === 'mode' && scenario === 'set-mode-stays-auto';
      current[configId] = stays ? 'auto' : value;
      return send({ id: m.id, result: { configOptions: configOptions() } });
    }
    case 'session/prompt':
      return turn(m);
    default:
      return send({ id: m.id, error: { code: -32601, message: 'WORKER-TEXT unknown' } });
  }
}

/** Writes valid lines past `RPC_LIMITS.maxOutputBytes`, waiting for the pipe. */
function flood(): void {
  const line = `${lineOfSize(64 * 1024)}\n`;
  let written = 0;
  const more = (): void => {
    while (written <= RPC_LIMITS.maxOutputBytes) {
      written += line.length;
      if (!process.stdout.write(line)) return void process.stdout.once('drain', more);
    }
  };
  more();
}

function onMessage(m: Message): void {
  if (ADAPTER_SCENARIOS.has(scenario ?? '')) return adapter(m);
  switch (scenario) {
    case 'echo':
      return echo(m);
    case 'garbage':
      return void process.stdout.write('not json\n');
    case 'long-line':
      return void process.stdout.write(`${lineOfSize(RPC_LIMITS.maxLineBytes + 1)}\n`);
    case 'flood':
      return flood();
    case 'stray-response':
      return send({ id: 999, result: {} });
    case 'exit-early':
      return process.exit(3);
    case 'big-line-ok':
      return send({ id: m.id, result: { text: 'b'.repeat(5_000_000) } });
    case 'silent':
      return;
    default:
      throw new Error(`unknown scenario ${scenario}`);
  }
}

// `slow-cancel` outlives its stdin, so only a kill ends it.
if (scenario === 'slow-cancel') setInterval(() => undefined, 60_000);
// Writes to a closed stdin pipe end the process quietly.
process.stdout.on('error', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', (line) => {
  if (logFile) appendFileSync(logFile, `${line}\n`);
  onMessage(JSON.parse(line) as Message);
});
