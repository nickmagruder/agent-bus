# Phase 5 Wave 1: CLI Parity & Coexistence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **Review gate before executing:** Per [`docs/plans/README.md`](README.md), obtain a read-only review of this plan and [`docs/phase-5.md`](../phase-5.md) from a separate session (cross-reviewed across Claude, Antigravity, or GitHub Copilot — never the authoring session) before starting Task 0. Fold findings into the spec and plan, and record the review date and blocker count in `docs/phase-5.md`.

**Goal:** Deliver Wave 1 passive CLI parity and desktop coexistence for `claude`, `copilot`, and `agy` via a declarative `HookDialect` registry, `AGENT_BUS_WORKER_HOOK_SKIP` worker protection, SQLite per-session `surface`/`hook_verified` tracking, and surface-gated Copilot CLI graduation from D7 pool-only limits.

**Architecture:** Run isolated Windows spikes (Task 0) first to verify `agy` CLI hook parity with Antigravity App and standalone Copilot CLI hooks, MCP auth, progress heartbeats, `--resume` stability, and Copilot Desktop coexistence. Then replace `src/cli/hook-extract.ts`'s inline platform branches with `src/cli/hook-dialect.ts`, add migration v14 (`sessions.surface`, `sessions.hook_verified`), and switch `BusService` and `TaskService` from hardcoded `'copilot'` exclusions to `session.hookVerified` capability checks while keeping Copilot Desktop pool-only.

**Tech Stack:** Node 24 (type stripping), TypeScript, `node:sqlite`, `@modelcontextprotocol/sdk`, `zod`, Vitest.

**Spec:** [`docs/phase-5.md`](../phase-5.md) (decisions P5-1 to P5-6), within [`docs/design.md`](../design.md).

**Issues:** [#171](https://github.com/nickmagruder/agent-bus/issues/171), [#172](https://github.com/nickmagruder/agent-bus/issues/172), [#173](https://github.com/nickmagruder/agent-bus/issues/173) (plan tracked under [#170](https://github.com/nickmagruder/agent-bus/issues/170)).

## Global Constraints

- Only erasable TypeScript syntax; relative imports end in `.ts`; `src/shared/` never imports `src/broker/`.
- Reuse existing `src/cli/mcp-bridge.ts` (`node src/cli/mcp-bridge.ts <platform>`); do not duplicate stdio bridging.
- Keep one `'copilot'` platform and `AGENT_BUS_TOKEN_COPILOT` (P5-3); never write tokens to config files.
- Hooks must never fail the agent: catch everything, exit 0, and send only the fields in `src/shared/hook-protocol.ts`.
- Keep `'copilot'` and `'antigravity'` out of `REMOTE_APPROVAL_PLATFORMS` (`AGENT_BUS_REMOTE_APPROVALS`) and returning `'deny_only'` in `classifyApproval` unless Spike S1.3 proves fail-closed timeout behavior and a separate security task audits Copilot's tool summaries.
- Never expose `app_session_id`, `key_hash`, or Slack thread IDs in `AgentCard` (`list_agents`), public text, or audit logs (T14).
- Every change to hook blocking, session capabilities, or migrations requires tests for every branch; zero `.only`, `.skip`, or lint/type suppressions.
- Public repo: zero tokens, Slack IDs, personal local paths, or private-repo names in tracked files. Commit messages: plain imperative ≤ 72 chars.

## Review Focus

- **Unverified Copilot Desktop session impersonating CLI via MCP `register`:** An MCP-only `register` call has no `/hook` proof and must always leave `hook_verified = 0` (`surface = 'desktop'`), so a hookless Copilot Desktop session can never accept a named `to_session` task that would strand on restart. Tests: Task 2 `store.test.ts` and Task 3 `tasks.test.ts`.
- **Copilot CLI subagent hooks rotating parent keys or stealing `Stop` replies:** Copilot CLI injects `parentAgentId` (camelCase) or `parent_agent_id` (Claude-compat snake_case) on subagent events; failing to drop them before `findRepo` / `/hook` creates phantom sessions and rotates keys like AG8. Tests: Task 1 `hook-extract.test.ts` and `hook.test.ts`.
- **Global user hooks firing inside future broker-spawned workers (P5-6):** When `AGENT_BUS_WORKER_HOOK_SKIP=1` is present in `env`, `runHook` must exit 0 with `stdout: ''` and zero HTTP calls before reading tokens or walking `.git`, preventing duplicate `sessions_by_app_session` rows and mid-worker key rotation. Tests: Task 1 `hook.test.ts`.
- **Mixed camelCase (`agentStop`, `userPromptSubmitted`, `toolArgs`) vs. Claude-compat (`Stop`, `UserPromptSubmit`, `tool_input`) Copilot hook payloads:** `HookDialect` must canonicalize Copilot event names (`sessionStart` → `SessionStart`, `userPromptSubmitted` → `UserPromptSubmit`, `agentStop` → `Stop`, `sessionEnd` → `SessionEnd`, `permissionRequest` → `PermissionRequest`) so `BusService.hook` and `TURN_EVENTS` settle `StopDelivery` offers identically under either hook file style. Tests: Task 1 `hook-extract.test.ts` and Task 3 `hook-delivery.test.ts`.
- **Upgrading an existing v13 SQLite database with active Copilot sessions:** Migration v14 must default existing rows to `surface = 'desktop'` and `hook_verified = 0`, and a subsequent `/hook` `SessionStart` for a CLI session must upgrade `hook_verified` to `1` and `surface` to `'cli'` atomically. Tests: Task 2 `store.test.ts` and `hooks.test.ts`.

---

### Task 0: Isolated Wave 1 Windows CLI spikes (#171, S1.1–S1.3)

Run against a throwaway local echo/logger script in temp/scratch (never touching the live broker database or live Slack channels, and deleting temporary hook entries immediately after).

**Files:**

- Modify: `docs/phase-5.md` ("Remaining pre-code spikes" results table)
- Modify: `docs/spikes/cli-orchestration.md` (§9 status notes for `1.2`, `2.2`, `2.3`, `2.5`)

- [ ] **Step 1: Verify `agy` CLI hook & MCP parity with Antigravity App (S1.1)**

  Run an interactive `agy` CLI turn and subagent call against a temporary hook logger and `src/cli/mcp-bridge.ts antigravity` echo server. Confirm `SessionStart`, `PreInvocation` (`invocationNum === 0` reset per turn), `Stop` (`decision: "continue"` incrementing `executionNum > 0`), and AG8 (`conversationId !== rootConversationId` on subagents) match `docs/antigravity.md`.

- [ ] **Step 2: Verify Copilot CLI hooks, MCP, heartbeats, `--resume`, and Desktop coexistence (S1.2)**

  Register a log-only hook in `~/.copilot/hooks/` (testing both camelCase `sessionStart`/`userPromptSubmitted`/`agentStop`/`sessionEnd` and Claude-compat names), run a session + `--resume` + subagent in `copilot`, and open Copilot Desktop to confirm zero Desktop errors (if Desktop errors, verify isolating CLI hooks via `COPILOT_HOME`). Against the local echo MCP server, test `${AGENT_BUS_TOKEN_COPILOT}` header expansion (falling back to `src/cli/mcp-bridge.ts copilot` if literal), `structuredContent` `from`/`trust` visibility, a 200 s hold with 60 s `notifications/progress` heartbeats, and whether `agentStop`/`Stop` honors `{"decision":"block","reason":"…"}` with a re-entry flag (`stop_hook_active` or equivalent).

- [ ] **Step 3: Check Copilot CLI `permissionRequest` timeout behavior (S1.3, optional)**

  Sleep past `timeoutSec` in a temporary `permissionRequest` hook on a harmless `git status` call. Record whether timeout falls back to the CLI prompt/denies (fail-closed) or auto-allows like `preToolUse` (fail-open → permanently excluded from `AGENT_BUS_REMOTE_APPROVALS`).

- [ ] **Step 4: Record results and adjust Tasks 1 & 3 if needed**

  Update `docs/phase-5.md` and `docs/spikes/cli-orchestration.md` (stranger-checked: no personal paths or raw transcripts). If Copilot's `agentStop` cannot block or uses a different stdout key/re-entry flag, update `HOOK_DIALECTS.copilot.renderStopBlock` in Task 1 and `canBlockStop` in Task 3 accordingly before writing code.

- [ ] **Step 5: Commit spike findings**

  ```bash
  git add docs/phase-5.md docs/spikes/cli-orchestration.md
  git commit -m "Record Phase 5 Wave 1 CLI spike results"
  ```

---

### Task 1: Declarative `HookDialect` registry and worker hook-skip guard (#172)

**Files:**

- Create: `src/cli/hook-dialect.ts`
- Modify: `src/shared/hook-protocol.ts` (`SESSION_SURFACES`, `hookRequestSchema.surface`)
- Modify: `src/cli/hook-extract.ts` (`extractHookRequest`, `isSubagentPayload`, `renderHookOutput`, `renderPermissionDecision`)
- Modify: `src/cli/hook.ts` (`AGENT_BUS_WORKER_HOOK_SKIP`, `--surface`, dialect passing)
- Test: `tests/cli/hook-extract.test.ts`, `tests/cli/hook.test.ts`

**Interfaces:**

- Produces in `src/shared/hook-protocol.ts`:
  - `export const HOOK_SURFACES = ['desktop', 'cli'] as const; export type HookSurface = (typeof HOOK_SURFACES)[number];`
  - `hookRequestSchema` adds `surface: z.enum(HOOK_SURFACES).optional()`.
- Produces in `src/cli/hook-dialect.ts`:
  - `export interface HookDialect { readonly platform: Platform; normalizeEvent(raw: string): string; isSubagent(payload: Record<string, unknown>): boolean; extractStopActive(payload: Record<string, unknown>): boolean | undefined; renderContext(event: string, context: string): string; renderStopBlock(reason: string): string; renderPermission(outcome: ApprovalOutcome | undefined): string; }`
  - `export const HOOK_DIALECTS: Record<Platform, HookDialect>` mapping `claude`, `codex`, `copilot` (canonicalizing `sessionStart` → `'SessionStart'`, `userPromptSubmitted` → `'UserPromptSubmit'`, `preToolUse` → `'PreToolUse'`, `postToolUse` → `'PostToolUse'`, `permissionRequest` → `'PermissionRequest'`, `agentStop` → `'Stop'`, `sessionEnd` → `'SessionEnd'`; reading `toolArgs` alongside `tool_input` / `toolCall.args`; dropping subagents when `str(payload.parentAgentId) ?? str(payload.parent_agent_id)` is defined; rendering context/stop per Task 0 S1.2), and `antigravity`.
- Produces in `src/cli/hook-extract.ts`: `extractHookRequest(payload: unknown, options?: { platform?: Platform; event?: string; surface?: HookSurface; repo?: RepoInfo }): HookRequest | undefined` (preserving existing 1- and 2-arg call sites).
- Produces in `src/cli/hook.ts`: `runHook` checks `if (options.env.AGENT_BUS_WORKER_HOOK_SKIP === '1') return { stdout: '' };` before token/stdin checks, and accepts `--surface desktop|cli`.

- [ ] **Step 1: Write the failing tests**

  In `tests/cli/hook-extract.test.ts`, add tests for Copilot camelCase and subagent payloads:

  ```ts
  it('normalizes Copilot CLI camelCase events, toolArgs, and drops subagent parentAgentId', () => {
    expect(
      extractHookRequest(
        {
          sessionId: 'cp-1',
          cwd: 'C:/repo',
          toolName: 'powershell',
          toolArgs: { command: 'git status' },
        },
        { platform: 'copilot', event: 'preToolUse' },
      ),
    ).toEqual({
      event: 'PreToolUse',
      appSessionId: 'cp-1',
      cwd: 'C:/repo',
      toolName: 'powershell',
      toolSummary: 'git status',
    });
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
  });
  ```

  In `tests/cli/hook.test.ts`, add tests for `AGENT_BUS_WORKER_HOOK_SKIP=1`, `--surface cli`, and `POST /hook` validation of `surface`:

  ```ts
  it('exits silently with zero HTTP calls when AGENT_BUS_WORKER_HOOK_SKIP=1', async () => {
    let called = false;
    const res = await runHook({
      argv: ['claude'],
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
  });

  it('forwards --surface cli to /hook and rejects invalid surface values with 400', async () => {
    let sentBody: unknown;
    await runHook({
      argv: ['copilot', '--event', 'sessionStart', '--surface', 'cli'],
      stdin: JSON.stringify({ sessionId: 'cp-cli-1', cwd: repoRoot }),
      env: { AGENT_BUS_TOKEN_COPILOT: TOKENS.copilot, AGENT_BUS_PORT: String(broker.port) },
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
  ```

- [ ] **Step 2: Run tests to verify they fail**

  Run: `npx vitest run tests/cli/hook-extract.test.ts tests/cli/hook.test.ts`
  Expected: FAIL (`hook-dialect.ts` missing, `AGENT_BUS_WORKER_HOOK_SKIP` and `--surface` unhandled).

- [ ] **Step 3: Implement `src/cli/hook-dialect.ts`, `hook-protocol.ts`, `hook-extract.ts`, and `hook.ts`**

  Build `HOOK_DIALECTS`, support `payload.toolArgs` in `extractHookRequest`, validate `--surface` against `HOOK_SURFACES` (returning `{ stdout: '', note: 'surface must be desktop or cli' }` on unknown values), and short-circuit `AGENT_BUS_WORKER_HOOK_SKIP === '1'` at the top of `runHook`.

- [ ] **Step 4: Run tests and typecheck to verify they pass**

  Run: `npm run typecheck; npx vitest run tests/cli/hook-extract.test.ts tests/cli/hook.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add src/shared/hook-protocol.ts src/cli/hook-dialect.ts src/cli/hook-extract.ts src/cli/hook.ts tests/cli/hook-extract.test.ts tests/cli/hook.test.ts
  git commit -m "Refactor hook extraction into declarative HookDialect registry"
  ```

---

### Task 2: SQLite migration v14 (`surface`, `hook_verified`) and hook verification (#172)

**Files:**

- Modify: `src/broker/store.ts` (`MIGRATIONS` v14, `SessionSurface`, `SessionRecord`, `insertSession`, `markHookVerified`, `toSession`)
- Modify: `src/broker/service.ts` (`HookInput.surface`, `hookSession`, `AgentCard` exact-fields invariant)
- Test: `tests/broker/store.test.ts`, `tests/broker/hooks.test.ts`, `tests/broker/agents.test.ts`

**Interfaces:**

- Consumes: `HookSurface` from `src/shared/hook-protocol.ts`.
- Produces in `src/broker/store.ts`:
  - `export const SESSION_SURFACES = ['desktop', 'cli', 'worker'] as const; export type SessionSurface = (typeof SESSION_SURFACES)[number];`
  - Migration v14 (`SCHEMA_VERSION === 14`):
    `ALTER TABLE sessions ADD COLUMN surface TEXT NOT NULL DEFAULT 'desktop' CHECK (surface IN ('desktop', 'cli', 'worker'));`
    `ALTER TABLE sessions ADD COLUMN hook_verified INTEGER NOT NULL DEFAULT 0 CHECK (hook_verified IN (0, 1));`
  - `SessionRecord` adds `surface: SessionSurface; hookVerified: boolean;`
  - `store.markHookVerified(id: string, surface?: HookSurface): void` (sets `hook_verified = 1`, and updates `surface` when `surface` is given).
- Produces in `src/broker/service.ts`: `HookInput.surface?: HookSurface | undefined`; `hookSession` sets `surface: input.surface ?? 'desktop'` and `hookVerified: true` on creation and calls `store.markHookVerified(existing.id, input.surface)` on existing sessions; MCP `register` leaves `surface: 'desktop'` and `hookVerified: false` on newly created MCP sessions.

- [ ] **Step 1: Write the failing tests**

  In `tests/broker/store.test.ts` and `tests/broker/hooks.test.ts`:

  ```ts
  it('migrates to v14 with desktop/unverified defaults and upgrades hook sessions to hookVerified', () => {
    expect(store.schemaVersion).toBe(14);
    const mcpReg = service.register({
      platform: 'copilot',
      purpose: 'desktop chat',
      project: 'agent-bus',
    });
    expect(mcpReg.session).toMatchObject({ surface: 'desktop', hookVerified: false });

    const { session } = service.hook('copilot', {
      event: 'SessionStart',
      appSessionId: 'cp-1',
      project: 'agent-bus',
      surface: 'cli',
    });
    expect(store.getSession(session)).toMatchObject({ surface: 'cli', hookVerified: true });
  });
  ```

  In `tests/broker/agents.test.ts`, assert `listAgents` cards still omit `appSessionId`, `key_hash`, and internal columns (T14).

- [ ] **Step 2: Run tests to verify they fail**

  Run: `npx vitest run tests/broker/store.test.ts tests/broker/hooks.test.ts tests/broker/agents.test.ts`
  Expected: FAIL (`schemaVersion` is 13, `surface`/`hookVerified` missing).

- [ ] **Step 3: Implement migration v14 and `markHookVerified` in `store.ts` and `service.ts`**

  Append migration v14, wire `toSession`, `insertSession`, and `markHookVerified`, and call it from `BusService.hookSession`.

- [ ] **Step 4: Run tests to verify they pass**

  Run: `npm run typecheck; npx vitest run tests/broker/store.test.ts tests/broker/hooks.test.ts tests/broker/agents.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add src/broker/store.ts src/broker/service.ts tests/broker/store.test.ts tests/broker/hooks.test.ts tests/broker/agents.test.ts
  git commit -m "Track session surface and hook verification in SQLite v14"
  ```

---

### Task 3: Surface-gated Copilot CLI graduation & `SessionEnd` lease release (#173)

**Files:**

- Modify: `src/broker/service.ts` (`canInjectContext`, `canBlockStop`, `markContextDelivered`, `stopBlockReason`)
- Modify: `src/broker/tasks.ts` (`resolveTarget` named `to_session` check for `copilot`)
- Modify: `src/broker/mcp.ts` (`create_task` and `claim_lease` descriptions noting hook-verified Copilot CLI sessions)
- Test: `tests/broker/hooks.test.ts`, `tests/broker/hook-delivery.test.ts`, `tests/broker/tasks.test.ts`, `tests/broker/leases.test.ts`

**Interfaces:**

- Consumes: `SessionRecord.hookVerified`, `SessionRecord.surface` from Task 2; Copilot hook dialect from Task 1 (adjusted by Task 0 S1.2).
- Produces:
  - `BusService`: context delivery tracking, `Stop` blocking (when Copilot's dialect supports stop continuation per S1.2), prompt broken-lease notices, and `SessionEnd` lease release work for `copilot` sessions with `session.hookVerified === true`, while remaining disabled for `hookVerified === false`.
  - `TaskService.resolveTarget`: permits `{ session: target.id }` when `target.platform === 'copilot' && target.hookVerified`, and still throws `BusError('invalid_target', …)` when `target.platform === 'copilot' && !target.hookVerified`.

- [ ] **Step 1: Write the failing tests**

  In `tests/broker/tasks.test.ts`:

  ```ts
  it('allows named to_session tasks to hook-verified Copilot CLI sessions while refusing Copilot Desktop', () => {
    const desktop = service.register({ platform: 'copilot', purpose: 'app', project: 'agent-bus' });
    const cliStart = service.hook('copilot', {
      event: 'SessionStart',
      appSessionId: 'cp-cli-9',
      project: 'agent-bus',
      surface: 'cli',
    });
    const cliKey = /abk_[A-Za-z0-9_-]+/.exec(cliStart.context ?? '')![0]!;

    expect(() =>
      tasks.createTask({
        platform: 'claude',
        session: claudeSession,
        key: claudeKey,
        title: 'Review PR',
        brief: 'Check diff',
        to: { session: desktop.session.id },
      }),
    ).toThrow(/pool/i);

    const created = tasks.createTask({
      platform: 'claude',
      session: claudeSession,
      key: claudeKey,
      title: 'Review PR',
      brief: 'Check diff',
      to: { session: cliStart.session },
    });
    expect(created.targetSession).toBe(cliStart.session);
    expect(cliKey).toMatch(/^abk_/);
  });
  ```

  In `tests/broker/hooks.test.ts` and `tests/broker/hook-delivery.test.ts`, add tests proving a `hookVerified` Copilot CLI session claims a lease at `SessionStart`, releases it at `SessionEnd`, receives broken-lease context on `UserPromptSubmit`, and blocks/confirms on `Stop` (per S1.2).

- [ ] **Step 2: Run tests to verify they fail**

  Run: `npx vitest run tests/broker/tasks.test.ts tests/broker/hooks.test.ts tests/broker/hook-delivery.test.ts tests/broker/leases.test.ts`
  Expected: FAIL (`resolveTarget` rejects all `copilot` named targets; `STOP_BLOCK_PLATFORMS` excludes `copilot`).

- [ ] **Step 3: Implement capability-gated Copilot rules in `service.ts`, `tasks.ts`, and `mcp.ts`**

  Replace `STOP_BLOCK_PLATFORMS.has(platform)` / `CONTEXT_PLATFORMS.has(platform)` with session capability helpers (`session.platform !== 'copilot' || session.hookVerified`) and update `TaskService.resolveTarget` and MCP tool copy.

- [ ] **Step 4: Run full test suite to verify they pass**

  Run: `npm run check`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add src/broker/service.ts src/broker/tasks.ts src/broker/mcp.ts tests/broker/
  git commit -m "Graduate hook-verified Copilot CLI sessions from D7 pool limits"
  ```

---

### Task 4: CLI setup docs, version bump, and Wave 1 live check (#173)

**Files:**

- Modify: `README.md` (CLI setup under "Connect the apps" for `claude`, `copilot`, and `agy`; `install-task.ps1 -Restart` note for `PATH` updates; version & changelog)
- Modify: `AGENTS.md` (`src/cli/hook-dialect.ts` under Key files)
- Modify: `docs/phase-5.md` (Wave 1 live-check results)
- Modify: `package.json`, `package-lock.json`, `src/broker/mcp.ts` (`SERVER_INFO.version` MINOR bump)

- [ ] **Step 1: Update `README.md`, `AGENTS.md`, and bump MINOR version**

  Document Copilot CLI hooks (`~/.copilot/hooks/agent-bus.json` or `COPILOT_HOME` per Task 0 S1.2, passing `--surface cli`), MCP config, `agy` CLI shared `~/.gemini/config/` parity, and `.\scripts\install-task.ps1 -Restart` after CLI installation. Bump `package.json`, `package-lock.json`, `src/broker/mcp.ts`, and `README.md`.

- [ ] **Step 2: Run full verification and change guards**

  Run: `npm run check; npm run guards`
  Expected: exit 0 with zero warnings, zero guard violations, and all tests passing.

- [ ] **Step 3: Run Wave 1 live check with Nick and record results**

  Execute the Wave 1 live-check scenarios in `docs/phase-5.md` (`claude`, `copilot`, and `agy` interactive CLI startup context, Copilot CLI named task + `Stop` reply + `SessionEnd` lease release alongside open Copilot Desktop) and record outcomes in `docs/phase-5.md`.

- [ ] **Step 4: Commit**

  ```bash
  git add README.md AGENTS.md docs/phase-5.md package.json package-lock.json src/broker/mcp.ts
  git commit -m "Document Wave 1 CLI setup and record live check"
  ```
