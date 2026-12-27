import { realpathSync } from 'node:fs';
import path from 'node:path';
import { HOOK_LIMITS } from '../shared/hook-protocol.ts';
import type { Platform } from '../shared/platform.ts';
import { isTooWideRoot, WINDOWS_DRIVE } from '../shared/repo-root.ts';
import type { HookInput } from './service.ts';
import type { ApprovalTier } from './store.ts';
import { claudeProfile } from './workers/claude-profile.ts';
import { AGENT_BUS_MCP_NAME } from './workers/types.ts';

/**
 * Phase 4 approval tiers (docs/phase-4.md, "Approvable (A1)"): which held
 * permission prompts I can approve from Slack, and which I can only deny.
 * Anything not matched exactly here is `deny_only`. Changing these lists is
 * a security change: it needs tests for each entry added.
 */

/** What an approval DM shows of a command or path; a longer one can't be approved. */
export const SHOWN_CHARS = 300;

/**
 * File-edit tools whose summary is the one file they write. None on Codex: its
 * `apply_patch` summary is the whole patch, not one file (#167).
 */
export const EDIT_TOOLS: Record<Platform, ReadonlySet<string>> = {
  claude: new Set(['Edit', 'MultiEdit', 'Write']),
  codex: new Set(),
  copilot: new Set(),
  antigravity: new Set(),
};

/**
 * Shell tools whose summary is the whole command. Codex's `Bash` meets that
 * (#167) but isn't listed: remote approvals stay off for Codex.
 */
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
  'list_quota',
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
 * Verified Phase 5 Wave 3 ACP edit tools (#178, claude-agent-acp 0.117.0 /
 * Claude Code 2.1.337). `MultiEdit` and `NotebookEdit` stay excluded until
 * empirically verified; unverified CLIs stay empty (`deny_only`).
 */
export const ACP_EDIT_TOOLS: Record<Platform, ReadonlySet<string>> = {
  claude: new Set(['Edit', 'Write']),
  codex: new Set(),
  copilot: new Set(),
  antigravity: new Set(),
};

/** Verified Phase 5 Wave 3 ACP shell tools (#178); unverified CLIs stay empty (`deny_only`). */
export const ACP_SHELL_TOOLS: Record<Platform, ReadonlySet<string>> = {
  claude: new Set(['Bash', 'PowerShell']),
  codex: new Set(),
  copilot: new Set(),
  antigravity: new Set(),
};

/**
 * Verified Phase 5 Wave 3 ACP `agent-bus` MCP tools (#178). Keeps the 9-tool
 * approval-tier set separate from `WORKER_ALLOWED_BUS_TOOLS` (5 tools allowed
 * directly by `AcpWorkerAdapter`).
 */
export const ACP_OWN_APPROVABLE_TOOLS: Record<Platform, ReadonlySet<string>> = {
  claude: OWN_APPROVABLE_TOOLS.claude,
  codex: new Set(),
  copilot: new Set(),
  antigravity: new Set(),
};

const ACP_BUS_TOOL: Record<Platform, (toolCall: unknown) => string | undefined> = {
  claude: claudeProfile.busTool,
  codex: () => undefined,
  copilot: () => undefined,
  antigravity: () => undefined,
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
  worktreeRoot?: string,
): boolean {
  const effectiveRoot = worktreeRoot !== undefined ? worktreeRoot : repoRoot;
  if (effectiveRoot.length === 0) return false;
  if (
    worktreeRoot !== undefined &&
    (isClipped(worktreeRoot, HOOK_LIMITS.path) ||
      isTooWideRoot(worktreeRoot) ||
      hasDotDotSegment(filePath) ||
      hasDotDotSegment(worktreeRoot))
  ) {
    return false;
  }
  const win = WINDOWS_DRIVE.test(effectiveRoot);
  const mod = win ? path.win32 : path.posix;
  if (hasTrickyForm(filePath) || hasTrickyForm(effectiveRoot)) return false;
  if (!win && (filePath.includes('\\') || effectiveRoot.includes('\\'))) return false;
  if (win ? !WINDOWS_DRIVE.test(filePath) : !mod.isAbsolute(filePath)) return false;
  if (!allowedInside(mod, win, filePath, effectiveRoot)) return false;
  let realFile: string;
  let realRoot: string;
  try {
    realFile = realpath(filePath);
    realRoot = realpath(effectiveRoot);
  } catch {
    return false;
  }
  if (!win && (realFile.includes('\\') || realRoot.includes('\\'))) return false;
  if (isTooWideRoot(realRoot)) return false;
  return !hasTrickyForm(realFile) && allowedInside(mod, win, realFile, realRoot);
}

function hasDotDotSegment(p: string): boolean {
  return p.split(/[\\/]/).includes('..');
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

/** A clipped summary (the hook or the DM cut it) can't be approved: the rest is unseen. */
function isClipped(text: string, max: number): boolean {
  return text.length >= max - 1 || text.endsWith('…') || text.length > SHOWN_CHARS;
}

/**
 * The tier of a held permission prompt. Only the tool name and the hook's
 * own summary decide it, never the message text; anything unmatched or
 * clipped is `deny_only`. When `worktreeRoot` is passed, file edits must stay
 * strictly inside it (never falling back to `input.repoRoot`).
 */
export function classifyApproval(
  platform: Platform,
  input: HookInput,
  worktreeRoot?: string,
): ApprovalTier {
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
    const root = worktreeRoot !== undefined ? worktreeRoot : input.repoRoot;
    if (!root || isClipped(root, HOOK_LIMITS.path) || isTooWideRoot(root)) return 'deny_only';
    return isRepoEdit(summary, root, resolveExisting, worktreeRoot) ? 'approvable' : 'deny_only';
  }
  return 'deny_only';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Target path from `rawInput` (#178): `file_path` must be a non-empty string
 * when present (no fallback to `path` if the key exists with another value).
 * `Write` alone accepts `path` when `file_path` is absent.
 */
function extractAcpEditPath(
  toolName: string,
  rawInput: Record<string, unknown>,
): string | undefined {
  if (Object.hasOwn(rawInput, 'file_path')) {
    return typeof rawInput.file_path === 'string' && rawInput.file_path.length > 0
      ? rawInput.file_path
      : undefined;
  }
  if (toolName === 'Write' && typeof rawInput.path === 'string' && rawInput.path.length > 0) {
    return rawInput.path;
  }
  return undefined;
}

/**
 * The tier of an ACP `session/request_permission` `toolCall` (docs/phase-5.md,
 * P5-11, #178). Never classifies from `title` or `content`: MCP tools must
 * match the platform's trusted `_meta` extractor, and top-level built-in tools
 * must omit `_meta` (failing closed on spoofed MCP tools and unverified
 * subagent payloads). File edits require an explicit `worktreeRoot`.
 */
export function classifyAcpApproval(
  platform: Platform,
  toolCall: unknown,
  options: { worktreeRoot?: string; realpath?: (p: string) => string } = {},
): ApprovalTier {
  if (!Object.hasOwn(ACP_EDIT_TOOLS, platform) || !isRecord(toolCall)) return 'deny_only';
  const busTool = ACP_BUS_TOOL[platform](toolCall);
  if (busTool !== undefined) {
    return ACP_OWN_APPROVABLE_TOOLS[platform].has(`mcp__${AGENT_BUS_MCP_NAME}__${busTool}`)
      ? 'approvable'
      : 'deny_only';
  }
  if (toolCall._meta !== undefined) return 'deny_only';
  const { name, kind, rawInput } = toolCall;
  if (typeof name !== 'string' || !isRecord(rawInput)) return 'deny_only';
  if (ACP_EDIT_TOOLS[platform].has(name)) {
    if (kind !== 'edit') return 'deny_only';
    const filePath = extractAcpEditPath(name, rawInput);
    const worktreeRoot = options.worktreeRoot;
    if (!filePath || isClipped(filePath, HOOK_LIMITS.text) || !worktreeRoot) return 'deny_only';
    return isRepoEdit(filePath, worktreeRoot, options.realpath ?? resolveExisting, worktreeRoot)
      ? 'approvable'
      : 'deny_only';
  }
  if (ACP_SHELL_TOOLS[platform].has(name)) {
    if (kind !== 'execute') return 'deny_only';
    const command =
      typeof rawInput.command === 'string' && rawInput.command.length > 0
        ? rawInput.command
        : undefined;
    if (!command || isClipped(command, HOOK_LIMITS.text)) return 'deny_only';
    return isSafeCommand(command) ? 'approvable' : 'deny_only';
  }
  return 'deny_only';
}
