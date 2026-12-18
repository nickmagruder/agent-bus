import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PullRequestHead } from '../../src/broker/github.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import { BusError, BusService } from '../../src/broker/service.ts';
import { DM_TARGET, Store } from '../../src/broker/store.ts';
import { TaskSlack } from '../../src/broker/task-slack.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import { TASK_LIMITS, TaskService, type CreateReviewTaskInput } from '../../src/broker/tasks.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

const SHA = 'a'.repeat(40);
const REPO = 'octo/agent-bus';
const REVIEW = { repo: REPO, prNumber: 42, headSha: SHA };
const OPEN_PR: PullRequestHead = {
  repo: REPO,
  number: 42,
  state: 'open',
  headSha: SHA,
  url: `https://github.com/${REPO}/pull/42`,
};

let store: Store;
let service: BusService;
let records: TaskStore;
let slackTasks: TaskSlack;
let woken: string[];
let now: Date;

beforeEach(() => {
  now = new Date('2026-12-17T20:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
  records = new TaskStore(store, () => now);
  woken = [];
  slackTasks = new TaskSlack({
    store,
    service,
    queue: { kick: () => undefined },
    editor: { update: () => undefined },
    humanUserId: USER_ID,
    log: silentLogger,
    now: () => now,
  });
});

afterEach(() => store.close());

type Agent = { id: string; key: string; platform: Platform };
const agent = (platform: Platform, project = 'agent-bus'): Agent => {
  const { session, key } = service.register({ platform, purpose: 'Working', project });
  if (!key) throw new Error('no key');
  return { id: session.id, key, platform };
};
const reviewReq = (
  from: Agent,
  over: Partial<CreateReviewTaskInput> = {},
): CreateReviewTaskInput => ({
  platform: from.platform,
  session: from.id,
  key: from.key,
  review: REVIEW,
  to: { platform: 'antigravity', project: 'agent-bus' },
  ...over,
});
const makeTasks = (
  getPullRequest: (repo: string, number: number) => Promise<PullRequestHead | null>,
  reviewRepos: readonly string[] = [REPO],
) =>
  new TaskService(
    store,
    service,
    () => now,
    slackTasks,
    (id) => woken.push(id),
    {
      github: { getPullRequest },
      reviewRepos,
    },
  );
const dmCount = () =>
  (
    store.db.prepare('SELECT COUNT(*) AS n FROM outbox WHERE target = ?').get(DM_TARGET) as {
      n: number;
    }
  ).n;

describe('TaskService.createReviewTask', () => {
  it('auto-approves a matching review without DMing Nick and wakes a named target', async () => {
    const claude = agent('claude');
    const agy = agent('antigravity');
    const task = await makeTasks(() => Promise.resolve(OPEN_PR)).createReviewTask(
      reviewReq(claude, { to: { session: agy.id } }),
    );
    expect(task).toMatchObject({
      kind: 'review',
      approval: 'approved',
      autoApproved: true,
      state: 'submitted',
      title: `Review ${REPO}#42 at aaaaaaa`,
      review: { ...REVIEW, authorPlatform: 'claude', rule: 'typed_review_v1', attempts: [] },
    });
    expect(task.brief).toContain('<!-- ai-review -->');
    expect(dmCount()).toBe(0);
    expect(woken).toEqual([agy.id]);
    expect(records.notices(agy.id)).toEqual([{ taskId: task.id, notice: 'approved' }]);
    const ev = store.db.prepare("SELECT data FROM events WHERE kind = 'task.approval'").get() as {
      data: string;
    };
    expect(JSON.parse(ev.data)).toMatchObject({
      task: task.id,
      from: 'pending',
      to: 'approved',
      by: ACTOR.broker,
    });
  });

  it('skips awaitingApprovalPerPlatform cap when auto-approved', async () => {
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    for (let i = 0; i < TASK_LIMITS.awaitingApprovalPerPlatform; i++) {
      tasks.createTask({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        title: `P${i}`,
        brief: 'Wait.',
        to: { platform: 'codex', project: `proj-${i}` },
      });
    }
    const task = await tasks.createReviewTask(reviewReq(claude));
    expect(task).toMatchObject({ approval: 'approved', autoApproved: true });
  });

  it('enforces awaitingApprovalPerPlatform cap when a review falls back to pending', async () => {
    const claude = agent('claude');
    const tasks = makeTasks(() => Promise.resolve(OPEN_PR));
    for (let i = 0; i < TASK_LIMITS.awaitingApprovalPerPlatform; i++) {
      tasks.createTask({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        title: `P${i}`,
        brief: 'Wait.',
        to: { platform: 'codex', project: `proj-${i}` },
      });
    }
    await expect(
      makeTasks(() => Promise.resolve(OPEN_PR), ['other/repo']).createReviewTask(reviewReq(claude)),
    ).rejects.toMatchObject({ code: 'too_many_tasks' });
    await expect(
      tasks.createReviewTask(reviewReq(claude, { title: 'Custom title' })),
    ).rejects.toMatchObject({ code: 'too_many_tasks' });
  });

  it.each([
    ['malformed repo', { ...REVIEW, repo: 'not-a-repo' }],
    ['nested repo path', { ...REVIEW, repo: 'octo/a/b' }],
    ['zero pr_number', { ...REVIEW, prNumber: 0 }],
    ['negative pr_number', { ...REVIEW, prNumber: -1 }],
    ['fractional pr_number', { ...REVIEW, prNumber: 1.5 }],
    ['uppercase head_sha', { ...REVIEW, headSha: 'A'.repeat(40) }],
    ['short head_sha', { ...REVIEW, headSha: 'abc' }],
  ])('rejects %s with bad_option without calling GitHub', async (_label, badReview) => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    await expect(
      makeTasks(getPr).createReviewTask(reviewReq(claude, { review: badReview })),
    ).rejects.toMatchObject({ code: 'bad_option' });
    expect(getPr).not.toHaveBeenCalled();
    expect(store.db.prepare('SELECT COUNT(*) AS n FROM tasks').get()).toEqual({ n: 0 });
  });

  it('refuses invalid options or already-full caps before calling GitHub', async () => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    const tasks = makeTasks(getPr);
    await expect(
      tasks.createReviewTask(reviewReq(claude, { model: 'BAD_MODEL' })),
    ).rejects.toMatchObject({ code: 'bad_option' });
    expect(getPr).not.toHaveBeenCalled();

    for (let i = 0; i < TASK_LIMITS.openPerTarget; i++) {
      tasks.createTask({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        title: `Open ${i}`,
        brief: 'Wait.',
        to: { platform: 'antigravity', project: 'agent-bus' },
      });
    }
    await expect(tasks.createReviewTask(reviewReq(claude))).rejects.toMatchObject({
      code: 'too_many_tasks',
    });
    expect(getPr).not.toHaveBeenCalled();
  });

  it('TaskStore.insertAutoApprovedTask refuses non-review tasks', () => {
    const claude = agent('claude');
    expect(() =>
      records.insertAutoApprovedTask({
        createdBy: claude.id,
        title: 'General',
        brief: 'Not a review.',
        targetSession: null,
        targetPlatform: 'antigravity',
        targetProject: 'agent-bus',
        parentId: null,
        approvalExpiresAt: new Date(now.getTime() + 60_000),
      }),
    ).toThrow('Only typed review tasks may be inserted as auto-approved');
  });

  it.each([
    ['wrong repo', { allowlist: ['other/repo'] }],
    ['closed PR', { pr: { ...OPEN_PR, state: 'closed' as const } }],
    ['PR not found', { pr: null }],
    ['stale SHA', { pr: { ...OPEN_PR, headSha: 'b'.repeat(40) } }],
    ['GitHub error', { error: true }],
    ['caller title', { title: 'Custom title' }],
    ['caller brief', { brief: 'Custom brief' }],
    ['workspace_edit mode', { mode: 'workspace_edit' as const }],
    ['to_project mismatch', { project: 'other-project' }],
  ])('falls back to pending Nick approval on %s', async (_label, spec) => {
    const claude = agent('claude');
    const tasks = makeTasks(
      () =>
        'error' in spec
          ? Promise.reject(new Error('503'))
          : Promise.resolve('pr' in spec ? spec.pr : OPEN_PR),
      'allowlist' in spec ? spec.allowlist : [REPO],
    );
    const task = await tasks.createReviewTask(
      reviewReq(claude, {
        ...('title' in spec ? { title: spec.title } : {}),
        ...('brief' in spec ? { brief: spec.brief } : {}),
        ...('mode' in spec ? { mode: spec.mode } : {}),
        to: { platform: 'antigravity', project: 'project' in spec ? spec.project : 'agent-bus' },
      }),
    );
    expect(task).toMatchObject({ approval: 'pending', autoApproved: false, kind: 'review' });
    expect(task.review?.rule).toBeUndefined();
    expect(task.title).toBe('title' in spec ? spec.title : `Review ${REPO}#42 at aaaaaaa`);
    expect(task.brief).toContain('brief' in spec ? spec.brief : '<!-- ai-review -->');
    expect(dmCount()).toBe(1);
    expect(woken).toEqual([]);
  });

  it('refuses same_platform without calling GitHub', async () => {
    const claude = agent('claude');
    const getPr = vi.fn(() => Promise.resolve(OPEN_PR));
    await expect(
      makeTasks(getPr).createReviewTask(
        reviewReq(claude, { to: { platform: 'claude', project: 'agent-bus' } }),
      ),
    ).rejects.toMatchObject({ code: 'same_platform' });
    expect(getPr).not.toHaveBeenCalled();
  });

  it('createTasks rejects kind: review with bad_option', () => {
    const claude = agent('claude');
    expect(() =>
      makeTasks(() => Promise.resolve(OPEN_PR)).createTasks({
        platform: claude.platform,
        session: claude.id,
        key: claude.key,
        tasks: [
          {
            kind: 'review',
            title: 'R',
            brief: 'B',
            to: { platform: 'codex', project: 'agent-bus' },
          },
        ],
      }),
    ).toThrow(BusError);
  });

  it('enforces openPerTarget and createdPerSessionPerHour across concurrent async calls', async () => {
    const claude = agent('claude');
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const openTasks = makeTasks(async () => {
      await gate;
      return OPEN_PR;
    });
    const openCalls = Array.from({ length: TASK_LIMITS.openPerTarget + 2 }, () =>
      openTasks.createReviewTask(reviewReq(claude)),
    );
    release();
    const openRes = await Promise.allSettled(openCalls);
    expect(openRes.filter((r) => r.status === 'fulfilled')).toHaveLength(TASK_LIMITS.openPerTarget);
    expect(openRes.filter((r) => r.status === 'rejected')).toHaveLength(2);

    const remaining = TASK_LIMITS.createdPerSessionPerHour - TASK_LIMITS.openPerTarget;
    let releaseHour!: () => void;
    const hourGate = new Promise<void>((r) => (releaseHour = r));
    const extraRepos = Array.from({ length: remaining + 2 }, (_, i) => `octo/p-${i}`);
    const hourTasks = makeTasks(
      async (repo) => {
        await hourGate;
        return { ...OPEN_PR, repo, url: `https://github.com/${repo}/pull/42` };
      },
      [REPO, ...extraRepos],
    );
    const platforms: Platform[] = ['codex', 'copilot', 'antigravity'];
    const hourCalls = extraRepos.map((repo, i) =>
      hourTasks.createReviewTask(
        reviewReq(claude, {
          review: { ...REVIEW, repo },
          to: { platform: platforms[i % platforms.length] ?? 'codex', project: `p-${i}` },
        }),
      ),
    );
    releaseHour();
    const hourRes = await Promise.allSettled(hourCalls);
    expect(hourRes.filter((r) => r.status === 'fulfilled')).toHaveLength(remaining);
    expect(hourRes.filter((r) => r.status === 'rejected')).toHaveLength(2);
  });
});

describe('MCP & broker wiring for typed reviews', () => {
  let broker: Broker | undefined;
  afterEach(async () => {
    await broker?.stop();
    broker = undefined;
  });

  async function connect(port: number, platform: Platform): Promise<Client> {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
        requestInit: { headers: { Authorization: `Bearer ${TOKENS[platform]}` } },
      }),
    );
    return client;
  }

  it('auto-approves with AGENT_BUS_REVIEW_REPOS and empty AGENT_BUS_DIGEST_REPOS and sends honest notices', async () => {
    const fakeFetch = vi.fn(() =>
      Promise.resolve(
        new Response(
          JSON.stringify({ number: 42, state: 'open', html_url: OPEN_PR.url, head: { sha: SHA } }),
          {
            status: 200,
            headers: { 'content-type': 'application/json' },
          },
        ),
      ),
    );
    broker = await startBroker(
      {
        port: 0,
        dataDir: '',
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
        reviewRepos: [REPO],
      },
      {
        dbFile: ':memory:',
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection: null,
        queueOptions: { minIntervalMs: 0 },
        digest: { fetch: fakeFetch as unknown as typeof fetch },
      },
    );
    const claude = await connect(broker.port, 'claude');
    const agy = await connect(broker.port, 'antigravity');
    try {
      const regC = (
        await claude.callTool({
          name: 'register',
          arguments: { purpose: 'Author', project: 'agent-bus' },
        })
      ).structuredContent as { session: string; key: string };
      const regA = (
        await agy.callTool({
          name: 'register',
          arguments: { purpose: 'Reviewer', project: 'agent-bus' },
        })
      ).structuredContent as { session: string; key: string };
      const reviewArg = { repo: REPO, pr_number: 42, head_sha: SHA };

      const created = await claude.callTool({
        name: 'create_task',
        arguments: {
          session: regC.session,
          key: regC.key,
          kind: 'review',
          review: reviewArg,
          to_session: regA.session,
        },
      });
      expect(created.isError).toBeFalsy();
      expect(created.structuredContent).toMatchObject({ approval: 'approved', autoApproved: true });
      expect(fakeFetch).toHaveBeenCalledTimes(1);

      const checked = await agy.callTool({
        name: 'check_inbox',
        arguments: { session: regA.session, key: regA.key },
      });
      const text = (checked.content as { text: string }[]).map((c) => c.text).join('\n');
      expect(text).toContain('agent-bus auto-approved');
      expect(text).not.toContain('Nick approved');
      const notices = (checked.structuredContent as { taskNotices: { text: string }[] })
        .taskNotices;
      expect(notices[0]?.text).toContain('agent-bus auto-approved');
      expect(notices[0]?.text).not.toContain('Nick approved');

      await claude.callTool({
        name: 'create_task',
        arguments: {
          session: regC.session,
          key: regC.key,
          kind: 'review',
          review: reviewArg,
          to_session: regA.session,
        },
      });
      const waited = await agy.callTool({
        name: 'wait_for_reply',
        arguments: { session: regA.session, key: regA.key, timeout_seconds: 1 },
      });
      const waitText = (waited.content as { text: string }[]).map((c) => c.text).join('\n');
      expect(waitText).toContain('agent-bus auto-approved');
      expect(waitText).not.toContain('Nick approved');

      const batch = await claude.callTool({
        name: 'create_tasks',
        arguments: {
          session: regC.session,
          key: regC.key,
          tasks: [
            {
              kind: 'review',
              title: 'R',
              brief: 'B',
              to_platform: 'antigravity',
              to_project: 'agent-bus',
            },
          ],
        },
      });
      expect(batch.isError).toBe(true);

      for (const bad of [
        { kind: 'review' },
        { title: 'Only title' },
        { title: 'General', brief: 'Body', review: reviewArg },
      ]) {
        const res = await claude.callTool({
          name: 'create_task',
          arguments: {
            session: regC.session,
            key: regC.key,
            to_platform: 'antigravity',
            to_project: 'agent-bus',
            ...bad,
          },
        });
        expect(res.isError).toBe(true);
      }
    } finally {
      await claude.close();
      await agy.close();
    }
  });
});
