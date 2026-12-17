import { describe, expect, it } from 'vitest';
import { loadBrokerConfig } from '../../src/shared/config.ts';
import { TOKENS, USER_ID } from '../broker/fakes.ts';

const validEnv = {
  SLACK_BOT_TOKEN: 'xoxb-test',
  SLACK_APP_TOKEN: 'xapp-test',
  SLACK_USER_ID: USER_ID,
  AGENT_BUS_TOKEN_CLAUDE: TOKENS.claude,
  AGENT_BUS_TOKEN_CODEX: TOKENS.codex,
  AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot,
};

const load = (value: string | undefined) =>
  loadBrokerConfig({ ...validEnv, AGENT_BUS_WORKER_REPOS: value });

describe('loadBrokerConfig: AGENT_BUS_WORKER_REPOS', () => {
  it('accepts an unset or empty variable as no repos', () => {
    expect(load(undefined).workerRepos).toEqual([]);
    expect(load('').workerRepos).toEqual([]);
    expect(load('  ').workerRepos).toEqual([]);
  });

  it('reads comma-separated absolute paths, trimmed', () => {
    expect(load(' C:\\repos\\example , D:/code/other-repo ').workerRepos).toEqual([
      'C:\\repos\\example',
      'D:/code/other-repo',
    ]);
  });

  it.each(['repos\\example', '.\\example', 'example', 'C:example', '~/repos/example'])(
    'refuses the relative entry %j',
    (entry) => {
      expect(() => load(`C:\\repos\\ok,${entry}`)).toThrow(
        /AGENT_BUS_WORKER_REPOS must be comma-separated absolute folder paths/,
      );
    },
  );

  it.each(['C:\\repos\\a,,C:\\repos\\b', 'C:\\repos\\a,', ',C:\\repos\\a', 'C:\\repos\\a, ,'])(
    'refuses an empty entry in %j',
    (value) => {
      expect(() => load(value)).toThrow(/AGENT_BUS_WORKER_REPOS has an empty entry/);
    },
  );

  it('refuses more than 20 entries and accepts 20', () => {
    const paths = (n: number) =>
      Array.from({ length: n }, (_, i) => `C:\\repos\\r${String(i)}`).join(',');
    expect(load(paths(20)).workerRepos).toHaveLength(20);
    expect(() => load(paths(21))).toThrow(/AGENT_BUS_WORKER_REPOS lists at most 20 repos/);
  });
});

describe('loadBrokerConfig: AGENT_BUS_REVIEW_REPOS', () => {
  it('defaults to no review repos even when digest repos are configured', () => {
    expect(
      loadBrokerConfig({ ...validEnv, AGENT_BUS_DIGEST_REPOS: 'octo/digest' }).reviewRepos,
    ).toEqual([]);
  });

  it('normalizes case and only includes exact configured repo names', () => {
    const { reviewRepos } = loadBrokerConfig({
      ...validEnv,
      AGENT_BUS_REVIEW_REPOS: ' Octo/Example , org/Other ',
    });
    expect(reviewRepos).toEqual(['octo/example', 'org/other']);
    expect(reviewRepos).not.toContain('octo/example-evil');
  });

  it('names the review setting when a repo is invalid', () => {
    expect(() => loadBrokerConfig({ ...validEnv, AGENT_BUS_REVIEW_REPOS: 'octo/..' })).toThrow(
      'AGENT_BUS_REVIEW_REPOS must be comma-separated owner/name repos',
    );
  });
});
