import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BusService } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import { mintSessionKey, redactSessionKeys } from '../../src/shared/session-key.ts';

let store: Store;
let service: BusService;
let key: string;

beforeEach(() => {
  store = new Store(':memory:');
  service = new BusService(store, { kick: () => undefined });
  key = mintSessionKey();
});

afterEach(() => store.close());

function outboxText(): string {
  return JSON.stringify(store.db.prepare('SELECT text, blocks FROM outbox').all());
}

describe('no session key reaches Slack (#107)', () => {
  it('blanks every key in text, and leaves other text alone', () => {
    const other = mintSessionKey();
    expect(redactSessionKeys(`a ${key} b ${other}`)).toBe('a abk_[hidden] b abk_[hidden]');
    expect(redactSessionKeys('abk_ alone, or abk_short')).toBe('abk_ alone, or abk_short');
  });

  it('blanks a key in an agent message (notify_human)', () => {
    const registered = service.register({ platform: 'claude', purpose: 'K', project: 'clankers' });
    const { session } = registered;
    service.notify({
      platform: 'claude',
      session: session.id,
      key: registered.key,
      text: `my key is ${key}`,
      urgency: 'urgent',
    });
    expect(outboxText()).not.toContain(key);
    expect(outboxText()).toContain('abk_[hidden]');
  });

  it("blanks a key in a Stop post's last message", () => {
    service.hook('claude', {
      event: 'Stop',
      appSessionId: 'app-1',
      project: 'clankers',
      lastMessage: `Done. (key ${key})`,
    });
    expect(outboxText()).not.toContain(key);
  });

  it('blanks a key in posts, blocks, rewrites and edits', () => {
    const post = store.enqueue({
      target: 'agents',
      text: `t ${key}`,
      blocks: [{ type: 'section', text: { type: 'mrkdwn', text: key } }],
    });
    store.updateQueuedPost(post.id, `rewritten ${key}`, [{ type: 'context', text: key }]);
    store.enqueueEdit({ channel: 'D1', ts: '1.1', text: `edit ${key}`, blocks: [{ text: key }] });
    expect(outboxText()).not.toContain(key);
    // The blocks stay valid JSON.
    expect(store.getPost(post.id)?.blocks).toEqual([{ type: 'context', text: 'abk_[hidden]' }]);
  });
});
