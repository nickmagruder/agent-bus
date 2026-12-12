import os from 'node:os';
import path from 'node:path';

/** A Windows drive path: `C:\…` or `C:/…` (`C:repo` is relative to that drive's folder). */
export const WINDOWS_DRIVE = /^[A-Za-z]:[\\/]/;

/**
 * Whether `p` is an absolute path a repo can live at: a Windows drive path,
 * or off Windows a POSIX one. On Windows `\repo` and `/repo` hang off
 * whatever drive is current, so they're not.
 */
export function isAbsoluteRepoPath(
  p: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (WINDOWS_DRIVE.test(p)) return true;
  return platform !== 'win32' && path.posix.isAbsolute(p);
}

/**
 * Whether a repo root is too wide to bound an edit or a worker: a filesystem
 * root, the home folder or a folder above it (a dotfiles repo in the home
 * folder would otherwise make shell profiles and SSH config "inside the repo").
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
