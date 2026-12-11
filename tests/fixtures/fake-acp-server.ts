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

/** The adapter scenarios (Task 5): stderr the adapter must never repeat. */
const ADAPTER_SCENARIOS = new Set([
  'happy',
  'wrong-session',
  'protocol-2',
  'no-load',
  'dump-env-argv',
]);
if (ADAPTER_SCENARIOS.has(scenario ?? '')) process.stderr.write('STDERR-LEAK from the worker\n');

const CHOICES: Record<string, string[]> = { model: ['opus', 'sonnet'], effort: ['low', 'high'] };
const current: Record<string, string> = { model: 'opus', effort: 'low' };
const configOptions = (): object[] => [
  { id: 'model', category: 'model', type: 'select', currentValue: current.model },
  { id: 'effort', category: 'thought_level', type: 'select', currentValue: current.effort },
];

/** `happy` and its variants, up to the session (the prompt part is 5c's). */
function adapter(m: Message): void {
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
      return send({ id: m.id, result: { sessionId: 'sess-1', configOptions: configOptions() } });
    case 'session/load': {
      // History replay first, as a real agent does, then the answer.
      const update = { sessionUpdate: 'current_mode_update', currentModeId: 'auto' };
      send({ method: 'session/update', params: { sessionId: params.sessionId, update } });
      return send({ id: m.id, result: { configOptions: configOptions() } });
    }
    case 'session/set_config_option': {
      const { configId, value } = params as { configId: string; value: string };
      if (!CHOICES[configId]?.includes(value)) {
        return send({ id: m.id, error: { code: -32602, message: 'WORKER-TEXT bad value' } });
      }
      current[configId] = value;
      return send({ id: m.id, result: { configOptions: configOptions() } });
    }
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

// Writes to a closed stdin pipe end the process quietly.
process.stdout.on('error', () => process.exit(0));
createInterface({ input: process.stdin }).on('line', (line) => {
  if (logFile) appendFileSync(logFile, `${line}\n`);
  onMessage(JSON.parse(line) as Message);
});
