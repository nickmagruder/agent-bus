import { describe, expect, it } from 'vitest';
import {
  agentOf,
  createGitHubApi,
  GITHUB,
  GitHubStatusError,
  isOwnPrUrl,
} from '../../src/broker/github.ts';

const REPO = 'octo/clankers';
const SINCE = new Date('2026-11-17T16:00:00Z');

interface FakePull {
  number: number;
  title?: string;
  merged_at: string | null;
  updated_at?: string;
  body?: string | null;
  user?: { login: string } | null;
  html_url?: string;
  base?: { ref: string; repo: { default_branch: string } | null };
}

function pull(p: FakePull) {
  return {
    title: `PR ${p.number}`,
    html_url: `https://github.com/${REPO}/pull/${p.number}`,
    updated_at: p.merged_at ?? '2026-11-18T00:00:00Z',
    body: null,
    user: { login: 'octocat' },
    base: { ref: 'main', repo: { default_branch: 'main' } },
    ...p,
  };
}

/** A fake `fetch` serving pages of PRs, recording each request. */
function fakeFetch(pages: unknown[][], status = 200) {
  const calls: { url: string; headers: Record<string, string>; signal: unknown }[] = [];
  const doFetch = (async (url: string, init?: RequestInit) => {
    calls.push({
      url,
      headers: (init?.headers ?? {}) as Record<string, string>,
      signal: init?.signal,
    });
    const page = Number(new URL(url).searchParams.get('page'));
    return new Response(JSON.stringify(pages[page - 1] ?? []), { status });
  }) as typeof fetch;
  return { doFetch, calls };
}

const list = (pages: unknown[][], repo = REPO) =>
  createGitHubApi({ fetch: fakeFetch(pages).doFetch }).mergedPullRequests(repo, SINCE);

describe('createGitHubApi', () => {
  it('returns PRs merged since the last digest, oldest first, with author and agent', async () => {
    const { doFetch, calls } = fakeFetch([
      [
        pull({
          number: 3,
          merged_at: '2026-11-18T10:00:00Z',
          body: 'Fix\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
        }),
        pull({ number: 2, merged_at: null }), // closed without merging
        pull({ number: 1, merged_at: '2026-11-17T20:00:00Z', user: { login: 'nick' } }),
        pull({ number: 0, merged_at: '2026-11-16T09:00:00Z' }), // before the last digest
      ],
    ]);
    const result = await createGitHubApi({ fetch: doFetch }).mergedPullRequests(REPO, SINCE);
    expect(result.prs).toEqual([
      expect.objectContaining({ number: 1, author: 'nick', agent: undefined }),
      expect.objectContaining({
        number: 3,
        repo: REPO,
        url: `https://github.com/${REPO}/pull/3`,
        agent: 'Claude Code',
      }),
    ]);
    expect(result).toMatchObject({ truncated: false, dropped: 0 });
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe(
      `${GITHUB.apiUrl}/repos/${REPO}/pulls?state=closed&sort=updated&direction=desc&per_page=${GITHUB.perPage}&page=1`,
    );
    expect(calls[0]?.signal).toBeInstanceOf(AbortSignal);
  });

  it('keeps a PR merged in the same second as the window start (GitHub has no ms)', async () => {
    const since = new Date('2026-11-17T16:00:00.400Z');
    const { doFetch } = fakeFetch([[pull({ number: 9, merged_at: '2026-11-17T16:00:00Z' })]]);
    const result = await createGitHubApi({ fetch: doFetch }).mergedPullRequests(REPO, since);
    expect(result.prs.map((p) => p.number)).toEqual([9]);
  });

  it('lists only PRs merged into the default branch', async () => {
    const result = await list([
      [
        pull({ number: 1, merged_at: '2026-11-18T10:00:00Z' }),
        pull({
          number: 2,
          merged_at: '2026-11-18T10:00:00Z',
          base: { ref: 'release/1.0', repo: { default_branch: 'main' } },
        }),
        pull({
          number: 3,
          merged_at: '2026-11-18T10:00:00Z',
          base: { ref: 'trunk', repo: { default_branch: 'trunk' } },
        }),
      ],
    ]);
    expect(result.prs.map((p) => p.number)).toEqual([1, 3]);
  });

  it('matches a repo configured in different case (GitHub answers in canonical case)', async () => {
    const result = await list(
      [[pull({ number: 4, merged_at: '2026-11-18T10:00:00Z' })]],
      'Octo/Clankers',
    );
    expect(result.prs.map((p) => p.number)).toEqual([4]);
    expect(result.dropped).toBe(0);
  });

  it("drops and counts a PR whose link isn't exactly this repo's own PR", async () => {
    const result = await list([
      [
        pull({
          number: 5,
          merged_at: '2026-11-18T10:00:00Z',
          html_url: 'https://evil.example/octo/clankers/pull/5',
        }),
        pull({
          number: 6,
          merged_at: '2026-11-18T10:00:00Z',
          html_url: 'https://github.com/other/repo/pull/6',
        }),
        pull({
          number: 7,
          merged_at: '2026-11-18T10:00:00Z',
          html_url: 'https://github.com/octo/clankers/pull/8', // another PR's link
        }),
      ],
    ]);
    expect(result.prs).toEqual([]);
    expect(result.dropped).toBe(3);
  });

  it('sends a token only when one is configured', async () => {
    const without = fakeFetch([[]]);
    await createGitHubApi({ fetch: without.doFetch }).mergedPullRequests(REPO, SINCE);
    expect(without.calls[0]?.headers.authorization).toBeUndefined();
    expect(without.calls[0]?.headers['user-agent']).toBe('agent-bus');

    const withToken = fakeFetch([[]]);
    await createGitHubApi({
      fetch: withToken.doFetch,
      token: 'github_pat_test',
    }).mergedPullRequests(REPO, SINCE);
    expect(withToken.calls[0]?.headers.authorization).toBe('Bearer github_pat_test');
  });

  it('reads further pages only while they still reach back to the last digest', async () => {
    const recent = (n: number) => pull({ number: n, merged_at: '2026-11-18T10:00:00Z' });
    const full = Array.from({ length: GITHUB.perPage }, (_, i) => recent(1000 + i));
    const { doFetch, calls } = fakeFetch([
      full,
      [recent(1), pull({ number: 0, merged_at: null, updated_at: '2026-11-10T00:00:00Z' })],
      [recent(99)],
    ]);
    const result = await createGitHubApi({ fetch: doFetch }).mergedPullRequests(REPO, SINCE);
    expect(calls).toHaveLength(2);
    expect(result.prs).toHaveLength(GITHUB.perPage + 1);
    expect(result.truncated).toBe(false);
  });

  it('says when it stopped at the page limit before reaching the window start', async () => {
    const page = (offset: number) =>
      Array.from({ length: GITHUB.perPage }, (_, i) =>
        pull({ number: offset + i, merged_at: '2026-11-18T10:00:00Z' }),
      );
    const { doFetch, calls } = fakeFetch([page(0), page(100), page(200), page(300)]);
    const result = await createGitHubApi({ fetch: doFetch }).mergedPullRequests(REPO, SINCE);
    expect(calls).toHaveLength(GITHUB.maxPages);
    expect(result.truncated).toBe(true);
  });

  it('lists a PR once even if it moved onto the next page between requests', async () => {
    const full = Array.from({ length: GITHUB.perPage }, (_, i) =>
      pull({ number: i, merged_at: '2026-11-18T10:00:00Z' }),
    );
    const result = await list([
      full,
      [full.at(-1), pull({ number: 999, merged_at: null, updated_at: '2026-11-01T00:00:00Z' })],
    ]);
    expect(result.prs).toHaveLength(GITHUB.perPage);
  });

  it('hints at the token when a repo is hidden from anonymous calls', async () => {
    const hidden = fakeFetch([[]], 404);
    await expect(
      createGitHubApi({ fetch: hidden.doFetch }).mergedPullRequests(REPO, SINCE),
    ).rejects.toThrow(
      'GitHub answered 404 for octo/clankers (private repo? set AGENT_BUS_GITHUB_TOKEN)',
    );
    await expect(
      createGitHubApi({ fetch: hidden.doFetch, token: 't' }).mergedPullRequests(REPO, SINCE),
    ).rejects.toThrow(/^GitHub answered 404 for octo\/clankers$/);
  });

  it.each([403, 429])('hints at rate limiting on %i', async (status) => {
    const limited = fakeFetch([[]], status);
    await expect(
      createGitHubApi({ fetch: limited.doFetch, token: 'secret-token' }).mergedPullRequests(
        REPO,
        SINCE,
      ),
    ).rejects.toThrow(
      `GitHub answered ${status} for octo/clankers (rate limited? try again later)`,
    );
  });

  const refusal = async (
    status: number,
    headers: Record<string, string>,
    token?: string,
  ): Promise<string> => {
    const fetch = () => Promise.resolve(Response.json({}, { status, headers }));
    const error: unknown = await createGitHubApi({ fetch, token })
      .getPullRequest(REPO, 42)
      .catch((caught: unknown) => caught);
    return error instanceof Error ? error.message : 'no error';
  };
  const accepted = (value: string) => ({ 'x-accepted-github-permissions': value });

  it.each(['contents=read', 'pull_requests=read,contents=read', 'issues=read; pull_requests=read'])(
    'names the permission GitHub accepts when it denies a token: %s (#480)',
    async (permissions) => {
      await expect(refusal(403, accepted(permissions), 't')).resolves.toBe(
        `GitHub answered 403 for octo/clankers (the token may lack access: GitHub accepts ${permissions} for this call; or a secondary rate limit)`,
      );
    },
  );

  it.each([
    ['a rate limit', 403, { ...accepted('contents=read'), 'retry-after': '60' }, 't'],
    ['a 429', 429, accepted('contents=read'), 't'],
    ['an anonymous call', 403, accepted('contents=read'), undefined],
    ['other text in the header', 403, accepted('contents=read <!channel>'), 't'],
    ['an unknown level', 403, accepted('contents=all'), 't'],
  ])('keeps the rate limit hint for %s (#480)', async (_, status, headers, token) => {
    await expect(refusal(status, headers, token)).resolves.toBe(
      `GitHub answered ${status} for octo/clankers (rate limited? try again later)`,
    );
  });

  it('throws on a bad repo name or a malformed answer, never echoing the token', async () => {
    await expect(
      createGitHubApi({ fetch: fakeFetch([[]]).doFetch }).mergedPullRequests('octo/..', SINCE),
    ).rejects.toThrow('not a GitHub repo name');
    const malformed = fakeFetch([[{ number: 'one' }]]);
    const failure = createGitHubApi({
      fetch: malformed.doFetch,
      token: 'secret-token',
    }).mergedPullRequests(REPO, SINCE);
    await expect(failure).rejects.toThrow();
    await failure.catch((error: unknown) => {
      expect(String(error)).not.toContain('secret-token');
    });
  });

  it('gives up after its timeout', async () => {
    const hanging = ((_url: string, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason as Error));
      })) as typeof fetch;
    await expect(
      createGitHubApi({ fetch: hanging, timeoutMs: 20 }).mergedPullRequests(REPO, SINCE),
    ).rejects.toThrow();
  });
});

describe('agentOf', () => {
  it.each([
    [
      'Body\n\n🤖 Generated with [Claude Code](https://claude.com/claude-code)',
      'nick',
      'Claude Code',
    ],
    // The footer still counts with lines after it.
    [
      'Body\n\n🤖 Generated with [Claude Code](https://x)\n\nCo-authored-by: a\nb\nc',
      'nick',
      'Claude Code',
    ],
    ['Body\n\nhttps://chatgpt.com/codex/tasks/task_e_123', 'nick', 'Codex'],
    ['Codex task: (https://chatgpt.com/codex/tasks/task_e_123).', 'nick', 'Codex'],
    // The link must be the host itself, not part of another URL or a lookalike host.
    ['See https://evil.example/?u=https://chatgpt.com/codex/tasks/x', 'nick', undefined],
    ['See https://chatgpt.com.evil.example/codex/tasks/x', 'nick', undefined],
    ['See http://chatgpt.com/codex/tasks/x', 'nick', undefined],
    ['See https://chatgpt.com/c/123', 'nick', undefined],
    ['Body', 'Copilot', 'Copilot'],
    ['Body', 'copilot-swe-agent[bot]', 'Copilot'],
    ['A plain human PR', 'nick', undefined],
    [null, 'nick', undefined],
  ])('%j by %s → %s', (body, author, agent) => {
    expect(agentOf(body, author)).toBe(agent);
  });

  it.each([
    'Thanks!\n\nNo Copilot review requested (quota).',
    'Also works with Codex now.',
    'This replaces the Codex wiring and the Copilot hooks.',
  ])('a human PR that mentions an agent is not attributed to it: %j', (body) => {
    expect(agentOf(body, 'nick')).toBeUndefined();
  });
});

describe('isOwnPrUrl', () => {
  it.each([
    ['https://github.com/octo/clankers/pull/5', 'octo/clankers', 5, true],
    ['https://github.com/Octo/Clankers/pull/5', 'octo/clankers', 5, true],
    ['https://github.com/octo/clankers/pull/5', 'OCTO/CLANKERS', 5, true],
    ['https://github.com/octo/clankers/pull/6', 'octo/clankers', 5, false],
    ['https://github.com/octo/clankers/pull/5/files', 'octo/clankers', 5, false],
    ['https://github.com/octo/clankers/pull/5?x=1', 'octo/clankers', 5, false],
    ['http://github.com/octo/clankers/pull/5', 'octo/clankers', 5, false],
    ['https://github.com.evil.example/octo/clankers/pull/5', 'octo/clankers', 5, false],
    ['https://user@github.com/octo/clankers/pull/5', 'octo/clankers', 5, false],
    ['not a url', 'octo/clankers', 5, false],
  ] as const)('%s for %s#%i → %s', (url, repo, number, own) => {
    expect(isOwnPrUrl(url, repo, number)).toBe(own);
  });
});

describe('review GitHub lookups', () => {
  const headSha = 'a'.repeat(40);
  const url = `https://github.com/${REPO}/pull/42`;

  it.each(['open', 'closed'] as const)('reads the live head of a %s PR', async (state) => {
    const calls: string[] = [];
    const fetch: typeof globalThis.fetch = async (input, init) => {
      calls.push(String(input));
      expect(init?.redirect).toBe('error');
      return Response.json({
        number: 42,
        state,
        html_url: url,
        head: { sha: headSha },
        user: { login: 'pr-app[bot]' },
      });
    };
    await expect(createGitHubApi({ fetch }).getPullRequest(REPO, 42)).resolves.toEqual({
      repo: REPO,
      number: 42,
      state,
      url,
      headSha,
      author: 'pr-app[bot]',
    });
    expect(calls).toEqual([`${GITHUB.apiUrl}/repos/${REPO}/pulls/42`]);
  });

  it.each([
    ['main', { default_branch: 'main' }, true],
    ['old', { default_branch: 'main' }, false],
    ['main', null, false],
  ])('tells whether the base %s is the default branch (#485)', async (ref, repo, isDefault) => {
    const pull = { number: 42, state: 'open', html_url: url, head: { sha: headSha } };
    const fetch = () => Promise.resolve(Response.json({ ...pull, base: { ref, repo } }));
    await expect(createGitHubApi({ fetch }).getPullRequest(REPO, 42)).resolves.toMatchObject({
      base: { ref, isDefault },
    });
  });

  it.each([
    ['2026-12-30T17:00:00Z', true],
    [null, undefined],
  ])('tells a merged PR from one closed without a merge: %s (#490)', async (merged_at, merged) => {
    const closed_at = '2026-12-30T17:00:00Z';
    const pull = {
      ...{ number: 42, state: 'closed', html_url: url, head: { sha: headSha } },
      ...{ merged_at, closed_at },
    };
    const fetch = () => Promise.resolve(Response.json(pull));
    const result = await createGitHubApi({ fetch }).getPullRequest(REPO, 42);
    expect(result).toMatchObject({ state: 'closed', closedAt: closed_at });
    expect(result?.merged).toBe(merged);
  });

  it.each([{ user: null }, {}])('gives no author when GitHub names none (%j)', async (user) => {
    const pull = { number: 42, state: 'open', html_url: url, head: { sha: headSha }, ...user };
    const fetch = () => Promise.resolve(Response.json(pull));
    await expect(createGitHubApi({ fetch }).getPullRequest(REPO, 42)).resolves.toMatchObject({
      author: null,
    });
  });

  it.each([
    [429, {}, true],
    [403, { 'x-ratelimit-remaining': '0' }, true],
    [403, { 'retry-after': '60' }, true],
    [403, { 'x-ratelimit-remaining': '41' }, false],
    [403, {}, false],
    [401, {}, false],
    [503, { 'retry-after': '60' }, false],
  ])('tells a rate limit from other refusals: %i %j (#480)', async (status, headers, limited) => {
    const fetch = () => Promise.resolve(Response.json({}, { status, headers }));
    const error: unknown = await createGitHubApi({ fetch })
      .getPullRequest(REPO, 42)
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitHubStatusError);
    expect(error).toMatchObject({ status, rateLimited: limited });
  });

  it('drops missing PRs or responses with an unrelated URL and throws on server failures', async () => {
    const api = (status: number, htmlUrl: string = url, sha: string = headSha) =>
      createGitHubApi({
        fetch: async () =>
          Response.json(
            { number: 42, state: 'open', html_url: htmlUrl, head: { sha } },
            { status },
          ),
      });
    await expect(api(404).getPullRequest(REPO, 42)).resolves.toBeNull();
    await expect(api(200, url + '0').getPullRequest(REPO, 42)).resolves.toBeNull();
    await expect(api(503).getPullRequest(REPO, 42)).rejects.toThrow(/503/);
    await expect(api(200).getPullRequest(REPO, 41)).resolves.toBeNull();
    await expect(api(200, url, 'a'.repeat(39)).getPullRequest(REPO, 42)).rejects.toThrow();
    const { doFetch, calls } = fakeFetch([]);
    const github = createGitHubApi({ fetch: doFetch });
    await expect(github.getPullRequest('octo/..', 42)).rejects.toThrow(/repo name/);
    await expect(github.listPullRequestReviews(REPO, 0)).rejects.toThrow(/request number/);
    expect(calls).toHaveLength(0);
  });

  it('reads submitted reviews from multiple pages and excludes pending drafts', async () => {
    const submittedAt = '2026-12-17T18:00:00Z';
    const submitted = {
      id: 101,
      user: { login: 'nick-agent-bus[bot]' },
      author_association: 'NONE',
      state: 'COMMENTED',
      commit_id: headSha,
      submitted_at: submittedAt,
      body: 'Review',
    };
    const { doFetch, calls } = fakeFetch([
      Array.from({ length: 100 }, (_, id) => ({ id, state: 'PENDING', submitted_at: null })),
      [{ ...submitted, id: 100, user: null, commit_id: null }, submitted],
    ]);
    const common = { authorAssociation: 'NONE', state: 'COMMENTED', submittedAt, body: 'Review' };
    await expect(
      createGitHubApi({ fetch: doFetch }).listPullRequestReviews(REPO, 42),
    ).resolves.toEqual([
      { ...common, id: 100, author: null, commitId: null },
      { ...common, id: 101, author: 'nick-agent-bus[bot]', commitId: headSha },
    ]);
    expect(calls.map(({ url }) => url)).toEqual(
      [1, 2].map(
        (page) => `${GITHUB.apiUrl}/repos/${REPO}/pulls/42/reviews?per_page=100&page=${page}`,
      ),
    );
  });
});

describe('a pull request with very many reviews (#321)', () => {
  const pages = (count: number) =>
    Array.from({ length: count }, () =>
      Array.from({ length: GITHUB.reviewsPerPage }, (_, id) => ({ id, state: 'PENDING' })),
    );
  const read = (count: number) =>
    createGitHubApi({ fetch: fakeFetch(pages(count)).doFetch }).listPullRequestReviews(REPO, 42);

  it('is an error past the limit, never a list without the newest reviews', async () => {
    await expect(read(GITHUB.maxReviewPages - 1)).resolves.toEqual([]);
    await expect(read(GITHUB.maxReviewPages)).rejects.toThrow(/too many reviews/);
  });
});

describe('getReviewMaterial (#326)', () => {
  const read = (body: string | null) => {
    const seen: string[] = [];
    const doFetch = ((url: string, init?: RequestInit) => {
      const { accept } = init?.headers as Record<string, string>;
      seen.push(url.replace(`${GITHUB.apiUrl}/repos/${REPO}`, ''));
      if (accept?.endsWith('.diff')) return Promise.resolve(new Response('diff --git a b'));
      if (url.endsWith('/issues/404')) return Promise.resolve(new Response('{}', { status: 404 }));
      return Promise.resolve(Response.json({ title: 'T', body, base: { ref: 'main' } }));
    }) as typeof fetch;
    return { seen, material: createGitHubApi({ fetch: doFetch }).getReviewMaterial(REPO, 42) };
  };

  it("reads the PR, its diff and only its own repo's linked issues", async () => {
    const { seen, material } = read(
      `Closes #7, #404 and part of https://github.com/${REPO}/issues/8. Fixes evil/repo#9. See #10.`,
    );
    const { issues, ...pr } = await material;
    expect(pr).toMatchObject({ title: 'T', baseRef: 'main', diff: 'diff --git a b' });
    expect(issues.map(({ number }) => number)).toEqual([7, 404, 8]);
    expect(issues[0]?.text).toContain('T');
    expect(issues[1]).toEqual({ number: 404 });
    expect(seen).toEqual(['/pulls/42', '/pulls/42', '/issues/7', '/issues/404', '/issues/8']);
  });

  it('accepts an empty description', async () => {
    await expect(read(null).material).resolves.toMatchObject({ body: '', issues: [] });
  });
});
