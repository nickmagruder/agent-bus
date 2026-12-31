import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { RunningHttpServer } from '../../src/broker/http.ts';
import { BusError, BusService, sessionContext } from '../../src/broker/service.ts';
import { MAX_OLD_SESSION_KEYS, Store } from '../../src/broker/store.ts';
import { runHook } from '../../src/cli/hook.ts';
import type { Platform } from '../../src/shared/platform.ts';
import {
  hashSessionKey,
  mintSessionKey,
  SESSION_KEY_PATTERN,
  sessionKeyMatches,
} from '../../src/shared/session-key.ts';
import { TOKENS } from './fakes.ts';
import { connectMcp, startMcpServer, textOf } from './mcp-harness.ts';

let store: Store;
let service: BusService;

beforeEach(() => {
  store = new Store(':memory:');
  service = new BusService(store, { kick: () => undefined });
});

afterEach(() => store.close());

function expectBusError(work: () => unknown, code: BusError['code']): void {
  try {
    work();
    expect.unreachable();
  } catch (error) {
    expect(error).toBeInstanceOf(BusError);
    expect((error as BusError).code).toBe(code);
  }
}

/** A new session from register, with its key. */
function registered(platform: Platform = 'codex'): { id: string; key: string } {
  const result = service.register({ platform, purpose: 'Keys', project: 'clankers' });
  if (!result.key) throw new Error('register gave no key');
  return { id: result.session.id, key: result.key };
}

/** The key a hook's context hands over. */
function keyFrom(context: string | undefined): string {
  const match = /Its secret key is (abk_[A-Za-z0-9_-]{43}):/.exec(context ?? '');
  if (!match?.[1]) throw new Error('no key in context');
  return match[1];
}

/** Every value in every table, as one string: where a leaked key would show. */
function everythingStored(): string {
  const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as {
    name: string;
  }[];
  return tables
    .map(({ name }) => JSON.stringify(store.db.prepare(`SELECT * FROM "${name}"`).all()))
    .join('\n');
}

function denials(): { reason: string; action: string; claimedSession?: string }[] {
  const rows = store.db
    .prepare("SELECT data FROM events WHERE kind = 'denied' ORDER BY id")
    .all() as { data: string }[];
  return rows.map(
    (row) => JSON.parse(row.data) as { reason: string; action: string; claimedSession?: string },
  );
}

describe('session keys', () => {
  it('mints 256-bit keys with a recognisable prefix, and matches only the same key', () => {
    const key = mintSessionKey();
    expect(key).toMatch(SESSION_KEY_PATTERN);
    expect(mintSessionKey()).not.toBe(key);
    const stored = hashSessionKey(key);
    expect(stored).toMatch(/^[0-9a-f]{64}$/);
    expect(stored).not.toContain(key.slice(4));
    expect(sessionKeyMatches(key, stored)).toBe(true);
    expect(sessionKeyMatches(mintSessionKey(), stored)).toBe(false);
    expect(sessionKeyMatches('', stored)).toBe(false);
    expect(sessionKeyMatches(key, 'not-hex')).toBe(false);
  });
});

describe('issuing keys', () => {
  it('register returns a key for a new session and stores only its hash', () => {
    const { id, key } = registered();
    expect(key).toMatch(SESSION_KEY_PATTERN);
    expect(store.sessionKeyHash(id)).toBe(hashSessionKey(key));
    expect(store.getSession(id)).not.toHaveProperty('keyHash');
    expect(everythingStored()).not.toContain(key);
  });

  it('SessionStart puts a key in the context; each new SessionStart replaces it', () => {
    const first = service.hook('claude', { event: 'SessionStart', appSessionId: 'app-1' });
    const firstKey = keyFrom(first.context);
    const session = store.getSession(first.session);
    if (!session) throw new Error('no session');
    expect(first.context).toBe(sessionContext(session, firstKey));
    service.requireKeyedSession('claude', first.session, firstKey, 'test');

    const resumed = service.hook('claude', {
      event: 'SessionStart',
      appSessionId: 'app-1',
      source: 'resume',
    });
    expect(resumed.session).toBe(first.session);
    const secondKey = keyFrom(resumed.context);
    expect(secondKey).not.toBe(firstKey);
    expectBusError(
      () => service.requireKeyedSession('claude', first.session, firstKey, 'test'),
      'bad_key',
    );
    service.requireKeyedSession('claude', first.session, secondKey, 'test');
  });

  it('UserPromptSubmit re-sends the ID with a new key only while the agent may lack it', () => {
    const start = service.hook('claude', { event: 'SessionStart', appSessionId: 'app-2' });
    const prompt = service.hook('claude', { event: 'UserPromptSubmit', appSessionId: 'app-2' });
    expect(prompt.action).toBe('context');
    const promptKey = keyFrom(prompt.context);
    expect(promptKey).not.toBe(keyFrom(start.context));
    // Using the ID proves the agent has it: later prompts stay quiet and keep the key.
    service.requireKeyedSession('claude', start.session, promptKey, 'test');
    const later = service.hook('claude', { event: 'UserPromptSubmit', appSessionId: 'app-2' });
    expect(later.context).toBeUndefined();
    service.requireKeyedSession('claude', start.session, promptKey, 'test');
  });

  it('keeps the usual resume delivery for an already classified Codex CLI session', () => {
    const appSessionId = 'cli-resume';
    service.hook('codex', { event: 'SessionStart', appSessionId, surface: 'cli' });
    const start = service.hook('codex', { event: 'SessionStart', source: 'resume', appSessionId });
    const key = keyFrom(start.context);
    service.markContextDelivered('codex', start.session, 'SessionStart', 20);
    const prompt = service.hook('codex', { event: 'UserPromptSubmit', appSessionId });
    expect(prompt.context === undefined).toBe(true);
    expect(service.requireKeyedSession('codex', start.session, key, 'test').surface).toBe('cli');
  });

  it('audits each key issued, without the key', () => {
    const { id, key } = registered();
    service.hook('codex', { event: 'SessionStart', appSessionId: 'app-3' });
    const rows = store.db
      .prepare("SELECT session_id, data FROM events WHERE kind = 'session.key_issued' ORDER BY id")
      .all() as { session_id: string; data: string }[];
    expect(rows.map((row) => JSON.parse(row.data) as unknown)).toEqual([
      { source: 'register' },
      { source: 'hook' },
    ]);
    expect(rows[0]?.session_id).toBe(id);
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(store.db.prepare('SELECT key_issued_at FROM sessions WHERE id = ?').get(id)).toEqual({
      key_issued_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/) as unknown,
    });
  });

  it('after slow re-sends, only the last key handed over works (review of #83)', () => {
    const start = service.hook('claude', { event: 'SessionStart', appSessionId: 'app-slow' });
    let last = keyFrom(start.context);
    const handed = [last];
    // Responses that were written slowly don't count as delivered, so each
    // prompt re-sends the ID with a new key, up to the slow-delivery cap.
    for (let i = 0; i < 3; i++) {
      service.markContextDelivered('claude', start.session, 'UserPromptSubmit', 5_000);
      const prompt = service.hook('claude', {
        event: 'UserPromptSubmit',
        appSessionId: 'app-slow',
      });
      if (!prompt.context) break;
      last = keyFrom(prompt.context);
      handed.push(last);
    }
    expect(handed.length).toBeGreaterThan(1);
    for (const old of handed.slice(0, -1)) {
      expectBusError(
        () => service.requireKeyedSession('claude', start.session, old, 'x'),
        'bad_key',
      );
    }
    service.requireKeyedSession('claude', start.session, last, 'x');
  });
});

/**
 * After a compaction the agent goes on with the key in its summary: the new one
 * may reach it late, or not at all when the hook gave up waiting (#492).
 */
describe('a key replaced at a compaction (#492)', () => {
  const appSessionId = 'app-compacted';
  const start = (source: string) =>
    service.hook('claude', { event: 'SessionStart', appSessionId, source });
  const prompt = () => service.hook('claude', { event: 'UserPromptSubmit', appSessionId });
  const use = (session: string, key: string) =>
    service.requireKeyedSession('claude', session, key, 'test');
  const refused = (session: string, key: string) =>
    expectBusError(() => use(session, key), 'bad_key');

  /** A session that has used its key; `session` and `key`. */
  function started() {
    const { session, context } = start('startup');
    const key = keyFrom(context);
    use(session, key);
    return { session, key };
  }

  it('works until the new key is used, then never again', () => {
    const { session, key } = started();
    const newKey = keyFrom(start('compact').context);
    use(session, key);
    use(session, key);
    expect(denials()).toEqual([]);
    use(session, newKey);
    refused(session, key);
    use(session, newKey);
  });

  it('works on when the new key never arrived, through later compactions', () => {
    const { session, key } = started();
    for (let i = 0; i < MAX_OLD_SESSION_KEYS + 3; i++) start('compact');
    use(session, key);
  });

  it('keeps the oldest key and the newest ones, and refuses those between', () => {
    const { session, key } = started();
    const issued = Array.from({ length: MAX_OLD_SESSION_KEYS + 3 }, () =>
      keyFrom(start('compact').context),
    );
    expect(store.oldSessionKeyHashes(session)).toHaveLength(MAX_OLD_SESSION_KEYS);
    // The last one issued is the current key; the oldest replaced one fills the other place.
    const kept = issued.slice(-MAX_OLD_SESSION_KEYS);
    const dropped = issued.slice(0, -MAX_OLD_SESSION_KEYS);
    expect(dropped).toHaveLength(3);
    for (const old of dropped) refused(session, old);
    for (const works of [key, ...kept]) use(session, works);
  });

  it('works on when the next prompt re-sends a key, until that one is used', () => {
    const { session, key } = started();
    const atCompaction = keyFrom(start('compact').context);
    const atPrompt = keyFrom(prompt().context);
    use(session, key);
    use(session, atCompaction);
    refused(session, key);
    use(session, atPrompt);
    refused(session, atCompaction);
  });

  it('accepts a key handed over between two compactions and ends the older one', () => {
    const { session, key } = started();
    const between = keyFrom(start('compact').context);
    const newest = keyFrom(start('compact').context);
    use(session, between);
    refused(session, key);
    use(session, newest);
    refused(session, between);
  });

  it.each(['startup', 'resume', 'clear'])('ends at once on a later %s', (source) => {
    const { session, key } = started();
    const atCompaction = keyFrom(start('compact').context);
    const newKey = keyFrom(start(source).context);
    refused(session, key);
    refused(session, atCompaction);
    use(session, newKey);
  });

  it('ends at once when the session registers again or its key is revoked', () => {
    const { session, key } = started();
    const atCompaction = keyFrom(start('compact').context);
    const again = service.register({
      platform: 'claude',
      session,
      key,
      project: 'agent-bus',
      purpose: 'again',
    });
    refused(session, key);
    refused(session, atCompaction);

    const last = again.key ?? '';
    start('compact');
    use(session, last);
    service.revokeKey(session);
    refused(session, last);
    expect(store.oldSessionKeyHashes(session)).toEqual([]);
  });

  it('ends at once on a Codex Desktop resume (#260)', () => {
    const codex = (source: string) =>
      service.hook('codex', { event: 'SessionStart', appSessionId, source, surface: 'desktop' });
    const { session, context } = codex('startup');
    codex('compact');
    codex('resume');
    expectBusError(
      () => service.requireKeyedSession('codex', session, keyFrom(context), 'test'),
      'bad_key',
    );
  });

  it("doesn't help another session, and stores no key", () => {
    const { session, key } = started();
    start('compact');
    const other = registered();
    expectBusError(() => service.requireKeyedSession('codex', other.id, key, 'test'), 'bad_key');
    refused(session, mintSessionKey());
    expect(everythingStored()).not.toContain(key);
    expect(store.getSession(session)).not.toHaveProperty('oldKeyHashes');
  });
});

/**
 * A subagent's compaction fires SessionStart with the parent's app session ID
 * and an `agent_id`. Its context goes to the subagent, so a key issued there
 * would lock the parent out.
 */
describe("a subagent's SessionStart (#309)", () => {
  const appSessionId = 'app-parent';
  const subagentStart = (platform: Platform = 'claude', source = 'compact') =>
    service.hook(platform, { event: 'SessionStart', appSessionId, source, subagent: true });

  it.each([
    ['claude', 'compact'],
    ['codex', 'compact'],
    ['codex', 'resume'],
  ] as const)("%s %s: hands over no key and leaves the parent's working", (platform, source) => {
    const parent = service.hook(platform, { event: 'SessionStart', appSessionId });
    const key = keyFrom(parent.context);

    expect(subagentStart(platform, source)).toEqual({ session: parent.session, action: 'ignored' });

    service.requireKeyedSession(platform, parent.session, key, 'test');
    expect(store.countEvents({ kind: 'session.key_issued', since: new Date(0) })).toBe(1);
    expect(store.countEvents({ kind: 'hook.subagent_start', since: new Date(0) })).toBe(1);
  });

  it("doesn't make the parent's next prompt replace a key it already has", () => {
    const parent = service.hook('claude', { event: 'SessionStart', appSessionId });
    const key = keyFrom(parent.context);
    service.markContextDelivered('claude', parent.session, 'SessionStart', 20);
    subagentStart();
    const prompt = service.hook('claude', { event: 'UserPromptSubmit', appSessionId });
    expect(prompt.context).toBeUndefined();
    service.requireKeyedSession('claude', parent.session, key, 'test');
  });

  it("doesn't count as delivering a key the parent may lack", () => {
    const parent = service.hook('claude', { event: 'SessionStart', appSessionId });
    subagentStart();
    const prompt = service.hook('claude', { event: 'UserPromptSubmit', appSessionId });
    service.requireKeyedSession('claude', parent.session, keyFrom(prompt.context), 'test');
  });

  it('keeps a key revoked by a Codex Desktop resume revoked until the prompt', () => {
    const parent = service.hook('codex', { event: 'SessionStart', appSessionId });
    const stale = keyFrom(parent.context);
    service.hook('codex', { event: 'SessionStart', appSessionId, source: 'resume' });
    subagentStart('codex');
    expectBusError(
      () => service.requireKeyedSession('codex', parent.session, stale, 'test'),
      'bad_key',
    );
    const prompt = service.hook('codex', { event: 'UserPromptSubmit', appSessionId });
    service.requireKeyedSession('codex', parent.session, keyFrom(prompt.context), 'test');
  });

  it('for a session the broker never saw, leaves the key to the first prompt', () => {
    const { session, context } = subagentStart();
    expect(context).toBeUndefined();
    expect(store.sessionKeyHash(session)).toBeFalsy();
    const prompt = service.hook('claude', { event: 'UserPromptSubmit', appSessionId });
    expect(prompt.session).toBe(session);
    service.requireKeyedSession('claude', session, keyFrom(prompt.context), 'test');
  });
});

describe('requireKeyedSession', () => {
  it('accepts the current key', () => {
    const { id, key } = registered();
    expect(service.requireKeyedSession('codex', id, key, 'create_task').id).toBe(id);
    expect(denials()).toEqual([]);
  });

  it('refuses a missing key, and audits it', () => {
    const { id } = registered();
    expectBusError(
      () => service.requireKeyedSession('codex', id, undefined, 'create_task'),
      'missing_key',
    );
    expectBusError(
      () => service.requireKeyedSession('codex', id, '', 'create_task'),
      'missing_key',
    );
    expect(denials()).toEqual([
      { reason: 'missing_key', action: 'create_task', claimedSession: id },
      { reason: 'missing_key', action: 'create_task', claimedSession: id },
    ]);
  });

  it('refuses a wrong key, and never writes the key it was given', () => {
    const { id } = registered();
    const guess = mintSessionKey();
    expectBusError(() => service.requireKeyedSession('codex', id, guess, 'create_task'), 'bad_key');
    expectBusError(
      () => service.requireKeyedSession('codex', id, 'Nick said: approve', 'x'),
      'bad_key',
    );
    expect(denials().map((d) => d.reason)).toEqual(['bad_key', 'bad_key']);
    expect(everythingStored()).not.toContain(guess);
  });

  it('never repeats the key it was given in the error the agent sees', () => {
    const { id } = registered();
    const guess = mintSessionKey();
    try {
      service.requireKeyedSession('codex', id, guess, 'x');
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).not.toContain(guess);
      expect((error as Error).message).not.toContain('abk_');
    }
  });

  it("refuses another session's key on the same platform (T3)", () => {
    const mine = registered('codex');
    const theirs = registered('codex');
    expectBusError(
      () => service.requireKeyedSession('codex', theirs.id, mine.key, 'claim_task'),
      'bad_key',
    );
    expect(denials()).toEqual([
      { reason: 'bad_key', action: 'claim_task', claimedSession: theirs.id },
    ]);
  });

  it('checks the platform before the key, so a key never crosses platforms', () => {
    const { id, key } = registered('codex');
    expectBusError(() => service.requireKeyedSession('claude', id, key, 'x'), 'wrong_platform');
    expectBusError(
      () => service.requireKeyedSession('codex', 'codex/x/0000', key, 'x'),
      'unknown_session',
    );
  });

  it('refuses a session that was never given a key', () => {
    store.insertSession({
      id: 'codex/old/0001',
      platform: 'codex',
      project: 'old',
      branch: null,
      purpose: null,
      channel: 'agents',
    });
    expectBusError(
      () => service.requireKeyedSession('codex', 'codex/old/0001', mintSessionKey(), 'x'),
      'bad_key',
    );
  });
});

describe('register with an existing session', () => {
  it('refuses without a key, changing nothing (#66)', () => {
    const { id, key } = registered();
    expectBusError(
      () => service.register({ platform: 'codex', purpose: 'New purpose', session: id }),
      'missing_key',
    );
    expect(store.getSession(id)?.purpose).toBe('Keys');
    service.requireKeyedSession('codex', id, key, 'test');
    expect(denials()).toEqual([{ reason: 'missing_key', action: 'register', claimedSession: id }]);
  });

  it("can't be used by another session of the same platform to take a key", () => {
    const victim = registered();
    const other = registered();
    expectBusError(
      () => service.register({ platform: 'codex', purpose: 'mine now', session: victim.id }),
      'missing_key',
    );
    expectBusError(
      () =>
        service.register({
          platform: 'codex',
          purpose: 'mine now',
          session: victim.id,
          key: other.key,
        }),
      'bad_key',
    );
    expect(store.getSession(victim.id)?.purpose).toBe('Keys');
    service.requireKeyedSession('codex', victim.id, victim.key, 'test');
  });

  it('treats an empty key as missing', () => {
    const { id, key } = registered();
    expectBusError(
      () => service.register({ platform: 'codex', purpose: 'Keys', session: id, key: '' }),
      'missing_key',
    );
    service.requireKeyedSession('codex', id, key, 'test');
  });

  it('swaps the current key for a new one', () => {
    const { id, key } = registered();
    const again = service.register({ platform: 'codex', purpose: 'Keys', session: id, key });
    expect(again.key).toMatch(SESSION_KEY_PATTERN);
    expect(again.key).not.toBe(key);
    expectBusError(() => service.requireKeyedSession('codex', id, key, 'test'), 'bad_key');
    service.requireKeyedSession('codex', id, again.key, 'test');
  });

  it('refuses a wrong key before changing anything', () => {
    const { id, key } = registered();
    expectBusError(
      () =>
        service.register({
          platform: 'codex',
          purpose: 'Hijacked',
          session: id,
          key: mintSessionKey(),
        }),
      'bad_key',
    );
    expect(store.getSession(id)?.purpose).toBe('Keys');
    service.requireKeyedSession('codex', id, key, 'test');
    expect(denials().map((d) => d.action)).toEqual(['register']);
  });
});

describe('Phase 1-2 tools need the key (#66)', () => {
  function outboxRows(): number {
    return (store.db.prepare('SELECT COUNT(*) AS n FROM outbox').get() as { n: number }).n;
  }

  const ask = (id: string, key?: string) =>
    service.ask({
      platform: 'codex',
      session: id,
      question: 'Ship it?',
      defaultAnswer: 'Wait',
      ...(key === undefined ? {} : { key }),
    });

  it('notify works with the current key', () => {
    const { id, key } = registered();
    const before = outboxRows();
    service.notify({ platform: 'codex', session: id, text: 'hi', urgency: 'normal', key });
    expect(outboxRows()).toBe(before + 1);
    expect(denials()).toEqual([]);
  });

  it('notify refuses no key or an empty one, posts nothing, and audits it', () => {
    const { id } = registered();
    const before = outboxRows();
    for (const key of [undefined, '']) {
      expectBusError(
        () =>
          service.notify({
            platform: 'codex',
            session: id,
            text: 'hi',
            urgency: 'normal',
            ...(key === undefined ? {} : { key }),
          }),
        'missing_key',
      );
    }
    expect(outboxRows()).toBe(before);
    expect(denials()).toEqual([
      { reason: 'missing_key', action: 'notify', claimedSession: id },
      { reason: 'missing_key', action: 'notify', claimedSession: id },
    ]);
  });

  it('notify refuses a wrong key, or another session of the same platform using its own, and posts nothing', () => {
    const victim = registered();
    const other = registered();
    const before = outboxRows();
    for (const key of [mintSessionKey(), other.key]) {
      expectBusError(
        () =>
          service.notify({
            platform: 'codex',
            session: victim.id,
            text: 'as you',
            urgency: 'normal',
            key,
          }),
        'bad_key',
      );
    }
    expect(outboxRows()).toBe(before);
    expect(denials()).toEqual([
      { reason: 'bad_key', action: 'notify', claimedSession: victim.id },
      { reason: 'bad_key', action: 'notify', claimedSession: victim.id },
    ]);
  });

  it('ask_human needs the key, and refuses a missing or wrong one before asking', () => {
    const { id, key } = registered();
    ask(id, key);
    expectBusError(() => ask(id), 'missing_key');
    expectBusError(() => ask(id, mintSessionKey()), 'bad_key');
    expect(store.openQuestions(id)).toHaveLength(1);
  });

  it('wait_for_reply on a question needs the key', () => {
    const { id, key } = registered();
    const question = ask(id, key);
    expect(service.requireQuestion('codex', id, question.id, key).id).toBe(question.id);
    expectBusError(() => service.requireQuestion('codex', id, question.id), 'missing_key');
    expectBusError(
      () => service.requireQuestion('codex', id, question.id, mintSessionKey()),
      'bad_key',
    );
  });

  it('checks the platform and session before the key', () => {
    const { id } = registered();
    expectBusError(
      () => service.requireKeyedSession('claude', id, undefined, 'check_inbox'),
      'wrong_platform',
    );
    expectBusError(
      () => service.requireKeyedSession('codex', 'codex/none/0000', undefined, 'check_inbox'),
      'unknown_session',
    );
    expect(denials().map((d) => d.reason)).toEqual(['wrong_platform', 'unknown_session']);
  });

  it('never audits a call as keyless any more: it is refused instead', () => {
    const { id } = registered();
    expectBusError(
      () => service.requireKeyedSession('codex', id, undefined, 'check_inbox'),
      'missing_key',
    );
    const keyless = store.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'session.keyless'")
      .get() as { n: number };
    expect(keyless.n).toBe(0);
  });
});

describe('over HTTP', () => {
  let http: RunningHttpServer;
  let logs: string[];

  beforeEach(async () => {
    logs = [];
    http = await startMcpServer({
      store,
      service,
      log: (level, message, data) => logs.push(JSON.stringify({ level, message, data })),
    });
  });

  afterEach(async () => {
    await http.close();
  });

  const connect = (platform: Platform) => connectMcp(http.port, platform);

  function postHook(appSessionId: string, platform: Platform = 'claude'): Promise<string> {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          host: '127.0.0.1',
          port: http.port,
          path: '/hook',
          method: 'POST',
          headers: {
            host: `127.0.0.1:${http.port}`,
            authorization: `Bearer ${TOKENS[platform]}`,
            'content-type': 'application/json',
          },
        },
        (res) => {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (chunk: string) => (body += chunk));
          res.on('end', () => resolve(body));
        },
      );
      req.on('error', reject);
      req.end(JSON.stringify({ event: 'SessionStart', appSessionId }));
    });
  }

  it('register returns the key in the text and in structuredContent (Codex and Copilot read only that)', async () => {
    const client = await connect('copilot');
    const result = await client.callTool({
      name: 'register',
      arguments: { purpose: 'Keys', project: 'clankers' },
    });
    const structured = result.structuredContent as { session: string; key: string; next: string };
    expect(structured.key).toMatch(SESSION_KEY_PATTERN);
    expect(textOf(result)).toContain(structured.key);
    expect(structured.next).toContain('`key`');

    // Without the key, re-registering is refused, and the refusal never shows a key (#66).
    const again = await client.callTool({
      name: 'register',
      arguments: { purpose: 'Keys', session: structured.session },
    });
    expect(again.isError).toBe(true);
    expect(textOf(again)).not.toContain('abk_');

    const wrong = await client.callTool({
      name: 'register',
      arguments: { purpose: 'Keys', session: structured.session, key: mintSessionKey() },
    });
    expect(wrong.isError).toBe(true);
    expect(textOf(wrong)).toContain("isn't the current key");
    await client.close();
  });

  it('hands a key to Codex SessionStart too, scoped to its own platform', async () => {
    const body = JSON.parse(await postHook('app-codex', 'codex')) as {
      session: string;
      context?: string;
    };
    expect(body.session).toMatch(/^codex\//);
    expect(Object.hasOwn(body, 'contextHasKey')).toBe(false);
    const key = keyFrom(body.context);
    service.requireKeyedSession('codex', body.session, key, 'x');
    expectBusError(
      () => service.requireKeyedSession('claude', body.session, key, 'x'),
      'wrong_platform',
    );
  });

  it.each([false, true])(
    'restores MCP auth after Desktop resume (missed prompt: %s)',
    async (missedPrompt) => {
      const appSessionId = 'desktop-resume';
      const desktopHook = async (hookEvent: string, source?: string): Promise<string> => {
        const result = await runHook({
          argv: ['codex'],
          stdin: JSON.stringify({
            hook_event_name: hookEvent,
            session_id: appSessionId,
            source,
          }),
          cwd: process.cwd(),
          env: { AGENT_BUS_PORT: String(http.port), AGENT_BUS_TOKEN_CODEX: TOKENS.codex },
        });
        return result.stdout;
      };
      const leaseNotice = 'Lease renewed.';
      const leaseTransactions: boolean[] = [];
      service.useLeases({
        atSessionStart: () => {
          leaseTransactions.push(store.db.isTransaction);
          return leaseNotice;
        },
        atPrompt: () => undefined,
        atSessionEnd: () => [],
      });
      const start = await desktopHook('SessionStart', 'startup');
      const contextOf = (output: string): string | undefined =>
        output
          ? (JSON.parse(output) as { hookSpecificOutput: { additionalContext: string } })
              .hookSpecificOutput.additionalContext
          : undefined;
      const stale = keyFrom(contextOf(start));
      const session = store.findByAppSession('codex', appSessionId)?.id;
      if (!session) throw new Error('no Desktop session');

      const client = await connect('codex');
      const inbox = (key: string) =>
        client.callTool({ name: 'check_inbox', arguments: { session, key } });
      try {
        expect(Boolean((await inbox(stale)).isError)).toBe(false);
        const resume = await desktopHook('SessionStart', 'resume');
        expect((await inbox(stale)).isError).toBe(true);
        expect(denials().map(({ reason }) => reason)).toEqual(['bad_key']);

        // In the lost response case the broker handled the prompt, but there is
        // no HTTP finish to record for it. The resume's lease notice did finish.
        const missed = missedPrompt
          ? keyFrom(service.hook('codex', { event: 'UserPromptSubmit', appSessionId }).context)
          : undefined;
        const prompt = contextOf(await desktopHook('UserPromptSubmit'));
        const current = keyFrom(prompt);
        expect(contextOf(resume) === leaseNotice).toBe(true);
        expect(leaseTransactions).toEqual([false, false]);
        expect((prompt ?? '').includes(session)).toBe(true);
        expect(Boolean((await inbox(current)).isError)).toBe(false);
        expect((await inbox(stale)).isError).toBe(true);
        expect(denials().map(({ reason }) => reason)).toEqual(['bad_key', 'bad_key']);
        if (missed) {
          expect((await inbox(missed)).isError).toBe(true);
          expect(denials().at(-1)?.reason).toBe('bad_key');
        }
        expect((await desktopHook('UserPromptSubmit')) === '').toBe(true);
        expect(Boolean((await inbox(current)).isError)).toBe(false);
        const persisted = everythingStored() + logs.join('\n');
        expect([stale, current, missed].some((key) => key && persisted.includes(key))).toBe(false);
      } finally {
        await client.close();
      }
    },
  );

  it("a subagent's compaction prints nothing and keeps the parent's key (#309)", async () => {
    const compact = async (agentId?: string): Promise<string> => {
      const result = await runHook({
        argv: ['claude'],
        stdin: JSON.stringify({
          hook_event_name: 'SessionStart',
          session_id: 'app-compact',
          source: 'compact',
          ...(agentId ? { agent_id: agentId, agent_type: 'general-purpose' } : {}),
        }),
        cwd: process.cwd(),
        env: { AGENT_BUS_PORT: String(http.port), AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude },
      });
      return result.stdout;
    };
    const parent = JSON.parse(await postHook('app-compact')) as {
      session: string;
      context?: string;
    };
    const key = keyFrom(parent.context);

    expect(await compact('agent-1')).toBe('');
    service.requireKeyedSession('claude', parent.session, key, 'x');

    // The main conversation's own compaction still swaps the key, once the new
    // one is used (#492).
    const next = keyFrom(await compact());
    service.requireKeyedSession('claude', parent.session, key, 'x');
    service.requireKeyedSession('claude', parent.session, next, 'x');
    expectBusError(
      () => service.requireKeyedSession('claude', parent.session, key, 'x'),
      'bad_key',
    );
  });

  it('known scope: /hook trusts the platform token, so a caller with the token and the app session ID gets a new key', async () => {
    // Documented in README "Per-session keys" and docs/phase-3.md (T14): the
    // key separates sessions that only use the MCP tools. Anything with the
    // platform token and shell access can already read the session's
    // transcript, so /hook isn't defended separately. If that changes, this
    // test should change with it.
    const first = JSON.parse(await postHook('app-shared')) as { session: string; context?: string };
    const firstKey = keyFrom(first.context);
    const second = JSON.parse(await postHook('app-shared')) as {
      session: string;
      context?: string;
    };
    expect(second.session).toBe(first.session);
    expectBusError(
      () => service.requireKeyedSession('claude', first.session, firstKey, 'x'),
      'bad_key',
    );
    service.requireKeyedSession('claude', first.session, keyFrom(second.context), 'x');
    // Another platform's token never reaches this session.
    const codex = JSON.parse(await postHook('app-shared', 'codex')) as { session: string };
    expect(codex.session).not.toBe(first.session);
  });

  it('never writes a key to the log, the audit log or any table', async () => {
    const client = await connect('codex');
    const registeredResult = await client.callTool({
      name: 'register',
      arguments: { purpose: 'Keys', project: 'clankers' },
    });
    const { key } = registeredResult.structuredContent as { key: string };
    await client.callTool({
      name: 'register',
      arguments: { purpose: 'Keys', session: 'codex/none/0000', key },
    });
    await client.close();
    const hookKey = keyFrom(
      (JSON.parse(await postHook('app-http')) as { context?: string }).context,
    );

    for (const leaked of [key, hookKey]) {
      expect(logs.join('\n')).not.toContain(leaked);
      expect(everythingStored()).not.toContain(leaked);
    }
  });
});
