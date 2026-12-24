import { describe, expect, it } from 'vitest';
import { loadBrokerConfig } from '../../src/shared/config.ts';
import { APP_KEY, TOKENS, USER_ID } from '../broker/fakes.ts';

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

describe('loadBrokerConfig: AGENT_BUS_REVIEW_AUTHORS (#321)', () => {
  const authors = (value?: string) =>
    loadBrokerConfig({ ...validEnv, AGENT_BUS_REVIEW_AUTHORS: value }).reviewAuthors;

  it.each([undefined, '', ' , '])('trusts nobody when it is %j', (value) => {
    expect(authors(value)).toEqual([]);
  });

  it("reads logins in any case, and an app's", () => {
    expect(authors(' Octocat , my-app[bot] ')).toEqual(['octocat', 'my-app[bot]']);
  });

  it.each(['octo cat', '*', '@octocat', 'my-app[bot]x', 'octo/cat', '-octo'])(
    'refuses %j',
    (value) => {
      expect(() => authors(value)).toThrow(
        'AGENT_BUS_REVIEW_AUTHORS must be comma-separated GitHub logins',
      );
    },
  );
});

describe('loadBrokerConfig: AGENT_BUS_PR_AUTHOR_APP (#337)', () => {
  const app = (value?: string) =>
    loadBrokerConfig({ ...validEnv, AGENT_BUS_PR_AUTHOR_APP: value }).prAuthorApp;

  it('is off by default', () => {
    expect(app()).toBeUndefined();
  });

  it("reads an app's login in any case", () => {
    expect(app(' PR-App[bot] ')).toBe('pr-app[bot]');
  });

  // An empty value would otherwise turn the check off without a word.
  it.each(['', 'pr-app', 'pr-app[bot],x[bot]', '@pr-app[bot]', '[bot]'])('refuses %j', (value) => {
    expect(() => app(value)).toThrow('AGENT_BUS_PR_AUTHOR_APP must be');
  });
});

describe('loadBrokerConfig: the GitHub App (#326)', () => {
  const app = (id?: string, key?: string) =>
    loadBrokerConfig({
      ...validEnv,
      AGENT_BUS_GITHUB_APP_ID: id,
      AGENT_BUS_GITHUB_APP_PRIVATE_KEY: key,
    }).githubApp;

  it('is off by default, and needs both the ID and the key', () => {
    expect(app()).toBeUndefined();
    expect(app('Iv1.abc', APP_KEY)).toEqual({ appId: 'Iv1.abc', privateKey: APP_KEY });
    expect(app('1234567', APP_KEY)?.appId).toBe('1234567');
    expect(() => app('Iv1.abc')).toThrow('Set both AGENT_BUS_GITHUB_APP_ID');
    expect(() => app(undefined, APP_KEY)).toThrow('Set both AGENT_BUS_GITHUB_APP_ID');
  });

  it('refuses a key that is not a base64 .pem, without repeating it', () => {
    const load = () => app('Iv1.abc', 'not-the-key');
    expect(load).toThrow('AGENT_BUS_GITHUB_APP_PRIVATE_KEY must be');
    expect(load).not.toThrow('not-the-key');
  });
});
