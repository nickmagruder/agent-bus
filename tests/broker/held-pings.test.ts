import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker } from '../../src/broker/main.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

let dir: string;

beforeEach(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-held-'));
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

const start = (slack: FakeSlack) =>
  startBroker(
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
      digest: null,
    },
  );

it('sends an approval DM held across a broker restart once its time is up, at start', async () => {
  const first = await start(new FakeSlack());
  first.service.hook('claude', {
    event: 'PermissionRequest',
    appSessionId: 'app-1',
    project: 'agent-bus',
    toolName: 'Bash',
    toolSummary: 'npm publish',
  });
  expect(first.service.flushHeldPings()).toBe(0); // still in its grace period
  await first.stop();

  // While the broker was down, the grace period ran out (but not by so much it's stale).
  const { DatabaseSync } = await import('node:sqlite');
  const db = new DatabaseSync(path.join(dir, 'bus.db'));
  db.prepare('UPDATE held_pings SET due_at = ?').run(new Date(Date.now() - 1000).toISOString());
  db.close();

  const slack = new FakeSlack();
  const second = await start(slack);
  try {
    await second.queue.idle();
    const dm = slack.posts.find((post) => post.channel === `D_${USER_ID}`);
    expect(dm?.text).toContain('npm publish');
  } finally {
    await second.stop();
  }
});

it('edits a sent plain permission DM once resolved late by a matching PostToolUse (#262)', async () => {
  let now = new Date('2026-12-15T10:00:00Z');
  const slack = new FakeSlack();
  const broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    },
    {
      now: () => now,
      log: silentLogger,
      slackApi: slack,
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
    },
  );
  try {
    broker.service.hook('codex', {
      event: 'PermissionRequest',
      appSessionId: 'codex-1',
      project: 'agent-bus',
      toolName: 'Bash',
      toolSummary: 'npm test',
    });
    // Long-running command outlasts the 60 s grace period and sends a plain DM.
    now = new Date(now.getTime() + 61_000);
    expect(broker.service.flushHeldPings()).toBe(1);
    await broker.queue.idle();
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]?.text).toContain('Answer in the app.');

    // A different command finishing does not clear the sent DM.
    broker.service.hook('codex', {
      event: 'PostToolUse',
      appSessionId: 'codex-1',
      project: 'agent-bus',
      toolName: 'Bash',
      toolSummary: 'git status',
    });
    await new Promise((resolve) => setImmediate(resolve));
    await broker.queue.idle();
    expect(slack.updates).toHaveLength(0);

    // The matching PostToolUse edits the DM to replace "Answer in the app.".
    broker.service.hook('codex', {
      event: 'PostToolUse',
      appSessionId: 'codex-1',
      project: 'agent-bus',
      toolName: 'Bash',
      toolSummary: 'npm test',
    });
    await new Promise((resolve) => setImmediate(resolve));
    await broker.queue.idle();
    expect(slack.updates).toHaveLength(1);
    expect(slack.updates[0]?.ts).toBe(slack.posts[0]?.ts);
    expect(slack.updates[0]?.text).toContain(':ballot_box_with_check: Answered in the app');
    expect(slack.updates[0]?.text).not.toContain('Answer in the app.');

    // A later Stop does not double-edit the already-cleared DM.
    broker.service.hook('codex', {
      event: 'Stop',
      appSessionId: 'codex-1',
      project: 'agent-bus',
    });
    await new Promise((resolve) => setImmediate(resolve));
    await broker.queue.idle();
    expect(slack.updates).toHaveLength(1);
  } finally {
    await broker.stop();
  }
});

it('reconciles a plain DM rewritten while postMessage is still in flight (#262)', async () => {
  let now = new Date('2026-12-15T10:00:00Z');
  const slack = new FakeSlack();
  let releasePost!: () => void;
  const postStarted = new Promise<void>((resolve) => {
    const originalPost = slack.postMessage.bind(slack);
    slack.postMessage = async (args) => {
      resolve();
      await new Promise<void>((done) => {
        releasePost = done;
      });
      return originalPost(args);
    };
  });
  const broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    },
    {
      now: () => now,
      log: silentLogger,
      slackApi: slack,
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
    },
  );
  try {
    broker.service.hook('codex', {
      event: 'PermissionRequest',
      appSessionId: 'codex-inflight',
      project: 'agent-bus',
      toolName: 'Bash',
      toolSummary: 'npm test',
    });
    now = new Date(now.getTime() + 61_000);
    expect(broker.service.flushHeldPings()).toBe(1);
    await postStarted;

    // Resolve while postMessage is still awaiting Slack's response (row still queued).
    broker.service.hook('codex', {
      event: 'PostToolUse',
      appSessionId: 'codex-inflight',
      project: 'agent-bus',
      toolName: 'Bash',
      toolSummary: 'npm test',
    });

    releasePost();
    await broker.queue.idle();
    expect(slack.posts).toHaveLength(1);
    expect(slack.posts[0]?.text).toContain('Answer in the app.');
    expect(slack.updates).toHaveLength(1);
    expect(slack.updates[0]?.ts).toBe(slack.posts[0]?.ts);
    expect(slack.updates[0]?.text).toContain(':ballot_box_with_check: Answered in the app');
    expect(slack.updates[0]?.text).not.toContain('Answer in the app.');
  } finally {
    await broker.stop();
  }
});

it('edits a sent plain permission DM once resolved late by an unlinked sibling MCP call (#444)', async () => {
  let now = new Date('2026-12-28T19:08:00Z');
  const slack = new FakeSlack();
  const broker = await startBroker(
    {
      port: 0,
      dataDir: dir,
      tokens: TOKENS,
      slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
    },
    {
      now: () => now,
      log: silentLogger,
      slackApi: slack,
      connection: null,
      queueOptions: { minIntervalMs: 0 },
      digest: null,
    },
  );
  try {
    broker.service.hook('codex', {
      event: 'SessionStart',
      appSessionId: 'codex-sibling-1',
      project: 'misc',
    });
    const unlinked = broker.service.register({
      platform: 'codex',
      purpose: 'root worker: polling',
      scope: 'all',
    });
    await broker.queue.idle();
    const postsBefore = slack.posts.length;

    broker.service.hook('codex', {
      event: 'PermissionRequest',
      appSessionId: 'codex-sibling-1',
      project: 'misc',
      toolName: 'mcp__agent_bus__claim_lease',
      toolSummary: `session: ${unlinked.session.id}; repo: agent-bus`,
    });
    now = new Date(now.getTime() + 61_000);
    expect(broker.service.flushHeldPings()).toBe(1);
    await broker.queue.idle();
    const dm = slack.posts.slice(postsBefore).find((post) => post.channel === `D_${USER_ID}`);
    expect(dm?.text).toContain('Answer in the app.');

    // Unlinked sibling resolves the call after grace expired.
    broker.service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    await new Promise((resolve) => setImmediate(resolve));
    await broker.queue.idle();
    expect(slack.updates).toHaveLength(1);
    expect(slack.updates[0]?.ts).toBe(dm?.ts);
    expect(slack.updates[0]?.text).toContain('No longer waiting: the session moved on');
    expect(slack.updates[0]?.text).not.toContain('Answer in the app.');

    // Later Stop does not double-edit the DM.
    broker.service.hook('codex', {
      event: 'Stop',
      appSessionId: 'codex-sibling-1',
      project: 'misc',
    });
    await new Promise((resolve) => setImmediate(resolve));
    await broker.queue.idle();
    expect(slack.updates).toHaveLength(1);
  } finally {
    await broker.stop();
  }
});
