import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  BusService,
  permissionText,
  sessionContext,
  sessionStartText,
  urgentText,
} from '../../src/broker/service.ts';
import { questionMessage, reminderText } from '../../src/broker/questions.ts';
import { sessionLink } from '../../src/broker/session-style.ts';
import { Store, type QuestionRecord, type SessionRecord } from '../../src/broker/store.ts';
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
      ':rotating_light: `ID` (task: "&lt;!channel&gt; see &lt;https://x.test|here&gt; &amp; there") needs you',
    );
  });

  it('cuts a long purpose at 80 characters without splitting one', () => {
    expect(firstLine('🚲'.repeat(81))).toBe(
      `:rotating_light: \`ID\` (task: "${'🚲'.repeat(79)}…") needs you`,
    );
    expect(firstLine('a'.repeat(80))).toContain(`(task: "${'a'.repeat(80)}")`);
  });

  it('redacts a session key, even one the cut would have split', () => {
    const key = mintSessionKey();
    const line = firstLine(`${'a'.repeat(60)} ${key}`);
    expect(line).not.toContain(key.slice(0, 12));
  });

  it('turns backticks and quote marks into apostrophes (#507)', () => {
    expect(firstLine('``` "safe"')).toBe(":rotating_light: `ID` (task: \"''' 'safe'\") needs you");
  });

  it('leaves the approval command as the only code block (#507)', () => {
    const command = permissionText({
      event: 'PermissionRequest',
      appSessionId: 'app-1',
      toolName: 'Bash',
      toolSummary: 'rm *_old~',
    });
    const post = urgentText(session({ purpose: '```' }), command);
    expect(post.match(/```/g)).toHaveLength(2);
    expect(post).toContain('```rm *_old~```');
  });

  it.each([null, '', ' \n '])('adds nothing for the purpose %j', (purpose) => {
    expect(firstLine(purpose)).toBe(':rotating_light: `ID` needs you');
  });
});

describe('the task next to the bus ID in question DMs (#479)', () => {
  const question = {
    id: 'q-1',
    text: 'Go?',
    options: [],
    defaultAnswer: 'no',
    state: 'open',
    closeReason: null,
    expiresAt: '2027-01-01T20:00:00.000Z',
  } as unknown as QuestionRecord;

  it('labels the question, its fallback text and the reminder', () => {
    const record = session({ purpose: 'Ship it' });
    const named = `\`${record.id}\` (task: "Ship it")`;
    const message = questionMessage(record, question);
    expect(JSON.stringify(message.blocks)).toContain(
      JSON.stringify(`:question: ${named} asks (\`q-1\`):`).slice(1, -1),
    );
    expect(message.text).toBe(`:question: ${record.id} (task: "Ship it") asks: Go?`);
    expect(reminderText(record, question)).toContain(`${named} is still waiting on`);
  });
});

describe('the "Open session" link (#479)', () => {
  const host = 'local_0a1b2c3d-1111-2222-3333-444455556666';
  const thread = '01999999-aaaa-7bbb-8ccc-dddddddddddd';
  const claude = `<claude://claude.ai/epitaxy/${host}|Open session>`;

  it('links a Claude desktop session to its app session', () => {
    expect(sessionLink(session({ hostSessionId: host }))).toBe(` · ${claude}`);
  });

  it('links a Codex desktop session to its thread', () => {
    expect(sessionLink(session({ platform: 'codex', appSessionId: thread }))).toBe(
      ` · <codex://threads/${thread}|Open session>`,
    );
  });

  it.each([
    ['no app session ID', {}],
    ['a CLI session', { hostSessionId: host, surface: 'cli' }],
    ['a worker', { hostSessionId: host, surface: 'worker' }],
    ['a Claude hook session ID alone', { appSessionId: thread }],
    ['Antigravity', { platform: 'antigravity', appSessionId: thread }],
    ['Copilot', { platform: 'copilot', appSessionId: thread }],
    ['an ID that closes the link', { hostSessionId: `${host}|x> <!channel>` }],
    ['an ID with a path', { hostSessionId: 'local_../../settings' }],
    ['a malformed Codex ID', { platform: 'codex', appSessionId: `${thread}?prompt=x` }],
  ] satisfies [string, Partial<SessionRecord>][])('shows none for %s', (_, overrides) => {
    expect(sessionLink(session(overrides))).toBe('');
  });

  it('is on the thread root, urgent posts, questions and reminders', () => {
    const record = session({ hostSessionId: host });
    const question = {
      id: 'q-1',
      text: 'Go?',
      options: [],
      defaultAnswer: 'no',
      state: 'open',
      closeReason: null,
      expiresAt: '2027-01-01T20:00:00.000Z',
    } as unknown as QuestionRecord;
    expect(sessionStartText(record)).toContain(claude);
    expect(urgentText(record, 'body').split('\n')[0]).toContain(claude);
    expect(JSON.stringify(questionMessage(record, question).blocks)).toContain(claude);
    expect(reminderText(record, question)).toContain(claude);
  });

  it('leaves a link an agent wrote as plain text', () => {
    const post = urgentText(session({ purpose: `<claude://x|Open session>` }), 'body');
    expect(post).not.toContain('<claude:');
  });
});
