import { z } from 'zod';
import { RpcError, type RpcConnection } from './jsonrpc.ts';
import { AGENT_BUS_MCP_NAME, WORKER_LIMITS, WorkerFailure, type WorkerProfile } from './types.ts';

const MODE_OPTION = 'mode';
const DEFAULT_MODE = 'default';
const BYPASS = 'bypassPermissions';

/** Freezes a plain object tree at every level. */
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/**
 * The `_meta` of every Claude `session/new` and `session/load` (#174): no
 * settings files, no hooks, no bypass. `mcpServersDelivery: 'initialize'`
 * keeps `mcpServers[].env`, and so the bus token, off `claude.exe`'s command
 * line (D-F); the meta never carries `extraArgs` or `executableArgs`, which
 * could switch that delivery to argv.
 */
export const CLAUDE_SESSION_META = deepFreeze({
  claudeCode: {
    options: {
      settingSources: [],
      settings: { disableAllHooks: true },
      allowDangerouslySkipPermissions: false,
      mcpServersDelivery: 'initialize',
    },
  },
} as const);

const lockdown = (message: string): WorkerFailure => new WorkerFailure('lockdown', message);

/** One value; it can't nest a list of its own (groups go one level deep only). */
const selectValue = z.looseObject({ value: z.string(), options: z.undefined().optional() });
/** A value or a group of values, exactly one: an item with neither or both is unreadable. */
const selectItem = z.union([
  z.looseObject({ value: z.string(), options: z.undefined().optional() }),
  z.looseObject({ value: z.undefined().optional(), options: z.array(selectValue) }),
]);
const configOption = z.looseObject({
  id: z.unknown().optional(),
  category: z.unknown().optional(),
  currentValue: z.unknown().optional(),
  options: z.unknown().optional(),
});
const setConfigAnswer = z.looseObject({ configOptions: z.array(configOption) });
const sessionAnswer = z
  .looseObject({
    modes: z.looseObject({ availableModes: z.array(z.looseObject({ id: z.string() })) }).nullish(),
    configOptions: z.array(configOption).nullish(),
  })
  .nullable();

type ConfigOption = z.infer<typeof configOption>;

/** A select option's values, groups flattened one level; `undefined` when unreadable or missing. */
function valuesOf(option: ConfigOption): string[] | undefined {
  const items = z.array(selectItem).safeParse(option.options);
  if (!items.success) return undefined;
  return items.data.flatMap((item) =>
    item.value === undefined ? item.options.map((o) => o.value) : [item.value],
  );
}

/**
 * Every value the mode-like options (`id` or `category` `mode`) offer or hold
 * as `currentValue`. `undefined` when any of them has no readable list of
 * values or a `currentValue` that isn't a string, or two claim the `mode` id.
 * A missing `currentValue` adds nothing: the forced set checks the `mode`
 * option's own.
 */
function modeValues(options: readonly ConfigOption[] | null | undefined): string[] | undefined {
  const modeLike = (options ?? []).filter(
    (o) => o.id === MODE_OPTION || o.category === MODE_OPTION,
  );
  if (modeLike.filter((o) => o.id === MODE_OPTION).length > 1) return undefined;
  const values: string[] = [];
  for (const option of modeLike) {
    const offered = valuesOf(option);
    const current = option.currentValue;
    if (offered === undefined || (current !== undefined && typeof current !== 'string')) {
      return undefined;
    }
    values.push(...offered, ...(current === undefined ? [] : [current]));
  }
  return values;
}

/**
 * Sets the session's mode option to `default` (never `session/set_mode`) and
 * fails `lockdown` unless the answer confirms it and offers no
 * `bypassPermissions`. A refused set is a lockdown too; other errors (a closed
 * pipe, a timeout) pass on for the adapter to map.
 */
export async function enforceDefaultMode(
  request: RpcConnection['request'],
  sessionId: string,
): Promise<void> {
  let answer: unknown;
  try {
    answer = await request(
      'session/set_config_option',
      { sessionId, configId: MODE_OPTION, value: DEFAULT_MODE },
      z.unknown(),
      WORKER_LIMITS.configMs,
    );
  } catch (e) {
    if (e instanceof RpcError) throw lockdown(`worker refused the default mode (error ${e.code})`);
    throw e;
  }
  const parsed = setConfigAnswer.safeParse(answer);
  const options = parsed.success ? parsed.data.configOptions : undefined;
  if (options?.find((o) => o.id === MODE_OPTION)?.currentValue !== DEFAULT_MODE) {
    throw lockdown('worker did not confirm the default mode');
  }
  const values = modeValues(options);
  if (values === undefined) throw lockdown('worker sent unreadable mode options');
  if (values.includes(BYPASS)) throw lockdown('worker offers bypassPermissions');
}

/**
 * The ACP v1 `session/update` kinds that report a mode, as the
 * `@agentclientprotocol/sdk` 2.14.0 schema (`schema/v1/schema.json`) names
 * them: `CurrentModeUpdate` and `ConfigOptionUpdate`. Task 7's live suite
 * checks them against that file.
 */
export const ACP_MODE_UPDATE_KINDS: readonly string[] = Object.freeze([
  'current_mode_update',
  'config_option_update',
]);

const modeUpdate = z.union([
  z.looseObject({ sessionUpdate: z.literal('current_mode_update'), currentModeId: z.string() }),
  z.looseObject({
    sessionUpdate: z.literal('config_option_update'),
    configOptions: z.array(configOption),
  }),
]);

/**
 * `ok` unless a mode update leaves `default`: a `current_mode_update` to any
 * other mode, or a `config_option_update` whose mode-like options hold
 * anything but `default`, offer `bypassPermissions` or can't be read. One
 * without a mode option (a subagent's model report) changes no mode. A
 * mode-update kind that doesn't parse is a violation; other kinds are `ok`.
 */
function checkModeUpdate(update: unknown): 'ok' | 'violation' {
  const kind = z.looseObject({ sessionUpdate: z.string() }).safeParse(update);
  if (!kind.success || !ACP_MODE_UPDATE_KINDS.includes(kind.data.sessionUpdate)) return 'ok';
  const parsed = modeUpdate.safeParse(update);
  if (!parsed.success) return 'violation';
  const u = parsed.data;
  if (u.sessionUpdate === 'current_mode_update') {
    return u.currentModeId === DEFAULT_MODE ? 'ok' : 'violation';
  }
  const modeLike = u.configOptions.filter(
    (o) => o.id === MODE_OPTION || o.category === MODE_OPTION,
  );
  const values = modeValues(modeLike);
  if (values === undefined || values.includes(BYPASS)) return 'violation';
  return modeLike.every((o) => o.currentValue === DEFAULT_MODE) ? 'ok' : 'violation';
}

const BUS_TOOL_PREFIX = `mcp__${AGENT_BUS_MCP_NAME}__`;
/**
 * `_meta.claudeCode` of a permission request's tool call: Claude Code's own
 * tool name and the MCP server serving it. `claude-agent-acp` copies both from
 * the `canUseTool` callback; the title and `rawInput` hold model-written text
 * and are never read. `source` says where the server came from: `dynamic` is
 * one passed in `mcpServers`, unlike a user, project or plugin server that
 * took the same name.
 */
const busToolCall = z.looseObject({
  _meta: z.looseObject({
    claudeCode: z.looseObject({
      toolName: z.string(),
      mcpServer: z.looseObject({
        name: z.literal(AGENT_BUS_MCP_NAME),
        source: z.literal('dynamic'),
      }),
    }),
  }),
});

/**
 * The agent-bus tool a Claude permission request is for, else `undefined`
 * (#325). A subagent's call (`parentToolUseId` beside the name) counts the
 * same: it uses the worker's one bridge and identity, under the same broker
 * checks. Refusing it couldn't be relied on, since the adapter leaves
 * `parentToolUseId` out when it can't place the subagent.
 */
function claudeBusTool(toolCall: unknown): string | undefined {
  const parsed = busToolCall.safeParse(toolCall);
  if (!parsed.success) return undefined;
  const { toolName } = parsed.data._meta.claudeCode;
  return toolName.startsWith(BUS_TOOL_PREFIX) ? toolName.slice(BUS_TOOL_PREFIX.length) : undefined;
}

/**
 * Claude Code over `claude-agent-acp` with #174's lockdowns: the start
 * lockdown in `afterSession`, then every later mode report in
 * `onSessionUpdate`. `busTool` names the agent-bus tool a permission request
 * is for.
 */
export const claudeProfile: WorkerProfile = Object.freeze({
  platform: 'claude' as const,
  verified: true,
  sessionMeta: () => CLAUDE_SESSION_META,
  async afterSession({
    request,
    sessionId,
    response,
  }: Parameters<WorkerProfile['afterSession']>[0]): Promise<void> {
    const parsed = sessionAnswer.safeParse(response);
    if (!parsed.success) throw lockdown('worker sent unreadable session modes');
    const listed = parsed.data?.modes?.availableModes.map((m) => m.id) ?? [];
    const values = modeValues(parsed.data?.configOptions);
    if (values === undefined) throw lockdown('worker sent unreadable mode options');
    if ([...listed, ...values].includes(BYPASS)) {
      throw lockdown('worker offers bypassPermissions');
    }
    await enforceDefaultMode(request, sessionId);
  },
  onSessionUpdate: checkModeUpdate,
  busTool: claudeBusTool,
});
