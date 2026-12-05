import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APPROVAL_WAIT } from '../../src/broker/approvals.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { startBroker, type Broker } from '../../src/broker/main.ts';
import type { HookInput } from '../../src/broker/service.ts';
import { runHook } from '../../src/cli/hook.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { FakeSlack, TOKENS, USER_ID } from './fakes.ts';

const T0 = new Date('2026-12-04T10:00:00.000Z').getTime();

describe('POST /approval', () => {
  let dir: string;
  let now: number;
  let broker: Broker;

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-approval-http-'));
    now = T0;
    broker = await startBroker(
      {
        port: 0,
        dataDir: dir,
        tokens: TOKENS,
        slack: { botToken: 'xoxb-test', appToken: 'xapp-test', userId: USER_ID },
        remoteApprovals: ['claude'],
      },
      {
        log: silentLogger,
        slackApi: new FakeSlack(),
        connection: null,
        queueOptions: { minIntervalMs: 0 },
        digest: null,
        now: () => new Date(now),
        heldPingTickMs: 3_600_000,
      },
    );
  });

  afterEach(async () => {
    await broker.stop();
    await rm(dir, { recursive: true, force: true });
  });

  const permission = (fields: Partial<HookInput> = {}): HookInput => ({
    event: 'PermissionRequest',
    appSessionId: 'app-1',
    project: 'agent-bus',
    toolName: 'Bash',
    toolSummary: 'git status',
    ...fields,
  });

  /** An approval for app session `app-1`. */
  function opened(): string {
    const { approvalId } = broker.service.hook('claude', permission());
    if (!approvalId) throw new Error('no approval opened');
    return approvalId;
  }

  function post(
    body: unknown,
    options: { platform?: Platform | null; method?: string; signal?: AbortSignal } = {},
  ): Promise<Response> {
    const platform = options.platform === undefined ? 'claude' : options.platform;
    return fetch(`http://127.0.0.1:${broker.port}/approval`, {
      method: options.method ?? 'POST',
      headers: {
        'content-type': 'application/json',
        ...(platform ? { authorization: `Bearer ${TOKENS[platform]}` } : {}),
      },
      ...(options.method === 'GET' ? {} : { body: JSON.stringify(body) }),
      ...(options.signal ? { signal: options.signal } : {}),
    });
  }

  async function outcome(response: Response): Promise<unknown> {
    expect(response.status).toBe(200);
    return ((await response.json()) as { outcome: unknown }).outcome;
  }

  it('answers once I decide in Slack while the round is open', async () => {
    const id = opened();
    const pending = post({ approvalId: id, appSessionId: 'app-1' });
    await vi.waitFor(() => {
      expect(broker.approvals.isListening(id)).toBe(true);
    });
    expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('approved');
    expect(await outcome(await pending)).toBe('approved');
  });

  it('answers at once for a closed approval', async () => {
    const id = opened();
    broker.service.hook('claude', { event: 'Stop', appSessionId: 'app-1' });
    expect(await outcome(await post({ approvalId: id, appSessionId: 'app-1' }))).toBe('cancelled');
  });

  it('sends a round that ended as waiting', async () => {
    const id = opened();
    const spy = vi.spyOn(broker.approvals, 'waitForHook').mockResolvedValue('waiting');
    expect(await outcome(await post({ approvalId: id, appSessionId: 'app-1' }))).toBe('waiting');
    expect(spy).toHaveBeenCalledWith(id, 'claude', 'app-1', expect.any(AbortSignal));
  });

  it('rejects bad bodies', async () => {
    const id = opened();
    for (const body of [
      {},
      { approvalId: 'x', appSessionId: 'app-1' },
      { approvalId: id },
      { approvalId: id, appSessionId: '' },
      { approvalId: id, appSessionId: 'app-1', extra: true },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect(broker.approvals.isListening(id)).toBe(false);
  });

  it('answers unknown for another platform, another session or no such approval', async () => {
    const id = opened();
    broker.service.hook('claude', { event: 'SessionStart', appSessionId: 'app-2' });
    const asks = [
      post({ approvalId: id, appSessionId: 'app-1' }, { platform: 'codex' }),
      post({ approvalId: id, appSessionId: 'app-2' }),
      post({ approvalId: id, appSessionId: 'app-nobody' }),
      post({ approvalId: 'ap-000000000000', appSessionId: 'app-1' }),
    ];
    for (const ask of asks) expect(await outcome(await ask)).toBe('unknown');
    // None of them counts as the hook listening, so a click can't decide.
    expect(broker.approvals.isListening(id)).toBe(false);
  });

  it('the hook CLI waits for my click and hands the app an allow', async () => {
    const repoRoot = path.resolve(import.meta.dirname, '..', '..');
    const hook = runHook({
      argv: ['claude'],
      stdin: JSON.stringify({
        session_id: 'app-cli',
        cwd: repoRoot,
        hook_event_name: 'PermissionRequest',
        tool_name: 'Bash',
        tool_input: { command: 'git status' },
      }),
      env: { AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude, AGENT_BUS_PORT: String(broker.port) },
      cwd: repoRoot,
    });
    const id = await vi.waitFor(() => {
      const [approval] = broker.store.db
        .prepare("SELECT id FROM approvals WHERE state = 'waiting'")
        .all() as { id: string }[];
      if (!approval || !broker.approvals.isListening(approval.id)) throw new Error('not yet');
      return approval.id;
    });
    expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('approved');
    expect(JSON.parse((await hook).stdout)).toEqual({
      hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
    });
  });

  it('needs the guard and POST', async () => {
    const id = opened();
    expect((await post({ approvalId: id, appSessionId: 'app-1' }, { platform: null })).status).toBe(
      401,
    );
    expect((await post(undefined, { method: 'GET' })).status).toBe(405);
  });

  it('a dropped connection ends the round, and soon stops counting as listening', async () => {
    const id = opened();
    const controller = new AbortController();
    const pending = post({ approvalId: id, appSessionId: 'app-1' }, { signal: controller.signal });
    await vi.waitFor(() => {
      expect(broker.approvals.isListening(id)).toBe(true);
    });
    controller.abort();
    await expect(pending).rejects.toThrow();
    // The round ends once the server sees the close; each try moves the clock
    // past the listening grace from wherever the round ended.
    await vi.waitFor(() => {
      now += APPROVAL_WAIT.liveMs;
      expect(broker.approvals.isListening(id)).toBe(false);
    });
    expect(broker.store.getApproval(id)?.state).toBe('waiting');
    expect(broker.approvals.decideByButton(id, 'approve', USER_ID)).toBe('no_hook');
  });
});
