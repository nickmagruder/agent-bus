import { generateKeyPairSync } from 'node:crypto';
import { SlackSendError, type PostMessageArgs, type SlackApi } from '../../src/broker/slack/api.ts';
import type { Store } from '../../src/broker/store.ts';
import { ACTOR, TaskStore } from '../../src/broker/task-store.ts';
import type { Platform } from '../../src/shared/platform.ts';

export const TOKENS: Record<Platform, string> = {
  claude: 'c'.repeat(48),
  codex: 'x'.repeat(48),
  copilot: 'p'.repeat(48),
  antigravity: 'g'.repeat(48),
};

export const USER_ID = 'U0123ABCD';

/** In-memory Slack: records posts and can fail the next calls on demand. */
export class FakeSlack implements SlackApi {
  readonly posts: (PostMessageArgs & { ts: string })[] = [];
  channels = new Map([
    ['agents', 'C_AGENTS'],
    ['proj-clankers', 'C_CLANKERS'],
  ]);
  failures: SlackSendError[] = [];
  memberChannelCalls = 0;
  private counter = 0;

  async postMessage(args: PostMessageArgs) {
    const failure = this.failures.shift();
    if (failure) throw failure;
    const ts = `1700000000.${String(++this.counter).padStart(6, '0')}`;
    this.posts.push({ ...args, ts });
    return { channel: args.channel, ts };
  }

  async openDm(userId: string) {
    return `D_${userId}`;
  }

  async memberChannels() {
    this.memberChannelCalls++;
    return new Map(this.channels);
  }

  readonly reactions: { channel: string; ts: string; name: string }[] = [];

  async addReaction(channel: string, ts: string, name: string) {
    this.reactions.push({ channel, ts, name });
  }

  readonly updates: { channel: string; ts: string; text: string; blocks?: unknown[] }[] = [];

  async updateMessage(channel: string, ts: string, text: string, blocks?: unknown[]) {
    const failure = this.failures.shift();
    if (failure) throw failure;
    this.updates.push({ channel, ts, text, ...(blocks ? { blocks } : {}) });
  }
}

/** A GitHub App key made for this run (#326), as `AGENT_BUS_GITHUB_APP_PRIVATE_KEY` holds it. */
export const APP_KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 });
export const APP_KEY = Buffer.from(
  APP_KEYS.privateKey.export({ type: 'pkcs1', format: 'pem' }),
).toString('base64');

/** Undelivered task-inbox pointers for a session. */
export function countWaiting(store: Store, sessionId: string): number {
  const row = store.db
    .prepare('SELECT COUNT(*) AS n FROM task_inbox WHERE session_id = ? AND delivered_at IS NULL')
    .get(sessionId) as { n: number };
  return row.n;
}

/** An approved task in `project` that the session already holds, put straight in the store. */
export function holdTask(
  store: Store,
  holder: { id: string; platform: Platform },
  project: string,
): void {
  const records = new TaskStore(store);
  const { id } = records.insertTask({
    createdBy: holder.id,
    title: 'A held task',
    brief: 'Do it.',
    targetSession: null,
    targetPlatform: holder.platform,
    targetProject: project,
    approvalExpiresAt: new Date('2100-01-01T00:00:00Z'),
  });
  records.decideApproval(id, 'approved', ACTOR.nick);
  records.moveTask(id, { from: 'submitted', to: 'working', by: holder.id, holder: holder.id });
}
