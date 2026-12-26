import { verify } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { createReviewApp } from '../../src/broker/github-app.ts';
import { APP_KEY, APP_KEYS } from './fakes.ts';

const ref = { repo: 'octo/agent-bus', prNumber: 42, headSha: 'a'.repeat(40) };
const TOKEN = 'ghs_test.installation-token';
const NOW = new Date('2026-12-21T20:00:00Z');

/** Answers the three calls in order; a missing answer is a network failure quoting the token. */
function setup(...answers: (Response | undefined)[]) {
  const calls: { url: string; init: RequestInit }[] = [];
  const doFetch = ((url: string, init: RequestInit) => {
    const answer = answers[calls.length];
    calls.push({ url, init });
    return answer ? Promise.resolve(answer) : Promise.reject(new Error(`failed ${TOKEN}`));
  }) as typeof fetch;
  const app = createReviewApp(
    { appId: 'Iv1.test', privateKey: APP_KEY },
    { fetch: doFetch, now: () => NOW },
  );
  return { app, calls };
}
const found = () => Response.json({ id: 5 });
const token = () => Response.json({ token: TOKEN }, { status: 201 });
const bearer = (init?: RequestInit) =>
  (init?.headers as Record<string, string>).authorization?.replace('Bearer ', '') ?? '';

describe('createReviewApp', () => {
  it('posts one COMMENT review with a token for that repo and permission only', async () => {
    const { app, calls } = setup(found(), token(), Response.json({ id: 7 }));
    await expect(app.postReview(ref, 'Body', () => true)).resolves.toBe(
      'https://github.com/octo/agent-bus/pull/42#pullrequestreview-7',
    );
    expect(calls.map(({ url, init }) => [init.method, new URL(url).pathname])).toEqual([
      ['GET', '/repos/octo/agent-bus/installation'],
      ['POST', '/app/installations/5/access_tokens'],
      ['POST', '/repos/octo/agent-bus/pulls/42/reviews'],
    ]);
    expect(JSON.parse(calls[1]?.init.body as string)).toEqual({
      repositories: ['agent-bus'],
      permissions: { pull_requests: 'write' },
    });
    expect(JSON.parse(calls[2]?.init.body as string)).toEqual({
      commit_id: ref.headSha,
      event: 'COMMENT',
      body: 'Body',
    });
    expect(bearer(calls[2]?.init)).toBe(TOKEN);
    expect(calls.every(({ init }) => init.redirect === 'error')).toBe(true);
  });

  it('reads its own login with the app JWT, in one GET (#337)', async () => {
    const { app, calls } = setup(Response.json({ slug: 'My-App' }));
    await expect(app.ownLogin()).resolves.toBe('my-app[bot]');
    expect(calls.map(({ url, init }) => [init.method, new URL(url).pathname])).toEqual([
      ['GET', '/app'],
    ]);
    expect(bearer(calls[0]?.init).split('.')).toHaveLength(3);
  });

  it.each([
    ['refused', new Response(TOKEN, { status: 401 }), '401'],
    ['no answer', undefined, 'no answer'],
    ['no slug', Response.json({ name: 'My App' }), '200'],
    ['not a slug', Response.json({ slug: 'my-app[bot]' }), '200'],
  ])('rejects when its login cannot be read (%s)', async (_what, answer, status) => {
    const { app } = setup(answer);
    await expect(app.ownLogin()).rejects.toMatchObject({ message: `GitHub app: ${status}` });
  });

  it('signs a short-lived JWT with the app key', async () => {
    const { app, calls } = setup(found(), token(), Response.json({ id: 7 }));
    await app.postReview(ref, 'Body', () => true);
    const [header = '', claims = '', signature = ''] = bearer(calls[0]?.init).split('.');
    const signed = Buffer.from(`${header}.${claims}`);
    expect(
      verify('RSA-SHA256', signed, APP_KEYS.publicKey, Buffer.from(signature, 'base64url')),
    ).toBe(true);
    const { iat, exp, iss } = JSON.parse(Buffer.from(claims, 'base64url').toString()) as {
      iat: number;
      exp: number;
      iss: string;
    };
    expect(iss).toBe('Iv1.test');
    expect(iat).toBe(NOW.getTime() / 1000 - 60);
    expect(exp - iat).toBeLessThanOrEqual(600);
  });

  it('sends no review once the task was taken back, even with a token in hand', async () => {
    const { app, calls } = setup(found(), token(), Response.json({ id: 7 }));
    const taken = app.postReview(ref, 'Body', () => calls.length < 2);
    await expect(taken).rejects.toMatchObject({ message: /taken back/, uncertain: false });
    expect(calls).toHaveLength(2);
  });

  it.each([
    ['not installed', [new Response(TOKEN, { status: 404 })], 'app installation: 404', false],
    ['no token', [found(), undefined], 'installation token: no answer', false],
    ['refused', [found(), token(), new Response(TOKEN, { status: 422 })], 'review: 422', false],
    ['server error', [found(), token(), new Response(TOKEN, { status: 502 })], 'review: 502', true],
    ['no answer', [found(), token(), undefined], 'review: no answer', true],
    ['unreadable answer', [found(), token(), new Response(TOKEN)], 'review: 200', true],
  ])(
    '(%s) says whether the review may be there, never what was sent',
    async (_what, answers, message, uncertain) => {
      const { app } = setup(...answers);
      await expect(app.postReview(ref, 'Body', () => true)).rejects.toMatchObject({
        message: `GitHub ${message}`,
        uncertain,
      });
    },
  );
});
