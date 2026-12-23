import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Store } from '../../src/broker/store.ts';
import type { Platform } from '../../src/shared/platform.ts';

const MINUTE = 60_000;
const OPEN_TURN_MS = 6 * 60 * MINUTE;
const FROM = Date.parse('2026-11-22T20:00:00.000Z');
const TO = FROM + 30 * MINUTE;
const iso = (ms: number) => new Date(ms).toISOString();

/** The query `activeSessions` replaced (#359): slow, but plainly the rule. */
const REFERENCE = `
  SELECT session_id FROM events
  WHERE platform = ?1 AND kind IN ('hook', 'hook.subagent_start', 'session.used', 'budget.reading')
    AND at >= ?2 AND at <= ?3 AND session_id IS NOT NULL
  UNION
  SELECT session_id FROM events
  WHERE id IN (
      SELECT MAX(id) FROM events
      WHERE platform = ?1 AND kind IN ('hook', 'hook.subagent_start') AND at >= ?4 AND at < ?2
        AND session_id IS NOT NULL
      GROUP BY session_id)
    AND NOT CASE json_extract(data, '$.event')
      WHEN 'SessionEnd' THEN 1
      WHEN 'Stop' THEN COALESCE(json_extract(data, '$.action'), '') <> 'blocked'
        AND json_extract(data, '$.subagent') IS NULL
      WHEN 'SessionStart' THEN COALESCE(json_extract(data, '$.source'), '') <> 'compact'
      ELSE 0 END
  UNION
  SELECT session_id FROM worker_runs
  WHERE platform = ?1 AND started_at <= ?3 AND (ended_at IS NULL OR ended_at >= ?2)
  ORDER BY session_id`;

const KINDS: [kind: string, data: Record<string, unknown>][] = [
  ['hook', { event: 'UserPromptSubmit' }],
  ['hook', { event: 'PostToolUse', action: 'none' }],
  ['hook', { event: 'Stop', action: 'none' }],
  ['hook', { event: 'Stop', action: 'blocked' }],
  ['hook', { event: 'Stop', subagent: true }],
  ['hook', { event: 'SessionEnd' }],
  ['hook', { event: 'SessionStart', source: 'startup' }],
  ['hook', { event: 'SessionStart', source: 'compact' }],
  ['hook.subagent_start', { source: 'compact' }],
  ['session.used', {}],
  ['budget.reading', {}],
];

describe('Store.activeSessions (#359)', () => {
  let store: Store;
  let now: number;

  beforeEach(() => {
    now = FROM;
    store = new Store(':memory:', { now: () => new Date(now) });
  });
  afterEach(() => store.close());

  function session(id: string, platform: Platform = 'codex'): string {
    const place = { project: 'clankers', branch: 'main', channel: 'proj-clankers' };
    store.insertSession({ id, platform, purpose: null, ...place });
    return id;
  }

  function add(at: number, sessionId: string, kind: string, data: Record<string, unknown>): void {
    now = at;
    const platform = sessionId.split('/')[0] as Platform;
    store.appendEvent({ kind, platform, sessionId, data });
  }

  const active = (platform: Platform, from = FROM, to = TO) =>
    store.activeSessions(platform, iso(from), iso(to), OPEN_TURN_MS);
  const reference = (platform: Platform, from = FROM, to = TO) =>
    store.db
      .prepare(REFERENCE)
      .all(platform, iso(from), iso(to), iso(from - OPEN_TURN_MS))
      .map((row) => String(row.session_id));

  const prompt = { event: 'UserPromptSubmit' };
  const stop = { event: 'Stop', action: 'none' };
  it.each<[string, [number, string, Record<string, unknown>][], boolean]>([
    ['a turn begun exactly 6 hours before', [[FROM - OPEN_TURN_MS, 'hook', prompt]], true],
    ['a turn begun 1 ms earlier', [[FROM - OPEN_TURN_MS - 1, 'hook', prompt]], false],
    ['an open turn 1 ms before', [[FROM - 1, 'hook', prompt]], true],
    ['a Stop in the same millisecond, second', [[FROM - 1, 'hook', prompt], [FROM - 1, 'hook', stop]], false], // prettier-ignore
    ['a Stop in the same millisecond, first', [[FROM - 1, 'hook', stop], [FROM - 1, 'hook', prompt]], true], // prettier-ignore
    ['a compaction tied after a Stop', [[FROM - 1, 'hook', stop], [FROM - 1, 'hook.subagent_start', {}]], true], // prettier-ignore
    ['a Stop tied after a compaction', [[FROM - 1, 'hook.subagent_start', {}], [FROM - 1, 'hook', stop]], false], // prettier-ignore
    ['a session that ended', [[FROM - 2, 'hook', prompt], [FROM - 1, 'hook', { event: 'SessionEnd' }]], false], // prettier-ignore
    ['a prompt after a Stop, the clock stepping back between', [[FROM - 1, 'hook', stop], [FROM - 8_001, 'hook', prompt]], true], // prettier-ignore
    ['a Stop after a prompt, the clock stepping back between', [[FROM - 1, 'hook', prompt], [FROM - 8_001, 'hook', stop]], false], // prettier-ignore
    ['a compaction after a Stop, the clock stepping back between', [[FROM - 1, 'hook', stop], [FROM - 8_001, 'hook.subagent_start', {}]], true], // prettier-ignore
    ['a Stop exactly at the start', [[FROM, 'hook', stop]], true],
    ['a Stop exactly at the end', [[TO, 'hook', stop]], true],
    ['a turn begun just after the end', [[TO + 1, 'hook', prompt]], false],
  ])('agrees with the plain query on %s', (_what, events, isActive) => {
    const id = session('codex/clankers/aaaa');
    for (const [at, kind, data] of events) add(at, id, kind, data);
    expect(active('codex')).toEqual(isActive ? [id] : []);
    expect(active('codex')).toEqual(reference('codex'));
  });

  it('agrees with the plain query on 6,000 mixed events', () => {
    let seed = 359;
    const pick = (n: number) => (seed = (seed * 48_271) % 2_147_483_647) % n;
    const ids = Array.from({ length: 40 }, (_, i) =>
      session(
        `${i % 4 === 0 ? 'claude' : 'codex'}/p/${String(i)}`,
        i % 4 === 0 ? 'claude' : 'codex',
      ),
    );
    // 24 hours of events, many sharing a millisecond, with sessions falling quiet in turn
    // and the clock running 2 minutes behind for a fifth of them.
    const start = FROM - 12 * 60 * MINUTE;
    for (let i = 0; i < 6_000; i += 1) {
      const at = start + Math.floor(i / 3) * 43_200 - (i % 50 < 10 ? 2 * MINUTE : 0);
      const id = ids[(Math.floor(i / 600) * 4 + pick(12)) % ids.length];
      const [kind, data] = KINDS[pick(KINDS.length)] ?? [];
      if (id && kind && data) add(at, id, kind, data);
    }
    let midTurn = 0;
    for (let i = 0; i < 96; i += 1) {
      // Every other window starts exactly on an event's time.
      const from = start + i * 20 * 43_200 + (i % 2) * 7;
      for (const platform of ['codex', 'claude'] as const) {
        const to = from + pick(40) * MINUTE;
        const found = active(platform, from, to);
        expect(found).toEqual(reference(platform, from, to));
        midTurn += active(platform, from, from).length;
      }
    }
    expect(midTurn).toBeGreaterThan(200);
  });
});
