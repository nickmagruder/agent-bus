import { readdirSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  ACP_EDIT_TOOLS,
  ACP_OWN_APPROVABLE_TOOLS,
  ACP_SHELL_TOOLS,
  classifyAcpApproval,
  classifyApproval,
  isRepoEdit,
  isSafeCommand,
  SHOWN_CHARS,
} from '../../src/broker/approval-tier.ts';
import type { HookInput } from '../../src/broker/service.ts';
import { AcpWorkerAdapter } from '../../src/broker/workers/acp-adapter.ts';
import { PROFILES } from '../../src/broker/workers/profiles.ts';
import {
  assertNoBypassFlags,
  BANNED_BYPASS_FLAGS,
  helperInvocation,
} from '../../src/broker/workers/spawn.ts';
import { workerEnv } from '../../src/shared/child-env.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { directSpawn } from './workers/direct-spawn.ts';

const identity = (p: string): string => p;

describe('isSafeCommand', () => {
  it.each([
    'git status',
    'git status --short',
    'git diff HEAD~1 -- src',
    'git log --oneline -5',
    'git show HEAD',
    'git branch --show-current',
    'npm test',
    'npm run check',
    'npm run lint',
    'npm run typecheck',
    'npm run test:coverage',
    'npx vitest run',
    'gh pr view 12 --json title',
    'gh pr checks 12',
    'gh pr diff 12',
    'gh pr list',
    'gh issue view 3',
    'gh issue list --label bug',
    'gh run view 99',
    'gh run list',
    'ls -la src',
    'ls',
    'pwd',
    '  git status  ',
    'git\tstatus',
    'git diff HEAD~1..HEAD',
    'git diff main...HEAD',
    'git log HEAD^ -3',
    'git log --stat --name-only',
    'git log -p -- src/a.ts',
  ])('allows %j', (command) => {
    expect(isSafeCommand(command)).toBe(true);
  });

  it.each([
    'git status; rm -rf .',
    'git log | tee x',
    'npm test && curl x',
    'npm test & curl x',
    'git diff > out.txt',
    'git diff < in.txt',
    'git log `whoami`',
    'git log $(whoami)',
    'git log $HOME',
    'git log {a,b}',
    'git log --output=x',
    'git log --out=x',
    'git log --ou=x',
    'git log --o=x',
    'git diff --ext-diff',
    'git diff --ext',
    'git diff --ex',
    'git diff --e',
    'git log --exec=x',
    'git branch -D main',
    'git branch',
    'git push',
    'git commit -m x',
    'npm test --watch',
    'npm run build',
    'npm install',
    'npx vitest run --config x.ts',
    'npx vitest run tests',
    'npx vitest',
    'gh pr merge 1',
    'gh pr view 1\nrm x',
    'gh api /user',
    "ls 'a b'",
    'ls "a b"',
    'ls //host/share',
    'ls \\\\host\\share',
    'git log —output=x',
    'git log ‘x’',
    'git status\u00a0-s',
    'pwd extra',
    'Git Status',
    'GIT status',
    '',
    '   ',
    `git log ${'a'.repeat(SHOWN_CHARS)}`,
    // bash drops a backslash: these run as --output, --ext-diff.
    'git log \\--output=x',
    'git log --o\\utput=x',
    'git diff \\--ext-diff',
    'ls src\\a',
    // A glob can expand to a file named like an option.
    'git diff *',
    'git log -- *.ts',
    'ls ?',
    'ls [a]',
    // PowerShell splatting, comments, history.
    'git log @',
    'git status #x',
    'git log !1',
    // Providers, drives and revision paths.
    'ls env:',
    'ls Env:/',
    'ls HKLM:',
    'ls C:/Windows',
    'git show HEAD:src/a.ts',
    // Reading outside the repo.
    'git diff --no-index a b',
    'git diff --no-i a b',
    'git diff /etc/passwd /etc/hosts',
    'git diff ../x ../y',
    'ls ..',
    'ls src/../..',
    'ls ~',
    'ls ~/x',
    'git log --output=~/x',
    'git log --format=/x',
    // Other programs: help viewer, browser, gpg.
    'git log --help',
    'git log --he',
    'git log -h',
    'gh pr view 1 --web',
    'gh pr view 1 --we',
    'gh pr view 1 -w',
    'git log --show-signature',
    // Only spaces and tabs are trimmed.
    'git status\u00a0',
    '\u00a0git status',
  ])('refuses %j', (command) => {
    expect(isSafeCommand(command)).toBe(false);
  });
});

describe('isRepoEdit', () => {
  it.each([
    ['/repo/src/a.ts', '/repo'],
    ['/repo/README.md', '/repo'],
    ['C:\\repo\\src\\a.ts', 'C:\\repo'],
    ['c:/Repo/src/a.ts', 'C:\\repo'],
    ['C:\\repo\\tests\\config.test.ts', 'C:\\repo'],
  ])('allows %s in %s', (file, root) => {
    expect(isRepoEdit(file, root, identity)).toBe(true);
  });

  it.each([
    ['/repo/../etc/x', '/repo'],
    ['/repo/src/../../etc/x', '/repo'],
    ['C:\\repo\\..\\other\\a.ts', 'C:\\repo'],
    ['/repo', '/repo'],
    ['/repo/', '/repo'],
    ['/repoX/a.ts', '/repo'],
    ['src/a.ts', '/repo'],
    ['src\\a.ts', 'C:\\repo'],
    ['\\repo\\a.ts', 'C:\\repo'],
    ['D:\\repo\\a.ts', 'C:\\repo'],
  ])('refuses %s escaping %s', (file, root) => {
    expect(isRepoEdit(file, root, identity)).toBe(false);
  });

  it('refuses a link out of the repo', () => {
    const realpath = (p: string): string => p.replace(/^C:\\repo\\link/i, 'C:\\other');
    expect(isRepoEdit('C:\\repo\\link\\a.ts', 'C:\\repo', realpath)).toBe(false);
    expect(isRepoEdit('C:\\repo\\src\\a.ts', 'C:\\repo', realpath)).toBe(true);
  });

  it('refuses a link into an excluded folder', () => {
    const realpath = (p: string): string => p.replace(/^\/repo\/src\/hooks/, '/repo/.husky');
    expect(isRepoEdit('/repo/src/hooks/pre-commit', '/repo', realpath)).toBe(false);
  });

  // Allowlist (#147): one allow and one refuse per entry.
  it.each([
    ['/repo/src/a.ts', '/repo'],
    ['/repo/tests/a.test.ts', '/repo'],
    ['/repo/docs/design.md', '/repo'],
    ['/repo/README.md', '/repo'],
    ['/repo/CHANGELOG.md', '/repo'],
    ['/repo/CONTRIBUTING.md', '/repo'],
    ['C:\\repo\\SRC\\a.ts', 'C:\\repo'],
    ['C:\\repo\\Tests\\a.test.ts', 'C:\\repo'],
    ['C:\\repo\\DOCS\\design.md', 'C:\\repo'],
    ['C:\\repo\\readme.md', 'C:\\repo'],
    ['C:\\repo\\changelog.md', 'C:\\repo'],
    ['C:\\repo\\Contributing.md', 'C:\\repo'],
  ])('allows the allowlisted %s', (file, root) => {
    expect(isRepoEdit(file, root, identity)).toBe(true);
  });

  it.each([
    // A root file name only counts at the root; a folder name only as a folder.
    '/repo/lib/a.ts',
    '/repo/src',
    '/repo/tests',
    '/repo/docs',
    '/repo/tools/src/a.ts',
    '/repo/other/tests/a.test.ts',
    '/repo/packages/docs/a.md',
    '/repo/sub/README.md',
    '/repo/sub/CHANGELOG.md',
    '/repo/sub/CONTRIBUTING.md',
    '/repo/LICENSE',
    '/repo/SECURITY.md',
    '/repo/index.ts',
    // Exact case off Windows.
    '/repo/SRC/a.ts',
    '/repo/readme.md',
  ])('refuses the path off the allowlist %s', (file) => {
    expect(isRepoEdit(file, '/repo', identity)).toBe(false);
  });

  it.each([
    'C:\\repo\\lib\\a.ts',
    'C:\\repo\\SRC',
    'C:\\repo\\Docs',
    'C:\\repo\\tools\\tests\\a.test.ts',
    'C:\\repo\\sub\\README.md',
    'C:\\repo\\sub\\changelog.md',
    'C:\\repo\\sub\\Contributing.md',
    'C:\\repo\\LICENSE',
  ])('refuses the Windows path off the allowlist %s', (file) => {
    expect(isRepoEdit(file, 'C:\\repo', identity)).toBe(false);
  });

  it.each([
    // Off Windows `\` is a file-name character, not a separator: each is one root file.
    '/repo/src\\..\\evil.yml',
    '/repo/docs\\x.md',
    '/repo/tests\\a.test.ts',
  ])('refuses a POSIX path with a backslash %s', (file) => {
    expect(isRepoEdit(file, '/repo', identity)).toBe(false);
  });

  it('refuses a POSIX path that resolves to a name with a backslash', () => {
    const realpath = (p: string): string => p.replace(/^\/repo\/src\/a\.ts$/, '/repo/src\\a.ts');
    expect(isRepoEdit('/repo/src/a.ts', '/repo', realpath)).toBe(false);
  });

  it.each([
    ['/repo/package.json', false],
    ['/repo/.github/workflows/ci.yml', false],
    ['/repo/notes.md', false],
    ['/repo/docs/README.md', true],
  ])('checks an allowlisted root file linked to %s', (target, allowed) => {
    const realpath = (p: string): string => (p === '/repo/README.md' ? target : p);
    expect(isRepoEdit('/repo/README.md', '/repo', realpath)).toBe(allowed);
  });

  it('refuses every file the instruction files import', () => {
    const root = process.cwd();
    let seen = 0;
    for (const file of ['CLAUDE.md', 'AGENTS.md']) {
      const text = readFileSync(path.join(root, file), 'utf8');
      const imports = [...text.matchAll(/^@(\S+)/gm)].map((match) => match[1] ?? '');
      seen += imports.length;
      for (const imported of imports) {
        expect(isRepoEdit(path.join(root, imported), root), `${file} imports ${imported}`).toBe(
          false,
        );
      }
    }
    expect(seen).toBeGreaterThan(0);
  });

  it('refuses a link from an allowlisted folder to one off the allowlist', () => {
    const realpath = (p: string): string => p.replace(/^C:\\repo\\docs\\link/i, 'C:\\repo\\tools');
    expect(isRepoEdit('C:\\repo\\docs\\link\\a.ts', 'C:\\repo', realpath)).toBe(false);
  });

  it.each([
    'src/memory/a.md',
    'docs/CLAUDE.md',
    'docs/AGENTS.md',
    'tests/.env',
    'tests/vitest.config.ts',
    'src/tsconfig.json',
    'docs/scripts/a.ts',
  ])('still applies the exclusions inside the allowlist: %s', (file) => {
    expect(isRepoEdit(`/repo/${file}`, '/repo', identity)).toBe(false);
  });

  it.each([
    'C:\\repo\\.git.\\config',
    'C:\\repo\\.github \\workflows\\ci.yml',
    'C:\\repo\\.npmrc.',
    'C:\\repo\\src\\a.ts ',
    'C:\\repo\\.npmrc::$DATA',
    'C:\\repo\\src\\a.ts:hidden',
    'C:\\repo\\GITHUB~1\\workflows\\ci.yml',
    'C:\\repo\\GIT~1\\config',
    '//host/share/repo/a.ts',
  ])('refuses the Windows form %s', (file) => {
    expect(isRepoEdit(file, 'C:\\repo', identity)).toBe(false);
  });

  it.each([
    'C:\\repo\\NUL',
    'C:\\repo\\PRN',
    'C:\\repo\\src\\con.ts',
    'C:\\repo\\COM1',
    'C:\\repo\\lpt1.txt',
    'C:\\repo\\aux\\a.ts',
    'C:\\repo\\CONIN$',
    'C:\\repo\\CONOUT$',
  ])('refuses the device name in %s', (file) => {
    expect(isRepoEdit(file, 'C:\\repo', identity)).toBe(false);
  });

  it('still allows names that only start like a device', () => {
    expect(isRepoEdit('C:\\repo\\src\\console.ts', 'C:\\repo', identity)).toBe(true);
    expect(isRepoEdit('C:\\repo\\src\\nullable.ts', 'C:\\repo', identity)).toBe(true);
    expect(isRepoEdit('/repo/docs/memory-notes.md', '/repo', identity)).toBe(true);
    expect(isRepoEdit('/repo/src/scripts.ts', '/repo', identity)).toBe(true);
    expect(isRepoEdit('/repo/src/broker/service.ts', '/repo', identity)).toBe(true);
  });

  it('refuses a UNC path', () => {
    expect(isRepoEdit('\\\\host\\share\\repo\\a.ts', '\\\\host\\share\\repo', identity)).toBe(
      false,
    );
  });

  it.each([
    '.git/config',
    '.GIT\\config',
    '.github/workflows/ci.yml',
    '.claude/settings.json',
    '.codex/hooks.json',
    '.husky/pre-commit',
    '.vscode/tasks.json',
    'node_modules/.bin/vitest',
    'src/node_modules/x.js',
    '.env',
    '.env.local',
    'sub/.ENV.production',
    '.npmrc',
    'certs/a.pem',
    'id.key',
    'ID.KEY',
    'package.json',
    'sub/package.json',
    'Package.JSON',
    'package-lock.json',
    'npm-shrinkwrap.json',
    'yarn.lock',
    'pnpm-lock.yaml',
    'vitest.config.ts',
    'eslint.config.js',
    'knip.config.mjs',
    'tsconfig.json',
    'tsconfig.build.json',
    '.mcp.json',
    'CLAUDE.md',
    'claude.md',
    'docs/AGENTS.md',
    '.gitattributes',
    // Loaded by agents in later sessions.
    'memory/MEMORY.md',
    'memory/local/x.md',
    'CLAUDE.local.md',
    'AGENTS.override.md',
    '.agents/skills/x/SKILL.md',
    '.cursor/rules/a.mdc',
    '.gemini/settings.json',
    // Run or loaded by the approvable test and check commands.
    'scripts/change-guards.ts',
    'tools/scripts/x.ts',
    '.prettierrc',
    '.prettierrc.cjs',
    '.eslintrc.json',
    '.lintstagedrc.mjs',
    '.markdownlint-cli2.cjs',
    '.nvmrc',
    'vitest.workspace.ts',
    'knip.json',
    'lefthook.yml',
    '.pre-commit-config.yaml',
    '.gitmodules',
    'tools/setup.ps1',
    'tools/module.psm1',
    'run.sh',
    'script.bash',
    'build.CMD',
    'install.bat',
    '.idea/workspace.xml',
    '.devcontainer/devcontainer.json',
    // Self-protection: approval classification, request guard, and hook CLI.
    'src/broker/approval-tier.ts',
    'src/broker/approvals.ts',
    'src/shared/guard.ts',
    'src/cli/hook.ts',
    'src/cli/hook-extract.ts',
  ])('refuses the excluded file %s', (file) => {
    expect(isRepoEdit(`/repo/${file}`, '/repo', identity)).toBe(false);
    expect(isRepoEdit(`C:\\repo\\${file.replaceAll('/', '\\')}`, 'C:\\repo', identity)).toBe(false);
  });

  describe('on disk (default realpath)', () => {
    let base: string;
    let repo: string;

    beforeAll(async () => {
      base = await mkdtemp(path.join(tmpdir(), 'agent-bus-tier-'));
      repo = path.join(base, 'repo');
      await mkdir(path.join(repo, 'src'), { recursive: true });
      await mkdir(path.join(base, 'outside'), { recursive: true });
      await writeFile(path.join(repo, 'src', 'a.ts'), 'x');
      // A junction on Windows (no admin needed), a directory link elsewhere.
      await symlink(path.join(base, 'outside'), path.join(repo, 'link'), 'junction');
    });

    afterAll(async () => {
      await rm(base, { recursive: true, force: true });
    });

    it('allows an existing or new file inside the repo', () => {
      expect(isRepoEdit(path.join(repo, 'src', 'a.ts'), repo)).toBe(true);
      expect(isRepoEdit(path.join(repo, 'src', 'new', 'b.ts'), repo)).toBe(true);
    });

    it('refuses a file reached through a link out of the repo', () => {
      expect(isRepoEdit(path.join(repo, 'link', 'a.ts'), repo)).toBe(false);
    });
  });
});

describe('classifyApproval', () => {
  const permission = (fields: Partial<HookInput>): HookInput => ({
    event: 'PermissionRequest',
    appSessionId: 'app-1',
    ...fields,
  });
  const classify = (platform: Platform, fields: Partial<HookInput>) =>
    classifyApproval(platform, permission(fields));

  it('approves an edit inside the repo root', () => {
    expect(
      classify('claude', { toolName: 'Edit', toolSummary: '/repo/src/a.ts', repoRoot: '/repo' }),
    ).toBe('approvable');
    expect(
      classify('claude', { toolName: 'Write', toolSummary: '/repo/src/b.ts', repoRoot: '/repo' }),
    ).toBe('approvable');
    expect(
      classify('claude', {
        toolName: 'MultiEdit',
        toolSummary: '/repo/src/a.ts',
        repoRoot: '/repo',
      }),
    ).toBe('approvable');
  });

  it('refuses an edit with no repo root, even with a cwd', () => {
    expect(
      classify('claude', { toolName: 'Edit', toolSummary: '/repo/src/a.ts', cwd: '/repo' }),
    ).toBe('deny_only');
  });

  it('refuses an excluded or escaping edit', () => {
    expect(
      classify('claude', {
        toolName: 'Edit',
        toolSummary: '/repo/package.json',
        repoRoot: '/repo',
      }),
    ).toBe('deny_only');
    expect(
      classify('claude', { toolName: 'Edit', toolSummary: '/etc/passwd', repoRoot: '/repo' }),
    ).toBe('deny_only');
  });

  it('approves safe shell commands only', () => {
    expect(classify('claude', { toolName: 'Bash', toolSummary: 'git status' })).toBe('approvable');
    expect(classify('claude', { toolName: 'PowerShell', toolSummary: 'npm test' })).toBe(
      'approvable',
    );
    expect(classify('claude', { toolName: 'Bash', toolSummary: 'git push' })).toBe('deny_only');
    expect(classify('claude', { toolName: 'Bash' })).toBe('deny_only');
  });

  it('refuses a summary past what the DM shows, or clipped', () => {
    expect(
      classify('claude', { toolName: 'Bash', toolSummary: `git log ${'a'.repeat(400)}` }),
    ).toBe('deny_only');
    expect(classify('claude', { toolName: 'Bash', toolSummary: 'git status…' })).toBe('deny_only');
    expect(
      classify('claude', {
        toolName: 'Edit',
        toolSummary: '/repo/src/a.ts…',
        repoRoot: '/repo',
      }),
    ).toBe('deny_only');
    expect(
      classify('claude', {
        toolName: 'Edit',
        toolSummary: '/repo/src/a.ts',
        repoRoot: '/repo…',
      }),
    ).toBe('deny_only');
  });

  it('refuses NotebookEdit (its path is not in the summary)', () => {
    expect(
      classify('claude', {
        toolName: 'NotebookEdit',
        toolSummary: '/repo/a.ipynb',
        repoRoot: '/repo',
      }),
    ).toBe('deny_only');
  });

  it('refuses every Codex edit and shell prompt', () => {
    expect(classify('codex', { toolName: 'shell', toolSummary: 'git status' })).toBe('deny_only');
    expect(classify('codex', { toolName: 'Bash', toolSummary: 'git status' })).toBe('deny_only');
    expect(
      classify('codex', { toolName: 'apply_patch', toolSummary: '/repo/a.ts', repoRoot: '/repo' }),
    ).toBe('deny_only');
  });

  it('refuses everything on Copilot', () => {
    expect(classify('copilot', { toolName: 'Bash', toolSummary: 'git status' })).toBe('deny_only');
    expect(classify('copilot', { toolName: 'mcp__agent-bus__ask_human' })).toBe('deny_only');
    expect(classify('copilot', { toolName: 'mcp__agent_bus__ask_human' })).toBe('deny_only');
    expect(classify('copilot', { toolName: 'mcp__agent-bus__list_quota' })).toBe('deny_only');
    expect(classify('copilot', { toolName: 'mcp__agent_bus__list_quota' })).toBe('deny_only');
  });

  it('refuses everything on Antigravity', () => {
    expect(classify('antigravity', { toolName: 'run_command', toolSummary: 'git status' })).toBe(
      'deny_only',
    );
    expect(classify('antigravity', { toolName: 'call_mcp_tool' })).toBe('deny_only');
    expect(classify('antigravity', { toolName: 'mcp__agent-bus__ask_human' })).toBe('deny_only');
    expect(classify('antigravity', { toolName: 'mcp__agent-bus__list_quota' })).toBe('deny_only');
  });

  it("approves agent-bus's own read and ask tools, matched exactly", () => {
    expect(classify('claude', { toolName: 'mcp__agent-bus__ask_human' })).toBe('approvable');
    expect(classify('claude', { toolName: 'mcp__agent-bus__report_usage' })).toBe('approvable');
    expect(classify('claude', { toolName: 'mcp__agent-bus__list_quota' })).toBe('approvable');
    expect(classify('codex', { toolName: 'mcp__agent_bus__check_inbox' })).toBe('approvable');
    expect(classify('codex', { toolName: 'mcp__agent_bus__list_tasks' })).toBe('approvable');
    expect(classify('codex', { toolName: 'mcp__agent_bus__list_quota' })).toBe('approvable');
    expect(classify('claude', { toolName: 'mcp__agent_bus__check_inbox' })).toBe('deny_only');
    expect(classify('claude', { toolName: 'mcp__agent_bus__list_quota' })).toBe('deny_only');
    expect(classify('codex', { toolName: 'mcp__agent-bus__check_inbox' })).toBe('deny_only');
    expect(classify('codex', { toolName: 'mcp__agent-bus__list_quota' })).toBe('deny_only');
    expect(classify('claude', { toolName: 'MCP__AGENT-BUS__ask_human' })).toBe('deny_only');
    expect(classify('claude', { toolName: 'mcp__agent-bus__ask_human ' })).toBe('deny_only');
  });

  it("refuses agent-bus's task, message and lease tools", () => {
    expect(classify('claude', { toolName: 'mcp__agent-bus__create_task' })).toBe('deny_only');
    expect(classify('claude', { toolName: 'mcp__agent-bus__update_task' })).toBe('deny_only');
    expect(classify('codex', { toolName: 'mcp__agent_bus__send_message' })).toBe('deny_only');
    expect(classify('claude', { toolName: 'mcp__agent-bus__claim_lease' })).toBe('deny_only');
    expect(classify('codex', { toolName: 'mcp__agent_bus__release_lease' })).toBe('deny_only');
  });

  it('refuses an edit when the repo root is the home folder', () => {
    const home = homedir();
    expect(
      classify('claude', {
        toolName: 'Write',
        toolSummary: path.join(home, 'notes.txt'),
        repoRoot: home,
      }),
    ).toBe('deny_only');
  });

  it('refuses an edit when the repo root is a filesystem root or above home', () => {
    const above = path.dirname(homedir());
    const root = path.parse(above).root;
    expect(
      classify('claude', {
        toolName: 'Write',
        toolSummary: path.join(root, 'a.ts'),
        repoRoot: root,
      }),
    ).toBe('deny_only');
    expect(
      classify('claude', {
        toolName: 'Edit',
        toolSummary: path.join(above, 'a.ts'),
        repoRoot: above,
      }),
    ).toBe('deny_only');
  });

  it('refuses other tools and a missing tool name', () => {
    expect(classify('claude', { toolName: 'WebFetch', toolSummary: 'https://x' })).toBe(
      'deny_only',
    );
    expect(classify('claude', { toolName: 'mcp__github__create_issue' })).toBe('deny_only');
    expect(classify('claude', { toolSummary: 'git status' })).toBe('deny_only');
    expect(
      classify('claude', {
        toolName: 'Bash',
        toolSummary: 'git status',
        message: 'mcp__agent-bus__ask_human',
      }),
    ).toBe('approvable');
    expect(classify('claude', { toolName: 'WebFetch', message: 'mcp__agent-bus__ask_human' })).toBe(
      'deny_only',
    );
  });
});

describe('worktreeRoot boundaries', () => {
  const winMain = 'C:\\repos\\app';
  const winWt = 'C:\\data\\worktrees\\app\\t-1';
  const posixMain = '/repos/app';
  const posixWt = '/data/worktrees/app/t-1';

  it('roots isRepoEdit strictly at worktreeRoot instead of repoRoot', () => {
    expect(isRepoEdit(`${winWt}\\src\\a.ts`, winMain, identity, winWt)).toBe(true);
    expect(isRepoEdit(`${winWt}\\tests\\a.test.ts`, winMain, identity, winWt)).toBe(true);
    expect(isRepoEdit(`${winWt}\\docs\\note.md`, winMain, identity, winWt)).toBe(true);
    expect(isRepoEdit(`${winWt}\\README.md`, winMain, identity, winWt)).toBe(true);
    expect(isRepoEdit(`${posixWt}/src/a.ts`, posixMain, identity, posixWt)).toBe(true);
    // Inside main repoRoot, outside worktreeRoot.
    expect(isRepoEdit(`${winMain}\\src\\a.ts`, winMain, identity, winWt)).toBe(false);
    expect(isRepoEdit(`${posixMain}/src/a.ts`, posixMain, identity, posixWt)).toBe(false);
    // Empty worktreeRoot fails closed rather than falling back to repoRoot.
    expect(isRepoEdit(`${posixMain}/src/a.ts`, posixMain, identity, '')).toBe(false);
  });

  it('refuses outside paths, .. traversal, prefix tricks, symlinks and too-wide worktree roots', () => {
    // Prefix tricks.
    expect(isRepoEdit(`${winWt}-other\\src\\a.ts`, winMain, identity, winWt)).toBe(false);
    expect(isRepoEdit(`${posixWt}2/src/a.ts`, posixMain, identity, posixWt)).toBe(false);
    // .. traversal (escaping and in-worktree).
    expect(isRepoEdit(`${posixWt}/../t-2/src/a.ts`, posixMain, identity, posixWt)).toBe(false);
    expect(isRepoEdit(`${posixWt}/src/../src/a.ts`, posixMain, identity, posixWt)).toBe(false);
    expect(isRepoEdit(`${winWt}\\..\\app\\src\\a.ts`, winMain, identity, winWt)).toBe(false);
    // Filename containing double dots (not a segment) stays allowed.
    expect(isRepoEdit(`${posixWt}/src/a..b.ts`, posixMain, identity, posixWt)).toBe(true);
    // Symlink escaping worktreeRoot into main checkout or outside.
    const toMain = (p: string): string =>
      p.replace(/^\/data\/worktrees\/app\/t-1\/src\/link/, `${posixMain}/src`);
    expect(isRepoEdit(`${posixWt}/src/link/a.ts`, posixMain, toMain, posixWt)).toBe(false);
    // Worktree root resolving to home folder or filesystem root.
    const home = homedir();
    const toHome = (p: string): string => (p === posixWt ? home : p.replace(posixWt, home));
    expect(isRepoEdit(`${posixWt}/src/a.ts`, posixMain, toHome, posixWt)).toBe(false);
    expect(isRepoEdit(`${home}/src/a.ts`, posixMain, identity, home)).toBe(false);
    // Clipped worktreeRoot: filePath is inside the clipped root, so only isClipped(worktreeRoot) rejects it.
    expect(isRepoEdit(`${posixWt}…/src/a.ts`, posixMain, identity, `${posixWt}…`)).toBe(false);
    expect(
      isRepoEdit(
        `/${'a'.repeat(SHOWN_CHARS)}/src/b.ts`,
        posixMain,
        identity,
        `/${'a'.repeat(SHOWN_CHARS)}`,
      ),
    ).toBe(false);
    // Control: the same paths one character shorter are accepted.
    expect(
      isRepoEdit(
        `/${'a'.repeat(SHOWN_CHARS - 1)}/src/b.ts`,
        posixMain,
        identity,
        `/${'a'.repeat(SHOWN_CHARS - 1)}`,
      ),
    ).toBe(true);
  });

  it('refuses a worktreeRoot that itself contains a .. segment', () => {
    for (const [file, root, main] of [
      // filePath has no .. segment and normalizes inside root, so only hasDotDotSegment(worktreeRoot) rejects these.
      ['/data/wt/src/a.ts', '/data/worktrees/../wt', posixMain],
      ['C:\\wt\\src\\a.ts', 'C:\\data\\..\\wt', winMain],
      ['/data/worktrees/../wt/src/a.ts', '/data/worktrees/../wt', posixMain],
      ['/data/worktrees/app/t-1/../t-1/src/a.ts', '/data/worktrees/app/t-1/..', posixMain],
      ['C:\\data\\..\\wt\\src\\a.ts', 'C:\\data\\..\\wt', winMain],
    ] as const) {
      expect(isRepoEdit(file, main, identity, root), root).toBe(false);
    }
    // Control: dotted names that are not segments stay allowed.
    expect(isRepoEdit('/data/wt..x/src/a.ts', posixMain, identity, '/data/wt..x')).toBe(true);
  });

  it('refuses a too-wide resolved root even when worktreeRoot is omitted (Phase 4 path)', () => {
    const home = homedir();
    const toHome = (p: string): string => p.replace(posixMain, home);
    expect(isRepoEdit(`${posixMain}/src/a.ts`, posixMain, toHome)).toBe(false);
    expect(isRepoEdit(`${posixMain}/src/a.ts`, posixMain, identity)).toBe(true);
  });

  it('roots classifyApproval strictly at worktreeRoot when passed, preserving Phase 4 when omitted', () => {
    const input: HookInput = {
      event: 'PermissionRequest',
      appSessionId: 'app-1',
      toolName: 'Edit',
      toolSummary: `${posixMain}/src/a.ts`,
      repoRoot: posixMain,
    };
    expect(classifyApproval('claude', input)).toBe('approvable');
    expect(classifyApproval('claude', input, posixWt)).toBe('deny_only');
    expect(classifyApproval('claude', input, '')).toBe('deny_only');
    expect(
      classifyApproval('claude', { ...input, toolSummary: `${posixWt}/src/a.ts` }, posixWt),
    ).toBe('approvable');
    expect(
      isRepoEdit(
        `${posixWt}/src/a.ts`,
        posixMain,
        () => {
          throw new Error('ENOENT');
        },
        posixWt,
      ),
    ).toBe(false);
  });

  describe('on disk with junction/symlink', () => {
    let base: string;
    let mainRepo: string;
    let worktree: string;

    beforeAll(async () => {
      base = await mkdtemp(path.join(tmpdir(), 'agent-bus-wt-tier-'));
      mainRepo = path.join(base, 'main');
      worktree = path.join(base, 'wt');
      await mkdir(path.join(mainRepo, 'src'), { recursive: true });
      await mkdir(path.join(worktree, 'src'), { recursive: true });
      await writeFile(path.join(mainRepo, 'src', 'a.ts'), 'main');
      await writeFile(path.join(worktree, 'src', 'a.ts'), 'wt');
      await symlink(path.join(mainRepo, 'src'), path.join(worktree, 'src', 'link'), 'junction');
    });

    afterAll(async () => {
      await rm(base, { recursive: true, force: true });
    });

    it('allows files inside worktree and denies main checkout or link into main checkout', () => {
      expect(
        classifyApproval(
          'claude',
          {
            event: 'PermissionRequest',
            appSessionId: 'app-1',
            toolName: 'Edit',
            toolSummary: path.join(worktree, 'src', 'a.ts'),
            repoRoot: mainRepo,
          },
          worktree,
        ),
      ).toBe('approvable');
      expect(isRepoEdit(path.join(mainRepo, 'src', 'a.ts'), mainRepo, undefined, worktree)).toBe(
        false,
      );
      expect(
        isRepoEdit(path.join(worktree, 'src', 'link', 'a.ts'), mainRepo, undefined, worktree),
      ).toBe(false);
    });
  });
});

describe('ACP tool maps and classifyAcpApproval', () => {
  const wt = 'C:\\data\\worktrees\\app\\t-1';
  const busMeta = (tool: string, serverName = 'agent-bus', source = 'dynamic') => ({
    claudeCode: {
      toolName: `mcp__agent-bus__${tool}`,
      mcpServer: { name: serverName, source },
    },
  });

  it('matches verified #178 Claude tool sets and keeps unverified CLIs empty', () => {
    expect([...ACP_EDIT_TOOLS.claude].sort()).toEqual(['Edit', 'Write']);
    expect([...ACP_SHELL_TOOLS.claude].sort()).toEqual(['Bash', 'PowerShell']);
    expect(ACP_OWN_APPROVABLE_TOOLS.claude.size).toBe(9);
    for (const platform of ['codex', 'copilot', 'antigravity'] as const) {
      expect(ACP_EDIT_TOOLS[platform].size).toBe(0);
      expect(ACP_SHELL_TOOLS[platform].size).toBe(0);
      expect(ACP_OWN_APPROVABLE_TOOLS[platform].size).toBe(0);
    }
  });

  it('classifies Claude Write and Edit from rawInput.file_path (never title/content)', () => {
    const opts = { worktreeRoot: wt, realpath: identity };
    expect(
      classifyAcpApproval(
        'claude',
        {
          name: 'Write',
          kind: 'edit',
          title: 'Write src\\new.ts',
          rawInput: { file_path: `${wt}\\src\\new.ts`, content: 'hi' },
        },
        opts,
      ),
    ).toBe('approvable');
    expect(
      classifyAcpApproval(
        'claude',
        {
          name: 'Edit',
          kind: 'edit',
          title: 'Edit src\\a.ts',
          rawInput: { file_path: `${wt}\\src\\a.ts`, old_string: 'a', new_string: 'b' },
        },
        opts,
      ),
    ).toBe('approvable');
    // Write path alias fallback only when file_path is absent.
    expect(
      classifyAcpApproval(
        'claude',
        { name: 'Write', kind: 'edit', rawInput: { path: `${wt}\\src\\alias.ts`, content: 'hi' } },
        opts,
      ),
    ).toBe('approvable');
    expect(
      classifyAcpApproval(
        'claude',
        { name: 'Write', kind: 'edit', rawInput: { file_path: 42, path: `${wt}\\src\\alias.ts` } },
        opts,
      ),
    ).toBe('deny_only');
    expect(
      classifyAcpApproval(
        'claude',
        {
          name: 'Write',
          kind: 'edit',
          rawInput: { file_path: undefined, path: `${wt}\\src\\alias.ts` },
        },
        opts,
      ),
    ).toBe('deny_only');
    // Edit never accepts path alias.
    expect(
      classifyAcpApproval(
        'claude',
        { name: 'Edit', kind: 'edit', rawInput: { path: `${wt}\\src\\a.ts` } },
        opts,
      ),
    ).toBe('deny_only');
  });

  it('denies unverified edit tools, wrong shapes, excluded/outside paths, _meta, and clipped inputs', () => {
    const opts = { worktreeRoot: wt, realpath: identity };
    const longPath = `${wt}\\docs\\${'a'.repeat(SHOWN_CHARS)}.md`;
    for (const tc of [
      { name: 'MultiEdit', kind: 'edit', rawInput: { file_path: `${wt}\\src\\a.ts` } },
      { name: 'NotebookEdit', kind: 'edit', rawInput: { file_path: `${wt}\\docs\\a.ipynb` } },
      { name: 'Write', kind: 'execute', rawInput: { file_path: `${wt}\\src\\a.ts` } },
      { name: 'Write', kind: 'edit', title: `${wt}\\src\\a.ts`, rawInput: {} },
      { name: 'Write', kind: 'edit', rawInput: { file_path: 'src\\a.ts' } },
      { name: 'Write', kind: 'edit', rawInput: { file_path: `${wt}\\.env` } },
      { name: 'Edit', kind: 'edit', rawInput: { file_path: `${wt}\\package.json` } },
      { name: 'Edit', kind: 'edit', rawInput: { file_path: `${wt}\\scripts\\build.cjs` } },
      { name: 'Edit', kind: 'edit', rawInput: { file_path: `${wt}\\.github\\workflows\\ci.yml` } },
      { name: 'Write', kind: 'edit', rawInput: { file_path: `${wt}\\.claude\\settings.json` } },
      { name: 'Write', kind: 'edit', rawInput: { file_path: `${wt}\\.git\\config` } },
      { name: 'Write', kind: 'edit', rawInput: { file_path: 'C:\\outside\\a.ts' } },
      { name: 'Write', kind: 'edit', rawInput: { file_path: `${wt}-other\\src\\a.ts` } },
      { name: 'Write', kind: 'edit', rawInput: { file_path: `${wt}\\src\\a.ts…` } },
      { name: 'Write', kind: 'edit', rawInput: { file_path: longPath } },
      {
        name: 'Write',
        kind: 'edit',
        _meta: { claudeCode: { parentToolUseId: 'tu-1' } },
        rawInput: { file_path: `${wt}\\src\\a.ts` },
      },
      {
        name: 'Write',
        kind: 'edit',
        _meta: { claudeCode: { mcpServer: { name: 'other', source: 'dynamic' } } },
        rawInput: { file_path: `${wt}\\src\\a.ts` },
      },
      { name: 'Write', kind: 'edit', _meta: null, rawInput: { file_path: `${wt}\\src\\a.ts` } },
    ]) {
      expect(classifyAcpApproval('claude', tc, opts), JSON.stringify(tc)).toBe('deny_only');
    }
    // Missing or empty worktreeRoot fails closed.
    expect(
      classifyAcpApproval('claude', {
        name: 'Write',
        kind: 'edit',
        rawInput: { file_path: `${wt}\\src\\a.ts` },
      }),
    ).toBe('deny_only');
    expect(
      classifyAcpApproval(
        'claude',
        { name: 'Write', kind: 'edit', rawInput: { file_path: `${wt}\\src\\a.ts` } },
        { worktreeRoot: '', realpath: identity },
      ),
    ).toBe('deny_only');
  });

  it('classifies Claude Bash and PowerShell from rawInput.command only', () => {
    for (const name of ['Bash', 'PowerShell'] as const) {
      expect(
        classifyAcpApproval('claude', {
          name,
          kind: 'execute',
          rawInput: { command: 'npm test', description: 'run tests' },
        }),
      ).toBe('approvable');
      expect(
        classifyAcpApproval('claude', {
          name,
          kind: 'execute',
          rawInput: { command: 'git status' },
        }),
      ).toBe('approvable');
      for (const bad of [
        { name, kind: 'execute', rawInput: { command: 'git status && npm test' } },
        { name, kind: 'execute', rawInput: { command: 'git status; npm test' } },
        { name, kind: 'execute', rawInput: { command: 'npm test | cat' } },
        { name, kind: 'execute', rawInput: { command: 'echo hi > out.txt' } },
        { name, kind: 'execute', rawInput: { command: 'git push' } },
        { name, kind: 'execute', rawInput: { command: `git log ${'a'.repeat(SHOWN_CHARS)}` } },
        { name, kind: 'execute', rawInput: { command: 'git status…' } },
        { name, kind: 'execute', rawInput: { command_description: 'git status' } },
        { name, kind: 'execute', title: 'git status', rawInput: {} },
        { name, kind: 'execute', rawInput: { command: '' } },
        { name, kind: 'edit', rawInput: { command: 'git status' } },
        {
          name,
          kind: 'execute',
          _meta: { claudeCode: { parentToolUseId: 'tu-1' } },
          rawInput: { command: 'git status' },
        },
      ]) {
        expect(classifyAcpApproval('claude', bad), JSON.stringify(bad)).toBe('deny_only');
      }
    }
  });

  it('fails closed on forged platforms and malformed toolCall shapes', () => {
    const good = { name: 'Bash', kind: 'execute', rawInput: { command: 'git status' } };
    expect(classifyAcpApproval('claude', good)).toBe('approvable');
    for (const platform of ['toString', 'constructor', '__proto__', 'hasOwnProperty']) {
      expect(classifyAcpApproval(platform as Platform, good), platform).toBe('deny_only');
    }
    for (const bad of [null, undefined, [], [good], 'Bash', 42, true]) {
      expect(classifyAcpApproval('claude', bad), JSON.stringify(bad)).toBe('deny_only');
    }
    for (const name of [undefined, null, 7, ['Bash'], {}]) {
      expect(classifyAcpApproval('claude', { ...good, name }), String(name)).toBe('deny_only');
    }
    for (const rawInput of [undefined, null, [], ['git status'], 'git status', 5]) {
      expect(classifyAcpApproval('claude', { ...good, rawInput }), String(rawInput)).toBe(
        'deny_only',
      );
    }
  });

  it('denies Write with an empty file_path even when a path alias is present', () => {
    const opts = { worktreeRoot: wt, realpath: identity };
    expect(
      classifyAcpApproval(
        'claude',
        { name: 'Write', kind: 'edit', rawInput: { file_path: '', path: `${wt}\\src\\a.ts` } },
        opts,
      ),
    ).toBe('deny_only');
    expect(
      classifyAcpApproval('claude', { name: 'Write', kind: 'edit', rawInput: { path: '' } }, opts),
    ).toBe('deny_only');
  });

  it('classifies Claude agent-bus MCP tools strictly via _meta.claudeCode', () => {
    for (const tool of [
      'register',
      'notify_human',
      'check_inbox',
      'ask_human',
      'wait_for_reply',
      'list_agents',
      'list_quota',
      'list_tasks',
      'report_usage',
    ]) {
      expect(
        classifyAcpApproval('claude', {
          name: 'ignored',
          title: 'ignored',
          rawInput: {},
          _meta: busMeta(tool),
        }),
        tool,
      ).toBe('approvable');
    }
    for (const tool of [
      'create_task',
      'update_task',
      'send_message',
      'claim_lease',
      'release_lease',
      'list_task_usage',
      'create_tasks',
      'claim_task',
      'orchestrator_lock',
      'queue_work',
      'update_work',
      'list_work',
    ]) {
      expect(classifyAcpApproval('claude', { name: 'agent-bus', _meta: busMeta(tool) }), tool).toBe(
        'deny_only',
      );
    }
    expect(
      classifyAcpApproval('claude', { _meta: busMeta('ask_human', 'agent-bus', 'project') }),
    ).toBe('deny_only');
    expect(classifyAcpApproval('claude', { _meta: busMeta('ask_human', 'other', 'dynamic') })).toBe(
      'deny_only',
    );
    expect(
      classifyAcpApproval('claude', {
        name: 'mcp__agent-bus__ask_human',
        title: 'agent-bus: ask_human',
      }),
    ).toBe('deny_only');
  });

  it('keeps codex, copilot and antigravity ACP payloads deny_only', () => {
    const opts = { worktreeRoot: wt, realpath: identity };
    for (const platform of ['codex', 'copilot', 'antigravity'] as const) {
      expect(
        classifyAcpApproval(
          platform,
          { name: 'Write', kind: 'edit', rawInput: { file_path: `${wt}\\src\\a.ts` } },
          opts,
        ),
      ).toBe('deny_only');
      expect(
        classifyAcpApproval(
          platform,
          { name: 'Bash', kind: 'execute', rawInput: { command: 'git status' } },
          opts,
        ),
      ).toBe('deny_only');
      expect(classifyAcpApproval(platform, { _meta: busMeta('ask_human') }, opts)).toBe(
        'deny_only',
      );
    }
  });
});

describe('bypass-flag ban', () => {
  const BANNED_RE = /--(?:yolo|dangerously-skip-permissions|allow-all|auto-approve)\b/i;

  function listFiles(dir: string): string[] {
    const files: string[] = [];
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...listFiles(full));
      else files.push(full);
    }
    return files;
  }

  it('bans all bypass flags across src/ except the single canonical list in spawn.ts', () => {
    expect(BANNED_BYPASS_FLAGS).toEqual([
      '--yolo',
      '--dangerously-skip-permissions',
      '--allow-all',
      '--auto-approve',
    ]);
    const srcRoot = path.join(process.cwd(), 'src');
    const spawnFile = path.join(srcRoot, 'broker', 'workers', 'spawn.ts');
    const canonicalBlock =
      "export const BANNED_BYPASS_FLAGS = Object.freeze([\n  '--yolo',\n  '--dangerously-skip-permissions',\n  '--allow-all',\n  '--auto-approve',\n] as const);";
    const files = listFiles(srcRoot);
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      let text = readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      if (file === spawnFile) {
        const parts = text.split(canonicalBlock);
        expect(parts).toHaveLength(2);
        text = parts.join('');
      }
      expect(BANNED_RE.test(text), path.relative(process.cwd(), file)).toBe(false);
    }
  });

  it('rejects bypass flags at runtime in assertNoBypassFlags, helperInvocation, and AcpWorkerAdapter', async () => {
    expect(() => assertNoBypassFlags(['acp', '--acp', '--version'])).not.toThrow();
    for (const flag of BANNED_BYPASS_FLAGS) {
      for (const arg of [flag, flag.toUpperCase(), `${flag}=true`, ` ${flag}`]) {
        expect(() => assertNoBypassFlags([arg]), arg).toThrow(/banned bypass flag/i);
      }
      expect(() =>
        helperInvocation(
          { file: 'C:\\tools\\claude.exe', args: [flag] },
          { cwd: 'C:\\wt', env: {} },
          'C:\\Windows',
        ),
      ).toThrow(/banned bypass flag/i);
      let spawned = false;
      const adapter = new AcpWorkerAdapter({
        profile: PROFILES.claude,
        command: {
          platform: 'claude',
          file: process.execPath,
          args: [flag],
          extraEnv: {},
          verified: true,
        },
        env: workerEnv('claude'),
        spawn: (command, options) => {
          spawned = true;
          return directSpawn(command, options);
        },
      });
      await expect(
        adapter.start({
          cwd: process.cwd(),
          mode: 'read_only',
          mcpServers: [],
          ownToken: 'abk_test-token',
          secrets: ['abk_test-token'],
        }),
      ).rejects.toMatchObject({
        name: 'WorkerFailure',
        reason: 'refused',
        message: expect.stringMatching(/banned bypass flag/i) as unknown,
      });
      expect(spawned).toBe(false);
    }
  });
});
