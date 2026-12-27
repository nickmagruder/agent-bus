import { request, ServerResponse, type IncomingMessage } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Approvals } from '../../src/broker/approvals.ts';
import {
  startHttpServer,
  type HttpOptions,
  type RunningHttpServer,
} from '../../src/broker/http.ts';
import { Inbox, REACTION } from '../../src/broker/inbox.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { Notifier, Questions } from '../../src/broker/questions.ts';
import { BusService, LIMITS } from '../../src/broker/service.ts';
import { Store } from '../../src/broker/store.ts';
import { approvalRequestSchema } from '../../src/shared/hook-protocol.ts';
import { TOKENS, USER_ID } from './fakes.ts';

const CHANNEL = 'C_STOP';
const ROOT_TS = '1700000200.000001';
const REPLY_TS = '1700000200.000002';

let store: Store;
let service: BusService;
let inbox: Inbox;
let http: RunningHttpServer;
let serverOptions: HttpOptions;
let reactions: { channel: string; ts: string; name: string }[];
let lastResponse: ServerResponse | undefined;
let turnEnded: ReturnType<typeof vi.fn<NonNullable<HttpOptions['turnEnded']>>>;
let logs: { level: string; message: string; data?: Record<string, unknown> }[];

beforeEach(async () => {
  store = new Store(':memory:');
  reactions = [];
  logs = [];
  const queue = { kick: () => undefined };
  const notifier = new Notifier();
  const questions = new Questions({
    store,
    queue,
    notifier,
    editor: { update: () => undefined },
    humanUserId: USER_ID,
    log: silentLogger,
  });
  inbox = new Inbox({
    store,
    queue,
    notifier,
    questions,
    humanUserId: USER_ID,
    reactions: { add: (channel, ts, name) => reactions.push({ channel, ts, name }) },
  });
  service = new BusService(store, queue);
  turnEnded = vi.fn();
  serverOptions = {
    port: 0,
    tokens: TOKENS,
    service,
    store,
    inbox,
    questions,
    notifier,
    turnEnded,
    log: (level, message, data) => logs.push({ level, message, ...(data ? { data } : {}) }),
  };
  http = await startHttpServer(serverOptions);
  http.server.prependListener('request', (_req, res: ServerResponse) => (lastResponse = res));
});

afterEach(async () => {
  await http.close();
  store.close();
});

/** A Claude session with my reply waiting in its inbox. */
function sessionWithReply(): string {
  const { session } = service.hook('claude', { event: 'SessionStart', appSessionId: 'app-1' });
  store.setThread(session, CHANNEL, ROOT_TS);
  inbox.receive({
    channel: CHANNEL,
    channelType: 'channel',
    ts: REPLY_TS,
    threadTs: ROOT_TS,
    user: USER_ID,
    text: 'Use plan B',
    hasFiles: false,
  });
  return session;
}

/** POSTs a Stop hook; resolves with the body, or undefined if the connection dropped. */
function postStop(): Promise<string | undefined> {
  return postHook('Stop', 'app-1');
}

function postHook(
  event: string,
  appSessionId: string,
  extra: Record<string, unknown> = {},
  token = TOKENS.claude,
): Promise<string | undefined> {
  return new Promise((resolve) => {
    const req = request(
      {
        host: '127.0.0.1',
        port: http.port,
        path: '/hook',
        method: 'POST',
        headers: {
          host: `127.0.0.1:${http.port}`,
          authorization: `Bearer ${token}`,
          'content-type': 'application/json',
        },
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => (body += chunk));
        res.on('end', () => resolve(body));
        res.on('error', () => resolve(undefined));
      },
    );
    req.on('error', () => resolve(undefined));
    req.end(JSON.stringify({ event, appSessionId, ...extra }));
  });
}

describe('/approval on a bare server', () => {
  it('answers unknown when the server was given none', async () => {
    const response = await fetch(`http://127.0.0.1:${http.port}/approval`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKENS.claude}`, 'content-type': 'application/json' },
      body: JSON.stringify({ approvalId: 'ap-0123456789ab', appSessionId: 'app-1' }),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ outcome: 'unknown' });
  });

  it('opens no round for a hook that hung up while its body was read', async () => {
    await http.close();
    const waitForHook = vi.fn<Approvals['waitForHook']>(() => Promise.resolve('approved'));
    http = await startHttpServer({
      ...serverOptions,
      approvals: { waitForHook } as unknown as Approvals,
    });
    let serverRequest: IncomingMessage | undefined;
    http.server.prependListener('request', (req: IncomingMessage) => (serverRequest = req));
    const ask = () =>
      fetch(`http://127.0.0.1:${http.port}/approval`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKENS.claude}`, 'content-type': 'application/json' },
        body: JSON.stringify({ approvalId: 'ap-0123456789ab', appSessionId: 'app-1' }),
      });
    // A live hook waits.
    expect(await (await ask()).json()).toEqual({ outcome: 'approved' });
    expect(waitForHook).toHaveBeenCalledTimes(1);
    // The connection closes after the body was read, before the round would
    // start listening for the close.
    const parse = approvalRequestSchema.safeParse.bind(approvalRequestSchema);
    const spy = vi.spyOn(approvalRequestSchema, 'safeParse').mockImplementation(((
      data: unknown,
    ) => {
      serverRequest?.socket.destroy();
      return parse(data);
    }) as typeof approvalRequestSchema.safeParse);
    try {
      await expect(ask()).rejects.toThrow();
    } finally {
      spy.mockRestore();
    }
    expect(waitForHook).toHaveBeenCalledTimes(1);
  });
});

describe('/hook bus-ID delivery', () => {
  const contextOf = (body: string | undefined) =>
    (JSON.parse(body ?? '{}') as { context?: string }).context;
  const recorded = () =>
    store.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'hook.context_delivered'")
      .get();

  it('records the bus ID as delivered once the SessionStart response is written', async () => {
    expect(contextOf(await postHook('SessionStart', 'app-9'))).toMatch(/^agent-bus: /);
    await expect.poll(recorded).toEqual({ n: 1 });
    expect(contextOf(await postHook('UserPromptSubmit', 'app-9'))).toBeUndefined();
  });

  it('re-sends it on the first prompt when the SessionStart response was cut', async () => {
    const hook = service.hook.bind(service);
    service.hook = (platform, input, check) => {
      const result = hook(platform, input, check);
      lastResponse?.destroy();
      return result;
    };
    expect(await postHook('SessionStart', 'app-9')).toBeUndefined();
    service.hook = hook;
    expect(recorded()).toEqual({ n: 0 });
    expect(contextOf(await postHook('UserPromptSubmit', 'app-9'))).toMatch(/^agent-bus: /);
    await expect.poll(recorded).toEqual({ n: 1 });
    expect(contextOf(await postHook('UserPromptSubmit', 'app-9'))).toBeUndefined();
  });

  it('logs a failure after the response instead of crashing the broker', async () => {
    service.markContextDelivered = () => {
      throw new Error('database is locked');
    };
    expect(contextOf(await postHook('SessionStart', 'app-9'))).toMatch(/^agent-bus: /);
    await expect
      .poll(() => logs)
      .toContainEqual({
        level: 'error',
        message: 'hook context record failed',
        data: { error: 'database is locked' },
      });
    // The broker still answers.
    expect(contextOf(await postHook('UserPromptSubmit', 'app-9'))).toMatch(/^agent-bus: /);
  });

  it('re-sends it when the response was written too late for the hook to read', async () => {
    // A busy broker: the request takes longer than the confirm window, so the
    // hook (2 s timeout) may have given up even though 'finish' fires.
    const realNow = performance.now.bind(performance);
    let offset = 0;
    const spy = vi.spyOn(performance, 'now').mockImplementation(() => realNow() + offset);
    const hook = service.hook.bind(service);
    service.hook = (platform, input, check) => {
      offset += LIMITS.contextConfirmMs + 500;
      return hook(platform, input, check);
    };
    try {
      expect(contextOf(await postHook('SessionStart', 'app-9'))).toMatch(/^agent-bus: /);
      await expect.poll(recorded).toEqual({ n: 1 });
    } finally {
      service.hook = hook;
      spy.mockRestore();
    }
    const [slow] = store.db
      .prepare("SELECT data FROM events WHERE kind = 'hook.context_delivered'")
      .all() as { data: string }[];
    expect(JSON.parse(slow?.data ?? '{}')).toMatchObject({ fast: 'no' });
    // Written, but maybe never read: the first prompt re-sends it, quickly this time.
    expect(contextOf(await postHook('UserPromptSubmit', 'app-9'))).toMatch(/^agent-bus: /);
    await expect.poll(recorded).toEqual({ n: 2 });
    // One fast delivery is enough (two deliveries is below the slow cap of 3).
    expect(contextOf(await postHook('UserPromptSubmit', 'app-9'))).toBeUndefined();
  });

  it('antigravity records SessionStart delivery and recovers on PreInvocation (invocationNum 0) when cut', async () => {
    const hook = service.hook.bind(service);
    service.hook = (platform, input, check, offers) => {
      const result = hook(platform, input, check, offers);
      lastResponse?.destroy();
      return result;
    };
    expect(await postHook('SessionStart', 'agy-9', {}, TOKENS.antigravity)).toBeUndefined();
    service.hook = hook;
    expect(recorded()).toEqual({ n: 0 });
    expect(
      contextOf(await postHook('PreInvocation', 'agy-9', { invocationNum: 0 }, TOKENS.antigravity)),
    ).toMatch(/^agent-bus: /);
    await expect.poll(recorded).toEqual({ n: 1 });
    expect(
      contextOf(await postHook('PreInvocation', 'agy-9', { invocationNum: 0 }, TOKENS.antigravity)),
    ).toBeUndefined();
  });
});

describe('/hook Stop quota refresh (#271)', () => {
  it('waits for the Stop that ends the turn, not one that keeps the agent going', async () => {
    sessionWithReply();
    expect(JSON.parse((await postStop()) ?? '{}')).toMatchObject({ action: 'blocked' });
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(turnEnded).not.toHaveBeenCalled();
    await postHook('Stop', 'app-1', { stopHookActive: true });
    await expect.poll(() => turnEnded.mock.calls).toEqual([['claude']]);
  });

  it('starts only once the response is written, and a throw there is just logged', async () => {
    const end = vi.spyOn(ServerResponse.prototype, 'end');
    let written: boolean | undefined;
    turnEnded.mockImplementation(() => {
      written = (end.mock.contexts.at(-1) as ServerResponse | undefined)?.writableFinished;
      throw new Error('boom');
    });
    try {
      expect(JSON.parse((await postStop()) ?? '{}')).toHaveProperty('action');
      await expect
        .poll(() => logs)
        .toContainEqual({
          level: 'error',
          message: 'hook quota refresh failed',
          data: { error: 'boom' },
        });
      expect(written).toBe(true);
    } finally {
      end.mockRestore();
    }
  });
});

const delivered = { channel: CHANNEL, ts: REPLY_TS, name: REACTION.delivered };

describe('/hook Stop delivery', () => {
  it('confirms the replies (✅) when the next Stop shows the app kept the agent going', async () => {
    const session = sessionWithReply();
    const body = JSON.parse((await postStop()) ?? '{}') as { action: string; reason: string };
    expect(body.action).toBe('blocked');
    expect(body.reason).toContain('Use plan B');
    expect(store.countUndelivered(session)).toBe(0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(reactions).not.toContainEqual(delivered);
    // The agent read it and stops again: stop_hook_active.
    await postHook('Stop', 'app-1', { stopHookActive: true });
    expect(reactions).toContainEqual(delivered);
  });

  it.each(['Stop', 'UserPromptSubmit', 'SessionStart'])(
    'puts the replies back when a %s shows the block never reached the agent',
    async (event) => {
      const session = sessionWithReply();
      await postStop();
      expect(store.countUndelivered(session)).toBe(0);
      const answer = JSON.parse((await postHook(event, 'app-1')) ?? '{}') as {
        action: string;
        reason?: string;
      };
      if (event === 'Stop') {
        // The same Stop offers them again.
        expect(answer).toMatchObject({ action: 'blocked' });
        expect(answer.reason).toContain('Use plan B');
      } else {
        expect(store.countUndelivered(session)).toBe(1);
      }
      expect(reactions).not.toContainEqual(delivered);
    },
  );

  it('puts the replies back when the hook is gone before the response is written', async () => {
    const session = sessionWithReply();
    const hook = service.hook.bind(service);
    service.hook = (platform, input, check) => {
      const result = hook(platform, input, check);
      // The hook process timed out while the broker was busy.
      lastResponse?.destroy();
      return result;
    };
    expect(await postStop()).toBeUndefined();
    await expect.poll(() => store.countUndelivered(session)).toBe(1);
    expect(reactions).not.toContainEqual(delivered);
    const undone = store.db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'inbox.undelivered'")
      .get();
    expect(undone).toEqual({ n: 1 });

    // The next stop hands the reply over again.
    service.hook = hook;
    const body = JSON.parse((await postStop()) ?? '{}') as { reason: string };
    expect(body.reason).toContain('Use plan B');
  });

  it('takes nothing for a request whose connection already closed', async () => {
    const session = sessionWithReply();
    const hook = service.hook.bind(service);
    let check: unknown = 'not called';
    service.hook = (platform, input, stopInbox) => {
      check = stopInbox;
      return hook(platform, input, stopInbox);
    };
    // Close the socket as soon as the body has been read, before routing.
    http.server.prependListener('request', (req) => {
      req.on('end', () => req.socket.destroy());
    });
    await postStop();
    await expect.poll(() => check).toBeUndefined();
    expect(store.countUndelivered(session)).toBe(1);
  });

  it('antigravity Stop blocks with unread replies, survives PreInvocation, and confirms on stopHookActive (AG6)', async () => {
    const startBody = JSON.parse(
      (await postHook('SessionStart', 'agy-stop', { project: 'agent-bus' }, TOKENS.antigravity)) ??
        '{}',
    ) as { session: string };
    const session = startBody.session;
    await expect
      .poll(() =>
        store.db
          .prepare("SELECT COUNT(*) AS n FROM events WHERE kind = 'hook.context_delivered'")
          .get(),
      )
      .toEqual({ n: 1 });

    store.setThread(session, CHANNEL, ROOT_TS);
    inbox.receive({
      channel: CHANNEL,
      channelType: 'channel',
      ts: REPLY_TS,
      threadTs: ROOT_TS,
      user: USER_ID,
      text: 'please add a test',
      hasFiles: false,
    });

    const stop1 = JSON.parse(
      (await postHook('Stop', 'agy-stop', { stopHookActive: false }, TOKENS.antigravity)) ?? '{}',
    ) as { action: string; reason?: string };
    expect(stop1.action).toBe('blocked');
    expect(stop1.reason).toContain('please add a test');
    expect(store.countUndelivered(session)).toBe(0);
    expect(reactions).not.toContainEqual(delivered);

    // PreInvocation inside the continued turn (both invocationNum 1 and 0) must not putBack the open Stop offer:
    for (const invocationNum of [1, 0]) {
      const pre = JSON.parse(
        (await postHook('PreInvocation', 'agy-stop', { invocationNum }, TOKENS.antigravity)) ??
          '{}',
      ) as { action: string };
      expect(pre.action).toBe('ignored');
      expect(store.countUndelivered(session)).toBe(0);
      expect(reactions).not.toContainEqual(delivered);
    }

    // Second Stop with stopHookActive: true confirms delivery (✅), does not re-block,
    // and still sees lastStopBlocked(session) through PreInvocation so it pings ('sent'):
    const stop2 = JSON.parse(
      (await postHook('Stop', 'agy-stop', { stopHookActive: true }, TOKENS.antigravity)) ?? '{}',
    ) as { action: string };
    expect(stop2.action).toBe('sent');
    expect(reactions).toContainEqual(delivered);
  });

  it('antigravity unconfirmed Stop puts replies back and re-offers on next Stop without stopHookActive (AG6)', async () => {
    const startBody = JSON.parse(
      (await postHook(
        'SessionStart',
        'agy-rollback',
        { project: 'agent-bus' },
        TOKENS.antigravity,
      )) ?? '{}',
    ) as { session: string };
    const session = startBody.session;
    store.setThread(session, CHANNEL, ROOT_TS);
    inbox.receive({
      channel: CHANNEL,
      channelType: 'channel',
      ts: REPLY_TS,
      threadTs: ROOT_TS,
      user: USER_ID,
      text: 'retry this',
      hasFiles: false,
    });

    const first = JSON.parse(
      (await postHook('Stop', 'agy-rollback', { stopHookActive: false }, TOKENS.antigravity)) ??
        '{}',
    ) as { action: string; reason?: string };
    expect(first.action).toBe('blocked');
    expect(first.reason).toContain('retry this');
    expect(store.countUndelivered(session)).toBe(0);

    // Next Stop arrives without stopHookActive (the earlier continue never reached the agent):
    const retried = JSON.parse(
      (await postHook('Stop', 'agy-rollback', { stopHookActive: false }, TOKENS.antigravity)) ??
        '{}',
    ) as { action: string; reason?: string };
    expect(retried.action).toBe('blocked');
    expect(retried.reason).toContain('retry this');
    expect(reactions).not.toContainEqual(delivered);
  });

  describe.each([
    ['without a surface', {}],
    ['marked desktop', { surface: 'desktop' }],
  ])('a Copilot CLI Stop offer, then a hook %s (#173)', (_name, surface) => {
    const copilotHook = async (event: string, extra: Record<string, unknown>) =>
      JSON.parse((await postHook(event, 'cp-1', extra, TOKENS.copilot)) ?? '{}') as {
        session: string;
        action: string;
        reason?: string;
      };

    /** A CLI session whose Stop was just blocked with my reply. */
    async function offered(): Promise<string> {
      const { session } = await copilotHook('SessionStart', { surface: 'cli' });
      store.setThread(session, CHANNEL, ROOT_TS);
      inbox.receive({
        channel: CHANNEL,
        channelType: 'channel',
        ts: REPLY_TS,
        threadTs: ROOT_TS,
        user: USER_ID,
        text: 'Use plan B',
        hasFiles: false,
      });
      const stop = await copilotHook('Stop', { surface: 'cli' });
      expect(stop.action).toBe('blocked');
      expect(stop.reason).toContain('Use plan B');
      expect(store.countUndelivered(session)).toBe(0);
      return session;
    }

    it('puts the reply back on another turn event', async () => {
      const session = await offered();
      await copilotHook('UserPromptSubmit', surface);
      expect(store.getSession(session)?.surface).toBe('desktop');
      expect(store.countUndelivered(session)).toBe(1);
      expect(reactions).not.toContainEqual(delivered);
    });

    it('confirms the reply on a stop_hook_active Stop, and offers nothing new', async () => {
      const session = await offered();
      const stop = await copilotHook('Stop', { ...surface, stopHookActive: true });
      expect(stop.action).not.toBe('blocked');
      expect(store.countUndelivered(session)).toBe(0);
      await expect.poll(() => reactions).toContainEqual(delivered);
    });
  });
});
