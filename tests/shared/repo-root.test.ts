import { describe, expect, it } from 'vitest';
import { isAbsoluteRepoPath, isTooWideRoot } from '../../src/shared/repo-root.ts';

describe('isTooWideRoot', () => {
  it.each([
    ['C:\\', 'C:\\Users\\me'],
    ['C:/', 'C:\\Users\\me'],
    ['C:\\Users', 'C:\\Users\\me'],
    ['c:\\users\\ME', 'C:\\Users\\me'],
    ['C:\\Users\\me', 'C:\\Users\\me'],
    ['/', '/home/me'],
    ['/', 'C:\\Users\\me'],
    ['C:\\', '/home/me'],
    ['/home', '/home/me'],
    ['/home/me', '/home/me'],
    ['/home/me/', '/home/me'],
  ])('refuses %s with home %s', (root, home) => {
    expect(isTooWideRoot(root, home)).toBe(true);
  });

  it.each([
    ['C:\\Users\\me\\repo', 'C:\\Users\\me'],
    ['D:\\code\\repo', 'C:\\Users\\me'],
    ['/home/me/repo', '/home/me'],
    ['/srv/repo', '/home/me'],
    ['/home/meX', '/home/me'],
  ])('allows %s with home %s', (root, home) => {
    expect(isTooWideRoot(root, home)).toBe(false);
  });
});

describe('isAbsoluteRepoPath', () => {
  it('accepts a drive path anywhere and a POSIX path off Windows', () => {
    expect(isAbsoluteRepoPath('C:\\repos\\example', 'win32')).toBe(true);
    expect(isAbsoluteRepoPath('D:/repos/example', 'linux')).toBe(true);
    expect(isAbsoluteRepoPath('/srv/repo', 'linux')).toBe(true);
  });

  it('refuses a rooted path without a drive on Windows, and relative paths', () => {
    expect(isAbsoluteRepoPath('/srv/repo', 'win32')).toBe(false);
    expect(isAbsoluteRepoPath('\\repos\\example', 'win32')).toBe(false);
    expect(isAbsoluteRepoPath('C:repo', 'win32')).toBe(false);
    expect(isAbsoluteRepoPath('repo', 'linux')).toBe(false);
  });
});
