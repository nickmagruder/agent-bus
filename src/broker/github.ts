import { z } from 'zod';
import { REPO_PATTERN } from '../shared/config.ts';

/** A pull request merged into its repo's default branch. */
export interface MergedPr {
  repo: string;
  number: number;
  title: string;
  url: string;
  author: string;
  /** The coding agent that opened it, when the PR says so (see agentOf). */
  agent: string | undefined;
  mergedAt: string;
}

/** One repo's merged PRs, and what the client couldn't show. */
export interface MergedPrs {
  prs: MergedPr[];
  /** The page limit was reached before the window's start: older PRs are missing. */
  truncated: boolean;
  /** PRs left out because their link wasn't the repo's own PR URL. */
  dropped: number;
}

export interface PullRequestHead {
  repo: string;
  number: number;
  state: 'open' | 'closed';
  /** Set when it was closed by a merge. */
  merged?: true;
  /** When it was closed or merged. */
  closedAt?: string;
  headSha: string;
  url: string;
  /** Who opened it (an app's login ends in `[bot]`); null when GitHub names nobody. */
  author: string | null;
  /** The branch it merges into, and whether that is the repo's default branch. */
  base?: { ref: string; isDefault: boolean };
}

export interface PullRequestReviewSummary {
  id: number;
  /** The reviewer's login (an app's ends in `[bot]`); null when the account is gone. */
  author: string | null;
  /** The reviewer's tie to the repo, e.g. `OWNER`. Never enough to trust a review (#321). */
  authorAssociation: string;
  /** GitHub returns null when the original reviewed commit no longer exists. */
  commitId: string | null;
  body: string;
  state: string;
  submittedAt: string;
}

/** GitHub answered with an error status, unlike a call that never got an answer. */
export class GitHubStatusError extends Error {
  readonly status: number;
  /** GitHub refused the call for its rate limit, so an immediate retry is refused too. */
  readonly rateLimited: boolean;

  constructor(message: string, status: number, rateLimited: boolean) {
    super(message);
    this.name = 'GitHubStatusError';
    this.status = status;
    this.rateLimited = rateLimited;
  }
}

/**
 * GitHub uses 429 or 403 for its limits; the headers tell such a 403 from a
 * denied one. A secondary limit may send neither header, so it reads as denied.
 */
function isRateLimited({ status, headers }: Response): boolean {
  if (status === 429) return true;
  return (
    status === 403 && (headers.get('x-ratelimit-remaining') === '0' || headers.has('retry-after'))
  );
}

/** The shape of `X-Accepted-GitHub-Permissions`: only such text is repeated in an error. */
const ACCEPTED_PERMISSIONS =
  /^[a-z_]{1,40}=(?:read|write|admin)(?:[;,] ?[a-z_]{1,40}=(?:read|write|admin)){0,5}$/;

/** Read-only GitHub access for digests and typed reviews. */
export interface GitHubApi {
  mergedPullRequests(repo: string, since: Date): Promise<MergedPrs>;
  getPullRequest(repo: string, number: number): Promise<PullRequestHead | null>;
  listPullRequestReviews(repo: string, number: number): Promise<PullRequestReviewSummary[]>;
  getReviewMaterial(repo: string, number: number): Promise<ReviewMaterial>;
}

/** What a reviewer reads of a PR (#326): other people's text, all of it untrusted. */
export interface ReviewMaterial {
  title: string;
  body: string;
  /** The branch it merges into. */
  baseRef: string;
  diff: string;
  /** The issues its description links; no `text` for one that couldn't be read. */
  issues: { number: number; text?: string }[];
}

export const GITHUB = {
  apiUrl: 'https://api.github.com',
  timeoutMs: 10_000,
  perPage: 50,
  reviewsPerPage: 100,
  /** Pages of recently updated closed PRs to scan; plenty for one day. */
  maxPages: 3,
  /** Pages of one PR's reviews to read. If all are full, the newest may be unseen: an error. */
  maxReviewPages: 10,
  /** Linked issues read for one review; any more are listed as unread. */
  maxIssues: 10,
  headers: {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    'user-agent': 'agent-bus',
  },
} as const;

const pullSchema = z.object({
  number: z.number().int(),
  title: z.string(),
  html_url: z.string(),
  merged_at: z.string().nullable(),
  updated_at: z.string(),
  body: z.string().nullable().optional(),
  user: z.object({ login: z.string() }).nullable(),
  base: z.object({
    ref: z.string(),
    repo: z.object({ default_branch: z.string() }).nullable(),
  }),
});

type Pull = z.infer<typeof pullSchema>;

const fullSha = z.string().regex(/^[a-f0-9]{40}$/);
const pullHeadSchema = z.object({
  number: z.number().int().positive(),
  state: z.enum(['open', 'closed']),
  merged_at: z.string().nullish(),
  closed_at: z.string().nullish(),
  head: z.object({ sha: fullSha }),
  html_url: z.string(),
  user: z.object({ login: z.string() }).nullish(),
  base: z
    .object({ ref: z.string(), repo: z.object({ default_branch: z.string() }).nullish() })
    .optional(),
});
const titledSchema = z.object({ title: z.string(), body: z.string().nullable() });
const pullTextSchema = titledSchema.extend({ base: z.object({ ref: z.string() }) });
const submittedReviewSchema = z.object({
  id: z.number().int().positive(),
  user: z.object({ login: z.string() }).nullish(),
  author_association: z.string(),
  commit_id: fullSha.nullable(),
  body: z.string().nullable(),
  state: z.enum(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED']),
  submitted_at: z.iso.datetime({ offset: true }),
});
const reviewPageSchema = z.array(z.object({ state: z.string() }).passthrough());

function checkRepo(repo: string): void {
  if (!REPO_PATTERN.test(repo)) throw new Error(`not a GitHub repo name: ${repo}`);
}

export function pullEndpoint(repo: string, number: number): string {
  checkRepo(repo);
  if (!Number.isSafeInteger(number) || number < 1) throw new Error('invalid pull request number');
  return `/pulls/${number}`;
}

/** The repo's own issues that a PR's description says it closes or is part of. */
function linkedIssues(body: string, repo: string): number[] {
  const name = repo.toLowerCase();
  const text = body
    .toLowerCase()
    .replaceAll(`https://github.com/${name}/issues/`, '#')
    .replaceAll(`${name}#`, '#');
  const lists = text.matchAll(
    /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?|part of|refs?)[\s:]+((?:#\d{1,9}(?:\s*(?:,|and\b)\s*)?)+)/g,
  );
  const numbers = [...lists].flatMap(([, list = '']) => list.match(/\d+/g) ?? []);
  return [...new Set(numbers.map(Number))];
}

/**
 * The coding agent behind a PR, from markers the agents themselves add:
 * Claude Code's "Generated with [Claude Code]" footer, the Codex cloud task
 * link, or the Copilot coding agent's own GitHub account. A PR that only
 * mentions Codex or Copilot in its text isn't attributed to them.
 */
export function agentOf(
  body: string | null | undefined,
  author: string | undefined,
): string | undefined {
  if (author && /^copilot(-swe-agent\[bot\])?$/i.test(author)) return 'Copilot';
  if (!body) return undefined;
  if (/generated with \[claude code\]/i.test(body)) return 'Claude Code';
  if (linksIn(body).some(isCodexTaskLink)) return 'Codex';
  return undefined;
}

/** The http(s) links in a text, parsed; anything that isn't a valid URL is skipped. */
function linksIn(text: string): URL[] {
  const links: URL[] = [];
  for (const [candidate] of text.matchAll(/https?:\/\/[^\s)<>\]"']+/gi)) {
    try {
      links.push(new URL(candidate));
    } catch {
      // not a URL after all
    }
  }
  return links;
}

/** A Codex cloud task link: exactly chatgpt.com, under /codex/tasks/. */
function isCodexTaskLink(link: URL): boolean {
  return (
    link.protocol === 'https:' &&
    link.host === 'chatgpt.com' &&
    link.pathname.startsWith('/codex/tasks/')
  );
}

/**
 * Whether `url` is exactly this repo's page for PR `number`. GitHub answers
 * with the repo's canonical case, and owner/name are case-insensitive.
 */
export function isOwnPrUrl(url: string, repo: string, number: number): boolean {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return (
    parsed.protocol === 'https:' &&
    parsed.host === 'github.com' &&
    parsed.username === '' &&
    parsed.password === '' &&
    parsed.search === '' &&
    parsed.hash === '' &&
    parsed.pathname.toLowerCase() === `/${repo.toLowerCase()}/pull/${number}`
  );
}

/** Whole seconds: GitHub's timestamps have no milliseconds. */
function toSecond(date: Date): number {
  return Math.floor(date.getTime() / 1000) * 1000;
}

/**
 * GitHub's REST API over `fetch`. With a token (a fine-grained, read-only
 * one is enough) it can read private repos; without one it reads public
 * repos within GitHub's anonymous rate limit, which one digest a day fits.
 */
export function createGitHubApi(
  options: { token?: string | undefined; fetch?: typeof fetch; timeoutMs?: number } = {},
): GitHubApi {
  const doFetch = options.fetch ?? fetch;
  const headers: Record<string, string> = { ...GITHUB.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;

  const request = (
    repo: string,
    endpoint: string,
    redirect?: RequestInit['redirect'],
    accept?: string,
  ) =>
    doFetch(`${GITHUB.apiUrl}/repos/${repo}${endpoint}`, {
      headers: accept === undefined ? headers : { ...headers, accept },
      signal: AbortSignal.timeout(options.timeoutMs ?? GITHUB.timeoutMs),
      ...(redirect !== undefined && { redirect }),
    });

  const requireOk = (response: Response, repo: string): void => {
    if (!response.ok) {
      throw new GitHubStatusError(
        `GitHub answered ${response.status} for ${repo}${statusHint(response)}`,
        response.status,
        isRateLimited(response),
      );
    }
  };

  const fetchPage = async (repo: string, page: number): Promise<Pull[]> => {
    const endpoint =
      '/pulls?state=closed&sort=updated&direction=desc' +
      `&per_page=${GITHUB.perPage}&page=${page}`;
    const response = await request(repo, endpoint);
    requireOk(response, repo);
    return z.array(pullSchema).parse(await response.json());
  };

  const statusHint = (response: Response): string => {
    const { status, headers: answered } = response;
    // GitHub hides private repos from anonymous callers behind a 404.
    if (status === 404 && !options.token) return ' (private repo? set AGENT_BUS_GITHUB_TOKEN)';
    const accepted = answered.get('x-accepted-github-permissions') ?? '';
    const denied = status === 403 && !isRateLimited(response);
    if (denied && options.token && ACCEPTED_PERMISSIONS.test(accepted)) {
      return ` (the token may lack access: GitHub accepts ${accepted} for this call; or a secondary rate limit)`;
    }
    if (status === 403 || status === 429) return ' (rate limited? try again later)';
    return '';
  };

  return {
    async mergedPullRequests(repo, since) {
      checkRepo(repo);
      const from = toSecond(since);
      const merged = new Map<number, MergedPr>();
      let dropped = 0;
      let truncated = false;
      for (let page = 1; page <= GITHUB.maxPages; page++) {
        const pulls = await fetchPage(repo, page);
        for (const pull of pulls) {
          if (!pull.merged_at || Date.parse(pull.merged_at) < from) continue;
          // Only what landed on the default branch (main), as the digest promises.
          if (pull.base.repo && pull.base.ref !== pull.base.repo.default_branch) continue;
          // Links in the digest only ever point at this repo's own PRs.
          if (!isOwnPrUrl(pull.html_url, repo, pull.number)) {
            dropped++;
            continue;
          }
          // A PR updated between page requests can appear on two pages.
          merged.set(pull.number, {
            repo,
            number: pull.number,
            title: pull.title,
            url: pull.html_url,
            author: pull.user?.login ?? 'unknown',
            agent: agentOf(pull.body, pull.user?.login),
            mergedAt: pull.merged_at,
          });
        }
        // Sorted by last update, and a PR merged in the window was updated in
        // it too: once a page reaches back past `since`, nothing is left.
        const oldest = pulls.at(-1);
        const reachedStart = !oldest || Date.parse(oldest.updated_at) < from;
        if (pulls.length < GITHUB.perPage || reachedStart) break;
        if (page === GITHUB.maxPages) truncated = true;
      }
      const prs = [...merged.values()].sort((a, b) => a.mergedAt.localeCompare(b.mergedAt));
      return { prs, truncated, dropped };
    },

    async getPullRequest(repo, number) {
      const response = await request(repo, pullEndpoint(repo, number), 'error');
      if (response.status === 404) return null;
      requireOk(response, repo);
      const pull = pullHeadSchema.parse(await response.json());
      if (pull.number !== number || !isOwnPrUrl(pull.html_url, repo, number)) return null;
      return {
        repo,
        number,
        state: pull.state,
        ...(pull.merged_at && { merged: true }),
        ...(pull.closed_at && { closedAt: pull.closed_at }),
        headSha: pull.head.sha,
        url: pull.html_url,
        author: pull.user?.login ?? null,
        ...(pull.base && {
          base: {
            ref: pull.base.ref,
            isDefault: pull.base.ref === pull.base.repo?.default_branch,
          },
        }),
      };
    },

    async listPullRequestReviews(repo, number) {
      const endpoint = pullEndpoint(repo, number);
      const reviews = new Map<number, PullRequestReviewSummary>();
      for (let page = 1; ; page++) {
        // Oldest first, so stopping here could hide the review looked for (#321).
        if (page > GITHUB.maxReviewPages) throw new Error(`too many reviews on ${repo}#${number}`);
        const query = `per_page=${GITHUB.reviewsPerPage}&page=${page}`;
        const response = await request(repo, `${endpoint}/reviews?${query}`, 'error');
        requireOk(response, repo);
        const entries = reviewPageSchema.parse(await response.json());
        for (const entry of entries) {
          if (entry.state === 'PENDING') continue;
          const review = submittedReviewSchema.parse(entry);
          reviews.set(review.id, {
            id: review.id,
            author: review.user?.login ?? null,
            authorAssociation: review.author_association,
            commitId: review.commit_id,
            body: review.body ?? '',
            state: review.state,
            submittedAt: review.submitted_at,
          });
        }
        if (entries.length < GITHUB.reviewsPerPage) break;
      }
      return [...reviews.values()];
    },

    async getReviewMaterial(repo, number) {
      const endpoint = pullEndpoint(repo, number);
      const pull = await request(repo, endpoint, 'error');
      requireOk(pull, repo);
      const { title, body, base } = pullTextSchema.parse(await pull.json());
      const diff = await request(repo, endpoint, 'error', 'application/vnd.github.diff');
      requireOk(diff, repo);
      const issues = linkedIssues(body ?? '', repo).map(async (issue, index) => {
        if (index >= GITHUB.maxIssues) return { number: issue };
        try {
          const response = await request(repo, `/issues/${issue}`, 'error');
          requireOk(response, repo);
          const read = titledSchema.parse(await response.json());
          return { number: issue, text: `${read.title}\n\n${read.body ?? ''}` };
        } catch {
          return { number: issue };
        }
      });
      return {
        title,
        body: body ?? '',
        baseRef: base.ref,
        diff: await diff.text(),
        issues: await Promise.all(issues),
      };
    },
  };
}
