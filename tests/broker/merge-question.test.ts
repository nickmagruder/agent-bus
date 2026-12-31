import { describe, expect, it } from 'vitest';
import { mergeQuestionPr } from '../../src/broker/merge-question.ts';

/** #490: which PR a question asks me to merge, or nothing when that isn't certain. */

const REPOS = ['octo/gears', 'Octo/Agent-Bus', 'octo/shared', 'other/shared'];
const URL = 'https://github.com/octo/gears/pull/25';

describe('mergeQuestionPr', () => {
  it.each([
    `Should I merge ${URL}?`,
    `Should I merge ${URL}/files?`,
    `Should I merge [PR 25](${URL})?`,
    `Should I merge [octo/gears#25](${URL}) now?`,
    'Merge octo/gears#25?',
    'Merge gears#25?',
    'Merge gears PR 25?',
    'Merge **gears PR #25**?',
    'Merge `gears` pull request 25?',
    'Merge GEARS PR 25？',
    'Shall I go ahead and merge gears PR 25, or wait?',
    'Do you want me to merge gears PR 25 now? (yes/no)',
    'OK to merge gears PR 25?',
    'gears PR 25 is reviewed and green. Should I merge it?',
    `The PR is ready: ${URL}\nMerge it?`,
    `gears PR 25 is green. Should I merge [PR 25](${URL})?`,
  ])('reads %j', (question) => {
    expect(mergeQuestionPr(question, REPOS)).toEqual({ repo: 'octo/gears', number: 25 });
  });

  it("gives the repo as the broker's settings spell it", () => {
    expect(mergeQuestionPr('Merge agent-bus PR 7?', REPOS)).toEqual({
      repo: 'Octo/Agent-Bus',
      number: 7,
    });
  });

  it.each([
    ['no PR', 'Should I merge it?'],
    ['a number without a repo', 'Should I merge PR 25?'],
    ['a bare number', 'Should I merge #25?'],
    ['two PRs', 'Should I merge gears PR 25 and gears PR 26?'],
    ['two PRs, one named before', 'gears PR 26 is blocked. Should I merge gears PR 25?'],
    ['a second number without a repo', 'gears PR 25 follows #24. Should I merge it?'],
    ['the same number in two repos', 'agent-bus PR 25 needs gears PR 25. Should I merge it?'],
    ['a label about another PR', `Should I merge [PR 24](${URL})?`],
    ['a repo the broker may not read', 'Should I merge octo/secret#25?'],
    ['a link to such a repo', 'Should I merge https://github.com/octo/secret/pull/25?'],
    ['an unknown name', 'Should I merge the PR 25?'],
    ['a name two repos share', 'Should I merge shared PR 25?'],
    ['an issue link', 'Should I merge https://github.com/octo/gears/issues/25?'],
    ['another host', 'Should I merge https://github.com.evil.test/octo/gears/pull/25?'],
    ['a question cut at the start', '…gears PR 25 is green. Should I merge it?'],
  ])('gives nothing for %s', (_name, question) => {
    expect(mergeQuestionPr(question, REPOS)).toBeUndefined();
  });

  it.each([
    'Which approach should gears PR 25 take?',
    'gears PR 25 is merged. Should I deploy it?',
    'Should I merge gears PR 25 and deploy it?',
    'Should I merge gears PR 25 or split it?',
    'Should I merge gears PR 25? Which issue is next?',
    'Which issue is next? Should I merge gears PR 25?',
    'Should I rebase gears PR 25 before you merge it?',
    'After you merge gears PR 25, should I start the next issue?',
    'How should I merge gears PR 25?',
    'Should I merge gears PR 25?\n- Squash\n- Rebase',
    'Should I close gears PR 25?',
    "Shouldn't I merge gears PR 25 after the release?",
  ])('leaves a question about something else alone: %j', (question) => {
    expect(mergeQuestionPr(question, REPOS)).toBeUndefined();
  });

  it('stays fast on a long hostile question', () => {
    const start = performance.now();
    for (const part of ['a/', '[', 'merge it ', '\0', 'x PR ', '. ']) {
      mergeQuestionPr(`${part.repeat(300)}?`, REPOS);
    }
    expect(performance.now() - start).toBeLessThan(500);
  });
});
