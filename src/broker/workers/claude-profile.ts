import { z } from 'zod';
import { RpcError, type RpcConnection } from './jsonrpc.ts';
import { WORKER_LIMITS, WorkerFailure, type WorkerProfile } from './types.ts';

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
 * Claude Code over `claude-agent-acp` with #174's lockdowns. Task 6a: the
 * start lockdown only. `PROFILES.claude` stays unverified until 6b wires this
 * in with mode-drift checks; until then `onSessionUpdate` fails closed.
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
  // Task 6b reads mode updates here; until then every update is a violation.
  onSessionUpdate: () => 'violation' as const,
});
