import { describe, expect, it } from 'vitest';
import {
  GENERIC_DIALECT,
  HOOK_DIALECTS,
  dialectFor,
  parseMcpArguments,
} from '../../src/cli/hook-dialect.ts';
import { PLATFORMS } from '../../src/shared/platform.ts';

describe('HOOK_DIALECTS', () => {
  it('has one dialect per platform, each naming its own platform', () => {
    for (const platform of PLATFORMS) expect(HOOK_DIALECTS[platform].platform).toBe(platform);
  });

  it('picks the generic dialect when no platform is given', () => {
    expect(dialectFor(undefined)).toBe(GENERIC_DIALECT);
    expect(dialectFor('codex')).toBe(HOOK_DIALECTS.codex);
  });

  it('assumes desktop for every dialect until a hook says otherwise', () => {
    for (const platform of PLATFORMS) {
      expect(HOOK_DIALECTS[platform].defaultSurface).toBe('desktop');
    }
  });

  it.each([
    ['claude', 'SessionStart', 'SessionStart'],
    ['claude', 'UserPromptSubmit', 'UserPromptSubmit'],
    ['codex', 'Stop', 'Stop'],
    ['antigravity', 'PreInvocation', 'PreInvocation'],
    ['antigravity', 'Stop', 'Stop'],
    ['copilot', 'sessionStart', 'SessionStart'],
    ['copilot', 'userPromptSubmitted', 'UserPromptSubmit'],
    ['copilot', 'preToolUse', 'PreToolUse'],
    ['copilot', 'postToolUse', 'PostToolUse'],
    ['copilot', 'permissionRequest', 'PermissionRequest'],
    ['copilot', 'agentStop', 'Stop'],
    ['copilot', 'sessionEnd', 'SessionEnd'],
    ['copilot', 'Stop', 'Stop'],
    ['copilot', 'UserPromptSubmit', 'UserPromptSubmit'],
    ['copilot', 'somethingNew', 'somethingNew'],
  ] as const)('%s normalizes %s to %s', (platform, raw, expected) => {
    expect(HOOK_DIALECTS[platform].normalizeEvent(raw)).toBe(expected);
  });

  describe('session ID keys', () => {
    it.each([
      ['claude', { session_id: 's' }],
      ['codex', { session_id: 's' }],
      ['antigravity', { conversationId: 's' }],
      ['copilot', { sessionId: 's' }],
      ['copilot', { session_id: 's' }],
    ] as const)('%s reads %j', (platform, payload) => {
      const keys = HOOK_DIALECTS[platform].sessionIdKeys;
      expect(keys.map((key) => (payload as Record<string, string>)[key]).find(Boolean)).toBe('s');
    });
  });

  describe('subagent predicate', () => {
    it('Antigravity: its own conversationId under a different rootConversationId', () => {
      const { isSubagent } = HOOK_DIALECTS.antigravity;
      expect(isSubagent({ conversationId: 'c-sub', rootConversationId: 'c-1' })).toBe(true);
      expect(isSubagent({ conversationId: 'c-1', rootConversationId: 'c-1' })).toBe(false);
      expect(isSubagent({ conversationId: 'c-1' })).toBe(false);
      expect(isSubagent({ rootConversationId: 'c-1' })).toBe(false);
    });

    it.each([
      ['parentAgentId', { parentAgentId: 'cp-1' }],
      ['parent_agent_id', { parent_agent_id: 'cp-1' }],
    ])('Copilot: a non-empty %s', (_, payload) => {
      expect(HOOK_DIALECTS.copilot.isSubagent(payload)).toBe(true);
    });

    it.each([
      ['absent', {}],
      ['an empty string', { parentAgentId: '' }],
      ['null', { parentAgentId: null }],
      ['a number', { parent_agent_id: 3 }],
    ])('Copilot: not a subagent when the parent key is %s', (_, payload) => {
      expect(HOOK_DIALECTS.copilot.isSubagent(payload)).toBe(false);
    });

    it('Claude Code and Codex have no subagent predicate', () => {
      for (const platform of ['claude', 'codex'] as const) {
        expect(
          HOOK_DIALECTS[platform].isSubagent({
            parentAgentId: 'x',
            conversationId: 'a',
            rootConversationId: 'b',
          }),
        ).toBe(false);
      }
    });

    it('the generic dialect keeps the Antigravity predicate only', () => {
      expect(GENERIC_DIALECT.isSubagent({ conversationId: 'a', rootConversationId: 'b' })).toBe(
        true,
      );
      expect(GENERIC_DIALECT.isSubagent({ parentAgentId: 'x' })).toBe(false);
    });
  });

  describe('tool fields', () => {
    it('Claude Code, Codex and Antigravity read tool_name/tool_input or toolCall', () => {
      for (const platform of ['claude', 'codex', 'antigravity'] as const) {
        const dialect = HOOK_DIALECTS[platform];
        const call = { toolCall: { name: 'run_command', args: { a: 1 } } };
        expect(dialect.toolName({ tool_name: 'Bash' })).toBe('Bash');
        expect(dialect.toolInput({ tool_input: { command: 'ls' } })).toEqual({ command: 'ls' });
        expect(dialect.toolName(call)).toBe('run_command');
        expect(dialect.toolInput(call)).toEqual({ a: 1 });
      }
    });

    it('Copilot reads toolName and toolArgs (record or JSON string) or toolInput', () => {
      const { toolName, toolInput } = HOOK_DIALECTS.copilot;
      expect(toolName({ toolName: 'powershell' })).toBe('powershell');
      expect(toolName({ tool_name: 'powershell' })).toBe('powershell');
      expect(toolInput({ toolArgs: { command: 'ls' } })).toEqual({ command: 'ls' });
      expect(toolInput({ toolArgs: '{"command":"ls"}' })).toEqual({ command: 'ls' });
      expect(toolInput({ toolInput: { command: 'ls' } })).toEqual({ command: 'ls' });
      expect(toolInput({ tool_input: { command: 'ls' } })).toEqual({ command: 'ls' });
      expect(toolInput({ toolArgs: 'not json' })).toBeUndefined();
    });
  });

  describe('stopHookActive', () => {
    it('Claude Code and Codex read stop_hook_active only', () => {
      for (const platform of ['claude', 'codex'] as const) {
        const { extractStopActive } = HOOK_DIALECTS[platform];
        expect(extractStopActive({ stop_hook_active: true })).toBe(true);
        expect(extractStopActive({ stop_hook_active: false })).toBe(false);
        expect(extractStopActive({})).toBeUndefined();
        expect(extractStopActive({ executionNum: 2 })).toBeUndefined();
      }
    });

    it('Antigravity counts continuationActive or a positive executionNum (AG6)', () => {
      const { extractStopActive } = HOOK_DIALECTS.antigravity;
      expect(extractStopActive({ continuationActive: true, executionNum: 0 })).toBe(true);
      expect(extractStopActive({ continuationActive: false, executionNum: 1 })).toBe(true);
      expect(extractStopActive({ continuationActive: false, executionNum: 0 })).toBe(false);
      expect(extractStopActive({ continuationActive: false })).toBe(false);
      expect(extractStopActive({ executionNum: 0 })).toBe(false);
      expect(extractStopActive({ stop_hook_active: true })).toBe(true);
      expect(extractStopActive({})).toBeUndefined();
    });

    it('Copilot reads snake_case stop_hook_active (S1.2), and stopHookActive as a fallback', () => {
      const { extractStopActive } = HOOK_DIALECTS.copilot;
      expect(extractStopActive({ stop_hook_active: true })).toBe(true);
      expect(extractStopActive({ stop_hook_active: false })).toBe(false);
      expect(extractStopActive({ stopHookActive: true })).toBe(true);
      expect(extractStopActive({ stop_hook_active: false, stopHookActive: true })).toBe(false);
      expect(extractStopActive({})).toBeUndefined();
    });
  });

  describe('renderers', () => {
    it.each(['claude', 'codex'] as const)('%s renders context, Stop block and permission', (p) => {
      const dialect = HOOK_DIALECTS[p];
      for (const event of ['SessionStart', 'UserPromptSubmit']) {
        expect(JSON.parse(dialect.renderContext(event, 'id'))).toEqual({
          hookSpecificOutput: { hookEventName: event, additionalContext: 'id' },
        });
      }
      expect(dialect.renderContext('Stop', 'id')).toBe('');
      expect(dialect.renderContext('PreInvocation', 'id')).toBe('');
      expect(JSON.parse(dialect.renderStopBlock('r'))).toEqual({ decision: 'block', reason: 'r' });
      expect(JSON.parse(dialect.renderPermission('approved'))).toEqual({
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
      });
      expect(JSON.parse(dialect.renderPermission('denied'))).toEqual({
        hookSpecificOutput: {
          hookEventName: 'PermissionRequest',
          decision: { behavior: 'deny', message: 'Denied from Slack.' },
        },
      });
      for (const outcome of ['cancelled', 'expired', 'unknown', 'waiting', undefined] as const) {
        expect(dialect.renderPermission(outcome)).toBe('');
      }
    });

    it('antigravity renders injectSteps and decision: continue', () => {
      const dialect = HOOK_DIALECTS.antigravity;
      for (const event of ['SessionStart', 'PreInvocation']) {
        expect(JSON.parse(dialect.renderContext(event, 'id'))).toEqual({
          injectSteps: [{ systemMessage: { systemMessage: 'id' } }],
        });
      }
      expect(dialect.renderContext('UserPromptSubmit', 'id')).toBe('');
      expect(JSON.parse(dialect.renderStopBlock('r'))).toEqual({
        decision: 'continue',
        reason: 'r',
      });
    });

    it('copilot renders the top-level shapes S1.2 found, for SessionStart only', () => {
      const dialect = HOOK_DIALECTS.copilot;
      expect(JSON.parse(dialect.renderContext('SessionStart', 'id'))).toEqual({
        additionalContext: 'id',
      });
      expect(dialect.renderContext('UserPromptSubmit', 'id')).toBe('');
      expect(JSON.parse(dialect.renderStopBlock('r'))).toEqual({ decision: 'block', reason: 'r' });
    });

    it.each(['copilot', 'antigravity'] as const)(
      '%s never renders a permission decision, even for approved or denied',
      (p) => {
        expect(HOOK_DIALECTS[p].renderPermission('approved')).toBe('');
        expect(HOOK_DIALECTS[p].renderPermission('denied')).toBe('');
      },
    );

    it('keeps Copilot context and Stop blocks off until the broker can use them (#173)', () => {
      expect(HOOK_DIALECTS.copilot).toMatchObject({ context: false, stopBlocks: false });
      for (const platform of ['claude', 'codex', 'antigravity'] as const) {
        expect(HOOK_DIALECTS[platform]).toMatchObject({ context: true, stopBlocks: true });
      }
    });
  });

  it('parses tool arguments given as a record or a JSON string', () => {
    expect(parseMcpArguments({ command: 'ls' })).toEqual({ command: 'ls' });
    expect(parseMcpArguments('{"command":"ls"}')).toEqual({ command: 'ls' });
    expect(parseMcpArguments('not json')).toBeUndefined();
    expect(parseMcpArguments('[1]')).toBeUndefined();
    expect(parseMcpArguments('')).toBeUndefined();
    expect(parseMcpArguments(5)).toBeUndefined();
  });
});
