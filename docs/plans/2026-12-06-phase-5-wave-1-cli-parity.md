# Phase 5 Wave 1: CLI Parity & Coexistence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Review gate before executing:** Per [`docs/plans/README.md`](README.md), obtain a read-only review of this plan and [`docs/phase-5.md`](../phase-5.md) from a separate session (cross-reviewed across Claude, Antigravity, or GitHub Copilot — never the authoring session) before starting Task 0. Fold findings into the spec and plan, and record the review date and blocker count in `docs/phase-5.md`.
>
> **Committed apart from its work (exception to `docs/plans/README.md` "Committing"):** #170's design asks for this plan to merge on its own, before any Wave 1 code, so it lands in its own PR rather than on the work's branch. Merge order: #182 (spec) → #183 → this plan's PR, so `docs/phase-5.md` exists on `main` before this plan links it.

**Goal:** Deliver Wave 1 passive CLI parity and desktop coexistence for `claude`, `copilot`, and `agy` via a declarative `HookDialect` registry, `AGENT_BUS_WORKER_HOOK_SKIP` worker protection, SQLite per-session `surface`/`hook_verified` tracking, and surface-gated Copilot CLI graduation from D7 pool-only limits.

**Architecture:** Run isolated Windows spikes (Task 0) first to verify `agy` CLI hook parity with Antigravity App and standalone Copilot CLI hooks, MCP auth, progress heartbeats, context injection, `--resume` stability, and Copilot Desktop coexistence, without reaching the live broker, Slack or live agent configs. Then replace `src/cli/hook-extract.ts`'s inline platform branches with `src/cli/hook-dialect.ts`, add migration v14 (`sessions.surface`, `sessions.hook_verified`), and switch `BusService` and `TaskService` from hardcoded `'copilot'` exclusions to per-session capability checks (hook-verified, `surface = 'cli'`, and the S1.2 capability flags) while keeping Copilot Desktop pool-only.

**Tech Stack:** Node 24 (type stripping), TypeScript, `node:sqlite`, `@modelcontextprotocol/sdk`, `zod`, Vitest.

**Spec:** [`docs/phase-5.md`](../phase-5.md) (decisions P5-1 to P5-6), within [`docs/design.md`](../design.md).

**Issues:** [#171](https://github.com/nickmagruder/agent-bus/issues/171), [#172](https://github.com/nickmagruder/agent-bus/issues/172), [#173](https://github.com/nickmagruder/agent-bus/issues/173) (plan tracked under [#170](https://github.com/nickmagruder/agent-bus/issues/170)).

**Branches and PRs:** each issue gets its own branch off `main` and its own PR, merged in order; each starts only after the previous one merged (so `docs/phase-5.md` from #182 is already on `main`).

| Tasks     | Branch                          | PR closes | Base                     |
| --------- | ------------------------------- | --------- | ------------------------ |
| Task 0    | `docs/171-wave-1-spikes`        | #171      | `main` after #182 merged |
| Tasks 1–2 | `feat/172-hook-dialect-v14`     | #172      | `main` after #171's PR   |
| Tasks 3–4 | `feat/173-copilot-cli-graduate` | #173      | `main` after #172's PR   |

## Global Constraints

- Only erasable TypeScript syntax; relative imports end in `.ts`; `src/shared/` never imports `src/broker/`.
- Reuse existing `src/cli/mcp-bridge.ts` (`node src/cli/mcp-bridge.ts <platform>`); do not duplicate stdio bridging.
- Keep one `'copilot'` platform and `AGENT_BUS_TOKEN_COPILOT` (P5-3); never write tokens to config files.
- Hooks must never fail the agent: catch everything, exit 0, and send only the fields in `src/shared/hook-protocol.ts`.
- Keep `'copilot'` and `'antigravity'` out of `REMOTE_APPROVAL_PLATFORMS` (`AGENT_BUS_REMOTE_APPROVALS`) and returning `'deny_only'` in `classifyApproval` unless Spike S1.3 proves fail-closed timeout behavior and a separate security task audits Copilot's tool summaries.
- Keep the hard `platform === 'claude' || platform === 'codex'` gate in `runHook` (`src/cli/hook.ts:121-124`) before any `/approval` wait; a dialect's `renderPermission` never stands in for it.
- Never expose `app_session_id`, `key_hash`, `surface`, `hook_verified` or Slack thread IDs in `AgentCard` (`list_agents`), public text, or audit logs (T14).
- Every change to hook blocking, session capabilities, or migrations requires tests for every branch (AGENTS.md "Working rules"); zero `.only`, `.skip`, or lint/type suppressions.
- Spikes never reach the live broker, live SQLite or Slack, never use a real token, and leave every live agent config byte-for-byte as they found it (Task 0 Step 0).
- Public repo: zero tokens, Slack IDs, personal local paths, or private-repo names in tracked files. Commit messages: plain imperative ≤ 72 chars.

## Review Focus

- **Unverified Copilot Desktop session impersonating CLI via MCP `register`:** An MCP-only `register` call has no `/hook` proof and must always leave `hook_verified = 0` (`surface = 'desktop'`), so a hookless Copilot Desktop session can never accept a named `to_session` task that would strand on restart. Tests: Task 2 `hooks.test.ts`, Task 3 `tasks.test.ts`.
- **Copilot Desktop hooks that fire after all:** a Copilot hook session without `--surface cli` is hook-verified but stays `surface = 'desktop'`, and only `surface = 'cli'` Copilot sessions graduate, so a Desktop that reads the hook file without the flag stays pool-only. Tests: Task 3 `tasks.test.ts`, `hooks.test.ts` and `leases.test.ts` (the existing Copilot tests stay unchanged as the Desktop regression; the new Copilot Desktop lease tests cover automatic leases).
- **A verified Copilot CLI session that never learned its bus ID (context injection ignored):** it would be named-targetable but its agent registers a second, unverified session, stranding tasks. A Copilot session is a named target only after it used its ID in an MCP call since its last `SessionStart`. Tests: Task 3 `tasks.test.ts`.
- **Copilot CLI subagent hooks rotating parent keys or stealing `Stop` replies:** Copilot CLI injects `parentAgentId` (camelCase) or `parent_agent_id` (Claude-compat snake_case) on subagent events; failing to drop them before `findRepo` / `/hook` creates phantom sessions and rotates keys like AG8. Tests: Task 1 `hook-extract.test.ts` and `hook.test.ts` (silent: no `note`, no fetch).
- **Global user hooks firing inside future broker-spawned workers (P5-6):** When `AGENT_BUS_WORKER_HOOK_SKIP=1` is present in `env`, `runHook` must return `{ stdout: '' }` as its first statement, before `parseArgs`, tokens or `.git` walks, even for flags it doesn't know. Tests: Task 1 `hook.test.ts`.
- **Mixed camelCase vs. Claude-compat Copilot hook payloads:** `HOOK_DIALECTS.copilot.normalizeEvent` canonicalizes `sessionStart` → `SessionStart`, `userPromptSubmitted` → `UserPromptSubmit`, `agentStop` → `Stop`, `sessionEnd` → `SessionEnd`, `permissionRequest` → `PermissionRequest`, and leaves Claude-compat names alone, so `BusService.hook` and `TURN_EVENTS` settle `StopDelivery` offers identically under either hook file style. Tests: Task 1 `hook-dialect.test.ts`, Task 3 `hooks.test.ts`.
- **Upgrading an existing v13 SQLite database:** Migration v14 defaults existing rows to `surface = 'desktop'`, backfills `hook_verified = 1` for rows with an `app_session_id`, and a later `/hook` for a CLI session updates `hook_verified` and `surface` in the same transaction as its `touchSession`. Tests: Task 2 `store.test.ts` and `hooks.test.ts`.

---

### Task 0: Isolated Wave 1 Windows CLI spikes (#171, S1.1–S1.3)

Branch `docs/171-wave-1-spikes`. Nothing here may reach the live broker, its SQLite database or Slack (#171 "Out of scope"), and every live agent config ends byte-for-byte as it started.

**Files:**

- Modify: `docs/phase-5.md` ("Remaining pre-code spikes" results; the P5-3 row already requires `surface = 'cli'` and a used bus ID, per #182)
- Modify: `docs/spikes/cli-orchestration.md` (§9 status notes for `1.2`, `2.2`, `2.3`, `2.5`)
- Scratch only, never committed: the spike logger script, its log file, config backups (all under `$env:TEMP\agent-bus-spike\`)

- [x] **Step 0: Isolate the spike shell from the live broker, Slack and live configs**

  1. Create the scratch folder `$env:TEMP\agent-bus-spike\` and write the logger there (not in the repo): a Node script listening on `127.0.0.1:<spike port>` (any free port other than the broker's) that answers `POST /hook` with `{"session":"spike","action":"ignored"}`, `GET /health` with 200, and acts as a minimal MCP echo server on `/mcp`. It appends one JSON line per request to `$env:TEMP\agent-bus-spike\log.jsonl` with **only**:
     - the path and, for MCP, the JSON-RPC `method`;
     - `authPresent: boolean` and `authIsDummy: boolean` for the `authorization` header, never its value;
     - for hook payloads, the event name and each top-level key's name with its JSON type (`string`, `number`, `boolean`, `object`, `array`, `null`), never values;
     - a fixed allowlist of non-sensitive derived values: `invocationNum` and `executionNum` (integers), `stop_hook_active` / `continuationActive` (booleans), `sameConversation` (`conversationId === rootConversationId`), `hasParentAgentId`, and `sessionIdTag` (the first 8 hex characters of SHA-256 of the session ID, to compare across `--resume`).
  2. In the spike shell only, point every hook and token at the logger and a dummy token:

     ```powershell
     $env:AGENT_BUS_PORT = '<spike port>'   # runHook reads it (src/cli/hook.ts:107)
     $env:AGENT_BUS_TOKEN_COPILOT = 'spike-dummy-not-a-token'
     $env:AGENT_BUS_TOKEN_ANTIGRAVITY = 'spike-dummy-not-a-token'
     $env:COPILOT_HOME = "$env:TEMP\agent-bus-spike\copilot-home"
     ```

     Any live agent-bus hook that fires from this shell (`node src/cli/hook.ts antigravity|copilot`) then lands on the logger, not the broker.

  3. Prefer isolated configs: the scratch `COPILOT_HOME` for S1.2's CLI hooks and MCP config, and `agy --settings <scratch file>` (or an isolated config dir) for S1.1 if P5-6 confirms one exists.
  4. If a shared file must change (`~/.gemini/config/` for `agy`, `~/.copilot/hooks/` for the Desktop check), first copy it to `$env:TEMP\agent-bus-spike\backup\` and record `Get-FileHash`; add only log-only entries that call the logger's script, never `node src/cli/hook.ts` (a Desktop app doesn't inherit the spike shell's `AGENT_BUS_PORT`). Afterwards restore the copy and check `(Get-FileHash <live>).Hash -eq (Get-FileHash <backup>).Hash` (or, where the file didn't exist before, that it's gone and the folder listing matches). The step isn't done until every hash matches.
  5. Check isolation before Step 1: one manual `node src/cli/hook.ts copilot --event sessionStart` with `{"sessionId":"spike"}` on stdin shows a line in `log.jsonl` with `authIsDummy: true`.

- [x] **Step 1: Verify `agy` CLI hook & MCP parity with Antigravity App (S1.1; partial, quota-limited)**

  Run an interactive `agy` CLI turn and a subagent call against the logger and `src/cli/mcp-bridge.ts antigravity` pointed at the logger's `/mcp`. Record, per event, the key names and types, and confirm `SessionStart`, `PreInvocation` (`invocationNum === 0` reset per turn), `Stop` (`decision: "continue"` incrementing `executionNum > 0`), and AG8 (`sameConversation === false` on subagents) match `docs/antigravity.md`. Keep the recorded key names: Task 1's `agy` fixture test is built from them.

- [x] **Step 2: Verify Copilot CLI hooks, MCP, heartbeats, context, and `--resume` (S1.2; Desktop coexistence not run)**

  With hooks in the scratch `COPILOT_HOME` (both camelCase `sessionStart`/`userPromptSubmitted`/`agentStop`/`sessionEnd`/`permissionRequest` and Claude-compat names), run a session, a `--resume` and a subagent in `copilot`. Record:
  - whether **every** event, `sessionStart` included, carries `sessionId` (without it `extractHookRequest` returns `undefined`), and whether `--resume` keeps the same `sessionIdTag`;
  - the tool-name key (`toolName` or other) and `typeof toolArgs` (published examples show a JSON **string**);
  - the subagent marker key (`parentAgentId` / `parent_agent_id`);
  - **whether context injection reaches the model:** a `sessionStart` and a `userPromptSubmitted` hook that print a harmless marker (`SPIKE-MARKER-42`) in the Claude-compatible `hookSpecificOutput.additionalContext` shape (and, if that fails, other documented shapes); ask the model for the marker and record which shape, if any, it sees;
  - against the logger's `/mcp`: `${AGENT_BUS_TOKEN_COPILOT}` header expansion (`authIsDummy: true`; else fall back to `src/cli/mcp-bridge.ts copilot`), `structuredContent` `from`/`trust` visibility, and a 200 s hold with 60 s `notifications/progress` heartbeats;
  - whether `agentStop`/`Stop` honors `{"decision":"block","reason":"…"}`, and the re-entry flag's key (`stop_hook_active` or equivalent);
  - **Desktop coexistence:** with log-only entries in the live `~/.copilot/hooks/` (Step 0.4 backup/restore), open Copilot Desktop: does it fire them, and does it show any error?

- [x] **Step 3: Check Copilot CLI `permissionRequest` timeout behavior (S1.3, optional)**

  Sleep past `timeoutSec` in a log-only `permissionRequest` hook on a harmless `git status` call. Record whether timeout falls back to the CLI prompt/denies (fail-closed) or auto-allows like `preToolUse` (fail-open → permanently excluded from `AGENT_BUS_REMOTE_APPROVALS`).

- [x] **Step 4: Record results, set capability values, and clean up**

  Update `docs/phase-5.md` and `docs/spikes/cli-orchestration.md` (stranger-checked: no personal paths, raw transcripts or log lines). Then fix the values later tasks consume:
  - `COPILOT_CLI.context` (Task 3) = whether S1.2's marker reached the model; `COPILOT_CLI.stopBlocks` (Task 3) = whether `agentStop` honored `decision: block`.
  - `HOOK_DIALECTS.copilot` (Task 1): the context shape the model saw (`''` if none did), the Stop block shape (`''` if Stop can't block), the re-entry flag key, the tool-name key, and whether `toolArgs` is a string. Edit Task 1's and Task 3's expected values to match before writing code.
  - **If Copilot Desktop fired the `~/.copilot/hooks/` entries:** CLI hooks must live only in an isolated `COPILOT_HOME` or the repo's `.github/hooks/`, never in `~/.copilot/hooks/`, and Task 4's README must say so. Task 3's `surface = 'cli'` rule keeps any Desktop hook session (no `--surface cli`) pool-only either way.
  - **If context injection didn't reach the model:** set `COPILOT_CLI.context = false`. Copilot CLI sessions then become named targets only after the agent calls an MCP tool with its ID (Task 3), which it can do only if told its ID another way; record that Copilot CLI stays pool-only in practice until then.
  - Clean up: confirm every Step 0.4 hash matched, delete `$env:TEMP\agent-bus-spike\` (logger, log, backups), and close the spike shell.

- [ ] **Step 5: Commit spike findings**

  ```bash
  git add docs/phase-5.md docs/spikes/cli-orchestration.md
  git commit -m "Record Phase 5 Wave 1 CLI spike results"
  ```

---

### Task 1: Declarative `HookDialect` registry and worker hook-skip guard (#172)

Branch `feat/172-hook-dialect-v14` (with Task 2).

**Files:**

- Create: `src/cli/hook-dialect.ts`
- Modify: `src/shared/hook-protocol.ts` (new `HOOK_SURFACES`, `HookSurface`; `hookRequestSchema.surface`)
- Modify: `src/cli/hook-extract.ts` (`extractHookRequest`, `isSubagentPayload`, `renderHookOutput`, `renderPermissionDecision`; `parseMcpArguments` moves to `hook-dialect.ts`)
- Modify: `src/cli/hook.ts` (`runHook`: worker skip, `--surface`, dialect passing)
- Test: `tests/cli/hook-dialect.test.ts` (new), `tests/cli/hook-extract.test.ts`, `tests/cli/hook.test.ts`

**Interfaces:**

- Produces in `src/shared/hook-protocol.ts`:
  - `export const HOOK_SURFACES = ['desktop', 'cli'] as const; export type HookSurface = (typeof HOOK_SURFACES)[number];`
  - `hookRequestSchema` adds `surface: z.enum(HOOK_SURFACES).optional()`.
- Produces in `src/cli/hook-dialect.ts`:
  - `export function parseMcpArguments(raw: unknown): Record<string, unknown> | undefined` (moved unchanged from `hook-extract.ts:146`: a record as is, a JSON string parsed to a record, else `undefined`).
  - `export interface HookDialect { readonly platform: Platform; normalizeEvent(raw: string): string; isSubagent(payload: Record<string, unknown>): boolean; toolName(payload: Record<string, unknown>): string | undefined; toolInput(payload: Record<string, unknown>): unknown; extractStopActive(payload: Record<string, unknown>): boolean | undefined; renderContext(event: string, context: string): string; renderStopBlock(reason: string): string; renderPermission(outcome: ApprovalOutcome | undefined): string; }`
  - `export const HOOK_DIALECTS: Record<Platform, HookDialect>`:
    - `claude`, `codex`: today's behavior (`tool_name` / `toolCall.name`, `tool_input` / `toolCall.args`, `hookSpecificOutput.additionalContext` on `SessionStart`/`UserPromptSubmit`, `decision: block`, allow/deny permission JSON); `normalizeEvent` is the identity.
    - `antigravity`: today's behavior (AG8 `conversationId !== rootConversationId`, `injectSteps` on `SessionStart`/`PreInvocation`, `decision: continue`, `renderPermission` always `''`).
    - `copilot`: `normalizeEvent` maps `sessionStart` → `'SessionStart'`, `userPromptSubmitted` → `'UserPromptSubmit'`, `preToolUse` → `'PreToolUse'`, `postToolUse` → `'PostToolUse'`, `permissionRequest` → `'PermissionRequest'`, `agentStop` → `'Stop'`, `sessionEnd` → `'SessionEnd'`, anything else unchanged; `isSubagent` is true when `str(payload.parentAgentId) ?? str(payload.parent_agent_id)` is defined; `toolName` reads `payload.toolName` then `tool_name`; `toolInput` is `parseMcpArguments(payload.toolArgs) ?? payload.tool_input`; `renderContext` / `renderStopBlock` per Task 0 Step 4 (default: the Claude shapes); `renderPermission` always `''`.
- Produces in `src/cli/hook-extract.ts`: `extractHookRequest(payload: unknown, options?: { platform?: Platform; event?: string; surface?: HookSurface; repo?: RepoInfo }): HookRequest | undefined` (existing 1- and 2-arg call sites keep working; no `platform` means today's Claude-style reading); `isSubagentPayload(payload: unknown, platform?: Platform): boolean`. `renderHookOutput(platform, event, response)` and `renderPermissionDecision(platform, outcome)` keep their signatures and delegate to `HOOK_DIALECTS[platform]`.
- Produces in `src/cli/hook.ts`: the first statement of `runHook` is `if (options.env.AGENT_BUS_WORKER_HOOK_SKIP === '1') return { stdout: '' };` (before `parseArgs`, which throws on unknown flags under `strict: true`, `hook.ts:73-78`); `parseArgs` accepts `--surface`, and a value outside `HOOK_SURFACES` returns `{ stdout: '', note: 'surface must be desktop or cli' }` without a fetch.

- [ ] **Step 1: Write the failing tests**

  New `tests/cli/hook-dialect.test.ts`, table-driven over all four dialects (guards "zero behavior regressions" for Claude, Codex and Antigravity):

  ```ts
  import { describe, expect, it } from 'vitest';
  import { HOOK_DIALECTS, parseMcpArguments } from '../../src/cli/hook-dialect.ts';

  describe('HOOK_DIALECTS', () => {
    it.each([
      ['claude', 'SessionStart', 'SessionStart'],
      ['claude', 'UserPromptSubmit', 'UserPromptSubmit'],
      ['codex', 'Stop', 'Stop'],
      ['antigravity', 'PreInvocation', 'PreInvocation'],
      ['antigravity', 'Stop', 'Stop'],
      ['copilot', 'sessionStart', 'SessionStart'],
      ['copilot', 'userPromptSubmitted', 'UserPromptSubmit'],
      ['copilot', 'preToolUse', 'PreToolUse'],
      ['copilot', 'postToolUse', 'PostToolUse'],
      ['copilot', 'permissionRequest', 'PermissionRequest'],
      ['copilot', 'agentStop', 'Stop'],
      ['copilot', 'sessionEnd', 'SessionEnd'],
      ['copilot', 'Stop', 'Stop'],
      ['copilot', 'UserPromptSubmit', 'UserPromptSubmit'],
    ] as const)('%s normalizes %s to %s', (platform, raw, expected) => {
      expect(HOOK_DIALECTS[platform].normalizeEvent(raw)).toBe(expected);
    });

    it.each(['claude', 'codex'] as const)('%s renders context, Stop block and permission', (p) => {
      const dialect = HOOK_DIALECTS[p];
      expect(JSON.parse(dialect.renderContext('SessionStart', 'id'))).toEqual({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'id' },
      });
      expect(JSON.parse(dialect.renderStopBlock('r'))).toEqual({ decision: 'block', reason: 'r' });
      expect(JSON.parse(dialect.renderPermission('approved'))).toEqual({
        hookSpecificOutput: { hookEventName: 'PermissionRequest', decision: { behavior: 'allow' } },
      });
      expect(dialect.renderPermission(undefined)).toBe('');
    });

    it('antigravity renders injectSteps and decision: continue', () => {
      const dialect = HOOK_DIALECTS.antigravity;
      expect(JSON.parse(dialect.renderContext('PreInvocation', 'id'))).toEqual({
        injectSteps: [{ systemMessage: { systemMessage: 'id' } }],
      });
      expect(JSON.parse(dialect.renderStopBlock('r'))).toEqual({
        decision: 'continue',
        reason: 'r',
      });
    });

    it.each(['copilot', 'antigravity'] as const)(
      '%s never renders a permission decision, even for approved or denied',
      (p) => {
        expect(HOOK_DIALECTS[p].renderPermission('approved')).toBe('');
        expect(HOOK_DIALECTS[p].renderPermission('denied')).toBe('');
      },
    );

    it('copilot renders context and Stop block in the shapes S1.2 found', () => {
      // Expected values set in Task 0 Step 4; '' where S1.2 found no working shape.
      expect(JSON.parse(HOOK_DIALECTS.copilot.renderContext('SessionStart', 'id'))).toEqual({
        hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'id' },
      });
      expect(JSON.parse(HOOK_DIALECTS.copilot.renderStopBlock('r'))).toEqual({
        decision: 'block',
        reason: 'r',
      });
    });

    it('parses tool arguments given as a record or a JSON string', () => {
      expect(parseMcpArguments({ command: 'ls' })).toEqual({ command: 'ls' });
      expect(parseMcpArguments('{"command":"ls"}')).toEqual({ command: 'ls' });
      expect(parseMcpArguments('not json')).toBeUndefined();
      expect(parseMcpArguments('[1]')).toBeUndefined();
    });
  });
  ```

  In `tests/cli/hook-extract.test.ts` (add `isSubagentPayload` to its imports):

  ```ts
  it.each([
    ['a record', { command: 'git status' }],
    ['a JSON string', '{"command":"git status"}'],
  ])('normalizes a Copilot CLI preToolUse with toolArgs as %s', (_, toolArgs) => {
    expect(
      extractHookRequest(
        { sessionId: 'cp-1', cwd: 'C:/repo', toolName: 'powershell', toolArgs },
        { platform: 'copilot', event: 'preToolUse' },
      ),
    ).toEqual({
      event: 'PreToolUse',
      appSessionId: 'cp-1',
      cwd: 'C:/repo',
      toolName: 'powershell',
      toolSummary: 'git status',
    });
  });

  it('drops Copilot CLI subagent payloads in either key style', () => {
    expect(
      extractHookRequest(
        { hook_event_name: 'SessionStart', session_id: 'cp-sub', parent_agent_id: 'cp-1' },
        { platform: 'copilot' },
      ),
    ).toBeUndefined();
    expect(
      extractHookRequest(
        { sessionId: 'cp-sub', parentAgentId: 'cp-1' },
        { platform: 'copilot', event: 'agentStop' },
      ),
    ).toBeUndefined();
    expect(isSubagentPayload({ sessionId: 'cp-sub', parentAgentId: 'cp-1' }, 'copilot')).toBe(true);
  });

  it('adds surface only when given', () => {
    expect(
      extractHookRequest(
        { sessionId: 'cp-1' },
        { platform: 'copilot', event: 'sessionStart', surface: 'cli' },
      ),
    ).toEqual({ event: 'SessionStart', appSessionId: 'cp-1', surface: 'cli' });
    expect(extractHookRequest({ session_id: 'a', hook_event_name: 'Stop' })).toEqual({
      event: 'Stop',
      appSessionId: 'a',
    });
  });

  it('parses agy CLI payloads with the keys S1.1 recorded', () => {
    // Key names from Task 0 S1.1; values are fakes.
    const start = { conversationId: 'c-1', rootConversationId: 'c-1', workspacePaths: ['C:/repo'] };
    expect(
      extractHookRequest(start, { platform: 'antigravity', event: 'SessionStart' }),
    ).toMatchObject({ event: 'SessionStart', appSessionId: 'c-1', cwd: 'C:/repo' });
    expect(
      extractHookRequest(
        { ...start, invocationNum: 0 },
        { platform: 'antigravity', event: 'PreInvocation' },
      ),
    ).toMatchObject({ event: 'PreInvocation', invocationNum: 0 });
    expect(
      extractHookRequest(
        { ...start, continuationActive: false, executionNum: 1 },
        { platform: 'antigravity', event: 'Stop' },
      ),
    ).toMatchObject({ event: 'Stop', stopHookActive: true });
    expect(
      extractHookRequest(
        { conversationId: 'c-sub', rootConversationId: 'c-1' },
        { platform: 'antigravity', event: 'Stop' },
      ),
    ).toBeUndefined();
  });
  ```

  In `tests/cli/hook.test.ts` (`runHook against the broker` unless noted):

  ```ts
  it.each([[['claude']], [['claude', '--unknown']]])(
    'exits silently with zero HTTP calls when AGENT_BUS_WORKER_HOOK_SKIP=1 (%j)',
    async (argv) => {
      let called = false;
      const res = await runHook({
        argv,
        stdin: '{not-even-json',
        env: { AGENT_BUS_WORKER_HOOK_SKIP: '1' },
        cwd: repoRoot,
        fetch: (async () => {
          called = true;
          return new Response('{}');
        }) as typeof fetch,
      });
      expect(res).toEqual({ stdout: '' });
      expect(called).toBe(false);
    },
  );

  it('forwards --surface cli and the normalized Copilot event to /hook', async () => {
    let sentBody: unknown;
    await runHook({
      argv: ['copilot', '--event', 'sessionStart', '--surface', 'cli'],
      stdin: JSON.stringify({ sessionId: 'cp-cli-1', cwd: repoRoot }),
      env: { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: (async (_url, init) => {
        sentBody = JSON.parse(String(init?.body));
        return Response.json({
          session: 'copilot/agent-bus/0001',
          action: 'context',
          context: 'id',
        });
      }) as typeof fetch,
    });
    expect(sentBody).toMatchObject({
      event: 'SessionStart',
      appSessionId: 'cp-cli-1',
      surface: 'cli',
    });
  });

  it('notes an invalid --surface without calling the broker', async () => {
    let called = false;
    const res = await runHook({
      argv: ['copilot', '--event', 'sessionStart', '--surface', 'laptop'],
      stdin: JSON.stringify({ sessionId: 'cp-cli-1' }),
      env: { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: (async () => {
        called = true;
        return new Response('{}');
      }) as typeof fetch,
    });
    expect(res).toEqual({ stdout: '', note: 'surface must be desktop or cli' });
    expect(called).toBe(false);
  });

  it('drops a Copilot subagent hook silently: no note, no fetch', async () => {
    let called = false;
    const res = await runHook({
      argv: ['copilot', '--event', 'agentStop'],
      stdin: JSON.stringify({ sessionId: 'cp-sub', parentAgentId: 'cp-1', cwd: repoRoot }),
      env: { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: (async () => {
        called = true;
        return new Response('{}');
      }) as typeof fetch,
    });
    expect(res).toEqual({ stdout: '' });
    expect(called).toBe(false);
  });
  ```

  In `describe('runHook waiting for a Slack answer')`, next to `'waits only on Claude Code and Codex, which can take a decision'`:

  ```ts
  it('never waits on /approval for a Copilot CLI permissionRequest, even given an approvalId', async () => {
    const { calls, doFetch, now } = fake([outcome('approved')], {
      hook: { session: 'copilot/x/0001', action: 'held', approvalId: APPROVAL_ID },
    });
    const result = await runHook({
      argv: ['copilot', '--event', 'permissionRequest', '--surface', 'cli'],
      stdin: JSON.stringify({
        sessionId: 'cp-1',
        cwd: repoRoot,
        toolName: 'powershell',
        toolArgs: '{"command":"ls"}',
      }),
      env: { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: '4999' },
      cwd: repoRoot,
      fetch: doFetch,
      now,
    });
    expect(result).toEqual({ stdout: '' });
    expect(calls.map((call) => call.url)).toEqual(['http://127.0.0.1:4999/hook']);
    expect(calls[0]?.body).toMatchObject({ event: 'PermissionRequest', toolSummary: 'ls' });
  });
  ```

  In `describe('POST /hook')`, add `['an unknown surface', { event: 'SessionStart', appSessionId: 'a', surface: 'laptop' }]` to the `rejects %s with 400` table, and to `accepts a valid request`:

  ```ts
  expect(
    await post(
      JSON.stringify({ event: 'SessionStart', appSessionId: 'cp', surface: 'cli' }),
      TOKENS.copilot,
    ),
  ).toBe(200);
  ```

- [ ] **Step 2: Run tests to verify they fail**

  Run: `npx vitest run tests/cli/hook-dialect.test.ts tests/cli/hook-extract.test.ts tests/cli/hook.test.ts`
  Expected: FAIL (`hook-dialect.ts` missing; `AGENT_BUS_WORKER_HOOK_SKIP`, `--surface` and Copilot camelCase unhandled; `surface` rejected as an unknown `/hook` field).

- [ ] **Step 3: Implement `hook-protocol.ts`, `hook-dialect.ts`, `hook-extract.ts`, and `hook.ts`**

  Add `HOOK_SURFACES` and the schema field; build `HOOK_DIALECTS` (moving today's branches out of `renderHookOutput` and `renderPermissionDecision`); have `extractHookRequest` take `event` through `dialect.normalizeEvent`, tool name/input through the dialect, and add `surface` when given; have `runHook` skip workers first, validate `--surface`, pass `platform` and `surface` to `isSubagentPayload` / `extractHookRequest`, and keep the `claude`/`codex` gate before `waitForApproval` untouched.

- [ ] **Step 4: Run tests and typecheck to verify they pass**

  Run: `npm run typecheck; npx vitest run tests/cli/`
  Expected: PASS, including every existing `hook-extract.test.ts` and `hook.test.ts` case unchanged.

- [ ] **Step 5: Commit**

  ```bash
  git add src/shared/hook-protocol.ts src/cli/hook-dialect.ts src/cli/hook-extract.ts src/cli/hook.ts tests/cli/
  git commit -m "Refactor hook extraction into declarative HookDialect registry"
  ```

---

### Task 2: SQLite migration v14 (`surface`, `hook_verified`) and hook verification (#172)

Branch `feat/172-hook-dialect-v14` (after Task 1; the PR closes #172).

**Files:**

- Modify: `src/broker/store.ts` (`MIGRATIONS` v14, new `SESSION_SURFACES` / `SessionSurface`, `SessionRecord`, `insertSession`, new `markHookVerified`, `toSession`)
- Modify: `src/broker/service.ts` (`HookInput.surface`, `createSession` (~`:1142`), `hookSession` (`:892`))
- Test: `tests/broker/store.test.ts`, `tests/broker/hooks.test.ts`, `tests/broker/list-agents.test.ts`

**Interfaces:**

- Consumes: `HookSurface` from `src/shared/hook-protocol.ts` (Task 1).
- Produces in `src/broker/store.ts`:
  - `export const SESSION_SURFACES = ['desktop', 'cli', 'worker'] as const; export type SessionSurface = (typeof SESSION_SURFACES)[number];`
  - Migration v14 (`SCHEMA_VERSION === 14`), appended to `MIGRATIONS`:

    ```sql
    ALTER TABLE sessions ADD COLUMN surface TEXT NOT NULL DEFAULT 'desktop'
      CHECK (surface IN ('desktop', 'cli', 'worker'));
    ALTER TABLE sessions ADD COLUMN hook_verified INTEGER NOT NULL DEFAULT 0
      CHECK (hook_verified IN (0, 1));
    UPDATE sessions SET hook_verified = 1 WHERE app_session_id IS NOT NULL;
    ```

  - `SessionRecord` adds `surface: SessionSurface; hookVerified: boolean;` (`toSession` maps `hook_verified === 1`).
  - `insertSession` accepts optional `surface?: SessionSurface` (default `'desktop'`) and `hookVerified?: boolean` (default `false`).
  - New `markHookVerified(id: string, surface?: HookSurface): void`: one `UPDATE sessions SET hook_verified = 1, surface = COALESCE(?, surface) WHERE id = ?`.
- Produces in `src/broker/service.ts`:
  - `HookInput.surface?: HookSurface | undefined`.
  - `createSession` input adds `surface?: SessionSurface` and `hookVerified?: boolean`, passed to `insertSession` (both `register` and `hookSession` create through it).
  - `hookSession`: a new session gets `surface: input.surface ?? 'desktop', hookVerified: true`; an existing one runs `touchSession` and `markHookVerified(existing.id, input.surface)` inside one `this.store.transaction`. MCP `register` passes neither, so its sessions stay `desktop` / unverified.

- [ ] **Step 1: Write the failing tests**

  In `tests/broker/store.test.ts` (`describe('Store migrations')`):

  ```ts
  it('creates sessions as desktop and unverified by default, and verifies them on request', () => {
    const store = memoryStore();
    const base = {
      platform: 'copilot' as const,
      project: 'x',
      branch: null,
      purpose: null,
      channel: 'agents',
    };
    expect(store.insertSession({ ...base, id: 'copilot/x/0001' })).toMatchObject({
      surface: 'desktop',
      hookVerified: false,
    });
    store.markHookVerified('copilot/x/0001');
    expect(store.getSession('copilot/x/0001')).toMatchObject({
      surface: 'desktop',
      hookVerified: true,
    });
    store.markHookVerified('copilot/x/0001', 'cli');
    expect(store.getSession('copilot/x/0001')).toMatchObject({
      surface: 'cli',
      hookVerified: true,
    });
    expect(() =>
      store.db.prepare("UPDATE sessions SET surface = 'laptop' WHERE id = 'copilot/x/0001'").run(),
    ).toThrow();
  });

  it('upgrades a v13 database: sessions become desktop, hook-made ones verified', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'agent-bus-store-'));
    try {
      const file = path.join(dir, 'bus.db');
      oldDatabase(
        file,
        13,
        `INSERT INTO sessions (id, platform, project, channel, app_session_id, created_at, last_seen_at)
         VALUES ('claude/x/0001', 'claude', 'x', 'proj-x', 'app-1', '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z'),
                ('copilot/x/0001', 'copilot', 'x', 'proj-x', NULL, '2026-12-01T10:00:00.000Z', '2026-12-01T10:00:00.000Z')`,
      );
      const store = new Store(file);
      expect(store.schemaVersion).toBe(SCHEMA_VERSION);
      expect(store.getSession('claude/x/0001')).toMatchObject({
        surface: 'desktop',
        hookVerified: true,
      });
      expect(store.getSession('copilot/x/0001')).toMatchObject({
        surface: 'desktop',
        hookVerified: false,
      });
      store.close();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
  ```

  In `tests/broker/hooks.test.ts` (new `describe('session surface and hook verification (P5-3)')`):

  ```ts
  it('leaves an MCP-registered Copilot session desktop and unverified', () => {
    const reg = service.register({
      platform: 'copilot',
      purpose: 'desktop chat',
      project: 'agent-bus',
    });
    expect(reg.session).toMatchObject({ surface: 'desktop', hookVerified: false });
  });

  it('makes a Copilot CLI SessionStart a verified cli session', () => {
    const { session } = hook(
      { event: 'SessionStart', appSessionId: 'cp-1', surface: 'cli' },
      'copilot',
    );
    expect(store.getSession(session)).toMatchObject({ surface: 'cli', hookVerified: true });
  });

  it('makes a hook without --surface a verified desktop session, and keeps a known surface', () => {
    const { session } = hook({ event: 'SessionStart', appSessionId: 'cp-2' }, 'copilot');
    expect(store.getSession(session)).toMatchObject({ surface: 'desktop', hookVerified: true });
    hook({ event: 'UserPromptSubmit', appSessionId: 'cp-2', surface: 'cli' }, 'copilot');
    hook({ event: 'Stop', appSessionId: 'cp-2' }, 'copilot');
    expect(store.getSession(session)).toMatchObject({ surface: 'cli', hookVerified: true });
  });

  it('verifies an existing hook session in the same transaction as its touch', () => {
    const { session } = hook({ event: 'SessionStart', appSessionId: 'cp-3' }, 'copilot');
    store.db.prepare('UPDATE sessions SET hook_verified = 0 WHERE id = ?').run(session);
    const verify = vi.spyOn(store, 'markHookVerified').mockImplementation(() => {
      throw new Error('disk full');
    });
    advance(60_000);
    expect(() =>
      hook({ event: 'UserPromptSubmit', appSessionId: 'cp-3', surface: 'cli' }, 'copilot'),
    ).toThrow();
    expect(store.getSession(session)).toMatchObject({
      lastSeenAt: '2026-11-17T10:00:00.000Z',
      hookVerified: false,
    });
    verify.mockRestore();
  });
  ```

  (Import `vi` from `vitest` in `hooks.test.ts`.)

  In `tests/broker/list-agents.test.ts`, next to `'never shows a key, key hash, app session ID or Slack thread'`:

  ```ts
  it('never shows a session surface or hook verification (T14)', () => {
    const me = registered('claude');
    service.hook('copilot', { event: 'SessionStart', appSessionId: 'cp-cli-1', surface: 'cli' });
    const cards = service.listAgents({ platform: 'claude', session: me.id, key: me.key });
    expect(cards).toHaveLength(1);
    expect(Object.keys(cards[0] ?? {}).sort()).toEqual(
      ['branch', 'headroom', 'lastSeen', 'platform', 'project', 'purpose', 'session'].sort(),
    );
    expect(JSON.stringify(cards)).not.toMatch(/surface|hookVerified|hook_verified|cp-cli-1/);
  });
  ```

- [ ] **Step 2: Run tests to verify they fail**

  Run: `npx vitest run tests/broker/store.test.ts tests/broker/hooks.test.ts tests/broker/list-agents.test.ts`
  Expected: FAIL (`SCHEMA_VERSION` is 13; `surface`/`hookVerified`/`markHookVerified` missing).

- [ ] **Step 3: Implement migration v14 in `store.ts` and the verification in `service.ts`**

  Append migration v14, extend `SessionRecord`, `toSession` and `insertSession`, add `markHookVerified`, thread `surface`/`hookVerified` through `createSession`, and wrap `hookSession`'s touch-and-verify in one transaction. `AgentCard` and `listAgents` stay unchanged.

- [ ] **Step 4: Run tests to verify they pass**

  Run: `npm run check`
  Expected: PASS (every `tests/broker/` file, since `SessionRecord` gains fields).

- [ ] **Step 5: Commit**

  ```bash
  git add src/broker/store.ts src/broker/service.ts tests/broker/store.test.ts tests/broker/hooks.test.ts tests/broker/list-agents.test.ts
  git commit -m "Track session surface and hook verification in SQLite v14"
  ```

---

### Task 3: Surface-gated Copilot CLI graduation & `SessionEnd` lease release (#173)

Branch `feat/173-copilot-cli-graduate` (with Task 4; the PR closes #173).

**Files:**

- Modify: `src/broker/service.ts`:
  - new exported `CopilotCliCapabilities` and `COPILOT_CLI` (values from Task 0 Step 4);
  - `BusService` constructor: new optional fifth parameter;
  - new private helpers `isCopilotCli`, `canInjectContext`, `canBlockStop`, `canAutoLease`; new public `isNamedCopilotTarget`;
  - modify `hook` (offer settling, `:674`; the lease calls at `SessionStart`, `:694`, and on a prompt, `:709`), the `SessionEnd` lease release (`:885`), `stopBlockReason` (`:760-765`), `markContextDelivered` (`:798-804`).
- Modify: `src/broker/tasks.ts` (`resolveTarget`, `:577`)
- Modify: `src/broker/mcp.ts` (`create_task` and `claim_lease` descriptions: named `to_session` reaches a Copilot session only when it's a hook-verified CLI session that has used its ID)
- Test: `tests/broker/hooks.test.ts`, `tests/broker/tasks.test.ts`, `tests/broker/leases.test.ts`

**Interfaces:**

- Consumes: `SessionRecord.hookVerified` and `SessionRecord.surface` (Task 2); S1.2's results (Task 0 Step 4).
- Produces in `src/broker/service.ts`:
  - `export interface CopilotCliCapabilities { readonly context: boolean; readonly stopBlocks: boolean }`
  - `export const COPILOT_CLI: CopilotCliCapabilities = { context: <S1.2>, stopBlocks: <S1.2> };`
  - `constructor(store: Store, queue: { kick(): void }, now?: () => Date, channels?: ChannelMembership, options: { copilotCli?: CopilotCliCapabilities } = {})`, defaulting to `COPILOT_CLI` (`main.ts` keeps its four arguments).
  - `private isCopilotCli(session: SessionRecord): boolean` = `session.platform === 'copilot' && session.hookVerified && session.surface === 'cli'`.
  - `private canInjectContext(session: SessionRecord): boolean` = `CONTEXT_PLATFORMS.has(session.platform) || (this.isCopilotCli(session) && this.copilotCli.context)`.
  - `private canBlockStop(session: SessionRecord): boolean` = `STOP_BLOCK_PLATFORMS.has(session.platform) || (this.isCopilotCli(session) && this.copilotCli.stopBlocks)`. Stop blocking is its own capability: a verified hook doesn't imply `agentStop` honors `decision: block`.
  - `private canAutoLease(session: SessionRecord): boolean` = `session.platform !== 'copilot' || this.isCopilotCli(session)`. Automatic leases are a D7 graduation privilege (P5-3): a Copilot hook session that isn't a verified CLI session (Copilot Desktop, if its hooks fire after all) never claims a lease at `SessionStart`, gets the broken-lease notice on a prompt, or releases at `SessionEnd`. Copilot Desktop still claims and releases by hand through `claim_lease` / `release_lease`, which this doesn't touch.
  - `isNamedCopilotTarget(session: SessionRecord): boolean` = `this.isCopilotCli(session)` and a `session.used` event exists since the session's last `SessionStart` hook (the same query `markUsed` runs), so the agent provably has its ID.
  - `hook` settles offers when `offers && this.canBlockStop(session)`; `stopBlockReason` returns `undefined` unless `this.canBlockStop(session)`; `markContextDelivered` keeps its signature `(platform, sessionId, event, elapsedMs)` and looks the session up with `this.store.getSession(sessionId)`, returning when it's missing or `!this.canInjectContext(session)`; `this.leases?.atSessionStart`, `atPrompt` and `atSessionEnd` run only when `this.canAutoLease(session)` (`SessionEnd` then reports `ignored`).
- Produces in `src/broker/tasks.ts`: `resolveTarget` refuses a named Copilot target with today's `invalid_target` message unless `this.service.isNamedCopilotTarget(target)`.

- [ ] **Step 1: Write the failing tests**

  In `tests/broker/tasks.test.ts`, keep `'reaches Copilot only as a pool (Q13)'` unchanged (MCP-only Desktop) and add:

  ```ts
  function copilotCli(appSessionId: string, surface?: 'cli') {
    const start = service.hook('copilot', {
      event: 'SessionStart',
      appSessionId,
      project: 'clankers',
      ...(surface ? { surface } : {}),
    });
    const key = /Its secret key is (abk_\S+):/.exec(start.context ?? '')?.[1] ?? '';
    return { id: start.session, key };
  }

  it('refuses a hook-made Copilot session without --surface cli as a named target (Desktop)', () => {
    const claude = agent('claude');
    const desktop = copilotCli('cp-desktop');
    service.listAgents({ platform: 'copilot', session: desktop.id, key: desktop.key });
    const error = expectBusError(() => create(claude, { session: desktop.id }), 'invalid_target');
    expect(error.message).toContain('to_platform "copilot"');
  });

  it('accepts a Copilot CLI session as a named target only once it has used its bus ID', () => {
    const claude = agent('claude');
    const cli = copilotCli('cp-cli-9', 'cli');
    expectBusError(() => create(claude, { session: cli.id }), 'invalid_target');
    service.listAgents({ platform: 'copilot', session: cli.id, key: cli.key });
    expect(create(claude, { session: cli.id }).targetSession).toBe(cli.id);
  });

  it('needs the ID used again after a new SessionStart (resume or /clear)', () => {
    const claude = agent('claude');
    const cli = copilotCli('cp-cli-10', 'cli');
    service.listAgents({ platform: 'copilot', session: cli.id, key: cli.key });
    advance(1000);
    const again = copilotCli('cp-cli-10', 'cli');
    expect(again.id).toBe(cli.id);
    expectBusError(() => create(claude, { session: cli.id }), 'invalid_target');
  });

  it('serves Copilot Desktop and Copilot CLI side by side on one broker', () => {
    const claude = agent('claude');
    const desktop = agent('copilot');
    const cli = copilotCli('cp-cli-11', 'cli');
    service.listAgents({ platform: 'copilot', session: cli.id, key: cli.key });
    expectBusError(() => create(claude, { session: desktop.id }), 'invalid_target');
    expect(create(claude, { session: cli.id }).targetSession).toBe(cli.id);
    expect(create(claude, { platform: 'copilot', project: 'clankers' }).targetSession).toBeNull();
  });
  ```

  (Add an `advance(ms)` helper like `hooks.test.ts`'s if the file has none.)

  In `tests/broker/hooks.test.ts`, keep the existing Copilot tests (`"doesn't record a delivery for Copilot…"`, `"leaves Copilot's offers alone…"`, the Copilot `'sent'` Stop): hook sessions without `surface` are Desktop, so they now pin "Desktop stays pool-only". Add, testing both capability values:

  ```ts
  describe('Copilot CLI capabilities (P5-3)', () => {
    function withCopilotCli(copilotCli: CopilotCliCapabilities): void {
      service = new BusService(store, { kick: () => undefined }, () => now, undefined, {
        copilotCli,
      });
    }

    it.each([true, false])('records a CLI context delivery only when context is %s', (context) => {
      withCopilotCli({ context, stopBlocks: false });
      const cli = hook(
        { event: 'SessionStart', appSessionId: 'cp-cli', surface: 'cli' },
        'copilot',
      );
      const desktop = hook({ event: 'SessionStart', appSessionId: 'cp-desk' }, 'copilot');
      service.markContextDelivered('copilot', cli.session, 'SessionStart', FAST);
      service.markContextDelivered('copilot', desktop.session, 'SessionStart', FAST);
      service.markContextDelivered('copilot', 'copilot/none/0000', 'SessionStart', FAST);
      expect(store.countEvents({ kind: 'hook.context_delivered', since: new Date(0) })).toBe(
        context ? 1 : 0,
      );
    });

    it.each([
      [true, 'blocked', ['putBack:Stop']],
      [false, 'sent', []],
    ] as const)(
      'blocks a CLI Stop with replies when stopBlocks is %s',
      (stopBlocks, action, settled) => {
        withCopilotCli({ context: true, stopBlocks });
        const calls: string[] = [];
        const offers: StopOffers = {
          confirm: () => calls.push('confirm'),
          putBack: (_s, reason) => calls.push(`putBack:${reason}`),
        };
        hook({ event: 'SessionStart', appSessionId: 'cp-cli', surface: 'cli' }, 'copilot');
        calls.length = 0;
        const stop = hook(
          { event: 'Stop', appSessionId: 'cp-cli' },
          'copilot',
          fakeInbox(['From Nick: use plan B']),
          offers,
        );
        expect(stop.action).toBe(action);
        expect(calls).toEqual(settled);
        if (stopBlocks) {
          hook(
            { event: 'Stop', appSessionId: 'cp-cli', stopHookActive: true },
            'copilot',
            undefined,
            offers,
          );
          expect(calls).toEqual(['putBack:Stop', 'confirm']);
        }
      },
    );

    it('never blocks a Desktop Copilot Stop, even with stopBlocks on', () => {
      withCopilotCli({ context: true, stopBlocks: true });
      hook({ event: 'SessionStart', appSessionId: 'cp-desk' }, 'copilot');
      expect(
        hook({ event: 'Stop', appSessionId: 'cp-desk' }, 'copilot', fakeInbox(['reply'])).action,
      ).toBe('sent');
    });
  });
  ```

  (Import `type CopilotCliCapabilities` from `service.ts` in `hooks.test.ts`; `FAST` and `fakeInbox` already exist there.)

  Characterization tests in `tests/broker/leases.test.ts` (they pass before Step 3: lease claims and releases at `SessionStart` / `SessionEnd` aren't gated by platform, `service.ts:694`, `:709`, `:885`; `leases.ts`), using that file's `leases` (repos `code-notes`, `vault`):

  ```ts
  describe('Copilot CLI sessions (#173, characterization)', () => {
    const cli = (event: string, extra: Partial<HookInput> = {}) =>
      service.hook('copilot', {
        event,
        appSessionId: 'cp-cli',
        project: 'code-notes',
        surface: 'cli',
        ...extra,
      });

    it('claims the lease at SessionStart and releases it at SessionEnd', () => {
      const started = cli('SessionStart');
      expect(started.context).toContain('you hold the lease on code-notes');
      expect(leases.current('code-notes')?.holder).toBe(started.session);
      expect(cli('SessionEnd')).toEqual({ session: started.session, action: 'released' });
      expect(leases.current('code-notes')).toBeUndefined();
    });

    it('tells the agent on its next prompt that I broke its lease, once', () => {
      const started = cli('SessionStart');
      expect(leases.breakByButton(`code-notes|${started.session}`, USER_ID)).toBe('broken');
      expect(cli('UserPromptSubmit').context).toContain('broke your lease');
      expect(cli('UserPromptSubmit').context ?? '').not.toContain('broke your lease');
    });
  });

  describe('Copilot Desktop hook sessions (#173, P5-3)', () => {
    // No `surface`: a Copilot hook session without `--surface cli` stays `desktop`.
    const desktop = (event: string) =>
      service.hook('copilot', { event, appSessionId: 'cp-desktop', project: 'code-notes' });

    it('never claims, notices or releases a lease from its hooks', () => {
      const started = desktop('SessionStart');
      expect(started.context ?? '').not.toContain('you hold the lease');
      expect(leases.current('code-notes')).toBeUndefined();
      expect(desktop('UserPromptSubmit').context ?? '').not.toContain('you hold the lease');
      expect(desktop('SessionEnd')).toEqual({ session: started.session, action: 'ignored' });
    });

    it('keeps the broken-lease notice of a hand-claimed lease for its next claim_lease', () => {
      // Fails without the `:709` gate: today `atPrompt` takes the notice on a
      // Desktop prompt hook, where the model never sees it.
      const started = desktop('SessionStart');
      expect(leases.claim(sessionOf(started.session), 'code-notes', 'tool').held).toBe(true);
      expect(leases.breakByButton(`code-notes|${started.session}`, USER_ID)).toBe('broken');
      expect(desktop('UserPromptSubmit').context ?? '').not.toContain('broke your lease');
      expect(leases.claim(sessionOf(started.session), 'code-notes', 'tool')).toMatchObject({
        held: false,
        broken: expect.stringContaining('broke your lease'),
      });
    });

    it("doesn't take a lease a CLI session would get", () => {
      desktop('SessionStart');
      const cliStart = service.hook('copilot', {
        event: 'SessionStart',
        appSessionId: 'cp-cli-2',
        project: 'code-notes',
        surface: 'cli',
      });
      expect(leases.current('code-notes')?.holder).toBe(cliStart.session);
    });
  });
  ```

  (Import `type HookInput` from `service.ts` if `leases.test.ts` doesn't yet.)

- [ ] **Step 2: Run tests to verify they fail**

  Run: `npx vitest run tests/broker/tasks.test.ts tests/broker/hooks.test.ts tests/broker/leases.test.ts`
  Expected: FAIL for the new non-characterization tests (`resolveTarget` refuses every named Copilot target; `BusService` takes no capability option; `STOP_BLOCK_PLATFORMS` excludes `copilot`). The lease characterization tests pass already; the Copilot Desktop lease tests fail (hook lease calls aren't gated by platform today).

- [ ] **Step 3: Implement the capability-gated Copilot rules in `service.ts`, `tasks.ts`, and `mcp.ts`**

  Add `COPILOT_CLI`, the constructor option and the helpers above; replace `STOP_BLOCK_PLATFORMS.has(platform)` at `:674` and `:765` with `this.canBlockStop(session)` and `CONTEXT_PLATFORMS.has(platform)` at `:804` with the session lookup plus `this.canInjectContext(session)`; gate the lease calls at `:694`, `:709` and `:885` on `this.canAutoLease(session)`, and update the `sessionEnd` doc comment (`:870-879`: "Apps without the event (Copilot) are unchanged" becomes "Copilot releases only from a verified CLI session; a lease Copilot Desktop claims by hand lapses after 2 h idle, as today"); gate `resolveTarget` on `isNamedCopilotTarget`; update the two MCP descriptions.

- [ ] **Step 4: Run the full check to verify it passes**

  Run: `npm run check`
  Expected: PASS, with every existing Copilot test unchanged.

- [ ] **Step 5: Commit**

  ```bash
  git add src/broker/service.ts src/broker/tasks.ts src/broker/mcp.ts tests/broker/hooks.test.ts tests/broker/tasks.test.ts tests/broker/leases.test.ts
  git commit -m "Graduate hook-verified Copilot CLI sessions from D7 pool limits"
  ```

---

### Task 4: CLI setup docs, version bump, and Wave 1 live check (#173)

Branch `feat/173-copilot-cli-graduate` (after Task 3).

**Files:**

- Modify: `README.md` (CLI setup under "Connect the apps" for `claude`, `copilot`, and `agy`; `install-task.ps1 -Restart` note for `PATH` updates; version & changelog)
- Modify: `AGENTS.md` (`src/cli/hook-dialect.ts` under Key files)
- Modify: `docs/phase-5.md` (Wave 1 live-check results)
- Modify: `package.json`, `package-lock.json`, `src/broker/mcp.ts` (`SERVER_INFO.version` MINOR bump, e.g. `0.29.x` → `0.30.0`)

- [ ] **Step 1: Update `README.md`, `AGENTS.md`, and bump MINOR version**

  Document Copilot CLI hooks with `--surface cli` on every command, registering exactly these events: `sessionStart`, `userPromptSubmitted`, `agentStop`, `sessionEnd`, and `permissionRequest` (notification only; the hook never answers it). Don't register `preToolUse` or `postToolUse`: they run on every tool call, add latency, and the broker ignores them. Put the hook file where Task 0 Step 4 decided: an isolated `COPILOT_HOME` or the repo's `.github/hooks/` if Copilot Desktop reads `~/.copilot/hooks/`, else `~/.copilot/hooks/agent-bus.json`; say why. Also document the MCP config, `agy` CLI's shared `~/.gemini/config/` parity, and `.\scripts\install-task.ps1 -Restart` after CLI installation. Bump `package.json`, `package-lock.json`, `src/broker/mcp.ts`, and `README.md`.

- [ ] **Step 2: Run full verification and change guards**

  Run: `npm run check; npm run guards`
  Expected: exit 0 with zero warnings, zero guard violations, and all tests passing.

- [ ] **Step 3: Run Wave 1 live check with Nick and record results**

  Execute the Wave 1 live-check scenarios in `docs/phase-5.md` (`claude`, `copilot`, and `agy` interactive CLI startup context; Copilot CLI named task after it used its ID, `Stop` reply (if `COPILOT_CLI.stopBlocks`), and `SessionEnd` lease release alongside open Copilot Desktop, which stays pool-only) and record outcomes in `docs/phase-5.md`.

- [ ] **Step 4: Commit**

  ```bash
  git add README.md AGENTS.md docs/phase-5.md package.json package-lock.json src/broker/mcp.ts
  git commit -m "Document Wave 1 CLI setup and record live check"
  ```
