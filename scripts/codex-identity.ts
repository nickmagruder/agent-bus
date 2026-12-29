import { z } from 'zod';

const initialized = z.strictObject({
  id: z.literal(1),
  result: z.object({ userAgent: z.string() }),
});
const account = z.strictObject({
  id: z.literal(2),
  result: z.object({
    account: z.object({ type: z.literal('chatgpt') }).nullable(),
    requiresOpenaiAuth: z.boolean(),
  }),
});
const notification = z.object({
  method: z.string(),
  id: z.never().optional(),
  result: z.never().optional(),
  error: z.never().optional(),
});

type Verdict = 'pass' | 'fail' | 'unknown';

// Never propagate parse errors. Even a SyntaxError can quote private response text.
export async function probe(
  lines: AsyncIterable<string>,
  requestAccount: () => void,
  closeInput: () => void,
): Promise<Verdict> {
  let ready = false;
  let verdict: Verdict = 'unknown';
  try {
    for await (const line of lines) {
      const value: unknown = JSON.parse(line);
      if (notification.safeParse(value).success) continue;
      if (!ready) {
        if (!initialized.safeParse(value).success) return 'unknown';
        ready = true;
        requestAccount();
        continue;
      }
      if (verdict !== 'unknown') return 'unknown';
      const parsed = account.safeParse(value);
      if (!parsed.success) return 'unknown';
      verdict = parsed.data.result.account === null ? 'fail' : 'pass';
      // Drain through EOF to reject duplicate replies before accepting the result.
      closeInput();
    }
    return verdict;
  } catch {
    return 'unknown';
  }
}

export async function identityExitCode(
  check: (mode: 'keyring' | 'default') => Promise<Verdict>,
): Promise<number> {
  const first = await check('keyring');
  if (first === 'pass') return 0;
  const second = await check('default');
  if (second === 'pass') return 0;
  return first === 'fail' && second === 'fail' ? 1 : 2;
}
