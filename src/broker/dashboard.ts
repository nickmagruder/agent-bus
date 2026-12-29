import { createHash } from 'node:crypto';
import type { QuotaSnapshot } from './budget.ts';
import {
  localTime,
  QUOTA_REPORT,
  quotaReport,
  rowText,
  STATUS_ICON,
  type QuotaReportRow,
  type QuotaStatus,
} from './quota-report.ts';

/**
 * The local quota dashboard (#272): `GET /api/quota` and `GET /dashboard`.
 * Both only read what the broker has stored; neither asks a platform for a
 * new reading. The figures and their wording come from `quotaReport`, so they
 * match `list_quota`.
 *
 * A browser can't send a platform token, so these paths need none. Nothing
 * here may ever hold secrets, session IDs or account details.
 */
export type DashboardPath = '/api/quota' | '/dashboard';

/** Whether a request's URL is one of the dashboard's paths, ignoring any query. */
export function dashboardPath(url: string | undefined): DashboardPath | undefined {
  const path = url?.split('?', 1)[0];
  return path === '/api/quota' || path === '/dashboard' ? path : undefined;
}

/** The status in words, so that color is never the only sign. */
const STATUS_WORDS: Record<QuotaStatus, string> = {
  green: 'On pace or ahead',
  yellow: 'Slightly behind',
  orange: 'Behind',
  red: 'Far behind',
  unknown: 'Unknown',
};

const REFRESH_MS = 60_000;

const STYLE = `
:root { color-scheme: light dark; }
body { margin: 0 auto; max-width: 75rem; padding: 1rem; font: 1rem/1.5 system-ui, sans-serif; }
.scroll { overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
caption { text-align: left; padding-block: 0.5rem; }
th, td { border-bottom: 1px solid GrayText; padding: 0.5rem 0.75rem; text-align: left; }
.number { text-align: right; font-variant-numeric: tabular-nums; }
.low { font-weight: bold; }
button { font: inherit; padding: 0.4rem 0.8rem; }
:focus-visible { outline: 3px solid; outline-offset: 2px; }
`;

/**
 * Re-reads this page and swaps in the parts that changed. Focus can't be on
 * any of them, so it never moves.
 */
const SCRIPT = `
const button = document.getElementById('pause');
const problem = document.getElementById('problem');
let paused = false;
const say = (text) => { if (problem.textContent !== text) problem.textContent = text; };
async function refresh() {
  if (paused || document.hidden) return;
  try {
    const response = await fetch('/dashboard', { signal: AbortSignal.timeout(10000) });
    if (!response.ok) throw new Error('HTTP ' + response.status);
    const page = new DOMParser().parseFromString(await response.text(), 'text/html');
    if (paused) return;
    const parts = ['rows', 'updated', 'notes'].map((id) => {
      const next = page.getElementById(id);
      if (!next) throw new Error('Unexpected page');
      return [document.getElementById(id), next];
    });
    for (const [now, next] of parts) {
      if (now.innerHTML !== next.innerHTML) now.replaceChildren(...next.childNodes);
    }
    say('');
  } catch {
    say('Could not refresh. The table shows the last figures received.');
  }
}
button.addEventListener('click', () => {
  paused = !paused;
  button.textContent = (paused ? 'Resume' : 'Pause') + ' automatic refresh';
  void refresh();
});
button.hidden = false;
document.addEventListener('visibilitychange', () => void refresh());
setInterval(() => void refresh(), ${REFRESH_MS});
`;

const cspHash = (text: string) => `'sha256-${createHash('sha256').update(text).digest('base64')}'`;

/**
 * For both responses. There are no CORS headers, so other sites can't read
 * them; the policy allows only this page's own script, style and refresh.
 */
export const DASHBOARD_HEADERS = {
  'cache-control': 'no-store',
  'content-security-policy': [
    "default-src 'none'",
    `script-src ${cspHash(SCRIPT)}`,
    `style-src ${cspHash(STYLE)}`,
    "connect-src 'self'",
    'img-src data:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; '),
  'cross-origin-resource-policy': 'same-origin',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
} as const;

export interface QuotaResponse {
  generatedAt: string;
  rows: QuotaReportRow[];
}

export function quotaResponse(snapshot: QuotaSnapshot): QuotaResponse {
  return { generatedAt: snapshot.now.toISOString(), rows: quotaReport(snapshot).rows };
}

export function dashboardPage(snapshot: QuotaSnapshot): string {
  const { generatedAt, rows } = quotaResponse(snapshot);
  const partial = rows.some((row) => row.incomplete);
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>AI quota left - agent-bus</title>
<link rel="icon" href="data:,">
<style>${STYLE}</style>
</head>
<body>
<main>
<h1>agent-bus</h1>
<section aria-labelledby="quota">
<h2 id="quota">AI quota left</h2>
<p id="updated">Page updated ${escapeHtml(localTime(generatedAt))} (${QUOTA_REPORT.timeZone}).</p>
<p><button type="button" id="pause" hidden>Pause automatic refresh</button></p>
<noscript><p>Reload the page to refresh it.</p></noscript>
<p id="problem" role="alert"></p>
<p>Weekly and monthly windows first, then shorter ones; in each group, the most quota left first, with unknown and stale readings last. Balance is quota left minus time left, in percentage points (pp). Low means under ${QUOTA_REPORT.lowPercent}% left. Figures are as of each reading.</p>
<div class="scroll" role="region" aria-label="Quota table" tabindex="0">
<table>
<caption>Quota left by platform and window</caption>
<thead>
<tr><th scope="col">Platform and window</th><th scope="col">Status</th><th scope="col" class="number">Quota left</th><th scope="col" class="number">Time left</th><th scope="col" class="number">Balance</th><th scope="col">Time to reset</th><th scope="col">Estimated exhaustion</th><th scope="col">Read</th></tr>
</thead>
<tbody id="rows">
${rows.map((row) => tableRow(row, snapshot.now)).join('\n')}
</tbody>
</table>
</div>
<div id="notes">${partial ? '<p>Rows marked "more windows may exist" come from a platform with more windows than the broker stores.</p>' : ''}</div>
</section>
</main>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

/** How long ago a reading was taken, rounded down; one ahead of the clock is "just now". */
function age(observedAt: string, now: Date): string {
  const minutes = Math.floor((now.getTime() - new Date(observedAt).getTime()) / 60_000);
  if (minutes < 1) return 'just now';
  const [count, unit] =
    minutes < 60
      ? [minutes, 'minute']
      : minutes < 24 * 60
        ? [Math.floor(minutes / 60), 'hour']
        : [Math.floor(minutes / (24 * 60)), 'day'];
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

/** The Read cell's markup: the age, with the exact local time on hover. */
function readCell(row: QuotaReportRow, now: Date): string {
  if (row.observedAt === null) return 'No reading';
  const exact = `${localTime(row.observedAt)} (${QUOTA_REPORT.timeZone})`;
  const time = `<time datetime="${escapeHtml(row.observedAt)}" title="${escapeHtml(exact)}">${age(row.observedAt, now)}</time>`;
  return row.stale ? `${time} (stale)` : time;
}

function tableRow(row: QuotaReportRow, now: Date): string {
  const text = rowText(row);
  const name = `${text.name}${row.incomplete ? ' (more windows may exist)' : ''}`;
  const number = (value: string, low = false) =>
    `<td class="number${low ? ' low' : ''}">${escapeHtml(value)}</td>`;
  return [
    `<tr><th scope="row">${escapeHtml(name)}</th>`,
    `<td><span aria-hidden="true">${STATUS_ICON[row.status]}</span> ${STATUS_WORDS[row.status]}</td>`,
    number(text.quotaLeft, row.low),
    number(text.timeLeft),
    number(text.balance),
    ...[text.reset, text.exhaustion].map((value) => `<td>${escapeHtml(value)}</td>`),
    `<td>${readCell(row, now)}</td>`,
    '</tr>',
  ].join('');
}

const ESCAPES: Record<string, string> = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;',
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => ESCAPES[char] ?? '');
}
