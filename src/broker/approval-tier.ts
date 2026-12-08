import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HOOK_LIMITS } from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';
import type { HookInput } from './service.ts';
import type { ApprovalTier } from './store.ts';

/**
 * Phase 4 approval tiers (docs/phase-4.md, "Approvable (A1)"): which held
 * permission prompts I can approve from Slack, and which I can only deny.
 * Anything not matched exactly here is `deny_only`. Changing these lists is
 * a security change: it needs tests for each entry added.
 */

/** What an approval DM shows of a command or path; a longer one can't be approved. */
export const SHOWN_CHARS = 300;

/** File-edit tools whose summary is the one file they write. Codex: after the live check. */
export const EDIT_TOOLS: Record<Platform, ReadonlySet<string>> = {
  claude: new Set(['Edit', 'MultiEdit', 'Write']),
  codex: new Set(),
  copilot: new Set(),
  antigravity: new Set(),
};

/** Shell tools whose summary is the whole command. Codex: after the live check. */
export const SHELL_TOOLS: Record<Platform, ReadonlySet<string>> = {
  claude: new Set(['Bash', 'PowerShell']),
  codex: new Set(),
  copilot: new Set(),
  antigravity: new Set(),
};

/** Commands I can approve: these first words, and more words only where `moreWords`. */
export const SAFE_COMMANDS: readonly { words: readonly string[]; moreWords: boolean }[] = [
  { words: ['git', 'status'], moreWords: true },
  { words: ['git', 'diff'], moreWords: true },
  { words: ['git', 'log'], moreWords: true },
  { words: ['git', 'show'], moreWords: true },
  { words: ['git', 'branch', '--show-current'], moreWords: false },
  { words: ['npm', 'test'], moreWords: false },
  { words: ['npm', 'run', 'check'], moreWords: false },
  { words: ['npm', 'run', 'lint'], moreWords: false },
  { words: ['npm', 'run', 'typecheck'], moreWords: false },
  { words: ['npm', 'run', 'test:coverage'], moreWords: false },
  { words: ['npx', 'vitest', 'run'], moreWords: false },
  { words: ['gh', 'pr', 'view'], moreWords: true },
  { words: ['gh', 'pr', 'checks'], moreWords: true },
  { words: ['gh', 'pr', 'diff'], moreWords: true },
  { words: ['gh', 'pr', 'list'], moreWords: true },
  { words: ['gh', 'issue', 'view'], moreWords: true },
  { words: ['gh', 'issue', 'list'], moreWords: true },
  { words: ['gh', 'run', 'view'], moreWords: true },
  { words: ['gh', 'run', 'list'], moreWords: true },
  { words: ['ls'], moreWords: true },
  { words: ['pwd'], moreWords: false },
];

/** agent-bus's own tools that only read, report or ask me (#107); tasks, messages and leases are app-only. */
const OWN_APPROVABLE_NAMES = [
  'register',
  'notify_human',
  'check_inbox',
  'ask_human',
  'wait_for_reply',
  'list_agents',
  'list_tasks',
  'report_usage',
] as const;

/** Full tool names as each app reports them: Claude `mcp__agent-bus__…`, Codex `mcp__agent_bus__…`. */
export const OWN_APPROVABLE_TOOLS: Record<Platform, ReadonlySet<string>> = {
  claude: new Set(OWN_APPROVABLE_NAMES.map((name) => `mcp__agent-bus__${name}`)),
  codex: new Set(OWN_APPROVABLE_NAMES.map((name) => `mcp__agent_bus__${name}`)),
  copilot: new Set(),
  antigravity: new Set(),
};

/**
 * Characters that chain, redirect, substitute, expand, glob, escape or quote
 * in bash or PowerShell. A backslash is an escape in bash (`\--output` runs
 * as `--output`), a glob can expand to a file named like an option, and `@`
 * splats a variable in PowerShell, so none of them is allowed anywhere.
 */
const SHELL_SYNTAX = /[;|&$()<>`{}'"\\*?[\]@!#]/;

/**
 * Words that reach outside the working folder: absolute and UNC paths, the
 * home folder (bash expands `~` at a word's start or after `=`), and parent
 * folders. `HEAD~1` and ranges like `a..b` are fine.
 */
const OUTSIDE_PATH = /^(?:\/|~|-+[^=]*=[/~])|(?:^|[=/])\.\.(?:\/|$)/;

/** Options that write files or run programs (git's `--output`, `--ext-diff`, `--exec…`). */
const RISKY_WORD_PREFIXES = ['--ext', '--out', '--exec'];

/**
 * Long options that write files, run another program (pager, gpg, browser,
 * help viewer) or read outside the repo. git accepts any unambiguous prefix
 * of a long option, so `--ou=x` can mean `--output=x`: a word whose option
 * name is a prefix of one of these is refused too.
 */
const RISKY_LONG_OPTIONS = [
  '--output',
  '--ext-diff',
  '--exec',
  '--no-index',
  '--help',
  '--web',
  '--show-signature',
];

/** Short options that open a help viewer or a browser (`-h`, gh's `-w`). */
const RISKY_SHORT_OPTIONS = new Set(['-h', '-w']);

export function isSafeCommand(command: string): boolean {
  // Only spaces and tabs, the separators the shells split on: String.trim
  // would also drop a no-break space the shell keeps.
  const trimmed = command.replace(/^[ \t]+|[ \t]+$/g, '');
  if (trimmed.length === 0 || trimmed.length > SHOWN_CHARS) return false;
  if (!/^[\x20-\x7E\t]+$/.test(trimmed) || SHELL_SYNTAX.test(trimmed)) return false;
  const words = trimmed.split(/[ \t]+/);
  const entry = SAFE_COMMANDS.find(
    (candidate) =>
      candidate.words.every((word, i) => words[i] === word) &&
      (candidate.moreWords || words.length === candidate.words.length),
  );
  if (!entry) return false;
  // Only the extra words are free text; `npm run test:coverage` keeps its colon.
  return !words.slice(entry.words.length).some(isRiskyWord);
}

function isRiskyWord(word: string): boolean {
  // A colon names a drive, a stream or a PowerShell provider (`env:`, `HKLM:`),
  // and in git a revision's file (`HEAD:path`).
  if (word.includes(':') || OUTSIDE_PATH.test(word)) return true;
  if (RISKY_SHORT_OPTIONS.has(word)) return true;
  if (RISKY_WORD_PREFIXES.some((prefix) => word.startsWith(prefix))) return true;
  const name = word.split('=', 1)[0] ?? word;
  return name.length > 2 && RISKY_LONG_OPTIONS.some((option) => option.startsWith(name));
}

/**
 * The allowlist (#147): an approvable edit is a file under one of these
 * top-level folders, or one of these files at the repo root. Everything else
 * is `deny_only`. The exclusions below still apply inside them. Matching is
 * case-insensitive on Windows and exact elsewhere.
 */
const APPROVABLE_FOLDERS = ['src', 'tests', 'docs'];
const APPROVABLE_ROOT_FILES = ['README.md', 'CHANGELOG.md', 'CONTRIBUTING.md'];

/**
 * Folders an approvable edit never touches (case-insensitive): git and CI,
 * every agent's config and memory, hooks, scripts the test and check
 * commands run, and dependencies.
 */
const EXCLUDED_SEGMENTS = new Set([
  '.git',
  '.github',
  '.claude',
  '.codex',
  '.agents',
  '.cursor',
  '.gemini',
  '.husky',
  '.vscode',
  '.idea',
  '.devcontainer',
  'memory',
  'scripts',
  'node_modules',
]);

/**
 * File names an approvable edit never writes: secrets, package and toolchain
 * config (which the approvable `npm test` and `npm run check` load and run),
 * and agent instructions.
 */
const EXCLUDED_NAMES = new Set([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'knip.json',
  'lefthook.yml',
  '.pre-commit-config.yaml',
  '.mcp.json',
  '.gitattributes',
  '.gitmodules',
]);
const EXCLUDED_NAME_PATTERNS = [
  /^\.env/i,
  /\.pem$/i,
  /\.key$/i,
  // vitest.config.ts, eslint.config.js, vitest.workspace.ts …
  /\.(?:config|workspace)\./i,
  /^tsconfig.*\.json$/i,
  // .npmrc, .nvmrc, .prettierrc.cjs, .eslintrc.json, .lintstagedrc …
  /^\.[^.]+rc(?:\.|$)/i,
  /^\.markdownlint/i,
  // CLAUDE.md, CLAUDE.local.md, AGENTS.md, AGENTS.override.md …
  /^(?:claude|agents)(?:\.[^.]+)*\.md$/i,
  /\.(?:ps1|psm1|sh|bash|cmd|bat)$/i,
];

/**
 * Repo-relative paths an approvable edit never writes: self-protection for the
 * code that classifies approvals, decides HTTP auth, and runs or renders hooks.
 */
const EXCLUDED_RELATIVE_PATHS = [
  /^src\/broker\/approval-tier\.ts$/i,
  /^src\/broker\/approvals\.ts$/i,
  /^src\/shared\/guard\.ts$/i,
  /^src\/cli\/hook/i,
];

/** Windows device names, which no file can have (`NUL`, `COM1.txt` …). */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(?:\.|$)/i;

const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

/**
 * Whether `filePath` is a file inside `repoRoot` that an approvable edit may
 * write: absolute, no `..` escape, on the allowlist (`src/`, `tests/`,
 * `docs/` or a root README, CHANGELOG or CONTRIBUTING), not an excluded
 * folder or file, and still so after resolving links and junctions on disk.
 * Windows forms that name a file other than they seem (streams, trailing dots
 * or spaces, 8.3 short names, UNC) are refused outright, and so is a `\`
 * off Windows, where it is an ordinary file-name character that the segment
 * split would read as a separator.
 */
export function isRepoEdit(
  filePath: string,
  repoRoot: string,
  realpath: (p: string) => string = resolveExisting,
): boolean {
  const win = WINDOWS_DRIVE.test(repoRoot);
  const mod = win ? path.win32 : path.posix;
  if (hasTrickyForm(filePath) || hasTrickyForm(repoRoot)) return false;
  if (!win && (filePath.includes('\\') || repoRoot.includes('\\'))) return false;
  if (win ? !WINDOWS_DRIVE.test(filePath) : !mod.isAbsolute(filePath)) return false;
  if (!allowedInside(mod, win, filePath, repoRoot)) return false;
  let realFile: string;
  let realRoot: string;
  try {
    realFile = realpath(filePath);
    realRoot = realpath(repoRoot);
  } catch {
    return false;
  }
  if (!win && (realFile.includes('\\') || realRoot.includes('\\'))) return false;
  return !hasTrickyForm(realFile) && allowedInside(mod, win, realFile, realRoot);
}

/** Streams (`:` after the drive), UNC, trailing dot or space, 8.3 short names, device names. */
function hasTrickyForm(p: string): boolean {
  if (p.startsWith('\\\\') || p.startsWith('//')) return true;
  if (p.replace(/^[A-Za-z]:/, '').includes(':')) return true;
  return p
    .split(/[\\/]/)
    .some(
      (segment) =>
        (segment !== '.' && segment !== '..' && /[. ]$/.test(segment)) ||
        /~\d/.test(segment) ||
        DEVICE_NAME.test(segment),
    );
}

function allowedInside(
  mod: typeof path.posix,
  win: boolean,
  filePath: string,
  repoRoot: string,
): boolean {
  const relative = win
    ? mod.relative(repoRoot.toLowerCase(), filePath.toLowerCase())
    : mod.relative(repoRoot, filePath);
  if (relative === '' || relative.startsWith('..') || mod.isAbsolute(relative)) return false;
  const segments = relative.split(/[\\/]/).filter((segment) => segment.length > 0);
  const name = segments.at(-1);
  if (name === undefined) return false;
  if (!onAllowlist(win, segments)) return false;
  if (segments.some((segment) => EXCLUDED_SEGMENTS.has(segment.toLowerCase()))) return false;
  if (EXCLUDED_NAMES.has(name.toLowerCase())) return false;
  if (EXCLUDED_NAME_PATTERNS.some((pattern) => pattern.test(name))) return false;
  const posixRelative = segments.join('/');
  return !EXCLUDED_RELATIVE_PATHS.some((pattern) => pattern.test(posixRelative));
}

/** Whether repo-relative `segments` fall under the allowlist (#147). */
function onAllowlist(win: boolean, segments: readonly string[]): boolean {
  const same = (a: string, b: string): boolean =>
    win ? a.toLowerCase() === b.toLowerCase() : a === b;
  const [first] = segments;
  if (first === undefined) return false;
  if (segments.length === 1) return APPROVABLE_ROOT_FILES.some((file) => same(file, first));
  return APPROVABLE_FOLDERS.some((folder) => same(folder, first));
}

/**
 * Resolves the longest existing prefix of `p` on disk (links, junctions, 8.3
 * names) and appends the rest, so a new file under a linked folder resolves
 * too. The filesystem root itself is never resolved: a path with no existing
 * folder under the root comes back as given.
 */
function resolveExisting(p: string): string {
  const mod = WINDOWS_DRIVE.test(p) ? path.win32 : path;
  const rest: string[] = [];
  let head = p;
  for (;;) {
    const parent = mod.dirname(head);
    if (parent === head) return p;
    try {
      return mod.join(realpathSync.native(head), ...rest);
    } catch {
      rest.unshift(mod.basename(head));
      head = parent;
    }
  }
}

/**
 * Whether a repo root is too wide to bound an edit: a filesystem root, the
 * home folder or a folder above it (a dotfiles repo in the home folder would
 * otherwise make shell profiles and SSH config "inside the repo").
 */
export function isTooWideRoot(root: string, home: string = os.homedir()): boolean {
  const win = WINDOWS_DRIVE.test(root);
  const mod = win ? path.win32 : path.posix;
  const fold = (p: string): string => mod.resolve(win ? p.toLowerCase() : p);
  const resolvedRoot = fold(root);
  if (mod.dirname(resolvedRoot) === resolvedRoot) return true;
  if (win ? !WINDOWS_DRIVE.test(home) : !mod.isAbsolute(home)) return false;
  const fromRoot = mod.relative(resolvedRoot, fold(home));
  return !fromRoot.startsWith('..') && !mod.isAbsolute(fromRoot);
}

/** A clipped summary (the hook or the DM cut it) can't be approved: the rest is unseen. */
function isClipped(text: string, max: number): boolean {
  return text.length >= max - 1 || text.endsWith('…') || text.length > SHOWN_CHARS;
}

/**
 * The tier of a held permission prompt. Only the tool name and the hook's
 * own summary decide it, never the message text; anything unmatched or
 * clipped is `deny_only`.
 */
export function classifyApproval(platform: Platform, input: HookInput): ApprovalTier {
  if (platform === 'copilot' || platform === 'antigravity') return 'deny_only';
  const tool = input.toolName;
  if (!tool) return 'deny_only';
  if (OWN_APPROVABLE_TOOLS[platform].has(tool)) return 'approvable';
  const summary = input.toolSummary;
  if (!summary || isClipped(summary, HOOK_LIMITS.text)) return 'deny_only';
  if (SHELL_TOOLS[platform].has(tool)) {
    return isSafeCommand(summary) ? 'approvable' : 'deny_only';
  }
  if (EDIT_TOOLS[platform].has(tool)) {
    const root = input.repoRoot;
    if (!root || isClipped(root, HOOK_LIMITS.path) || isTooWideRoot(root)) return 'deny_only';
    return isRepoEdit(summary, root) ? 'approvable' : 'deny_only';
  }
  return 'deny_only';
}
