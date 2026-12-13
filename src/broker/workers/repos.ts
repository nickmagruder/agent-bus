import { realpathSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isAbsoluteRepoPath, isTooWideRoot, WINDOWS_DRIVE } from '../../shared/repo-root.ts';
import { NO_PROJECT, projectSlug } from '../../shared/session-id.ts';

/** A folder a read-only worker may run in, and the project its tasks name (D-I). */
export interface WorkerRepo {
  /** The real path: links and junctions resolved, the case as on disk. */
  root: string;
  project: string;
}

/** A bad `AGENT_BUS_WORKER_REPOS` entry: the broker exits without a retry. */
export class WorkerReposError extends Error {
  constructor(entry: string, problem: string) {
    super(`AGENT_BUS_WORKER_REPOS: ${entry} ${problem}`);
    this.name = 'WorkerReposError';
  }
}

/** The disk calls `resolveWorkerRepos` makes (tests pass a fake). */
export interface WorkerRepoFs {
  realpath(p: string): string;
  isDirectory(p: string): boolean;
}

const realFs: WorkerRepoFs = {
  realpath: (p) => realpathSync.native(p),
  isDirectory: (p) => statSync(p).isDirectory(),
};

/**
 * Resolves `AGENT_BUS_WORKER_REPOS` at broker start (D-I): each entry's real
 * path must be an existing folder, not too wide (`isTooWideRoot`), and its
 * folder name's project slug must be its own. The resolved path must be a
 * drive path on Windows: a mapped drive or link can resolve to a UNC or
 * `\\?\` path, which the too-wide check and the slug would misread. Home is
 * compared both as given and resolved, in case the profile sits behind a
 * junction. Throws on the first bad entry, naming it, so the broker doesn't
 * start with a list it would misread.
 */
export function resolveWorkerRepos(
  entries: readonly string[],
  fs: WorkerRepoFs = realFs,
  home: string = os.homedir(),
  platform: NodeJS.Platform = process.platform,
): WorkerRepo[] {
  let realHome = home;
  try {
    realHome = fs.realpath(home);
  } catch {
    // No such folder (tests, odd profiles): the home as given still counts.
  }
  const repos: WorkerRepo[] = [];
  for (const entry of entries) {
    const fail = (problem: string): Error => new WorkerReposError(entry, problem);
    let root: string;
    try {
      root = fs.realpath(entry);
    } catch {
      throw fail('does not exist');
    }
    let folder: boolean;
    try {
      folder = fs.isDirectory(root);
    } catch {
      folder = false;
    }
    if (!folder) throw fail('is not a folder');
    if (!isAbsoluteRepoPath(root, platform)) {
      throw fail('resolves to a network share or device path, not a drive folder');
    }
    if (isTooWideRoot(root, home) || isTooWideRoot(root, realHome)) {
      throw fail('is too wide (a drive root, the home folder or a folder above it)');
    }
    const mod = WINDOWS_DRIVE.test(root) ? path.win32 : path.posix;
    const project = projectSlug(mod.basename(root));
    if (project === NO_PROJECT)
      throw fail(`has no project name (its folder name slugs to ${NO_PROJECT})`);
    if (repos.some((repo) => repo.project === project)) {
      throw fail(`repeats project ${project}`);
    }
    repos.push({ root, project });
  }
  return repos;
}

/** Which worker repo a task's project maps to: only an exact slug match (D-I). */
export class WorkerRepos {
  private readonly byProject: ReadonlyMap<string, WorkerRepo>;

  constructor(repos: readonly WorkerRepo[]) {
    this.byProject = new Map(repos.map((repo) => [repo.project, { ...repo }]));
  }

  forProject(project: string): WorkerRepo | undefined {
    const repo = this.byProject.get(project);
    return repo === undefined ? undefined : { ...repo };
  }
}
