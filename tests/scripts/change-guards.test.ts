// Tests for the CI change-guard rules. Canonical copy: clankers
// templates/change-guards/. Copy it verbatim; a repo that keeps tests
// elsewhere changes only the import path and SCRIPT below (agent-bus keeps it
// in tests/scripts/ for its vitest include).

import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  checkDiff,
  DEFAULT_CONFIG,
  OVERRIDE,
  parseDiff,
  SIZE_WARNING,
} from '../../scripts/change-guards-rules.ts';

const SCRIPT = resolve(import.meta.dirname, '../../scripts/change-guards.ts');

/** A one-file unified diff with the given added and removed lines. */
function diffOf(path: string, added: string[], removed: string[] = []) {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    ...removed.map((l) => `-${l}`),
    ...added.map((l) => `+${l}`),
  ].join('\n');
}

describe('checkDiff', () => {
  it('passes ordinary code and test changes', () => {
    const diff =
      diffOf('lib/x.ts', ['export const x = 1']) +
      '\n' +
      diffOf('lib/__tests__/x.test.ts', ["it('works', () => expect(x).toBe(1))"]);
    expect(checkDiff(diff).problems).toEqual([]);
  });

  it('flags focused and skipped tests', () => {
    for (const line of [
      "it.only('a', () => {})",
      "describe.skip('b', () => {})",
      "xit('c', () => {})",
    ]) {
      expect(checkDiff(diffOf('lib/__tests__/x.test.ts', [line])).problems).toHaveLength(1);
    }
  });

  it('ignores .skip outside test files', () => {
    expect(checkDiff(diffOf('lib/list.ts', ['const rest = list.skip(1)'])).problems).toEqual([]);
  });

  it('flags eslint-disable and TypeScript suppressions anywhere in code', () => {
    expect(
      checkDiff(diffOf('components/A.tsx', ['// eslint-disable-next-line no-console'])).problems,
    ).toHaveLength(1);
    expect(
      checkDiff(diffOf('lib/a.ts', ['// @ts-expect-error wrong types'])).problems,
    ).toHaveLength(1);
    expect(checkDiff(diffOf('lib/a.ts', ['// @ts-ignore'])).problems).toHaveLength(1);
  });

  it('flags oxlint-disable comments anywhere in code', () => {
    for (const line of [
      '/* oxlint-disable */',
      '// oxlint-disable-next-line no-console',
      'run() // oxlint-disable-line typescript/no-floating-promises',
    ]) {
      expect(checkDiff(diffOf('lib/a.ts', [line])).problems).toHaveLength(1);
    }
  });

  it('ignores Markdown that mentions the patterns', () => {
    expect(
      checkDiff(diffOf('AGENTS.md', ['Never add `it.only` or `@ts-ignore`.'])).problems,
    ).toEqual([]);
  });

  it('flags a net loss of assertions in a test file', () => {
    const diff = diffOf(
      'lib/__tests__/x.test.ts',
      ['expect(a).toBe(1)'],
      ['expect(a).toBe(1)', 'expect(b).toBe(2)'],
    );
    expect(checkDiff(diff).problems).toEqual([
      'lib/__tests__/x.test.ts: removes 1 assertion(s) net',
    ]);
  });

  it('allows moving or rewriting assertions without losing any', () => {
    const diff = diffOf('lib/__tests__/x.test.ts', ['expect(b).toEqual(2)'], ['expect(b).toBe(2)']);
    expect(checkDiff(diff).problems).toEqual([]);
  });

  it('flags assertions lost by deleting a test file', () => {
    const diff = [
      'diff --git a/lib/__tests__/gone.test.ts b/lib/__tests__/gone.test.ts',
      'deleted file mode 100644',
      '--- a/lib/__tests__/gone.test.ts',
      '+++ /dev/null',
      '@@ -1,2 +0,0 @@',
      "-it('a', () => expect(1).toBe(1))",
      '-',
    ].join('\n');
    expect(checkDiff(diff).problems).toEqual([
      'lib/__tests__/gone.test.ts: removes 1 assertion(s) net',
    ]);
  });

  it('pins the size warning at 1,000 changed lines', () => {
    expect(SIZE_WARNING).toBe(1000);
  });

  it('counts changed lines without lockfiles or generated code', () => {
    const big = Array.from({ length: SIZE_WARNING + 1 }, (_, i) => `line ${i}`);
    expect(checkDiff(diffOf('package-lock.json', big)).changedLines).toBe(0);
    expect(checkDiff(diffOf('frontend/package-lock.json', big)).changedLines).toBe(0);
    expect(checkDiff(diffOf('lib/graphql/__generated__/types.ts', big)).changedLines).toBe(0);
    expect(checkDiff(diffOf('lib/big.ts', big)).changedLines).toBe(SIZE_WARNING + 1);
  });

  it('leaves snapshots out of the size count, but not other files beside them', () => {
    expect(
      checkDiff(diffOf('lib/__tests__/__snapshots__/x.test.ts.snap', ['a'])).changedLines,
    ).toBe(0);
    expect(checkDiff(diffOf('lib/__snapshots__/helper.ts', ['a'])).changedLines).toBe(1);
    expect(checkDiff(diffOf('lib/notes.snap', ['a'])).changedLines).toBe(1);
  });

  it('leaves renamed files out of the size count, but still checks them', () => {
    const lines = ['expect(a).toBe(1)', 'expect(b).toBe(2)'];
    const diff = [diffOf('lib/x.test.ts', [], lines), diffOf('lib/x.old.ts', lines)].join('\n');
    const renamed = new Set(['lib/x.test.ts', 'lib/x.old.ts']);
    expect(checkDiff(diff, DEFAULT_CONFIG, renamed)).toEqual({
      problems: ['lib/x.test.ts: removes 2 assertion(s) net'],
      changedLines: 0,
    });
    expect(checkDiff(diff).changedLines).toBe(4);
  });

  it('skips generated code, which carries its own suppressions', () => {
    expect(
      checkDiff(diffOf('lib/graphql/__generated__/types.ts', ['/* eslint-disable */'])).problems,
    ).toEqual([]);
  });

  it('treats hunk lines that look like headers as content', () => {
    // A removed `-- note` shows as `--- note`; an added `++ x` as `+++ x`.
    const diff = diffOf('lib/__tests__/x.test.ts', ['++ x', 'it.only("a", () => {})'], ['-- note']);
    expect(parseDiff(diff)).toEqual([
      {
        path: 'lib/__tests__/x.test.ts',
        added: ['++ x', 'it.only("a", () => {})'],
        removed: ['-- note'],
      },
    ]);
    expect(checkDiff(diff).problems).toHaveLength(1);
  });

  it('leaves the guard files themselves alone, wherever they live', () => {
    for (const path of [
      'scripts/change-guards-rules.ts',
      'scripts/change-guards.config.ts',
      'scripts/__tests__/change-guards.test.ts',
      'tests/scripts/change-guards.test.ts',
    ]) {
      expect(checkDiff(diffOf(path, ['/it.only/', '// @ts-ignore'])).problems).toEqual([]);
    }
  });

  it('still checks a same-named file elsewhere, and the guard tests for lost assertions', () => {
    expect(
      checkDiff(diffOf('src/feature/change-guards.test.ts', ["it.only('a', () => {})"])).problems,
    ).toHaveLength(1);
    expect(
      checkDiff(diffOf('scripts/__tests__/change-guards.test.ts', [], ['expect(a).toBe(1)']))
        .problems,
    ).toEqual(['scripts/__tests__/change-guards.test.ts: removes 1 assertion(s) net']);
  });

  it('flags conditional and concurrent skips', () => {
    for (const line of [
      "it.skipIf(ci)('a', () => {})",
      "describe.runIf(local)('b', () => {})",
      "test.concurrent.only('c', () => {})",
    ]) {
      expect(checkDiff(diffOf('lib/__tests__/x.test.ts', [line])).problems).toHaveLength(1);
    }
  });
});

describe('checkDiff with a repo config', () => {
  const config = { generated: [/^lib\/generated\//], testDirs: ['tests', '__tests__'] };

  it('treats every file under a configured test folder as a test', () => {
    expect(
      checkDiff(diffOf('tests/x.ts', ["it.only('a', () => {})"]), config).problems,
    ).toHaveLength(1);
    expect(checkDiff(diffOf('tests/x.ts', ["it.only('a', () => {})"])).problems).toEqual([]);
  });

  it('skips the configured generated paths, and lockfiles always', () => {
    const big = Array.from({ length: 3 }, (_, i) => `line ${i}`);
    expect(checkDiff(diffOf('lib/generated/prisma.ts', big), config).changedLines).toBe(0);
    expect(checkDiff(diffOf('lib/generated/prisma.ts', big), DEFAULT_CONFIG).changedLines).toBe(3);
    expect(checkDiff(diffOf('uv.lock', big), config).changedLines).toBe(0);
    expect(checkDiff(diffOf('bun.lock', big), config).changedLines).toBe(0);
  });

  it('gives the same answer for every file when a generated regex has the g flag', () => {
    const global = { generated: [/^gen\//g], testDirs: [] };
    const diff = [1, 2, 3].map((i) => diffOf(`gen/${i}.ts`, ['x'])).join('\n');
    expect(checkDiff(diff, global).changedLines).toBe(0);
  });

  it('treats Python files under a configured test folder as tests', () => {
    expect(
      checkDiff(diffOf('backend/tests/helpers.py', ['    pytest.skip("later")']), config).problems,
    ).toHaveLength(1);
  });

  it('allows a repo with no test folders', () => {
    const none = { generated: [], testDirs: [] };
    expect(checkDiff(diffOf('lib/x.ts', ["it.only('a', () => {})"]), none).problems).toEqual([]);
    expect(
      checkDiff(diffOf('lib/x.test.ts', ["it.only('a', () => {})"]), none).problems,
    ).toHaveLength(1);
  });
});

describe('checkDiff on Python', () => {
  it('flags skipped and expected-to-fail tests in pytest files', () => {
    for (const line of [
      '@pytest.mark.skip(reason="flaky")',
      '@pytest.mark.xfail',
      '    pytest.skip("later")',
      '@unittest.skip("later")',
    ]) {
      expect(checkDiff(diffOf('backend/test_app.py', [line])).problems).toHaveLength(1);
    }
  });

  it('flags noqa and type-ignore comments anywhere in Python code', () => {
    expect(checkDiff(diffOf('backend/app.py', ['import os  # noqa: F401'])).problems).toHaveLength(
      1,
    );
    expect(checkDiff(diffOf('backend/app.py', ['x = f()  # type: ignore'])).problems).toHaveLength(
      1,
    );
  });

  it('leaves ordinary Python alone, and JS rules off Python files', () => {
    expect(
      checkDiff(diffOf('backend/app.py', ['def skip(rows): return rows[1:]', '// eslint-disable']))
        .problems,
    ).toEqual([]);
  });

  it('flags a net loss of assert statements in a pytest file', () => {
    const diff = diffOf(
      'backend/test_app.py',
      ['    assert a == 1'],
      ['    assert a == 1', '    assert b == 2', '    self.assertEqual(c, 3)'],
    );
    expect(checkDiff(diff).problems).toEqual(['backend/test_app.py: removes 2 assertion(s) net']);
  });

  it('does not count asserts in non-test Python files', () => {
    expect(checkDiff(diffOf('backend/app.py', [], ['    assert rows'])).problems).toEqual([]);
  });
});

describe('parseDiff', () => {
  it('splits files and their added and removed lines', () => {
    const files = parseDiff(diffOf('a.ts', ['new'], ['old']));
    expect(files).toEqual([{ path: 'a.ts', added: ['new'], removed: ['old'] }]);
  });

  it('drops the tab git puts after a path with a space', () => {
    const header = 'diff --git a/a b.ts b/a b.ts\n--- a/a b.ts\t\n+++ b/a b.ts\t\n@@ -1 +1 @@';
    expect(parseDiff(`${header}\n-old\n+new`)).toEqual([
      { path: 'a b.ts', added: ['new'], removed: ['old'] },
    ]);
  });
});

describe('OVERRIDE', () => {
  it('matches a Test-guard trailer with a reason only', () => {
    expect(OVERRIDE.test('Fix x\n\nTest-guard: the old test asserted a bug')).toBe(true);
    expect(OVERRIDE.test('Fix x\n\nTest-guard:')).toBe(false);
  });
});

describe('change-guards.ts in a repo whose default branch is master', () => {
  let repo = '';

  // Without the variables a hook or CI sets, which would point git or the
  // guards at the real repo. NODE_ENV is named because Next.js types require it.
  const cleanEnv = {
    NODE_ENV: process.env.NODE_ENV,
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => !/^(GIT|GITHUB|GUARDS)_/i.test(name)),
    ),
  };
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: repo, env: cleanEnv, stdio: 'pipe' });

  function commit(file: string, content: string) {
    writeFileSync(join(repo, file), content);
    git('add', '.');
    git('commit', '--quiet', '--message', `Add ${file}`);
  }

  function runGuards(env: Record<string, string> = {}) {
    const run = spawnSync(process.execPath, [SCRIPT], {
      cwd: repo,
      env: { ...cleanEnv, ...env },
      encoding: 'utf8',
    });
    return { status: run.status, output: run.stdout + run.stderr };
  }

  const setOriginHead = () =>
    git('symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/master');

  // A branch that adds a suppression, one commit after master.
  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), 'change-guards-'));
    git('init', '--quiet', '--initial-branch=master');
    git('config', 'user.name', 'Test');
    git('config', 'user.email', 'test@example.com');
    git('config', 'commit.gpgsign', 'false');
    git('config', 'core.hooksPath', join(repo, 'no-hooks'));
    commit('a.ts', 'export const a = 1\n');
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    git('switch', '--quiet', '--create', 'feature');
    commit('b.ts', '// oxlint-disable-next-line no-console\n');
  }, 30_000);

  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  it('compares with the branch origin/HEAD points at', () => {
    setOriginHead();
    const { status, output } = runGuards();
    expect(output).toContain('::error::b.ts: adds a');
    expect(status).toBe(1);
  }, 30_000);

  it('compares with GUARDS_BASE when origin/HEAD is not set, as in CI', () => {
    git('switch', '--quiet', '--detach');
    const { status, output } = runGuards({
      GUARDS_BASE: 'master',
      GITHUB_REF: 'refs/pull/1/merge',
    });
    expect(output).toContain('::error::b.ts: adds a');
    expect(status).toBe(1);
  }, 30_000);

  it('counts a file that only moved as no change, and an edited one in full', () => {
    git('switch', '--quiet', '--create', 'moves', 'master');
    git('mv', 'a.ts', 'moved.ts');
    git('commit', '--quiet', '--message', 'Move a.ts');
    expect(runGuards({ GUARDS_BASE: 'master' }).output).toContain('ok (0 changed lines)');
    commit('moved.ts', 'export const a = 2\n');
    expect(runGuards({ GUARDS_BASE: 'master' }).output).toContain('ok (2 changed lines)');
  }, 30_000);

  // Git writes these paths differently in a patch than in a list of names.
  it.each(['has space.ts', 'caf\u00e9.ts'])(
    'handles the path "%s" like any other',
    (name) => {
      git('switch', '--quiet', 'master');
      commit(name, 'export const c = 1\n');
      git('update-ref', 'refs/remotes/origin/master', 'HEAD');
      git('switch', '--quiet', '--create', 'odd-paths');
      git('mv', name, `moved ${name}`);
      git('commit', '--quiet', '--message', 'Move it');
      mkdirSync(join(repo, '__snapshots__'));
      commit(`__snapshots__/${name}.snap`, 'exports[`x 1`] = `1`;\n');
      expect(runGuards({ GUARDS_BASE: 'master' }).output).toContain('ok (0 changed lines)');
      commit(`new ${name}`, '// eslint-disable-next-line no-console\n');
      const { status, output } = runGuards({ GUARDS_BASE: 'master' });
      expect(output).toContain(`::error::new ${name}: adds a`);
      expect(status).toBe(1);
    },
    30_000,
  );

  it('fails when a test file is renamed to a name that is not a test', () => {
    git('switch', '--quiet', 'master');
    commit('c.test.ts', "it('c', () => expect(1).toBe(1))\n");
    git('update-ref', 'refs/remotes/origin/master', 'HEAD');
    git('switch', '--quiet', '--create', 'hide-test');
    git('mv', 'c.test.ts', 'c.old.ts');
    git('commit', '--quiet', '--message', 'Rename c.test.ts');
    const { status, output } = runGuards({ GUARDS_BASE: 'master' });
    expect(output).toContain('::error::c.test.ts: removes 1 assertion(s) net');
    expect(status).toBe(1);
  }, 30_000);

  it('only warns on the default branch', () => {
    const { status, output } = runGuards({
      GUARDS_BASE: 'master',
      GITHUB_REF: 'refs/heads/master',
    });
    expect(output).toContain('::warning::b.ts: adds a');
    expect(status).toBe(0);
  }, 30_000);

  it('fails when nothing names the default branch', () => {
    // An empty value is what CI passes when its expression finds nothing.
    for (const { status, output } of [runGuards(), runGuards({ GUARDS_BASE: '' })]) {
      expect(output).toContain('::error::change-guards: no default branch');
      expect(status).toBe(1);
    }
  }, 30_000);

  it('fails when GUARDS_BASE is HEAD, which a detached checkout would match', () => {
    setOriginHead();
    git('switch', '--quiet', '--detach');
    const { status, output } = runGuards({ GUARDS_BASE: 'HEAD' });
    expect(output).toContain('::error::change-guards: no default branch');
    expect(status).toBe(1);
  }, 30_000);

  it('fails when GUARDS_BASE is not on origin, even with origin/HEAD set', () => {
    setOriginHead();
    const { status, output } = runGuards({ GUARDS_BASE: 'main' });
    expect(output).toContain('::error::change-guards: origin/main');
    expect(status).toBe(1);
  }, 30_000);
});
