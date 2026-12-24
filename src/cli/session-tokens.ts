import { spawn } from 'node:child_process';
import { closeSync, openSync, readdirSync, readSync, statSync } from 'node:fs';
import path from 'node:path';
import { json } from 'node:stream/consumers';
import { StringDecoder } from 'node:string_decoder';
import type { Platform } from '../shared/platform.ts';
import { MODEL_NAME, type TokenTotals } from '../shared/task-usage.ts';
import { isRecord, type Payload } from './hook-dialect.ts';

/**
 * Counts a session's tokens from the app's own transcript (#360): numbers,
 * model and effort only. What each app's file holds, and which cases stay
 * unknown, is in docs/task-usage.md.
 */

export const TOKEN_READ = { maxBytes: 64 * 1024 * 1024, maxMs: 500, maxEntries: 8 } as const;

const CHUNK_BYTES = 256 * 1024;
/** Enough for a Codex rollout's first line, which names its session and parent. */
const HEAD_BYTES = 64 * 1024;

type Counts = Omit<TokenTotals, 'model' | 'effort'>;
interface Use extends Counts {
  model: unknown;
  effort: unknown;
}
type CheckTime = () => void;

/** Thrown for anything that can't be counted for certain; never leaves this file. */
class UnknownCount extends Error {}

export interface TokenSource {
  platform: Platform;
  transcriptPath: string;
  /** The session has only just begun, so a missing file means nothing used. */
  fresh: boolean;
}

/**
 * `readSessionTokens` in a process of its own (this file, run directly), left
 * behind at the deadline: no clock check can interrupt a file operation that
 * hangs, and the hook has more important things to send. The path goes over
 * stdin, since other programs can see a command line.
 */
export function readInTime(
  source: TokenSource,
  { script = import.meta.filename, maxMs = TOKEN_READ.maxMs as number } = {},
): Promise<TokenTotals[] | undefined> {
  return new Promise<TokenTotals[] | undefined>((resolve) => {
    const child = spawn(process.execPath, [script], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let output = '';
    const finish = (tokens?: TokenTotals[]) => {
      clearTimeout(timer);
      child.kill();
      // It may be too stuck to end at once: nothing here waits for it.
      child.unref();
      child.stdin.destroy();
      child.stdout.destroy();
      resolve(tokens);
    };
    const timer = setTimeout(finish, maxMs);
    child.on('error', () => finish());
    child.stdin.on('error', () => finish());
    child.stdout.setEncoding('utf8').on('data', (text: string) => (output += text));
    child.on('close', (code) => {
      // After the deadline the output may be cut short, and nobody is waiting for it.
      if (child.killed || code !== 0 || !output) return finish();
      try {
        finish(JSON.parse(output) as TokenTotals[]);
      } catch {
        finish();
      }
    });
    child.stdin.end(JSON.stringify(source));
  }).catch(() => undefined);
}

/** The session's running totals per model and effort, or `undefined` when they can't be known. */
export function readSessionTokens(
  platform: Platform,
  transcriptPath: string,
  options: { fresh: boolean; now?: () => number },
): TokenTotals[] | undefined {
  if (platform !== 'claude' && platform !== 'codex') return undefined;
  if (path.extname(transcriptPath) !== '.jsonl') return undefined;
  const now = options.now ?? (() => performance.now());
  const startedAt = now();
  const checkTime = () => {
    if (now() - startedAt > TOKEN_READ.maxMs) throw new UnknownCount();
  };
  try {
    if (!statSync(transcriptPath, { throwIfNoEntry: false })) {
      return options.fresh ? [] : undefined;
    }
    const read = platform === 'claude' ? claudeUses : codexUses;
    return addUp(read(transcriptPath, checkTime));
  } catch {
    // Unreadable counts as unknown too: a hook must never fail over its tokens.
    return undefined;
  }
}

function addUp(uses: Iterable<Use>): TokenTotals[] {
  const totals = new Map<string, TokenTotals>();
  for (const { model, effort, ...counts } of uses) {
    if (Object.values(counts).every((value) => value === 0)) continue;
    const names = { model: name(model), effort: effort == null ? null : name(effort) };
    const key = `${names.model} ${names.effort ?? ''}`;
    const sum = totals.get(key);
    if (!sum) totals.set(key, { ...names, ...counts });
    else for (const field of Object.keys(counts) as (keyof Counts)[]) sum[field] += counts[field];
  }
  if (totals.size > TOKEN_READ.maxEntries) throw new UnknownCount();
  return [...totals.values()];
}

/** A message is written once per content block, each time with its use so far: the last line wins. */
function claudeUses(main: string, checkTime: CheckTime): Iterable<Use> {
  const folder = path.join(main.slice(0, -'.jsonl'.length), 'subagents');
  const subagents = statSync(folder, { throwIfNoEntry: false }) ? jsonlFiles(folder) : [];
  const messages = new Map<string, Use>();
  for (const { file, size } of sized([main, ...subagents], checkTime)) {
    for (const line of records(file, size, ['"usage"'], checkTime)) {
      const message = line.type === 'assistant' ? line.message : undefined;
      if (!isRecord(message) || !isRecord(message.usage)) continue;
      const { usage } = message;
      // The app's own notices (`<synthetic>`) say 0 and leave the other counts out.
      if (message.model === '<synthetic>' && !usage.input_tokens && !usage.output_tokens) continue;
      if (typeof message.id !== 'string') throw new UnknownCount();
      const details = usage.output_tokens_details;
      messages.set(message.id, {
        model: message.model,
        effort: line.effort,
        input: count(usage.input_tokens),
        output: count(usage.output_tokens),
        cacheRead: count(usage.cache_read_input_tokens),
        cacheWrite: count(usage.cache_creation_input_tokens),
        reasoning: count(isRecord(details) ? details.thinking_tokens : undefined),
      });
    }
  }
  return messages.values();
}

function* codexUses(main: string, checkTime: CheckTime): Generator<Use> {
  for (const { file, size } of sized([main, ...codexSubagents(main, checkTime)], checkTime)) {
    yield* rolloutUses(file, size, checkTime);
  }
}

/** One rollout holds a running total, given here as the steps between its counts. */
function* rolloutUses(file: string, size: number, checkTime: CheckTime): Generator<Use> {
  let context: Payload = {};
  let before: Counts | undefined;
  let uncounted = false;
  const wanted = ['"token_count"', '"turn_context"', '"response_item"'];
  for (const { type, payload } of records(file, size, wanted, checkTime)) {
    if (!isRecord(payload)) continue;
    if (type === 'turn_context') context = payload;
    if (type === 'response_item' && isModelOutput(payload)) uncounted = true;
    if (type !== 'event_msg' || payload.type !== 'token_count' || !isRecord(payload.info)) continue;
    const { total_token_usage: total, last_token_usage: last } = payload.info;
    if (!isRecord(total)) throw new UnknownCount();
    const after = codexCounts(total);
    // A file that starts from another's total would count that use twice.
    const ownStart =
      isRecord(last) &&
      last.input_tokens === total.input_tokens &&
      last.output_tokens === total.output_tokens;
    if (!before && !ownStart) throw new UnknownCount();
    yield { model: context.model, effort: context.effort, ...step(before, after) };
    before = after;
    uncounted = false;
  }
  if (uncounted) throw new UnknownCount();
}

function isModelOutput(item: Payload): boolean {
  if (item.type === 'message') return item.role === 'assistant';
  return typeof item.type !== 'string' || !item.type.endsWith('_output');
}

function codexCounts(total: Payload): Counts {
  const cacheRead = count(total.cached_input_tokens);
  // No file seen has cache writes, so whether `input_tokens` includes them isn't known.
  if (count(total.cache_write_input_tokens ?? 0) > 0) throw new UnknownCount();
  return {
    input: count(count(total.input_tokens) - cacheRead),
    output: count(total.output_tokens),
    cacheRead,
    cacheWrite: 0,
    reasoning: count(total.reasoning_output_tokens),
  };
}

function step(before: Counts | undefined, after: Counts): Counts {
  if (!before) return after;
  const change = { ...after };
  for (const field of Object.keys(change) as (keyof Counts)[]) {
    change[field] = count(after[field] - before[field]);
  }
  return change;
}

/**
 * A Codex subagent has its own rollout, naming its parent on the first line,
 * in the folder for the day it started (`sessions/YYYY/MM/DD`): the parent's
 * day or a later one.
 */
function codexSubagents(main: string, checkTime: CheckTime): string[] {
  const id = rolloutIds(main)?.id;
  const dayFolder = path.dirname(path.resolve(main));
  const [, sessions, day] = /^(.+)[\\/](\d{4}[\\/]\d{2}[\\/]\d{2})$/.exec(dayFolder) ?? [];
  if (typeof id !== 'string' || !sessions || !day) throw new UnknownCount();
  const children = new Map<unknown, { id: unknown; file: string }[]>();
  for (const folder of dayFolders(sessions, day)) {
    for (const file of jsonlFiles(folder)) {
      checkTime();
      const ids = rolloutIds(file);
      if (!ids) throw new UnknownCount();
      if (typeof ids.parent !== 'string') continue;
      children.set(ids.parent, [...(children.get(ids.parent) ?? []), { id: ids.id, file }]);
    }
  }
  const found: string[] = [];
  const parents: unknown[] = [id];
  for (const parent of parents) {
    for (const child of children.get(parent) ?? []) {
      found.push(child.file);
      parents.push(child.id);
    }
    children.delete(parent);
  }
  return found;
}

function dayFolders(sessions: string, from: string): string[] {
  const inside = (folder: string) =>
    readdirSync(path.join(sessions, folder), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && /^\d+$/.test(entry.name))
      .map((entry) => path.join(folder, entry.name));
  const first = path.normalize(from);
  return inside('')
    .filter((year) => year >= first.slice(0, 4))
    .flatMap(inside)
    .filter((month) => month >= first.slice(0, 7))
    .flatMap(inside)
    .filter((day) => day >= first)
    .map((day) => path.join(sessions, day));
}

function rolloutIds(file: string): { id: unknown; parent: unknown } | undefined {
  const head = Buffer.alloc(HEAD_BYTES);
  const descriptor = openSync(file, 'r');
  try {
    const text = head.toString('utf8', 0, readSync(descriptor, head, 0, HEAD_BYTES, 0));
    const line = parse(text.split('\n', 1)[0] ?? '');
    if (line?.type !== 'session_meta' || !isRecord(line.payload)) return undefined;
    return { id: line.payload.id, parent: line.payload.parent_thread_id };
  } finally {
    closeSync(descriptor);
  }
}

function jsonlFiles(folder: string): string[] {
  return readdirSync(folder, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.jsonl'))
    .map((file) => path.join(folder, file));
}

/** Each file with its size now, refused before any is read when they add up to too much. */
function sized(files: readonly string[], checkTime: CheckTime): { file: string; size: number }[] {
  const all = files.map((file) => {
    checkTime();
    const stats = statSync(file);
    if (!stats.isFile()) throw new UnknownCount();
    return { file, size: stats.size };
  });
  if (all.reduce((sum, { size }) => sum + size, 0) > TOKEN_READ.maxBytes) throw new UnknownCount();
  return all;
}

/** The lines holding one of `wanted`, parsed. The app may still be writing the last one. */
function* records(
  file: string,
  size: number,
  wanted: readonly string[],
  checkTime: CheckTime,
): Generator<Payload> {
  let broken = false;
  for (const line of lines(file, size, checkTime)) {
    if (!line.trim()) continue;
    if (broken) throw new UnknownCount();
    if (!wanted.some((word) => line.includes(word))) continue;
    const record = parse(line);
    if (record) yield record;
    else broken = true;
  }
}

function* lines(file: string, size: number, checkTime: CheckTime): Generator<string> {
  const chunk = Buffer.alloc(Math.min(size, CHUNK_BYTES));
  const decoder = new StringDecoder('utf8');
  const descriptor = openSync(file, 'r');
  try {
    let rest = '';
    for (let position = 0; position < size;) {
      checkTime();
      const length = Math.min(chunk.length, size - position);
      const bytes = readSync(descriptor, chunk, 0, length, position);
      if (bytes === 0) break;
      position += bytes;
      const parts = (rest + decoder.write(chunk.subarray(0, bytes))).split('\n');
      rest = parts.pop() ?? '';
      yield* parts;
    }
    yield rest;
  } finally {
    closeSync(descriptor);
  }
}

function parse(line: string): Payload | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function count(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new UnknownCount();
  return value as number;
}

function name(value: unknown): string {
  if (typeof value !== 'string' || !MODEL_NAME.test(value)) throw new UnknownCount();
  return value;
}

if (import.meta.main) {
  const source = (await json(process.stdin)) as TokenSource;
  const tokens = readSessionTokens(source.platform, source.transcriptPath, source);
  if (tokens) process.stdout.write(JSON.stringify(tokens));
}
