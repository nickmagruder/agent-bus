import { readFileSync } from 'node:fs';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  classifyApproval,
  isRepoEdit,
  isSafeCommand,
  SHOWN_CHARS,
} from '../../src/broker/approval-tier.ts';
import type { HookInput } from '../../src/broker/service.ts';
import type { Platform } from '../../src/shared/platform.ts';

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

  it('refuses every Codex edit and shell prompt until the live check', () => {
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
