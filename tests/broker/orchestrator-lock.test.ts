import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App } from '@slack/bolt';
import { registerOrchestratorActions } from '../../src/broker/slack/inbound.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OrchestratorLock } from '../../src/broker/orchestrator-lock.ts';
import { LEASE_IDLE_MS, Store } from '../../src/broker/store.ts';

const a = 'codex/x/0001';
const b = 'codex/x/0002';
const owner = 'owner';
const queue = { kick: vi.fn() };
let time = 0;
const now = () => new Date(time);
let store: Store;
let lock: OrchestratorLock;
let dir: string;
function open() {
  store = new Store(join(dir, 'broker.db'), { now });
  lock = new OrchestratorLock(store, queue, now);
}
beforeEach(() => {
  time = Date.parse('2026-12-26T20:00:00Z');
  dir = mkdtempSync(join(tmpdir(), 'lock-'));
  open();
  for (const id of [a, b]) {
    store.insertSession({
      id,
      platform: 'codex',
      project: 'x',
      branch: null,
      purpose: 'lock test',
      channel: 'proj-x',
    });
    store.setSessionKeyHash(id, 'fixture');
  }
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function button(post: number) {
  const actions = store.getPost(post)?.blocks?.[1] as {
    block_id: string;
    elements: { action_id: string }[];
  };
  return (user = owner) =>
    lock.click(actions.elements[0]?.action_id ?? '', actions.block_id, user, owner);
}

it('serializes competing connections and refuses release from another holder or an old epoch', async () => {
  const other = new Store(join(dir, 'broker.db'), { now });
  try {
    const second = new OrchestratorLock(other, queue, now);
    const results = await Promise.all([
      Promise.resolve().then(() => lock.take(a)),
      Promise.resolve().then(() => second.take(b)),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual(['busy', 'held']);
    expect(second.current()).toEqual({ holder: a, epoch: 1 });
    expect(lock.take(a).epoch).toBe(1);
    expect(store.getPost(2)).toBeUndefined();
    expect(second.release(b, 1)).toBe(false);
    expect(lock.release(a, 1)).toBe(true);
    expect(second.take(a).epoch).toBe(2);
    expect(lock.release(a, 1)).toBe(false);
    expect(button(1)()).toContain('stale');
    expect(lock.current().holder).toBe(a);
  } finally {
    other.close();
  }
});

it('renews on holder activity only and never revives an expired term', () => {
  lock.take(a);
  time += LEASE_IDLE_MS - 1;
  store.touchSession(a);
  time += LEASE_IDLE_MS - 1;
  store.touchSession(b);
  expect(lock.current().holder).toBe(a);
  time++;
  store.touchSession(a);
  expect(lock.current().holder).toBeNull();
  expect(lock.release(a, 1)).toBe(false);
  expect(lock.take(b)).toMatchObject({ epoch: 2, holder: b });
});

it('persists the gate through restart and binds a human click to just the displayed candidate', () => {
  lock.take(a);
  const stop = button(1);
  expect(stop('other')).toContain('Only');
  expect(lock.current().holder).toBe(a);
  expect(stop()).toContain('broken');
  expect(lock.release(a, 1)).toBe(false);
  expect(lock.take(b).status).toBe('approval_required');
  lock.take(a);
  expect(store.getPost(3)).toBeUndefined();
  store.close();
  open();
  const allow = button(2);
  expect(allow('other')).toContain('Only');
  expect(lock.current().holder).toBeNull();
  expect(allow()).toContain('Approved');
  expect(lock.current()).toEqual({ holder: b, epoch: 2 });
  expect(stop()).toContain('stale');
  expect(lock.release(b, 2)).toBe(true);
  expect(allow()).toContain('stale');
  expect(lock.take(a).epoch).toBe(3);
});

it('keeps requiring a click after expiry and key changes', () => {
  lock.take(a);
  button(1)();
  lock.take(a);
  time += 600000;
  expect(button(2)()).toContain('stale');
  lock.take(b);
  store.setSessionKeyHash(b, 'replacement');
  expect(button(3)()).toContain('stale');
  expect(lock.take(a).status).toBe('approval_required');
  store.clearSessionKey(a);
  expect(button(4)()).toContain('stale');
  expect(lock.current().holder).toBeNull();
});

it('rolls back a take if the notification cannot be queued', () => {
  store.db.exec(
    "CREATE TRIGGER reject_post BEFORE INSERT ON outbox BEGIN SELECT RAISE(ABORT, 'offline'); END",
  );
  expect(() => lock.take(a)).toThrow('offline');
  expect(lock.current()).toEqual({ holder: null, epoch: 0 });
});

it('checks both Slack buttons at the Bolt boundary and audits refusals without payloads', async () => {
  type Handler = (args: object) => Promise<void>;
  const handlers: Handler[] = [];
  const app = { action: (_pattern: RegExp, handler: Handler) => handlers.push(handler) };
  registerOrchestratorActions(app as unknown as App, lock, owner, silentLogger);
  expect(handlers).toHaveLength(1);

  async function press(post: number, user: string, override: Record<string, unknown> = {}) {
    const block = store.getPost(post)?.blocks?.[1] as {
      block_id: string;
      elements: { action_id: string; value: string }[];
    };
    const ack = vi.fn().mockResolvedValue(undefined);
    const handler = handlers[0];
    if (!handler) throw new Error('No lock handler registered');
    await handler({
      ack,
      body: { user: { id: user } },
      action: { type: 'button', block_id: block.block_id, ...block.elements[0], ...override },
      respond: vi.fn().mockResolvedValue(undefined),
    });
    expect(ack).toHaveBeenCalledOnce();
  }

  lock.take(a);
  await press(1, 'outsider');
  await press(1, owner, { type: 'select' });
  await press(1, owner, { block_id: undefined });
  await press(1, owner, { value: 'private-text' });
  expect(lock.current().holder).toBe(a);
  await press(1, owner);
  expect(lock.take(b).status).toBe('approval_required');
  await press(2, 'outsider');
  await press(2, owner, { value: 'private-text' });
  expect(lock.take(a).status).toBe('approval_required');
  expect(lock.current().holder).toBeNull();
  await press(2, owner);
  expect(lock.current()).toEqual({ holder: b, epoch: 2 });
  await press(1, owner);
  expect(lock.current().holder).toBe(b);
  const rows = store.db
    .prepare("SELECT data FROM events WHERE kind = 'orchestrator.rejected' ORDER BY id")
    .all();
  expect(rows.map((row) => JSON.parse(String(row.data)) as unknown)).toEqual(
    [
      'wrong_user',
      'invalid_button',
      'invalid_button',
      'invalid_button',
      'wrong_user',
      'invalid_button',
      'stale',
    ].map((reason) => ({ reason })),
  );
});
