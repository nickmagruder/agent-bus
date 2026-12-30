import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { childEnv } from '../../shared/child-env.ts';
import { assertReviewRef, RULES_MAX, type ReviewRef } from '../review-tasks.ts';
import { boundedGit, GitTimeoutError } from './bounded-git.ts';
import {
  ensureRealDir,
  normPath,
  resolveDataDirPrefix,
  WORKTREE_TASK_ID_PATTERN,
  WORKTREES_DIR,
} from './worktree.ts';

/** Not a valid project name, so it can't meet an edit worker's `worktrees/<project>` folder. */
const REVIEWS_DIR = '.reviews';
const SLOT_PATTERN = /^t-[0-9a-f]{6}-[0-9a-f]{8}$/;

/** Every git call of one checkout together; leaves room for GitHub inside the router's `hookMs`. */
const CHECKOUT_TIMEOUT_MS = 75_000;
/** How long a delete is tried again, for a process that is just letting go of a file. */
const DELETE_RETRY_MS = 3_000;
const DELETE_RETRY_DELAY_MS = 200;
const GIT_MAX_BUFFER = 4 * 1024 * 1024;
/** Every path of the PR's commit, in a large repo. */
const PATHS_MAX_BUFFER = 64 * 1024 * 1024;

const HEAD_REF = 'refs/agent-bus/head';
const BASE_REF = 'refs/agent-bus/base';

const SKILL_FILE = '.github/skills/code-review/SKILL.md';
const INSTRUCTIONS_DIR = '.github/instructions';
/** What a reviewer checks a PR against, in the order the review skill reads them. */
const RULE_FILES = [
  SKILL_FILE,
  'CONTRIBUTING.md',
  'CODING_STANDARDS.md',
  'AGENTS.md',
  '.github/copilot-instructions.md',
  INSTRUCTIONS_DIR,
  'SECURITY.md',
];

/**
 * On every git call: no hook runs, wherever the user's config points
 * `core.hooksPath` (husky's relative `.husky/_` would be the PR's own files).
 */
const NO_HOOKS = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];

/**
 * With `ISOLATED_ENV`, no filter or LFS driver is defined, so a PR's
 * `.gitattributes` can't start one. A link becomes a small text file holding
 * its target, and a submodule an empty folder.
 */
const CHECKOUT_CONFIG = [
  'core.symlinks=false',
  'core.longpaths=true',
  'core.autocrlf=false',
  'core.protectNTFS=true',
  'core.protectHFS=true',
  'submodule.recurse=false',
].flatMap((setting) => ['-c', setting]);

/** Git reads neither the user's nor the machine's config. */
const ISOLATED_ENV = { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' };
/** The fetch keeps the user's config, for its credential helper, but never asks anyone. */
const FETCH_ENV = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };

/**
 * Takes the place of `.git`. Git stops at it with an error, instead of looking
 * for a repo in the PR's own files or in a folder above.
 */
const NO_REPO = 'gitdir: agent-bus-review-checkout-has-no-repo\n';

/**
 * Whether git could take some folder of this tree for a bare repo, and so run
 * what its `config` says: one with `HEAD` and either `objects` and `refs` or
 * `commondir`. Windows compares names without case.
 */
function holdsBareRepo(files: readonly string[]): boolean {
  const paths = new Set<string>();
  for (const file of files) {
    let at = file.toLowerCase();
    while (at !== '.' && !paths.has(at)) {
      paths.add(at);
      at = path.posix.dirname(at);
    }
  }
  return [...paths].some((name) => {
    if (path.posix.basename(name) !== 'head') return false;
    const has = (other: string) => paths.has(path.posix.join(path.posix.dirname(name), other));
    return has('commondir') || (has('objects') && has('refs'));
  });
}

const githubUrl = (repo: string): string => `https://github.com/${repo}.git`;

function assertBranch(name: string): void {
  // Goes into a refspec: no option, no second ref, no glob.
  if (!/^[^\s~^:?*[\\\p{Cc}]{1,255}$/u.test(name) || /^[-/]|\.\.|\/$/.test(name)) {
    throw new Error("the pull request's base branch has an unusable name");
  }
}

/**
 * Temporary checkouts for review workers (#485): exactly a PR's head commit
 * under `<dataDir>/worktrees/.reviews/`, made in a repo of its own, so the
 * allowlisted folder isn't touched. Nothing the PR holds is run.
 */
export class ReviewCheckouts {
  private readonly dataDir: string;
  private readonly remoteUrl: (repo: string) => string;
  /** This process's checkouts, which `sweep` leaves alone. */
  private readonly inUse = new Set<string>();
  /** Those that could not be deleted yet; each new checkout has them tried again. */
  private readonly leftovers = new Set<string>();
  private readonly removals = new Map<string, Promise<void>>();
  private readonly timeoutMs: number;
  private readonly rm: typeof rm;

  /** `options` is for tests. */
  constructor(
    dataDir: string,
    remoteUrl: (repo: string) => string = githubUrl,
    options: { timeoutMs?: number; rm?: typeof rm } = {},
  ) {
    this.dataDir = dataDir;
    this.remoteUrl = remoteUrl;
    this.timeoutMs = options.timeoutMs ?? CHECKOUT_TIMEOUT_MS;
    this.rm = options.rm ?? rm;
  }

  /** A new checkout's path; nothing is created yet. */
  allocate(taskId: string): string {
    if (!WORKTREE_TASK_ID_PATTERN.test(taskId)) throw new RangeError('invalid task ID');
    const slot = path.join(this.root(), `${taskId}-${randomBytes(4).toString('hex')}`);
    this.inUse.add(normPath(slot));
    return slot;
  }

  /**
   * Fills `slot` with the files of exactly `headSha` and returns the review
   * rules as they are on the base branch. On any failure removes the folder
   * and rejects with a message that is safe to record. A folder that can't be
   * removed yet stays for `remove`, the next `create` or a `sweep`.
   */
  async create(slot: string, review: ReviewRef, baseRef: string): Promise<string> {
    // Not awaited: a file held open in an old checkout must not hold up this one.
    for (const old of this.leftovers) void this.remove(old).catch(() => undefined);
    try {
      return await this.fill(slot, review, baseRef);
    } catch (error) {
      await this.remove(slot).catch(() => undefined);
      throw error;
    }
  }

  /** Whether `slot` is one of our checkouts and is still there. */
  async exists(slot: string): Promise<boolean> {
    return (await this.realRoot(false)) !== undefined && this.isSlot(slot)
      ? (await ensureRealDir(path.dirname(slot), path.basename(slot), false)) !== undefined
      : false;
  }

  /**
   * Deletes one checkout; one already gone is fine. Refuses any other path.
   * Calls for the same one at the same time share one attempt.
   */
  async remove(slot: string): Promise<void> {
    if (!this.isSlot(slot)) throw new Error('not a review checkout');
    const running = this.removals.get(slot);
    if (running) return running;
    const removal = this.removeNow(slot).finally(() => this.removals.delete(slot));
    this.removals.set(slot, removal);
    return removal;
  }

  private async removeNow(slot: string): Promise<void> {
    try {
      if (await this.realRoot(false)) await this.delete(slot);
      this.leftovers.delete(slot);
    } catch (error) {
      this.leftovers.add(slot);
      throw error;
    } finally {
      this.inUse.delete(normPath(slot));
    }
  }

  /** Deletes what a crash left, except `keep` and this process's own. Returns how many went. */
  async sweep(keep: readonly string[]): Promise<number> {
    const root = await this.realRoot(false);
    if (!root) return 0;
    const kept = new Set(keep.map(normPath));
    let removed = 0;
    let failed = 0;
    for (const name of await readdir(root)) {
      const slot = path.join(root, name);
      if (kept.has(normPath(slot)) || this.inUse.has(normPath(slot))) continue;
      try {
        await this.delete(slot);
        removed++;
      } catch {
        failed++;
      }
    }
    if (failed > 0) throw new Error(`${failed} old review checkout(s) could not be removed`);
    return removed;
  }

  private async fill(slot: string, review: ReviewRef, baseRef: string): Promise<string> {
    assertReviewRef(review);
    assertBranch(baseRef);
    if (!this.isSlot(slot)) throw new Error('not a review checkout');
    const { repo, prNumber, headSha } = review;
    const deadline = Date.now() + this.timeoutMs;
    const git = async (
      what: string,
      args: string[],
      env: Record<string, string>,
      maxOutput = GIT_MAX_BUFFER,
    ) => {
      try {
        return await boundedGit(['-C', slot, ...NO_HOOKS, ...args], {
          env: { ...childEnv(), ...env },
          deadline,
          maxOutput,
        });
      } catch (error) {
        // Only this message is recorded: git's own text is never read.
        throw new Error(
          error instanceof GitTimeoutError ? `${what} took too long` : `${what} failed`,
          { cause: error },
        );
      }
    };
    const isolated = (what: string, args: string[]) => git(what, args, ISOLATED_ENV);

    try {
      await this.realRoot(true);
      await mkdir(slot);
    } catch {
      throw new Error('the review checkout folder could not be created');
    }
    await isolated('preparing the review checkout', ['init', '-q', '--template=']);
    await git(
      'fetching the pull request',
      [
        ...['-c', 'credential.interactive=false', 'fetch', '-q', '--depth=1', '--no-tags'],
        ...['--no-recurse-submodules', '--no-write-fetch-head', '--no-auto-maintenance'],
        this.remoteUrl(repo),
        `+refs/pull/${prNumber}/head:${HEAD_REF}`,
        `+refs/heads/${baseRef}:${BASE_REF}`,
      ],
      FETCH_ENV,
    );
    const fetched = await isolated('reading the fetched commit', ['rev-parse', HEAD_REF]);
    if (fetched.trim() !== headSha) throw new Error('the pull request head changed');
    const tree = ['ls-tree', '-r', '-z', '--name-only', headSha];
    const files = await git('listing the files', tree, ISOLATED_ENV, PATHS_MAX_BUFFER);
    if (holdsBareRepo(files.split('\0'))) {
      throw new Error('the pull request holds a folder that git would take for a repo');
    }
    await isolated('checking out the pull request', [
      ...CHECKOUT_CONFIG,
      ...['checkout', '-q', '-f', '--detach', headSha],
    ]);
    const rules = await this.readRules((args) => isolated('reading the review rules', args));
    // No later git call here can act on the PR's files: there is no repo, and
    // `holdsBareRepo` let nothing through that git would take for one.
    try {
      const repo = path.join(slot, '.git');
      await this.delete(repo);
      await writeFile(repo, NO_REPO, { flag: 'wx' });
    } catch {
      throw new Error('the review checkout could not be finished');
    }
    return rules;
  }

  private async readRules(git: (args: string[]) => Promise<string>): Promise<string> {
    const listed = await git(['ls-tree', '-r', '-z', '--name-only', BASE_REF, '--', ...RULE_FILES]);
    const names = listed.split('\0').filter((name) => name !== '');
    const parts: string[] = [];
    if (!names.includes(SKILL_FILE)) parts.push(`The base branch has no ${SKILL_FILE}.`);
    for (const file of RULE_FILES) {
      const found = names.filter((name) =>
        file === INSTRUCTIONS_DIR
          ? name.startsWith(`${file}/`) && name.endsWith('.instructions.md')
          : name === file,
      );
      for (const name of found) {
        parts.push(`File ${name}:\n${await git(['cat-file', 'blob', `${BASE_REF}:${name}`])}`);
      }
    }
    const rules = parts.join('\n\n');
    if (rules.length > RULES_MAX) throw new Error('the review rules are too large for a worker');
    return rules;
  }

  private root(): string {
    const dataDir = resolveDataDirPrefix(this.dataDir, (p) => realpathSync.native(p));
    return path.join(dataDir, WORKTREES_DIR, REVIEWS_DIR);
  }

  /** The folder all checkouts are in, refusing a link at any level under the data folder. */
  private async realRoot(create: boolean): Promise<string | undefined> {
    const worktrees = path.dirname(this.root());
    const dataDir = path.dirname(worktrees);
    if (create) await mkdir(dataDir, { recursive: true });
    const parent = await ensureRealDir(dataDir, WORKTREES_DIR, create);
    return parent && ensureRealDir(parent, REVIEWS_DIR, create);
  }

  private isSlot(slot: string): boolean {
    return (
      normPath(path.dirname(slot)) === normPath(this.root()) &&
      SLOT_PATTERN.test(path.basename(slot))
    );
  }

  /**
   * `rm` unlinks a link instead of following it. Its own `maxRetries` isn't
   * used: it applies at every folder level, so one held file could take minutes.
   */
  private async delete(target: string): Promise<void> {
    const giveUpAt = Date.now() + DELETE_RETRY_MS;
    for (;;) {
      try {
        return await this.rm(target, { recursive: true, force: true });
      } catch (error) {
        if (Date.now() >= giveUpAt) throw error;
        await delay(DELETE_RETRY_DELAY_MS);
      }
    }
  }
}
