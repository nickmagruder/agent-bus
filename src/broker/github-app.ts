import { createPrivateKey, sign, type KeyObject } from 'node:crypto';
import { z } from 'zod';
import type { GitHubAppConfig } from '../shared/config.ts';
import { GITHUB, pullEndpoint } from './github.ts';
import type { ReviewRef } from './review-tasks.ts';

/**
 * The one GitHub write agent-bus makes (#326): a `COMMENT` review, through
 * Nick's GitHub App. The app's permission would allow more (closing a PR,
 * dismissing a review), so nothing here takes a method, path or event from a
 * caller.
 */
export interface ReviewApp {
  /** The app's own login, `<slug>[bot]` in lower case, asked of GitHub each time (#337). */
  ownLogin(): Promise<string>;
  /**
   * Posts `body` on the ref's own PR and commit; resolves to the review's URL.
   * `held` is asked last, right before the review is sent.
   */
  postReview(ref: ReviewRef, body: string, held: () => boolean): Promise<string>;
}

/** Why a review wasn't posted. Holds a step and a status, never a response, key or token. */
export class ReviewPostError extends Error {
  /** GitHub may have the review anyway: the request was sent, its outcome never read. */
  readonly uncertain: boolean;

  constructor(message: string, uncertain = false) {
    super(message);
    this.name = 'ReviewPostError';
    this.uncertain = uncertain;
  }
}

export function reviewUrl(ref: Pick<ReviewRef, 'repo' | 'prNumber'>, reviewId: number): string {
  return `https://github.com/${ref.repo}/pull/${ref.prNumber}#pullrequestreview-${reviewId}`;
}

const idSchema = z.object({ id: z.number().int().positive() });
/** Only what GitHub allows in a slug, so the login made from it can be compared. */
const appSchema = z.object({ slug: z.string().regex(/^[\w-]+$/) });
/** No fixed length or alphabet: GitHub is changing the token's format. */
const tokenSchema = z.object({ token: z.string().regex(/^[\x21-\x7e]+$/) });

const base64Url = (value: object): string =>
  Buffer.from(JSON.stringify(value)).toString('base64url');

/** GitHub's app JWT: RS256, dated a minute back for clock drift, valid under its 10 minutes. */
function appJwt(appId: string, key: KeyObject, now: Date): string {
  const seconds = Math.floor(now.getTime() / 1000);
  const claims = { iat: seconds - 60, exp: seconds + 8 * 60, iss: appId };
  const unsigned = `${base64Url({ alg: 'RS256', typ: 'JWT' })}.${base64Url(claims)}`;
  return `${unsigned}.${sign('RSA-SHA256', Buffer.from(unsigned), key).toString('base64url')}`;
}

/**
 * Each post gets its own installation token, for that one repo and
 * `pull_requests: write` only, held in memory for the one call.
 */
export function createReviewApp(
  config: GitHubAppConfig,
  options: { fetch?: typeof fetch; now?: () => Date; timeoutMs?: number } = {},
): ReviewApp {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const key = createPrivateKey(Buffer.from(config.privateKey, 'base64'));

  const call = async <T>(
    step: string,
    path: string,
    bearer: string,
    schema: z.ZodType<T>,
    body?: object,
  ): Promise<T> => {
    let status: number | undefined;
    try {
      const response = await doFetch(`${GITHUB.apiUrl}${path}`, {
        method: body ? 'POST' : 'GET',
        headers: { ...GITHUB.headers, authorization: `Bearer ${bearer}` },
        redirect: 'error',
        signal: AbortSignal.timeout(options.timeoutMs ?? GITHUB.timeoutMs),
        ...(body && { body: JSON.stringify(body) }),
      });
      status = response.status;
      if (response.ok) return schema.parse(await response.json());
    } catch {
      // Dropped on purpose: a fetch or parse error can quote what was sent or read.
    }
    const refused = status !== undefined && status >= 400 && status < 500;
    throw new ReviewPostError(`GitHub ${step}: ${status ?? 'no answer'}`, !refused);
  };

  return {
    async ownLogin() {
      const { slug } = await call('app', '/app', appJwt(config.appId, key, now()), appSchema);
      return `${slug.toLowerCase()}[bot]`;
    },
    async postReview(ref, body, held) {
      const pull = pullEndpoint(ref.repo, ref.prNumber);
      const jwt = appJwt(config.appId, key, now());
      let token: string;
      try {
        const installation = await call(
          'app installation',
          `/repos/${ref.repo}/installation`,
          jwt,
          idSchema,
        );
        ({ token } = await call(
          'installation token',
          `/app/installations/${installation.id}/access_tokens`,
          jwt,
          tokenSchema,
          { repositories: [ref.repo.split('/')[1]], permissions: { pull_requests: 'write' } },
        ));
      } catch (error) {
        // Nothing has been posted yet, whatever went wrong.
        throw new ReviewPostError(error instanceof Error ? error.message : 'GitHub App failed');
      }
      // Those two calls take time, and the task may have been taken back since.
      if (!held()) throw new ReviewPostError('the review was taken back');
      const review = await call('review', `/repos/${ref.repo}${pull}/reviews`, token, idSchema, {
        commit_id: ref.headSha,
        event: 'COMMENT',
        body,
      });
      return reviewUrl(ref, review.id);
    },
  };
}
