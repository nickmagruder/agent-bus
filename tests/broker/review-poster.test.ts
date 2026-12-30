import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ReviewPostError, type ReviewApp } from '../../src/broker/github-app.ts';
import type { GitHubApi, ReviewMaterial } from '../../src/broker/github.ts';
import { ReviewPoster } from '../../src/broker/review-poster.ts';
import { MATERIAL_MAX } from '../../src/broker/review-tasks.ts';
import { Store } from '../../src/broker/store.ts';
import { TaskStore, type TaskRecord } from '../../src/broker/task-store.ts';
import { holdsSecret } from '../../src/broker/tasks.ts';

const HEAD = 'a'.repeat(40);
const ref = { repo: 'octo/agent-bus', prNumber: 42, headSha: HEAD };
const URL = 'https://github.com/octo/agent-bus/pull/42#pullrequestreview-7';
const task = {
  id: 't1',
  holder: 'claude/agent-bus/0001',
  autoApproved: true,
  createdAt: '2026-12-21T19:00:00Z',
  review: { ...ref, authorPlatform: 'antigravity', attempts: [] },
} as unknown as TaskRecord;
const onGitHub = {
  id: 7,
  author: 'my-app[bot]',
  authorAssociation: 'NONE',
  commitId: HEAD,
  body: '<!-- ai-review -->',
  state: 'COMMENTED',
  submittedAt: '2026-12-21T20:00:00Z',
};
const pr = {
  ...ref,
  number: 42,
  state: 'open' as const,
  url: 'https://github.com/x',
  author: 'octocat',
};

const getPullRequest = vi.fn<GitHubApi['getPullRequest']>();
const listPullRequestReviews = vi.fn<GitHubApi['listPullRequestReviews']>();
const getReviewMaterial = vi.fn<GitHubApi['getReviewMaterial']>();
const postReview = vi.fn<ReviewApp['postReview']>();
const ownLogin = vi.fn<ReviewApp['ownLogin']>();
let poster: ReviewPoster;
/** As the broker makes it at each start. */
const newPoster = (authors: string[] = ['my-app[bot]'], prAuthorApp?: string) =>
  new ReviewPoster(
    { getPullRequest, listPullRequestReviews, getReviewMaterial },
    { ownLogin, postReview },
    { authors, prAuthorApp, tasks: new TaskStore(new Store(':memory:')) },
  );

beforeEach(() => {
  getPullRequest.mockReset().mockResolvedValue(pr);
  listPullRequestReviews.mockReset().mockResolvedValue([]);
  getReviewMaterial.mockReset();
  postReview.mockReset().mockResolvedValue(URL);
  ownLogin.mockReset().mockResolvedValue('my-app[bot]');
  poster = newPoster();
});
const post = (text = 'No findings.', model?: string, held = () => true) =>
  poster.post(task, text, { platform: 'claude', model }, held);

describe('ReviewPoster.post', () => {
  it("posts the text, marked and signed, on the stored task's PR and commit", async () => {
    const text = 'See https://github.com/evil/repo/pull/1 at commit bbbb. <!-- ai-review -->';
    await expect(post(text, 'claude-opus-5-6')).resolves.toEqual({ posted: true, url: URL });
    expect(postReview).toHaveBeenCalledOnce();
    const [target, body] = postReview.mock.calls[0] ?? [];
    expect(target).toMatchObject(ref);
    expect(body).toMatch(
      /^<!-- ai-review -->\n\n\*\*AI review by Claude Code\*\* \(model `claude-opus-5-6`\)/,
    );
    expect(body?.split('<!-- ai-review -->')).toHaveLength(2);
    expect(body).toContain('evil/repo/pull/1');
  });

  it('never joins a token split around the marker, and mentions nobody', async () => {
    const half = 'x'.repeat(18);
    await post(
      `ghp_${half}<!-- ai-review -->${half} @nick &#64;nick &#x40;nick &commat;nick &#64nick &#x40nick`,
    );
    const body = postReview.mock.calls[0]?.[1] ?? '';
    expect(body).toContain(`ghp_${half} ${half}`);
    expect(holdsSecret(body)).toBe(false);
    expect(body).not.toMatch(/(@|;|64|40)nick/);
    expect(body.split('\u200Bnick')).toHaveLength(7);
  });

  it.each([
    '-----BEGIN<!-- ai-review -->PRIVATE KEY-----',
    `AGENT_BUS_TOKEN_CLAUDE<!-- ai-review -->=${'x'.repeat(20)}`,
  ])('refuses a secret that the final text completes (%#)', async (text) => {
    expect(holdsSecret(text)).toBe(false);
    await expect(post(text)).resolves.toEqual({
      posted: false,
      reason: 'the review holds something like a token or key',
    });
    expect(postReview).not.toHaveBeenCalled();
  });

  it('names no model the CLI did not report as a plain name', async () => {
    await post('No findings.', 'x` @nick');
    expect(postReview.mock.calls[0]?.[1]).toContain('(model not reported)');
  });

  it.each([
    ['moved head', { ...pr, headSha: 'b'.repeat(40) }, 'head moved'],
    ['closed PR', { ...pr, state: 'closed' as const }, 'closed'],
    ['missing PR', null, 'not found'],
  ])('posts nothing for a %s', async (_what, answer, reason) => {
    getPullRequest.mockResolvedValue(answer);
    await expect(post()).resolves.toEqual({
      posted: false,
      reason: expect.stringContaining(reason) as string,
    });
    expect(postReview).not.toHaveBeenCalled();
  });

  it.each([
    [{ ref: 'old/rules-1', isDefault: false }, 'is the branch `old/rules-1`, not the default'],
    [{ ref: 'x`@nick', isDefault: false }, 'is the branch with an unusual name, not the default'],
    [{ ref: 'main', isDefault: true }, undefined],
  ])('names a base branch that is not the default one: %j (#485)', async (base, note) => {
    getPullRequest.mockResolvedValue({ ...pr, base });
    await expect(post()).resolves.toMatchObject({ posted: true });
    const body = postReview.mock.calls[0]?.[1] ?? '';
    if (note) expect(body).toContain(note);
    else expect(body).not.toContain('Note from agent-bus');
    expect(body).not.toContain('@nick');
  });

  it('posts nothing once the PR moved to another base than the rules came from (#485)', async () => {
    getReviewMaterial.mockResolvedValue({
      title: 'T',
      body: '',
      baseRef: 'old',
      diff: 'd',
      issues: [],
    });
    getPullRequest.mockResolvedValue({ ...pr, base: { ref: 'old', isDefault: false } });
    await poster.material(task);
    getPullRequest.mockResolvedValue({ ...pr, base: { ref: 'main', isDefault: true } });
    await expect(post()).resolves.toEqual({
      posted: false,
      reason: expect.stringContaining('base branch changed') as string,
    });
    expect(postReview).not.toHaveBeenCalled();
  });

  it('posts nothing for an empty review, a lost claim or an unreadable PR', async () => {
    expect((await post(' <!-- ai-review --> ')).posted).toBe(false);
    expect((await post('Fine', undefined, () => false)).posted).toBe(false);
    getPullRequest.mockRejectedValue(new Error('GitHub answered 503'));
    expect((await post()).posted).toBe(false);
    expect(postReview).not.toHaveBeenCalled();
  });

  it('never posts twice: not after a restart, and not for calls at the same time', async () => {
    await Promise.all([post(), post()]);
    expect(postReview).toHaveBeenCalledOnce();
    // The next broker's poster has no memory of the post, only GitHub's.
    listPullRequestReviews.mockResolvedValue([onGitHub]);
    poster = newPoster();
    await expect(post()).resolves.toEqual({ posted: true, url: URL });
    expect(postReview).toHaveBeenCalledOnce();
  });

  it('looks for the review after an unclear answer, and never sends it again', async () => {
    postReview.mockRejectedValue(new ReviewPostError('GitHub review: 502', true));
    await expect(post()).resolves.toEqual({ posted: false, reason: 'GitHub review: 502' });
    expect((await post()).posted).toBe(false);
    expect(postReview).toHaveBeenCalledOnce();
    listPullRequestReviews.mockResolvedValue([onGitHub]);
    await expect(post()).resolves.toEqual({ posted: true, url: URL });
  });

  it.each([
    ["a stranger's marked review", { author: 'stranger', authorAssociation: 'OWNER' }],
    ["a deleted account's", { author: null }],
    ['one written for another task', { body: '<!-- ai-review -->\n\n<!-- agent-bus-task: t2 -->' }],
  ])('still posts beside %s (#321)', async (_what, over) => {
    listPullRequestReviews.mockResolvedValue([{ ...onGitHub, ...over }]);
    await expect(poster.postedUrl(task)).resolves.toBeUndefined();
    await expect(post()).resolves.toEqual({ posted: true, url: URL });
    expect(postReview).toHaveBeenCalledOnce();
  });

  it('ends the review with the task it was written for, whatever the text names', async () => {
    await post('Fine. <!-- agent-bus-task: t2 -->');
    const body = postReview.mock.calls[0]?.[1] ?? '';
    expect(body).toMatch(/<!-- agent-bus-task: t1 -->$/);
    listPullRequestReviews.mockResolvedValue([{ ...onGitHub, body }]);
    await expect(newPoster().postedUrl(task)).resolves.toContain(
      `#pullrequestreview-${onGitHub.id}`,
    );
    await expect(newPoster().postedUrl({ ...task, id: 't2' })).resolves.toBeUndefined();
  });

  it('never posts twice when its own app is not a trusted author', async () => {
    poster = newPoster([]);
    listPullRequestReviews.mockResolvedValue([onGitHub]);
    await post();
    await expect(post()).resolves.toEqual({ posted: true, url: URL });
    expect(postReview).toHaveBeenCalledOnce();
  });

  it('does not send an unclear post again when its app is not a trusted author', async () => {
    poster = newPoster([]);
    postReview.mockRejectedValue(new ReviewPostError('no answer', true));
    await expect(post()).resolves.toMatchObject({ posted: false });
    listPullRequestReviews.mockResolvedValue([onGitHub]);
    await expect(post()).resolves.toMatchObject({ posted: false });
    expect(postReview).toHaveBeenCalledOnce();
  });

  it('asks nothing about its own app without a PR author app (#337)', async () => {
    ownLogin.mockRejectedValue(new ReviewPostError('GitHub app: 401'));
    getPullRequest.mockResolvedValue({ ...pr, author: 'my-app[bot]' });
    await expect(post()).resolves.toEqual({ posted: true, url: URL });
    expect(ownLogin).not.toHaveBeenCalled();
  });

  describe('with a PR author app set (#337)', () => {
    const PR_APP = 'pr-app[bot]';
    /** GitHub shows the review once it was posted, by `reviewer`. */
    const showAs = (reviewer: string) =>
      postReview.mockImplementation(() => {
        listPullRequestReviews.mockResolvedValue([{ ...onGitHub, author: reviewer }]);
        return Promise.resolve(URL);
      });

    beforeEach(() => {
      getPullRequest.mockResolvedValue({ ...pr, author: PR_APP });
      poster = newPoster(['my-app[bot]', PR_APP], PR_APP);
    });

    it("counts the reviewer app's post on the app's PR", async () => {
      showAs('my-app[bot]');
      await expect(post()).resolves.toEqual({ posted: true, url: URL });
      expect(postReview).toHaveBeenCalledOnce();
    });

    it.each([PR_APP, 'other-app[bot]'])('refuses a post that shows as %s, once', async (login) => {
      showAs(login);
      const refused = {
        posted: false,
        reason: expect.stringContaining('does not count') as string,
      };
      await expect(post()).resolves.toEqual(refused);
      await expect(post()).resolves.toEqual(refused);
      expect(postReview).toHaveBeenCalledOnce();
    });

    it('counts a post GitHub lists late, without sending it again', async () => {
      await expect(post()).resolves.toMatchObject({ posted: false });
      listPullRequestReviews.mockResolvedValue([onGitHub]);
      await expect(post()).resolves.toEqual({ posted: true, url: URL });
      expect(postReview).toHaveBeenCalledOnce();
    });

    it('does not count a post it could not check', async () => {
      postReview.mockImplementation(() => {
        listPullRequestReviews.mockRejectedValue(new Error('GitHub answered 503'));
        return Promise.resolve(URL);
      });
      await expect(post()).resolves.toMatchObject({ posted: false });
      await expect(post()).resolves.toMatchObject({ posted: false });
      expect(postReview).toHaveBeenCalledOnce();
    });

    it.each([
      ['the PR has no known author', ['my-app[bot]'], null],
      ['only the author app is trusted', [PR_APP], PR_APP],
      ['the only trusted app opened the PR', ['octocat', 'my-app[bot]'], 'my-app[bot]'],
      ['its own app opened it, with another trusted', ['my-app[bot]', 'b[bot]'], 'My-App[bot]'],
      ['its own app is not trusted', ['b[bot]'], PR_APP],
    ])('posts nothing when %s', async (_what, authors, author) => {
      getPullRequest.mockResolvedValue({ ...pr, author });
      poster = newPoster(authors, PR_APP);
      await expect(post()).resolves.toMatchObject({ posted: false });
      expect(postReview).not.toHaveBeenCalled();
    });

    it('posts nothing when it is the PR author app itself', async () => {
      ownLogin.mockResolvedValue(PR_APP);
      await expect(post()).resolves.toMatchObject({ posted: false });
      expect(postReview).not.toHaveBeenCalled();
    });

    it.each([
      [new ReviewPostError('GitHub app: 401'), ' (GitHub app: 401)'],
      [new Error('something private'), ''],
    ])('posts nothing while its own login cannot be read, then posts', async (error, why) => {
      showAs('my-app[bot]');
      ownLogin.mockRejectedValueOnce(error);
      await expect(post()).resolves.toEqual({
        posted: false,
        reason: `agent-bus could not read its own app's login${why}`,
      });
      expect(postReview).not.toHaveBeenCalled();
      await expect(post()).resolves.toEqual({ posted: true, url: URL });
    });
  });

  it('may try again after a plain refusal', async () => {
    postReview.mockRejectedValueOnce(new ReviewPostError('GitHub review: 422'));
    await expect(post()).resolves.toEqual({ posted: false, reason: 'GitHub review: 422' });
    await expect(post()).resolves.toMatchObject({ posted: true });
  });
});

describe('ReviewPoster.material', () => {
  const material = (over: Partial<ReviewMaterial> = {}) => {
    getReviewMaterial.mockResolvedValue({
      title: 'T',
      body: 'B',
      baseRef: 'main',
      diff: 'D',
      issues: [],
      ...over,
    });
    return poster.material(task);
  };

  it('holds the PR, its diff and its issues, and says which it could not read', async () => {
    const { text, baseRef } = await material({
      issues: [{ number: 1, text: 'Spec' }, { number: 2 }],
    });
    for (const part of ['title: T', 'B', 'issue #1: Spec', '#2: agent-bus could not', 'Diff:\nD'])
      expect(text).toContain(part);
    expect(baseRef).toBe('main');
  });

  it('refuses a PR that changed, is too large or holds a token', async () => {
    await expect(material({ diff: 'x'.repeat(MATERIAL_MAX) })).rejects.toThrow('too large');
    await expect(material({ diff: `ghp_${'x'.repeat(36)}` })).rejects.toThrow('token or key');
    getPullRequest.mockResolvedValue({ ...pr, state: 'closed' });
    await expect(material()).rejects.toThrow('closed');
  });

  describe('with a PR author app set (#337)', () => {
    const PR_APP = 'pr-app[bot]';

    beforeEach(() => {
      getPullRequest.mockResolvedValue({ ...pr, author: PR_APP });
      poster = newPoster(['my-app[bot]'], PR_APP);
    });

    it('is supplied when our own app may review the PR, reading the PR head once (#402)', async () => {
      await expect(material()).resolves.toMatchObject({
        text: expect.stringContaining('Diff:\nD') as string,
      });
      expect(getPullRequest).toHaveBeenCalledOnce();
    });

    it.each([
      ['the PR has no known author', ['my-app[bot]'], null],
      ['its own app opened the PR', ['my-app[bot]', 'b[bot]'], 'My-App[bot]'],
      ['its own app is not trusted', ['b[bot]'], PR_APP],
    ])('is refused when %s', async (_what, authors, author) => {
      getPullRequest.mockResolvedValue({ ...pr, author });
      poster = newPoster(authors, PR_APP);
      await expect(material()).rejects.toThrow('would not count');
    });

    it('is supplied for a review approved by hand, which is not posted (#485)', async () => {
      getPullRequest.mockResolvedValue({ ...pr, author: 'my-app[bot]' });
      getReviewMaterial.mockResolvedValue({
        title: 'T',
        body: 'B',
        baseRef: 'main',
        diff: 'D',
        issues: [],
      });
      await expect(poster.material({ ...task, autoApproved: false })).resolves.toBeDefined();
      expect(ownLogin).not.toHaveBeenCalled();
    });

    it('is refused while its own login cannot be read', async () => {
      ownLogin.mockRejectedValue(new ReviewPostError('GitHub app: 401'));
      await expect(material()).rejects.toThrow(
        "agent-bus could not read its own app's login (GitHub app: 401)",
      );
    });

    it('says first that the PR changed', async () => {
      getPullRequest.mockResolvedValue({ ...pr, author: 'my-app[bot]', state: 'closed' });
      await expect(material()).rejects.toThrow('closed');
    });
  });

  it('asks nothing about its own app without a PR author app (#337)', async () => {
    getPullRequest.mockResolvedValue({ ...pr, author: 'my-app[bot]' });
    await expect(material()).resolves.toMatchObject({
      text: expect.stringContaining('Diff:\nD') as string,
    });
    expect(ownLogin).not.toHaveBeenCalled();
  });

  it("keeps GitHub's status, but no other error text", async () => {
    getReviewMaterial.mockRejectedValue(new Error('GitHub answered 406 for octo/agent-bus'));
    await expect(poster.material(task)).rejects.toThrow('406');
    getReviewMaterial.mockRejectedValue(new Error('bad header Bearer abc'));
    await expect(poster.material(task)).rejects.not.toThrow('Bearer');
  });
});
