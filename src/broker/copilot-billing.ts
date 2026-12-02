import { z } from 'zod';
import type { BudgetWindow } from './budget.ts';
import type { BudgetReader } from './budget-poller.ts';

/**
 * Copilot's quota left (#121), from GitHub's billing API: this month's AI
 * credit usage (`GET /users/{user}/settings/billing/ai_credit/usage`) against
 * the plan's monthly allowance. Unlike Copilot CLI's local usage DB, it
 * counts every surface, PR reviews and VS Code included, and matched the
 * billing page in the live check (2026-12-01). The API reports usage only, so
 * the allowance comes from config (Copilot Pro: 1,500 credits). The token
 * needs only the fine-grained "Plan" permission (read) and goes to
 * api.github.com only. The answer is parsed with zod; only usage quantities
 * are kept (no models, amounts or token counts).
 */
export const COPILOT_BILLING = {
  apiUrl: 'https://api.github.com',
  timeoutMs: 10_000,
  /** A bigger answer than this is treated as a failure. */
  maxBytes: 1_000_000,
  /** Usage items kept per answer; one per model per SKU, so a handful in practice. */
  maxItems: 500,
} as const;

const loginSchema = z.object({ login: z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/) });

const usageSchema = z.object({
  timePeriod: z.object({ year: z.number().int(), month: z.number().int().optional() }),
  usageItems: z
    .array(
      z.object({
        product: z.string(),
        grossQuantity: z.number().finite().nonnegative(),
      }),
    )
    .max(COPILOT_BILLING.maxItems),
});

/** 00:00 UTC on the first of the month after `now`'s: when the allowance resets. */
export function nextReset(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
}

/**
 * The monthly window in an `ai_credit/usage` answer for `now`'s month (UTC):
 * Copilot's gross credits over the allowance. Throws if the answer doesn't
 * parse or is for another month.
 */
export function parseCreditUsage(body: unknown, allowance: number, now: Date): BudgetWindow {
  const { timePeriod, usageItems } = usageSchema.parse(body);
  if (timePeriod.year !== now.getUTCFullYear() || timePeriod.month !== now.getUTCMonth() + 1) {
    throw new Error('billing answer is for another month');
  }
  const used = usageItems
    .filter((item) => item.product.toLowerCase() === 'copilot')
    .reduce((sum, item) => sum + item.grossQuantity, 0);
  return {
    window: 'monthly',
    usedPercent: Math.min(100, (used / allowance) * 100),
    windowMinutes: null,
    resetsAt: nextReset(now).toISOString(),
  };
}

/** The real reader. `fetch` and `now` are for tests. */
export function createCopilotBillingReader(options: {
  token: string;
  allowance: number;
  fetch?: typeof fetch;
  now?: () => Date;
  timeoutMs?: number;
}): BudgetReader {
  const doFetch = options.fetch ?? fetch;
  const now = options.now ?? (() => new Date());
  const headers = {
    accept: 'application/vnd.github+json',
    authorization: `Bearer ${options.token}`,
    'x-github-api-version': '2026-03-10',
    'user-agent': 'agent-bus',
  };
  let login: string | undefined;

  const getJson = async (path: string, signal?: AbortSignal): Promise<unknown> => {
    const timeout = AbortSignal.timeout(options.timeoutMs ?? COPILOT_BILLING.timeoutMs);
    let response: Response;
    try {
      response = await doFetch(`${COPILOT_BILLING.apiUrl}/${path}`, {
        headers,
        // api.github.com only, by construction: a redirect anywhere fails.
        redirect: 'error',
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      });
    } catch {
      // A fixed message: a network error's text can quote request headers.
      throw new Error(
        timeout.aborted ? 'GitHub billing request timed out' : 'could not reach api.github.com',
      );
    }
    if (!response.ok) {
      throw new Error(`GitHub answered ${response.status}${statusHint(response.status)}`);
    }
    const text = await readCapped(response, COPILOT_BILLING.maxBytes);
    return JSON.parse(text) as unknown;
  };

  return {
    async read(signal) {
      login ??= loginSchema.parse(await getJson('user', signal)).login;
      const at = now();
      const query = `year=${at.getUTCFullYear()}&month=${at.getUTCMonth() + 1}`;
      const body = await getJson(
        `users/${login}/settings/billing/ai_credit/usage?${query}`,
        signal,
      );
      return [parseCreditUsage(body, options.allowance, at)];
    },
  };
}

function statusHint(status: number): string {
  if (status === 401) return ' (AGENT_BUS_COPILOT_BILLING_TOKEN expired or revoked?)';
  if (status === 403 || status === 404) {
    return ' (does AGENT_BUS_COPILOT_BILLING_TOKEN have the Plan permission?)';
  }
  if (status === 429) return ' (rate limited; try again later)';
  return '';
}

/** The body as text, failing once it passes `maxBytes`. */
async function readCapped(response: Response, maxBytes: number): Promise<string> {
  if (!response.body) return '';
  const decoder = new TextDecoder();
  let text = '';
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.byteLength;
    if (bytes > maxBytes) throw new Error('GitHub billing answer too large');
    text += decoder.decode(chunk, { stream: true });
  }
  return text + decoder.decode();
}
