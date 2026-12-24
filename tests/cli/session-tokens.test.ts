import { mkdirSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readSessionTokens, TOKEN_READ } from '../../src/cli/session-tokens.ts';

// Every line here is made up by hand: never copy one from a real transcript.
let root: string;
let day: string;

beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'session-tokens-'));
  day = path.join(root, 'sessions', '2026', '11', '22');
  mkdirSync(day, { recursive: true });
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

function write(file: string, lines: readonly (object | string)[]): string {
  mkdirSync(path.dirname(file), { recursive: true });
  const text = lines.map((line) => (typeof line === 'string' ? line : JSON.stringify(line)));
  writeFileSync(file, `${text.join('\n')}\n`);
  return file;
}

const claudeFile = (lines: readonly (object | string)[], name = 'main.jsonl') =>
  write(path.join(root, name), lines);

function message(id: string, output: number, { model = 'claude-a', effort = 'high' } = {}) {
  const usage = {
    input_tokens: 10,
    output_tokens: output,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 20,
    output_tokens_details: { thinking_tokens: 3 },
  };
  return { type: 'assistant', effort, message: { id, model, usage } };
}

const claudeTotal = (output: number, messages = 1) => ({
  model: 'claude-a',
  effort: 'high',
  input: 10 * messages,
  output,
  cacheRead: 100 * messages,
  cacheWrite: 20 * messages,
  reasoning: 3 * messages,
});

const meta = (id: string, parent?: string) => ({
  type: 'session_meta',
  payload: { id, ...(parent ? { parent_thread_id: parent } : {}) },
});
const context = (model: string, effort: string | null = 'high') => ({
  type: 'turn_context',
  payload: { model, effort },
});
const reply = { type: 'response_item', payload: { type: 'message', role: 'assistant' } };

/** A running total of `input` (of which `cached`) and `output`, after a call that used `last`. */
function running(input: number, cached: number, output: number, last = [input, output], write = 0) {
  const total_token_usage = {
    input_tokens: input,
    cached_input_tokens: cached,
    cache_write_input_tokens: write,
    output_tokens: output,
    reasoning_output_tokens: 1,
  };
  const last_token_usage = { input_tokens: last[0], output_tokens: last[1] };
  return {
    type: 'event_msg',
    payload: { type: 'token_count', info: { total_token_usage, last_token_usage } },
  };
}

const codexFile = (name: string, lines: readonly (object | string)[], folder = day) =>
  write(path.join(folder, `rollout-${name}.jsonl`), lines);

const claude = (file: string, options: Partial<Parameters<typeof readSessionTokens>[2]> = {}) =>
  readSessionTokens('claude', file, { fresh: false, ...options });
const codex = (file: string) => readSessionTokens('codex', file, { fresh: false });

describe('Claude transcripts (#360)', () => {
  it('counts a Claude message once however many lines repeat it', () => {
    const file = claudeFile([message('m1', 5), message('m1', 5), message('m1', 9)]);
    expect(claude(file)).toEqual([claudeTotal(9)]);
  });

  it('adds Claude subagent files', () => {
    const file = claudeFile([message('m1', 5)]);
    write(path.join(root, 'main', 'subagents', 'agent-1.jsonl'), [message('s1', 7)]);
    write(path.join(root, 'main', 'subagents', 'agent-1.meta.json'), ['{}']);
    expect(claude(file)).toEqual([claudeTotal(12, 2)]);
  });

  it('adds Claude subagent files in nested folders', () => {
    const file = claudeFile([message('m1', 5)]);
    write(path.join(root, 'main', 'subagents', 'nested', 'b.jsonl'), [message('s1', 7)]);
    expect(claude(file)).toEqual([claudeTotal(12, 2)]);
  });

  it('splits totals by model and effort', () => {
    const file = claudeFile([
      message('m1', 5),
      message('m2', 6, { model: 'claude-b' }),
      message('m3', 7, { effort: 'low' }),
    ]);
    expect(claude(file)?.map((t) => [t.model, t.effort, t.output])).toEqual([
      ['claude-a', 'high', 5],
      ['claude-b', 'high', 6],
      ['claude-a', 'low', 7],
    ]);
  });

  it("skips the app's own messages, which used nothing", () => {
    const zero = { input_tokens: 0, output_tokens: 0, output_tokens_details: null };
    const own = { type: 'assistant', message: { id: 'x', model: '<synthetic>', usage: zero } };
    expect(claude(claudeFile([message('m1', 5), own]))).toEqual([claudeTotal(5)]);
  });

  it('is undefined when a count is missing or a name is not a plain one', () => {
    const usage = { input_tokens: 10, output_tokens: 1 };
    const partial = { type: 'assistant', message: { id: 'x', model: 'claude-a', usage } };
    expect(claude(claudeFile([message('m1', 5), partial]))).toBeUndefined();
    expect(claude(claudeFile([message('m1', 5, { model: 'My Model' })]))).toBeUndefined();
    expect(claude(claudeFile([message('m1', 5, { effort: 'very high' })]))).toBeUndefined();
  });

  it('returns only the seven fields', () => {
    const line = message('m1', 5);
    const extra = { ...line, prompt: 'SECRET', plan_type: 'SECRET', credits: 'SECRET' };
    const content = [{ type: 'text', text: 'SECRET' }];
    const file = claudeFile([{ ...extra, message: { ...line.message, content } }]);
    expect(claude(file)).toEqual([claudeTotal(5)]);
  });
});

describe('Codex transcripts (#360)', () => {
  it('gives Codex use to the model and effort in force', () => {
    const file = codexFile('a', [
      meta('a'),
      context('gpt-a'),
      running(100, 0, 10),
      running(150, 0, 15),
      context('gpt-b', null),
      running(400, 0, 40),
    ]);
    expect(codex(file)).toMatchObject([
      { model: 'gpt-a', effort: 'high', input: 150, output: 15, reasoning: 1 },
      { model: 'gpt-b', effort: null, input: 250, output: 25, reasoning: 0 },
    ]);
  });

  it('input leaves out cached input on both platforms', () => {
    const file = codexFile('a', [meta('a'), context('gpt-a'), running(100, 60, 10)]);
    expect(codex(file)).toMatchObject([{ input: 40, cacheRead: 60 }]);
    expect(claude(claudeFile([message('m1', 5)]))).toMatchObject([{ input: 10, cacheRead: 100 }]);
  });

  it('adds subagent files that name this session, and their own subagents', () => {
    const use = [context('gpt-a'), running(100, 0, 10)];
    const file = codexFile('a', [meta('a'), ...use]);
    codexFile('b', [meta('b', 'a'), ...use]);
    codexFile('c', [meta('c', 'b'), ...use], path.join(root, 'sessions', '2026', '12', '01'));
    codexFile('d', [meta('d', 'another'), ...use]);
    expect(codex(file)).toMatchObject([{ input: 300, output: 30 }]);
  });

  it("is undefined when a subagent's own use can't be told apart", () => {
    const file = codexFile('a', [meta('a'), context('gpt-a'), running(100, 0, 10)]);
    codexFile('b', [meta('b', 'a'), context('gpt-a'), running(900, 0, 90, [50, 5])]);
    expect(codex(file)).toBeUndefined();
  });

  it("is undefined when another file can't be ruled out as a subagent", () => {
    const file = codexFile('a', [meta('a'), context('gpt-a'), running(100, 0, 10)]);
    codexFile('b', ['{"type":"session_m']);
    expect(codex(file)).toBeUndefined();
  });

  it('is undefined while the last reply has no count yet', () => {
    const lines = [meta('a'), context('gpt-a'), running(100, 0, 10)];
    expect(codex(codexFile('a', [...lines, reply]))).toBeUndefined();
    const output = { type: 'response_item', payload: { type: 'function_call_output' } };
    const prompt = { type: 'response_item', payload: { type: 'message', role: 'user' } };
    expect(codex(codexFile('a', [...lines, output, prompt]))).toHaveLength(1);
  });

  it('is undefined for cache writes, a total that fell, or use before any model', () => {
    const start = [meta('a'), context('gpt-a')];
    const written = running(100, 0, 10, [100, 10], 5);
    expect(codex(codexFile('a', [...start, written]))).toBeUndefined();
    const fell = [running(100, 0, 10), running(50, 0, 5)];
    expect(codex(codexFile('a', [...start, ...fell]))).toBeUndefined();
    expect(codex(codexFile('a', [meta('a'), running(100, 0, 10)]))).toBeUndefined();
  });

  it('is undefined for a file outside the dated folders, where subagents would be missed', () => {
    const lines = [meta('a'), context('gpt-a'), running(100, 0, 10)];
    expect(codex(codexFile('a', lines, path.join(root, 'archived')))).toBeUndefined();
  });
});

describe('reading limits (#360)', () => {
  it('skips a half-written last line', () => {
    const half = JSON.stringify(message('m2', 9)).slice(0, -5);
    expect(claude(claudeFile([message('m1', 5), half]))).toEqual([claudeTotal(5)]);
    expect(claude(claudeFile([message('m1', 5), half, message('m3', 5)]))).toBeUndefined();
  });

  it('a missing file is [] only when fresh', () => {
    const missing = path.join(root, 'none.jsonl');
    expect(claude(missing, { fresh: true })).toEqual([]);
    expect(claude(missing)).toBeUndefined();
  });

  it('a file with no use in it is []', () => {
    expect(claude(claudeFile([{ type: 'user' }]))).toEqual([]);
    expect(codex(codexFile('a', [meta('a')]))).toEqual([]);
  });

  it('counts a line split between two reads', () => {
    const padding = { type: 'user', text: 'é'.repeat(700_000) };
    const file = claudeFile([padding, message('m1', 5), padding, message('m2', 6)]);
    expect(claude(file)).toEqual([claudeTotal(11, 2)]);
  });

  it('stops after 500 ms', () => {
    const file = claudeFile([message('m1', 5)]);
    let time = 0;
    expect(claude(file, { now: () => time })).toHaveLength(1);
    expect(claude(file, { now: () => (time += TOKEN_READ.maxMs + 1) })).toBeUndefined();
  });

  it('is undefined for a file over 64 MB, over 8 entries, a non-.jsonl path, a folder, or another platform', () => {
    const file = claudeFile([message('m1', 5)]);
    expect(readSessionTokens('copilot', file, { fresh: true })).toBeUndefined();
    expect(claude(claudeFile([message('m1', 5)], 'main.txt'))).toBeUndefined();
    mkdirSync(path.join(root, 'folder.jsonl'));
    expect(claude(path.join(root, 'folder.jsonl'))).toBeUndefined();
    const models = Array.from({ length: 9 }, (_, i) => message(`m${i}`, 5, { model: `m${i}` }));
    expect(claude(claudeFile(models.slice(1)))).toHaveLength(8);
    expect(claude(claudeFile(models))).toBeUndefined();
    truncateSync(file, TOKEN_READ.maxBytes + 1);
    expect(claude(file)).toBeUndefined();
  });
});
