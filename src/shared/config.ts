import { createPrivateKey } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { type Platform } from './platform.ts';
import { isAbsoluteRepoPath } from './repo-root.ts';
import { NO_PROJECT, PROJECT_PATTERN } from './session-id.ts';

export const DEFAULT_PORT = 47823;

/** Copilot Pro's monthly AI credits, the `AGENT_BUS_COPILOT_CREDITS` default (#121). */
export const COPILOT_PRO_CREDITS = 1500;

/**
 * `AGENT_BUS_HOLD_SECONDS` bounds: for live checks that a client's progress
 * handling keeps a call alive past its own timeout (Codex 300 s, Copilot
 * 180 s), not for everyday use.
 */
export const HOLD_SECONDS_RANGE = { min: 30, max: 900 } as const;

/**
 * A GitHub repo as `owner/name`: owners are letters, digits and inner
 * hyphens; names are letters, digits, `.`, `_`, `-`, but never `.` or `..`.
 */
export const REPO_PATTERN =
  /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?\/(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/;

/** A comma-separated `owner/name` list with errors specific to its setting. */
const repoList = (envName: string) =>
  z
    .string()
    .optional()
    .transform((value) =>
      (value ?? '')
        .split(',')
        .map((repo) => repo.trim())
        .filter((repo) => repo.length > 0),
    )
    .refine(
      (repos) => repos.every((repo) => REPO_PATTERN.test(repo)),
      `${envName} must be comma-separated owner/name repos`,
    );

/** A GitHub login; an app's ends in `[bot]`. */
const LOGIN_PATTERN = /^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?(?:\[bot\])?$/;

/**
 * `AGENT_BUS_REVIEW_AUTHORS` (#321): comma-separated GitHub logins whose
 * reviews may complete a review task, lowercased since logins ignore case.
 */
const reviewAuthorList = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((login) => login.trim().toLowerCase())
      .filter((login) => login.length > 0),
  )
  .refine(
    (logins) => logins.every((login) => LOGIN_PATTERN.test(login)),
    'AGENT_BUS_REVIEW_AUTHORS must be comma-separated GitHub logins',
  );

/**
 * `AGENT_BUS_PR_AUTHOR_APP` (#337): the login of the GitHub App that opens
 * agents' PRs. Set but empty is an error, or a slip would turn the check off.
 */
const prAuthorAppLogin = z
  .string()
  .transform((value) => value.trim().toLowerCase())
  .refine(
    (login) => LOGIN_PATTERN.test(login) && login.endsWith('[bot]'),
    "AGENT_BUS_PR_AUTHOR_APP must be one GitHub App's login, <app name>[bot]",
  )
  .optional();

/**
 * `AGENT_BUS_LEASE_REPOS` (#31): comma-separated project names (the repo
 * folder name sessions report) whose repos are leased to one session at a time.
 */
const leaseRepoList = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((repo) => repo.trim())
      .filter((repo) => repo.length > 0),
  )
  .refine(
    // As sessions report them (projectSlug): lowercase letters, digits and
    // hyphens, so a name that could never match fails at startup.
    (repos) => repos.every((repo) => PROJECT_PATTERN.test(repo) && repo !== NO_PROJECT),
    'AGENT_BUS_LEASE_REPOS must be comma-separated project names as sessions report them ' +
      '(lowercase letters, digits and hyphens, e.g. code-notes)',
  );

/** At most this many `AGENT_BUS_WORKER_REPOS` entries (#177). */
export const MAX_WORKER_REPOS = 20;

/**
 * `AGENT_BUS_WORKER_REPOS` (#177, D-I): comma-separated absolute folder paths
 * read-only workers may run in. Unset or blank: none. The broker resolves
 * and checks them at start (`resolveWorkerRepos`); here they only have to be
 * absolute, non-empty and few.
 */
const workerRepoList = z
  .string()
  .optional()
  .transform((value) =>
    value === undefined || value.trim() === '' ? [] : value.split(',').map((p) => p.trim()),
  )
  .refine(
    (paths) => paths.every((p) => p.length > 0),
    'AGENT_BUS_WORKER_REPOS has an empty entry (check for doubled or trailing commas)',
  )
  .refine(
    (paths) => paths.every((p) => p.length === 0 || isAbsoluteRepoPath(p)),
    'AGENT_BUS_WORKER_REPOS must be comma-separated absolute folder paths (e.g. C:\\repos\\example)',
  )
  .refine(
    (paths) => paths.length <= MAX_WORKER_REPOS,
    `AGENT_BUS_WORKER_REPOS lists at most ${String(MAX_WORKER_REPOS)} repos`,
  );

/** Platforms whose permission prompts can be answered from Slack (Phase 4, A4). */
const REMOTE_APPROVAL_PLATFORMS = ['claude', 'codex'] as const satisfies readonly Platform[];

/**
 * `AGENT_BUS_REMOTE_APPROVALS` (Phase 4): comma-separated platforms whose
 * permission prompts wait for my answer in Slack. Unset: none. Copilot and
 * Antigravity have no hook that can return a decision, so they are rejected (A4, AG4).
 */
const remoteApprovalList = z
  .string()
  .optional()
  .transform((value) =>
    (value ?? '')
      .split(',')
      .map((platform) => platform.trim())
      .filter((platform) => platform.length > 0),
  )
  .refine(
    (platforms) =>
      platforms.every((platform) =>
        (REMOTE_APPROVAL_PLATFORMS as readonly string[]).includes(platform),
      ),
    `AGENT_BUS_REMOTE_APPROVALS must be a comma-separated list of ${REMOTE_APPROVAL_PLATFORMS.join(', ')} (copilot and antigravity are not supported)`,
  )
  .transform((platforms) => [...new Set(platforms)] as Platform[]);

/** Supported `AGENT_BUS_DISPATCH` modes (live `on` stays absent until Step 5, #409). */
export const DISPATCH_MODES = ['off', 'shadow'] as const;
export type DispatchMode = (typeof DISPATCH_MODES)[number];

/**
 * `AGENT_BUS_DISPATCH` (#408): `'off'` (default) or `'shadow'`. Live `'on'`
 * and unknown values fail closed at startup without echoing the raw value.
 */
const dispatchMode = z
  .string()
  .optional()
  .transform((value) => {
    const normalized = (value ?? '').trim().toLowerCase();
    return normalized === '' ? 'off' : normalized;
  })
  .refine(
    (value): value is DispatchMode => (DISPATCH_MODES as readonly string[]).includes(value),
    'AGENT_BUS_DISPATCH must be "off" or "shadow" (live "on" is not enabled yet)',
  );

const platformToken = (name: string) =>
  z
    .string({ error: `${name} is not set (open a new terminal after setting it)` })
    .min(32, `${name} must be at least 32 characters`);

/**
 * `AGENT_BUS_GITHUB_APP_PRIVATE_KEY` (#326): the app's `.pem` as one line of
 * base64, since an environment variable can't hold its line breaks reliably.
 */
const base64RsaKey = z
  .string()
  .refine((value) => {
    try {
      return createPrivateKey(Buffer.from(value, 'base64')).asymmetricKeyType === 'rsa';
    } catch {
      return false;
    }
  }, "AGENT_BUS_GITHUB_APP_PRIVATE_KEY must be the app's .pem file as one line of base64")
  .optional();

const envSchema = z
  .object({
    SLACK_BOT_TOKEN: z
      .string({ error: 'SLACK_BOT_TOKEN is not set' })
      .startsWith('xoxb-', 'SLACK_BOT_TOKEN must be a bot token (xoxb-…)'),
    SLACK_APP_TOKEN: z
      .string({ error: 'SLACK_APP_TOKEN is not set' })
      .startsWith('xapp-', 'SLACK_APP_TOKEN must be an app-level token (xapp-…)'),
    SLACK_USER_ID: z
      .string({ error: 'SLACK_USER_ID is not set (Slack profile › ⋮ › Copy member ID)' })
      .regex(/^[UW][A-Z0-9]{6,}$/, 'SLACK_USER_ID must be a Slack member ID like U0123ABCD'),
    AGENT_BUS_TOKEN_CLAUDE: platformToken('AGENT_BUS_TOKEN_CLAUDE'),
    AGENT_BUS_TOKEN_CODEX: platformToken('AGENT_BUS_TOKEN_CODEX'),
    AGENT_BUS_TOKEN_COPILOT: platformToken('AGENT_BUS_TOKEN_COPILOT'),
    AGENT_BUS_TOKEN_ANTIGRAVITY: platformToken('AGENT_BUS_TOKEN_ANTIGRAVITY').optional(),
    AGENT_BUS_PORT: z.coerce.number().int().min(0).max(65535).default(DEFAULT_PORT),
    AGENT_BUS_DATA_DIR: z.string().min(1).optional(),
    AGENT_BUS_DIGEST_REPOS: repoList('AGENT_BUS_DIGEST_REPOS'),
    AGENT_BUS_REVIEW_REPOS: repoList('AGENT_BUS_REVIEW_REPOS').transform((repos) =>
      repos.map((repo) => repo.toLowerCase()),
    ),
    AGENT_BUS_REVIEW_AUTHORS: reviewAuthorList,
    AGENT_BUS_PR_AUTHOR_APP: prAuthorAppLogin,
    AGENT_BUS_GITHUB_TOKEN: z.string().min(1).optional(),
    AGENT_BUS_GITHUB_APP_ID: z
      .string()
      .regex(
        /^[A-Za-z0-9._-]{1,64}$/,
        "AGENT_BUS_GITHUB_APP_ID must be the app's client ID or app ID",
      )
      .optional(),
    AGENT_BUS_GITHUB_APP_PRIVATE_KEY: base64RsaKey,
    AGENT_BUS_LEASE_REPOS: leaseRepoList,
    AGENT_BUS_REMOTE_APPROVALS: remoteApprovalList,
    AGENT_BUS_WORKER_REPOS: workerRepoList,
    AGENT_BUS_DISPATCH: dispatchMode,
    // Printable ASCII only: fetch rejects a header with anything else, and
    // its error could quote the value into the log.
    AGENT_BUS_COPILOT_BILLING_TOKEN: z
      .string()
      .regex(
        /^[\x21-\x7e]+$/,
        'AGENT_BUS_COPILOT_BILLING_TOKEN must be one word of printable ASCII',
      )
      .optional(),
    AGENT_BUS_COPILOT_CREDITS: z.coerce
      .number()
      .int()
      .min(1, 'AGENT_BUS_COPILOT_CREDITS must be a whole number of AI credits above 0')
      .default(COPILOT_PRO_CREDITS),
    AGENT_BUS_HOLD_SECONDS: z.coerce
      .number()
      .int()
      .min(HOLD_SECONDS_RANGE.min)
      .max(HOLD_SECONDS_RANGE.max)
      .optional(),
    LOCALAPPDATA: z.string().optional(),
  })
  .refine(
    (env) => {
      const defined = [
        env.AGENT_BUS_TOKEN_CLAUDE,
        env.AGENT_BUS_TOKEN_CODEX,
        env.AGENT_BUS_TOKEN_COPILOT,
        env.AGENT_BUS_TOKEN_ANTIGRAVITY,
      ].filter((token): token is string => token !== undefined);
      return new Set(defined).size === defined.length;
    },
    // Identity comes from the token, so two platforms sharing one would be indistinguishable.
    'Each AGENT_BUS_TOKEN_<PLATFORM> must be different',
  )
  .refine(
    (env) =>
      (env.AGENT_BUS_GITHUB_APP_ID === undefined) ===
      (env.AGENT_BUS_GITHUB_APP_PRIVATE_KEY === undefined),
    'Set both AGENT_BUS_GITHUB_APP_ID and AGENT_BUS_GITHUB_APP_PRIVATE_KEY, or neither',
  );

/** The GitHub App that posts headless workers' reviews (#326). */
export interface GitHubAppConfig {
  /** The app's client ID (or its numeric app ID). */
  appId: string;
  /** The app's `.pem` private key, base64. */
  privateKey: string;
}

export interface BrokerConfig {
  port: number;
  dataDir: string;
  /** Bearer token per configured platform; the token a caller presents decides its platform. */
  tokens: Partial<Record<Platform, string>>;
  slack: { botToken: string; appToken: string; userId: string };
  /** Repos whose merged PRs the daily digest lists; a read-only token for private ones. */
  github?: { repos: string[]; token?: string | undefined };
  /** Posts headless workers' reviews (#326); unset: no review worker starts. */
  githubApp?: GitHubAppConfig | undefined;
  /** GitHub repos eligible for typed review auto-approval (#200); empty allows none. */
  reviewRepos?: readonly string[];
  /** Lowercase logins whose GitHub reviews may complete a review task (#321); empty trusts nobody. */
  reviewAuthors?: readonly string[];
  /** Lowercase login of the app that opens agents' PRs (#337); unset: no self-review check. */
  prAuthorApp?: string | undefined;
  /** ask_human / wait_for_reply hold limit; unset keeps the 150 s default. */
  holdSeconds?: number | undefined;
  /** Project names whose repos are leased (#31); empty: no leases. */
  leaseRepos?: string[];
  /** Platforms whose permission prompts can be answered from Slack (Phase 4); empty: none. */
  remoteApprovals?: readonly Platform[];
  /**
   * Folders read-only workers may run in (#177), as given: absolute, trimmed,
   * not yet resolved. Empty: no worker can start.
   */
  workerRepos?: readonly string[];
  /** Dispatcher loop mode (#408); defaults to `'off'`. Live `'on'` is rejected. */
  dispatchMode?: DispatchMode;
  /**
   * Copilot's quota from GitHub's billing API (#121): a token with the "Plan"
   * permission and the plan's monthly AI credits. No token: Copilot's quota
   * shows as unknown.
   */
  copilotBilling?: { token: string; credits: number } | undefined;
}

/**
 * Every secret in the config: the Slack bot and app tokens, each platform's
 * bus token, the digest's GitHub token, the GitHub App's key and the Copilot
 * billing token, when set. Worker checks (#175) refuse an environment or argv holding any of them.
 */
export function brokerSecrets(config: BrokerConfig): string[] {
  return [
    config.slack.botToken,
    config.slack.appToken,
    ...Object.values(config.tokens),
    config.github?.token,
    config.githubApp?.privateKey,
    config.copilotBilling?.token,
  ].filter((secret): secret is string => secret !== undefined && secret.length > 0);
}

export function defaultDataDir(localAppData: string | undefined): string {
  return path.join(localAppData ?? path.join(os.homedir(), '.local', 'share'), 'agent-bus');
}

/** Validates the environment. Error messages name variables, never their values. */
export function loadBrokerConfig(env: NodeJS.ProcessEnv = process.env): BrokerConfig & {
  reviewRepos: readonly string[];
  reviewAuthors: readonly string[];
  dispatchMode: DispatchMode;
} {
  const parsed = envSchema.safeParse(env);
  if (!parsed.success) {
    throw new Error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  }
  const e = parsed.data;
  return {
    port: e.AGENT_BUS_PORT,
    dataDir: e.AGENT_BUS_DATA_DIR ?? defaultDataDir(e.LOCALAPPDATA),
    tokens: {
      claude: e.AGENT_BUS_TOKEN_CLAUDE,
      codex: e.AGENT_BUS_TOKEN_CODEX,
      copilot: e.AGENT_BUS_TOKEN_COPILOT,
      ...(e.AGENT_BUS_TOKEN_ANTIGRAVITY !== undefined
        ? { antigravity: e.AGENT_BUS_TOKEN_ANTIGRAVITY }
        : {}),
    },
    slack: { botToken: e.SLACK_BOT_TOKEN, appToken: e.SLACK_APP_TOKEN, userId: e.SLACK_USER_ID },
    github: { repos: e.AGENT_BUS_DIGEST_REPOS, token: e.AGENT_BUS_GITHUB_TOKEN },
    githubApp:
      e.AGENT_BUS_GITHUB_APP_ID && e.AGENT_BUS_GITHUB_APP_PRIVATE_KEY
        ? { appId: e.AGENT_BUS_GITHUB_APP_ID, privateKey: e.AGENT_BUS_GITHUB_APP_PRIVATE_KEY }
        : undefined,
    reviewRepos: e.AGENT_BUS_REVIEW_REPOS,
    reviewAuthors: e.AGENT_BUS_REVIEW_AUTHORS,
    prAuthorApp: e.AGENT_BUS_PR_AUTHOR_APP,
    holdSeconds: e.AGENT_BUS_HOLD_SECONDS,
    leaseRepos: e.AGENT_BUS_LEASE_REPOS,
    remoteApprovals: e.AGENT_BUS_REMOTE_APPROVALS,
    workerRepos: e.AGENT_BUS_WORKER_REPOS,
    dispatchMode: e.AGENT_BUS_DISPATCH,
    copilotBilling: e.AGENT_BUS_COPILOT_BILLING_TOKEN
      ? { token: e.AGENT_BUS_COPILOT_BILLING_TOKEN, credits: e.AGENT_BUS_COPILOT_CREDITS }
      : undefined,
  };
}
