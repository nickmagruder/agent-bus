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

const selectItem = z.looseObject({
  value: z.string().optional(),
  options: z.array(z.looseObject({ value: z.string() })).optional(),
});
const configOption = z.looseObject({
  id: z.unknown().optional(),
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

/** A select option's values, groups flattened one level; `undefined` when unreadable. */
function valuesOf(option: z.infer<typeof configOption> | undefined): string[] | undefined {
  if (option?.options === undefined) return [];
  const items = z.array(selectItem).safeParse(option.options);
  if (!items.success) return undefined;
  return items.data.flatMap((item) => [
    ...(item.value === undefined ? [] : [item.value]),
    ...(item.options ?? []).map((o) => o.value),
  ]);
}

const modeOf = (options: readonly z.infer<typeof configOption>[] | null | undefined) =>
  options?.find((o) => o.id === MODE_OPTION);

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
  const mode = parsed.success ? modeOf(parsed.data.configOptions) : undefined;
  if (mode?.currentValue !== DEFAULT_MODE) {
    throw lockdown('worker did not confirm the default mode');
  }
  const values = valuesOf(mode);
  if (values === undefined) throw lockdown('worker sent unreadable mode values');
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
    const values = valuesOf(modeOf(parsed.data?.configOptions));
    if (values === undefined) throw lockdown('worker sent unreadable mode values');
    if ([...listed, ...values].includes(BYPASS)) {
      throw lockdown('worker offers bypassPermissions');
    }
    await enforceDefaultMode(request, sessionId);
  },
  // Task 6b reads mode updates here; until then every update is a violation.
  onSessionUpdate: () => 'violation' as const,
});
