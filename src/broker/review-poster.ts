import { PLATFORM_STYLE, type WorkerPlatform } from '../shared/platform.ts';
import { ReviewPostError, reviewUrl, type ReviewApp } from './github-app.ts';
import type { GitHubApi, PullRequestHead } from './github.ts';
import {
  countingReviewersForOpener,
  findPostedReview,
  REVIEW_MARKER,
  taskMarker,
  type PostedReviewSource,
} from './review-router.ts';
import { MATERIAL_MAX, type ReviewRef } from './review-tasks.ts';
import type { TaskRecord } from './task-store.ts';
import { holdsSecret, type ReviewPosting } from './tasks.ts';

/** Who wrote the review; `model` as its CLI reported it. */
interface ReviewWriter {
  platform: WorkerPlatform;
  model: string | undefined;
}

type PosterGitHub = Pick<
  GitHubApi,
  'getPullRequest' | 'listPullRequestReviews' | 'getReviewMaterial'
>;

/** A model name as a CLI reports it; anything else isn't repeated on GitHub. */
const MODEL_ID = /^[\w.:[\]-]{1,80}$/;

/**
 * An `@`, typed or as an HTML entity, which GitHub would turn into a mention.
 * In raw HTML the numeric forms work without their semicolon.
 */
const AT_SIGN = /@|&#0*64(?!\d);?|&#x0*40(?![\da-f]);?|&commat;/gi;

/**
 * The worker's text, safe to post. A space takes the marker's place, since
 * dropping it could join a token split around it, after the secret check.
 * A zero-width space after each `@` keeps the review from notifying anyone.
 */
function reviewText(text: string): string {
  return text.replaceAll(REVIEW_MARKER, ' ').replace(AT_SIGN, '@\u200B').trim();
}

/** A branch name that shows on GitHub as itself; another isn't repeated there. */
const PLAIN_BRANCH = /^[\w./-]{1,100}$/;

/**
 * Says so when the review rules came from a branch other than the default one:
 * whoever opens a PR picks its base, and an old branch can hold weaker rules.
 */
function baseNote(base: PullRequestHead['base']): string[] {
  if (!base || base.isDefault) return [];
  const name = PLAIN_BRANCH.test(base.ref) ? `\`${base.ref}\`` : 'with an unusual name';
  return [
    `**Note from agent-bus:** this pull request's base is the branch ${name}, not the default branch. The review rules come from the base branch, so they may differ from the default branch's.`,
  ];
}

function refOf(task: TaskRecord): ReviewRef {
  if (!task.review) throw new Error('not a review task');
  return task.review;
}

/**
 * Posts a headless worker's review for it (#326). The repo, PR and commit come
 * from the stored task, never from the worker's text, which only becomes the
 * review's body.
 */
export class ReviewPoster {
  private readonly github: PosterGitHub;
  private readonly app: ReviewApp;
  private readonly source: PostedReviewSource;
  /** Posts under way, so a repeated call joins the first instead of posting again. */
  private readonly posting = new Map<string, Promise<ReviewPosting>>();
  /** Workers whose post may have reached GitHub unseen: never sent a second time. */
  private readonly uncertain = new Set<string>();
  /** Reviews already posted, so none is sent again even if the app isn't a trusted author. */
  private readonly done = new Map<string, string>();

  /** The base branch each task's review rules came from, as far as this process knows. */
  private readonly baseRefs = new Map<string, string>();

  /** `trust`: whose reviews count as posted. */
  constructor(github: PosterGitHub, app: ReviewApp, trust: Omit<PostedReviewSource, 'github'>) {
    this.github = github;
    this.app = app;
    this.source = { github, ...trust };
  }

  /** The link of the review that counts for this task, if it is on GitHub. */
  async postedUrl(task: TaskRecord): Promise<string | undefined> {
    const found = await findPostedReview(task, this.source);
    return found && reviewUrl(refOf(task), found.id);
  }

  /**
   * The PR as text for the worker, which can't fetch it: a read-only worker's
   * `gh` and web calls are refused. Rejects, with a
   * message safe to log, when the PR moved on or doesn't fit, or when a review
   * of it by our own app wouldn't count: no worker is started for it (#337).
   * One Nick approved by hand isn't posted, so that last check is left out.
   */
  async material(task: TaskRecord): Promise<{ text: string; baseRef: string }> {
    const ref = refOf(task);
    const read = async () => {
      const pr = await this.github.getReviewMaterial(ref.repo, ref.prNumber);
      // Read the PR head once after the diff, so a push in between shows,
      // alongside our own app's login to stay within `hookMs` (#402).
      const [head, own] = await Promise.all([
        this.github.getPullRequest(ref.repo, ref.prNumber),
        this.checksOpener && task.autoApproved ? this.readOwnLogin() : undefined,
      ]);
      const refused =
        this.headChanged(ref, head) ?? (own ? this.openerRefusal(head, own) : undefined);
      return { pr, refused };
    };
    const { pr, refused } = await read().catch((error: unknown) => {
      // A status is safe to record; a fetch error can quote a header.
      const message = error instanceof Error ? error.message : '';
      const known = message.startsWith('GitHub answered ');
      throw new Error(known ? message : 'GitHub could not supply the pull request');
    });
    if (refused) throw new Error(refused);
    const text = [
      `Pull request title: ${pr.title}`,
      `Pull request description:\n${pr.body || '(empty)'}`,
      ...pr.issues.map((issue) =>
        issue.text === undefined
          ? `Linked issue #${issue.number}: agent-bus could not read it. Say so in the review.`
          : `Linked issue #${issue.number}: ${issue.text}`,
      ),
      `Diff:\n${pr.diff}`,
    ].join('\n\n');
    if (text.length > MATERIAL_MAX) throw new Error('the pull request is too large for a worker');
    if (holdsSecret(text)) throw new Error('the pull request holds something like a token or key');
    this.baseRefs.set(task.id, pr.baseRef);
    return { text, baseRef: pr.baseRef };
  }

  /** `held`: whether the worker still has the task, asked again right before the review is sent. */
  post(
    task: TaskRecord,
    text: string,
    writer: ReviewWriter,
    held: () => boolean,
  ): Promise<ReviewPosting> {
    const key = `${task.id} ${task.holder ?? ''}`;
    const running = this.posting.get(key);
    if (running) return running;
    const started = this.postOnce(key, task, text, writer, held).finally(() =>
      this.posting.delete(key),
    );
    this.posting.set(key, started);
    return started;
  }

  private async postOnce(
    key: string,
    task: TaskRecord,
    text: string,
    writer: ReviewWriter,
    held: () => boolean,
  ): Promise<ReviewPosting> {
    const earlier = this.done.get(key);
    if (earlier !== undefined) return this.counted(task, earlier);
    const ref = refOf(task);
    const no = (reason: string): ReviewPosting => ({ posted: false, reason });
    const review = reviewText(text);
    if (!review) return no('the review is empty');
    const model = MODEL_ID.test(writer.model ?? '')
      ? `model \`${writer.model}\``
      : 'model not reported';
    const bodyWith = (notes: string[]) =>
      [
        REVIEW_MARKER,
        `**AI review by ${PLATFORM_STYLE[writer.platform].label}** (${model}) of commit ${ref.headSha}, posted by agent-bus.`,
        ...notes,
        review,
        taskMarker(task.id),
      ].join('\n\n');
    let body = bodyWith([]);
    // Again on the final text: what reviewText put in may complete a pattern.
    if (holdsSecret(body)) return no('the review holds something like a token or key');
    try {
      const found = await findPostedReview(task, this.source);
      if (found) return { posted: true, url: reviewUrl(ref, found.id) };
      if (this.uncertain.has(key)) return no('an earlier post may still show up on GitHub');
      const head = await this.github.getPullRequest(ref.repo, ref.prNumber);
      const changed = this.headChanged(ref, head);
      if (changed) return no(changed);
      const rulesFrom = this.baseRefs.get(task.id);
      if (head?.base && rulesFrom !== undefined && head.base.ref !== rulesFrom) {
        return no(
          "the pull request's base branch changed, and the review rules came from the old one",
        );
      }
      body = bodyWith(baseNote(head?.base));
      if (holdsSecret(body)) return no('the review holds something like a token or key');
      if (this.checksOpener) {
        const wontCount = this.openerRefusal(head, await this.readOwnLogin());
        if (wontCount) return no(wontCount);
      }
      if (!held()) return no('the review was taken back');
    } catch {
      return no('GitHub could not be asked about the pull request');
    }
    try {
      const url = await this.app.postReview(ref, body, held);
      this.done.set(key, url);
      return await this.counted(task, url);
    } catch (error) {
      const reason = error instanceof ReviewPostError ? error.message : 'the post failed';
      if (error instanceof ReviewPostError && !error.uncertain) return no(reason);
      this.uncertain.add(key);
      const found = await findPostedReview(task, this.source).catch(() => undefined);
      return found ? { posted: true, url: reviewUrl(ref, found.id) } : no(reason);
    }
  }

  private get checksOpener(): boolean {
    return this.source.prAuthorApp !== undefined;
  }

  private async readOwnLogin(): Promise<
    { ok: true; login: string } | { ok: false; reason: string }
  > {
    try {
      return { ok: true, login: await this.app.ownLogin() };
    } catch (error) {
      const why = error instanceof ReviewPostError ? ` (${error.message})` : '';
      return { ok: false, reason: `agent-bus could not read its own app's login${why}` };
    }
  }

  /**
   * Why a review by our own app wouldn't count, if it wouldn't (#337): it opened
   * the PR, opens agents' PRs or isn't trusted. An unreadable login is a reason too.
   */
  private openerRefusal(
    head: PullRequestHead | null,
    own: { ok: true; login: string } | { ok: false; reason: string },
  ): string | undefined {
    if (!own.ok) return own.reason;
    const allowed = countingReviewersForOpener(
      head?.author,
      this.source.authors,
      this.source.prAuthorApp,
    );
    if (allowed.includes(own.login)) return undefined;
    return "a review by agent-bus's own app would not count, given who opened the pull request and whose reviews are trusted";
  }

  /**
   * Whether a review that was sent counts. With a PR author app set, only
   * GitHub's list settles that (#337). It isn't sent again either way.
   */
  private async counted(task: TaskRecord, url: string): Promise<ReviewPosting> {
    if (!this.checksOpener) return { posted: true, url };
    const found = await findPostedReview(task, this.source).catch(() => undefined);
    if (found) return { posted: true, url: reviewUrl(refOf(task), found.id) };
    return {
      posted: false,
      reason:
        'the review was sent and will not be sent again, but it does not count or GitHub does not list it yet',
    };
  }

  /** Why the PR no longer matches the task, if it doesn't. */
  private headChanged(ref: ReviewRef, pr: PullRequestHead | null): string | undefined {
    if (!pr) return 'the pull request was not found';
    if (pr.state !== 'open') return 'the pull request is closed';
    if (pr.headSha !== ref.headSha) return "the pull request's head moved to another commit";
    return undefined;
  }
}
