/**
 * Which PR a question asks me to merge (#490), so its reminders can stop once
 * that PR is merged or closed. Strict on purpose: a wording or a reference it
 * isn't sure of gives nothing, and the reminders go on.
 */

export interface PrRef {
  /** `owner/name`, as the broker's settings spell it. */
  repo: string;
  number: number;
}

/** Stands for the PR once its reference is read. NUL can't come from a message that names it. */
const PR = '\0';

const OWNER_REPO = String.raw`[\w-]+\/[\w.-]+`;
const PR_URL = String.raw`https:\/\/github\.com\/(${OWNER_REPO})\/pull\/(\d+)(?:[/#?][^\s)>\]|]*[^\s)>\]|?!.,:;])?`;
const MARKDOWN_LINK = new RegExp(String.raw`\[([^\]\n]*)\]\(${PR_URL}\)`, 'gi');
const BARE_LINK = new RegExp(String.raw`<?${PR_URL}>?`, 'gi');
/** `owner/repo#25`, `repo#25`, `repo PR 25`, `repo PR #25`, `repo pull request 25`. */
const NAMED = new RegExp(
  String.raw`(?<![\w./#-])((?:[\w-]+\/)?[\w.-]+)(?:#|\s+(?:PR|pull request)\s*#?)(\d+)\b`,
  'gi',
);
/** A number that may be another PR or an issue. */
const LOOSE_NUMBER = /#\d|\b(?:PRs?|pull requests?|issues?)\s*#?\d|github\.com/i;

const LEAD =
  String.raw`(?:so,?\s+)?(?:(?:should|shall|can|may|could)\s+I|(?:do\s+you\s+)?want\s+me\s+to|` +
  String.raw`would\s+you\s+like\s+me\s+to|(?:is\s+it\s+)?(?:ok(?:ay)?|ready|good)(?:\s+for\s+me)?\s+to)\s+`;
const GO_AHEAD = String.raw`(?:(?:go\s+ahead\s+and|now)\s+)?`;
/** What may follow the PR: nothing that would still need an answer after the merge. */
const TAIL =
  String.raw`(?:\s+(?:now|today|as\s+is))?` +
  String.raw`(?:,?\s+or\s+(?:wait|hold(?:\s+off)?|not|leave\s+it(?:\s+open)?|close\s+it))?`;
const MERGE = new RegExp(
  String.raw`^(?:${LEAD})?${GO_AHEAD}merge\s+` +
    String.raw`(?:(?:(?:it|this|that)[\s:,(–—-]+)?${PR}\)?|it|this|(?:the|this|that)\s+(?:PR|pull\s+request))` +
    String.raw`${TAIL}$`,
  'i',
);
/**
 * The sentence before "Should I merge it?" when "it" can only be that PR:
 * "gears PR 25 is reviewed and CI is green." Anything more may bring in another.
 */
const STATE =
  String.raw`(?:(?:(?:CI|it)\s+is|(?:all\s+)?(?:the\s+)?(?:checks|tests)(?:\s+are)?)\s+)?(?:now\s+)?` +
  String.raw`(?:ready(?:\s+to\s+merge)?|reviewed|approved|green|mergeable|open|up|done|finished|pass(?:ed|ing)?)`;
const ABOUT_PR = new RegExp(
  String.raw`^${PR}\s+(?:is|has)\s+${STATE}(?:(?:,\s*|,?\s+and\s+)${STATE})*[.!]$`,
  'i',
);
/** A full stop that ends no sentence: `vs.`, `e.g.`, a list's `2.`. */
const NO_END = /(?:^|[\s(])(?:\d+|[a-z]|e\.g|i\.e|or|and|vs|etc|incl|approx|resp|no)\.$/i;
/**
 * Wording that wants something from me without a question mark. Only request
 * forms: a plain "which" or "answer" is in too many ordinary sentences.
 */
const REQUEST = new RegExp(
  String.raw`\b(?:tell\s+me|let\s+me\s+know|please|your\s+call|up\s+to\s+you|I(?:\s+still)?\s+need|` +
    String.raw`needs?\s+(?:you|a\s+decision)|(?:waiting|blocked)\s+(?:for|on)\s+you|` +
    String.raw`you(?:'ll|’ll)?\s+(?:(?:need|have)\s+to|must|should|(?:(?:can|could|may)\s+)?(?:decide|pick|choose))|` +
    String.raw`(?:which|what|whether)\s+(?:\w+\s+){0,4}?to\s|(?:which|whether)\s+(?:\w+\s+){1,4}?should|` +
    String.raw`open\s+question|undecided|(?:not\s+|un)sure)\b|` +
    // An order, at the start of a sentence, line or list item.
    String.raw`(?:^|[.!?:;,]\s|\n)[\s\-*•\d.)]*(?:(?:also|and|then|so)\s+)?` +
    String.raw`(?:pick|choose|decide|confirm|reply|answer|specify|say)\b`,
  'i',
);

/** Whether a text asks me for something, though it holds no question mark. */
export function requests(text: string): boolean {
  return REQUEST.test(text);
}

/** `(yes/no)` and the like after the question. */
const YES_NO = /^\s*[([]y(?:es)?\s?\/\s?no?[)\]]$/i;

/**
 * The PR of a question that asks only whether to merge it, when the question
 * names exactly one PR and its repo is one the broker may read.
 */
export function mergeQuestionPr(question: string, repos: readonly string[]): PrRef | undefined {
  // Something above or below was left out, and may ask for something else.
  if (question.startsWith('…') || question.endsWith('…')) return undefined;
  const found: (PrRef | undefined)[] = [];
  const add = (repo: string, number: string): string => {
    const known = knownRepo(repo, repos);
    found.push(known === undefined ? undefined : { repo: known, number: Number(number) });
    return PR;
  };
  const text = question
    .replaceAll(PR, '')
    .replaceAll(/[*_`~]+/g, (marks) => (marks === '_' ? marks : ''))
    .replaceAll(MARKDOWN_LINK, (_link, label: string, repo: string, number: string) => {
      const numbers = [...label.matchAll(/(?:#|\b(?:PR|pull request)\s*)(\d+)/gi)];
      // A label about another number: unclear which one is meant.
      if (numbers.some((match) => match[1] !== number)) found.push(undefined);
      return add(repo, number);
    })
    .replaceAll(BARE_LINK, (_link, repo: string, number: string) => add(repo, number))
    .replaceAll(NAMED, (_name, repo: string, number: string) => add(repo, number));
  const [pr] = found;
  if (!pr || LOOSE_NUMBER.test(text)) return undefined;
  if (found.some((other) => other?.repo !== pr.repo || other.number !== pr.number)) {
    return undefined;
  }
  // Only at the end of a sentence: a line break or a colon may stand inside a choice.
  const sentences = text
    .trim()
    .replaceAll('？', '?')
    .split(/(?<=[.!?])\s+/);
  const first = sentences.findIndex((sentence) => sentence.includes('?'));
  if (first === -1 || sentences.slice(0, first).some(requests)) return undefined;
  const before = sentences[first - 1];
  if (before !== undefined && NO_END.test(before)) return undefined;
  // Only the sentence right before can say which PR "it" is.
  if (!sentences[first]?.includes(PR) && !ABOUT_PR.test(before ?? '')) return undefined;
  // Everything from the first question on must ask about the merge.
  const asks = sentences.slice(first).filter((sentence) => !YES_NO.test(sentence));
  return asks.every(
    (sentence, i) =>
      sentence.endsWith('?') &&
      MERGE.test(sentence.slice(0, -1).trim()) &&
      // A small letter after a full stop: more likely the rest of a sentence.
      (first + i === 0 || !/^\p{Ll}/u.test(sentence)),
  )
    ? pr
    : undefined;
}

/** The one repo of the list a name can mean; `owner/name` or just `name`. */
function knownRepo(name: string, repos: readonly string[]): string | undefined {
  const wanted = name.toLowerCase();
  const matches = new Map(
    repos
      .filter((repo) => {
        const full = repo.toLowerCase();
        return full === wanted || full.split('/')[1] === wanted;
      })
      .map((repo) => [repo.toLowerCase(), repo]),
  );
  return matches.size === 1 ? [...matches.values()][0] : undefined;
}
