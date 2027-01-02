import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { App } from '@slack/bolt';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitHubApi, PullRequestHead } from '../../src/broker/github.ts';
import { closingQuestion, IDLE_REPLIES, IdleAlerts } from '../../src/broker/idle-alerts.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker as startRealBroker } from '../../src/broker/main.ts';
import { BusService, LIMITS, type HookInput } from '../../src/broker/service.ts';
import { registerIdleActions, toIdleClick } from '../../src/broker/slack/inbound.ts';
import { DM_TARGET, Store } from '../../src/broker/store.ts';
import { TaskStore } from '../../src/broker/task-store.ts';
import { extractHookRequest } from '../../src/cli/hook-extract.ts';
import { clipMessage } from '../../src/shared/hook-protocol.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { hashSessionKey, mintSessionKey } from '../../src/shared/session-key.ts';
import { FakeSlack, holdTask, TOKENS, USER_ID } from './fakes.ts';

/** #341: a session idle on a question to me gets me a DM, even if the agent forgot to ask. */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const ASKS = 'The PR is ready.\n\nShould I merge it?';

let now: Date;
let store: Store;
let service: BusService;
let alerts: IdleAlerts;
let edits: { ts: string; text: string; blocks: unknown[] }[];
let getPullRequest: ReturnType<typeof vi.fn<GitHubApi['getPullRequest']>>;

/** A broker (re)started on the current database. */
function startBroker(): void {
  service = new BusService(store, { kick: () => undefined }, () => now);
  alerts = new IdleAlerts({
    store,
    queue: { kick: () => undefined },
    allowed: (session) => service.urgentDmAllowed(session, 'idle_alert'),
    humanUserId: USER_ID,
    editor: { update: (_channel, ts, text, blocks) => edits.push({ ts, text, blocks }) },
    github: { getPullRequest },
    repos: ['octo/gears'],
    log: silentLogger,
    now: () => now,
    timeZone: 'UTC',
  });
  service.useIdleAlerts(alerts);
}

beforeEach(() => {
  now = new Date('2026-11-17T12:00:00Z');
  store = new Store(':memory:', { now: () => now });
  edits = [];
  getPullRequest = vi.fn<GitHubApi['getPullRequest']>(() => Promise.resolve(null));
  startBroker();
});

afterEach(() => store.close());

function hook(event: string, extra: Partial<HookInput> = {}, platform: Platform = 'claude') {
  return service.hook(platform, { event, appSessionId: 'app-1', project: 'demo', ...extra });
}

function stop(lastMessage: string | undefined = ASKS, extra: Partial<HookInput> = {}) {
  return hook('Stop', { lastMessage, ...extra }).session;
}

function dms() {
  return store.db
    .prepare(
      "SELECT id, text, blocks, state FROM outbox WHERE target = ? AND text LIKE '%Its turn ended%'",
    )
    .all(DM_TARGET) as { id: number; text: string; blocks: string; state: string }[];
}

/** Lets time pass, ticks, delivers what was queued to "Slack"; returns the DMs sent by this tick. */
function pass(ms: number, deliver = true): number {
  now = new Date(now.getTime() + ms);
  const sent = alerts.tick();
  if (deliver) {
    for (const dm of dms().filter(({ state }) => state === 'queued')) {
      store.markSent(dm.id, 'D1', `ts-${dm.id}`);
    }
  }
  return sent;
}

function states(): string[] {
  const rows = store.db.prepare('SELECT state FROM idle_alerts ORDER BY id').all();
  return rows.map((row) => String(row.state));
}

function keyFor(session: string): string {
  const key = mintSessionKey();
  store.setSessionKeyHash(session, hashSessionKey(key));
  return key;
}

describe('closingQuestion', () => {
  it.each([
    ['Done.\n\nMerge it?', 'Merge it?'],
    ['Which one?\n- A\n- B', 'Which one?\n- A\n- B'],
    ['**Merge it?**', '**Merge it?**'],
    ['Keep it (yes/no?)', 'Keep it (yes/no?)'],
    ['よい？', 'よい？'],
    // It ends with a mark when options, or more than plain advice, are left out (#490).
    ['Which one?\n\n1. A\n2. B', 'Which one? …'],
    ['Merge now?\n\nI recommend yes.', 'Merge now?'],
    ['Merge now?\n\n- A: yes\n  now\n- B: no\n\n**Recommended:** A.', 'Merge now? …'],
    [`${'x'.repeat(400)}\nMerge it?`, 'Merge it?'],
    [`${'x'.repeat(400)}?`, `…${'x'.repeat(298)}?`],
    ['Should I merge it? (yes/no)', 'Should I merge it? (yes/no)'],
    ['**Merge it?** [y/n]', '**Merge it?** [y/n]'],
    ['Merge now?\n\n**Option A:** merge\n\n**Option B:** wait', 'Merge now? …'],
    ['Merge now?\n\n**Option A (recommended)**: merge\n\nOption B: wait', 'Merge now? …'],
    ['Run this?\n\n```sh\nnpm ci\n```', 'Run this?'],
    ['Merge it?\n- A\n- B\n```npm ci```', 'Merge it?\n- A\n- B\n```npm ci```'],
    ['Merge now?\n\nI recommend merging. Also tell me the region.', 'Merge now? …'],
    [`Merge now?\n1. ${'x'.repeat(400)}`, 'Merge now? …'],
    [`${'x'.repeat(299)}?\n\n- A\n- B`, `…${'x'.repeat(296)}? …`],
    // Something above it was left out that asks me too (#490).
    ['Which region?\n\nMerge it?', '…Merge it?'],
    ['Tell me the region.\n\nMerge it?', '…Merge it?'],
    ['Deploy to prod too? I would suggest yes.\n\nMerge it?', '…Merge it?'],
    [`Deploy too? I would.\n${'x'.repeat(400)}\nMerge it?`, '…Merge it?'],
    ['Run `deploy?`\n\nMerge it?', '…Merge it?'],
    ['Should I deploy first, or\n\nmerge it?', '…merge it?'],
    ['Should I deploy first,\n\nor merge it?', '…or merge it?'],
    ['I can do one of two things:\n\nDeploy first.\n\nMerge it?', '…Merge it?'],
    ['**Two ways:**\n\nDeploy first.\n\nMerge it?', '…Merge it?'],
    ['One question:\n\nMerge it?', 'Merge it?'],
    ['## What changed?\n\nA fix:\n\n- One\n\nMerge it?', 'Merge it?'],
    ['Merge it?\n\nI recommend merging\n- and deploying\n- or staging only', 'Merge it? …'],
    [`Which region?\n${'x'.repeat(400)}\nMerge it?`, '…Merge it?'],
    [`Tell me the region.\n${'x'.repeat(400)}\nMerge it?`, '…Merge it?'],
    [clipMessage(`${'x'.repeat(3000)}\n\nMerge it?`), '…Merge it?'],
    ['Waiting for CI… green.\n\nMerge it?', 'Merge it?'],
    ['I fixed the crash, which was in the parser.\n\nMerge it?', 'Merge it?'],
    [`Which region?\n\n${'x'.repeat(299)}?`, `…${'x'.repeat(298)}?`],
    // Cut inside a code block: the first fence closes it.
    ['x…code\n```\n\nRun this?\n\n```sh\nnpm ci\n```', 'Run this?'],
  ])('finds the question in %j', (message, question) => {
    expect(closingQuestion(message)).toBe(question);
  });

  it.each([
    'Done.',
    'Why? Because.',
    'Is it?\n\nYes, done.',
    'Is it?\n\nNo. I kept it.',
    '- a\n- b',
    '',
    undefined,
    'https://x.test/?a=1',
    ' \n\n ',
    'Why? (It was slow.)',
    'All merged.\n\n## What changed?\n\n- Fixed a\n- Fixed b',
    'Done.\n\n```\nMerge it?\n```',
    'Done.\n\n~~~\nMerge it?\n\n- a\n~~~',
  ])('takes %j as finished', (message) => {
    expect(closingQuestion(message)).toBeUndefined();
  });
});

describe('the timer', () => {
  it('DMs me after 5 minutes, naming the session and the question, then every 30', () => {
    const session = stop();
    expect(pass(5 * MINUTE - 1)).toBe(0);
    expect(pass(1)).toBe(1);
    expect(dms()[0]?.text).toContain(`\`${session}\` needs you`);
    expect(dms()[0]?.text).toContain('> Should I merge it?');
    expect(pass(29 * MINUTE)).toBe(0);
    expect(pass(MINUTE)).toBe(1);
    // The earlier DM loses its buttons.
    expect(JSON.stringify(edits.at(-1)?.blocks)).not.toContain('agentbus_idle');
    expect(pass(30 * MINUTE)).toBe(1);
  });

  it.each([
    ['a finished turn', 'All merged.'],
    ['a turn waiting on its own workers', 'Two workers are building it; I will report back.'],
    ['a stop with no message (Antigravity)', undefined],
  ])('stays quiet for %s', (_name, message) => {
    hook('Stop', { lastMessage: message });
    expect(pass(HOUR)).toBe(0);
    expect(states()).toEqual([]);
  });

  it('starts afresh when the session stops on another question', () => {
    stop();
    pass(4 * MINUTE);
    stop('Or close it?');
    expect(pass(4 * MINUTE)).toBe(0);
    expect(pass(MINUTE)).toBe(1);
    expect(dms()[0]?.text).toContain('Or close it?');
  });

  it.each(['UserPromptSubmit', 'PermissionRequest', 'SessionStart', 'SessionEnd'])(
    '%s ends it, and the DM says so',
    (event) => {
      stop();
      pass(5 * MINUTE);
      hook(event);
      expect(edits).toHaveLength(1);
      expect(JSON.stringify(edits[0]?.blocks)).not.toContain('agentbus_idle');
      expect(pass(HOUR)).toBe(0);
    },
  );

  // Claude's completion hooks run in the background, so one can be late (#465).
  it.each(['PostToolUse', 'PostToolUseFailure'])('a Claude %s leaves it', (event) => {
    stop();
    pass(5 * MINUTE);
    hook(event);
    expect(edits).toHaveLength(0);
    expect(states()).not.toContain('moved');
  });

  it('a Codex PostToolUse ends it', () => {
    hook('Stop', { lastMessage: ASKS }, 'codex');
    pass(5 * MINUTE);
    hook('PostToolUse', {}, 'codex');
    expect(edits).toHaveLength(1);
  });

  it('a finished turn or a keyed tool call ends it', () => {
    const session = stop();
    stop('All done.');
    expect(states()).toEqual(['moved']);
    stop();
    service.notify({
      platform: 'claude',
      session,
      key: keyFor(session),
      text: 'x',
      urgency: 'fyi',
    });
    expect(states()).toEqual(['moved', 'moved']);
  });

  it('an idle notification or a background subagent is not activity', () => {
    stop();
    hook('PostToolUse', { toolName: 'Read', subagent: true });
    hook('Notification', { notificationType: 'idle_prompt' });
    expect(pass(5 * MINUTE)).toBe(1);
  });

  it('a stop blocked by my replies does not arm it', () => {
    stop();
    service.hook(
      'claude',
      { event: 'Stop', appSessionId: 'app-1', project: 'demo', lastMessage: ASKS },
      () => 'Nick replied: yes',
    );
    expect(pass(HOUR)).toBe(0);
  });

  it('ignores broker workers and Codex Desktop helpers', () => {
    const worker = service.registerWorker({ platform: 'claude', project: 'demo', taskId: 't' });
    store.db
      .prepare("UPDATE sessions SET app_session_id = 'worker-app' WHERE id = ?")
      .run(worker.session.id);
    expect(stop(ASKS, { appSessionId: 'worker-app' })).toBe(worker.session.id);
    for (const [app, extra] of [
      ['fork', { source: 'fork' }],
      ['ephemeral', { source: 'startup', ephemeral: true }],
    ] as const) {
      hook('SessionStart', { appSessionId: app, surface: 'desktop', ...extra }, 'codex');
      hook('Stop', { appSessionId: app, lastMessage: ASKS }, 'codex');
    }
    expect(states()).toEqual([]);
    hook('SessionStart', { appSessionId: 'real', surface: 'desktop', source: 'startup' }, 'codex');
    hook('Stop', { appSessionId: 'real', lastMessage: ASKS }, 'codex');
    expect(states()).toEqual(['open']);
  });
});

describe('quiet hours, outages and caps', () => {
  it('holds from 22:00 to 07:00', () => {
    now = new Date('2026-11-17T21:54:59Z');
    stop();
    expect(pass(5 * MINUTE)).toBe(1); // 21:59:59
    expect(pass(30 * MINUTE)).toBe(0);
    now = new Date('2026-11-18T06:59:00Z');
    expect(pass(0)).toBe(0);
    expect(pass(MINUTE)).toBe(1);
  });

  it('still ends overnight', () => {
    now = new Date('2026-11-17T22:00:00Z');
    stop();
    pass(HOUR);
    hook('UserPromptSubmit');
    expect(pass(10 * HOUR)).toBe(0);
  });

  it('survives a broker restart, and sends one DM after a long outage', () => {
    stop();
    pass(5 * MINUTE);
    startBroker();
    expect(pass(3 * HOUR)).toBe(1);
    expect(pass(MINUTE)).toBe(0);
    startBroker();
    hook('UserPromptSubmit');
    expect(pass(HOUR)).toBe(0);
  });

  it('queues no second DM while Slack is down, and drops it once the session moves', () => {
    stop();
    expect(pass(5 * MINUTE, false)).toBe(1);
    expect(pass(2 * HOUR, false)).toBe(0);
    hook('UserPromptSubmit');
    expect(dms().map(({ state }) => state)).not.toContain('queued');
    expect(store.nextQueued(DM_TARGET)).toBeUndefined();
  });

  it('waits 30 minutes from when a late DM really went out', () => {
    stop();
    pass(5 * MINUTE, false);
    expect(pass(2 * HOUR)).toBe(0); // Slack is back.
    expect(pass(MINUTE)).toBe(0);
    expect(pass(28 * MINUTE)).toBe(0);
    expect(pass(MINUTE)).toBe(1);
  });

  it('holds a DM Slack was too slow to take until the morning', () => {
    now = new Date('2026-11-17T21:54:00Z');
    stop();
    expect(pass(5 * MINUTE, false)).toBe(1);
    pass(MINUTE, false);
    expect(store.nextQueued(DM_TARGET)).toBeUndefined();
    expect(pass(9 * HOUR)).toBe(1);
  });

  it('corrects a DM that was already on its way when the session moved', () => {
    stop();
    pass(5 * MINUTE, false);
    const sending = store.nextQueued(DM_TARGET);
    if (!sending) throw new Error('no DM queued');
    hook('UserPromptSubmit');
    store.markSent(sending.id, 'D1', 'ts-1', sending);
    const edit = store.nextQueued('D1');
    expect(edit).toMatchObject({ editTs: 'ts-1' });
    expect(JSON.stringify(edit?.blocks)).not.toContain('agentbus_idle');
  });

  it('waits for room under the hourly caps, and counts towards them', () => {
    const session = stop();
    for (let i = 0; i < LIMITS.urgentPerSession; i++) {
      store.appendEvent({ kind: 'notify', sessionId: session, data: { urgency: 'urgent' } });
    }
    expect(pass(5 * MINUTE)).toBe(0);
    expect(pass(56 * MINUTE)).toBe(1);
    const since = new Date(now.getTime() - MINUTE);
    expect(store.countEvents({ kind: 'notify', sessionId: session, since })).toBe(1);
  });

  it('leaves the session as idle as it was', () => {
    const session = stop();
    const seen = store.getSession(session)?.lastSeenAt;
    pass(5 * MINUTE);
    expect(seen).toBeDefined();
    expect(store.getSession(session)?.lastSeenAt).toBe(seen);
  });
});

describe('what I was already asked', () => {
  it('a DM about an open ask_human counts as the first alert', () => {
    const session = stop('Working.');
    service.ask({
      platform: 'claude',
      session,
      key: keyFor(session),
      question: 'Merge?',
      defaultAnswer: 'wait',
    });
    stop();
    expect(pass(29 * MINUTE)).toBe(0);
    expect(pass(MINUTE)).toBe(1);
  });

  it('so does a task of its own awaiting my approval', () => {
    const session = stop('Working.');
    new TaskStore(store, () => now).insertTask({
      createdBy: session,
      title: 'Build it',
      brief: 'Do it.',
      targetSession: null,
      targetPlatform: 'codex',
      targetProject: 'demo',
      approvalExpiresAt: new Date(now.getTime() + 24 * HOUR),
    });
    stop();
    expect(pass(29 * MINUTE)).toBe(0);
    expect(pass(MINUTE)).toBe(1);
  });

  it('so does an urgent notify_human from that turn, but not an older one', () => {
    const session = stop('Working.');
    const text = 'Merge?';
    service.notify({ platform: 'claude', session, key: keyFor(session), text, urgency: 'urgent' });
    stop();
    expect(pass(29 * MINUTE)).toBe(0);
    expect(pass(MINUTE)).toBe(1);

    service.notify({ platform: 'claude', session, key: keyFor(session), text, urgency: 'urgent' });
    now = new Date(now.getTime() + MINUTE);
    hook('UserPromptSubmit');
    stop();
    expect(pass(5 * MINUTE)).toBe(1);
  });

  it('my reply in its thread ends it; a reply from before does not', () => {
    const session = stop('Working.');
    const reply = (ts: string) =>
      store.addToInbox({
        sessionId: session,
        slackUser: USER_ID,
        body: 'yes',
        slackChannelId: 'D1',
        slackTs: ts,
      });
    reply('1.1');
    now = new Date(now.getTime() + MINUTE);
    stop();
    expect(pass(5 * MINUTE)).toBe(1);
    reply('1.2');
    expect(pass(30 * MINUTE)).toBe(0);
    expect(states()).toEqual(['answered']);
    expect(JSON.stringify(edits.at(-1)?.blocks)).toContain('You answered in Slack');
  });

  it('an answer to an older question does not end it', () => {
    const session = stop('Working.');
    const key = keyFor(session);
    const old = service.ask({
      platform: 'claude',
      session,
      key,
      question: 'Another topic?',
      defaultAnswer: 'wait',
    });
    now = new Date(now.getTime() + HOUR);
    hook('UserPromptSubmit');
    stop();
    store.closeQuestion(old.id, {
      state: 'answered',
      answer: 'yes',
      answeredBy: USER_ID,
      source: 'button',
    });
    expect(pass(5 * MINUTE)).toBe(1);
  });

  it('my answer to an ask_human ends it', () => {
    const session = stop('Working.');
    const question = service.ask({
      platform: 'claude',
      session,
      key: keyFor(session),
      question: 'Merge?',
      defaultAnswer: 'wait',
    });
    stop();
    store.closeQuestion(question.id, {
      state: 'answered',
      answer: 'yes',
      answeredBy: USER_ID,
      source: 'button',
    });
    expect(pass(HOUR)).toBe(0);
    expect(states()).toEqual(['answered']);
  });
});

describe('the DM', () => {
  it('neutralises Slack markup and session keys', () => {
    const key = mintSessionKey();
    stop(`<!channel> use ${key}?`);
    pass(5 * MINUTE);
    const [dm] = dms();
    expect(dm?.text).toContain('&lt;!channel&gt;');
    expect(`${dm?.text}${dm?.blocks}`).not.toContain('<!channel>');
    expect(`${dm?.text}${dm?.blocks}`).not.toContain(key);
    expect(JSON.stringify(store.db.prepare('SELECT * FROM idle_alerts').all())).not.toContain(key);
  });

  it('blanks a key that the cut to 300 characters would split', () => {
    const key = mintSessionKey();
    // The cut falls right after the key's `abk_` prefix.
    stop(`${'y'.repeat(50)} ${key} ${'x'.repeat(254)}?`);
    pass(5 * MINUTE);
    const [dm] = dms();
    expect(dm?.text).toContain('xxx?');
    const stored = JSON.stringify(store.db.prepare('SELECT * FROM idle_alerts').all());
    expect(`${dm?.text}${dm?.blocks}${stored}`).not.toContain(key.slice(-8));
  });

  it('finds a question above long options in a message the hook had to shorten', () => {
    const options = [1, 2, 3].map((n) => `${n}. ${'o'.repeat(300)}`).join('\n');
    const request = extractHookRequest({
      hook_event_name: 'Stop',
      session_id: 'app-1',
      last_assistant_message: `${'x'.repeat(2_200)}\n\nWhich way should I go?\n\n${options}\n\nI recommend 1.`,
    });
    stop(request?.lastMessage);
    expect(pass(5 * MINUTE)).toBe(1);
    expect(dms()[0]?.text).toContain('> …Which way should I go? …');
  });

  it("carries the held task's project (#301)", () => {
    holdTask(store, { id: stop() ?? '', platform: 'claude' }, 'crashmap');
    pass(5 * MINUTE);
    expect(store.getPost(dms()[0]?.id ?? -1)?.username).toBe('Claude Code · crashmap');
  });

  it('one alert that fails does not hold up the others', () => {
    const broken = stop();
    const other = stop(ASKS, { appSessionId: 'app-2' });
    const getSession = store.getSession.bind(store);
    vi.spyOn(store, 'getSession').mockImplementation((id) => {
      if (id === broken) throw new Error('boom');
      return getSession(id);
    });
    expect(pass(5 * MINUTE)).toBe(1);
    expect(dms()[0]?.text).toContain(`\`${other}\` needs you`);
  });

  it('never costs a hook its reply when the alert fails', () => {
    const session = stop('Working.');
    store.db.exec('DROP TABLE idle_alerts');
    expect(stop()).toBe(session);
    expect(hook('SessionStart').context).toContain(session);
  });
});

describe('Snooze and Stop reminding', () => {
  const body = { user: { id: USER_ID } };

  /** Clicks a button on the latest DM through the Bolt handler; returns the replies to the clicker. */
  async function click(choice: 'snooze' | 'stop', userId = USER_ID, target = alerts) {
    type Handler = (args: object) => Promise<void>;
    const handlers: Handler[] = [];
    const app = { action: (_pattern: unknown, handler: Handler) => handlers.push(handler) };
    registerIdleActions(app as unknown as App, target, silentLogger);
    const blocks = JSON.parse(dms().at(-1)?.blocks ?? '[]') as { block_id?: string }[];
    const ack = vi.fn(() => Promise.resolve());
    const replies: unknown[] = [];
    await handlers[0]?.({
      ack,
      body: { user: { id: userId } },
      action: {
        type: 'button',
        action_id: `agentbus_idle_${choice}`,
        block_id: blocks.find((block) => block.block_id)?.block_id,
      },
      respond: (message: { text: string }) => {
        replies.push(message.text);
        return Promise.resolve();
      },
    });
    expect(ack).toHaveBeenCalledOnce();
    return replies;
  }

  it('Snooze holds the next DM for 2 hours, also over a restart', async () => {
    stop();
    pass(5 * MINUTE);
    expect(await click('snooze')).toEqual([]);
    expect(JSON.stringify(edits.at(-1)?.blocks)).toContain('Snoozed for 2 hours');
    startBroker();
    expect(pass(2 * HOUR - 1)).toBe(0);
    expect(pass(1)).toBe(1);
  });

  it('Stop ends it for this question only', async () => {
    stop();
    pass(5 * MINUTE);
    expect(await click('stop')).toEqual([]);
    expect(pass(3 * HOUR)).toBe(0);
    expect(await click('snooze')).toEqual([IDLE_REPLIES.closed]);
    stop();
    expect(pass(5 * MINUTE)).toBe(1);
  });

  it('ignores and audits anyone else', async () => {
    stop();
    pass(5 * MINUTE);
    expect(await click('stop', 'U0SOMEONE')).toEqual([IDLE_REPLIES.not_human]);
    expect(states()).toEqual(['open']);
    expect(store.latestEventOfKind('inbound.dropped')?.data).toMatchObject({ reason: 'not_human' });
  });

  it('says so when handling a click fails', async () => {
    stop();
    pass(5 * MINUTE);
    const broken = {
      decide: () => {
        throw new Error('database is locked');
      },
    } as unknown as IdleAlerts;
    expect(await click('stop', USER_ID, broken)).toEqual([
      expect.stringContaining('Something went wrong'),
    ]);
  });

  it('ignores payloads that are not its buttons', () => {
    const action = { type: 'button', action_id: 'agentbus_idle_stop', block_id: '1' };
    expect(toIdleClick(body, action)).toEqual({ alertId: '1', choice: 'stop', userId: USER_ID });
    expect(toIdleClick(body, { ...action, action_id: 'agentbus_idle_other' })).toBeUndefined();
    expect(toIdleClick(body, { ...action, block_id: undefined })).toBeUndefined();
    expect(toIdleClick(body, { ...action, type: 'static_select' })).toBeUndefined();
    expect(toIdleClick({}, action)).toBeUndefined();
    expect(toIdleClick(body, null)).toBeUndefined();
  });
});

describe('a question about merging a PR (#490)', () => {
  const MERGE = 'gears PR 25 is reviewed and green. Should I merge it?';

  function pull(state: 'open' | 'closed', merged = false, closedAt = now): PullRequestHead {
    return {
      repo: 'octo/gears',
      number: 25,
      state,
      ...(merged && { merged }),
      ...(state === 'closed' && { closedAt: closedAt.toISOString() }),
      headSha: 'a'.repeat(40),
      url: 'https://github.com/octo/gears/pull/25',
      author: null,
    };
  }

  /** Like `pass`, and lets GitHub answer; returns how many DMs were sent. */
  async function passRead(ms: number): Promise<number> {
    const before = dms().length;
    pass(ms);
    await new Promise((resolve) => setImmediate(resolve));
    pass(0);
    return dms().length - before;
  }

  it('sends reminders while the PR is open, then none, and the last DM says why', async () => {
    getPullRequest.mockResolvedValue(pull('open'));
    stop(MERGE);
    expect(await passRead(5 * MINUTE)).toBe(1);
    expect(getPullRequest).toHaveBeenCalledExactlyOnceWith('octo/gears', 25);
    expect(await passRead(30 * MINUTE)).toBe(1);
    getPullRequest.mockResolvedValue(pull('closed', true));
    expect(await passRead(30 * MINUTE)).toBe(0);
    expect(states()).toEqual(['answered']);
    expect(edits.at(-1)?.ts).toBe(`ts-${dms().at(-1)?.id}`);
    const blocks = JSON.stringify(edits.at(-1)?.blocks);
    expect(blocks).toContain('<https://github.com/octo/gears/pull/25|gears PR 25> is merged');
    expect(blocks).not.toContain('agentbus_idle');
    expect(store.latestEventOfKind('idle.closed')?.data).toMatchObject({ reason: 'pr_closed' });
    expect(await passRead(3 * HOUR)).toBe(0);
  });

  it('says when the PR was closed without a merge', async () => {
    getPullRequest.mockResolvedValue(pull('open'));
    stop(MERGE);
    await passRead(5 * MINUTE);
    getPullRequest.mockResolvedValue(pull('closed'));
    expect(await passRead(30 * MINUTE)).toBe(0);
    expect(JSON.stringify(edits.at(-1)?.blocks)).toContain('closed without a merge');
  });

  it('sends no DM at all when the PR was merged before the first', async () => {
    getPullRequest.mockResolvedValue(pull('closed', true));
    stop(MERGE);
    expect(await passRead(5 * MINUTE)).toBe(0);
    expect(states()).toEqual(['answered']);
    expect(edits).toEqual([]);
  });

  it('ends when the PR was closed during the turn, not when it was closed before', async () => {
    const before = now;
    now = new Date(now.getTime() + MINUTE);
    hook('UserPromptSubmit');
    const during = (now = new Date(now.getTime() + MINUTE));
    now = new Date(now.getTime() + MINUTE);
    stop(MERGE);
    getPullRequest.mockResolvedValue(pull('closed', false, before));
    expect(await passRead(5 * MINUTE)).toBe(1);
    getPullRequest.mockResolvedValue(pull('closed', false, during));
    expect(await passRead(30 * MINUTE)).toBe(0);
    expect(states()).toEqual(['answered']);
  });

  it('ends when the PR was merged before the turn began', async () => {
    getPullRequest.mockResolvedValue(pull('closed', true, new Date(now.getTime() - HOUR)));
    hook('UserPromptSubmit');
    stop(MERGE);
    expect(await passRead(5 * MINUTE)).toBe(0);
    expect(states()).toEqual(['answered']);
  });

  it('still reminds when GitHub gives no closing time', async () => {
    const head = pull('closed');
    delete head.closedAt;
    getPullRequest.mockResolvedValue(head);
    stop(MERGE);
    expect(await passRead(5 * MINUTE)).toBe(1);
  });

  it.each([
    ['names no PR', ASKS],
    ['names two', 'Should I merge gears PR 25 and gears PR 26?'],
    ['names a repo the broker may not read', 'Should I merge octo/secret#25?'],
    ['asks about something else', 'gears PR 25 is merged. Should I deploy it?'],
    ['has options below it', `${MERGE}\n\n1. Merge and deploy to prod\n2. Merge only\n3. Wait`],
    ['has a request below it', `${MERGE}\n\nI recommend merging. Also tell me which region.`],
    ['follows a question with advice', `Also deploy it to prod? I would suggest yes.\n\n${MERGE}`],
    [
      'follows a question with a reason',
      `Can I delete the old database? It is unused.\n\n${MERGE}`,
    ],
    ['follows an open choice', `Which region do you want? East is cheapest.\n\n${MERGE}`],
    ['follows another question', 'Which region?\n\nShould I merge gears PR 25?'],
  ])('reminds without asking GitHub when the question %s', async (_name, message) => {
    getPullRequest.mockResolvedValue(pull('closed', true));
    stop(message);
    expect(await passRead(5 * MINUTE)).toBe(1);
    expect(getPullRequest).not.toHaveBeenCalled();
  });

  it.each([
    ['fails', () => Promise.reject(new Error('GitHub answered 503'))],
    [
      'throws',
      () => {
        throw new Error('repo name');
      },
    ],
    ['has no such PR', () => Promise.resolve(null)],
  ])('still reminds when GitHub %s', async (_name, answer) => {
    getPullRequest.mockImplementation(answer);
    stop(MERGE);
    expect(await passRead(5 * MINUTE)).toBe(1);
    expect(await passRead(30 * MINUTE)).toBe(1);
  });

  it('a slow answer delays no other session and is asked for once', async () => {
    let answer: (head: PullRequestHead) => void = () => undefined;
    getPullRequest.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    stop(MERGE);
    const other = stop(ASKS, { appSessionId: 'app-2' });
    expect(pass(5 * MINUTE)).toBe(1);
    expect(dms()[0]?.text).toContain(`\`${other}\` needs you`);
    expect(await passRead(MINUTE)).toBe(0);
    expect(getPullRequest).toHaveBeenCalledOnce();
    answer(pull('open'));
    expect(await passRead(0)).toBe(1);
  });

  it.each(['open', 'closed'] as const)(
    'a session that moved on while GitHub was read is left alone (%s)',
    async (state) => {
      getPullRequest.mockResolvedValue(pull(state));
      stop(MERGE);
      pass(5 * MINUTE);
      hook('UserPromptSubmit');
      expect(await passRead(0)).toBe(0);
      expect(states()).toEqual(['moved']);
    },
  );

  it('does nothing with an answer that comes after the broker stopped', async () => {
    getPullRequest.mockResolvedValue(pull('open'));
    stop(MERGE);
    pass(5 * MINUTE);
    alerts.stop();
    await new Promise((resolve) => setImmediate(resolve));
    expect(dms()).toEqual([]);
    expect(states()).toEqual(['open']);
  });
});

it('runs in the broker: a Stop over HTTP becomes a DM, also when it came due while off', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-idle-'));
  // A zone where it's midday now, so quiet hours never hold this test's DM.
  const offset = new Date().getUTCHours() - 12;
  const timeZone = `Etc/GMT${offset < 0 ? '' : '+'}${offset}`;
  const slack = new FakeSlack();
  const start = () =>
    startRealBroker(
      {
        port: 0,
        dataDir: dir,
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
      },
      {
        log: silentLogger,
        slackApi: slack,
        connection: null,
        queueOptions: { minIntervalMs: 0 },
        digest: { timeZone },
        tickMs: 60_000,
      },
    );
  let broker = await start();
  try {
    const response = await fetch(`http://127.0.0.1:${broker.port}/hook`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKENS.claude}`, 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'Stop', appSessionId: 'app-1', lastMessage: ASKS }),
    });
    expect(response.status).toBe(200);
    broker.store.db.exec("UPDATE idle_alerts SET due_at = '2026-01-01T00:00:00.000Z'");
    await broker.stop();
    broker = await start();
    await vi.waitFor(() => {
      expect(slack.posts.some(({ text }) => text.includes('Its turn ended'))).toBe(true);
    });
  } finally {
    await broker.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
