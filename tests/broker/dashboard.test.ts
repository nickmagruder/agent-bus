import { createHash } from 'node:crypto';
import { request, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Budget, type BudgetSource, type BudgetWindow } from '../../src/broker/budget.ts';
import { dashboardPage, escapeHtml, type QuotaResponse } from '../../src/broker/dashboard.ts';
import { startHttpServer, type RunningHttpServer } from '../../src/broker/http.ts';
import { Inbox } from '../../src/broker/inbox.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { Notifier, Questions } from '../../src/broker/questions.ts';
import { quotaReport } from '../../src/broker/quota-report.ts';
import { BusService } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { TOKENS, USER_ID } from './fakes.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = new Date('2026-12-23T08:00:00Z');
const PATHS = ['/api/quota', '/dashboard'];

let now: Date;
let store: Store;
let budget: Budget;
let http: RunningHttpServer;

beforeEach(async () => {
  now = START;
  store = new Store(':memory:', { now: () => now });
  budget = new Budget(store, () => now);
  http = await serve(budget);
});

afterEach(async () => {
  await http.close();
  store.close();
});

function serve(withBudget?: Budget): Promise<RunningHttpServer> {
  const queue = { kick: () => undefined };
  const notifier = new Notifier();
  const base = { store, queue, notifier, humanUserId: USER_ID };
  const editor = { update: () => undefined };
  const questions = new Questions({ ...base, editor, log: silentLogger });
  const inbox = new Inbox({ ...base, questions, reactions: { add: () => undefined } });
  return startHttpServer({
    port: 0,
    tokens: TOKENS,
    service: new BusService(store, queue),
    store,
    inbox,
    questions,
    notifier,
    budget: withBudget,
    log: silentLogger,
  });
}

function read(platform: Platform, source: BudgetSource, ...windows: BudgetWindow[]): void {
  budget.record(platform, source, windows);
}

function win(window: string, usedPercent: number, resetsIn: number): BudgetWindow {
  const resetsAt = new Date(START.getTime() + resetsIn).toISOString();
  return { window, usedPercent, windowMinutes: null, resetsAt };
}

interface Answer {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function send(path: string, method = 'GET', headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port: http.port, path, method, headers, agent: false },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

/** The table's body rows as arrays of cell contents (inner HTML), header cell first. */
function tableRows(page: string): string[][] {
  const body = /<tbody id="rows">([\s\S]*?)<\/tbody>/.exec(page)?.[1] ?? '';
  return body
    .trim()
    .split('\n')
    .map((row) => [...row.matchAll(/<t[hd][^>]*>(.*?)<\/t[hd]>/g)].map((cell) => cell[1] ?? ''));
}

/** The Read cell: the age, with the exact local time on hover. */
function age(at: Date, local: string, shown: string): string {
  return `<time datetime="${at.toISOString()}" title="${local} (America/Los_Angeles)">${shown}</time>`;
}

/** A status cell: the icon is hidden from screen readers, so the words must be there. */
function statusCell(icon: string, words: string): string {
  return `<span aria-hidden="true">${icon}</span> ${words}`;
}

describe('GET /api/quota (#272)', () => {
  it("returns list_quota's rows and nothing else", async () => {
    read('claude', 'self-reported', win('5-hour limit', 85, 4 * HOUR));
    const { status, headers, body } = await send('/api/quota');
    expect(status).toBe(200);
    expect(headers['content-type']).toBe('application/json; charset=utf-8');
    const answer = JSON.parse(body) as QuotaResponse;
    expect(Object.keys(answer)).toEqual(['generatedAt', 'rows']);
    expect(answer.generatedAt).toBe(START.toISOString());
    expect(answer.rows).toEqual(quotaReport(budget.snapshot()).rows);
    const claude = answer.rows.find((row) => row.platform === 'claude');
    // Every field a row may show: a new one needs a look at what it exposes.
    expect(claude).toEqual({
      platform: 'claude',
      window: '5-hour limit',
      status: 'red',
      quotaLeftPercent: 15,
      low: true,
      timeLeftPercent: 80,
      balancePoints: -65,
      resetsAt: '2026-12-23T12:00:00.000Z',
      resetsIn: '4 h',
      exhaustion: { state: 'unknown' },
      source: 'self-reported',
      observedAt: START.toISOString(),
      stale: false,
      incomplete: false,
    });
  });

  it('marks a missing reading unknown, and one past its reset stale', async () => {
    read('claude', 'self-reported', win('5-hour limit', 50, HOUR), win('Weekly', 50, 3 * DAY));
    now = new Date(START.getTime() + 2 * DAY);
    const { rows } = JSON.parse((await send('/api/quota')).body) as QuotaResponse;
    expect(rows.filter((row) => row.platform === 'codex')).toMatchObject([
      { window: null, status: 'unknown', quotaLeftPercent: null, observedAt: null },
    ]);
    expect(rows.filter((row) => row.stale).length).toBeGreaterThan(0);
    for (const row of rows.filter((r) => r.stale)) {
      expect(row).toMatchObject({ status: 'unknown', quotaLeftPercent: null, low: false });
    }
  });
});

describe('GET /dashboard (#272)', () => {
  it("shows each row with the report's figures, status in words and the time read", async () => {
    read('claude', 'self-reported', win('5-hour limit', 85, 4 * HOUR), win('Weekly', 10, 3 * DAY));
    const { status, headers, body } = await send('/dashboard');
    expect(status).toBe(200);
    expect(headers['content-type']).toBe('text/html; charset=utf-8');
    const rows = tableRows(body);
    expect(rows).toHaveLength(quotaReport(budget.snapshot()).rows.length);
    const named = (text: string) => rows.findIndex((row) => row[0]?.includes(text));
    expect(rows[named('5-hour limit')]?.slice(1)).toEqual([
      statusCell('🔴', 'Far behind'),
      '15% (low)',
      '80%',
      '−65 pp',
      '4 h',
      'Unknown',
      age(START, '2026-12-23 00:00', 'just now'),
    ]);
    expect(rows[named('Weekly')]?.[1]).toBe(statusCell('🟢', 'On pace or ahead'));
    expect(named('Weekly')).toBeLessThan(named('5-hour limit'));
    expect(rows[named('Codex')]?.slice(1)).toEqual([
      statusCell('⚪', 'Unknown'),
      ...Array<string>(5).fill('Unknown'),
      'No reading',
    ]);
  });

  it.each([
    [55, '🟡', 'Slightly behind'],
    [70, '🟠', 'Behind'],
  ])('says in words what %i%% used at half time means', (used, icon, words) => {
    read('claude', 'self-reported', win('Weekly', used, 3.5 * DAY));
    const row = tableRows(dashboardPage(budget.snapshot(['claude'])))[0];
    expect(row?.[1]).toBe(statusCell(icon, words));
  });

  it('says when a reading is stale', () => {
    read('claude', 'self-reported', win('Weekly', 50, HOUR));
    const snapshot = budget.snapshot(['claude']);
    for (const window of snapshot.platforms[0]?.windows ?? []) window.stale = true;
    const row = tableRows(dashboardPage(snapshot))[0];
    expect(row?.[1]).toBe(statusCell('⚪', 'Unknown'));
    expect(row?.[7]).toBe(`${age(START, '2026-12-23 00:00', 'just now')} (stale)`);
  });

  it.each([
    [-MINUTE, 'just now'],
    [0, 'just now'],
    [MINUTE - 1, 'just now'],
    [MINUTE, '1 minute ago'],
    [2 * MINUTE, '2 minutes ago'],
    [HOUR - 1, '59 minutes ago'],
    [HOUR, '1 hour ago'],
    [2 * HOUR, '2 hours ago'],
    [DAY - 1, '23 hours ago'],
    [DAY, '1 day ago'],
    [2 * DAY - 1, '1 day ago'],
    [2 * DAY, '2 days ago'],
  ])('shows a reading %i ms old as "%s", with the exact time on hover', (ms, shown) => {
    read('claude', 'self-reported', win('Weekly', 50, 30 * DAY));
    now = new Date(START.getTime() + ms);
    const snapshot = budget.snapshot(['claude']);
    for (const window of snapshot.platforms[0]?.windows ?? []) window.stale = false;
    expect(tableRows(dashboardPage(snapshot))[0]?.[7]).toBe(age(START, '2026-12-23 00:00', shown));
  });

  it('says the order rows are in', () => {
    expect(dashboardPage(budget.snapshot())).toContain(
      'Weekly and monthly windows first, then shorter ones; in each group, the most quota left first, with unknown and stale readings last.',
    );
  });

  it('says when a platform may have more windows', () => {
    read('claude', 'self-reported', win('Weekly', 50, DAY));
    const snapshot = budget.snapshot(['claude']);
    expect(dashboardPage(snapshot)).not.toContain('more windows');
    for (const window of snapshot.platforms[0]?.windows ?? []) window.incomplete = true;
    expect(tableRows(dashboardPage(snapshot))[0]?.[0]).toContain('(more windows may exist)');
  });

  it('never lets a window name become markup', () => {
    read('claude', 'self-reported', win('Weekly', 50, DAY));
    const snapshot = budget.snapshot(['claude']);
    for (const window of snapshot.platforms[0]?.windows ?? []) {
      window.window = '<img src=x onerror="alert(1)">';
    }
    const page = dashboardPage(snapshot);
    expect(page).not.toContain('<img');
    expect(page).not.toContain('onerror=');
    // The report quotes self-reported names, so this fails if the page stops escaping.
    expect(tableRows(page)[0]?.[0]).toContain('&quot;');
    expect(tableRows(page)[0]?.[0]).not.toContain('"');
    expect(escapeHtml(`<a href="x" id='y'>&`)).toBe(
      '&lt;a href=&quot;x&quot; id=&#39;y&#39;&gt;&amp;',
    );
  });

  it('loads nothing from elsewhere, and its policy allows only its own script and style', async () => {
    const { headers, body } = await send('/dashboard');
    expect(body).not.toMatch(/https?:|\ssrc=|@import|url\(/);
    const policy = String(headers['content-security-policy']);
    const [script, style] = ['script', 'style'].map((tag) => {
      const blocks = [...body.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))];
      expect(blocks).toHaveLength(1);
      const hash = createHash('sha256')
        .update(blocks[0]?.[1] ?? '')
        .digest('base64');
      return `${tag}-src 'sha256-${hash}'`;
    });
    // Without connect-src 'self' the browser would block every refresh.
    expect(policy).toBe(
      `default-src 'none'; ${script}; ${style}; connect-src 'self'; img-src data:; ` +
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
  });

  it('has the parts its refresh script uses, with failures as an alert', () => {
    const page = dashboardPage(budget.snapshot());
    for (const id of ['rows', 'updated', 'notes', 'problem', 'pause']) {
      expect(page.split(` id="${id}"`)).toHaveLength(2);
      expect(page).toContain(`'${id}'`);
    }
    expect(page).toContain('<p id="problem" role="alert"></p>');
  });
});

describe.each(PATHS)('%s is safe to serve without a token (#272)', (path) => {
  it('listens on 127.0.0.1 only', () => {
    expect((http.server.address() as AddressInfo).address).toBe('127.0.0.1');
  });

  it('refuses another Host (DNS rebinding) or Origin, even with a token', async () => {
    const authorization = `Bearer ${TOKENS.claude}`;
    const refused: Record<string, string>[] = [
      { host: `evil.example:${http.port}`, authorization },
      { host: '127.0.0.1:1', authorization },
      { origin: 'https://evil.example', authorization },
      { origin: 'null', authorization },
    ];
    for (const headers of refused) {
      const { status, body } = await send(path, 'GET', headers);
      expect(status).toBe(403);
      expect(body).toMatch(/^(Host|Origin) not allowed$/);
    }
    expect((await send(path, 'GET', { host: `localhost:${http.port}` })).status).toBe(200);
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])('refuses %s', async (method) => {
    const { status, headers } = await send(path, method);
    expect(status).toBe(405);
    expect(headers.allow).toBe('GET');
  });

  it('sends no CORS headers, and is never cached, sniffed or embedded', async () => {
    const own = { origin: `http://127.0.0.1:${http.port}` };
    const { headers } = await send(path, 'GET', own);
    expect(Object.keys(headers).filter((name) => name.startsWith('access-control'))).toEqual([]);
    expect(headers).toMatchObject({
      'cache-control': 'no-store',
      'cross-origin-resource-policy': 'same-origin',
      'x-content-type-options': 'nosniff',
    });
  });

  it('shows no token, session key, session ID or folder', async () => {
    const service = new BusService(store, { kick: () => undefined });
    const { session, key } = service.register({
      platform: 'claude',
      purpose: 'Private work',
    });
    read('claude', 'self-reported', win('Weekly', 50, DAY));
    const { body } = await send(path);
    for (const secret of [...Object.values(TOKENS), key, session, 'Private work', USER_ID]) {
      expect(secret).toBeTruthy();
      expect(body).not.toContain(secret);
    }
  });

  it('writes nothing', async () => {
    read('claude', 'self-reported', win('Weekly', 50, DAY));
    const changes = () => store.db.prepare('SELECT total_changes() AS n').get();
    const before = changes();
    expect((await send(path)).status).toBe(200);
    expect(changes()).toEqual(before);
  });

  it('answers 503 when the broker tracks no quota', async () => {
    await http.close();
    http = await serve();
    expect((await send(path)).status).toBe(503);
  });
});

it.each(['/dashboard/', '/api/quota/x', '/api', '/dashboard%2f', '//dashboard', '/health'])(
  'still asks for a token on %s',
  async (path) => {
    expect((await send(path)).status).toBe(401);
  },
);
