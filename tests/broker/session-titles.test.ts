import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { BusService, sessionContext, urgentText } from '../../src/broker/service.ts';
import { Store, type SessionRecord } from '../../src/broker/store.ts';
import { mintSessionKey } from '../../src/shared/session-key.ts';

let store: Store;
let service: BusService;

beforeEach(() => {
  store = new Store(':memory:');
  service = new BusService(store, { kick: () => undefined });
});

afterEach(() => store.close());

function session(overrides: Partial<SessionRecord> = {}): SessionRecord {
  const { session: created } = service.register({
    platform: 'claude',
    purpose: 'Titles',
    project: 'clankers',
  });
  return { ...created, ...overrides };
}

describe('the title request in a session context (#479)', () => {
  it('asks a Claude desktop session to title itself with its short bus ID first', () => {
    const record = session();
    const shortId = record.id.split('/').at(-1);
    const context = sessionContext(record, mintSessionKey());
    expect(context).toContain('set_session_title');
    expect(context).toContain('`session_id: "self"`');
    expect(context).toContain(`\`${shortId} · <repo> #<issue>: <task>\``);
  });

  it.each([
    ['another platform', { platform: 'codex' }],
    ['a CLI session', { surface: 'cli' }],
    ['a worker', { surface: 'worker' }],
  ] satisfies [string, Partial<SessionRecord>][])('asks nothing of %s', (_, overrides) => {
    const context = sessionContext(session(overrides), mintSessionKey());
    expect(context).toContain('bus ID is');
    expect(context).not.toContain('set_session_title');
  });
});

describe('the task next to the bus ID in urgent posts (#479)', () => {
  const firstLine = (purpose: string | null): string => {
    const record = session({ purpose });
    return urgentText(record, 'body').split('\n')[0]?.replace(record.id, 'ID') ?? '';
  };

  it('shows the purpose on one line with Slack markup escaped', () => {
    expect(firstLine('<!channel> see\n<https://x.test|here> & there')).toBe(
      ':rotating_light: `ID` (&lt;!channel&gt; see &lt;https://x.test|here&gt; &amp; there) needs you',
    );
  });

  it('cuts a long purpose at 80 characters without splitting one', () => {
    expect(firstLine('🚲'.repeat(81))).toBe(
      `:rotating_light: \`ID\` (${'🚲'.repeat(79)}…) needs you`,
    );
    expect(firstLine('a'.repeat(80))).toContain(`(${'a'.repeat(80)})`);
  });

  it('redacts a session key, even one the cut would have split', () => {
    const key = mintSessionKey();
    const line = firstLine(`${'a'.repeat(60)} ${key}`);
    expect(line).not.toContain(key.slice(0, 12));
  });

  it.each([null, '', ' \n '])('adds nothing for the purpose %j', (purpose) => {
    expect(firstLine(purpose)).toBe(':rotating_light: `ID` needs you');
  });
});
