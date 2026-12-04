# Antigravity Integration Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add Google Antigravity (`antigravity`: App, CLI, and IDE) as a supported platform in `agent-bus` with MCP connectivity, `SessionStart`/`PreInvocation`/`Stop` hooks, and documentation.

**Architecture:** Start with a live Phase 0 spike to verify Antigravity's `mcp_config.json` variable expansion, `structuredContent` handling, timeouts, and exact `hooks.json` stdin/stdout behavior on Windows. Then add `'antigravity'` to `PLATFORMS` with an optional `AGENT_BUS_TOKEN_ANTIGRAVITY` env var, add a `stdio`-to-HTTP MCP bridge (`src/cli/mcp-bridge.ts`, confirmed required by Task 0 because `${VAR}` is not expanded in `headers`), adapt `hook-extract.ts`/`service.ts` for Antigravity's camelCase payloads (`conversationId`, `rootConversationId` subagent filter, `continuationActive` / `executionNum`, `PreInvocation`, `injectSteps`, `decision: "continue"`), and update the docs.

**Tech Stack:** Node 24 with type stripping, TypeScript, `@modelcontextprotocol/sdk`, zod, Vitest.

**Spec:** [`docs/antigravity.md`](../antigravity.md) (decisions AG1 to AG8), within [`docs/design.md`](../design.md).

**Issue:** [#138](https://github.com/nickmagruder/agent-bus/issues/138).

## Global Constraints

- Only erasable TypeScript; relative imports end in `.ts`; `src/shared/` never imports `src/broker/`.
- Bind `127.0.0.1` only; `checkRequest` still verifies `Host`, `Origin`, and constant-time per-platform bearer token; never weaken `guard.ts`.
- Tokens live in user environment variables (`AGENT_BUS_TOKEN_ANTIGRAVITY`), never in repo files or `mcp_config.json`.
- Hooks must never fail the agent: catch everything, exit 0, and on any problem print nothing (empty stdout confirmed clean on Windows `cmd /c` in Task 0).
- Antigravity stays out of `REMOTE_APPROVAL_PLATFORMS` (Phase 4 `AGENT_BUS_REMOTE_APPROVALS`) and returns `'deny_only'` from `classifyApproval`.
- Every change to `guard.ts`, `config.ts`, or hook/approval paths has tests for every branch; no `.skip`, `.only`, or lint suppressions.
- Public repo: no tokens, Slack IDs, or personal paths in tracked files.
- Commit messages: plain imperative, ≤ 72 chars, ending with the tool's co-author/attribution line.

## Review Focus

- **Unconfigured `AGENT_BUS_TOKEN_ANTIGRAVITY`:** Leaving `AGENT_BUS_TOKEN_ANTIGRAVITY` unset must never break existing broker startup, and `platformForBearer` must skip `undefined` and `''` entries without matching an empty token or breaking constant-time checks across configured platforms. Tests: Task 1 `shared.test.ts` and `guard.test.ts`.
- **Same-token collision across platforms:** Setting `AGENT_BUS_TOKEN_ANTIGRAVITY` equal to another platform's token must be rejected at startup (`new Set(defined).size === defined.length`). Tests: Task 1 `shared.test.ts`.
- **`PreInvocation` loop, `Stop` confirmation, and mid-turn key rotation:** `PreInvocation` fires before every model call (including after a `Stop` continuation and between tool calls in one turn); adding it to `TURN_EVENTS` would immediately `putBack` an open `Stop` offer and loop, and calling `issueKey` mid-turn when `SessionStart` was slow (`> contextConfirmMs`) would invalidate the active session key. Tests: Task 4 `hooks.test.ts` and `hook-delivery.test.ts`.
- **`Stop` continuation loop:** Returning `decision: "continue"` when a continuation is already active (`continuationActive === true || executionNum > 0` — Task 0 showed `continuationActive` stays `false` in this build while `executionNum` increments `0 -> 1`) without confirming/draining the inbox looped until `executionNum: 10` (observed live in Task 0; hooks docs name `MAX_FORCED_INVOCATIONS`); `offers.confirm(session)` must fire on `Stop` with `stopHookActive: true`. Tests: Task 3 `hook-extract.test.ts` and Task 4 `hook-delivery.test.ts`.
- **Subagent hook isolation (AG8):** Antigravity subagents fire lifecycle hooks with `conversationId !== rootConversationId`. Failing to drop subagent hooks would create phantom sessions, contend repo leases, or steal/confirm parent `Stop` offers. Tests: Task 3 `hook-extract.test.ts`.
- **`stdio` bridge leaks, EOF, or hung requests:** `src/cli/mcp-bridge.ts` (Task 2, required after Task 0) must never echo `AGENT_BUS_TOKEN_ANTIGRAVITY` in stderr or JSON-RPC error messages, must return a JSON-RPC error response for failed requests with an `id`, and must close cleanly when stdin closes. Tests: Task 2 `mcp-bridge.test.ts`.

---

### Task 0: Phase 0 live spike on Antigravity (AG7)

Verify Antigravity's live behavior against a temporary local spike script (kept in scratch/untracked and deleted after recording results) before implementing Tasks 2–4.

**Files:**

- Modify: `docs/antigravity.md` ("Task 0 spike checklist" table)

- [x] **Step 1: Test MCP config and `${VAR}` expansion**

  In user-local `~/.gemini/config/mcp_config.json`, point a temporary `agent-bus-spike` entry at a local HTTP echo server on `127.0.0.1:47823/mcp` with `"headers": { "Authorization": "Bearer ${AGENT_BUS_TOKEN_ANTIGRAVITY}" }` and `"timeoutSeconds": 600`. Start a fresh Antigravity session and check whether the incoming `Authorization` header carries the expanded token or the literal `${AGENT_BUS_TOKEN_ANTIGRAVITY}` string.

- [x] **Step 2: Test `structuredContent`, eager/lazy naming, and tool timeouts**

  Return `{ content: [{ type: 'text', text: 'TEXT_ONLY' }], structuredContent: { marker: 'STRUCTURED_ONLY' } }` from a spike tool and ask the model what it sees. Also test a 200 s hold tool with `notifications/progress` every 60 s and record whether Antigravity completes it without timing out at 180 s.

- [x] **Step 3: Test `SessionStart`, `PreInvocation`, and `Stop` hooks on Windows**

  Register a temporary hook logger in user-local `~/.gemini/config/hooks.json` running via `node` under `cmd /c`. Capture exact stdin payloads across Turn 1 (including multi-tool steps in one turn) and Turn 2: record `cwd` vs `workspacePaths`, whether `invocationNum` resets per user turn or increments across the session, whether empty stdout vs `{}` works on no-op calls, whether `injectSteps` context injection works cleanly on `SessionStart` and `PreInvocation`, and whether `{"decision":"continue","reason":"..."}` on `Stop` triggers `continuationActive: true` on the next `Stop`.

- [x] **Step 4: Record results in `docs/antigravity.md` and adjust Tasks 2–4 if needed**

  Fill in every row of the "Task 0 spike checklist" table in `docs/antigravity.md`. Mark Task 2 as skipped only if `${AGENT_BUS_TOKEN_ANTIGRAVITY}` expanded cleanly in Step 1. If Antigravity requires `{}` on no-op stdout, note that `hook.ts` early-return/error paths must emit `'{}'` for `antigravity` too.

- [x] **Step 5: Commit the spike record**

  ```bash
  git add docs/antigravity.md
  git commit -m "Record Antigravity Phase 0 spike results"
  ```

---

### Task 1: Add `'antigravity'` platform and optional token config (AG1, AG2)

**Files:**

- Modify: `src/shared/platform.ts` (`PLATFORMS`, `PLATFORM_STYLE`)
- Modify: `src/shared/config.ts` (`envSchema`, `BrokerConfig.tokens`, `loadBrokerConfig`, `REMOTE_APPROVAL_PLATFORMS` error copy)
- Modify: `src/shared/guard.ts` (`GuardOptions.tokens`, `platformForBearer`)
- Modify: `src/broker/http.ts` (`HttpOptions.tokens`)
- Modify: `src/broker/main.ts` (`refresh` guard for `pollers[platform]`)
- Modify: `src/broker/task-slack.ts` (`PLATFORM_NAMES`, or reuse `PLATFORM_STYLE[platform].label`)
- Modify: `src/broker/approval-tier.ts` (`EDIT_TOOLS`, `SHELL_TOOLS`, `OWN_APPROVABLE_TOOLS`, `classifyApproval`)
- Modify: `src/broker/mcp.ts` (`list_agents`, `report_usage`, `create_task`, `claim_lease` copy)
- Modify: `scripts/mcp-call.ts` (`USAGE`)
- Modify: `tests/broker/fakes.ts`, `tests/broker/shared.test.ts`, `tests/broker/guard.test.ts`, `tests/broker/approval-tier.test.ts`, `tests/broker/http.test.ts`, `tests/scripts/mcp-call.test.ts`

**Interfaces:**

- Consumes: nothing from later tasks.
- Produces in `src/shared/platform.ts`: `PLATFORMS = ['claude', 'codex', 'copilot', 'antigravity'] as const` and `PLATFORM_STYLE.antigravity = { label: 'Antigravity', icon: ':large_blue_circle:' }`.
- Produces in `src/shared/config.ts`: `BrokerConfig.tokens: Partial<Record<Platform, string>>`, optional `AGENT_BUS_TOKEN_ANTIGRAVITY` (≥ 32 chars when set, distinct from all other configured platform tokens via `new Set(defined).size === defined.length`).
- Produces in `src/shared/guard.ts`: `GuardOptions.tokens: Partial<Record<Platform, string>>`; `platformForBearer` checks `const expected = tokens[platform]; if (!expected) continue;` so `undefined` and `''` are skipped.

- [ ] **Step 1: Write the failing tests**

  In `tests/broker/fakes.ts`, add `antigravity: 'g'.repeat(48)` to `TOKENS` (leaving `'a'`, `'z'`, `'w'` unused). Update `tests/broker/shared.test.ts:68` so `validEnv` expects `{ claude: TOKENS.claude, codex: TOKENS.codex, copilot: TOKENS.copilot }`, and add:

  ```ts
  it('allows AGENT_BUS_TOKEN_ANTIGRAVITY to be omitted and validates it when set', () => {
    expect(loadBrokerConfig(validEnv).tokens.antigravity).toBeUndefined();
    const withAgy = loadBrokerConfig({
      ...validEnv,
      AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
    });
    expect(withAgy.tokens).toEqual(TOKENS);
    expect(() => loadBrokerConfig({ ...validEnv, AGENT_BUS_TOKEN_ANTIGRAVITY: 'short' })).toThrow(
      'AGENT_BUS_TOKEN_ANTIGRAVITY',
    );
    expect(() =>
      loadBrokerConfig({ ...validEnv, AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.claude }),
    ).toThrow('Each AGENT_BUS_TOKEN_<PLATFORM> must be different');
    expect(() =>
      loadBrokerConfig({ ...validEnv, AGENT_BUS_REMOTE_APPROVALS: 'antigravity' }),
    ).toThrow('AGENT_BUS_REMOTE_APPROVALS');
  });
  ```

  In `tests/broker/guard.test.ts`, add:

  ```ts
  it('skips unconfigured and empty tokens in platformForBearer', () => {
    const partial = { claude: TOKENS.claude, codex: TOKENS.codex, copilot: '' };
    expect(platformForBearer(`Bearer ${TOKENS.claude}`, partial)).toBe('claude');
    expect(platformForBearer('Bearer ', partial)).toBeUndefined();
    expect(platformForBearer(`Bearer ${'a'.repeat(48)}`, partial)).toBeUndefined();
  });
  ```

  In `tests/broker/approval-tier.test.ts`:

  ```ts
  it('refuses everything on Antigravity', () => {
    expect(
      classifyApproval('antigravity', { toolName: 'run_command', toolSummary: 'git status' }),
    ).toBe('deny_only');
    expect(classifyApproval('antigravity', { toolName: 'call_mcp_tool' })).toBe('deny_only');
  });
  ```

  In `tests/broker/http.test.ts`, assert `report_usage` called with `TOKENS.antigravity` fails:

  ```ts
  it('refuses report_usage from Antigravity', async () => {
    const res = await callMcp(TOKENS.antigravity, 'report_usage', {
      session: agySession,
      key: agyKey,
      windows: [{ label: 'Weekly', percent_used: 10 }],
    });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("Antigravity's quota is not reported");
  });
  ```

  In `tests/scripts/mcp-call.test.ts`, assert `mcpCall` accepts `'antigravity'`:

  ```ts
  it('lists tools for antigravity with AGENT_BUS_TOKEN_ANTIGRAVITY', async () => {
    const listed = await mcpCall({
      argv: ['antigravity', '--list'],
      env: { ...env(), AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity },
    });
    expect(listed.exitCode).toBe(0);
    expect(listed.output).toContain('register:');
  });
  ```

- [ ] **Step 2: Run them to verify they fail**

  Run: `npx vitest run tests/broker/shared.test.ts tests/broker/guard.test.ts tests/broker/approval-tier.test.ts tests/broker/http.test.ts tests/scripts/mcp-call.test.ts`
  Expected: FAIL (`antigravity` missing from `PLATFORMS` / `TOKENS` / `envSchema` / `Record<Platform, ...>`).

- [ ] **Step 3: Implement platform, optional token config, guard, and type updates**

  - `src/shared/platform.ts`: add `'antigravity'` to `PLATFORMS` and `PLATFORM_STYLE`.
  - `src/shared/config.ts`: make `AGENT_BUS_TOKEN_ANTIGRAVITY` optional in `envSchema`, check uniqueness over defined tokens only (`new Set(defined).size === defined.length`), type `BrokerConfig.tokens` as `Partial<Record<Platform, string>>`, and update `REMOTE_APPROVAL_PLATFORMS` error copy to note `copilot` and `antigravity` are unsupported.
  - `src/shared/guard.ts` & `src/broker/http.ts`: type `tokens` as `Partial<Record<Platform, string>>`; skip `!expected` in `platformForBearer`.
  - `src/broker/main.ts`: guard `refresh` with `platform === 'claude' || platform === 'antigravity'`.
  - `src/broker/task-slack.ts`: replace or extend `PLATFORM_NAMES` with `antigravity: 'Antigravity'` (or reuse `PLATFORM_STYLE[platform].label`).
  - `src/broker/approval-tier.ts`: add `antigravity: new Set()` to `EDIT_TOOLS`, `SHELL_TOOLS`, and `OWN_APPROVABLE_TOOLS`, and return `'deny_only'` early for `platform === 'copilot' || platform === 'antigravity'`.
  - `src/broker/mcp.ts` & `scripts/mcp-call.ts`: update `list_agents`, `create_task`, `claim_lease`, `report_usage` (`antigravity` → `"Antigravity's quota is not reported through agent-bus."`), and `USAGE`.

- [ ] **Step 4: Run tests and typecheck to verify they pass**

  Run: `npm run typecheck; npx vitest run tests/broker/shared.test.ts tests/broker/guard.test.ts tests/broker/approval-tier.test.ts tests/broker/http.test.ts tests/scripts/mcp-call.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add src/ scripts/mcp-call.ts tests/
  git commit -m "Add antigravity platform and optional bearer token"
  ```

---

### Task 2: Stdio-to-HTTP MCP bridge CLI (AG3; confirmed required by Task 0)

Confirmed required by Task 0 (2026-12-04): `mcp_config.json` sends `${AGENT_BUS_TOKEN_ANTIGRAVITY}`, `${OS}`, and `$OS` literally in `headers`.

**Files:**

- Create: `src/cli/mcp-bridge.ts`
- Test: `tests/cli/mcp-bridge.test.ts`

**Interfaces:**

- Consumes: `DEFAULT_PORT` from `src/shared/config.ts`, `PLATFORMS` from `src/shared/platform.ts`, `@modelcontextprotocol/sdk/server/stdio.js` (`StdioServerTransport`), `@modelcontextprotocol/sdk/client/streamableHttp.js` (`StreamableHTTPClientTransport`).
- Produces: `runMcpBridge(options: { argv: string[]; env: NodeJS.ProcessEnv; stdin: Readable; stdout: Writable; stderr: Writable }): Promise<number>` (reads `AGENT_BUS_TOKEN_<PLATFORM>`, forwards JSON-RPC messages between `StdioServerTransport` and `StreamableHTTPClientTransport`, closes both transports on `stdin` `end`/`close`, sends a JSON-RPC `-32000` error response on `stdout` when `StreamableHTTPClientTransport.send()` rejects for a request with an `id`, and scrubs the token from every error message).

- [x] **Step 1: Write the failing tests**

  In `tests/cli/mcp-bridge.test.ts`:

  ```ts
  it('forwards initialize and tools/list over stdio to the HTTP broker and exits on stdin EOF', async () => {
    const server = await startHttpServer({
      port: 0,
      tokens: TOKENS,
      service,
      store,
      inbox,
      questions,
      notifier,
      log: silentLogger,
    });
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '';
    stdout.on('data', (chunk: Buffer) => (out += chunk.toString('utf8')));
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: String(server.port) },
      stdin,
      stdout,
      stderr,
    });
    stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'agy', version: '1.0' },
        },
      }) + '\n',
    );
    stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    await vi.waitFor(() => expect(out).toContain('"notify_human"'));
    stdin.end();
    expect(await run).toBe(0);
    await server.close();
  });

  it('returns a JSON-RPC error without leaking the token when the broker is unreachable', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = '';
    let err = '';
    stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
    stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
    const run = runMcpBridge({
      argv: ['antigravity'],
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: '1' },
      stdin,
      stdout,
      stderr,
    });
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    await vi.waitFor(() => expect(out).toContain('"id":2'));
    const reply = JSON.parse(out.trim().split('\n')[0]!) as {
      id: number;
      error: { code: number; message: string };
    };
    expect(reply.id).toBe(2);
    expect(reply.error.code).toBe(-32000);
    expect(out + err).not.toContain(TOKENS.antigravity);
    stdin.end();
    await run;
  });

  it('returns exit code 2 without printing a token when AGENT_BUS_TOKEN_ANTIGRAVITY is missing', async () => {
    const stdin = new PassThrough();
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let err = '';
    stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
    const code = await runMcpBridge({ argv: ['antigravity'], env: {}, stdin, stdout, stderr });
    expect(code).toBe(2);
    expect(err).toContain('AGENT_BUS_TOKEN_ANTIGRAVITY');
  });
  ```

- [x] **Step 2: Run them to verify they fail**

  Run: `npx vitest run tests/cli/mcp-bridge.test.ts`
  Expected: FAIL (module not found).

- [x] **Step 3: Implement `src/cli/mcp-bridge.ts`**

  Wire `StdioServerTransport(stdin, stdout)` and `StreamableHTTPClientTransport`, attach `stdin.once('end', close)` and `stdin.once('close', close)` (SDK `StdioServerTransport` does not listen for stdin EOF), send JSON-RPC `-32000` error responses on failed requests with an `id`, and scrub `token` from stderr/error text before writing.

- [x] **Step 4: Run them to verify they pass**

  Run: `npx vitest run tests/cli/mcp-bridge.test.ts`
  Expected: PASS.

- [x] **Step 5: Commit**

  ```bash
  git add src/cli/mcp-bridge.ts tests/cli/mcp-bridge.test.ts
  git commit -m "Add stdio-to-HTTP MCP bridge for Antigravity"
  ```

---

### Task 3: Antigravity hook extraction and output rendering (AG5, AG6, AG8)

**Files:**

- Modify: `src/shared/hook-protocol.ts` (`hookRequestSchema.invocationNum`)
- Modify: `src/cli/hook-extract.ts` (`extractHookRequest`, `summarizeToolInput`, `renderHookOutput`)
- Modify: `src/cli/hook.ts` (`timeoutFor`, `cwd` fallback to `workspacePaths[0]`, header/usage comment)
- Modify: `src/broker/http.ts` (comment naming `UserPromptSubmit` / `PreInvocation`)
- Test: `tests/cli/hook-extract.test.ts`, `tests/cli/hook.test.ts`

**Interfaces:**

- Consumes: `HookRequest`, `HookResponse` from `src/shared/hook-protocol.ts`; `Platform` from `src/shared/platform.ts`.
- Produces in `src/shared/hook-protocol.ts`: `hookRequestSchema.invocationNum: z.number().int().min(0).optional()`.
- Produces in `src/cli/hook-extract.ts`:
  - `extractHookRequest`: drops subagent hooks by returning `undefined` when both `conversationId` and `rootConversationId` are non-empty strings and differ (AG8); reads `hookEventName` fallback for `event`, `conversationId` fallback for `appSessionId`, `workspacePaths[0]` fallback for `cwd` when `payload.cwd` is empty, `continuationActive === true || (typeof executionNum === 'number' && executionNum > 0)` fallback for `stopHookActive` (Task 0 showed `continuationActive` stays `false` after `decision: "continue"` while `executionNum` increments `0 -> 1`), non-negative integer `invocationNum`, and `toolCall: { name, args }` fallback for `toolName` / `toolSummary`.
  - `summarizeToolInput`: checks `['command', 'CommandLine', 'file_path', 'path', 'Path', 'Target', 'url', 'pattern']`; for `call_mcp_tool` (`ServerName`, `ToolName`, optional `Arguments`), formats `${ServerName}/${ToolName}` (plus `: ${summarizeArguments(parsedArgs)}` when `Arguments` is an object or JSON object string, running `HIDDEN_ARGUMENT` and `SESSION_KEY_IN_TEXT`).
  - `renderHookOutput('antigravity', event, response)`:
    - `(event === 'SessionStart' || event === 'PreInvocation') && response.context` → `JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: response.context } }] })`
    - `event === 'Stop' && response.action === 'blocked' && response.reason` → `JSON.stringify({ decision: 'continue', reason: response.reason })`
    - otherwise `''` (empty stdout confirmed clean on Windows `cmd /c` in Task 0; `{}` is not required).
- Produces in `src/cli/hook.ts`: `timeoutFor('PreInvocation') === TIMEOUT_MS.SessionStart` (2000 ms).

- [ ] **Step 1: Write the failing tests**

  In `tests/cli/hook-extract.test.ts`:

  ```ts
  it('extracts Antigravity SessionStart, PreInvocation, Stop, and PostToolUse payloads', () => {
    expect(
      extractHookRequest({
        hookEventName: 'SessionStart',
        conversationId: 'conv-1',
        workspacePaths: ['C:/repo'],
        lastUserInput: 'secret prompt',
        transcriptPath: 'C:/secret/transcript.jsonl',
      }),
    ).toEqual({ event: 'SessionStart', appSessionId: 'conv-1', cwd: 'C:/repo' });

    expect(
      extractHookRequest({
        hookEventName: 'PreInvocation',
        conversationId: 'conv-1',
        invocationNum: 2,
      }),
    ).toEqual({ event: 'PreInvocation', appSessionId: 'conv-1', invocationNum: 2 });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        continuationActive: true,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: true });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        continuationActive: false,
        executionNum: 1,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: true });

    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'conv-1',
        rootConversationId: 'conv-1',
        continuationActive: false,
        executionNum: 0,
      }),
    ).toEqual({ event: 'Stop', appSessionId: 'conv-1', stopHookActive: false });

    // Subagent hooks (conversationId !== rootConversationId) are dropped (AG8):
    expect(
      extractHookRequest({
        hookEventName: 'Stop',
        conversationId: 'sub-1',
        rootConversationId: 'conv-1',
        continuationActive: false,
        executionNum: 0,
      }),
    ).toBeUndefined();
    expect(
      extractHookRequest({
        hookEventName: 'SessionStart',
        conversationId: 'sub-1',
        rootConversationId: 'conv-1',
        cwd: 'C:/repo',
      }),
    ).toBeUndefined();

    expect(
      extractHookRequest({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        toolCall: { name: 'edit_file', args: { Target: 'src/a.ts', Replacement: 'b' } },
      }),
    ).toMatchObject({ toolName: 'edit_file', toolSummary: 'src/a.ts' });

    expect(
      extractHookRequest({
        hookEventName: 'PostToolUse',
        conversationId: 'conv-1',
        toolCall: { name: 'read_file', args: { Path: 'src/a.ts' } },
      }),
    ).toMatchObject({ toolName: 'read_file', toolSummary: 'src/a.ts' });

    expect(
      extractHookRequest({
        hookEventName: 'PreToolUse',
        conversationId: 'conv-1',
        toolCall: {
          name: 'call_mcp_tool',
          args: {
            ServerName: 'agent-bus',
            ToolName: 'notify_human',
            Arguments: { key: 'abk_secret', text: 'hello' },
          },
        },
      }),
    ).toMatchObject({
      toolName: 'call_mcp_tool',
      toolSummary: 'agent-bus/notify_human: text: hello',
    });
  });

  it('renders Antigravity injectSteps and Stop continue JSON', () => {
    expect(
      renderHookOutput('antigravity', 'SessionStart', {
        session: 'antigravity/repo/1',
        action: 'context',
        context: 'hi',
      }),
    ).toBe(JSON.stringify({ injectSteps: [{ systemMessage: { systemMessage: 'hi' } }] }));
    expect(
      renderHookOutput('antigravity', 'PreInvocation', {
        session: 'antigravity/repo/1',
        action: 'ignored',
      }),
    ).toBe('');
    expect(
      renderHookOutput('antigravity', 'Stop', {
        session: 'antigravity/repo/1',
        action: 'blocked',
        reason: 'Nick replied',
      }),
    ).toBe(JSON.stringify({ decision: 'continue', reason: 'Nick replied' }));
  });
  ```

  In `tests/cli/hook.test.ts`:

  ```ts
  it('gives PreInvocation the short startup timeout and reads workspacePaths[0]', async () => {
    expect(timeoutFor('PreInvocation')).toBe(timeoutFor('UserPromptSubmit'));
    const result = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'conv-ws',
        workspacePaths: [repoRoot],
      }),
      env: { AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity, AGENT_BUS_PORT: String(broker.port) },
      cwd: path.dirname(repoRoot),
    });
    const out = JSON.parse(result.stdout) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    expect(out.injectSteps[0]?.systemMessage.systemMessage).toMatch(
      /antigravity\/agent-bus\/[0-9a-f]{4}/,
    );
  });
  ```

- [ ] **Step 2: Run them to verify they fail**

  Run: `npx vitest run tests/cli/hook-extract.test.ts tests/cli/hook.test.ts`
  Expected: FAIL.

- [ ] **Step 3: Implement extraction, timeout, `workspacePaths` fallback, and output rendering**

  Update `extractHookRequest`, `summarizeToolInput`, and `renderHookOutput` in `src/cli/hook-extract.ts`, and `timeoutFor` / `cwd` resolution in `src/cli/hook.ts`.

- [ ] **Step 4: Run them to verify they pass**

  Run: `npx vitest run tests/cli/hook-extract.test.ts tests/cli/hook.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add src/cli/hook-extract.ts src/cli/hook.ts src/shared/hook-protocol.ts src/broker/http.ts tests/cli/hook-extract.test.ts tests/cli/hook.test.ts
  git commit -m "Extract and render Antigravity hook payloads"
  ```

---

### Task 4: Broker hook routing for Antigravity (`PreInvocation`, `Stop`, `STOP_BLOCK_PLATFORMS`) (AG4, AG5, AG6)

**Files:**

- Modify: `src/broker/service.ts` (`HookInput.invocationNum`, `STOP_BLOCK_PLATFORMS`, `CONTEXT_PLATFORMS`, `hook` `PreInvocation` branch, `contextDelivered` / mid-turn key-rotation guard)
- Test: `tests/broker/hooks.test.ts`, `tests/broker/hook-delivery.test.ts`, `tests/cli/hook.test.ts`

**Interfaces:**

- Consumes: Task 1 `'antigravity'` platform; Task 3 `hookRequestSchema.invocationNum`, `extractHookRequest`, `renderHookOutput`.
- Produces in `src/broker/service.ts`:
  - `HookInput.invocationNum?: number | undefined`.
  - `STOP_BLOCK_PLATFORMS` (and `CONTEXT_PLATFORMS`) includes `'antigravity'`.
  - `TURN_EVENTS` stays `['Stop', 'UserPromptSubmit', 'SessionStart']` (**never** includes `'PreInvocation'`, so a `PreInvocation` after a `Stop` block cannot undo `stop.offered` before the next `Stop` confirms it).
  - `hook` handles `'PreInvocation'`: Task 0 confirmed `invocationNum` starts at `0` on each user turn, increments on tool loops and `Stop` continuations, and resets to `0` on Turn 2. When `input.invocationNum !== undefined && input.invocationNum > 0` (mid-turn tool loop or `Stop` continuation after the model already acted), skips `issueKey` and `atPrompt` so the active session key is never rotated mid-turn. When `invocationNum === 0` (runs before the model executes, recovering both `> 2000 ms` `SessionStart` timeouts and safely replacing `1000–2000 ms` slow `SessionStart` keys before the first model call), runs the `UserPromptSubmit` context/lease logic and returns `action: 'ignored'` once confirmed delivered and no lease notice is pending. Also update `claim_lease` MCP tool description in `src/broker/mcp.ts` once Antigravity's `SessionStart` hook is wired.

- [ ] **Step 1: Write the failing tests**

  In `tests/broker/hooks.test.ts`:

  ```ts
  it('antigravity SessionStart issues bus ID/key and slow SessionStart recovers at invocation 0 without rotating mid-turn', () => {
    const start = service.hook('antigravity', {
      event: 'SessionStart',
      appSessionId: 'agy-1',
      project: 'agent-bus',
    });
    expect(start.action).toBe('context');
    expect(start.context).toMatch(/antigravity\/agent-bus\/[0-9a-f]{4}/);
    const key1 = /abk_[A-Za-z0-9_-]+/.exec(start.context ?? '')?.[0];
    expect(key1).toBeDefined();

    // Simulate slow SessionStart (> contextConfirmMs) followed by mid-turn tool loop (invocationNum: 1):
    service.markContextDelivered('antigravity', start.session, 'SessionStart', 1500);
    const midTurn = service.hook('antigravity', {
      event: 'PreInvocation',
      appSessionId: 'agy-1',
      invocationNum: 1,
    });
    expect(midTurn.action).toBe('ignored');
    expect(midTurn.context).toBeUndefined();
    expect(() =>
      service.requireKeyedSession('antigravity', start.session, key1, 'check_inbox'),
    ).not.toThrow();

    // Fast delivery suppresses invocationNum: 0 too:
    service.markContextDelivered('antigravity', start.session, 'SessionStart', 50);
    expect(
      service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-1',
        invocationNum: 0,
      }),
    ).toEqual({
      session: start.session,
      action: 'ignored',
    });
  });

  it('antigravity PreInvocation delivers bus ID when SessionStart missed the broker, then stays quiet', () => {
    const first = service.hook('antigravity', {
      event: 'PreInvocation',
      appSessionId: 'agy-miss',
      project: 'agent-bus',
      invocationNum: 0,
    });
    expect(first.action).toBe('context');
    expect(first.context).toMatch(/abk_[A-Za-z0-9_-]+/);
    service.markContextDelivered('antigravity', first.session, 'PreInvocation', 50);
    expect(
      service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-miss',
        invocationNum: 0,
      }),
    ).toEqual({
      session: first.session,
      action: 'ignored',
    });
  });

  it('antigravity PreInvocation delivers a broken-lease notice once', () => {
    const { session } = service.hook('antigravity', {
      event: 'SessionStart',
      appSessionId: 'agy-lease',
      project: 'leased-repo',
    });
    service.markContextDelivered('antigravity', session, 'SessionStart', 50);
    leases.breakLease('leased-repo', 'U_OWNER');
    const noticed = service.hook('antigravity', {
      event: 'PreInvocation',
      appSessionId: 'agy-lease',
      invocationNum: 0,
    });
    expect(noticed.action).toBe('context');
    expect(noticed.context).toContain('broke your lease');
    expect(
      service.hook('antigravity', {
        event: 'PreInvocation',
        appSessionId: 'agy-lease',
        invocationNum: 0,
      }).action,
    ).toBe('ignored');
  });
  ```

  In `tests/broker/hook-delivery.test.ts`:

  ```ts
  it('antigravity Stop blocks with unread replies, survives PreInvocation, and confirms on continuationActive', () => {
    const { session } = service.hook('antigravity', {
      event: 'SessionStart',
      appSessionId: 'agy-stop',
      project: 'agent-bus',
    });
    inbox.recordHumanReply(session, 'please add a test');
    const stop1 = service.hook(
      'antigravity',
      { event: 'Stop', appSessionId: 'agy-stop', stopHookActive: false },
      delivery.check,
      delivery,
    );
    expect(stop1.action).toBe('blocked');
    expect(stop1.reason).toContain('please add a test');
    delivery.settle(true);

    // PreInvocation inside the continued turn must not putBack the open Stop offer:
    expect(
      service.hook(
        'antigravity',
        { event: 'PreInvocation', appSessionId: 'agy-stop', invocationNum: 0 },
        delivery.check,
        delivery,
      ).action,
    ).toBe('ignored');

    // Second Stop with continuationActive: true confirms delivery and does not re-block:
    const stop2 = service.hook(
      'antigravity',
      { event: 'Stop', appSessionId: 'agy-stop', stopHookActive: true },
      delivery.check,
      delivery,
    );
    expect(stop2.action).not.toBe('blocked');
    expect(slack.reactions.some((r) => r.name === 'white_check_mark')).toBe(true);
  });
  ```

  In `tests/cli/hook.test.ts`:

  ```ts
  it('formats antigravity Stop continue output over /hook', async () => {
    const agyEnv = {
      AGENT_BUS_TOKEN_ANTIGRAVITY: TOKENS.antigravity,
      AGENT_BUS_PORT: String(broker.port),
    };
    const start = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'SessionStart',
        conversationId: 'agy-cli-1',
        cwd: repoRoot,
      }),
      env: agyEnv,
      cwd: repoRoot,
    });
    const parsedStart = JSON.parse(start.stdout) as {
      injectSteps: { systemMessage: { systemMessage: string } }[];
    };
    const session = /antigravity\/agent-bus\/[0-9a-f]{4}/.exec(
      parsedStart.injectSteps[0]!.systemMessage.systemMessage,
    )![0];
    broker.inbox.deliverFromSlack({
      channel: 'C_AGENTS',
      threadTs: '1',
      user: USER_ID,
      text: 'check this',
      sessionId: session,
    });
    const stop = await runHook({
      argv: ['antigravity'],
      stdin: JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'agy-cli-1',
        continuationActive: false,
      }),
      env: agyEnv,
      cwd: repoRoot,
    });
    expect(JSON.parse(stop.stdout)).toMatchObject({
      decision: 'continue',
      reason: expect.stringContaining('check this'),
    });
  });
  ```

- [ ] **Step 2: Run them to verify they fail**

  Run: `npx vitest run tests/broker/hooks.test.ts tests/broker/hook-delivery.test.ts tests/cli/hook.test.ts`
  Expected: FAIL (`STOP_BLOCK_PLATFORMS` / `PreInvocation` unhandled).

- [ ] **Step 3: Implement broker routing in `src/broker/service.ts`**

  Add `'antigravity'` to `STOP_BLOCK_PLATFORMS`, handle `'PreInvocation'` in `hook()` without adding it to `TURN_EVENTS`, and guard against mid-turn key rotation using the Task 0 spike findings on `PreInvocation`.

- [ ] **Step 4: Run them to verify they pass**

  Run: `npx vitest run tests/broker/hooks.test.ts tests/broker/hook-delivery.test.ts tests/cli/hook.test.ts`
  Expected: PASS.

- [ ] **Step 5: Commit**

  ```bash
  git add src/broker/service.ts tests/broker/hooks.test.ts tests/broker/hook-delivery.test.ts tests/cli/hook.test.ts
  git commit -m "Handle Antigravity hooks and Stop delivery in broker"
  ```

---

### Task 5: Docs, version sync, and full verification

**Files:**

- Modify: `README.md` (architecture diagram, `AGENT_BUS_TOKEN_ANTIGRAVITY` env table + PowerShell generator, Connect the apps: Antigravity `~/.gemini/config/mcp_config.json` & `~/.gemini/config/hooks.json`, changelog)
- Modify: `docs/design.md` (platform table, capabilities table, diagram)
- Modify: `docs/antigravity.md` (update status and live check table after running the live check with Nick)
- Modify: `AGENTS.md` (add `docs/antigravity.md` and `src/cli/mcp-bridge.ts` if created under Key files)
- Modify: `package.json`, `package-lock.json`, `src/broker/mcp.ts` (`SERVER_INFO.version`)
- Companion repo (separate `clankers` worktree/PR, not in this branch): update `~/.claude/clankers/standards/agent-comms.md` to include Antigravity.

- [ ] **Step 1: Update `README.md`, `docs/design.md`, `AGENTS.md`, and version (`package.json`, `package-lock.json`, `src/broker/mcp.ts`)**

  Document `AGENT_BUS_TOKEN_ANTIGRAVITY`, `~/.gemini/config/mcp_config.json` (eager tool settings + `timeoutSeconds: 600` + bridge command or header per Task 0), and `~/.gemini/config/hooks.json` (`SessionStart`, `PreInvocation`, `Stop`). Bump `package.json`, `package-lock.json`, and `SERVER_INFO.version` in `src/broker/mcp.ts` to the feature's MINOR version (`0.29.0` or next minor) with a `README.md` changelog entry.

- [ ] **Step 2: Run the full check and change guards**

  Run: `npm run check` and `npm run guards`
  Expected: exit 0 with all checks and tests passing.

- [ ] **Step 3: Run the live check in Antigravity with Nick**

  Walk through the 5-step "Live check" checklist in `docs/antigravity.md` and record the results in `docs/antigravity.md`.

- [ ] **Step 4: Commit docs, version, and live-check record**

  ```bash
  git add README.md docs/design.md docs/antigravity.md AGENTS.md package.json package-lock.json src/broker/mcp.ts
  git commit -m "Document Antigravity integration and live check"
  ```
