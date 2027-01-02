import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Approvals } from '../../src/broker/approvals.ts';
import type { IdleAlerts } from '../../src/broker/idle-alerts.ts';
import { Leases } from '../../src/broker/leases.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { extractHookRequest } from '../../src/cli/hook-extract.ts';
import {
  BusError,
  APPROVAL,
  BusService,
  COPILOT_CLI,
  HOOK_THROTTLE_MS,
  LIMITS,
  stopText,
  type CopilotCliCapabilities,
  type HookInput,
  type StopInboxCheck,
  type StopOffers,
} from '../../src/broker/service.ts';
import { hookRequestSchema } from '../../src/shared/hook-protocol.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { DM_TARGET, Store } from '../../src/broker/store.ts';
import { hashSessionKey, mintSessionKey } from '../../src/shared/session-key.ts';
import type { TokenTotals } from '../../src/shared/task-usage.ts';
import { USER_ID } from './fakes.ts';

let store: Store;
let service: BusService;
let now: Date;

beforeEach(() => {
  now = new Date('2026-11-17T10:00:00Z');
  store = new Store(':memory:', { now: () => now });
  service = new BusService(store, { kick: () => undefined }, () => now);
});

afterEach(() => store.close());

function queued(target: string): string[] {
  const rows = store.db
    .prepare("SELECT text FROM outbox WHERE target = ? AND state = 'queued' ORDER BY id")
    .all(target) as { text: string }[];
  return rows.map((row) => row.text);
}

function advance(ms: number): void {
  now = new Date(now.getTime() + ms);
}

const base: HookInput = {
  event: 'SessionStart',
  appSessionId: 'app-123',
  project: 'clankers',
  branch: 'main',
};

/**
 * A fresh key for a hook-made session, as its next SessionStart or prompt
 * context would hand over: every tool needs it (#66).
 */
function keyFor(session: string): string {
  const key = mintSessionKey();
  store.setSessionKeyHash(session, hashSessionKey(key));
  return key;
}

function hook(
  input: Partial<HookInput>,
  platform: Platform = 'claude',
  stopInbox?: StopInboxCheck,
  offers?: StopOffers,
) {
  return service.hook(platform, { ...base, ...input }, stopInbox, offers);
}

/** A fake inbox check: hands out the queued replies once each, counting calls. */
function fakeInbox(replies: string[] = []): StopInboxCheck & { calls: number } {
  const check = Object.assign(
    (): string | undefined => {
      check.calls++;
      return replies.shift();
    },
    { calls: 0 },
  );
  return check;
}

describe('SessionStart', () => {
  it('creates a session and returns its bus ID as context, without posting', () => {
    const result = hook({ source: 'startup' });
    expect(result.action).toBe('context');
    expect(result.session).toMatch(/^claude\/clankers\/[0-9a-f]{4}$/);
    expect(result.context).toContain(result.session);
    expect(store.getSession(result.session)).toMatchObject({
      appSessionId: 'app-123',
      branch: 'main',
      channel: 'proj-clankers',
      announcedAt: null,
    });
    expect(queued('proj-clankers')).toEqual([]);
  });

  it('maps the same app session to the same bus session, per platform', () => {
    const first = hook({});
    expect(hook({ source: 'resume', branch: 'feat/x' }).session).toBe(first.session);
    expect(store.getSession(first.session)?.branch).toBe('feat/x');
    expect(hook({}, 'codex').session).not.toBe(first.session);
  });

  it('uses #agents when there is no project', () => {
    const { session } = hook({ project: undefined });
    expect(store.getSession(session)?.channel).toBe('agents');
  });
});

/** Lets the grace period run out and runs the broker's flush, like its timer would. */
function elapse(ms: number = APPROVAL.graceMs): number {
  advance(ms);
  return service.flushHeldPings();
}

function pingStates(): string[] {
  const rows = store.db.prepare('SELECT state FROM held_pings ORDER BY id').all() as {
    state: string;
  }[];
  return rows.map((row) => row.state);
}

describe('permission pings', () => {
  it("holds a subagent's DM, and a subagent's SessionStart doesn't drop a held one (#309)", () => {
    const held = hook({ event: 'PermissionRequest', toolName: 'Bash', subagent: true });
    expect(held.action).toBe('held');
    hook({ source: 'compact', subagent: true });
    expect(pingStates()).toEqual(['held']);
    expect(elapse()).toBe(1);
    expect(queued(DM_TARGET)).toHaveLength(1);
  });

  it("the main conversation's SessionStart still drops a held DM", () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash' });
    hook({ source: 'compact' });
    expect(elapse()).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
  });

  it('holds the DM for the grace period, then DMs me the tool and command, escaped', () => {
    const result = hook({
      event: 'PermissionRequest',
      toolName: 'PowerShell',
      toolSummary: 'git push <origin> ```x```',
    });
    expect(result.action).toBe('held');
    expect(queued(DM_TARGET)).toEqual([]);
    expect(elapse(APPROVAL.graceMs - 1000)).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
    expect(elapse(1000)).toBe(1);
    const [dm] = queued(DM_TARGET);
    expect(dm).toContain(result.session);
    expect(dm).toContain('*PowerShell*');
    expect(dm).toContain('git push &lt;origin&gt;');
    expect(dm).toContain("'''x'''");
    expect(dm).toContain('Answer in the app');
    expect(pingStates()).toEqual(['sent']);
    // Sent once.
    expect(elapse()).toBe(0);
  });

  it('never returns a decision: there is no allow/deny in the result', () => {
    const result = hook({ event: 'PermissionRequest', toolName: 'Bash' });
    expect(Object.keys(result).sort()).toEqual(['action', 'session']);
  });

  it.each(['PreToolUse', 'Stop', 'UserPromptSubmit', 'SessionStart'])(
    'drops the DM when %s shows I answered in the app',
    (event) => {
      hook({ event: 'PermissionRequest', toolName: 'Bash' });
      advance(5000);
      hook({ event });
      expect(elapse()).toBe(0);
      expect(queued(DM_TARGET)).toEqual([]);
      expect(pingStates()).toEqual(['cancelled']);
      const [cancelled] = store.db
        .prepare("SELECT data FROM events WHERE kind = 'ping.cancelled'")
        .all() as { data: string }[];
      expect(JSON.parse(cancelled?.data ?? '{}')).toMatchObject({ reason: event });
    },
  );

  it('drops a Claude plain DM before grace only on an exact PostToolUse match', () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolCallId: 'call-pending' });
    advance(5000);
    hook({ event: 'PostToolUse' });
    expect(pingStates()).toEqual(['held']);
    hook({ event: 'PostToolUse', toolName: 'Bash', toolCallId: 'call-pending' });
    expect(elapse()).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
    expect(pingStates()).toEqual(['cancelled']);
    const [cancelled] = store.db
      .prepare("SELECT data FROM events WHERE kind = 'ping.cancelled'")
      .all() as { data: string }[];
    expect(JSON.parse(cancelled?.data ?? '{}')).toMatchObject({ reason: 'PostToolUse' });
  });

  it('drops the DM when the session calls an agent-bus tool (it was answered)', () => {
    const { session } = hook({ event: 'PermissionRequest', toolName: 'Bash' });
    service.notify({
      platform: 'claude',
      session,
      key: keyFor(session),
      text: 'carrying on',
      urgency: 'fyi',
    });
    expect(elapse()).toBe(0);
    expect(pingStates()).toEqual(['cancelled']);
  });

  it('keeps the DM, and the session unmarked, when a call is refused for its key (#66)', () => {
    // A refused call proves nothing about the prompt: it may not even be from
    // this session. Only a call whose key matches cancels the held DM.
    const { session } = hook({ event: 'PermissionRequest', toolName: 'Bash' });
    keyFor(session);
    const refusals: [() => unknown, BusError['code']][] = [
      [
        () => service.notify({ platform: 'claude', session, text: 'x', urgency: 'fyi' }),
        'missing_key',
      ],
      [
        () =>
          service.notify({
            platform: 'claude',
            session,
            key: mintSessionKey(),
            text: 'x',
            urgency: 'fyi',
          }),
        'bad_key',
      ],
      [() => service.register({ platform: 'claude', purpose: 'Renamed', session }), 'missing_key'],
      [
        () => service.requireKeyedSession('claude', session, undefined, 'check_inbox'),
        'missing_key',
      ],
    ];
    for (const [call, code] of refusals) {
      try {
        call();
        expect.unreachable();
      } catch (error) {
        expect(error).toBeInstanceOf(BusError);
        expect((error as BusError).code).toBe(code);
      }
    }
    expect(pingStates()).toEqual(['held']);
    expect(store.countEvents({ kind: 'session.used', since: new Date(0) })).toBe(0);
  });

  it("keeps the DM for Claude's Notification about the same prompt", () => {
    hook({ event: 'PermissionRequest', toolName: 'Write' });
    const again = hook({
      event: 'Notification',
      notificationType: 'permission_prompt',
      message: 'needs you',
    });
    expect(again.action).toBe('held');
    hook({ event: 'Notification', notificationType: 'idle_prompt' });
    expect(elapse()).toBe(1);
    expect(queued(DM_TARGET)).toHaveLength(1);
    expect(queued(DM_TARGET)[0]).toContain('*Write*');
  });

  it('a new prompt replaces the held one: the earlier was answered', () => {
    hook({ event: 'PermissionRequest', toolName: 'Write' });
    advance(30_000);
    hook({ event: 'PermissionRequest', toolName: 'Edit' });
    expect(elapse(30_000)).toBe(0); // the first one's time is up, but it was replaced
    expect(elapse(30_000)).toBe(1);
    expect(queued(DM_TARGET)).toEqual([expect.stringContaining('*Edit*')]);
    expect(pingStates()).toEqual(['cancelled', 'sent']);
  });

  it('keeps the 2-minute throttle between DMs that do go out', () => {
    hook({ event: 'PermissionRequest', toolName: 'Write' });
    expect(elapse()).toBe(1);
    hook({ event: 'PermissionRequest', toolName: 'Write' });
    expect(elapse()).toBe(0);
    expect(pingStates()).toEqual(['sent', 'throttled']);
    advance(HOOK_THROTTLE_MS.permission);
    hook({ event: 'PermissionRequest', toolName: 'Write' });
    expect(elapse()).toBe(1);
    expect(queued(DM_TARGET)).toHaveLength(2);
  });

  it('DMs for a Claude permission_prompt notification on its own', () => {
    const result = hook({
      event: 'Notification',
      notificationType: 'permission_prompt',
      message: 'Claude needs your permission to use Bash',
    });
    expect(result.action).toBe('held');
    elapse();
    expect(queued(DM_TARGET)[0]).toContain('Claude needs your permission to use Bash');
  });

  it('ignores other notification types', () => {
    expect(hook({ event: 'Notification', notificationType: 'idle_prompt' }).action).toBe('ignored');
    expect(elapse()).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
  });

  it('stops DMing at the hourly urgent cap without failing anything', () => {
    const { session } = hook({});
    for (let i = 0; i < LIMITS.urgentPerSession; i++) {
      service.notify({
        platform: 'claude',
        session,
        key: keyFor(session),
        text: `u${i}`,
        urgency: 'urgent',
      });
    }
    // notify_human above was an agent-bus call, so the hold below starts clean.
    expect(hook({ event: 'PermissionRequest', toolName: 'Bash' }).action).toBe('held');
    expect(elapse()).toBe(0);
    expect(pingStates()).toEqual(['throttled']);
  });

  it("drops a held DM that's long stale (the broker was down), instead of sending it late", () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash' });
    expect(elapse(APPROVAL.staleMs + 1000)).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
    expect(pingStates()).toEqual(['stale']);
  });

  it("one session moving on doesn't drop another session's DM", () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash' });
    hook({ event: 'PostToolUse', appSessionId: 'app-other' });
    expect(elapse()).toBe(1);
  });

  it("audits holds without the command's text", () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'rm -rf secret-dir' });
    elapse();
    const audit = JSON.stringify(
      store.db.prepare("SELECT data FROM events WHERE kind LIKE 'ping.%'").all(),
    );
    expect(audit).toContain('pingId');
    expect(audit).not.toContain('secret-dir');
  });
});

describe('tool-scoped cancellation and stale plain DM cleanup (#262)', () => {
  function queuedEdits(): { target: string; edit_ts: string; text: string }[] {
    return store.db
      .prepare(
        "SELECT target, edit_ts, text FROM outbox WHERE edit_ts IS NOT NULL AND state = 'queued' ORDER BY id",
      )
      .all() as { target: string; edit_ts: string; text: string }[];
  }

  function markLatestDmSent(channel = 'D_USER', ts = '1700000000.000100'): number {
    const row = store.db
      .prepare(
        'SELECT id FROM outbox WHERE target = ? AND edit_ts IS NULL ORDER BY id DESC LIMIT 1',
      )
      .get(DM_TARGET) as { id: number };
    store.markSent(row.id, channel, ts);
    return row.id;
  }

  it('auto-resolves within 60 s grace: Codex PermissionRequest + matching PostToolUse sends 0 DMs', () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'git status' }, 'codex');
    advance(3000);
    hook({ event: 'PostToolUse', toolName: 'Bash', toolSummary: 'git status' }, 'codex');
    expect(elapse()).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
    expect(pingStates()).toEqual(['cancelled']);
  });

  it('keeps cmd A held when a different command or tool finishes first', () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'npm publish' }, 'codex');
    advance(5000);
    hook({ event: 'PostToolUse', toolName: 'Bash', toolSummary: 'git status' }, 'codex');
    hook({ event: 'PostToolUse', toolName: 'Read', toolSummary: 'README.md' }, 'codex');
    hook({ event: 'PreToolUse', toolName: 'Bash', toolSummary: 'git diff' }, 'codex');
    expect(pingStates()).toEqual(['held']);
    expect(elapse()).toBe(1);
    expect(queued(DM_TARGET)).toEqual([expect.stringContaining('npm publish')]);
  });

  it('leaves session A held when PostToolUse arrives for concurrent session B', () => {
    hook(
      {
        event: 'PermissionRequest',
        appSessionId: 'codex-a',
        toolName: 'Bash',
        toolSummary: 'npm test',
      },
      'codex',
    );
    hook(
      {
        event: 'PostToolUse',
        appSessionId: 'codex-b',
        toolName: 'Bash',
        toolSummary: 'npm test',
      },
      'codex',
    );
    expect(pingStates()).toEqual(['held']);
    expect(elapse()).toBe(1);
    expect(queued(DM_TARGET)).toHaveLength(1);
  });

  it('edits a sent plain DM once on matching PostToolUse and ignores non-matching or repeated events', () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'npm run build' }, 'codex');
    expect(elapse()).toBe(1);
    const postId = markLatestDmSent('D_USER', '1700000000.000101');
    const [sentPing] = store.db.prepare('SELECT id, post_id FROM held_pings').all() as {
      id: number;
      post_id: number | null;
    }[];
    expect(sentPing?.post_id).toBe(postId);

    // Non-matching PostToolUse leaves the sent DM untouched and keeps post_id.
    hook({ event: 'PostToolUse', toolName: 'Bash', toolSummary: 'git status' }, 'codex');
    expect(queuedEdits()).toEqual([]);

    // Matching PostToolUse queues one edit replacing "Answer in the app." and clears post_id.
    hook({ event: 'PostToolUse', toolName: 'Bash', toolSummary: 'npm run build' }, 'codex');
    expect(queuedEdits()).toHaveLength(1);
    expect(queuedEdits()[0]).toMatchObject({
      target: 'D_USER',
      edit_ts: '1700000000.000101',
    });
    expect(queuedEdits()[0]?.text).toContain(':ballot_box_with_check: Answered in the app');
    expect(queuedEdits()[0]?.text).not.toContain('Answer in the app.');
    const [cleared] = store.db
      .prepare('SELECT post_id FROM held_pings WHERE id = ?')
      .all(sentPing?.id ?? -1) as { post_id: number | null }[];
    expect(cleared?.post_id).toBeNull();

    // A second event (Stop) does not queue a second edit.
    store.db.prepare("UPDATE outbox SET state = 'sent' WHERE edit_ts IS NOT NULL").run();
    hook({ event: 'Stop' }, 'codex');
    expect(queuedEdits()).toEqual([]);
  });

  it('edits a sent plain DM on turn-advancing Stop and skips DMs older than APPROVAL.staleMs', () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'npm test' }, 'codex');
    expect(elapse()).toBe(1);
    markLatestDmSent('D_USER', '1700000000.000202');
    hook({ event: 'Stop' }, 'codex');
    expect(queuedEdits()).toHaveLength(1);
    expect(queuedEdits()[0]?.text).toContain('No longer waiting: the session moved on');

    // A DM older than APPROVAL.staleMs is no longer edited.
    store.db.prepare("UPDATE outbox SET state = 'sent' WHERE edit_ts IS NOT NULL").run();
    advance(HOOK_THROTTLE_MS.permission);
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'npm run lint' }, 'codex');
    expect(elapse()).toBe(1);
    markLatestDmSent('D_USER', '1700000000.000303');
    advance(APPROVAL.staleMs + 1000);
    hook({ event: 'Stop' }, 'codex');
    expect(queuedEdits()).toEqual([]);
  });

  it('preserves backwards-compatible cancellation for PostToolUse without toolName, Stop, UserPromptSubmit, mcp and superseded', () => {
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'cmd 1' }, 'codex');
    hook({ event: 'PostToolUse' }, 'codex');
    expect(elapse()).toBe(0);

    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'cmd 2' }, 'codex');
    hook({ event: 'Stop' }, 'codex');
    expect(elapse()).toBe(0);

    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'cmd 3' }, 'codex');
    hook({ event: 'UserPromptSubmit' }, 'codex');
    expect(elapse()).toBe(0);

    const { session } = hook(
      { event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'cmd 4' },
      'codex',
    );
    service.notify({
      platform: 'codex',
      session,
      key: keyFor(session),
      text: 'progress',
      urgency: 'fyi',
    });
    expect(elapse()).toBe(0);

    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: 'cmd 5' }, 'codex');
    hook({ event: 'PermissionRequest', toolName: 'Edit', toolSummary: 'a.ts' }, 'codex');
    expect(elapse()).toBe(1);
    expect(queued(DM_TARGET)).toEqual([expect.stringContaining('a.ts')]);
    expect(pingStates()).toEqual([
      'cancelled',
      'cancelled',
      'cancelled',
      'cancelled',
      'cancelled',
      'sent',
    ]);
  });

  it('redacts session keys in both tool_name and tool_summary before storing or displaying (#262)', () => {
    const key = `abk_${'B'.repeat(43)}`;
    hook(
      {
        event: 'PermissionRequest',
        toolName: `mcp__x__${key}`,
        toolSummary: `cmd --key ${key}`,
      },
      'codex',
    );
    const rows = store.db.prepare('SELECT text, tool_name, tool_summary FROM held_pings').all() as {
      text: string;
      tool_name: string | null;
      tool_summary: string | null;
    }[];
    expect(JSON.stringify(rows)).not.toContain(key);
    expect(rows[0]?.tool_name).toContain('abk_[hidden]');
    expect(rows[0]?.tool_summary).toBeNull();
    expect(elapse()).toBe(1);
    const [dm] = queued(DM_TARGET);
    expect(dm).not.toContain(key);
    expect(dm).toContain('abk_[hidden]');
  });

  it('does not collide on distinct Bash calls with identical first 299 chars or missing summaries (#262)', () => {
    const prefix = `echo ${'a'.repeat(295)}`;
    const reqA = extractHookRequest({
      hook_event_name: 'PermissionRequest',
      session_id: 'app-123',
      tool_name: 'Bash',
      tool_input: { command: `${prefix}A` },
    });
    const postB = extractHookRequest({
      hook_event_name: 'PostToolUse',
      session_id: 'app-123',
      tool_name: 'Bash',
      tool_input: { command: `${prefix}B` },
    });
    expect(reqA?.toolInputHash).toBeDefined();
    expect(postB?.toolInputHash).toBeDefined();
    expect(reqA?.toolInputHash).not.toBe(postB?.toolInputHash);

    hook({ ...reqA, event: 'PermissionRequest' }, 'codex');
    hook({ ...postB, event: 'PostToolUse' }, 'codex');
    expect(pingStates()).toEqual(['held']);

    // Same clipped summary without toolInputHash is treated as ambiguous and preserved.
    hook({ event: 'PermissionRequest', toolName: 'Bash', toolSummary: `${prefix}A` }, 'codex');
    hook({ event: 'PostToolUse', toolName: 'Bash', toolSummary: `${prefix}B` }, 'codex');
    expect(pingStates()).toEqual(['cancelled', 'held']);

    // Missing summary with toolName (and no callId/hash) is also ambiguous and preserved.
    hook({ event: 'PermissionRequest', toolName: 'Bash' }, 'codex');
    hook({ event: 'PostToolUse', toolName: 'Bash' }, 'codex');
    expect(pingStates()).toEqual(['cancelled', 'cancelled', 'held']);
    expect(elapse()).toBe(1);
  });

  it('preserves Phase 4 approval waiter on unrelated PostToolUse and cancels on matching, both during grace and after DM send (#262)', async () => {
    const edits: { channel: string; ts: string; text: string; blocks: unknown }[] = [];
    const approvals = new Approvals({
      store,
      clock: () => now,
      enabled: new Set(['claude']),
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
      editor: {
        update(channel, ts, text, blocks) {
          edits.push({ channel, ts, text, blocks });
        },
      },
    });
    service.useApprovals(approvals);

    // 1. During 60 s grace period: unrelated PostToolUse leaves waiter open; matching closes it.
    const first = hook({
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolSummary: 'npm test',
      toolCallId: 'call-1',
    });
    expect(first.approvalId).toBeDefined();
    const firstAbort = new AbortController();
    const firstWait = approvals.wait(first.approvalId ?? '', 'claude', firstAbort.signal);

    hook({
      event: 'PostToolUse',
      toolName: 'Bash',
      toolSummary: 'git status',
      toolCallId: 'call-other',
    });
    expect(store.getApproval(first.approvalId ?? '')?.state).toBe('waiting');

    hook({
      event: 'PostToolUse',
      toolName: 'Bash',
      toolSummary: 'npm test',
      toolCallId: 'call-1',
    });
    expect(await firstWait).toBe('cancelled');
    expect(store.getApproval(first.approvalId ?? '')?.state).toBe('cancelled');

    // A long command can finish after its DM sends. Even identical arguments do not match a different ID.
    const bashPayload = {
      session_id: base.appSessionId,
      tool_name: 'Bash',
      tool_input: { command: 'npm run build' },
    };
    const request = extractHookRequest(
      { ...bashPayload, hook_event_name: 'PermissionRequest', tool_use_id: 'call-2' },
      { platform: 'claude' },
    );
    expect(request).toMatchObject({ toolInputHash: expect.any(String), toolCallId: 'call-2' });
    const completion = (toolUseId: string) =>
      extractHookRequest(
        { ...bashPayload, hook_event_name: 'PostToolUse', tool_use_id: toolUseId },
        { platform: 'claude' },
      );
    const second = hook(request ?? {});
    expect(second.approvalId).toBeDefined();
    expect(elapse()).toBe(1);
    const approvalPostId = store.getApproval(second.approvalId ?? '')?.postId;
    expect(approvalPostId).not.toBeNull();
    store.markSent(approvalPostId ?? -1, 'D_USER', '1700000000.000555');

    const secondAbort = new AbortController();
    const secondWait = approvals.wait(second.approvalId ?? '', 'claude', secondAbort.signal);
    advance(30_000);

    const unrelated = completion('call-unrelated');
    expect(unrelated).toMatchObject({ toolInputHash: request?.toolInputHash });
    hook(unrelated ?? {});
    expect(store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
    expect(edits).toHaveLength(0);

    hook(completion('call-2') ?? {});
    expect(await secondWait).toBe('cancelled');
    expect(store.getApproval(second.approvalId ?? '')?.state).toBe('cancelled');
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({ channel: 'D_USER', ts: '1700000000.000555' });
    expect(edits[0]?.text).toContain('Answered in the app');
    expect(edits[0]?.blocks).toEqual([
      expect.objectContaining({ type: 'section' }),
      expect.objectContaining({ type: 'context' }),
    ]);
    hook({ event: 'Stop' });
    expect(edits).toHaveLength(1);
  });

  it('keeps Phase 4 waiter open for lossy toolCallIds, ID-on-one-side, or disagreeing input hashes (#262)', () => {
    const approvals = new Approvals({
      store,
      clock: () => now,
      enabled: new Set(['claude']),
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
    });
    service.useApprovals(approvals);

    const sameHash = 'a'.repeat(64);
    const otherHash = 'b'.repeat(64);

    // (a1) Over-long toolCallIds that share a 200-char prefix are discarded as ambiguous.
    const longPrefix = 'id-' + 'x'.repeat(200);
    const overLong = hook({
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolCallId: `${longPrefix}1`,
    });
    hook({
      event: 'PostToolUse',
      toolName: 'Bash',
      toolCallId: `${longPrefix}2`,
    });
    expect(store.getApproval(overLong.approvalId ?? '')?.state).toBe('waiting');
    expect(store.heldPings(overLong.session)).toHaveLength(1);

    // (a2) Session-key-shaped toolCallIds that would collapse under redaction are discarded.
    const key1 = `call-abk_${'C'.repeat(43)}`;
    const key2 = `call-abk_${'D'.repeat(43)}`;
    const keyId = hook({
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolCallId: key1,
    });
    hook({
      event: 'PostToolUse',
      toolName: 'Bash',
      toolCallId: key2,
    });
    expect(store.getApproval(keyId.approvalId ?? '')?.state).toBe('waiting');
    expect(store.heldPings(keyId.session)).toHaveLength(1);

    // (b1) Equal toolInputHash with toolCallId only on the held call stays open.
    const idOnHeldOnly = hook({
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolSummary: 'npm test',
      toolCallId: 'call-held',
      toolInputHash: sameHash,
    });
    hook({
      event: 'PostToolUse',
      toolName: 'Bash',
      toolSummary: 'npm test',
      toolInputHash: sameHash,
    });
    expect(store.getApproval(idOnHeldOnly.approvalId ?? '')?.state).toBe('waiting');
    expect(store.heldPings(idOnHeldOnly.session)).toHaveLength(1);

    // (b2) Equal toolInputHash with toolCallId only on the PostToolUse event stays open.
    const idOnEventOnly = hook({
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolSummary: 'npm test',
      toolInputHash: sameHash,
    });
    hook({
      event: 'PostToolUse',
      toolName: 'Bash',
      toolSummary: 'npm test',
      toolCallId: 'call-event',
      toolInputHash: sameHash,
    });
    expect(store.getApproval(idOnEventOnly.approvalId ?? '')?.state).toBe('waiting');
    expect(store.heldPings(idOnEventOnly.session)).toHaveLength(1);

    // (c) Matching toolCallId with disagreeing toolInputHash stays open.
    const hashMismatch = hook({
      event: 'PermissionRequest',
      toolName: 'Bash',
      toolCallId: 'call-same',
      toolInputHash: sameHash,
    });
    hook({
      event: 'PostToolUse',
      toolName: 'Bash',
      toolCallId: 'call-same',
      toolInputHash: otherHash,
    });
    expect(store.getApproval(hashMismatch.approvalId ?? '')?.state).toBe('waiting');
    expect(store.heldPings(hashMismatch.session)).toHaveLength(1);
  });
  describe('lossy invocation IDs from extraction to broker (#262)', () => {
    const lossyA = `id-${'x'.repeat(210)}A`;
    const lossyB = `id-${'x'.repeat(210)}B`;
    const keyShaped = `call-abk_${'K'.repeat(43)}`;

    /** A Codex-shaped payload run through the real hook extraction. */
    function payload(
      event: string,
      toolUseId: string | undefined,
      toolInput: Record<string, unknown> | undefined,
      toolName: string | null = 'Bash',
    ): Partial<HookInput> {
      const request = extractHookRequest(
        {
          hook_event_name: event,
          session_id: 'app-123',
          ...(toolName === null ? {} : { tool_name: toolName }),
          ...(toolUseId === undefined ? {} : { tool_use_id: toolUseId }),
          ...(toolInput === undefined ? {} : { tool_input: toolInput }),
        },
        { platform: 'codex' },
      );
      expect(request).toBeDefined();
      return request as Partial<HookInput>;
    }

    function useApprovals(): Approvals {
      const approvals = new Approvals({
        store,
        clock: () => now,
        enabled: new Set(['claude']),
        queue: { kick: () => undefined },
        humanUserId: USER_ID,
      });
      service.useApprovals(approvals);
      return approvals;
    }

    it('keeps an ID-less Claude approval until an identical call with an ID finishes (#465)', async () => {
      const update = vi.fn();
      service.useApprovals(
        new Approvals({
          store,
          clock: () => now,
          enabled: new Set(['claude']),
          queue: { kick: () => undefined },
          humanUserId: USER_ID,
          editor: { update },
        }),
      );

      const input = { command: 'npm run build' };
      const request = payload('PermissionRequest', undefined, input);
      expect(request.toolCallId).toBeUndefined();
      const held = hook(request);
      expect(held.approvalId).toBeDefined();
      const approvalId = held.approvalId ?? '';

      hook({ event: 'PostToolBatch' });
      expect(store.getApproval(approvalId)?.state).toBe('waiting');
      hook(payload('PostToolUse', undefined, input));
      expect(store.getApproval(approvalId)?.state).toBe('waiting');
      expect(elapse()).toBe(1);
      const postId = store.getApproval(approvalId)?.postId ?? -1;
      expect(store.getPost(postId)?.blocks).toEqual(
        expect.arrayContaining([expect.objectContaining({ type: 'actions' })]),
      );
      store.markSent(postId, 'D_USER', '1700000000.000278');
      advance(30_000);

      hook(payload('PostToolUse', 'call-identical-command', input));
      expect(store.getApproval(approvalId)).toMatchObject({
        state: 'cancelled',
        reason: 'PostToolUse_identical',
      });
      await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
      expect(update).toHaveBeenCalledExactlyOnceWith(
        'D_USER',
        '1700000000.000278',
        expect.stringContaining('An identical call finished'),
        [
          expect.objectContaining({ type: 'section' }),
          expect.objectContaining({ type: 'context' }),
        ],
      );
    });

    it('keeps a Phase 4 wait open when a rejected ID is the only identity on the event', () => {
      useApprovals();
      const held = hook(payload('PermissionRequest', 'call-held', { command: 'npm test' }));
      expect(held.approvalId).toBeDefined();

      // No tool name, input or usable ID: used to read as a legacy session-wide event.
      for (const id of [lossyA, keyShaped]) {
        expect(payload('PostToolUse', id, undefined, null)).toMatchObject({
          toolIdRejected: true,
        });
        hook(payload('PostToolUse', id, undefined, null));
        hook(payload('PreToolUse', id, undefined, null));
        expect(store.getApproval(held.approvalId ?? '')?.state).toBe('waiting');
      }
      expect(store.heldPings(held.session)).toHaveLength(1);

      // A fieldless Claude completion cannot identify the waiting prompt either.
      hook(payload('PostToolUse', undefined, undefined, null));
      expect(store.getApproval(held.approvalId ?? '')?.state).toBe('waiting');
      hook({ event: 'Stop' });
      expect(store.getApproval(held.approvalId ?? '')?.state).toBe('cancelled');
    });

    it('keeps a Phase 4 wait open when both calls had rejected IDs and equal hashes', () => {
      useApprovals();
      const input = { command: 'npm test' };
      const held = hook(payload('PermissionRequest', lossyA, input));
      const ping = store.heldPings(held.session)[0];
      expect(ping?.toolInputHash).toMatch(/^[0-9a-f]{64}$/);

      hook(payload('PostToolUse', lossyB, input));
      hook(payload('PostToolUse', lossyA, input));
      hook(payload('PostToolUse', keyShaped, input));
      expect(store.getApproval(held.approvalId ?? '')?.state).toBe('waiting');
      expect(store.heldPings(held.session)).toHaveLength(1);
    });

    it('keeps a held Codex DM when a rejected ID meets an absent one with equal hashes', () => {
      const input = { command: 'npm test' };
      hook(payload('PermissionRequest', undefined, input), 'codex');
      hook(payload('PostToolUse', lossyA, input), 'codex');
      expect(pingStates()).toEqual(['held']);

      hook(payload('PermissionRequest', lossyA, input), 'codex');
      hook(payload('PostToolUse', lossyB, input), 'codex');
      hook(payload('PostToolUse', undefined, input), 'codex');
      expect(pingStates()).toEqual(['cancelled', 'held']);
    });

    describe('Codex plain DM exception with the real asymmetric payload', () => {
      const input = { command: 'npm run build' };

      it('closes the DM on its own completion: no ID on the request, an ID on the PostToolUse', () => {
        hook(payload('PermissionRequest', undefined, input), 'codex');
        expect(elapse()).toBe(1);
        markLatestDmSent('D_USER', '1700000000.000201');

        hook(payload('PostToolUse', 'call_codex_1', { command: 'npm run lint' }), 'codex');
        expect(queuedEdits()).toEqual([]);
        expect(pingStates()).toEqual(['sent']);

        hook(payload('PostToolUse', 'call_codex_1', input), 'codex');
        expect(queuedEdits()).toHaveLength(1);
        expect(queuedEdits()[0]).toMatchObject({ target: 'D_USER', edit_ts: '1700000000.000201' });
      });

      describe('when only the request carries the approval fields', () => {
        // Codex adds these to the PermissionRequest; its PostToolUse has the command alone.
        const asked = {
          ...input,
          description: 'Build needs network access',
          sandbox_permissions: 'require_escalated',
        };

        it('drops the held DM on completion within the grace period', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          advance(5000);
          hook(payload('PostToolUse', 'call_codex_6', input), 'codex');
          expect(pingStates()).toEqual(['cancelled']);
          expect(elapse()).toBe(0);
          expect(queued(DM_TARGET)).toEqual([]);
        });

        it('edits a sent DM to "Answered in the app", and Stop does not edit it again', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          expect(elapse()).toBe(1);
          markLatestDmSent('D_USER', '1700000000.000262');

          hook(payload('PostToolUse', 'call_codex_7', input), 'codex');
          hook({ event: 'Stop' }, 'codex');
          expect(queuedEdits()).toHaveLength(1);
          expect(queuedEdits()[0]).toMatchObject({
            edit_ts: '1700000000.000262',
            text: expect.stringContaining('Answered in the app'),
          });
        });

        it('keeps one timely DM when a different command finishes first', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(payload('PostToolUse', 'call_codex_8', { command: 'npm run lint' }), 'codex');
          hook(payload('PostToolUse', 'call_codex_9', { command: 'npm run build ' }), 'codex');
          expect(pingStates()).toEqual(['held']);
          expect(elapse()).toBe(1);
          expect(queued(DM_TARGET)).toEqual([expect.stringContaining('npm run build')]);
        });

        it('keeps the DM when the completion has a rejected ID or no input', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(payload('PostToolUse', lossyA, input), 'codex');
          hook(payload('PostToolUse', 'call_codex_10', undefined), 'codex');
          expect(pingStates()).toEqual(['held']);
          expect(elapse()).toBe(1);
        });

        it('keeps the DM when two requests differ only in their description', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(
            payload('PermissionRequest', undefined, { ...asked, description: 'Try again' }),
            'codex',
          );
          hook(payload('PostToolUse', 'call_codex_11', input), 'codex');
          expect(pingStates()).toEqual(['cancelled', 'held']);
        });

        it.each(['Stop', 'UserPromptSubmit', 'mcp'] as const)(
          'keeps the DM when an earlier run was cancelled by %s and then finishes (#398)',
          (cancelBy) => {
            const first = hook(payload('PermissionRequest', undefined, asked), 'codex');
            advance(5000);
            if (cancelBy === 'mcp') {
              service.notify({
                platform: 'codex',
                session: first.session,
                key: keyFor(first.session),
                text: 'still working',
                urgency: 'fyi',
              });
            } else {
              hook({ event: cancelBy }, 'codex');
            }
            expect(pingStates()).toEqual(['cancelled']);

            // Same command requested again while the first run may still be running.
            hook(payload('PermissionRequest', undefined, asked), 'codex');
            expect(pingStates()).toEqual(['cancelled', 'held']);

            // First run finishes: must leave the second alert open.
            hook(payload('PostToolUse', 'call_codex_14', input), 'codex');
            expect(pingStates()).toEqual(['cancelled', 'held']);
            expect(elapse()).toBe(1);
            expect(queued(DM_TARGET)).toEqual([expect.stringContaining('npm run build')]);
          },
        );

        it('keeps the DM when an earlier sent DM was cleared by Stop and then finishes (#398)', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          expect(elapse()).toBe(1);
          markLatestDmSent('D_USER', '1700000000.000398');

          hook({ event: 'Stop' }, 'codex');
          expect(queuedEdits()).toHaveLength(1);

          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(payload('PostToolUse', 'call_codex_15', input), 'codex');
          expect(pingStates()).toEqual(['sent', 'held']);
          // Advance past the 2-minute permission throttle so the second DM can send.
          advance(HOOK_THROTTLE_MS.permission);
          expect(elapse()).toBe(1);
        });

        it('still clears a later run after an earlier run finished on PostToolUse (#398)', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(payload('PostToolUse', 'call_codex_16', input), 'codex');
          expect(pingStates()).toEqual(['cancelled']);

          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(payload('PostToolUse', 'call_codex_17', input), 'codex');
          expect(pingStates()).toEqual(['cancelled', 'cancelled']);
          expect(elapse()).toBe(0);
        });

        it('still clears a later run after an earlier sent DM was cleared by PostToolUse (#398)', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          expect(elapse()).toBe(1);
          markLatestDmSent('D_USER', '1700000000.000399');

          hook(payload('PostToolUse', 'call_codex_18', input), 'codex');
          expect(queuedEdits()).toHaveLength(1);

          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(payload('PostToolUse', 'call_codex_19', input), 'codex');
          expect(pingStates()).toEqual(['sent', 'cancelled']);
          expect(elapse()).toBe(0);
        });

        it('stops counting a cancelled run as a sibling once staleMs has passed (#398)', () => {
          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook({ event: 'Stop' }, 'codex');
          advance(APPROVAL.staleMs + 1000);

          hook(payload('PermissionRequest', undefined, asked), 'codex');
          hook(payload('PostToolUse', 'call_codex_20', input), 'codex');
          expect(pingStates()).toEqual(['cancelled', 'cancelled']);
          expect(elapse()).toBe(0);
        });

        function enableCodexApprovals(): void {
          service.useApprovals(
            new Approvals({
              store,
              clock: () => now,
              enabled: new Set(['codex']),
              queue: { kick: () => undefined },
              humanUserId: USER_ID,
            }),
          );
        }

        it('closes a waiting approval when both events carry the same ID', () => {
          enableCodexApprovals();
          const { approvalId = '' } = hook(
            payload('PermissionRequest', 'call_codex_13', asked),
            'codex',
          );
          expect(store.getApproval(approvalId)?.state).toBe('waiting');

          hook(payload('PostToolUse', 'call_codex_13', input), 'codex');
          expect(pingStates()).toEqual(['cancelled']);
          expect(store.getApproval(approvalId)?.state).toBe('cancelled');
        });

        it.each([
          ['an ID on the completion only', 'call_codex_12'],
          ['no ID on either side', undefined],
        ])('keeps a waiting approval open until Stop: %s', (_name, toolUseId) => {
          enableCodexApprovals();
          const { approvalId = '' } = hook(payload('PermissionRequest', undefined, asked), 'codex');
          expect(store.getApproval(approvalId)?.state).toBe('waiting');

          hook(payload('PostToolUse', toolUseId, input), 'codex');
          expect(pingStates()).toEqual(['held']);
          expect(store.getApproval(approvalId)?.state).toBe('waiting');

          expect(elapse()).toBe(1);
          markLatestDmSent('D_USER', '1700000000.000263');
          hook(payload('PostToolUse', toolUseId, input), 'codex');
          expect(store.getApproval(approvalId)?.state).toBe('waiting');
          expect(queuedEdits()).toEqual([]);

          hook({ event: 'Stop' }, 'codex');
          expect(store.getApproval(approvalId)?.state).toBe('cancelled');
        });
      });

      it("does not let another call's PreToolUse with identical arguments close it", () => {
        hook(payload('PermissionRequest', undefined, input), 'codex');
        hook(payload('PreToolUse', 'call_codex_2', input), 'codex');
        hook(payload('PreToolUse', undefined, input), 'codex');
        expect(pingStates()).toEqual(['held']);
        expect(elapse()).toBe(1);
      });

      it('keeps the DM when an overlapping call was superseded and has no alert row left', () => {
        hook(payload('PermissionRequest', undefined, input), 'codex');
        // A second prompt supersedes the first held DM while its call may still run.
        hook(payload('PermissionRequest', undefined, input), 'codex');
        expect(pingStates()).toEqual(['cancelled', 'held']);

        hook(payload('PostToolUse', 'call_codex_4', input), 'codex');
        expect(pingStates()).toEqual(['cancelled', 'held']);
        expect(elapse()).toBe(1);
      });

      it('keeps a Phase 4 wait open when a superseded call shares the fingerprint', () => {
        useApprovals();
        hook(payload('PermissionRequest', undefined, input));
        const second = hook(payload('PermissionRequest', undefined, input));
        expect(second.approvalId).toBeDefined();
        hook(payload('PostToolUse', undefined, input));
        expect(store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
      });

      it('keeps the DM when an overlapping call was throttled and never sent', () => {
        // An earlier permission DM within the throttle window throttles the next one.
        hook(payload('PermissionRequest', undefined, { command: 'git status' }), 'codex');
        expect(elapse()).toBe(1);
        hook(payload('PermissionRequest', undefined, input), 'codex');
        expect(elapse()).toBe(0);
        expect(pingStates()).toEqual(['sent', 'throttled']);

        hook(payload('PermissionRequest', undefined, input), 'codex');
        hook(payload('PostToolUse', 'call_codex_5', input), 'codex');
        expect(pingStates()).toEqual(['sent', 'throttled', 'held']);
      });

      it('keeps a Phase 4 wait open when a flushed approval of the same call is approved and running', () => {
        useApprovals();
        const first = hook(payload('PermissionRequest', undefined, input));
        expect(first.approvalId).toBeDefined();
        expect(elapse()).toBe(1);
        expect(store.heldPings(first.session)).toHaveLength(0);
        store.closeApproval(first.approvalId ?? '', 'approved', 'test');

        const second = hook(payload('PermissionRequest', undefined, input));
        expect(second.approvalId).toBeDefined();
        hook(payload('PostToolUse', undefined, input));
        expect(store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
      });

      it('keeps a Phase 4 wait open when a flushed approval of the same call was superseded', () => {
        useApprovals();
        const first = hook(payload('PermissionRequest', undefined, input));
        expect(elapse()).toBe(1);
        const second = hook(payload('PermissionRequest', undefined, input));
        expect(store.getApproval(first.approvalId ?? '')).toMatchObject({
          state: 'cancelled',
          reason: 'superseded',
        });
        hook(payload('PostToolUse', undefined, input));
        expect(store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
      });

      it('keeps a Phase 4 wait open when a flushed approval of the same call was cancelled by Stop (#398)', () => {
        useApprovals();
        const first = hook(payload('PermissionRequest', undefined, input));
        expect(elapse()).toBe(1);
        hook({ event: 'Stop' });
        expect(store.getApproval(first.approvalId ?? '')).toMatchObject({
          state: 'cancelled',
          reason: 'Stop',
        });
        const second = hook(payload('PermissionRequest', undefined, input));
        // PreToolUse without an ID uses fingerprint matching on Claude, so the
        // earlier Stop-cancelled flushed approval must count as a sibling.
        hook(payload('PreToolUse', undefined, input));
        expect(store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
      });

      it('keeps a Phase 4 wait open when a flushed approval of the same call expired', () => {
        useApprovals();
        const first = hook(payload('PermissionRequest', undefined, input));
        expect(elapse()).toBe(1);
        store.closeApproval(first.approvalId ?? '', 'expired', 'test');
        const second = hook(payload('PermissionRequest', undefined, input));
        hook(payload('PostToolUse', undefined, input));
        expect(store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
      });

      it('keeps the DM when two pending calls share one fingerprint', () => {
        hook(payload('PermissionRequest', undefined, input), 'codex');
        expect(elapse()).toBe(1);
        markLatestDmSent('D_USER', '1700000000.000202');
        hook(payload('PermissionRequest', undefined, input), 'codex');

        hook(payload('PostToolUse', 'call_codex_3', input), 'codex');
        expect(queuedEdits()).toEqual([]);
        expect(pingStates()).toEqual(['sent', 'held']);
      });
    });
  });
});

describe('approval prompts for read-only tools (#27)', () => {
  it.each([
    'Read',
    'Glob',
    'Grep',
    'LS',
    'NotebookRead',
    'WebFetch',
    'WebSearch',
    'BashOutput',
    'ListMcpResourcesTool',
    'ReadMcpResourceTool',
    'mcp__claude-in-chrome__get_page_text',
    'mcp__claude-in-chrome__read_page',
    'mcp__claude-in-chrome__find',
    'mcp__claude-in-chrome__tabs_context_mcp',
    'mcp__Claude_Browser__tabs_context',
    'mcp__Claude_Browser__read_console_messages',
    'mcp__github__list_issues',
    'mcp__github__search_code',
    'mcp__github__GET_ISSUE',
    'mcp__fetch__fetch',
    'mcp__docs__view_page',
    'mcp__agent_bus_two__describe_thing',
  ])('sends no DM for %s', (toolName) => {
    expect(hook({ event: 'PermissionRequest', toolName }).action).toBe('read_only');
    expect(elapse()).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
  });

  it.each([
    ['Bash', undefined],
    ['PowerShell', undefined],
    ['Write', undefined],
    ['Edit', undefined],
    ['NotebookEdit', undefined],
    ['KillShell', undefined],
    ['mcp__postgres__query', undefined],
    ['mcp__slack__post_message', undefined],
    ['mcp__github__create_issue', undefined],
    ['mcp__x__getaway', undefined], // "get" must be a whole word
    ['mcp__x__getJiraIssue', undefined],
    ['mcp__claude-in-chrome__navigate', undefined],
    ['mcp__claude-in-chrome__computer', 'left_click'],
    ['mcp__claude-in-chrome__computer', undefined], // no action: can't tell
    ['get_page_text', undefined], // not an MCP tool name
    ['mcp__get_x', undefined], // no server part
    ['mcp__s__x__get_y', undefined], // the tool part can't hide behind `__`
    // A read verb first, but a write word in the name (review of #53).
    ['mcp__gdocs__find_and_replace', undefined],
    ['mcp__zapier__find_or_create_contact', undefined],
    ['mcp__db__get_or_create_user', undefined],
    ['mcp__editor__search_and_replace', undefined],
    ['mcp__gmail__read_and_archive', undefined],
    ['mcp__x__list_and_delete_old', undefined],
    ['mcp__x__get_then_send', undefined],
    ['mcp__x__view_and_approve', undefined],
  ])('still DMs for %s (action %s)', (toolName, toolAction) => {
    const result = hook({ event: 'PermissionRequest', toolName, toolAction });
    expect(result.action).toBe('held');
    expect(elapse()).toBe(1);
  });

  it.each(['screenshot', 'zoom'])(
    'sends no DM for a browser computer call whose action is %s',
    (toolAction) => {
      const result = hook({
        event: 'PermissionRequest',
        toolName: 'mcp__claude-in-chrome__computer',
        toolAction,
      });
      expect(result.action).toBe('read_only');
    },
  );

  it("trusts the call's action, not its display summary", () => {
    // A click whose description reads like a screenshot still DMs.
    const result = hook({
      event: 'PermissionRequest',
      toolName: 'mcp__claude-in-chrome__computer',
      toolSummary: 'action: screenshot',
      toolAction: 'left_click',
    });
    expect(result.action).toBe('held');
  });

  it.each([
    ['Claude needs your permission to use Read', 'read_only'],
    ['Claude needs your permission to use Read.', 'read_only'],
    ['Claude needs your permission to use mcp__github__get_issue', 'read_only'],
    ['Claude needs your permission to use mcp__gdocs__find_and_replace', 'held'],
    ['Claude needs your permission to use Bash', 'held'],
    ['Claude needs your permission', 'held'],
    // A computer Notification carries no action, so it DMs.
    ['Claude needs your permission to use mcp__claude-in-chrome__computer', 'held'],
  ])("reads the tool from Claude's notification message: %j", (message, action) => {
    expect(
      hook({ event: 'Notification', notificationType: 'permission_prompt', message }).action,
    ).toBe(action);
  });

  describe("Claude's Notification for the same read-only prompt", () => {
    const notification = (
      message = 'Claude needs your permission to use github - get_issue (MCP)',
    ) => hook({ event: 'Notification', notificationType: 'permission_prompt', message });

    it('sends no DM when it follows a read-only PermissionRequest at once, whatever it names', () => {
      hook({ event: 'PermissionRequest', toolName: 'mcp__github__get_issue' });
      advance(2000);
      expect(notification().action).toBe('read_only');
      expect(elapse()).toBe(0);
    });

    it('DMs when it comes later than that (a new prompt)', () => {
      hook({ event: 'PermissionRequest', toolName: 'mcp__github__get_issue' });
      advance(11_000);
      expect(notification().action).toBe('held');
      expect(elapse()).toBe(1);
    });

    it('DMs when another event came in between', () => {
      hook({ event: 'PermissionRequest', toolName: 'Read' });
      hook({ event: 'UserPromptSubmit' });
      expect(notification().action).toBe('held');
    });

    it('joins a held DM rather than skipping it', () => {
      hook({ event: 'PermissionRequest', toolName: 'Bash' });
      hook({ event: 'PermissionRequest', toolName: 'Read' });
      expect(notification('Claude needs your permission to use Bash').action).toBe('held');
      expect(elapse()).toBe(1);
      expect(queued(DM_TARGET)).toEqual([expect.stringContaining('*Bash*')]);
    });
  });

  it('leaves a held DM alone: it may be for a write prompt that still waits', () => {
    // Parallel subagents share a session: A waits on Bash, B asks for Read.
    hook({ event: 'PermissionRequest', toolName: 'Bash' });
    advance(10_000);
    hook({ event: 'PermissionRequest', toolName: 'Read' });
    expect(elapse(APPROVAL.graceMs - 10_000)).toBe(1);
    expect(queued(DM_TARGET)).toEqual([expect.stringContaining('*Bash*')]);
    expect(pingStates()).toEqual(['sent']);
  });

  it("doesn't use up the throttle, so the next real prompt still DMs", () => {
    hook({ event: 'PermissionRequest', toolName: 'Grep' });
    hook({ event: 'PermissionRequest', toolName: 'Bash' });
    expect(elapse()).toBe(1);
    expect(queued(DM_TARGET)).toEqual([expect.stringContaining('*Bash*')]);
  });

  it('audits the skipped prompt', () => {
    hook({ event: 'PermissionRequest', toolName: 'Grep' });
    expect(
      store.countEvents({
        kind: 'hook',
        since: new Date(0),
        dataField: { name: 'action', value: 'read_only' },
      }),
    ).toBe(1);
  });
});

describe("approval prompts for agent-bus's own tools (#107)", () => {
  it.each([
    ['Claude', 'mcp__agent-bus__register'],
    ['Codex', 'mcp__agent_bus__create_task'],
  ])('holds the DM for %s naming (%s), then sends it after the grace period', (_, toolName) => {
    expect(hook({ event: 'PermissionRequest', toolName }).action).toBe('held');
    expect(queued(DM_TARGET)).toEqual([]);
    expect(elapse(APPROVAL.graceMs - 1)).toBe(0);
    expect(elapse(1)).toBe(1);
    const [dm] = queued(DM_TARGET);
    expect(dm).toContain(toolName);
    expect(dm).toContain("this session can't reach you through the bus");
  });

  it('holds even a read-only agent-bus tool: the session is stuck all the same', () => {
    expect(
      hook({ event: 'PermissionRequest', toolName: 'mcp__agent_bus__list_tasks' }).action,
    ).toBe('held');
    expect(elapse()).toBe(1);
  });

  it('cancels the DM once the prompt is answered and the agent-bus call arrives', () => {
    const { session } = hook({
      event: 'PermissionRequest',
      toolName: 'mcp__agent_bus__create_task',
    });
    service.notify({
      platform: 'claude',
      session,
      key: keyFor(session),
      text: 'task created',
      urgency: 'fyi',
    });
    expect(elapse()).toBe(0);
    expect(pingStates()).toEqual(['cancelled']);
    expect(queued(DM_TARGET)).toEqual([]);
  });

  it("joins Claude's permission_prompt notification to the held DM, by its message", () => {
    hook({ event: 'PermissionRequest', toolName: 'mcp__agent-bus__notify_human' });
    expect(
      hook({
        event: 'Notification',
        notificationType: 'permission_prompt',
        message: 'Claude needs your permission to use mcp__agent-bus__notify_human',
      }).action,
    ).toBe('held');
    expect(elapse()).toBe(1);
    expect(pingStates()).toEqual(['sent']);
  });

  it.each(['mcp__agent-busy__x', 'mcp__other__agent-bus', 'agent-bus', 'mcp__slack__post'])(
    'treats other tools such as %s as ordinary prompts',
    (toolName) => {
      expect(hook({ event: 'PermissionRequest', toolName }).action).toBe('held');
      expect(elapse()).toBe(1);
      expect(queued(DM_TARGET)[0]).not.toContain('agent-bus tool');
    },
  );

  it('never puts a session key in the held DM, even from an older hook CLI', () => {
    const key = `abk_${'A'.repeat(43)}`;
    hook({
      event: 'PermissionRequest',
      toolName: 'mcp__agent_bus__create_task',
      toolSummary: `session: codex/agent-bus/3497; key: ${key}; title: Add tests`,
    });
    const held = store.db.prepare('SELECT text, tool_summary FROM held_pings').all() as {
      text: string;
      tool_summary: string | null;
    }[];
    expect(JSON.stringify(held)).not.toContain(key);
    expect(elapse()).toBe(1);
    const [dm] = queued(DM_TARGET);
    expect(dm).not.toContain(key);
    expect(dm).toContain('abk_[hidden]');
    expect(dm).toContain('title: Add tests');
  });

  it('marks the held DM as an agent-bus tool in the audit log', () => {
    hook({ event: 'PermissionRequest', toolName: 'mcp__agent_bus__register' });
    const [held] = store.db.prepare("SELECT data FROM events WHERE kind = 'ping.held'").all() as {
      data: string;
    }[];
    expect(JSON.parse(held?.data ?? '{}')).toMatchObject({ ownTool: true });
  });
});

describe('unlinked sibling session own-tool MCP correlation (#444)', () => {
  function queuedEdits(): { target: string; edit_ts: string; text: string }[] {
    return store.db
      .prepare(
        "SELECT target, edit_ts, text FROM outbox WHERE edit_ts IS NOT NULL AND state = 'queued' ORDER BY id",
      )
      .all() as { target: string; edit_ts: string; text: string }[];
  }

  function markLatestDmSent(channel = 'D_USER', ts = '1700000000.000444'): number {
    const row = store.db
      .prepare(
        'SELECT id FROM outbox WHERE target = ? AND edit_ts IS NULL ORDER BY id DESC LIMIT 1',
      )
      .get(DM_TARGET) as { id: number };
    store.markSent(row.id, channel, ts);
    return row.id;
  }

  function codexPayload(
    event: string,
    toolName: string,
    toolInput: Record<string, unknown>,
    options: { appSessionId?: string; toolUseId?: string } = {},
  ): Partial<HookInput> {
    const request = extractHookRequest(
      {
        hook_event_name: event,
        session_id: options.appSessionId ?? 'codex-hook-1',
        tool_name: toolName,
        tool_input: toolInput,
        ...(options.toolUseId !== undefined ? { tool_use_id: options.toolUseId } : {}),
      },
      { platform: 'codex' },
    );
    expect(request).toBeDefined();
    return request as Partial<HookInput>;
  }

  it('clears a Codex hook-verified held_ping with null tool_call_id when the unlinked sibling executes the MCP tool before grace expires', () => {
    const hooked = hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({
      platform: 'codex',
      purpose: 'root worker: polling',
      scope: 'all',
    });
    expect(unlinked.session.appSessionId).toBeNull();
    expect(unlinked.session.hookVerified).toBe(false);

    // PermissionRequest lands on the hook-verified session with null tool_call_id.
    const req = codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
      session: unlinked.session.id,
      key: unlinked.key,
      repo: 'agent-bus',
    });
    expect(req.toolCallId).toBeUndefined();
    expect(hook(req, 'codex').action).toBe('held');
    const [heldPing] = store.heldPings(hooked.session);
    expect(heldPing?.toolCallId).toBeNull();

    // The approved MCP call runs under the unlinked sibling session.
    advance(5000);
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');

    // Subsequent unrelated tool completions on the hook-verified session do not re-arm anything.
    hook(
      codexPayload(
        'PostToolUse',
        'Bash',
        { command: 'git status' },
        { toolUseId: 'call_next_bash' },
      ),
      'codex',
    );

    expect(pingStates()).toEqual(['cancelled']);
    expect(elapse()).toBe(0);
    expect(queued(DM_TARGET)).toEqual([]);
    const [cancelled] = store.db
      .prepare("SELECT data FROM events WHERE kind = 'ping.cancelled'")
      .all() as { data: string }[];
    expect(JSON.parse(cancelled?.data ?? '{}')).toMatchObject({ reason: 'mcp' });
  });

  it('edits a recently sent plain DM once when the unlinked sibling resolves the call after grace expires', () => {
    hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({ platform: 'codex', purpose: 'root worker' });

    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
        session: unlinked.session.id,
        key: unlinked.key,
        repo: 'agent-bus',
      }),
      'codex',
    );
    expect(elapse()).toBe(1);
    markLatestDmSent('D_USER', '1700000000.000444');

    // Late resolution via the unlinked sibling's MCP call edits the plain DM once.
    advance(10_000);
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    expect(queuedEdits()).toHaveLength(1);
    expect(queuedEdits()[0]).toMatchObject({
      target: 'D_USER',
      edit_ts: '1700000000.000444',
      text: expect.stringContaining('No longer waiting: the session moved on'),
    });
    expect(queuedEdits()[0]?.text).not.toContain('Answer in the app.');

    // A later Stop does not queue a second edit.
    store.db.prepare("UPDATE outbox SET state = 'sent' WHERE edit_ts IS NOT NULL").run();
    hook({ event: 'Stop', appSessionId: 'codex-hook-1' }, 'codex');
    expect(queuedEdits()).toEqual([]);
  });

  it('still clears the sibling held_ping when the own-tool summary has >3 args and clips a later arg', () => {
    const hooked = hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({ platform: 'codex', purpose: 'root worker' });

    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__create_task', {
        title: 'Review PR',
        brief: 'x'.repeat(120),
        to_platform: 'claude',
        to_project: 'agent-bus',
        session: unlinked.session.id,
        key: unlinked.key,
      }),
      'codex',
    );
    // Clipped summary nulls held_pings.tool_summary, yet correlation still succeeds.
    expect(store.heldPings(hooked.session)[0]?.toolSummary).toBeNull();

    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'create_task');
    expect(pingStates()).toEqual(['cancelled']);
    expect(elapse()).toBe(0);
  });

  it('clears a repeated own-tool call even after an earlier identical ping was superseded (#398 interaction)', () => {
    hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({ platform: 'codex', purpose: 'root worker' });
    const args = { session: unlinked.session.id, key: unlinked.key, repo: 'agent-bus' };

    hook(codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', args), 'codex');
    hook(codexPayload('PermissionRequest', 'Bash', { command: 'git status' }), 'codex');
    hook(
      codexPayload('PostToolUse', 'Bash', { command: 'git status' }, { toolUseId: 'call_bash_1' }),
      'codex',
    );
    expect(pingStates()).toEqual(['cancelled', 'cancelled']);

    advance(5 * 60_000);
    hook(codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', args), 'codex');
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    expect(pingStates()).toEqual(['cancelled', 'cancelled', 'cancelled']);
    expect(elapse()).toBe(0);
  });

  it('maps the notify action alias to mcp__agent_bus__notify_human', () => {
    hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({ platform: 'codex', purpose: 'root worker' });

    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__notify_human', {
        session: unlinked.session.id,
        key: unlinked.key,
        text: 'done',
        urgency: 'fyi',
      }),
      'codex',
    );
    service.notify({
      platform: 'codex',
      session: unlinked.session.id,
      key: unlinked.key,
      text: 'done',
      urgency: 'fyi',
    });
    expect(pingStates()).toEqual(['cancelled']);
    expect(elapse()).toBe(0);
  });

  it('does not suppress genuine waiting prompts on unrelated tools, different own tools, or spoofed arguments', () => {
    const hooked = hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({ platform: 'codex', purpose: 'root worker' });
    const otherUnlinked = service.register({ platform: 'codex', purpose: 'other worker' });

    // (a) Unrelated Bash prompt stays held when unlinked sibling calls claim_lease.
    hook(codexPayload('PermissionRequest', 'Bash', { command: 'npm publish' }), 'codex');
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // (b) Different own tool (create_task) stays held when unlinked sibling runs notify_human.
    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__create_task', {
        session: unlinked.session.id,
        key: unlinked.key,
        title: 'Task',
      }),
      'codex',
    );
    service.notify({
      platform: 'codex',
      session: unlinked.session.id,
      key: unlinked.key,
      text: 'parallel update',
      urgency: 'fyi',
    });
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // (c) Different target session stays held.
    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
        session: otherUnlinked.session.id,
        key: otherUnlinked.key,
        repo: 'agent-bus',
      }),
      'codex',
    );
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // (d) to_session or free-text mentioning unlinked session ID never matches.
    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__create_task', {
        session: hooked.session,
        key: keyFor(hooked.session),
        to_session: unlinked.session.id,
        title: 'Task',
      }),
      'codex',
    );
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'create_task');
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    hook(
      {
        event: 'PermissionRequest',
        appSessionId: 'codex-hook-1',
        toolName: 'mcp__agent_bus__register',
        toolSummary: `purpose: hi; session: ${unlinked.session.id}`,
      },
      'codex',
    );
    const updatedUnlinked = service.register({
      platform: 'codex',
      session: unlinked.session.id,
      key: unlinked.key,
      purpose: 'updated',
    });
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // An unknown non-allowlisted prefix argument also cannot spoof `; session: <id>`.
    hook(
      {
        event: 'PermissionRequest',
        appSessionId: 'codex-hook-1',
        toolName: 'mcp__agent_bus__claim_lease',
        toolSummary: `custom_text: ok; session: ${updatedUnlinked.session.id}`,
      },
      'codex',
    );
    service.requireKeyedSession(
      'codex',
      updatedUnlinked.session.id,
      updatedUnlinked.key,
      'claim_lease',
    );
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // Any preceding argument (even `repo` or `to_session`) cannot inject `; session: <id>`.
    hook(
      {
        event: 'PermissionRequest',
        appSessionId: 'codex-hook-1',
        toolName: 'mcp__agent_bus__claim_lease',
        toolSummary: `repo: x; session: ${updatedUnlinked.session.id}`,
      },
      'codex',
    );
    service.requireKeyedSession(
      'codex',
      updatedUnlinked.session.id,
      updatedUnlinked.key,
      'claim_lease',
    );
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // (e) Refused call (bad key) does not cancel the held ping.
    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
        session: updatedUnlinked.session.id,
        key: updatedUnlinked.key,
        repo: 'agent-bus',
      }),
      'codex',
    );
    expect(() =>
      service.requireKeyedSession(
        'codex',
        updatedUnlinked.session.id,
        mintSessionKey(),
        'claim_lease',
      ),
    ).toThrow(BusError);
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // (f) Another hook-verified (linked) session calling claim_lease does not cancel hooked's ping.
    const otherHooked = hook({ event: 'SessionStart', appSessionId: 'codex-hook-2' }, 'codex');
    const otherKey = keyFor(otherHooked.session);
    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
        session: otherHooked.session,
        key: otherKey,
        repo: 'agent-bus',
      }),
      'codex',
    );
    service.requireKeyedSession('codex', otherHooked.session, otherKey, 'claim_lease');
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // (g) Worker session calling notify_human never cancels an interactive session's held ping.
    const worker = service.registerWorker({
      platform: 'claude',
      project: 'agent-bus',
      taskId: 't-1',
    });
    const claudeHooked = hook({ event: 'SessionStart', appSessionId: 'claude-hook-1' }, 'claude');
    hook(
      {
        event: 'PermissionRequest',
        appSessionId: 'claude-hook-1',
        toolName: 'mcp__agent-bus__notify_human',
        toolSummary: `session: ${worker.session.id}; text: hi`,
      },
      'claude',
    );
    service.notify({
      platform: 'claude',
      session: worker.session.id,
      key: worker.key,
      text: 'hi',
      urgency: 'fyi',
    });
    expect(store.heldPings(claudeHooked.session)).toHaveLength(1);

    // (h) Cross-platform isolation: a Claude unlinked session never cancels a Codex held ping.
    const claudeUnlinked = service.register({ platform: 'claude', purpose: 'claude root worker' });
    hook(
      {
        event: 'PermissionRequest',
        appSessionId: 'codex-hook-1',
        toolName: 'mcp__agent_bus__claim_lease',
        toolSummary: `session: ${claudeUnlinked.session.id}; repo: agent-bus`,
      },
      'codex',
    );
    service.requireKeyedSession(
      'claude',
      claudeUnlinked.session.id,
      claudeUnlinked.key,
      'claim_lease',
    );
    expect(store.heldPings(hooked.session)).toHaveLength(1);

    // Genuine waiting prompt on hooked still flushes after 60 s grace.
    expect(elapse()).toBeGreaterThanOrEqual(1);
  });

  it('does not edit a stale sent plain DM older than APPROVAL.staleMs', () => {
    hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({ platform: 'codex', purpose: 'root worker' });

    hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
        session: unlinked.session.id,
        key: unlinked.key,
        repo: 'agent-bus',
      }),
      'codex',
    );
    expect(elapse()).toBe(1);
    markLatestDmSent('D_USER', '1700000000.000445');

    advance(APPROVAL.staleMs + 1000);
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    expect(queuedEdits()).toEqual([]);
  });

  it('cancels a waiting Phase 4 approval on the hook-verified session when the unlinked sibling executes the exact tool', async () => {
    const edits: { channel: string; ts: string; text: string; blocks: unknown }[] = [];
    const approvals = new Approvals({
      store,
      clock: () => now,
      enabled: new Set(['codex']),
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
      editor: {
        update(channel, ts, text, blocks) {
          edits.push({ channel, ts, text, blocks });
        },
      },
    });
    service.useApprovals(approvals);

    hook({ event: 'SessionStart', appSessionId: 'codex-hook-1' }, 'codex');
    const unlinked = service.register({ platform: 'codex', purpose: 'root worker' });

    // During grace period: matching MCP execution cancels the waiting approval.
    const first = hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
        session: unlinked.session.id,
        key: unlinked.key,
        repo: 'agent-bus',
      }),
      'codex',
    );
    expect(first.approvalId).toBeDefined();
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    expect(store.getApproval(first.approvalId ?? '')).toMatchObject({
      state: 'cancelled',
      reason: 'mcp',
    });

    // After grace period (flushed approval DM): matching MCP execution cancels it and edits the DM.
    const second = hook(
      codexPayload('PermissionRequest', 'mcp__agent_bus__claim_lease', {
        session: unlinked.session.id,
        key: unlinked.key,
        repo: 'agent-bus',
      }),
      'codex',
    );
    expect(second.approvalId).toBeDefined();
    expect(elapse()).toBe(1);
    const postId = store.getApproval(second.approvalId ?? '')?.postId ?? -1;
    store.markSent(postId, 'D_USER', '1700000000.000446');

    // Different tool call does not cancel the waiting approval.
    service.notify({
      platform: 'codex',
      session: unlinked.session.id,
      key: unlinked.key,
      text: 'still waiting',
      urgency: 'fyi',
    });
    expect(store.getApproval(second.approvalId ?? '')?.state).toBe('waiting');
    await Promise.resolve();
    expect(edits).toHaveLength(0);

    // Exact matching tool cancels it and edits the flushed DM to remove buttons.
    service.requireKeyedSession('codex', unlinked.session.id, unlinked.key, 'claim_lease');
    expect(store.getApproval(second.approvalId ?? '')).toMatchObject({
      state: 'cancelled',
      reason: 'mcp',
    });
    await Promise.resolve();
    expect(edits).toHaveLength(1);
    expect(edits[0]).toMatchObject({
      channel: 'D_USER',
      ts: '1700000000.000446',
      text: expect.stringContaining('No longer waiting: the session moved on'),
    });
    expect(edits[0]?.blocks).toEqual([
      expect.objectContaining({ type: 'section' }),
      expect.objectContaining({ type: 'context' }),
    ]);
  });
});

describe('Stop', () => {
  it('announces the session, then posts the turn-finished snippet in its thread', () => {
    const { session } = hook({ event: 'Stop', lastMessage: 'Done.\nTests pass <3' });
    const [root, stop] = queued('proj-clankers');
    expect(root).toContain('Session started');
    expect(root).toContain(session);
    expect(stop).toContain('waiting for you');
    expect(stop).toContain('> Done.\n> Tests pass &lt;3');
    expect(queued(DM_TARGET)).toEqual([]);
  });

  it('truncates long messages', () => {
    hook({ event: 'Stop', lastMessage: 'x'.repeat(1000) });
    const stop = queued('proj-clankers')[1] ?? '';
    expect(stop.length).toBeLessThan(400);
    expect(stop).toContain('…');
  });

  it('ignores a stop that another Stop hook already continued', () => {
    expect(hook({ event: 'Stop', stopHookActive: true }).action).toBe('ignored');
    expect(hook({ event: 'Stop', stopHookActive: true }, 'claude', fakeInbox()).action).toBe(
      'ignored',
    );
  });

  it('posts at most once per throttle window', () => {
    hook({ event: 'Stop' });
    expect(hook({ event: 'Stop' }).action).toBe('throttled');
    advance(HOOK_THROTTLE_MS.stop + 1000);
    expect(hook({ event: 'Stop' }).action).toBe('sent');
    // Root + two stop posts; the root is queued only once.
    expect(queued('proj-clankers')).toHaveLength(3);
  });
});

describe('UserPromptSubmit', () => {
  const prompt = (platform: Platform = 'claude') => hook({ event: 'UserPromptSubmit' }, platform);

  it('hands over the bus ID when SessionStart never reached the broker', () => {
    const result = prompt();
    expect(result.action).toBe('context');
    expect(result.session).toMatch(/^claude\/clankers\/[0-9a-f]{4}$/);
    expect(result.context).toContain(result.session);
    // It creates the session like SessionStart would, without posting.
    expect(store.getSession(result.session)).toMatchObject({ appSessionId: 'app-123' });
    expect(queued('proj-clankers')).toEqual([]);
    expect(queued(DM_TARGET)).toEqual([]);
  });

  it("hands it over when SessionStart's response never reached the hook", () => {
    const start = hook({ event: 'SessionStart' });
    expect(start.action).toBe('context');
    // No markContextDelivered: the hook timed out before reading it.
    expect(prompt()).toMatchObject({ action: 'context', session: start.session });
  });

  const FAST = 20;
  const SLOW = LIMITS.contextConfirmMs + 1;

  it('stays quiet once SessionStart delivered it quickly', () => {
    const start = hook({ event: 'SessionStart' });
    service.markContextDelivered('claude', start.session, 'SessionStart', FAST);
    const result = prompt();
    expect(result.action).toBe('ignored');
    expect(result.context).toBeUndefined();
  });

  it('hands it over once: later prompts stay quiet', () => {
    const first = prompt();
    service.markContextDelivered('claude', first.session, 'UserPromptSubmit', FAST);
    expect(prompt().action).toBe('ignored');
    expect(prompt().action).toBe('ignored');
  });

  it('keeps offering it on each prompt until one gets through', () => {
    expect(prompt().action).toBe('context');
    expect(prompt().action).toBe('context');
  });

  it("re-sends after a slow response: written isn't read (the hook may have timed out)", () => {
    const start = hook({ event: 'SessionStart' });
    service.markContextDelivered('claude', start.session, 'SessionStart', SLOW);
    expect(prompt().action).toBe('context');
    expect(store.countEvents({ kind: 'hook.context_delivered', since: new Date(0) })).toBe(1);
  });

  it('stops re-sending after enough slow responses', () => {
    const { session } = prompt();
    for (let i = 0; i < LIMITS.contextSlowDeliveries - 1; i++) {
      service.markContextDelivered('claude', session, 'UserPromptSubmit', SLOW);
      expect(prompt().action).toBe('context');
    }
    service.markContextDelivered('claude', session, 'UserPromptSubmit', SLOW);
    expect(prompt().action).toBe('ignored');
  });

  it('stays quiet once the agent used the ID in an MCP call', () => {
    const { session } = prompt();
    service.markContextDelivered('claude', session, 'UserPromptSubmit', SLOW);
    service.notify({
      platform: 'claude',
      session,
      key: keyFor(session),
      text: 'hi',
      urgency: 'fyi',
    });
    expect(prompt().action).toBe('ignored');
    // Recorded once, not on every call.
    service.notify({
      platform: 'claude',
      session,
      key: keyFor(session),
      text: 'again',
      urgency: 'fyi',
    });
    expect(store.countEvents({ kind: 'session.used', since: new Date(0) })).toBe(1);
  });

  it("doesn't count a call another platform made with the ID", () => {
    const { session } = prompt();
    expect(() =>
      service.notify({
        platform: 'codex',
        session,
        key: keyFor(session),
        text: 'hi',
        urgency: 'fyi',
      }),
    ).toThrow(BusError);
    expect(prompt().action).toBe('context');
  });

  it('starts over at each SessionStart (after /clear or compaction the agent lost it)', () => {
    const { session } = prompt();
    service.notify({
      platform: 'claude',
      session,
      key: keyFor(session),
      text: 'hi',
      urgency: 'fyi',
    });
    expect(prompt().action).toBe('ignored');
    // SessionStart (compact) reaches the broker, but its response is slow.
    hook({ event: 'SessionStart', source: 'compact' });
    service.markContextDelivered('claude', session, 'SessionStart', SLOW);
    expect(prompt().action).toBe('context');
    service.notify({
      platform: 'claude',
      session,
      key: keyFor(session),
      text: 'hi',
      urgency: 'fyi',
    });
    expect(prompt().action).toBe('ignored');
  });

  it('works the same on Codex, per app session', () => {
    const codex = prompt('codex');
    expect(codex.session).toMatch(/^codex\//);
    service.markContextDelivered('codex', codex.session, 'UserPromptSubmit', FAST);
    expect(prompt('codex').action).toBe('ignored');
    // Another app session still needs its own ID.
    const other = hook({ event: 'UserPromptSubmit', appSessionId: 'app-456' }, 'codex');
    expect(other.action).toBe('context');
    expect(other.session).not.toBe(codex.session);
  });

  it("doesn't record a delivery for Copilot, whose hooks can't print context", () => {
    const { session } = hook({ event: 'SessionStart' }, 'copilot');
    service.markContextDelivered('copilot', session, 'SessionStart', FAST);
    expect(store.countEvents({ kind: 'hook.context_delivered', since: new Date(0) })).toBe(0);
  });

  it('SessionStart always hands it over (after /clear or compaction the agent lost it)', () => {
    const start = hook({ event: 'SessionStart' });
    service.markContextDelivered('claude', start.session, 'SessionStart', FAST);
    expect(hook({ event: 'SessionStart', source: 'compact' }).action).toBe('context');
  });
});

it("audits whether a subagent sent the hook, so its Stop isn't the parent's (#273)", () => {
  const { session } = hook({ event: 'Stop', subagent: true });
  const stored = { kind: 'hook', sessionId: session, dataField: { name: 'event', value: 'Stop' } };
  expect(store.latestEvent(stored)).toMatchObject({ subagent: true });
});

describe('session tokens (#360)', () => {
  const totals: TokenTotals[] = [
    {
      model: 'model-a',
      effort: 'high',
      input: 10,
      output: 5,
      cacheRead: 100,
      cacheWrite: 20,
      reasoning: 3,
    },
  ];
  const logged = () =>
    store.db
      .prepare("SELECT platform, session_id, data FROM events WHERE kind = 'session.tokens'")
      .all()
      .map((row) => ({ ...row, data: JSON.parse(String(row.data)) as unknown }));

  it('the broker logs each start and turn end, counted or not', () => {
    const { session } = hook({ source: 'startup', tokens: [] });
    hook({ event: 'UserPromptSubmit' });
    hook({ event: 'Stop' });
    hook({ event: 'Stop', subagent: true });
    hook({ event: 'Stop', tokens: totals });
    expect(logged()).toEqual([
      { platform: 'claude', session_id: session, data: { totals: [] } },
      { platform: 'claude', session_id: session, data: { totals: null } },
      { platform: 'claude', session_id: session, data: { totals } },
    ]);
  });

  it('refuses negative, fractional and extra fields', () => {
    const [entry] = totals;
    const accepts = (tokens: unknown) =>
      hookRequestSchema.safeParse({ event: 'Stop', appSessionId: 's', tokens }).success;
    expect(accepts(totals)).toBe(true);
    expect(accepts(Array(8).fill(entry))).toBe(true);
    for (const bad of [
      { input: -1 },
      { output: 1.5 },
      { cacheRead: Number.MAX_SAFE_INTEGER + 1 },
      { reasoning: null },
      { model: 'My Model' },
      { path: 'x' },
    ]) {
      expect(accepts([{ ...entry, ...bad }]), JSON.stringify(bad)).toBe(false);
    }
    expect(accepts(Array(9).fill(entry))).toBe(false);
  });
});

describe('Stop offers: confirmed or put back by the next turn event (#41)', () => {
  function fakeOffers() {
    const calls: string[] = [];
    const offers: StopOffers = {
      confirm: () => calls.push('confirm'),
      putBack: (_session, reason) => calls.push(`putBack:${reason}`),
    };
    return { offers, calls };
  }

  it.each([
    [{ event: 'Stop', stopHookActive: true }, ['confirm']],
    [{ event: 'Stop' }, ['putBack:Stop']],
    [{ event: 'UserPromptSubmit' }, ['putBack:UserPromptSubmit']],
    [{ event: 'SessionStart' }, ['putBack:SessionStart']],
    [{ event: 'SessionStart', source: 'compact', subagent: true }, []],
    [{ event: 'PermissionRequest', toolName: 'Bash' }, []],
    [{ event: 'Notification', notificationType: 'permission_prompt' }, []],
    [{ event: 'PreInvocation', invocationNum: 0 }, []],
  ] as const)('%j → %j', (input, expected) => {
    const { offers, calls } = fakeOffers();
    hook(input, 'claude', undefined, offers);
    expect(calls).toEqual(expected);
  });

  it('settles Antigravity Stop offers on Stop and never on PreInvocation (AG6)', () => {
    const { offers, calls } = fakeOffers();
    hook({ event: 'PreInvocation', invocationNum: 0 }, 'antigravity', undefined, offers);
    hook({ event: 'PreInvocation', invocationNum: 1 }, 'antigravity', undefined, offers);
    hook({ event: 'Stop', stopHookActive: false }, 'antigravity', undefined, offers);
    hook({ event: 'Stop', stopHookActive: true }, 'antigravity', undefined, offers);
    expect(calls).toEqual(['putBack:Stop', 'confirm']);
  });

  it('settles the old offer before a Stop offers again', () => {
    const order: string[] = [];
    const offers: StopOffers = {
      confirm: () => order.push('confirm'),
      putBack: () => order.push('putBack'),
    };
    const check: StopInboxCheck = () => {
      order.push('check');
      return 'reply';
    };
    hook({ event: 'Stop' }, 'claude', check, offers);
    expect(order).toEqual(['putBack', 'check']);
  });

  it('settles a Copilot Desktop offer (it may have been a CLI one) but takes no new replies', () => {
    const { offers, calls } = fakeOffers();
    const inbox = fakeInbox(['reply']);
    expect(hook({ event: 'Stop' }, 'copilot', inbox, offers).action).toBe('sent');
    expect(calls).toEqual(['putBack:Stop']);
    expect(inbox.calls).toBe(0);
  });
});

describe('Stop with Slack replies waiting', () => {
  it('blocks with the replies as the reason and posts nothing', () => {
    const inbox = fakeInbox(['From Nick: use plan B']);
    const result = hook({ event: 'Stop', lastMessage: 'Done.' }, 'claude', inbox);
    expect(result).toMatchObject({ action: 'blocked', reason: 'From Nick: use plan B' });
    expect(inbox.calls).toBe(1);
    expect(queued('proj-clankers')).toEqual([]);
    expect(queued(DM_TARGET)).toEqual([]);
  });

  it('blocks on Codex too', () => {
    expect(hook({ event: 'Stop' }, 'codex', fakeInbox(['reply'])).action).toBe('blocked');
  });

  it("never takes Copilot's replies: its Stop hook can't deliver them", () => {
    const inbox = fakeInbox(['reply']);
    expect(hook({ event: 'Stop' }, 'copilot', inbox).action).toBe('sent');
    expect(inbox.calls).toBe(0);
  });

  it('pings as before when nothing is waiting', () => {
    const result = hook({ event: 'Stop', lastMessage: 'Done.' }, 'claude', fakeInbox());
    expect(result.action).toBe('sent');
    expect(result.reason).toBeUndefined();
    expect(queued('proj-clankers')[1]).toContain('waiting for you');
  });

  it('blocks again when new replies arrived while stop_hook_active', () => {
    const inbox = fakeInbox(['first', 'second']);
    expect(hook({ event: 'Stop' }, 'claude', inbox).action).toBe('blocked');
    const again = hook({ event: 'Stop', stopHookActive: true }, 'claude', inbox);
    expect(again).toMatchObject({ action: 'blocked', reason: 'second' });
  });

  it('pings once the agent stops after our block, though stop_hook_active is set', () => {
    const inbox = fakeInbox(['reply']);
    hook({ event: 'Stop' }, 'claude', inbox);
    const after = hook(
      { event: 'Stop', stopHookActive: true, lastMessage: 'Did it.' },
      'claude',
      inbox,
    );
    expect(after.action).toBe('sent');
    expect(queued('proj-clankers')[1]).toContain('> Did it.');
  });

  it('ignores a stop another hook continued after the post-block ping', () => {
    const inbox = fakeInbox(['reply']);
    hook({ event: 'Stop' }, 'claude', inbox);
    expect(hook({ event: 'Stop', stopHookActive: true }, 'claude', inbox).action).toBe('sent');
    // Some other Stop hook kept it going; when it stops again it isn't ours to report.
    expect(hook({ event: 'Stop', stopHookActive: true }, 'claude', inbox).action).toBe('ignored');
  });

  it("doesn't count a block from an earlier turn", () => {
    const inbox = fakeInbox(['reply']);
    hook({ event: 'Stop' }, 'claude', inbox);
    // The agent's next stop never reached us; Nick prompts a new turn.
    hook({ event: 'UserPromptSubmit' }, 'claude', inbox);
    // Another tool's Stop hook continues this turn's stop: not waiting yet.
    expect(hook({ event: 'Stop', stopHookActive: true }, 'claude', inbox).action).toBe('ignored');
  });

  it('rolls back the take when the block cannot be recorded', () => {
    const takeThenProbe: StopInboxCheck = () => {
      store.appendEvent({ kind: 'probe' });
      return 'reply';
    };
    const append = store.appendEvent.bind(store);
    store.appendEvent = (event) => {
      if (event.kind === 'hook') throw new Error('disk full');
      return append(event);
    };
    expect(() => hook({ event: 'Stop' }, 'claude', takeThenProbe)).toThrow('disk full');
    store.appendEvent = append;
    const probes = store.db.prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'probe'").get();
    expect(probes).toEqual({ n: 0 });
  });

  it("tells me in the ping when replies haven't reached the agent", () => {
    expect(stopText({ ...base, event: 'Stop' }, 2)).toContain(
      '_2 replies from you not read yet: they reach it at its next `check_inbox` or stop._',
    );
    expect(stopText({ ...base, event: 'Stop' }, 1)).toContain('_1 reply from you');
    expect(stopText({ ...base, event: 'Stop' }, 0)).not.toContain('not read yet');
  });

  it('loop guard: stops blocking at the hourly cap, leaving the replies unread', () => {
    const inbox = fakeInbox(Array.from({ length: 20 }, (_, i) => `reply ${i}`));
    for (let i = 0; i < LIMITS.stopBlocksPerSession; i++) {
      const result = hook({ event: 'Stop', stopHookActive: i > 0 }, 'claude', inbox);
      expect(result.action).toBe('blocked');
    }
    const capped = hook({ event: 'Stop', stopHookActive: true }, 'claude', inbox);
    expect(capped.action).toBe('sent');
    expect(inbox.calls).toBe(LIMITS.stopBlocksPerSession);
    advance(60 * 60_000 + 1000);
    expect(hook({ event: 'Stop' }, 'claude', inbox).action).toBe('blocked');
  });

  it('counts the cap per session', () => {
    const inbox = fakeInbox(Array.from({ length: 20 }, (_, i) => `reply ${i}`));
    for (let i = 0; i < LIMITS.stopBlocksPerSession; i++) hook({ event: 'Stop' }, 'claude', inbox);
    const other = hook({ event: 'Stop', appSessionId: 'app-456' }, 'claude', inbox);
    expect(other.action).toBe('blocked');
  });

  it('audits each block without copying my message', () => {
    hook({ event: 'Stop' }, 'claude', fakeInbox(['secret plan B']));
    const rows = store.db.prepare("SELECT data FROM events WHERE kind = 'hook'").all() as {
      data: string;
    }[];
    expect(rows.map((row) => JSON.parse(row.data) as unknown)).toContainEqual(
      expect.objectContaining({ event: 'Stop', action: 'blocked' }),
    );
    expect(JSON.stringify(rows)).not.toContain('secret plan B');
  });

  it('never blocks other events', () => {
    const inbox = fakeInbox(['reply']);
    for (const event of [
      'SessionStart',
      'PermissionRequest',
      'Notification',
      'UserPromptSubmit',
      'PreInvocation',
    ]) {
      expect(hook({ event }, 'claude', inbox).action).not.toBe('blocked');
      expect(hook({ event }, 'antigravity', inbox).action).not.toBe('blocked');
    }
    expect(inbox.calls).toBe(0);
  });

  it('blocks Stop for Antigravity with unread replies and respects the hourly cap (AG6)', () => {
    const inbox = fakeInbox(Array.from({ length: 20 }, (_, i) => `reply ${i}`));
    for (let i = 0; i < LIMITS.stopBlocksPerSession; i++) {
      const result = hook({ event: 'Stop', stopHookActive: i > 0 }, 'antigravity', inbox);
      expect(result.action).toBe('blocked');
      expect(result.reason).toBe(`reply ${i}`);
    }
    const capped = hook({ event: 'Stop', stopHookActive: true }, 'antigravity', inbox);
    expect(capped.action).toBe('sent');
    expect(inbox.calls).toBe(LIMITS.stopBlocksPerSession);
  });
});

describe('Antigravity PreInvocation (AG5)', () => {
  it('issues bus ID/key on SessionStart, never rotates mid-turn (invocationNum > 0), and recovers slow SessionStart at invocation 0', () => {
    const start = service.hook('antigravity', {
      event: 'SessionStart',
      appSessionId: 'agy-1',
      project: 'agent-bus',
    });
    expect(start.action).toBe('context');
    expect(start.context).toMatch(/antigravity\/agent-bus\/[0-9a-f]{4}/);
    const key1 = /abk_[A-Za-z0-9_-]+/.exec(start.context ?? '')?.[0];
    expect(key1).toBeDefined();

    // Simulate slow SessionStart (> contextConfirmMs) followed by mid-turn tool loop (invocationNum: 1)
    // and an omitted invocationNum (both fail closed so the active key is never rotated):
    service.markContextDelivered('antigravity', start.session, 'SessionStart', 1500);
    for (const invocationNum of [1, undefined]) {
      const skipped = service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-1',
        ...(invocationNum !== undefined ? { invocationNum } : {}),
      });
      expect(skipped).toEqual({ session: start.session, action: 'ignored' });
    }
    // Active key was not rotated mid-turn; using it proves delivery so invocationNum: 0 also stays quiet:
    expect(() =>
      service.requireKeyedSession('antigravity', start.session, key1, 'check_inbox'),
    ).not.toThrow();
    expect(
      service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-1',
        invocationNum: 0,
      }),
    ).toEqual({ session: start.session, action: 'ignored' });

    // Without an MCP call, a slow SessionStart (> contextConfirmMs) recovers at invocationNum: 0
    // with a fresh key that replaces the unconfirmed one:
    const slow = service.hook('antigravity', {
      event: 'SessionStart',
      appSessionId: 'agy-slow',
      project: 'agent-bus',
    });
    const slowKey1 = /abk_[A-Za-z0-9_-]+/.exec(slow.context ?? '')?.[0];
    expect(slowKey1).toBeDefined();
    service.markContextDelivered('antigravity', slow.session, 'SessionStart', 1500);
    const recovered = service.hook('antigravity', {
      event: 'PreInvocation',
      appSessionId: 'agy-slow',
      invocationNum: 0,
    });
    expect(recovered.action).toBe('context');
    expect(recovered.context).toMatch(/antigravity\/agent-bus\/[0-9a-f]{4}/);
    const slowKey2 = /abk_[A-Za-z0-9_-]+/.exec(recovered.context ?? '')?.[0];
    expect(slowKey2).toBeDefined();
    expect(slowKey2).not.toBe(slowKey1);
    expect(() =>
      service.requireKeyedSession('antigravity', slow.session, slowKey1, 'check_inbox'),
    ).toThrow(BusError);
    expect(() =>
      service.requireKeyedSession('antigravity', slow.session, slowKey2, 'check_inbox'),
    ).not.toThrow();

    // Fast delivery suppresses subsequent invocationNum: 0 calls:
    service.markContextDelivered('antigravity', slow.session, 'PreInvocation', 50);
    expect(
      service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-slow',
        invocationNum: 0,
      }),
    ).toEqual({ session: slow.session, action: 'ignored' });
  });

  it('delivers bus ID on PreInvocation when SessionStart missed the broker, then stays quiet', () => {
    const first = service.hook('antigravity', {
      event: 'PreInvocation',
      appSessionId: 'agy-miss',
      project: 'agent-bus',
      invocationNum: 0,
    });
    expect(first.action).toBe('context');
    expect(first.context).toMatch(/abk_[A-Za-z0-9_-]+/);
    service.markContextDelivered('antigravity', first.session, 'PreInvocation', 50);
    expect(
      service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-miss',
        invocationNum: 0,
      }),
    ).toEqual({ session: first.session, action: 'ignored' });
  });

  it('delivers a broken-lease notice once at invocationNum 0 and leaves it pending at invocationNum > 0', () => {
    const leases = new Leases({
      store,
      queue: { kick: () => undefined },
      repos: ['leased-repo'],
      humanUserId: USER_ID,
      editor: { update: () => undefined },
      log: silentLogger,
      now: () => now,
    });
    service.useLeases(leases);

    const { session } = service.hook('antigravity', {
      event: 'SessionStart',
      appSessionId: 'agy-lease',
      project: 'leased-repo',
    });
    service.markContextDelivered('antigravity', session, 'SessionStart', 50);
    expect(leases.breakByButton(`leased-repo|${session}`, USER_ID)).toBe('broken');

    // Mid-turn or unnumbered PreInvocation must not consume the broken-lease notice:
    for (const invocationNum of [1, undefined]) {
      expect(
        service.hook('antigravity', {
          event: 'PreInvocation',
          appSessionId: 'agy-lease',
          ...(invocationNum !== undefined ? { invocationNum } : {}),
        }),
      ).toEqual({ session, action: 'ignored' });
    }

    const noticed = service.hook('antigravity', {
      event: 'PreInvocation',
      appSessionId: 'agy-lease',
      invocationNum: 0,
    });
    expect(noticed.action).toBe('context');
    expect(noticed.context).toContain('broke your lease');
    expect(
      service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-lease',
        invocationNum: 0,
      }).action,
    ).toBe('ignored');
  });
});

describe('Copilot CLI capabilities (#173, P5-3)', () => {
  const FAST = 20;
  const CLI = { appSessionId: 'cp-cli', surface: 'cli' } as const;
  const DESKTOP = { appSessionId: 'cp-desk' };

  function withCopilotCli(copilotCli: CopilotCliCapabilities): void {
    service = new BusService(store, { kick: () => undefined }, () => now, undefined, {
      copilotCli,
    });
  }
  const deliveries = () =>
    store.countEvents({ kind: 'hook.context_delivered', since: new Date(0) });

  it('has both capabilities on by default (S1.2)', () => {
    expect(COPILOT_CLI).toEqual({ context: true, stopBlocks: true });
    expect(hook({ event: 'SessionStart', ...CLI }, 'copilot').context).toContain('Its secret key');
    expect(hook({ event: 'Stop', ...CLI }, 'copilot', fakeInbox(['reply']))).toMatchObject({
      action: 'blocked',
      reason: 'reply',
    });
  });

  it.each([true, false])('hands a CLI session its key only when context is %s', (context) => {
    withCopilotCli({ context, stopBlocks: false });
    const cli = hook({ event: 'SessionStart', ...CLI }, 'copilot');
    expect(cli.action).toBe(context ? 'context' : 'ignored');
    expect(Boolean(cli.context)).toBe(context);
    service.markContextDelivered('copilot', cli.session, 'SessionStart', FAST);
    expect(deliveries()).toBe(context ? 1 : 0);
  });

  it('hands a Desktop hook nothing, and keeps the key the session has', () => {
    const { session, ...rest } = hook({ event: 'SessionStart', ...DESKTOP }, 'copilot');
    expect(rest).toEqual({ action: 'ignored' });
    const key = keyFor(session);
    hook({ event: 'SessionStart', ...DESKTOP }, 'copilot');
    hook({ event: 'UserPromptSubmit', ...DESKTOP }, 'copilot');
    expect(store.sessionKeyHash(session)).toBe(hashSessionKey(key));
    service.markContextDelivered('copilot', session, 'SessionStart', FAST);
    service.markContextDelivered('copilot', 'copilot/none/0000', 'SessionStart', FAST);
    expect(deliveries()).toBe(0);
  });

  it("never replaces a CLI session's key on a prompt, whose output Copilot drops", () => {
    // No delivery is recorded, which makes other platforms re-send on the prompt.
    const { session } = hook({ event: 'SessionStart', ...CLI }, 'copilot');
    const before = store.sessionKeyHash(session);
    expect(hook({ event: 'UserPromptSubmit', ...CLI }, 'copilot')).toEqual({
      session,
      action: 'ignored',
    });
    expect(store.sessionKeyHash(session)).toBe(before);
  });

  it.each([
    [true, 'blocked', ['putBack', 'confirm']],
    // An offer made before the capability was off still has to be settled.
    [false, 'sent', ['putBack', 'confirm']],
  ] as const)(
    'blocks a CLI Stop and settles its offer when stopBlocks is %s',
    (stopBlocks, action, settled) => {
      withCopilotCli({ context: true, stopBlocks });
      const calls: string[] = [];
      const offers: StopOffers = {
        confirm: () => calls.push('confirm'),
        putBack: () => calls.push('putBack'),
      };
      hook({ event: 'SessionStart', ...CLI }, 'copilot');
      const inbox = fakeInbox(['From Nick: use plan B']);
      expect(hook({ event: 'Stop', ...CLI }, 'copilot', inbox, offers).action).toBe(action);
      hook({ event: 'Stop', ...CLI, stopHookActive: true }, 'copilot', undefined, offers);
      expect(calls).toEqual(settled);
      expect(inbox.calls).toBe(stopBlocks ? 1 : 0);
    },
  );

  it('caps CLI Stop blocks per hour, like every platform', () => {
    hook({ event: 'SessionStart', ...CLI }, 'copilot');
    const inbox = fakeInbox(Array.from({ length: LIMITS.stopBlocksPerSession + 1 }, () => 'more'));
    for (let i = 0; i < LIMITS.stopBlocksPerSession; i++) {
      expect(hook({ event: 'Stop', ...CLI, stopHookActive: i > 0 }, 'copilot', inbox).action).toBe(
        'blocked',
      );
    }
    hook({ event: 'Stop', ...CLI, stopHookActive: true }, 'copilot', inbox);
    expect(inbox.calls).toBe(LIMITS.stopBlocksPerSession);
  });

  it('never blocks a Desktop Stop, next to a CLI session on the same broker', () => {
    hook({ event: 'SessionStart', ...DESKTOP }, 'copilot');
    hook({ event: 'SessionStart', ...CLI }, 'copilot');
    const inbox = fakeInbox(['reply']);
    expect(hook({ event: 'Stop', ...DESKTOP }, 'copilot', inbox).action).toBe('sent');
    expect(inbox.calls).toBe(0);
    expect(hook({ event: 'Stop', ...CLI }, 'copilot', inbox).action).toBe('blocked');
  });

  it('gives an agy CLI session the same context and Stop replies as the Antigravity app', () => {
    for (const surface of ['desktop', 'cli'] as const) {
      const agy = { appSessionId: `agy-${surface}`, surface };
      const start = hook({ event: 'SessionStart', ...agy }, 'antigravity');
      expect(start.context).toContain(start.session);
      expect(store.getSession(start.session)).toMatchObject({ surface, hookVerified: true });
      expect(hook({ event: 'Stop', ...agy }, 'antigravity', fakeInbox(['reply']))).toMatchObject({
        action: 'blocked',
        reason: 'reply',
      });
    }
  });
});

describe('session surface and hook verification (P5-3)', () => {
  it('leaves an MCP-registered Copilot session desktop and unverified', () => {
    const reg = service.register({
      platform: 'copilot',
      purpose: 'desktop chat',
      project: 'agent-bus',
    });
    expect(store.getSession(reg.session.id)).toMatchObject({
      surface: 'desktop',
      hookVerified: false,
    });
  });

  it('makes a Copilot CLI SessionStart a verified cli session', () => {
    const { session } = hook(
      { event: 'SessionStart', appSessionId: 'cp-1', surface: 'cli' },
      'copilot',
    );
    expect(store.getSession(session)).toMatchObject({ surface: 'cli', hookVerified: true });
  });

  it('makes a hook without a surface a verified desktop session, and keeps a known surface', () => {
    const { session } = hook({ event: 'SessionStart', appSessionId: 'cx-2' }, 'codex');
    expect(store.getSession(session)).toMatchObject({ surface: 'desktop', hookVerified: true });
    hook({ event: 'UserPromptSubmit', appSessionId: 'cx-2', surface: 'cli' }, 'codex');
    hook({ event: 'Stop', appSessionId: 'cx-2' }, 'codex');
    expect(store.getSession(session)).toMatchObject({ surface: 'cli', hookVerified: true });
  });

  it.each(['SessionStart', 'UserPromptSubmit', 'Stop'] as const)(
    'makes a Copilot CLI session desktop again on a %s without a surface',
    (event) => {
      const start = hook(
        { event: 'SessionStart', appSessionId: 'cp-2', surface: 'cli' },
        'copilot',
      );
      expect(start.context).toContain('Its secret key');
      const inbox = fakeInbox(['reply']);
      const next = hook({ event, appSessionId: 'cp-2' }, 'copilot', inbox);
      expect(next.session).toBe(start.session);
      expect(next.context).toBeUndefined();
      expect(next.action).not.toBe('blocked');
      expect(inbox.calls).toBe(0);
      expect(store.getSession(start.session)).toMatchObject({
        surface: 'desktop',
        hookVerified: true,
      });
    },
  );

  it('records separate attended surfaces with the same Codex platform identity', () => {
    const desktop = hook({ event: 'SessionStart', appSessionId: 'codex-desktop' }, 'codex');
    const cli = hook({ event: 'SessionStart', appSessionId: 'codex-cli', surface: 'cli' }, 'codex');

    expect(desktop.session).not.toBe(cli.session);
    expect(store.getSession(desktop.session)).toMatchObject({
      platform: 'codex',
      surface: 'desktop',
      hookVerified: true,
    });
    expect(store.getSession(cli.session)).toMatchObject({
      platform: 'codex',
      surface: 'cli',
      hookVerified: true,
    });
  });

  it('verifies a session an MCP register made once a hook reaches it', () => {
    const reg = service.register({ platform: 'claude', purpose: 'x', project: 'agent-bus' });
    store.db
      .prepare('UPDATE sessions SET app_session_id = ? WHERE id = ?')
      .run('app-9', reg.session.id);
    hook({ event: 'UserPromptSubmit', appSessionId: 'app-9' }, 'claude');
    expect(store.getSession(reg.session.id)).toMatchObject({ hookVerified: true });
  });

  it('verifies an existing hook session in the same transaction as its touch', () => {
    const { session } = hook({ event: 'SessionStart', appSessionId: 'cp-3' }, 'copilot');
    store.db.prepare('UPDATE sessions SET hook_verified = 0 WHERE id = ?').run(session);
    const verify = vi.spyOn(store, 'markHookVerified').mockImplementation(() => {
      throw new Error('disk full');
    });
    advance(60_000);
    expect(() =>
      hook({ event: 'UserPromptSubmit', appSessionId: 'cp-3', surface: 'cli' }, 'copilot'),
    ).toThrow();
    expect(store.getSession(session)).toMatchObject({
      lastSeenAt: '2026-11-17T10:00:00.000Z',
      hookVerified: false,
    });
    verify.mockRestore();
  });

  it('does not create a session for a SessionEnd it never saw', () => {
    hook({ event: 'SessionEnd', appSessionId: 'never-seen', surface: 'cli' }, 'copilot');
    expect(store.findByAppSession('copilot', 'never-seen')).toBeUndefined();
  });
});

describe('hook sessions and MCP tools', () => {
  it('lets the agent register the hook-minted ID; the root carries the purpose', () => {
    const { session } = hook({});
    service.register({ platform: 'claude', purpose: 'Build PR 2', session, key: keyFor(session) });
    const posts = queued('proj-clankers');
    expect(posts).toHaveLength(1);
    expect(posts[0]).toContain('Build PR 2');
  });

  it('accepts notify_human for a hook-minted ID from the same platform only', () => {
    const { session } = hook({});
    expect(
      service.notify({
        platform: 'claude',
        session,
        key: keyFor(session),
        text: 'hi',
        urgency: 'normal',
      }),
    ).toEqual({
      route: 'thread',
    });
    expect(() =>
      service.notify({
        platform: 'codex',
        session,
        key: keyFor(session),
        text: 'x',
        urgency: 'urgent',
      }),
    ).toThrow(BusError);
  });

  it('does not count hook-created sessions against the register cap', () => {
    for (let i = 0; i < LIMITS.registerPerPlatform + 5; i++) hook({ appSessionId: `app-${i}` });
    service.register({ platform: 'claude', purpose: 'still allowed' });
  });

  it('audits every hook call', () => {
    hook({});
    hook({ event: 'PreToolUse' });
    expect(store.countEvents({ kind: 'hook', since: new Date(0) })).toBe(2);
    expect(
      store.countEvents({
        kind: 'hook',
        since: new Date(0),
        dataField: { name: 'action', value: 'ignored' },
      }),
    ).toBe(1);
  });
});

describe('Claude completions without a call ID (#465)', () => {
  /** The prompt (no call ID, as Claude sends it) or a completion, through the real extraction. */
  function payload(
    event: 'PermissionRequest' | 'PostToolUse' | 'PostToolUseFailure',
    command: string,
  ): Partial<HookInput> {
    return (
      extractHookRequest(
        {
          hook_event_name: event,
          session_id: base.appSessionId,
          tool_name: 'Bash',
          tool_input: { command },
          ...(event === 'PermissionRequest'
            ? {}
            : { tool_use_id: `toolu_${command}`, duration_ms: 90_000 }),
        },
        { platform: 'claude' },
      ) ?? {}
    );
  }

  const prompt = (command: string) => hook(payload('PermissionRequest', command));
  const done = (command: string) => hook(payload('PostToolUse', command));

  function approvalsWith(edits: string[]): Approvals {
    const approvals = new Approvals({
      store,
      clock: () => now,
      enabled: new Set(['claude']),
      queue: { kick: () => undefined },
      humanUserId: USER_ID,
      editor: {
        update(_channel, _ts, text) {
          edits.push(text);
        },
      },
    });
    service.useApprovals(approvals);
    return approvals;
  }

  function events(kind: string): Record<string, unknown>[] {
    const rows = store.db
      .prepare('SELECT data FROM events WHERE kind = ? ORDER BY id')
      .all(kind) as { data: string }[];
    return rows.map((row) => JSON.parse(row.data) as Record<string, unknown>);
  }

  function states(): string[] {
    const rows = store.db.prepare('SELECT state FROM held_pings ORDER BY id').all() as {
      state: string;
    }[];
    return rows.map((row) => row.state);
  }

  it.each(['PostToolUse', 'PostToolUseFailure'] as const)(
    'drops the held DM on %s and records the run time',
    (event) => {
      prompt('npm test');
      hook(payload(event, 'npm test'));
      expect(states()).toEqual(['cancelled']);
      expect(events('ping.done')).toEqual([expect.objectContaining({ durationMs: 90_000 })]);
      advance(APPROVAL.graceMs);
      expect(service.flushHeldPings()).toBe(0);
    },
  );

  it('closes a waiting approval and says only that an identical call finished', async () => {
    const edits: string[] = [];
    const approvals = approvalsWith(edits);
    const held = prompt('npm run build');
    advance(APPROVAL.graceMs);
    expect(service.flushHeldPings()).toBe(1);
    const postId = store.getApproval(held.approvalId ?? '')?.postId ?? -1;
    store.markSent(postId, 'D_USER', '1700000000.000465');
    const wait = approvals.wait(held.approvalId ?? '', 'claude', new AbortController().signal);

    done('npm run build');

    expect(await wait).toBe('cancelled');
    await new Promise((resolve) => queueMicrotask(() => resolve(undefined)));
    expect(edits).toEqual([expect.stringContaining('An identical call finished')]);
    expect(edits[0]).not.toContain('Answered in the app');
  });

  it('leaves a prompt denied in Slack out of later matches', () => {
    const approvals = approvalsWith([]);
    const denied = prompt('npm run deploy');
    advance(APPROVAL.graceMs);
    expect(service.flushHeldPings()).toBe(1);
    void approvals.wait(denied.approvalId ?? '', 'claude', new AbortController().signal);
    approvals.decideByButton(denied.approvalId ?? '', 'deny', USER_ID);
    expect(store.getApproval(denied.approvalId ?? '')?.state).toBe('denied');

    const again = prompt('npm run deploy');
    done('npm run deploy');

    expect(store.getApproval(again.approvalId ?? '')?.state).toBe('cancelled');
  });

  it.each(['PostToolBatch', 'Stop'] as const)(
    'treats %s as before for a waiting prompt',
    (event) => {
      approvalsWith([]);
      const held = prompt('npm run check');

      hook({ event });

      expect(store.getApproval(held.approvalId ?? '')?.state).toBe(
        event === 'Stop' ? 'cancelled' : 'waiting',
      );
    },
  );

  it('edits a sent plain DM the same way', () => {
    prompt('npm run lint');
    advance(APPROVAL.graceMs);
    expect(service.flushHeldPings()).toBe(1);
    done('npm run lint');
    expect(queued(DM_TARGET)).toEqual([expect.stringContaining('An identical call finished')]);
  });

  it('keeps a prompt that another command completes', () => {
    prompt('npm publish');
    done('git status');
    expect(states()).toEqual(['held']);
  });

  it('clears neither of two identical prompts', () => {
    prompt('npm test');
    advance(HOOK_THROTTLE_MS.permission);
    service.flushHeldPings();
    prompt('npm test');
    done('npm test');
    expect(events('ping.done')).toEqual([]);
    expect(states()).toEqual(['sent', 'held']);
  });

  it('counts an unfinished identical prompt older than the stale limit', () => {
    prompt('npm test');
    advance(APPROVAL.graceMs);
    service.flushHeldPings();
    advance(APPROVAL.staleMs * 4);
    prompt('npm test');
    done('npm test');
    expect(states()).toEqual(['sent', 'held']);
  });

  it('records a call whose DM a newer prompt had closed, so a later repeat can match', () => {
    prompt('npm run build');
    prompt('git push');
    expect(states()).toEqual(['cancelled', 'held']);
    done('npm run build');
    expect(events('ping.done')).toHaveLength(1);
    expect(states()).toEqual(['cancelled', 'held']);
    prompt('npm run build');
    done('npm run build');
    expect(events('ping.done')).toHaveLength(2);
    expect(states()).toEqual(['cancelled', 'cancelled', 'cancelled']);
  });

  it('leaves the idle alert armed', () => {
    const clear = vi.fn();
    service.useIdleAlerts({ arm: () => undefined, clear } as unknown as IdleAlerts);
    done('npm test');
    hook(payload('PostToolUseFailure', 'npm test'));
    expect(clear).not.toHaveBeenCalled();
  });

  it("still treats the Notification as the prompt's own after a parallel completion", () => {
    prompt('npm test');
    done('git status');
    const result = hook({ event: 'Notification', notificationType: 'permission_prompt' });
    expect(result.action).not.toBe('sent');
    expect(states()).toEqual(['held']);
  });
});

describe('durationMs extraction (#465)', () => {
  const from = (event: string, platform: Platform) =>
    extractHookRequest(
      { hook_event_name: event, session_id: 'app-1', duration_ms: 1234 },
      { platform },
    );

  it("sends only a Claude completion's run time, which the broker accepts", () => {
    expect(from('PostToolUse', 'claude')).toMatchObject({ durationMs: 1234 });
    expect(hookRequestSchema.safeParse(from('PostToolUseFailure', 'claude')).success).toBe(true);
    expect(from('PermissionRequest', 'claude')).not.toHaveProperty('durationMs');
    expect(from('PostToolUse', 'codex')).not.toHaveProperty('durationMs');
  });
});
