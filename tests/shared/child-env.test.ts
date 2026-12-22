import { describe, expect, it } from 'vitest';
import {
  WORKER_EXTRA_KEYS,
  WORKER_FORCED_ENV,
  assertArgvClean,
  assertWorkerEnvClean,
  assertWorkerEnvForced,
  childEnv,
  workerEnv,
} from '../../src/shared/child-env.ts';
import { brokerSecrets, loadBrokerConfig } from '../../src/shared/config.ts';
import { WORKER_PLATFORMS } from '../../src/shared/platform.ts';
import { APP_KEY, TOKENS, USER_ID } from '../broker/fakes.ts';

/** What a Windows program needs; every key `childEnv` keeps by default. */
const BASE = {
  SystemRoot: 'C:\\Windows',
  SystemDrive: 'C:',
  windir: 'C:\\Windows',
  ComSpec: 'C:\\Windows\\system32\\cmd.exe',
  Path: 'C:\\Windows\\system32',
  PATHEXT: '.COM;.EXE',
  TEMP: 'C:\\Temp',
  TMP: 'C:\\Temp',
  USERPROFILE: 'C:\\Users\\me',
  USERNAME: 'me',
  HOMEDRIVE: 'C:',
  HOMEPATH: '\\Users\\me',
  HOME: 'C:\\Users\\me',
  APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
  LOCALAPPDATA: 'C:\\Users\\me\\AppData\\Local',
};

/** What `workerEnv` always sets for Claude. */
const CLAUDE_FORCED = { ENABLE_CLAUDEAI_MCP_SERVERS: 'false' };

/** Every broker secret and a few other credentials a worker must never see. */
const SECRETS_ENV = {
  AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude,
  AGENT_BUS_TOKEN_CODEX: TOKENS.codex,
  AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot,
  AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
  SLACK_BOT_TOKEN: 'xoxb-bot-secret',
  SLACK_APP_TOKEN: 'xapp-app-secret',
  SLACK_USER_ID: USER_ID,
  AGENT_BUS_GITHUB_TOKEN: 'github-digest-secret',
  AGENT_BUS_COPILOT_BILLING_TOKEN: 'copilot-billing-secret',
  GH_TOKEN: 'gh-cli-secret',
  AGENT_BUS_GITHUB_APP_ID: 'Iv1.test',
  AGENT_BUS_GITHUB_APP_PRIVATE_KEY: APP_KEY,
  ANTHROPIC_API_KEY: 'anthropic-secret',
};

const ALL_SECRETS = [
  TOKENS.claude,
  TOKENS.codex,
  TOKENS.copilot,
  TOKENS.antigravity,
  'xoxb-bot-secret',
  'xapp-app-secret',
  'github-digest-secret',
  APP_KEY,
  'copilot-billing-secret',
];

/** The thrown message, for checks that it never quotes a value. */
function thrown(fn: () => void): string {
  try {
    fn();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error('expected a throw');
}

describe('childEnv', () => {
  it('keeps the base keys and drops everything else', () => {
    expect(childEnv({ ...BASE, ...SECRETS_ENV, CODEX_HOME: 'c', OTHER: 'y' })).toEqual(BASE);
  });

  it('adds extraKeys case-insensitively', () => {
    expect(childEnv({ Path: 'p', codex_home: 'c', OTHER: 'y' }, ['CODEX_HOME'])).toEqual({
      Path: 'p',
      codex_home: 'c',
    });
    expect(childEnv({ Path: 'p', codex_home: 'c' })).toEqual({ Path: 'p' });
  });

  it('matches base keys in any case and keeps both spellings', () => {
    expect(childEnv({ Path: 'a', PATH: 'b', systemroot: 'r' })).toEqual({
      Path: 'a',
      PATH: 'b',
      systemroot: 'r',
    });
  });

  it('skips undefined values and reads process.env by default', () => {
    expect(childEnv({ Path: undefined, TEMP: 't' })).toEqual({ TEMP: 't' });
    const fromProcess = childEnv();
    for (const key of Object.keys(fromProcess)) {
      expect(Object.keys(BASE).map((k) => k.toLowerCase())).toContain(key.toLowerCase());
    }
  });
});

describe('workerEnv', () => {
  it('sets AGENT_BUS_WORKER_HOOK_SKIP=1 and passes no AGENT_BUS_TOKEN_*', () => {
    for (const platform of WORKER_PLATFORMS) {
      const env = workerEnv(platform, { from: { ...BASE, ...SECRETS_ENV } });
      expect(env).toEqual({
        ...BASE,
        AGENT_BUS_WORKER_HOOK_SKIP: '1',
        ...WORKER_FORCED_ENV[platform],
      });
      expect(Object.keys(env).some((key) => /^agent_bus_token_/i.test(key))).toBe(false);
    }
  });

  it('drops every AGENT_BUS_TOKEN_* in any case', () => {
    const env = workerEnv('claude', {
      from: {
        ...BASE,
        Agent_Bus_Token_Claude: TOKENS.claude,
        agent_bus_token_codex: TOKENS.codex,
        AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot,
      },
    });
    expect(env).toEqual({ ...BASE, AGENT_BUS_WORKER_HOOK_SKIP: '1', ...CLAUDE_FORCED });
  });

  it("drops the parent's own AGENT_BUS_WORKER_HOOK_SKIP and CLAUDE_CODE_EXECUTABLE", () => {
    const env = workerEnv('claude', {
      from: { Path: 'p', agent_bus_worker_hook_skip: '0', CLAUDE_CODE_EXECUTABLE: 'evil.exe' },
    });
    expect(env).toEqual({ Path: 'p', AGENT_BUS_WORKER_HOOK_SKIP: '1', ...CLAUDE_FORCED });
  });

  it('adds the extra keys allowed for the platform', () => {
    const env = workerEnv('claude', {
      from: { Path: 'p' },
      extra: { CLAUDE_CODE_EXECUTABLE: 'C:\\claude.exe' },
    });
    expect(env).toEqual({
      Path: 'p',
      AGENT_BUS_WORKER_HOOK_SKIP: '1',
      CLAUDE_CODE_EXECUTABLE: 'C:\\claude.exe',
      ...CLAUDE_FORCED,
    });
  });

  it('always runs Claude with ENABLE_CLAUDEAI_MCP_SERVERS=false', () => {
    expect(WORKER_FORCED_ENV.claude).toEqual({ ENABLE_CLAUDEAI_MCP_SERVERS: 'false' });
    expect(workerEnv('claude', { from: {} }).ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
    expect(workerEnv('claude').ENABLE_CLAUDEAI_MCP_SERVERS).toBe('false');
  });

  it("drops the parent's connector setting in any case, so only the forced value remains", () => {
    const env = workerEnv('claude', {
      from: {
        Path: 'p',
        ENABLE_CLAUDEAI_MCP_SERVERS: 'true',
        enable_claudeai_mcp_servers: '1',
        Enable_ClaudeAI_MCP_Servers: 'yes',
      },
    });
    expect(env).toEqual({ Path: 'p', AGENT_BUS_WORKER_HOOK_SKIP: '1', ...CLAUDE_FORCED });
  });

  it('refuses a connector setting in extra, in any case and whatever the value', () => {
    for (const key of ['ENABLE_CLAUDEAI_MCP_SERVERS', 'enable_claudeai_mcp_servers']) {
      for (const value of ['true', 'false']) {
        expect(() => workerEnv('claude', { from: {}, extra: { [key]: value } })).toThrow(key);
      }
    }
  });

  it('checks and copies one snapshot of extra, so a Proxy cannot hide a key', () => {
    let reads = 0;
    const target = { enable_claudeai_mcp_servers: 'true' };
    const extra = new Proxy(target, {
      // Hides the key from the first enumeration only.
      ownKeys: () => (reads++ === 0 ? [] : Reflect.ownKeys(target)),
    });
    const env = workerEnv('claude', { from: { Path: 'p' }, extra });
    expect(env).toEqual({ Path: 'p', AGENT_BUS_WORKER_HOOK_SKIP: '1', ...CLAUDE_FORCED });
  });

  it('keeps forced values out of reach even if an extra key named one', () => {
    expect(Object.isFrozen(WORKER_FORCED_ENV)).toBe(true);
    expect(Object.isFrozen(WORKER_FORCED_ENV.claude)).toBe(true);
    for (const platform of WORKER_PLATFORMS) {
      const forced = Object.keys(WORKER_FORCED_ENV[platform]).map((k) => k.toLowerCase());
      for (const key of WORKER_EXTRA_KEYS[platform]) {
        expect(forced).not.toContain(key.toLowerCase());
      }
    }
  });

  it('leaves other platforms without the connector setting', () => {
    expect(WORKER_FORCED_ENV.antigravity).toEqual({});
    expect(WORKER_FORCED_ENV.copilot).toEqual({});
    for (const platform of WORKER_PLATFORMS.filter((p) => p !== 'claude')) {
      const env = workerEnv(platform, { from: { Path: 'p', ENABLE_CLAUDEAI_MCP_SERVERS: 'true' } });
      expect(env).toEqual({ Path: 'p', AGENT_BUS_WORKER_HOOK_SKIP: '1' });
    }
  });

  it('refuses an extra key not allowed for the platform', () => {
    expect(() =>
      workerEnv('copilot', { from: {}, extra: { CLAUDE_CODE_EXECUTABLE: 'C:\\claude.exe' } }),
    ).toThrow('CLAUDE_CODE_EXECUTABLE');
    expect(() => workerEnv('claude', { from: {}, extra: { NODE_OPTIONS: '--x' } })).toThrow(
      'NODE_OPTIONS',
    );
    expect(() =>
      workerEnv('claude', { from: {}, extra: { AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude } }),
    ).toThrow('AGENT_BUS_TOKEN_CLAUDE');
    expect(() =>
      workerEnv('claude', { from: {}, extra: { AGENT_BUS_WORKER_HOOK_SKIP: '0' } }),
    ).toThrow('AGENT_BUS_WORKER_HOOK_SKIP');
  });

  it('never lets an extra key read as a secret name', () => {
    for (const platform of WORKER_PLATFORMS) {
      for (const key of WORKER_EXTRA_KEYS[platform]) {
        expect(key).not.toMatch(/(TOKEN|SECRET|PASSWORD|API_KEY)|^SLACK_|^CLAUDE_AGENT_LOGS$/i);
      }
    }
    expect(WORKER_EXTRA_KEYS).toEqual({
      claude: ['CLAUDE_CODE_EXECUTABLE'],
      antigravity: [],
      copilot: [],
    });
  });
});

describe('assertWorkerEnvForced', () => {
  it('accepts the env workerEnv builds, for every platform', () => {
    for (const platform of WORKER_PLATFORMS) {
      expect(() =>
        assertWorkerEnvForced(platform, workerEnv(platform, { from: BASE })),
      ).not.toThrow();
    }
  });

  it.each<[string, NodeJS.ProcessEnv]>([
    ['missing', { Path: 'p' }],
    ['true', { ENABLE_CLAUDEAI_MCP_SERVERS: 'true' }],
    ['False', { ENABLE_CLAUDEAI_MCP_SERVERS: 'False' }],
    ['undefined', { ENABLE_CLAUDEAI_MCP_SERVERS: undefined }],
    ['in another case', { enable_claudeai_mcp_servers: 'false' }],
    ['twice', { ENABLE_CLAUDEAI_MCP_SERVERS: 'false', enable_claudeai_mcp_servers: 'true' }],
  ])('refuses a Claude env with the connector setting %s', (_label, env) => {
    expect(() => assertWorkerEnvForced('claude', env)).toThrow(
      'worker environment must set ENABLE_CLAUDEAI_MCP_SERVERS=false',
    );
  });

  it('asks nothing of other platforms', () => {
    expect(() => assertWorkerEnvForced('copilot', {})).not.toThrow();
    expect(() => assertWorkerEnvForced('antigravity', {})).not.toThrow();
  });
});

describe('assertWorkerEnvClean', () => {
  const forbiddenNames = [
    'SLACK_BOT_TOKEN',
    'slack_app_token',
    'Slack_User_Id',
    'SLACK_ANYTHING',
    'AGENT_BUS_TOKEN_CLAUDE',
    'Agent_Bus_Token_Claude',
    'AGENT_BUS_TOKEN_CODEX',
    'agent_bus_token_copilot',
    'AGENT_BUS_TOKEN_ANTIGRAVITY',
    'AGENT_BUS_GITHUB_TOKEN',
    'AGENT_BUS_GITHUB_APP_PRIVATE_KEY',
    'AGENT_BUS_COPILOT_BILLING_TOKEN',
    'GH_TOKEN',
    'GITHUB_TOKEN',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_AUTH_TOKEN',
    'CLAUDE_AGENT_LOGS',
    'claude_agent_logs',
    'MY_SECRET',
    'db_password',
    'OPENAI_API_KEY',
    'some_token_file',
  ];

  for (const name of forbiddenNames) {
    it(`throws for ${name}, naming it and never its value`, () => {
      const message = thrown(() =>
        assertWorkerEnvClean({ Path: 'p', [name]: 'value-that-must-not-leak' }, []),
      );
      expect(message).toBe(`worker environment holds ${name}`);
      expect(message).not.toContain('value-that-must-not-leak');
    });
  }

  it('throws when any value holds a secret, under any name', () => {
    for (const secret of ALL_SECRETS) {
      const message = thrown(() =>
        assertWorkerEnvClean({ Path: 'p', HARMLESS: `x${secret}y` }, ALL_SECRETS),
      );
      expect(message).toBe('worker environment holds HARMLESS');
      expect(message).not.toContain(secret);
    }
  });

  it("throws when the worker's own token sits under any name", () => {
    const own = [TOKENS.claude];
    expect(() => assertWorkerEnvClean({ Path: TOKENS.claude }, own)).toThrow(
      'worker environment holds Path',
    );
    expect(() => assertWorkerEnvClean({ CLAUDE_CODE_EXECUTABLE: TOKENS.claude }, own)).toThrow(
      'worker environment holds CLAUDE_CODE_EXECUTABLE',
    );
  });

  it("passes for workerEnv output checked against every secret, the worker's own included", () => {
    for (const platform of WORKER_PLATFORMS) {
      const extra: Record<string, string> =
        platform === 'claude' ? { CLAUDE_CODE_EXECUTABLE: 'C:\\claude.exe' } : {};
      const env = workerEnv(platform, { from: { ...BASE, ...SECRETS_ENV }, extra });
      expect(() => assertWorkerEnvClean(env, ALL_SECRETS)).not.toThrow();
    }
  });

  it('ignores empty secrets and undefined values', () => {
    expect(() => assertWorkerEnvClean({ Path: 'p', TEMP: undefined }, [''])).not.toThrow();
  });
});

describe('assertArgvClean', () => {
  it('throws when an element contains a secret, never quoting it', () => {
    for (const secret of ALL_SECRETS) {
      const message = thrown(() => assertArgvClean(['--flag', `--token=${secret}`], ALL_SECRETS));
      expect(message).toBe('worker argv holds a secret');
      expect(message).not.toContain(secret);
    }
  });

  it("throws for the worker's own token", () => {
    expect(() => assertArgvClean([TOKENS.claude], [TOKENS.claude])).toThrow(
      'worker argv holds a secret',
    );
  });

  it('passes otherwise', () => {
    expect(() => assertArgvClean(['C:\\entry.js', '--acp'], ALL_SECRETS)).not.toThrow();
    expect(() => assertArgvClean([], ALL_SECRETS)).not.toThrow();
    expect(() => assertArgvClean(['anything'], [''])).not.toThrow();
  });
});

describe('brokerSecrets', () => {
  const required = {
    SLACK_BOT_TOKEN: 'xoxb-bot-secret',
    SLACK_APP_TOKEN: 'xapp-app-secret',
    SLACK_USER_ID: USER_ID,
    AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude,
    AGENT_BUS_TOKEN_CODEX: TOKENS.codex,
    AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot,
  };

  it('lists every secret in the config and nothing else', () => {
    const config = loadBrokerConfig({
      ...required,
      AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
      AGENT_BUS_GITHUB_TOKEN: 'github-digest-secret',
      AGENT_BUS_COPILOT_BILLING_TOKEN: 'copilot-billing-secret',
      AGENT_BUS_GITHUB_APP_ID: 'Iv1.test',
      AGENT_BUS_GITHUB_APP_PRIVATE_KEY: APP_KEY,
    });
    expect(brokerSecrets(config).toSorted()).toEqual(ALL_SECRETS.toSorted());
  });

  it('leaves out the optional ones when unset', () => {
    expect(brokerSecrets(loadBrokerConfig(required)).toSorted()).toEqual(
      [
        'xoxb-bot-secret',
        'xapp-app-secret',
        TOKENS.claude,
        TOKENS.codex,
        TOKENS.copilot,
      ].toSorted(),
    );
  });
});
