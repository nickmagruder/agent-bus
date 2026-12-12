/**
 * A stdio MCP server for the live Claude worker checks (#175, Task 7). Run as
 * `process.execPath tests/fixtures/probe-mcp.ts <logFile> [canarySha256...]`.
 * It appends JSON lines to `logFile`: on start its PID, its environment's
 * names and the names whose value hashes to one of the canary SHA-256s; then
 * each method it receives. It never writes a value, so the log can't leak
 * one. It answers `initialize`, `tools/list` (no tools) and `ping`, so a
 * client sees a working server.
 */
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const [logFile, ...canaryHashes] = process.argv.slice(2);
if (logFile === undefined) process.exit(2);

const log = (entry: Record<string, unknown>): void =>
  appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, ...entry })}\n`);

const sha256 = (value: string): string => createHash('sha256').update(value).digest('hex');
const env = Object.entries(process.env);
log({
  event: 'start',
  envNames: env.map(([name]) => name),
  canaryNames: env
    .filter(([, value]) => value !== undefined && canaryHashes.includes(sha256(value)))
    .map(([name]) => name),
});

const reply = (id: unknown, body: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id, ...body })}\n`);
};

createInterface({ input: process.stdin }).on('line', (line) => {
  let message: { id?: unknown; method?: unknown; params?: { protocolVersion?: unknown } };
  try {
    message = JSON.parse(line) as typeof message;
  } catch {
    return log({ event: 'unparsable' });
  }
  const method = typeof message.method === 'string' ? message.method : undefined;
  log({ event: 'method', method: method ?? null });
  if (message.id === undefined || method === undefined) return; // a notification or a reply
  if (method === 'initialize') {
    return reply(message.id, {
      result: {
        protocolVersion: message.params?.protocolVersion ?? '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'probe-mcp', version: '1.0.0' },
      },
    });
  }
  if (method === 'tools/list') return reply(message.id, { result: { tools: [] } });
  if (method === 'ping') return reply(message.id, { result: {} });
  reply(message.id, { error: { code: -32601, message: 'Method not found' } });
});
