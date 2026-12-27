import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { digestText } from '../../src/broker/digest.ts';
import type { RunningHttpServer } from '../../src/broker/http.ts';
import { LEASES, Leases } from '../../src/broker/leases.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { BusService } from '../../src/broker/service.ts';
import { toBreakClick } from '../../src/broker/slack/inbound.ts';
import { DM_TARGET, Store, type OutboxRecord } from '../../src/broker/store.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import { TaskService } from '../../src/broker/tasks.ts';
import { loadBrokerConfig } from '../../src/shared/config.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { TOKENS, USER_ID } from './fakes.ts';
import { connectMcp, startMcpServer } from './mcp-harness.ts';

/** #31: repo leases (D6, Q7, Q22). */

const HOUR = 60 * 60_000;
let now: Date;
let store: Store;
let service: BusService;
let leases: Leases;
let edits: { ts: string; blocks: unknown[] }[];

function setUp(at: Store): void {
  store = at;
  service = new BusService(store, { kick: () => undefined }, () => now);
  edits = [];
  leases = new Leases({
    store,
    queue: { kick: () => undefined },
    repos: ['code-notes', 'vault'],
    humanUserId: USER_ID,
    editor: { update: (_channel, ts, _text, blocks) => edits.push({ ts, blocks }) },
    log: silentLogger,
    now: () => now,
  });
  service.useLeases(leases);
}

beforeEach(() => {
  now = new Date('2026-11-23T20:00:00Z');
  setUp(new Store(':memory:', { now: () => now }));
});

afterEach(() => store.close());

/** A SessionStart hook: the session and the context it hands the agent. */
function start(
  platform: Platform,
  app: string,
  project = 'code-notes',
  extra: {
    source?: string;
    surface?: 'desktop' | 'cli';
    ephemeral?: boolean;
    subagent?: boolean;
  } = {},
) {
  const result = service.hook(platform, {
    event: 'SessionStart',
    appSessionId: app,
    project,
    ...extra,
  });
  return { id: result.session, context: result.context ?? '' };
}

function prompt(platform: Platform, app: string) {
  return service.hook(platform, { event: 'UserPromptSubmit', appSessionId: app });
}

function sessionOf(id: string) {
  const session = store.getSession(id);
  if (!session) throw new Error('no session');
  return session;
}

function dms(): OutboxRecord[] {
  const rows = store.db
    .prepare('SELECT id FROM outbox WHERE target = ? ORDER BY id')
    .all(DM_TARGET) as { id: number }[];
  return rows.map((row) => store.getPost(row.id)).filter((p): p is OutboxRecord => Boolean(p));
}

function events(kind: string): Record<string, unknown>[] {
  const rows = store.db.prepare('SELECT data FROM events WHERE kind = ? ORDER BY id').all(kind) as {
    data: string;
  }[];
  return rows.map((row) => JSON.parse(row.data) as Record<string, unknown>);
}

function breakBlock(post: OutboxRecord): string | undefined {
  const actions = (post.blocks ?? []).find(
    (block) => (block as { type: string }).type === 'actions',
  ) as { block_id: string } | undefined;
  return actions?.block_id;
}

describe('SessionStart in a leased repo', () => {
  it('claims a free lease and tells the agent it holds it', () => {
    const first = start('claude', 'app-1');
    expect(first.context).toContain(`bus ID is ${first.id}`);
    expect(first.context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')).toMatchObject({ holder: first.id, source: 'hook' });
    expect(events('lease.claimed')).toEqual([{ repo: 'code-notes', source: 'hook' }]);
  });

  it('warns a second session, and DMs Nick once with Break', () => {
    const first = start('claude', 'app-1');
    const second = start('codex', 'app-2');
    expect(second.context).toContain(`code-notes is leased to another session, ${first.id}`);
    expect(second.context).toContain("Don't edit files in code-notes");
    expect(leases.current('code-notes')?.holder).toBe(first.id);
    const [dm] = dms();
    expect(dm?.text).toBe(`code-notes is leased to ${first.id}`);
    expect(dm && breakBlock(dm)).toBe(`code-notes|${first.id}`);
    // The same session starting again (/clear) doesn't DM again.
    start('codex', 'app-2');
    expect(dms()).toHaveLength(1);
  });

  it("a subagent's start claims nothing, warns nobody and keeps the parent's lease (#309)", () => {
    const subagent = { source: 'compact', subagent: true };
    expect(start('claude', 'app-1', 'code-notes', subagent).context).toBe('');
    expect(leases.current('code-notes')).toBeUndefined();

    const parent = start('claude', 'app-1');
    expect(start('claude', 'app-1', 'code-notes', subagent).context).toBe('');
    expect(leases.current('code-notes')?.holder).toBe(parent.id);

    expect(start('codex', 'app-2', 'code-notes', subagent).context).toBe('');
    expect(dms()).toEqual([]);
  });

  it('leaves other repos alone', () => {
    const other = start('claude', 'app-3', 'agent-bus');
    expect(other.context).not.toContain('lease');
    expect(leases.held()).toEqual([]);
  });

  it('keeps the lease for a holder that starts again, with its first claim time', () => {
    const first = start('claude', 'app-1');
    const since = leases.current('code-notes')?.claimedAt;
    now = new Date(now.getTime() + HOUR);
    expect(start('claude', 'app-1').context).toContain('you hold the lease');
    expect(leases.current('code-notes')).toMatchObject({ holder: first.id, claimedAt: since });
  });
});

describe('Codex Desktop helper sessions (#259)', () => {
  function end(platform: Platform, app: string) {
    return service.hook(platform, { event: 'SessionEnd', appSessionId: app, source: 'other' });
  }

  it('helper-first: a Codex Desktop fork helper does not claim or block the interactive thread', () => {
    const helper = start('codex', 'helper-1', 'code-notes', { source: 'fork' });
    expect(leases.current('code-notes')).toBeUndefined();
    expect(events('lease.claimed')).toEqual([]);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);
    expect(helper.context).not.toContain('you hold the lease');
    expect(helper.context).toContain('claim_lease');

    prompt('codex', 'helper-1');
    expect(leases.current('code-notes')).toBeUndefined();

    const interactive = start('codex', 'interactive-1', 'code-notes', { source: 'startup' });
    expect(interactive.context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')?.holder).toBe(interactive.id);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);

    expect(end('codex', 'helper-1')).toEqual({ session: helper.id, action: 'ignored' });
    expect(leases.current('code-notes')?.holder).toBe(interactive.id);
  });

  it('interactive-first: repeated Codex Desktop fork helpers do not displace or DM on contention', () => {
    const interactive = start('codex', 'interactive-1', 'code-notes', { source: 'startup' });
    expect(leases.current('code-notes')?.holder).toBe(interactive.id);

    for (const app of ['helper-1', 'helper-2']) {
      const helper = start('codex', app, 'code-notes', { source: 'fork' });
      expect(helper.context).toContain(
        `code-notes is leased to another session, ${interactive.id}`,
      );
      expect(helper.context).not.toContain('Nick has been told');
      prompt('codex', app);
      expect(end('codex', app)).toEqual({ session: helper.id, action: 'ignored' });
    }

    expect(leases.current('code-notes')?.holder).toBe(interactive.id);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);
  });

  it('preserves real competing-writer warnings for interactive Desktop, Codex CLI and Claude', () => {
    const interactive = start('codex', 'interactive-1', 'code-notes', { source: 'startup' });

    const competingDesktop = start('codex', 'interactive-2', 'code-notes', { source: 'startup' });
    expect(competingDesktop.context).toContain('Nick has been told');

    const competingCli = start('codex', 'cli-fork', 'code-notes', {
      source: 'fork',
      surface: 'cli',
    });
    expect(competingCli.context).toContain('Nick has been told');

    const competingClaude = start('claude', 'claude-fork', 'code-notes', { source: 'fork' });
    expect(competingClaude.context).toContain('Nick has been told');

    expect(leases.current('code-notes')?.holder).toBe(interactive.id);
    expect(events('lease.contended')).toHaveLength(3);
    expect(dms()).toHaveLength(3);
  });

  it('still lets a forked Desktop session claim explicitly or on resume, and stays quiet outside leased repos', () => {
    const interactive = start('codex', 'interactive-1', 'code-notes', { source: 'startup' });
    const forked = start('codex', 'forked-1', 'code-notes', { source: 'fork' });
    expect(dms()).toEqual([]);

    // Explicit MCP claim from a real user-forked thread still contends and DMs.
    const explicit = leases.claim(sessionOf(forked.id), 'code-notes', 'tool');
    expect(explicit).toMatchObject({ held: false, lease: { holder: interactive.id } });
    expect(dms()).toHaveLength(1);

    // Once free, resuming the forked thread acquires the lease normally.
    leases.release(sessionOf(interactive.id), 'code-notes');
    const resumed = start('codex', 'forked-1', 'code-notes', { source: 'resume' });
    expect(resumed.context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')?.holder).toBe(forked.id);

    // Unleased repos stay quiet for fork helpers.
    const unleased = start('codex', 'helper-unleased', 'agent-bus', { source: 'fork' });
    expect(unleased.context).not.toContain('lease');
  });

  it('helper-first: an ephemeral Codex Desktop startup helper does not claim or block the interactive thread', () => {
    const helper = start('codex', 'ephemeral-1', 'code-notes', {
      source: 'startup',
      ephemeral: true,
    });
    expect(leases.current('code-notes')).toBeUndefined();
    expect(events('lease.claimed')).toEqual([]);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);
    expect(helper.context).not.toContain('you hold the lease');
    expect(helper.context).toContain('ephemeral');
    expect(helper.context).toContain('claim_lease');

    prompt('codex', 'ephemeral-1');
    expect(leases.current('code-notes')).toBeUndefined();

    const interactive = start('codex', 'interactive-1', 'code-notes', {
      source: 'startup',
      ephemeral: false,
    });
    expect(interactive.context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')?.holder).toBe(interactive.id);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);
  });

  it('interactive-first: ephemeral Codex Desktop startup helpers do not displace or DM, while real writers and explicit claim_lease still contend', () => {
    const interactive = start('codex', 'interactive-1', 'code-notes', { source: 'startup' });
    expect(leases.current('code-notes')?.holder).toBe(interactive.id);

    const ephemeralHelper = start('codex', 'ephemeral-1', 'code-notes', {
      source: 'startup',
      ephemeral: true,
    });
    expect(ephemeralHelper.context).toContain(
      `code-notes is leased to another session, ${interactive.id}`,
    );
    expect(ephemeralHelper.context).not.toContain('Nick has been told');
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);

    // Explicit claim_lease from the helper session still contends and DMs.
    const explicit = leases.claim(sessionOf(ephemeralHelper.id), 'code-notes', 'tool');
    expect(explicit).toMatchObject({ held: false, lease: { holder: interactive.id } });
    expect(dms()).toHaveLength(1);

    // Persisted Desktop (ephemeral: false), Codex CLI (even ephemeral), and Claude all contend.
    const persistedDesktop = start('codex', 'interactive-2', 'code-notes', {
      source: 'startup',
      ephemeral: false,
    });
    expect(persistedDesktop.context).toContain('Nick has been told');

    const codexCli = start('codex', 'cli-1', 'code-notes', {
      source: 'startup',
      surface: 'cli',
      ephemeral: true,
    });
    expect(codexCli.context).toContain('Nick has been told');

    const claudeSession = start('claude', 'claude-1', 'code-notes', {
      source: 'startup',
      ephemeral: true,
    });
    expect(claudeSession.context).toContain('Nick has been told');

    expect(leases.current('code-notes')?.holder).toBe(interactive.id);
    expect(events('lease.contended')).toHaveLength(4);
    expect(dms()).toHaveLength(4);
  });
});

describe('expiry and renewal', () => {
  it("lapses after 2 h of the holder's silence, and the next session takes it", () => {
    const first = start('claude', 'app-1');
    now = new Date(now.getTime() + LEASES.idleMs + 60_000);
    expect(leases.current('code-notes')).toBeUndefined();
    const second = start('codex', 'app-2');
    expect(second.context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')).toMatchObject({
      holder: second.id,
      claimedAt: now.toISOString(),
    });
    expect(leases.current('code-notes')?.holder).not.toBe(first.id);
  });

  it("is kept alive by the holder's activity (any hook)", () => {
    const first = start('claude', 'app-1');
    now = new Date(now.getTime() + 1.5 * HOUR);
    prompt('claude', 'app-1');
    now = new Date(now.getTime() + 1.5 * HOUR);
    expect(leases.current('code-notes')?.holder).toBe(first.id);
    expect(start('codex', 'app-2').context).toContain('leased to another session');
  });

  it('survives a broker restart', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-lease-'));
    try {
      store.close();
      setUp(new Store(path.join(dir, 'bus.db'), { now: () => now }));
      const first = start('claude', 'app-1');
      store.close();
      setUp(new Store(path.join(dir, 'bus.db'), { now: () => now }));
      expect(leases.current('code-notes')?.holder).toBe(first.id);
      expect(start('codex', 'app-2').context).toContain('leased to another session');
    } finally {
      store.close();
      setUp(new Store(':memory:', { now: () => now }));
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('a lapsed lease', () => {
  it('re-claimed by its old holder starts a new claim time', () => {
    const first = start('claude', 'app-1');
    now = new Date(now.getTime() + 5 * HOUR);
    const again = start('claude', 'app-1');
    expect(again.context).toContain('you hold the lease');
    expect(leases.current('code-notes')).toMatchObject({
      holder: first.id,
      claimedAt: now.toISOString(),
    });
    expect(events('lease.claimed')).toHaveLength(2);
  });

  it('is cleared by Break without telling the old holder to stop', () => {
    start('claude', 'app-1');
    start('codex', 'app-2');
    const [dm] = dms();
    if (!dm) throw new Error('no DM');
    now = new Date(now.getTime() + 5 * HOUR);
    expect(leases.breakByButton(breakBlock(dm) ?? '', USER_ID)).toBe('changed');
    expect(events('lease.broken')).toEqual([]);
    expect(prompt('claude', 'app-1').context ?? '').not.toContain('broke your lease');
    expect(JSON.stringify(store.getPost(dm.id)?.blocks)).toContain('no longer holds it');
  });
});

describe('claiming directly', () => {
  it('gives one holder to two claims in a row (the upsert re-checks the live holder)', () => {
    const a = sessionOf(start('claude', 'app-a', 'agent-bus').id);
    const b = sessionOf(start('codex', 'app-b', 'agent-bus').id);
    const outcomes = [leases.claim(a, 'vault', 'tool'), leases.claim(b, 'vault', 'tool')];
    expect(outcomes.map((o) => o.held)).toEqual([true, false]);
    expect(outcomes[1]).toMatchObject({ lease: { holder: a.id } });
  });

  it('releases only its own lease', () => {
    const first = sessionOf(start('claude', 'app-1').id);
    const second = sessionOf(start('codex', 'app-2').id);
    expect(leases.release(second, 'code-notes')).toBe(false);
    expect(leases.release(first, 'code-notes')).toBe(true);
    expect(leases.claim(second, 'code-notes', 'tool').held).toBe(true);
    expect(events('lease.released')).toEqual([{ repo: 'code-notes' }]);
  });
});

describe('SessionEnd (#100)', () => {
  function end(platform: Platform, app: string) {
    return service.hook(platform, { event: 'SessionEnd', appSessionId: app, source: 'other' });
  }

  it("releases the ended session's lease at once, so the next session takes it", () => {
    const first = start('claude', 'app-1');
    expect(end('claude', 'app-1')).toEqual({ session: first.id, action: 'released' });
    expect(leases.current('code-notes')).toBeUndefined();
    expect(events('lease.released')).toEqual([{ repo: 'code-notes', via: 'session_end' }]);
    const second = start('codex', 'app-2');
    expect(second.context).toContain('you hold the lease on code-notes');
    // A free lease meets no contention: no Break DM.
    expect(dms()).toEqual([]);
  });

  it("works for Codex, and leaves another session's lease alone", () => {
    const first = start('codex', 'app-1');
    const second = start('claude', 'app-2');
    expect(end('claude', 'app-2')).toEqual({ session: second.id, action: 'ignored' });
    expect(leases.current('code-notes')?.holder).toBe(first.id);
    expect(end('codex', 'app-1').action).toBe('released');
    expect(leases.current('code-notes')).toBeUndefined();
  });

  it('releases every lease the session holds, and audits the hook', () => {
    const session = sessionOf(start('claude', 'app-1').id);
    leases.claim(session, 'vault', 'tool');
    expect(end('claude', 'app-1').action).toBe('released');
    expect(leases.held()).toEqual([]);
    expect(events('lease.released')).toEqual([
      { repo: 'code-notes', via: 'session_end' },
      { repo: 'vault', via: 'session_end' },
    ]);
    expect(events('hook').at(-1)).toEqual({
      event: 'SessionEnd',
      action: 'released',
      source: 'other',
    });
  });

  it('re-claims at the next prompt of a session that comes back (Codex idle end), once', () => {
    const first = start('codex', 'app-1');
    end('codex', 'app-1');
    const back = prompt('codex', 'app-1');
    expect(back.context).toContain('this session ended earlier, which released its lease');
    expect(back.context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')?.holder).toBe(first.id);
    expect(events('lease.resumed')).toEqual([{ repo: 'code-notes', held: true }]);
    // Once per release: later prompts add nothing.
    expect(prompt('codex', 'app-1').context ?? '').not.toContain('lease');
  });

  it('tells a returning session who took the lease meanwhile, once', () => {
    const first = start('codex', 'app-1');
    end('codex', 'app-1');
    const second = start('claude', 'app-2');
    const back = prompt('codex', 'app-1');
    expect(back.context).toContain(`code-notes is leased to another session, ${second.id}`);
    expect(leases.current('code-notes')?.holder).toBe(second.id);
    expect(events('lease.resumed')).toEqual([{ repo: 'code-notes', held: false }]);
    expect(dms()).toHaveLength(1);
    expect(prompt('codex', 'app-1').context ?? '').not.toContain('lease');
    expect(leases.current('code-notes')?.holder).not.toBe(first.id);
  });

  it('adds nothing at the prompt when SessionStart already re-claimed (/clear)', () => {
    const first = start('claude', 'app-1');
    end('claude', 'app-1');
    start('claude', 'app-1');
    expect(prompt('claude', 'app-1').context ?? '').not.toContain('lease');
    expect(leases.current('code-notes')?.holder).toBe(first.id);
    expect(events('lease.resumed')).toEqual([]);
  });

  it('recovers at the prompt if SessionStart arrived before its SessionEnd', () => {
    const first = start('claude', 'app-1');
    start('claude', 'app-1');
    end('claude', 'app-1');
    expect(leases.current('code-notes')).toBeUndefined();
    expect(prompt('claude', 'app-1').context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')?.holder).toBe(first.id);
  });

  it('leaves a lease released with release_lease alone at the next prompt', () => {
    const first = sessionOf(start('claude', 'app-1').id);
    leases.release(first, 'code-notes');
    expect(prompt('claude', 'app-1').context ?? '').not.toContain('lease');
    expect(leases.current('code-notes')).toBeUndefined();
  });

  it('tells a returning session, once, that a lease it named is gone, and claims nothing (#279)', () => {
    const session = sessionOf(start('codex', 'app-1', 'clankers').id);
    leases.claim(session, 'vault', 'tool');
    end('codex', 'app-1');
    const back = prompt('codex', 'app-1');
    expect(back.context).toContain('released its lease on vault');
    expect(back.context).toContain('Call claim_lease');
    expect(leases.held()).toEqual([]);
    expect(prompt('codex', 'app-1').context ?? '').not.toContain('lease');

    // Claimed again before the prompt: nothing to tell.
    leases.claim(session, 'vault', 'tool');
    end('codex', 'app-1');
    leases.claim(session, 'vault', 'tool');
    expect(prompt('codex', 'app-1').context ?? '').not.toContain('lease');
  });

  it('re-claims its own project and reports the named one when both ended (#279)', () => {
    const session = sessionOf(start('codex', 'app-1').id);
    leases.claim(session, 'vault', 'tool');
    end('codex', 'app-1');
    expect(leases.held()).toEqual([]);
    const back = prompt('codex', 'app-1');
    expect(back.context).toContain('released its lease on code-notes');
    expect(back.context).toContain('you hold the lease on code-notes');
    expect(back.context).toContain('released its lease on vault');
    expect(leases.held().map((lease) => lease.repo)).toEqual(['code-notes']);
    expect(prompt('codex', 'app-1').context ?? '').not.toContain('lease');
  });

  it("doesn't re-claim its own project when only a named lease ended with the session (#279)", () => {
    const session = sessionOf(start('codex', 'app-1').id);
    leases.release(session, 'code-notes');
    leases.claim(session, 'vault', 'tool');
    end('codex', 'app-1');
    const back = prompt('codex', 'app-1');
    expect(back.context).toContain('released its lease on vault');
    expect(back.context).not.toContain('lease on code-notes');
    expect(leases.held()).toEqual([]);
  });

  it('creates no session for an app session the broker never saw', () => {
    expect(end('claude', 'never-seen')).toEqual({ session: '', action: 'ignored' });
    expect(store.findByAppSession('claude', 'never-seen')).toBeUndefined();
    expect(events('hook')).toEqual([]);
  });

  it('changes nothing outside a leased repo', () => {
    const other = start('claude', 'app-3', 'agent-bus');
    expect(end('claude', 'app-3')).toEqual({ session: other.id, action: 'ignored' });
    expect(events('lease.released')).toEqual([]);
  });
});

describe('Break from Slack', () => {
  it('frees the lease, edits the DM, and tells the old holder once at its next prompt', () => {
    const first = start('claude', 'app-1');
    start('codex', 'app-2');
    const [dm] = dms();
    if (!dm) throw new Error('no DM');
    expect(leases.breakByButton(breakBlock(dm) ?? '', USER_ID)).toBe('broken');
    expect(leases.current('code-notes')).toBeUndefined();
    expect(JSON.stringify(store.getPost(dm.id)?.blocks)).toContain('Broken');
    expect(store.getPost(dm.id) && breakBlock(store.getPost(dm.id) as OutboxRecord)).toBe(
      undefined,
    );
    expect(events('lease.broken')).toEqual([{ repo: 'code-notes', by: 'nick' }]);
    expect(
      store.db.prepare("SELECT session_id FROM events WHERE kind = 'lease.broken'").get(),
    ).toEqual({ session_id: first.id });

    const told = prompt('claude', 'app-1');
    expect(told.context).toContain('Nick broke your lease on code-notes');
    expect(prompt('claude', 'app-1').context ?? '').not.toContain('broke your lease');
  });

  it('tells a broken holder at its next claim instead of re-taking the lease (#102)', () => {
    const first = start('claude', 'app-1');
    start('codex', 'app-2');
    const [dm] = dms();
    leases.breakByButton(dm ? (breakBlock(dm) ?? '') : '', USER_ID);
    // SessionStart again (/clear) before any prompt: told, and nothing re-claimed.
    const again = start('claude', 'app-1');
    expect(again.context).toContain('Nick broke your lease on code-notes');
    expect(again.context).toContain("It wasn't re-claimed");
    expect(leases.current('code-notes')).toBeUndefined();
    expect(events('lease.claimed')).toHaveLength(1);
    // Told once, shared with the prompt: the prompt adds nothing, and the
    // next claim takes the free lease as usual.
    expect(prompt('claude', 'app-1').context ?? '').not.toContain('broke your lease');
    expect(start('claude', 'app-1').context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')?.holder).toBe(first.id);
  });

  it('names the new holder when the broken holder claims after another took it', () => {
    const first = sessionOf(start('claude', 'app-1').id);
    const second = sessionOf(start('codex', 'app-2').id);
    const [dm] = dms();
    leases.breakByButton(dm ? (breakBlock(dm) ?? '') : '', USER_ID);
    expect(leases.claim(second, 'code-notes', 'hook').held).toBe(true);
    const outcome = leases.claim(first, 'code-notes', 'tool');
    expect(outcome).toMatchObject({ held: false, broken: expect.any(String) as string });
    expect(outcome.lease?.holder).toBe(second.id);
    // The break notice stands in for the contention DM this time.
    expect(dms()).toHaveLength(1);
    // Once told, a claim is an ordinary contention.
    expect(leases.claim(first, 'code-notes', 'tool')).toMatchObject({
      held: false,
      lease: { holder: second.id },
    });
    expect('broken' in leases.claim(first, 'code-notes', 'tool')).toBe(false);
  });

  it('counts a prompt as telling: a later claim re-takes a free lease', () => {
    const first = start('claude', 'app-1');
    start('codex', 'app-2');
    const [dm] = dms();
    leases.breakByButton(dm ? (breakBlock(dm) ?? '') : '', USER_ID);
    expect(prompt('claude', 'app-1').context).toContain('Nick broke your lease');
    expect(leases.claim(sessionOf(first.id), 'code-notes', 'tool')).toMatchObject({ held: true });
  });

  it('edits a DM already sent to Slack', () => {
    start('claude', 'app-1');
    start('codex', 'app-2');
    const [dm] = dms();
    if (!dm) throw new Error('no DM');
    store.markSent(dm.id, 'D_NICK', '1800000000.000200');
    leases.breakByButton(breakBlock(dm) ?? '', USER_ID);
    expect(edits.at(-1)?.ts).toBe('1800000000.000200');
  });

  it("only counts Nick's click: another user's is dropped and audited (T5)", () => {
    const first = start('claude', 'app-1');
    expect(leases.breakByButton(`code-notes|${first.id}`, 'U_OTHER')).toBe('not_human');
    expect(leases.current('code-notes')?.holder).toBe(first.id);
    expect(events('inbound.dropped')).toEqual([
      { reason: 'not_human', user: 'U_OTHER', repo: 'code-notes', via: 'lease_button' },
    ]);
  });

  it('breaks nothing once the lease changed hands', () => {
    const first = start('claude', 'app-1');
    start('codex', 'app-2');
    const [dm] = dms();
    leases.release(sessionOf(first.id), 'code-notes');
    const third = start('codex', 'app-3');
    expect(leases.breakByButton(dm ? (breakBlock(dm) ?? '') : '', USER_ID)).toBe('changed');
    expect(leases.current('code-notes')?.holder).toBe(third.id);
  });

  it('reads the lease from the block ID', () => {
    const body = { user: { id: USER_ID } };
    const action = { type: 'button', action_id: 'agentbus_lease_break', block_id: 'vault|x/y/1' };
    expect(toBreakClick(body, action)).toEqual({ blockId: 'vault|x/y/1', userId: USER_ID });
    expect(toBreakClick(body, { ...action, action_id: 'agentbus_flag_cancel' })).toBeUndefined();
  });
});

describe('the lease tools over MCP', () => {
  let http: RunningHttpServer;

  beforeEach(async () => {
    http = await startMcpServer({ store, service, leases });
  });

  afterEach(async () => {
    await http.close();
  });

  const connect = (platform: Platform) => connectMcp(http.port, platform);

  it('lets Copilot claim and release, needs the key, and refuses a repo that isn’t leased', async () => {
    const registered = service.register({
      platform: 'copilot',
      purpose: 'Notes',
      project: 'vault',
    });
    const client = await connect('copilot');
    const call = (name: string, args: Record<string, unknown>) =>
      client.callTool({ name, arguments: { session: registered.session.id, ...args } });

    expect((await call('claim_lease', {})).isError).toBe(true); // no key
    const claimed = await call('claim_lease', { key: registered.key });
    expect(claimed.structuredContent).toMatchObject({ repo: 'vault', held: true });
    // A project that isn't leased needs no lease.
    const elsewhere = service.register({
      platform: 'copilot',
      purpose: 'Bus',
      project: 'agent-bus',
    });
    const unleased = await client.callTool({
      name: 'claim_lease',
      arguments: { session: elsewhere.session.id, key: elsewhere.key },
    });
    expect(JSON.stringify(unleased.content)).toContain("isn't a leased repo");

    const released = await call('release_lease', { key: registered.key });
    expect(released.structuredContent).toEqual({ repo: 'vault', released: true });
    await client.close();
  });

  describe('naming another project (#279)', () => {
    /** A session opened in clankers, which isn't leased, working in another repo. */
    async function worker() {
      const { session, key } = service.register({
        platform: 'claude',
        purpose: 'Works in another repo',
        project: 'clankers',
      });
      const client = await connect('claude');
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const { content, isError, structuredContent } = await client.callTool({
          name,
          arguments: { session: session.id, key, ...args },
        });
        return { isError, structuredContent, words: JSON.stringify(content) };
      };
      return { id: session.id, call, close: () => client.close() };
    }

    it('claims, keeps and releases the lease on a leased repo it names', async () => {
      const { id, call, close } = await worker();
      const claimed = await call('claim_lease', { repo: 'vault' });
      expect(claimed.structuredContent).toMatchObject({ repo: 'vault', held: true, holder: id });
      expect(claimed.words).toContain('you hold the lease on vault');
      expect(claimed.structuredContent).toMatchObject({
        text: expect.stringContaining('release_lease with repo "vault"') as string,
      });
      expect(leases.held().map((lease) => [lease.repo, lease.holder])).toEqual([['vault', id]]);

      // Its activity renews it, and another session is warned off.
      now = new Date(now.getTime() + 1.5 * HOUR);
      await call('check_inbox');
      now = new Date(now.getTime() + 1.5 * HOUR);
      expect(start('codex', 'app-2', 'vault').context).toContain(
        `leased to another session, ${id}`,
      );

      // Without the name it's the session's own project, which holds nothing.
      expect((await call('release_lease')).isError).toBe(true);
      expect(leases.current('vault')?.holder).toBe(id);
      const released = await call('release_lease', { repo: 'vault' });
      expect(released.structuredContent).toEqual({ repo: 'vault', released: true });
      expect(leases.held()).toEqual([]);
      await close();
    });

    it("refuses a name that isn't exactly a leased project", async () => {
      const { call, close } = await worker();
      for (const repo of ['agent-bus', 'no-such-repo', 'Vault', ' vault', 'vault|x', '']) {
        const refused = await call('claim_lease', { repo });
        expect(refused.isError).toBe(true);
        expect(refused.words).toContain("isn't a leased repo");
      }
      expect(leases.held()).toEqual([]);
      expect(events('lease.claimed')).toEqual([]);
      await close();
    });

    it('refuses a missing or wrong key, for claim and release', async () => {
      const { id, call, close } = await worker();
      const wrongKeys = [undefined, `abk_${'x'.repeat(43)}`];
      for (const key of wrongKeys) {
        expect((await call('claim_lease', { repo: 'vault', key })).isError).toBe(true);
      }
      expect(leases.held()).toEqual([]);
      await call('claim_lease', { repo: 'vault' });
      for (const key of wrongKeys) {
        expect((await call('release_lease', { repo: 'vault', key })).isError).toBe(true);
      }
      expect(leases.current('vault')?.holder).toBe(id);
      await close();
    });

    it("can't take or release a lease another session holds", async () => {
      const holder = start('codex', 'app-1', 'vault');
      const { call, close } = await worker();
      const claimed = await call('claim_lease', { repo: 'vault' });
      expect(claimed.structuredContent).toMatchObject({
        repo: 'vault',
        held: false,
        holder: holder.id,
      });
      expect(dms()).toHaveLength(1);
      const released = await call('release_lease', { repo: 'vault' });
      expect(released.structuredContent).toEqual({ repo: 'vault', released: false });
      expect(leases.current('vault')?.holder).toBe(holder.id);
      expect(events('lease.broken')).toEqual([]);
      await close();
    });

    it('leaves a lease Nick broke alone, and says so', async () => {
      const { id, call, close } = await worker();
      await call('claim_lease', { repo: 'vault' });
      start('codex', 'app-2', 'vault');
      expect(leases.breakByButton(`vault|${id}`, 'U_OTHER')).toBe('not_human');
      expect(leases.breakByButton(`vault|${id}`, USER_ID)).toBe('broken');
      // Told at its next claim, whichever repo that names.
      const told = await call('claim_lease', { repo: 'code-notes' });
      expect(told.structuredContent).toMatchObject({
        repo: 'code-notes',
        held: false,
        broken: true,
      });
      expect(told.words).toContain('Nick broke your lease on vault');
      expect(told.words).toContain('nor was anything else');
      expect(leases.held()).toEqual([]);
      await close();
    });

    it('says a lease is still held when Nick broke another of the same session', async () => {
      const { id, call, close } = await worker();
      await call('claim_lease', { repo: 'vault' });
      await call('claim_lease', { repo: 'code-notes' });
      start('codex', 'app-2', 'vault');
      expect(leases.breakByButton(`vault|${id}`, USER_ID)).toBe('broken');
      const told = await call('claim_lease', { repo: 'code-notes' });
      expect(told.structuredContent).toMatchObject({ held: true, holder: id, broken: true });
      expect(told.words).toContain('Nick broke your lease on vault');
      expect(told.words).toContain('You still hold the lease on code-notes');
      expect(leases.held().map((lease) => lease.repo)).toEqual(['code-notes']);
      await close();
    });

    it("gives no access to the named project's tasks", async () => {
      const { id, call, close } = await worker();
      const vault = service.register({ platform: 'codex', purpose: 'Notes', project: 'vault' });
      const creator = await connect('codex');
      const created = await creator.callTool({
        name: 'create_task',
        arguments: {
          session: vault.session.id,
          key: vault.key,
          title: 'Tidy the vault',
          brief: 'Vault work only.',
          to_platform: 'claude',
          to_project: 'vault',
        },
      });
      expect(created.isError).toBeFalsy();
      const task = (store.db.prepare('SELECT id FROM tasks').get() as { id: string }).id;
      new TaskStore(store, () => now).decideApproval(task, 'approved', ACTOR.nick);

      // The refusals must come from the project check: a session in vault sees the task.
      const peer = service.register({ platform: 'claude', purpose: 'Notes', project: 'vault' });
      const listed = await call('list_tasks', { session: peer.session.id, key: peer.key });
      expect(listed.words).toContain(task);

      const access = async () => ({
        listed: (await call('list_tasks')).words.includes(task),
        inbox: (await call('check_inbox')).words.includes(task),
        claimed: !(await call('claim_task', { task })).isError,
      });
      const none = { listed: false, inbox: false, claimed: false };
      expect(await access()).toEqual(none);
      expect((await call('claim_lease', { repo: 'vault' })).structuredContent).toMatchObject({
        held: true,
      });
      expect(await access()).toEqual(none);
      // Its thread, pool and approvals go by the session's project, unchanged.
      expect(sessionOf(id).project).toBe('clankers');
      await creator.close();
      await close();
    });
  });

  describe('the repo a call means when it names none (#301)', () => {
    /** A keyed Claude session opened in vault, by default with scope "all". */
    async function root(scope: 'all' | 'project' = 'all') {
      const registered = service.register({
        platform: 'claude',
        purpose: 'Any repo',
        project: 'vault',
        scope,
      });
      const { id } = registered.session;
      let { key } = registered;
      const client = await connect('claude');
      const call = async (name: string, args: Record<string, unknown> = {}) => {
        const { content, isError, structuredContent } = await client.callTool({
          name,
          arguments: { session: id, key, ...args },
        });
        return { isError, structuredContent, words: JSON.stringify(content) };
      };
      return {
        id,
        call,
        scopeOff: () => {
          const purpose = 'Any repo';
          const refresh = { platform: 'claude', purpose, session: id, key, scope: 'project' };
          key = service.register(refresh as Parameters<BusService['register']>[0]).key;
        },
        close: () => client.close(),
      };
    }

    type Root = Awaited<ReturnType<typeof root>>;

    /** An approved Claude pool task in `project`, claimed by `holder`. */
    async function hold(holder: Root, project: string): Promise<string> {
      const from = service.register({ platform: 'codex', purpose: 'Asks', project });
      const { id } = new TaskService(store, service, () => now).createTask({
        platform: 'codex',
        session: from.session.id,
        key: from.key,
        title: 'A task',
        brief: 'Do it.',
        to: { platform: 'claude', project },
      });
      new TaskStore(store, () => now).decideApproval(id, 'approved', ACTOR.nick);
      expect((await holder.call('claim_task', { task: id })).isError).toBeFalsy();
      return id;
    }

    async function complete(holder: Root, task: string): Promise<void> {
      const args = { task, state: 'completed', result_text: 'Done' };
      expect((await holder.call('update_task', args)).isError).toBeFalsy();
    }

    const heldRepos = () => leases.held().map((lease) => lease.repo);

    it("is the one open task's project; with none or two the call must name it", async () => {
      const claude = await root();
      const none = await claude.call('claim_lease');
      expect(none.isError).toBe(true);
      expect(none.words).toContain('Pass repo to claim_lease');
      // It comes before the news of a broken lease, so it says where that is.
      expect(none.words).toContain('check_inbox says whether Nick broke it');
      expect(heldRepos()).toEqual([]);

      const first = await hold(claude, 'code-notes');
      expect((await claude.call('claim_lease')).structuredContent).toMatchObject({
        repo: 'code-notes',
        held: true,
      });
      await hold(claude, 'vault');
      for (const tool of ['claim_lease', 'release_lease']) {
        expect((await claude.call(tool)).words).toContain(`Pass repo to ${tool}`);
      }
      expect(heldRepos()).toEqual(['code-notes']);

      await complete(claude, first);
      expect((await claude.call('claim_lease')).structuredContent).toMatchObject({
        repo: 'vault',
        held: true,
      });
      await claude.close();
    });

    it('a named repo wins over the open task', async () => {
      const claude = await root();
      await hold(claude, 'code-notes');
      const claimed = await claude.call('claim_lease', { repo: 'vault' });
      expect(claimed.structuredContent).toMatchObject({ repo: 'vault', held: true });
      expect(heldRepos()).toEqual(['vault']);
      await claude.close();
    });

    it('a claim says how to release that repo, not the one a call without it means', async () => {
      const claude = await root();
      await hold(claude, 'code-notes');
      await claude.call('claim_lease');
      const claimed = await claude.call('claim_lease', { repo: 'vault' });
      const told = /release_lease with repo "([^"]+)"/.exec(
        (claimed.structuredContent as { text: string }).text,
      )?.[1];
      expect(told).toBe('vault');
      await claude.call('release_lease', { repo: told });
      expect(heldRepos()).toEqual(['code-notes']);
      await claude.close();
    });

    it('is still the project of a task that waits for input', async () => {
      const claude = await root();
      const task = await hold(claude, 'code-notes');
      const asked = { task, state: 'input-required', note: 'Which branch?' };
      expect((await claude.call('update_task', asked)).isError).toBeFalsy();
      expect((await claude.call('claim_lease')).structuredContent).toMatchObject({
        repo: 'code-notes',
        held: true,
      });
      await claude.close();
    });

    it('a refused release says which leases are still held', async () => {
      const claude = await root();
      expect((await claude.call('release_lease')).words).toContain(
        'You hold no lease. If you held a lease before, check_inbox says',
      );
      const task = await hold(claude, 'code-notes');
      await claude.call('claim_lease');
      await complete(claude, task);
      const refused = await claude.call('release_lease');
      expect(refused.isError).toBe(true);
      expect(refused.words).toContain('You still hold the lease on code-notes');
      expect(heldRepos()).toEqual(['code-notes']);
      const released = await claude.call('release_lease', { repo: 'code-notes' });
      expect(released.structuredContent).toEqual({ repo: 'code-notes', released: true });
      await claude.close();
    });

    it("stays the open task's project after the scope is turned off, until it closes", async () => {
      const claude = await root();
      const task = await hold(claude, 'code-notes');
      claude.scopeOff();
      expect((await claude.call('claim_lease')).structuredContent).toMatchObject({
        repo: 'code-notes',
      });
      expect((await claude.call('release_lease')).structuredContent).toEqual({
        repo: 'code-notes',
        released: true,
      });
      await complete(claude, task);
      expect((await claude.call('claim_lease')).structuredContent).toMatchObject({ repo: 'vault' });
      await claude.close();
    });

    it("is an ordinary session's own project, whatever tasks it holds there", async () => {
      const claude = await root('project');
      for (let open = 0; open < 3; open++) {
        expect((await claude.call('claim_lease')).structuredContent).toMatchObject({
          repo: 'vault',
          held: true,
        });
        await hold(claude, 'vault');
      }
      await claude.close();
    });

    it.each(['a prompt', 'claim_lease', 'check_inbox'])(
      'a break of the lease it took for a task reaches it by %s',
      async (way) => {
        const home = start('claude', 'app-home', 'clankers');
        const key = /abk_[\w-]{43}/.exec(home.context)?.[0] ?? '';
        leases.claim(sessionOf(home.id), 'code-notes', 'tool');
        expect(leases.breakByButton(`code-notes|${home.id}`, USER_ID)).toBe('broken');
        const told = 'Nick broke your lease on code-notes';
        if (way === 'a prompt') {
          expect(prompt('claude', 'app-home').context).toContain(told);
        } else {
          const client = await connect('claude');
          const args = way === 'claim_lease' ? { repo: 'code-notes' } : {};
          const result = await client.callTool({
            name: way,
            arguments: { session: home.id, key, ...args },
          });
          expect(JSON.stringify(result.content)).toContain(told);
          await client.close();
        }
      },
    );
  });

  /** A Copilot session holding vault's lease, broken by Nick after a Claude session met it. */
  function brokenCopilot() {
    const registered = service.register({
      platform: 'copilot',
      purpose: 'Notes',
      project: 'vault',
    });
    leases.claim(registered.session, 'vault', 'tool');
    start('claude', 'app-1', 'vault');
    const [dm] = dms();
    expect(leases.breakByButton(dm ? (breakBlock(dm) ?? '') : '', USER_ID)).toBe('broken');
    return registered;
  }

  it('tells a broken Copilot holder at its next claim_lease, once, without re-taking (#102)', async () => {
    const registered = brokenCopilot();
    const client = await connect('copilot');
    const claim = () =>
      client.callTool({
        name: 'claim_lease',
        arguments: { session: registered.session.id, key: registered.key },
      });
    const told = await claim();
    expect(told.structuredContent).toMatchObject({ repo: 'vault', held: false, broken: true });
    // Codex and Copilot read only structuredContent (#64).
    expect(JSON.stringify(told.structuredContent)).toContain('Nick broke your lease on vault');
    expect(leases.current('vault')).toBeUndefined();
    // Told once: the next claim takes the free lease.
    const again = await claim();
    expect(again.structuredContent).toMatchObject({ held: true, holder: registered.session.id });
    expect(JSON.stringify(again.structuredContent)).not.toContain('broke your lease');
    await client.close();
  });

  it('hands the broken-lease notice to a keyed check_inbox, once (#102)', async () => {
    const registered = brokenCopilot();
    const client = await connect('copilot');
    const inboxCall = (key?: string) =>
      client.callTool({
        name: 'check_inbox',
        arguments: { session: registered.session.id, ...(key ? { key } : {}) },
      });
    // Without the key, or with a wrong one, the call is refused (#66) and
    // nothing is handed over (anyone may know a session ID).
    const keyless = await inboxCall();
    expect(keyless.isError).toBe(true);
    expect(JSON.stringify(keyless)).not.toContain('broke your lease');
    const wrong = await inboxCall(`abk_${'x'.repeat(43)}`);
    expect(wrong.isError).toBe(true);
    expect(JSON.stringify(wrong)).not.toContain('broke your lease');
    const told = await inboxCall(registered.key);
    expect(told.structuredContent).toMatchObject({
      leaseBroken: { from: 'agent-bus', trust: 'agent-bus' },
    });
    expect(JSON.stringify(told.structuredContent)).toContain('Nick broke your lease on vault');
    expect(JSON.stringify(told.content)).toContain('Nick broke your lease on vault');
    expect(JSON.stringify((await inboxCall(registered.key)).structuredContent)).not.toContain(
      'leaseBroken',
    );
    // Already told, so a claim re-takes the free lease.
    const claimed = await client.callTool({
      name: 'claim_lease',
      arguments: { session: registered.session.id, key: registered.key },
    });
    expect(claimed.structuredContent).toMatchObject({ held: true });
    await client.close();
  });

  it('tells a second claimant who holds the lease', async () => {
    const holder = start('claude', 'app-1', 'vault');
    const registered = service.register({
      platform: 'copilot',
      purpose: 'Notes',
      project: 'vault',
    });
    const client = await connect('copilot');
    const result = await client.callTool({
      name: 'claim_lease',
      arguments: { session: registered.session.id, key: registered.key },
    });
    expect(result.structuredContent).toMatchObject({ held: false, holder: holder.id });
    expect(dms()).toHaveLength(1);
    await client.close();
  });

  it('keeps Codex Desktop fork helpers passive over POST /hook (#259)', async () => {
    const postHook = async (body: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${http.port}/hook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TOKENS.codex}`,
        },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { session: string; context?: string };
    };

    // Helper-first over HTTP: lease stays free for the interactive thread.
    const helperFirst = await postHook({
      event: 'SessionStart',
      appSessionId: 'http-helper-1',
      project: 'vault',
      source: 'fork',
    });
    expect(helperFirst.context).not.toContain('you hold the lease');
    expect(leases.current('vault')).toBeUndefined();

    const interactive = await postHook({
      event: 'SessionStart',
      appSessionId: 'http-interactive-1',
      project: 'vault',
      source: 'startup',
    });
    expect(interactive.context).toContain('you hold the lease on vault');
    expect(leases.current('vault')?.holder).toBe(interactive.session);

    // Interactive-first over HTTP: subsequent fork helper does not contend or DM.
    const helperSecond = await postHook({
      event: 'SessionStart',
      appSessionId: 'http-helper-2',
      project: 'vault',
      source: 'fork',
    });
    expect(helperSecond.context).toContain(
      `vault is leased to another session, ${interactive.session}`,
    );
    expect(helperSecond.context).not.toContain('Nick has been told');
    expect(leases.current('vault')?.holder).toBe(interactive.session);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);
  });

  it('keeps Codex Desktop ephemeral startup helpers passive over POST /hook (#259)', async () => {
    const postHook = async (body: Record<string, unknown>) => {
      const response = await fetch(`http://127.0.0.1:${http.port}/hook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TOKENS.codex}`,
        },
        body: JSON.stringify(body),
      });
      expect(response.status).toBe(200);
      return (await response.json()) as { session: string; context?: string };
    };

    const helperFirst = await postHook({
      event: 'SessionStart',
      appSessionId: 'http-ephemeral-1',
      project: 'vault',
      source: 'startup',
      ephemeral: true,
    });
    expect(helperFirst.context).not.toContain('you hold the lease');
    expect(helperFirst.context).toContain('ephemeral');
    expect(leases.current('vault')).toBeUndefined();

    const interactive = await postHook({
      event: 'SessionStart',
      appSessionId: 'http-persisted-1',
      project: 'vault',
      source: 'startup',
    });
    expect(interactive.context).toContain('you hold the lease on vault');
    expect(leases.current('vault')?.holder).toBe(interactive.session);

    const helperSecond = await postHook({
      event: 'SessionStart',
      appSessionId: 'http-ephemeral-2',
      project: 'vault',
      source: 'startup',
      ephemeral: true,
    });
    expect(helperSecond.context).toContain(
      `vault is leased to another session, ${interactive.session}`,
    );
    expect(helperSecond.context).not.toContain('Nick has been told');
    expect(leases.current('vault')?.holder).toBe(interactive.session);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);
  });

  it('rejects non-boolean ephemeral on POST /hook with HTTP 400 and no session or lease change (#259)', async () => {
    for (const invalid of ['true', 1]) {
      const response = await fetch(`http://127.0.0.1:${http.port}/hook`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${TOKENS.codex}`,
        },
        body: JSON.stringify({
          event: 'SessionStart',
          appSessionId: 'http-invalid-ephemeral',
          project: 'vault',
          source: 'startup',
          ephemeral: invalid,
        }),
      });
      expect(response.status).toBe(400);
    }
    expect(store.findByAppSession('codex', 'http-invalid-ephemeral')).toBeUndefined();
    expect(leases.current('vault')).toBeUndefined();
    expect(events('lease.claimed')).toEqual([]);
    expect(events('lease.contended')).toEqual([]);
    expect(dms()).toEqual([]);
  });
});

describe('the digest and config', () => {
  it('lists held leases', () => {
    const first = start('claude', 'app-1');
    const text = digestText({
      since: new Date(0),
      timeZone: 'America/Los_Angeles',
      items: [],
      questions: [],
      sessions: [],
      leases: leases.held(),
      sessionById: () => undefined,
    });
    expect(text).toContain('*Leases* (1)');
    expect(text).toContain(`\`code-notes\` held by \`${first.id}\``);
  });

  it('reads AGENT_BUS_LEASE_REPOS as project names', () => {
    const env = {
      SLACK_BOT_TOKEN: 'xoxb-test',
      SLACK_APP_TOKEN: 'xapp-test',
      SLACK_USER_ID: USER_ID,
      AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude,
      AGENT_BUS_TOKEN_CODEX: TOKENS.codex,
      AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot,
    };
    expect(loadBrokerConfig(env).leaseRepos).toEqual([]);
    expect(
      loadBrokerConfig({ ...env, AGENT_BUS_LEASE_REPOS: ' code-notes , vault-2 ,' }).leaseRepos,
    ).toEqual(['code-notes', 'vault-2']);
    // Names sessions could never report (projectSlug lowercases and keeps only
    // letters, digits and hyphens) fail at startup instead of leasing nothing.
    for (const bad of ['owner/repo', 'a b', '..', 'Code-Notes', 'code_notes', 'my.vault', 'misc']) {
      expect(() => loadBrokerConfig({ ...env, AGENT_BUS_LEASE_REPOS: bad })).toThrow(
        /AGENT_BUS_LEASE_REPOS/,
      );
    }
  });
});

describe('Copilot CLI sessions (#173)', () => {
  const cli = (event: string) =>
    service.hook('copilot', {
      event,
      appSessionId: 'cp-cli',
      project: 'code-notes',
      surface: 'cli',
    });

  it('claims the lease at SessionStart and releases it at SessionEnd', () => {
    const started = cli('SessionStart');
    expect(started.context).toContain('you hold the lease on code-notes');
    expect(leases.current('code-notes')?.holder).toBe(started.session);
    expect(cli('SessionEnd')).toEqual({ session: started.session, action: 'released' });
    expect(leases.current('code-notes')).toBeUndefined();
    // `--resume` keeps the app session ID and starts again, which claims again.
    expect(cli('SessionStart').context).toContain('you hold the lease on code-notes');
  });

  it('keeps the broken-lease notice past a prompt, whose output Copilot drops', () => {
    const started = cli('SessionStart');
    expect(leases.breakByButton(`code-notes|${started.session}`, USER_ID)).toBe('broken');
    expect(cli('UserPromptSubmit').context).toBeUndefined();
    expect(leases.takeBrokenNotice(sessionOf(started.session))).toContain('broke your lease');
    expect(leases.takeBrokenNotice(sessionOf(started.session))).toBeUndefined();
  });
});

describe('Copilot Desktop hook sessions (#173, P5-3)', () => {
  // No `surface`: a Copilot hook without `--surface cli` stays `desktop`.
  const desktop = (event: string) =>
    service.hook('copilot', { event, appSessionId: 'cp-desktop', project: 'code-notes' });

  it('never claims a lease from its hooks, so a CLI session gets it', () => {
    expect(desktop('SessionStart').context).toBeUndefined();
    expect(desktop('UserPromptSubmit').context).toBeUndefined();
    expect(leases.current('code-notes')).toBeUndefined();
    const cli = start('copilot', 'cp-cli-2', 'code-notes', { surface: 'cli' });
    expect(leases.current('code-notes')?.holder).toBe(cli.id);
  });

  it('keeps a lease claimed by hand through SessionEnd, and its broken notice past a prompt', () => {
    const { session } = desktop('SessionStart');
    expect(leases.claim(sessionOf(session), 'code-notes', 'tool').held).toBe(true);
    expect(desktop('SessionEnd')).toEqual({ session, action: 'ignored' });
    expect(leases.current('code-notes')?.holder).toBe(session);
    expect(leases.breakByButton(`code-notes|${session}`, USER_ID)).toBe('broken');
    expect(desktop('UserPromptSubmit').context).toBeUndefined();
    expect(leases.takeBrokenNotice(sessionOf(session))).toContain('broke your lease');
  });
});

describe('Antigravity CLI sessions (#173)', () => {
  it('claims at SessionStart like the app, and warns the app session that comes second', () => {
    const cli = start('antigravity', 'agy-cli', 'code-notes', { surface: 'cli' });
    const app = start('antigravity', 'agy-app');
    expect(cli.context).toContain('you hold the lease on code-notes');
    expect(app.context).toContain(`code-notes is leased to another session, ${cli.id}`);
  });
});
