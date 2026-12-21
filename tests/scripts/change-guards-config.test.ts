// Tests for this repo's own change-guards settings (scripts/change-guards.config.ts).
// The rules' own tests are the canonical copy in change-guards.test.ts.

import { describe, expect, it } from 'vitest';
import { checkDiff } from '../../scripts/change-guards-rules.ts';
import config from '../../scripts/change-guards.config.ts';

/** A one-file unified diff adding the given lines. */
function diffOf(path: string, added: string[]): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1 +1 @@',
    ...added.map((line) => `+${line}`),
  ].join('\n');
}

describe('change-guards config', () => {
  const lines = ['{', '  "score": 1', '}'];

  it('leaves the recorded Socket scan out of the size count', () => {
    expect(
      checkDiff(diffOf('workers/claude-acp/socket-scores.json', lines), config).changedLines,
    ).toBe(0);
  });

  it('still counts other JSON in the worker folder', () => {
    expect(checkDiff(diffOf('workers/claude-acp/package.json', lines), config).changedLines).toBe(
      3,
    );
  });
});
