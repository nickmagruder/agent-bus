// CI change guards, run by the `check` job as `node scripts/change-guards.ts`.
// On a branch, fails when the branch adds a focused or skipped test, a lint or
// type-checker suppression comment (eslint-disable, oxlint-disable, @ts-ignore,
// noqa, type: ignore), or removes test assertions on net, and warns when it
// changes more than SIZE_WARNING lines. A commit on the branch with a
// `Test-guard: <reason>` line turns the failures into warnings, for changes
// that really need one (say why in the PR too). On the default branch it only
// warns: the PR was already gated and reviewed, and a failure there would block
// the deploy.
//
// The default branch is GUARDS_BASE (a name such as `master`) if set, otherwise
// the one origin/HEAD points at. CI sets GUARDS_BASE, because actions/checkout
// doesn't promise an origin/HEAD. With neither, or no such branch on origin,
// the run fails.
// Rules: change-guards-rules.ts. This repo's settings: change-guards.config.ts.
//
// Canonical copy: clankers templates/change-guards/. Copy it verbatim.

import { execFileSync } from 'node:child_process';
import { checkDiff, OVERRIDE, SIZE_WARNING } from './change-guards-rules.ts';
import config from './change-guards.config.ts';

const git = (...args: string[]) =>
  execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

/** Like `git`, but returns '' when git exits with an error, and prints nothing. */
function tryGit(...args: string[]) {
  try {
    return execFileSync('git', args, { encoding: 'utf8', stdio: 'pipe' }).trim();
  } catch {
    return '';
  }
}

function fail(message: string): never {
  console.log(`::error::change-guards: ${message}`);
  process.exit(1);
}

const defaultBranch =
  process.env.GUARDS_BASE ||
  tryGit('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD').replace('refs/remotes/origin/', '');
// HEAD would match a detached checkout and pass as the default branch.
if (!defaultBranch || defaultBranch === 'HEAD')
  fail(
    'no default branch to compare with. Set GUARDS_BASE to its name in CI, or run `git remote set-head origin --auto` locally.',
  );
if (!tryGit('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${defaultBranch}^{commit}`))
  fail(
    `origin/${defaultBranch} not found. Fetch it (fetch-depth: 0 in CI), or correct GUARDS_BASE or origin/HEAD.`,
  );

// On the default branch (after a squash merge) compare with the previous
// commit; on another branch, with where it left the default one.
const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim();
const onDefault =
  process.env.GITHUB_REF === `refs/heads/${defaultBranch}` || branch === defaultBranch;
const base = onDefault
  ? 'HEAD~1'
  : git('merge-base', `refs/remotes/origin/${defaultBranch}`, 'HEAD').trim();

// quotePath=false keeps non-ASCII paths as they are, so they match the rules and
// the renamed paths below, which `-z` never quotes.
const diff = git('-c', 'core.quotePath=false', 'diff', '--no-renames', '--unified=0', base, 'HEAD');
// Files that only moved: `R100`, old path, new path, each ending in a NUL.
const renamed = new Set(
  git('diff', '--find-renames=100%', '--diff-filter=R', '--name-status', '-z', base, 'HEAD')
    .split('\0')
    .filter((_, i) => i % 3 !== 0),
);
const messages = git('log', '--format=%B', `${base}..HEAD`);
const { problems, changedLines } = checkDiff(diff, config, renamed);

if (changedLines > SIZE_WARNING) {
  console.log(
    `::warning::This change touches ${changedLines} lines (over ${SIZE_WARNING}, not counting lockfiles, generated code, snapshots and files that only moved). A PR this size needs the maintainer's approval.`,
  );
}

if (problems.length === 0) {
  console.log(`change-guards: ok (${changedLines} changed lines)`);
  process.exit(0);
}

const lenient = onDefault || OVERRIDE.test(messages);
for (const problem of problems) console.log(`::${lenient ? 'warning' : 'error'}::${problem}`);
if (lenient) {
  console.log(
    onDefault
      ? 'change-guards: on the default branch, problems are warnings (the PR was gated)'
      : 'change-guards: overridden by a `Test-guard:` commit trailer',
  );
  process.exit(0);
}
console.error(
  'change-guards: fix the problems above, or add a `Test-guard: <reason>` line to a commit message if the change really needs it.',
);
process.exit(1);
