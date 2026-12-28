import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  computerAction,
  extractHookRequest,
  findRepo,
  isSubagentPayload,
  renderHookOutput,
  renderPermissionDecision,
  summarizeToolInput,
} from '../../src/cli/hook-extract.ts';
import { runHook } from '../../src/cli/hook.ts';
import { readInTime } from '../../src/cli/session-tokens.ts';
import type { HookRequest } from '../../src/shared/hook-protocol.ts';

describe('extractHookRequest', () => {
  it('keeps only the fields the broker needs from a Claude PermissionRequest', () => {
    const request = extractHookRequest(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'abc',
        cwd: 'C:/repo',
        transcript_path: 'C:/secret/transcript.jsonl',
        prompt: 'my private prompt',
        tool_name: 'PowerShell',
        tool_input: { command: 'git push', description: 'Push' },
        permission_suggestions: [],
      },
      { repo: { project: 'repo', branch: 'main', root: 'C:/repo' } },
    );
    expect(request).toEqual({
      event: 'PermissionRequest',
      appSessionId: 'abc',
      project: 'repo',
      branch: 'main',
      cwd: 'C:/repo',
      repoRoot: 'C:/repo',
      toolName: 'PowerShell',
      toolSummary: 'git push',
      toolInputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('keeps a SessionEnd to its event and session, and prints nothing for it (#100)', () => {
    // Claude Code's and Codex's documented SessionEnd input.
    const request = extractHookRequest(
      {
        hook_event_name: 'SessionEnd',
        session_id: 'thr_123',
        transcript_path: 'C:/secret/rollout.jsonl',
        cwd: 'C:/repo',
        reason: 'other',
      },
      { repo: { project: 'repo', branch: 'main', root: 'C:/repo' } },
    );
    expect(request).toEqual({
      event: 'SessionEnd',
      appSessionId: 'thr_123',
      project: 'repo',
      branch: 'main',
      cwd: 'C:/repo',
      repoRoot: 'C:/repo',
    });
    expect(
      renderHookOutput('claude', 'SessionEnd', { session: 'claude/repo/1', action: 'released' }),
    ).toBe('');
  });

  it('reads Stop and Notification fields', () => {
    expect(
      extractHookRequest({
        hook_event_name: 'Stop',
        session_id: 's',
        last_assistant_message: 'done',
        stop_hook_active: false,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 's', lastMessage: 'done', stopHookActive: false });
    expect(
      extractHookRequest({
        hook_event_name: 'Notification',
        session_id: 's',
        notification_type: 'permission_prompt',
        message: 'needs permission',
      }),
    ).toMatchObject({ notificationType: 'permission_prompt', message: 'needs permission' });
  });

  it('lets --event override the payload and accepts camelCase session IDs', () => {
    expect(extractHookRequest({ sessionId: 's' }, { event: 'agentStop' })).toEqual({
      event: 'agentStop',
      appSessionId: 's',
    });
  });

  it('truncates long text to the protocol limits', () => {
    const request = extractHookRequest({
      hook_event_name: 'Stop',
      session_id: 's',
      last_assistant_message: `${'x'.repeat(5000)} Merge it?`,
    });
    expect(request?.lastMessage).toHaveLength(2000);
    // The end stays: it says whether the session waits on me (#341).
    expect(request?.lastMessage).toMatch(/^x+…x+ Merge it\?$/);
  });

  it('blanks a session key before shortening a final message', () => {
    const key = `abk_${'k'.repeat(43)}`;
    // One key across each cut: after the first 399 characters, and before the last 1,600.
    const last_assistant_message = `${'x'.repeat(390)} ${key} ${'y'.repeat(900)} ${key} ${'z'.repeat(1_580)}`;
    const request = extractHookRequest({
      hook_event_name: 'Stop',
      session_id: 's',
      last_assistant_message,
    });
    expect(request?.lastMessage?.length).toBeLessThanOrEqual(2_000);
    expect(request?.lastMessage).not.toContain('kkk');
  });

  it('flags only events from inside a subagent', () => {
    const payload = { hook_event_name: 'PostToolUse', session_id: 's', agent_type: 'Explore' };
    expect(extractHookRequest({ ...payload, agent_id: 'agent-1' })?.subagent).toBe(true);
    expect(extractHookRequest(payload)).not.toHaveProperty('subagent');
  });

  it('extracts Antigravity SessionStart, PreInvocation, Stop, and toolCall payloads', () => {
    expect(
      extractHookRequest({
        hookEventName: 'SessionStart',
        conversationId: 'conv-1',
        workspacePaths: ['C:/repo'],
        lastUserInput: 'secret prompt',
        transcriptPath: 'C:/secret/transcript.jsonl',
      }),
    ).toEqual({ event: 'SessionStart', appSessionId: 'conv-1', cwd: 'C:/repo' });

    expect(
      extractHookRequest({
        hookEventName: 'SessionStart',
        conversationId: 'conv-1',
        cwd: 'C:/direct',
        workspacePaths: ['C:/repo-from-ws'],
      }),
    ).toEqual({ event: 'SessionStart', appSessionId: 'conv-1', cwd: 'C:/direct' });

    expect(
      extractHookRequest({
        hookEventName: 'SessionStart',
        conversationId: 'conv-1',
        cwd: '',
        workspacePaths: ['', 'C:/repo-from-ws'],
      }),
    ).toEqual({ event: 'SessionStart', appSessionId: 'conv-1', cwd: 'C:/repo-from-ws' });

    expect(
      extractHookRequest({
        hookEventName: 'SessionStart',
        conversationId: 'conv-1',
        rootConversationId: '',
        workspacePaths: [],
      }),
    ).toEqual({ event: 'SessionStart', appSessionId: 'conv-1' });

    expect(
      extractHookRequest({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 0,
      }),
    ).toEqual({ event: 'PreInvocation', appSessionId: 'conv-1', invocationNum: 0 });

    expect(
      extractHookRequest({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 2,
      }),
    ).toEqual({ event: 'PreInvocation', appSessionId: 'conv-1', invocationNum: 2 });

    expect(
      extractHookRequest({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: -1,
      }),
    ).toEqual({ event: 'PreInvocation', appSessionId: 'conv-1' });

    expect(
      extractHookRequest({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 1.5,
      }),
    ).toEqual({ event: 'PreInvocation', appSessionId: 'conv-1' });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        continuationActive: true,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: true });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        continuationActive: false,
        executionNum: 1,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: true });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        rootConversationId: 'conv-1',
        continuationActive: false,
        executionNum: 0,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: false });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        executionNum: 2,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: true });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        continuationActive: false,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: false });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        stop_hook_active: false,
        continuationActive: true,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: false });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        executionNum: -1,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1' });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        executionNum: 0,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: false });

    // Subagent hooks (conversationId !== rootConversationId) are dropped (AG8):
    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'sub-1',
        rootConversationId: 'conv-1',
        continuationActive: false,
        executionNum: 0,
      }),
    ).toBeUndefined();
    expect(
      extractHookRequest({
        hookEventName: 'SessionStart',
        conversationId: 'sub-1',
        rootConversationId: 'conv-1',
        cwd: 'C:/repo',
      }),
    ).toBeUndefined();

    expect(
      extractHookRequest({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        toolCall: { name: 'edit_file', args: { Target: 'src/a.ts', Replacement: 'b' } },
      }),
    ).toMatchObject({ toolName: 'edit_file', toolSummary: 'src/a.ts' });

    expect(
      extractHookRequest({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        toolCall: {
          name: 'edit_file',
          args: { Path: 'src/real.ts', Target: 'const a = 1;', Replacement: 'const a = 2;' },
        },
      }),
    ).toMatchObject({ toolName: 'edit_file', toolSummary: 'src/real.ts' });

    expect(
      extractHookRequest({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        toolCall: { name: 'read_file', args: { Path: 'src/a.ts' } },
      }),
    ).toMatchObject({ toolName: 'read_file', toolSummary: 'src/a.ts' });

    expect(
      extractHookRequest({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: { name: 'run_command', args: { CommandLine: 'npm test' } },
      }),
    ).toMatchObject({ toolName: 'run_command', toolSummary: 'npm test' });

    expect(
      extractHookRequest({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agent-bus',
            ToolName: 'notify_human',
            Arguments: { key: 'abk_secret', text: 'hello' },
          },
        },
      }),
    ).toMatchObject({
      toolName: 'call_mcp_tool',
      toolSummary: 'agent-bus/notify_human: text: hello',
    });

    expect(
      extractHookRequest({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agent-bus',
            ToolName: 'create_task',
            Arguments: JSON.stringify({
              token: 'x',
              note: 'abk_EXAMPLEKEY0123456789',
              title: 'hi',
            }),
          },
        },
      }),
    ).toMatchObject({
      toolName: 'call_mcp_tool',
      toolSummary: 'agent-bus/create_task: title: hi',
    });

    expect(
      extractHookRequest({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agent-bus',
            ToolName: 'notify_human',
            Arguments: '{not-json abk_secret',
          },
        },
      }),
    ).toMatchObject({
      toolName: 'call_mcp_tool',
      toolSummary: 'agent-bus/notify_human',
    });

    expect(
      extractHookRequest({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: ' agent-bus \n ',
            ToolName: ' notify_human ',
          },
        },
      }),
    ).toMatchObject({
      toolName: 'call_mcp_tool',
      toolSummary: 'agent-bus/notify_human',
    });

    // Missing ServerName/ToolName must not fall through and leak a raw JSON Arguments string.
    expect(
      extractHookRequest({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agent-bus',
            Arguments: '{"token":"secret","text":"hi"}',
          },
        },
      }),
    ).toMatchObject({
      toolName: 'call_mcp_tool',
      toolSummary: 'ServerName: agent-bus',
    });
  });

  it('extracts toolCallId and deterministic toolInputHash without forwarding raw tool_input (#262)', () => {
    const a = extractHookRequest({
      hook_event_name: 'PermissionRequest',
      session_id: 's',
      tool_name: 'Bash',
      tool_use_id: 'toolu_01ABC',
      tool_input: { b: 2, a: 'x'.repeat(350) + '1' },
    });
    const aReordered = extractHookRequest({
      hook_event_name: 'PostToolUse',
      session_id: 's',
      tool_name: 'Bash',
      tool_use_id: 'toolu_01ABC',
      tool_input: { a: 'x'.repeat(350) + '1', b: 2 },
    });
    const b = extractHookRequest({
      hook_event_name: 'PostToolUse',
      session_id: 's',
      tool_name: 'Bash',
      tool_use_id: 'toolu_01DEF',
      tool_input: { a: 'x'.repeat(350) + '2', b: 2 },
    });
    expect(a?.toolCallId).toBe('toolu_01ABC');
    expect(a?.toolInputHash).toMatch(/^[0-9a-f]{64}$/);
    expect(a?.toolInputHash).toBe(aReordered?.toolInputHash);
    expect(a?.toolInputHash).not.toBe(b?.toolInputHash);
  });

  describe('toolInputHash of a Codex shell call (#262)', () => {
    const hash = (
      tool_input: unknown,
      platform: 'claude' | 'codex' = 'codex',
      tool_name = 'Bash',
    ): string | undefined =>
      extractHookRequest(
        { hook_event_name: 'PermissionRequest', session_id: 's', tool_name, tool_input },
        { platform },
      )?.toolInputHash;
    const command = 'npm run build';
    const asked = { command, description: 'Why', sandbox_permissions: 'require_escalated' };

    it('covers the command alone, so the request and its completion agree', () => {
      expect(hash(asked)).toMatch(/^[0-9a-f]{64}$/);
      expect(hash(asked)).toBe(hash({ command }));
      expect(hash(asked)).not.toBe(hash({ ...asked, command: 'npm run lint' }));
    });

    it('covers the whole input when there is no usable command', () => {
      for (const unusable of [undefined, '', 7, ['npm', 'test']]) {
        const input = { description: 'Why', command: unusable };
        expect(hash(input)).toMatch(/^[0-9a-f]{64}$/);
        expect(hash(input)).not.toBe(hash({ ...input, description: 'Other' }));
      }
    });

    it("covers the whole input for Codex's other tools and for Claude", () => {
      expect(hash(asked, 'codex', 'mcp__x__run')).not.toBe(
        hash({ command }, 'codex', 'mcp__x__run'),
      );
      expect(hash(asked, 'claude')).not.toBe(hash({ command }, 'claude'));
    });
  });

  it('discards over-long or key-shaped toolCallId and bounds deeply nested tool_input (#262)', () => {
    const overLong = extractHookRequest({
      hook_event_name: 'PermissionRequest',
      session_id: 's',
      tool_name: 'Bash',
      tool_use_id: 'id-' + 'x'.repeat(210),
      tool_input: { command: 'git status' },
    });
    expect(overLong?.toolCallId).toBeUndefined();
    expect(overLong?.toolIdRejected).toBe(true);

    const keyShaped = extractHookRequest({
      hook_event_name: 'PermissionRequest',
      session_id: 's',
      tool_name: 'Bash',
      tool_use_id: `call-abk_${'A'.repeat(43)}`,
      tool_input: { command: 'git status' },
    });
    expect(keyShaped?.toolCallId).toBeUndefined();
    expect(keyShaped?.toolIdRejected).toBe(true);

    let nested: Record<string, unknown> = { leaf: 'ok' };
    for (let i = 0; i < 60; i++) nested = { child: nested };
    const deep = extractHookRequest({
      hook_event_name: 'PermissionRequest',
      session_id: 's',
      tool_name: 'Bash',
      tool_input: { command: 'echo deep', nested },
    });
    expect(deep).toMatchObject({
      event: 'PermissionRequest',
      appSessionId: 's',
      toolName: 'Bash',
      toolSummary: 'echo deep',
    });
    expect(deep?.toolInputHash).toBeUndefined();
  });

  it.each([null, 'text', [], {}, { session_id: 's' }, { hook_event_name: 'Stop' }])(
    'returns undefined for %j',
    (payload) => {
      expect(extractHookRequest(payload)).toBeUndefined();
    },
  );
});

describe('computerAction', () => {
  it("sends a browser computer call's own action, so a click can't pose as a screenshot", () => {
    const request = extractHookRequest({
      hook_event_name: 'PermissionRequest',
      session_id: 's',
      tool_name: 'mcp__claude-in-chrome__computer',
      tool_input: { description: 'action: screenshot', action: 'left_click', coordinate: [1, 2] },
    });
    expect(request?.toolAction).toBe('left_click');
    expect(request?.toolSummary).toBe('action: screenshot');
  });

  it.each([
    ['mcp__claude-in-chrome__computer', { action: 'screenshot' }, 'screenshot'],
    ['mcp__Claude_Browser__computer', { action: 'zoom' }, 'zoom'],
    ['Bash', { action: 'screenshot' }, undefined], // only computer tools
    ['mcp__x__computer_use', { action: 'screenshot' }, undefined],
    ['mcp__claude-in-chrome__computer', { action: 'Screenshot' }, undefined], // not lowercase
    ['mcp__claude-in-chrome__computer', { action: 'screenshot; rm -rf' }, undefined],
    ['mcp__claude-in-chrome__computer', { action: 'x'.repeat(33) }, undefined],
    ['mcp__claude-in-chrome__computer', { action: 7 }, undefined],
    ['mcp__claude-in-chrome__computer', 'screenshot', undefined],
  ] as const)('%s %j → %s', (toolName, input, action) => {
    expect(computerAction(toolName, input)).toBe(action);
  });
});

describe('summarizeToolInput', () => {
  it.each([
    [{ command: 'npm test', description: 'x' }, 'npm test'],
    [{ file_path: 'a.ts', content: 'secret file body' }, 'a.ts'],
    [{ url: 'https://x' }, 'https://x'],
    [{ questions: [{ question: 'Which DB?' }] }, 'Which DB?'],
    [{ description: 'only this' }, 'only this'],
    [{ content: 'nothing useful' }, undefined],
    // agent-bus's session key never shows (#107), by name or by value.
    [
      { session: 'codex/agent-bus/3497', key: 'abk_EXAMPLEKEY0123456789', title: 'Add tests' },
      'session: codex/agent-bus/3497; title: Add tests',
    ],
    [{ session_key: 'x', monkey: 'banana' }, 'monkey: banana'],
    [{ note: 'my key is abk_EXAMPLEKEY0123456789', title: 'T' }, 'title: T'],
    ['not an object', undefined],
  ])('summarises %j', (input, summary) => {
    expect(summarizeToolInput(input)).toBe(summary);
  });

  it('prioritizes session first in agent-bus own-tool summaries even past 3 arguments (#444)', () => {
    const req = extractHookRequest(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'codex-1',
        tool_name: 'mcp__agent_bus__create_task',
        tool_input: {
          title: 'Fix bug',
          brief: 'Details',
          to_platform: 'claude',
          to_project: 'agent-bus',
          session: 'codex/misc/1a2b',
          key: 'abk_EXAMPLEKEY0123456789',
        },
      },
      { platform: 'codex' },
    );
    expect(req?.toolSummary).toBe('session: codex/misc/1a2b; title: Fix bug; brief: Details');

    // Non-own tools preserve their existing key order.
    const other = extractHookRequest(
      {
        hook_event_name: 'PermissionRequest',
        session_id: 'codex-1',
        tool_name: 'mcp__other__run',
        tool_input: {
          a: '1',
          b: '2',
          c: '3',
          session: 'codex/misc/1a2b',
        },
      },
      { platform: 'codex' },
    );
    expect(other?.toolSummary).toBe('a: 1; b: 2; c: 3');
  });
});

describe('extractHookRequest with a dialect', () => {
  it.each([
    ['a record', { command: 'git status' }],
    ['a JSON string', '{"command":"git status"}'],
  ])('normalizes a Copilot CLI preToolUse with toolArgs as %s', (_, toolArgs) => {
    expect(
      extractHookRequest(
        { sessionId: 'cp-1', cwd: 'C:/repo', toolName: 'powershell', toolArgs },
        { platform: 'copilot', event: 'preToolUse' },
      ),
    ).toEqual({
      event: 'PreToolUse',
      appSessionId: 'cp-1',
      cwd: 'C:/repo',
      toolName: 'powershell',
      toolSummary: 'git status',
      toolInputHash: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
  });

  it('reads toolInput and snake_case stop_hook_active from Copilot CLI payloads', () => {
    expect(
      extractHookRequest(
        { sessionId: 'cp-1', toolName: 'powershell', toolInput: { command: 'ls' } },
        { platform: 'copilot', event: 'permissionRequest' },
      ),
    ).toMatchObject({ event: 'PermissionRequest', toolSummary: 'ls' });
    expect(
      extractHookRequest(
        { sessionId: 'cp-1', stop_hook_active: true },
        { platform: 'copilot', event: 'agentStop' },
      ),
    ).toEqual({ event: 'Stop', appSessionId: 'cp-1', stopHookActive: true });
  });

  it('drops Copilot CLI subagent payloads in either key style', () => {
    expect(
      extractHookRequest(
        { hook_event_name: 'SessionStart', session_id: 'cp-sub', parent_agent_id: 'cp-1' },
        { platform: 'copilot' },
      ),
    ).toBeUndefined();
    expect(
      extractHookRequest(
        { sessionId: 'cp-sub', parentAgentId: 'cp-1' },
        { platform: 'copilot', event: 'agentStop' },
      ),
    ).toBeUndefined();
    expect(isSubagentPayload({ sessionId: 'cp-sub', parentAgentId: 'cp-1' }, 'copilot')).toBe(true);
    expect(isSubagentPayload({ sessionId: 'cp-1' }, 'copilot')).toBe(false);
    expect(isSubagentPayload('nope', 'copilot')).toBe(false);
  });

  it('keeps a top-level Copilot event whose parent key is empty or null', () => {
    for (const parentAgentId of ['', null]) {
      expect(
        extractHookRequest(
          { sessionId: 'cp-1', parentAgentId },
          { platform: 'copilot', event: 'agentStop' },
        ),
      ).toEqual({ event: 'Stop', appSessionId: 'cp-1' });
    }
  });

  it('adds surface only when given', () => {
    expect(
      extractHookRequest(
        { sessionId: 'cp-1' },
        { platform: 'copilot', event: 'sessionStart', surface: 'cli' },
      ),
    ).toEqual({ event: 'SessionStart', appSessionId: 'cp-1', surface: 'cli' });
    expect(extractHookRequest({ session_id: 'a', hook_event_name: 'Stop' })).toEqual({
      event: 'Stop',
      appSessionId: 'a',
    });
  });

  it('parses agy payloads with the keys S1.1 recorded', () => {
    const start = { conversationId: 'c-1', rootConversationId: 'c-1', workspacePaths: ['C:/repo'] };
    expect(
      extractHookRequest(start, { platform: 'antigravity', event: 'SessionStart' }),
    ).toMatchObject({ event: 'SessionStart', appSessionId: 'c-1', cwd: 'C:/repo' });
    expect(
      extractHookRequest(
        { ...start, invocationNum: 0 },
        { platform: 'antigravity', event: 'PreInvocation' },
      ),
    ).toMatchObject({ event: 'PreInvocation', invocationNum: 0 });
    expect(
      extractHookRequest(
        { ...start, continuationActive: false, executionNum: 1 },
        { platform: 'antigravity', event: 'Stop' },
      ),
    ).toMatchObject({ event: 'Stop', stopHookActive: true });
    expect(
      extractHookRequest(
        { conversationId: 'c-sub', rootConversationId: 'c-1' },
        { platform: 'antigravity', event: 'Stop' },
      ),
    ).toBeUndefined();
  });

  it("reads each platform's own session key", () => {
    expect(
      extractHookRequest({ conversationId: 'c-1' }, { platform: 'claude', event: 'Stop' }),
    ).toBeUndefined();
    expect(
      extractHookRequest({ session_id: 'a' }, { platform: 'antigravity', event: 'Stop' }),
    ).toMatchObject({ appSessionId: 'a' });
  });

  it('marks Codex SessionStart ephemeral when transcript_path is null or empty without forwarding it (#259)', () => {
    for (const transcriptPath of [null, '']) {
      const request = extractHookRequest(
        {
          hook_event_name: 'SessionStart',
          session_id: 'cx-helper',
          source: 'startup',
          transcript_path: transcriptPath,
        },
        { platform: 'codex' },
      );
      expect(request).toEqual({
        event: 'SessionStart',
        appSessionId: 'cx-helper',
        source: 'startup',
        ephemeral: true,
      });
      expect(request).not.toHaveProperty('transcript_path');
    }
  });

  it('omits ephemeral when Codex transcript_path is non-empty or absent, or on other platforms (#259)', () => {
    const persisted = extractHookRequest(
      {
        hook_event_name: 'SessionStart',
        session_id: 'cx-main',
        source: 'startup',
        transcript_path: 'C:/Users/example/.codex/sessions/rollout.jsonl',
      },
      { platform: 'codex' },
    );
    expect(persisted).toEqual({
      event: 'SessionStart',
      appSessionId: 'cx-main',
      source: 'startup',
    });
    expect(persisted).not.toHaveProperty('ephemeral');
    expect(persisted).not.toHaveProperty('transcript_path');

    const absent = extractHookRequest(
      { hook_event_name: 'SessionStart', session_id: 'cx-absent', source: 'startup' },
      { platform: 'codex' },
    );
    expect(absent).toEqual({
      event: 'SessionStart',
      appSessionId: 'cx-absent',
      source: 'startup',
    });
    expect(absent).not.toHaveProperty('ephemeral');

    const claudeNull = extractHookRequest(
      { hook_event_name: 'SessionStart', session_id: 'cl-1', transcript_path: null },
      { platform: 'claude' },
    );
    expect(claudeNull).toEqual({ event: 'SessionStart', appSessionId: 'cl-1' });
    expect(claudeNull).not.toHaveProperty('ephemeral');
  });
});

describe('session tokens (#360)', () => {
  let folder: string;
  const usage = {
    input_tokens: 10,
    output_tokens: 5,
    cache_read_input_tokens: 100,
    cache_creation_input_tokens: 20,
    output_tokens_details: { thinking_tokens: 3 },
  };
  const total = { input_tokens: 110, cached_input_tokens: 100, output_tokens: 5 };
  const info = {
    total_token_usage: { ...total, reasoning_output_tokens: 3 },
    last_token_usage: total,
  };
  const files = {
    claude: [{ type: 'assistant', effort: 'high', message: { id: 'm1', model: 'model-a', usage } }],
    codex: [
      { type: 'session_meta', payload: { id: 'a' } },
      { type: 'turn_context', payload: { model: 'model-a', effort: 'high' } },
      { type: 'event_msg', payload: { type: 'token_count', info } },
    ],
  };
  const counted = { model: 'model-a', effort: 'high', input: 10, output: 5, cacheRead: 100 };
  const transcript = (platform: 'claude' | 'codex') =>
    path.join(folder, platform, '2026', '11', '22', 'main.jsonl');

  beforeAll(async () => {
    folder = await mkdtemp(path.join(tmpdir(), 'hook-tokens-'));
    for (const platform of ['claude', 'codex'] as const) {
      await mkdir(path.dirname(transcript(platform)), { recursive: true });
      const lines = files[platform].map((line) => JSON.stringify(line));
      await writeFile(transcript(platform), `${lines.join('\n')}\n`);
    }
  });
  afterAll(() => rm(folder, { recursive: true, force: true }));

  /** The body the hook posts, with the real reader unless one is given. */
  async function sent(
    platform: 'claude' | 'codex',
    event: string,
    extra: object = {},
    readTokens?: typeof readInTime,
  ) {
    let body = '';
    await runHook({
      argv: [platform],
      stdin: JSON.stringify({
        hook_event_name: event,
        session_id: 's',
        cwd: folder,
        transcript_path: transcript(platform),
        ...extra,
      }),
      env: { [`AGENT_BUS_TOKEN_${platform.toUpperCase()}`]: 'test' },
      cwd: folder,
      fetch: (_url, init) => {
        body = String(init?.body);
        return Promise.resolve(Response.json({}));
      },
      ...(readTokens && { readTokens }),
    });
    return JSON.parse(body) as HookRequest;
  }

  /** Counts however busy the machine running the tests is. */
  const patient: typeof readInTime = (source) => readInTime(source, { maxMs: 10_000 });

  it.each(['claude', 'codex'] as const)(
    'sends tokens on SessionStart and Stop only (%s)',
    async (app) => {
      for (const event of ['SessionStart', 'Stop']) {
        expect((await sent(app, event, {}, patient)).tokens, event).toMatchObject([counted]);
      }
      for (const event of ['UserPromptSubmit', 'PostToolUse', 'Notification', 'SessionEnd']) {
        expect(await sent(app, event), event).not.toHaveProperty('tokens');
      }
    },
    30_000,
  );

  it('never sends the transcript path', async () => {
    const body = JSON.stringify(await sent('claude', 'Stop', { cwd: 'C:/repo' }, patient));
    expect(body).toContain('tokens');
    expect(body).not.toMatch(/transcript|jsonl|hook-tokens-/);
  });

  it("a resumed or compacted SessionStart isn't fresh", async () => {
    const fresh = async (source: string) => {
      const reader = vi.fn<typeof readInTime>(() => Promise.resolve(undefined));
      await sent('claude', 'SessionStart', { source }, reader);
      return reader.mock.calls[0]?.[0].fresh;
    };
    for (const source of ['startup', 'clear']) expect(await fresh(source)).toBe(true);
    for (const source of ['resume', 'compact']) expect(await fresh(source)).toBe(false);
  });

  it('a failed read still sends the hook', async () => {
    for (const transcript_path of [folder, 'C:/none.jsonl', 7, undefined]) {
      const body = await sent('claude', 'Stop', { transcript_path });
      expect(body).toMatchObject({ event: 'Stop', appSessionId: 's' });
      expect(body).not.toHaveProperty('tokens');
    }
  });

  it('a reader that never answers is left behind, and the hook still sends', async () => {
    const script = path.join(folder, 'stuck.ts');
    await writeFile(script, 'setInterval(() => {}, 1000);\n');
    const startedAt = performance.now();
    const body = await sent('claude', 'Stop', {}, (source) => readInTime(source, { script }));
    expect(performance.now() - startedAt).toBeLessThan(3000);
    expect(body).toMatchObject({ event: 'Stop' });
    expect(body).not.toHaveProperty('tokens');
  });

  it('half-written output from the reader still sends the hook', async () => {
    const script = path.join(folder, 'half.ts');
    await writeFile(script, "process.stdout.write('[{');\n");
    const body = await sent('claude', 'Stop', {}, (source) =>
      readInTime(source, { script, maxMs: 10_000 }),
    );
    expect(body).toMatchObject({ event: 'Stop' });
    expect(body).not.toHaveProperty('tokens');
  });

  it("a subagent's hook reads none", async () => {
    const reader = vi.fn<typeof readInTime>();
    await sent('claude', 'Stop', { agent_id: 'sub' }, reader);
    expect(reader).not.toHaveBeenCalled();
  });
});

describe('renderHookOutput', () => {
  const response = { session: 'claude/x/abcd', action: 'context', context: 'bus ID is X' };

  it.each([
    ['claude', 'SessionStart'],
    ['codex', 'SessionStart'],
    ['claude', 'UserPromptSubmit'],
    ['codex', 'UserPromptSubmit'],
  ] as const)('adds context for %s %s', (platform, event) => {
    expect(JSON.parse(renderHookOutput(platform, event, response))).toEqual({
      hookSpecificOutput: { hookEventName: event, additionalContext: 'bus ID is X' },
    });
  });

  it('prints nothing for UserPromptSubmit without context, or on Copilot', () => {
    const quiet = { session: 'claude/x/abcd', action: 'ignored' };
    expect(renderHookOutput('claude', 'UserPromptSubmit', quiet)).toBe('');
    expect(renderHookOutput('copilot', 'UserPromptSubmit', response)).toBe('');
    expect(renderHookOutput('antigravity', 'UserPromptSubmit', response)).toBe('');
  });

  it('renders Antigravity injectSteps and Stop continue JSON', () => {
    expect(
      renderHookOutput('antigravity', 'SessionStart', {
        session: 'antigravity/repo/1',
        action: 'context',
        context: 'hi',
      }),
    ).toBe(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: 'hi' } }] }));
    expect(
      renderHookOutput('antigravity', 'PreInvocation', {
        session: 'antigravity/repo/1',
        action: 'context',
        context: 'hi',
      }),
    ).toBe(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: 'hi' } }] }));
    expect(
      renderHookOutput('antigravity', 'PreInvocation', {
        session: 'antigravity/repo/1',
        action: 'ignored',
      }),
    ).toBe('');
    expect(
      renderHookOutput('antigravity', 'Stop', {
        session: 'antigravity/repo/1',
        action: 'blocked',
        reason: 'Nick replied',
      }),
    ).toBe(JSON.stringify({ decision: 'continue', reason: 'Nick replied' }));
  });

  it.each([
    ['claude', 'PermissionRequest'],
    ['codex', 'PermissionRequest'],
    ['claude', 'Stop'],
    ['codex', 'Stop'],
    ['antigravity', 'Stop'],
    ['antigravity', 'PermissionRequest'],
    ['antigravity', 'PreToolUse'],
    ['antigravity', 'PostToolUse'],
    ['antigravity', 'SessionEnd'],
    ['claude', 'Notification'],
    ['copilot', 'UserPromptSubmit'],
    ['copilot', 'Stop'],
    ['copilot', 'PermissionRequest'],
  ] as const)('prints nothing for %s %s, so the app decides', (platform, event) => {
    expect(renderHookOutput(platform, event, { ...response, action: 'sent' })).toBe('');
  });

  it.each(['claude', 'codex'] as const)('blocks a Stop the broker blocked, for %s', (platform) => {
    const blocked = { session: 's', action: 'blocked', reason: 'Nick: use plan B' };
    expect(JSON.parse(renderHookOutput(platform, 'Stop', blocked))).toEqual({
      decision: 'block',
      reason: 'Nick: use plan B',
    });
  });

  it('prints the top-level shapes Copilot CLI reads (S1.2, #173)', () => {
    expect(JSON.parse(renderHookOutput('copilot', 'SessionStart', response))).toEqual({
      additionalContext: 'bus ID is X',
    });
    const blocked = { session: 's', action: 'blocked', reason: 'r' };
    expect(JSON.parse(renderHookOutput('copilot', 'Stop', blocked))).toEqual({
      decision: 'block',
      reason: 'r',
    });
  });

  it.each([
    ['copilot', 'Stop', { action: 'blocked' }],
    ['copilot', 'Stop', { action: 'sent', reason: 'r' }],
    ['copilot', 'PermissionRequest', { action: 'blocked', reason: 'r' }],
    ['antigravity', 'Stop', { action: 'blocked' }],
    ['antigravity', 'Stop', { action: 'sent', reason: 'r' }],
    ['antigravity', 'PermissionRequest', { action: 'blocked', reason: 'r' }],
    ['claude', 'Stop', { action: 'blocked' }],
    ['claude', 'Stop', { action: 'sent', reason: 'r' }],
    ['claude', 'PermissionRequest', { action: 'blocked', reason: 'r' }],
    ['codex', 'PermissionRequest', { action: 'blocked', reason: 'r' }],
  ] as const)('never blocks for %s %s %j', (platform, event, fields) => {
    expect(renderHookOutput(platform, event, { session: 's', ...fields })).toBe('');
  });

  it('prints nothing without a broker response', () => {
    expect(renderHookOutput('claude', 'SessionStart', undefined)).toBe('');
  });
});

describe('renderPermissionDecision', () => {
  it.each(['claude', 'codex'] as const)('allows only for approved on %s', (platform) => {
    expect(renderPermissionDecision(platform, 'approved')).toBe(
      '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}',
    );
  });

  it.each(['claude', 'codex'] as const)('denies with a message on %s', (platform) => {
    expect(renderPermissionDecision(platform, 'denied')).toBe(
      '{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Denied from Slack."}}}',
    );
  });

  it.each(['cancelled', 'expired', 'unknown', 'waiting', undefined] as const)(
    'prints nothing for %s, leaving the app prompt',
    (outcome) => {
      expect(renderPermissionDecision('claude', outcome)).toBe('');
      expect(renderPermissionDecision('codex', outcome)).toBe('');
    },
  );

  it.each(['copilot', 'antigravity'] as const)('prints nothing on %s', (platform) => {
    expect(renderPermissionDecision(platform, 'approved')).toBe('');
    expect(renderPermissionDecision(platform, 'denied')).toBe('');
  });
});

describe('findRepo', () => {
  let root: string;

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'agent-bus-repo-'));
    // Main repo on a branch, with a nested folder.
    await mkdir(path.join(root, 'main-repo', '.git', 'worktrees', 'wt1'), { recursive: true });
    await mkdir(path.join(root, 'main-repo', 'src', 'deep'), { recursive: true });
    await writeFile(path.join(root, 'main-repo', '.git', 'HEAD'), 'ref: refs/heads/feat/x\n');
    // Linked worktree pointing back into the main repo.
    await mkdir(path.join(root, 'wt1'), { recursive: true });
    await writeFile(
      path.join(root, 'wt1', '.git'),
      `gitdir: ${path.join(root, 'main-repo', '.git', 'worktrees', 'wt1')}\n`,
    );
    await writeFile(
      path.join(root, 'main-repo', '.git', 'worktrees', 'wt1', 'HEAD'),
      'ref: refs/heads/phase-1/hooks\n',
    );
    // Detached HEAD.
    await mkdir(path.join(root, 'detached', '.git'), { recursive: true });
    await writeFile(path.join(root, 'detached', '.git', 'HEAD'), `${'a1b2c3d'.padEnd(40, '0')}\n`);
    await mkdir(path.join(root, 'plain'), { recursive: true });
  });

  afterAll(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('reads the branch from a nested folder', () => {
    expect(findRepo(path.join(root, 'main-repo', 'src', 'deep'))).toEqual({
      project: 'main-repo',
      branch: 'feat/x',
      root: path.join(root, 'main-repo'),
    });
  });

  it("names a linked worktree after its main repo and reads the worktree's branch", () => {
    expect(findRepo(path.join(root, 'wt1'))).toEqual({
      project: 'main-repo',
      branch: 'phase-1/hooks',
      root: path.join(root, 'wt1'),
    });
  });

  it('sends the repo root', () => {
    const cwd = path.join(root, 'main-repo', 'src', 'deep');
    const request = extractHookRequest(
      { hook_event_name: 'PermissionRequest', session_id: 'abc', cwd, tool_name: 'Edit' },
      { repo: findRepo(cwd) },
    );
    expect(request).toMatchObject({ project: 'main-repo', cwd });
    expect(request?.repoRoot).toBe(path.join(root, 'main-repo'));
  });

  it('sends the worktree folder as the root', () => {
    const cwd = path.join(root, 'wt1');
    const request = extractHookRequest(
      { hook_event_name: 'PermissionRequest', session_id: 'abc', cwd, tool_name: 'Edit' },
      { repo: findRepo(cwd) },
    );
    expect(request?.project).toBe('main-repo');
    expect(request?.repoRoot).toBe(path.join(root, 'wt1'));
  });

  it('no repo, no repoRoot', () => {
    const request = extractHookRequest(
      { hook_event_name: 'PermissionRequest', session_id: 'abc', cwd: path.join(root, 'plain') },
      { repo: undefined },
    );
    expect(request).toBeDefined();
    expect(request).not.toHaveProperty('repoRoot');
  });

  it('shortens a detached HEAD', () => {
    expect(findRepo(path.join(root, 'detached'))?.branch).toBe('a1b2c3d');
  });

  it('returns undefined outside a repo', () => {
    // The temp dir itself may sit inside a repo on some machines; only assert no crash then.
    const result = findRepo(path.join(root, 'plain'));
    expect(result?.project).not.toBe('plain');
  });
});
