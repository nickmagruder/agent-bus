/**
 * Checks that the packages in node_modules are the versions package-lock.json
 * names: `node scripts/check-packages.ts [folder ...]` (default: this folder).
 * `install-task.ps1 -Update` runs it before it starts the broker again. It
 * imports no package, since it has to work when node_modules is wrong.
 */
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

interface LockEntry {
  version?: string;
  optional?: boolean;
  link?: boolean;
}

const readJson = (file: string): unknown => JSON.parse(readFileSync(file, 'utf8'));

/**
 * One line per package that is missing or has another version. A missing
 * optional package is fine: npm skips those for other platforms, and all of
 * them with `--omit=optional`.
 */
export function packageProblems(folder: string): string[] {
  const lock = readJson(path.join(folder, 'package-lock.json')) as {
    packages?: Record<string, LockEntry>;
  };
  if (!lock.packages) throw new Error(`${folder}: package-lock.json has no "packages"`);

  const problems: string[] = [];
  for (const [location, entry] of Object.entries(lock.packages)) {
    // '' is the project itself; a link points at a folder listed on its own.
    if (location === '' || entry.link) continue;
    const manifest = path.join(folder, location, 'package.json');
    if (!existsSync(manifest)) {
      if (!entry.optional) problems.push(`${location}: missing, expected ${String(entry.version)}`);
      continue;
    }
    const { version } = readJson(manifest) as { version?: string };
    if (version !== entry.version) {
      problems.push(`${location}: ${String(version)}, expected ${String(entry.version)}`);
    }
  }
  return problems;
}

if (import.meta.main) {
  const folders = process.argv.slice(2);
  for (const folder of folders.length > 0 ? folders : ['.']) {
    const problems = packageProblems(folder);
    if (problems.length === 0) {
      console.log(`packages match the lockfile: ${path.resolve(folder)}`);
    } else {
      console.log(`packages do not match the lockfile: ${path.resolve(folder)}`);
      for (const problem of problems) console.log(`  ${problem}`);
      process.exitCode = 1;
    }
  }
}
