import type { GitHubApi } from './github.ts';
import { errorMessage, type Logger } from './log.ts';
import type { WorkItem } from './work-queue.ts';

/**
 * How long a PR that wasn't closed goes unread. Without a token GitHub allows
 * 60 reads an hour, which review lookups share.
 */
export const PR_RECHECK_MS = 10 * 60_000;

export interface ClosedPrsDeps {
  github: Pick<GitHubApi, 'getPullRequest'>;
  /** The repos the broker may read (`owner/name`): a PR anywhere else is never looked up. */
  repos: readonly string[];
  now: () => Date;
  log: Logger;
}

/** Finds the work items whose PR is merged or closed (#411). */
export class ClosedPrs {
  private readonly deps: ClosedPrsDeps;
  private readonly repos: ReadonlySet<string>;
  /** When each PR that wasn't closed was last read. */
  private readAt = new Map<string, number>();

  constructor(deps: ClosedPrsDeps) {
    this.deps = deps;
    this.repos = new Set(deps.repos.map((repo) => repo.toLowerCase()));
  }

  /** Items whose PR GitHub says is closed. One it can't read counts as open. */
  async find(items: readonly WorkItem[]): Promise<WorkItem[]> {
    const byPr = new Map<string, WorkItem[]>();
    for (const item of items) {
      if (!item.pr || !this.repos.has(item.pr.repo.toLowerCase())) continue;
      const key = `${item.pr.repo.toLowerCase()}#${item.pr.number}`;
      byPr.set(key, [...(byPr.get(key) ?? []), item]);
    }
    const now = this.deps.now().getTime();
    // Forgets PRs no item needs any more.
    this.readAt = new Map([...this.readAt].filter(([key]) => byPr.has(key)));
    const found = await Promise.all(
      [...byPr].map(async ([key, sharing]) => {
        const readAt = this.readAt.get(key);
        if (readAt !== undefined && now - readAt < PR_RECHECK_MS) return [];
        if (await this.isClosed(sharing[0]?.pr)) {
          this.readAt.delete(key);
          return sharing;
        }
        this.readAt.set(key, now);
        return [];
      }),
    );
    return found.flat();
  }

  private async isClosed(pr: WorkItem['pr'] | undefined): Promise<boolean> {
    if (!pr) return false;
    const { github, log } = this.deps;
    const data = { repo: pr.repo, pr: pr.number };
    try {
      const head = await github.getPullRequest(pr.repo, pr.number);
      if (!head) log('warn', 'a work item names a PR GitHub does not show', data);
      return head?.state === 'closed';
    } catch (error) {
      log('warn', 'could not read the PR of a work item', { ...data, error: errorMessage(error) });
      return false;
    }
  }
}
