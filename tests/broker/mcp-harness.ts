import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  startHttpServer,
  type HttpOptions,
  type RunningHttpServer,
} from '../../src/broker/http.ts';
import { Inbox } from '../../src/broker/inbox.ts';
import { silentLogger } from '../../src/broker/log.ts';
import { Notifier, Questions } from '../../src/broker/questions.ts';
import type { Platform } from '../../src/shared/platform.ts';
import { TOKENS, USER_ID } from './fakes.ts';

/**
 * The MCP endpoint over real HTTP on a free port, around the test's own store
 * and service. Pass any other part the test checks or shares; the rest get
 * defaults that send nothing to Slack. Pass `notifier` along with any
 * `questions`, `inbox` or `tasks` built on it, or an answer won't wake a held
 * call. Close it in `afterEach`.
 */
export function startMcpServer(
  options: Pick<HttpOptions, 'store' | 'service'> & Partial<HttpOptions>,
): Promise<RunningHttpServer> {
  const { store, notifier = new Notifier() } = options;
  const shared = {
    store,
    queue: { kick: () => undefined },
    notifier,
    humanUserId: USER_ID,
  };
  const questions =
    options.questions ??
    new Questions({ ...shared, editor: { update: () => undefined }, log: silentLogger });
  const inbox =
    options.inbox ?? new Inbox({ ...shared, questions, reactions: { add: () => undefined } });
  return startHttpServer({
    port: 0,
    tokens: TOKENS,
    log: silentLogger,
    ...options,
    notifier,
    questions,
    inbox,
  });
}

/** An MCP client signed in with the platform's token. The test closes it. */
export async function connectMcp(port: number, platform: Platform): Promise<Client> {
  const client = new Client({ name: `vitest-${platform}`, version: '0.0.0' });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${TOKENS[platform]}` } },
    }),
  );
  return client;
}

/** The text an agent reads in a tool result. */
export function textOf(result: Awaited<ReturnType<Client['callTool']>>): string {
  return (result.content as { text: string }[]).map((c) => c.text).join('\n');
}
