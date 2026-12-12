# Phase 5 Wave 2: Worker Adapter Implementation Plan (#175, Claude first pass)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **One task per session.** Each task is sized for a fresh executor in its own session and worktree. Every task names its model: the security tasks get **Opus, high**.
>
> **Review gate before executing:** per [`docs/plans/README.md`](README.md), a separate session reviews this plan and [`docs/phase-5.md`](../phase-5.md) read-only before Task 1 starts. Done 2026-12-10 by a separate Claude session (PR #207: 0 blockers, 6 should-fix and 7 nits, all folded in; noted in `docs/phase-5.md`).
>
> **Committed apart from its work (exception to `docs/plans/README.md` "Committing"):** Nick approves this plan before any code, so it lands in its own docs PR first, as the Wave 1 plan did.

**Goal:** Give the broker one safe way to start a headless, read-only Claude worker over ACP: a stripped worker environment, a shim-refusing executable resolver, a Job Object spawner with tree teardown, and an `AcpWorkerAdapter` that enforces #174's lockdowns, with `agy` and `copilot` behind the same interface but refused as unverified.

**Architecture:** Four layers, each its own file and tests: `src/shared/child-env.ts` (what a child may see), `src/broker/exe-resolve.ts` (what may be started), `src/broker/workers/spawn.ts` + `job-spawn.ps1` (how it is started and killed: suspended start, Job Object, `taskkill /T /F`), and `src/broker/workers/` adapter files (what is said to it: JSON-RPC 2.0 over stdio, ACP v1, read-only permission denial, Claude lockdowns). Unit tests run in CI (ubuntu) against a fake ACP server through an injected spawner; Windows-only and live-Claude tests run as separate local suites, because CI is ubuntu and the change guards ban `skipIf`/`runIf`.

**Tech Stack:** Node 24 (type stripping), TypeScript, `zod`, Vitest; Windows PowerShell 5.1 `Add-Type` (in-box C# compiler) for the Job Object helper; `@agentclientprotocol/claude-agent-acp` **0.117.0** in its own npm project.

**Spec:** [`docs/phase-5.md`](../phase-5.md): decisions P5-5, P5-6, P5-8, P5-11 and "Wave 2 spike results (2026-12-10, #174; Claude only)", within [`docs/design.md`](../design.md). Issue: [#175](https://github.com/nickmagruder/agent-bus/issues/175).

**Branches and PRs** (one task per PR and one branch per PR, each started from `main` after the previous PR merged; every PR body says "Part of #175" and carries a changelog entry and a patch bump). Each PR is held to clankers `standards/orchestrator.md` "PR size": about 400 changed lines. That count includes tests and docs, and leaves out lockfiles and tool-written files (`workers/claude-acp/socket-scores.json`). A task estimated at 400–600 lines says so and stays one PR; anything bigger is split. Estimates are scaled from Task 1, which came to 486 lines from about 110 lines of source and 270 of tests.

**Lesson:** #208 (Tasks 1–2) reached about 1,340 lines: a 486-line guard warning after Task 1 didn't stop Task 2 joining the same PR.

| Task | Branch                           | Estimate (lines)            | Model      |
| ---- | -------------------------------- | --------------------------- | ---------- |
| 1–2  | `feat/175-child-env-exe-resolve` | ~1,340 (#208, merged; over) | Opus, high |
| 3a   | `feat/175-rpc-framing`           | ~300                        | Opus, high |
| 3b   | `feat/175-rpc-connection`        | ~450 (one PR)               | Opus, high |
| 4a   | `feat/175-spawn-invocation`      | ~350                        | Opus, high |
| 4b   | `feat/175-job-spawn-helper`      | ~550 (one PR)               | Opus, high |
| 4c   | `feat/175-job-teardown`          | ~300                        | Opus, high |
| 5a   | `feat/175-worker-gates`          | ~450 (one PR)               | Opus, high |
| 5b-1 | `feat/175-adapter-start-gates`   | ~350 (5b split at 858)      | Opus, high |
| 5b-2 | `feat/175-adapter-start`         | ~550                        | Opus, high |
| 5c   | `feat/175-adapter-turns`         | ~550 (one PR)               | Opus, high |
| 6a   | `feat/175-claude-start-lockdown` | ~400 (one PR)               | Opus, high |
| 6b   | `feat/175-claude-mode-drift`     | ~350                        | Opus, high |
| 7a   | `test/175-live-lockdowns`        | ~450 (one PR)               | Opus, high |
| 7b   | `test/175-live-secret-route`     | ~450 (one PR)               | Opus, high |

**Size:** check only at a green commit, when `npm run check` and `npm run guards` pass. Run `git diff --shortstat origin/main...HEAD -- . ':(glob,exclude)**/package-lock.json' ':(glob,exclude)workers/claude-acp/socket-scores.json'`. The `glob` form also leaves out the root lockfile, which `:!**/` doesn't match.

- Over ~400: commit, push, stop and report the count.
- For a task the table marks "one PR": stop instead when it is more than ~50 over its estimate, or over ~600.
- Never push failing tests in order to stop. Finish the step to green first, or stop without pushing and report.

The Orchestrator then proposes a split to Nick.

**How a split task runs:** each parent task below keeps its Interfaces, behaviour and test list as the spec. Its "Split into PRs" block says which files, scenarios and Step 1 tests each sub-task takes. Each sub-task runs the parent's steps on its own share: write its failing tests, watch them fail, implement, run `npm run check` and `npm run guards`, commit, and open its PR. The parent's commit message, with the sub-task's part named, is the PR title.

Task 7b's PR asks Nick whether #175 closes for Claude with a follow-up issue for the `agy`/`copilot` profiles, or stays open until #174's remaining spikes run.

## Decisions this plan makes

D-A to D-E accepted by the 2026-12-10 review (D-C with the stdio, env and handle hardening now in Task 4); D-F is Nick's decision of the same day, re-reviewed on #207; Task 7 copies the accepted ones into `docs/phase-5.md`.

- **D-A `CliWorkerAdapter` is the interface, `AcpWorkerAdapter` its only implementation.** #175 names both; P5-5 says one ACP adapter covers every CLI, so a second transport would contradict it. Per-CLI differences live in a `WorkerProfile` (Claude verified; `antigravity`, `copilot` unverified).
- **D-B The pinned adapter is its own npm project, `workers/claude-acp/`**, not a root dependency. Root `npm ci` (CI, every worktree) then never pulls the adapter's peers or a 304 MB optional binary, and Dependabot (which scans `/` only) can't bump it past the vetted version. Installed with `npm ci --prefix workers/claude-acp --omit=optional --ignore-scripts`.
- **D-C Job Object helper = PowerShell 5.1 script with C# compiled by `Add-Type` on each spawn.** In-box on Windows 11, no binary in a public repo, nothing new installed. It creates the worker suspended, assigns it to a `KILL_ON_JOB_CLOSE` job, resumes it, waits, and exits with the worker's code; the worker inherits only the helper's three stdio handles (`PROC_THREAD_ATTRIBUTE_HANDLE_LIST`), so there is no relay and no other handle leaks. The worker's file, args, `cwd` and allowed environment names reach the helper as one base64 JSON argument (no quoting bugs in PowerShell 5.1's `-File` argument passing; names only, never values). The script pins every PowerShell output stream off stdout (Task 4).
- **D-D Separate local suites.** `npm run test:win` (`tests/win/**/*.win.ts`, `vitest.win.config.ts`) and `npm run test:live` (`tests/live/**/*.live.ts`, `vitest.live.config.ts`); neither is in `npm run check` or CI. Tasks that add them name them as an extra gate.
- **D-E Protocol violations fail closed.** A non-JSON stdout line, a line over the cap, total output over the cap, a response to an unknown id, a wrong `sessionId` or ACP protocol version other than 1 ends the run: pending requests reject, the tree is killed.
- **D-F The worker's own bus token is never in the worker's environment (Nick, 2026-12-10, on #207).** `AGENT_BUS_TOKEN_<PLATFORM>` reaches only the agent-bus MCP server, as one `env` entry of its `mcpServers` item; the adapter, `claude.exe` and every tool process run with no `AGENT_BUS_TOKEN_*` at all. ACP v1 types that field as `EnvVariable[]` (`{ name, value }`, both required); `claude-agent-acp` 0.117.0 maps it to the stdio config's `env` object (`dist/mcp-servers.js`, `sdkMcpServers`) and hands it to Claude Code through the SDK's `initialize` request (`mcpServersDelivery: 'initialize'`, its default, set explicitly in `dist/claude-cli.js`); the SDK's other delivery, `'argv'`, would put that `env` on `claude.exe`'s command line, so the worker pins `'initialize'` itself (Task 6). What would force `argv` despite `'initialize'` is an `sdk-url` entry in `extraArgs` or `--sdk-url` in the executable args, which is why the worker's meta never carries `extraArgs` or `executableArgs` at all. The adapter keeps the params in memory only (its fingerprint is in-memory; nothing in `dist/` writes `mcpServers` to disk), except that `dist/index.js` writes every logged argument to `agent.log` when `CLAUDE_AGENT_LOGS` is set: that name never joins `WORKER_EXTRA_KEYS` and `assertWorkerEnvClean` refuses it. `dist/index.js` also applies managed-policy environment variables to the adapter's own environment before starting Claude Code (empty on an unmanaged machine); `childEnv` can't filter those, so Task 7's env probe reports what it sees. Unverified until Task 7: that Claude Code gives the entry's `env` to that server's process only, and that nothing writes it to the session's files.

## Global Constraints

- Only erasable TypeScript syntax; relative imports end in `.ts`; `src/shared/` never imports `src/broker/`.
- Every spawn uses `shell: false` literally; no `.cmd`, `.bat`, `.ps1` (other than the repo's own helper, started through `powershell.exe` by full path), `.com`, `.vbs` or `.js` file is ever the started executable.
- Zero secrets or briefs in argv or in the worker's environment: no `AGENT_BUS_TOKEN_*` at all, its own included (D-F). The one place a broker secret may appear is the worker's own token, as the `AGENT_BUS_TOKEN_<PLATFORM>` `env` entry of the `mcpServers` item named `agent-bus`. Broker code never logs ACP params (they carry that token). Briefs travel only over ACP stdin, framed as untrusted, refused when `holdsSecret()` matches or over `TASK_LIMITS.textMax` (4,000).
- Claude adapter: `@agentclientprotocol/claude-agent-acp` exactly `0.117.0`, lockfile `integrity` `sha512-t6ksyGp49JeYF+OMWAbljaNMeCjEd8WQFCT5iddwdauGBCgJ9PAmP2eFtfsleGks4/q8eD2C7EkAEhlwxLfaDg==`, installed `--omit=optional --ignore-scripts`, started as `process.execPath <entry>` with `CLAUDE_CODE_EXECUTABLE` set to the resolved `claude.exe` (2.1.328 or newer). Moving off `0.117.0` means re-vetting (clankers `standards/skills.md` "Updating"); Nick approved installing only this version (2026-12-10, #174).
- ACP protocol version 1 in `initialize`; the response must say 1.
- On every Claude `session/new` and `session/load`: `_meta.claudeCode.options` = `{ settingSources: [], settings: { disableAllHooks: true }, allowDangerouslySkipPermissions: false }`; then `session/set_config_option` `{ configId: "mode", value: "default" }`, failing closed unless the response's `mode` option has `currentValue` `"default"`; any later mode change ends the session. Never send `session/set_mode`; never send or accept any mode but `default` (P5-11).
- Read-only mode answers every `session/request_permission` with its `reject_once` option, else `cancelled`; never an allow option and never a `*_always` option (those can persist a rule into the project's Claude settings, a write by a read-only worker).
- Job Object assigned while the worker is suspended; a failed assignment kills the suspended worker and fails the run. Teardown: `session/cancel` → 5 s grace → `%SystemRoot%\System32\taskkill.exe /PID <pid> /T /F` (`shell: false`), with the Job Object as the second layer.
- `agy` and `copilot`: resolvable and profiled, but `createWorkerAdapter` refuses them (`UnverifiedPlatformError`) until #174's remaining spikes pass; production has no switch that lets an unverified profile run, and no task runs them.
- Out of scope: Slack spawn buttons, `worker_runs`, `AGENT_BUS_WORKER_REPOS`, hibernation (#177); edit workers (Wave 3).
- Tests for every path of a security check (AGENTS.md "Working rules"); no `.only`/`.skip`/`skipIf`, no lint or type suppressions; `npm run check` and `npm run guards` green before each commit (`check` doesn't run the guards; CI does, and they count lost assertions per file).
- Public repo: no tokens, Slack IDs, personal paths, account details or private-repo names in tracked files, tests or fixtures. Commit messages: plain imperative, 72 characters or less, with the tool's co-author line.

## Review Focus

- **An `AGENT_BUS_<PLATFORM>_EXE` override that is wrong** (relative, a `.cmd` shim, missing, a folder, a UNC path, or an `.exe` symlink to a `.cmd`): the resolver throws naming the problem and never falls back to `PATH`. Tests: Task 2.
- **Windows environment names in mixed case** (`Path` and `PATH` both present, `slack_bot_token`, `Agent_Bus_Token_Claude`): the allowlist matches case-insensitively, every `AGENT_BUS_TOKEN_*` in any case is dropped (the worker's own too, D-F), and the secret check catches any case. Tests: Task 1.
- **The worker dies on its own** (crash mid-turn, helper exit 73 before `initialize` answers, stdin `EPIPE`): every pending request rejects with a clear error, the tree is killed, nothing hangs past the timeouts. Tests: Tasks 3 and 5.
- **Mode option shapes the adapter may send** (options grouped one level deep as in the spike's `model` option, `currentValue` missing, a late `current_mode_update` to `default` after the forced set): read the `mode` option's `currentValue` only, flatten groups when checking for `bypassPermissions`, accept updates to `default`, fail closed on anything else. Mode updates that arrive before the forced set resolves (including a `session/load` history replay with an old `auto`) are ignored, and every later one counts. Tests: Task 6.
- **One huge legitimate line** (a `tool_call_update` carrying a large file the model read): up to `RPC_LIMITS.maxLineBytes` it passes; above it the run fails closed instead of buffering without limit. Worker stderr never reaches a log line or Slack except as a byte count. Tests: Tasks 3 and 5.

---

### Task 1: Shared stripped environment (`child-env.ts`)

**Model:** Opus, high (security). **Branch:** `feat/175-child-env-exe-resolve`.

**Files:**

- Create: `src/shared/child-env.ts`
- Modify: `src/shared/platform.ts` (add `WORKER_PLATFORMS`)
- Modify: `src/broker/codex-limits.ts` (remove `CHILD_ENV_KEYS`/`childEnv`, import from shared), `src/broker/agy-limits.ts` (import from shared)
- Modify: `src/shared/config.ts` (add `brokerSecrets`)
- Test: `tests/shared/child-env.test.ts`. Leave the `childEnv` assertion in `tests/broker/budget.test.ts` (~L318) where it is, importing `childEnv` from shared with `['CODEX_HOME']` if its expectation needs it: moving it would cost that file an assertion, which the guards fail.
- Docs: `AGENTS.md` "Key files" (new line for `child-env.ts`; `codex-limits.ts` line no longer owns `childEnv`)

**Interfaces:**

- Produces:
  - `WORKER_PLATFORMS = ['claude', 'antigravity', 'copilot'] as const; type WorkerPlatform` in `src/shared/platform.ts`
  - `childEnv(from?: NodeJS.ProcessEnv, extraKeys?: readonly string[]): NodeJS.ProcessEnv`: today's 15 keys minus `CODEX_HOME`, plus `extraKeys`, case-insensitive. Codex and the PowerShell lookup call it with `['CODEX_HOME']`, so their output is byte-for-byte today's.
  - `WORKER_EXTRA_KEYS: Record<WorkerPlatform, readonly string[]>` = `{ claude: ['CLAUDE_CODE_EXECUTABLE'], antigravity: [], copilot: [] }` (the last two grow only after #174's rows pass)
  - `workerEnv(platform: WorkerPlatform, options?: { from?: NodeJS.ProcessEnv; extra?: Readonly<Record<string, string>> }): NodeJS.ProcessEnv`: `childEnv(from)` + `AGENT_BUS_WORKER_HOOK_SKIP: '1'` + `extra` (no `AGENT_BUS_TOKEN_*`, its own included: D-F), throwing if an `extra` key isn't in `WORKER_EXTRA_KEYS[platform]`
  - `assertWorkerEnvClean(env: NodeJS.ProcessEnv, secrets: readonly string[]): void` and `assertArgvClean(argv: readonly string[], secrets: readonly string[]): void`: throw `Error('worker environment holds <NAME>')` / `Error('worker argv holds a secret')` (names only, never values). `secrets` is every broker secret, the worker's own token included, and no name or value is exempt.
  - `brokerSecrets(config: BrokerConfig): string[]` in `src/shared/config.ts`: the Slack bot and app tokens, every configured `AGENT_BUS_TOKEN_*`, the GitHub token and the Copilot billing token, when set. Callers (#177) build `WorkerStartOptions.secrets` from it.

- [x] **Step 1: Write the failing tests** in `tests/shared/child-env.test.ts`:
  - `childEnv keeps the base keys and drops everything else` (includes `Path`, `SystemRoot`, drops `SLACK_APP_TOKEN`, `CODEX_HOME`, `OTHER`)
  - `childEnv adds extraKeys case-insensitively` (`codex_home` kept with `['CODEX_HOME']`)
  - `workerEnv sets AGENT_BUS_WORKER_HOOK_SKIP=1 and passes no AGENT_BUS_TOKEN_*`: `from` holds all four `AGENT_BUS_TOKEN_*`, `SLACK_BOT_TOKEN`, `SLACK_APP_TOKEN`, `SLACK_USER_ID`, `AGENT_BUS_GITHUB_TOKEN`, `AGENT_BUS_COPILOT_BILLING_TOKEN`, `GH_TOKEN`, `ANTHROPIC_API_KEY`; for each worker platform the result has exactly the base keys present and `AGENT_BUS_WORKER_HOOK_SKIP`, and no `AGENT_BUS_TOKEN_*`, its own included
  - `workerEnv drops every AGENT_BUS_TOKEN_* in any case` (`Agent_Bus_Token_Claude` for `claude` included)
  - `workerEnv refuses an extra key not allowed for the platform` (`{ CLAUDE_CODE_EXECUTABLE }` for `copilot` throws; `{ NODE_OPTIONS }` for `claude` throws)
  - `assertWorkerEnvClean` throws for each of: `SLACK_*` (any case), any `AGENT_BUS_TOKEN_*` (the worker's own included), `AGENT_BUS_GITHUB_TOKEN`, `AGENT_BUS_COPILOT_BILLING_TOKEN`, `GH_TOKEN`, `GITHUB_TOKEN`, `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_AGENT_LOGS` (it makes the adapter write every logged argument, ACP params included, to a file; D-F), any name matching `/(TOKEN|SECRET|PASSWORD|API_KEY)/i`; and when any value contains one of `secrets`; passes for `workerEnv` output checked against a `secrets` list that holds the worker's own token; throws when the own token's value sits under any name; the thrown message never contains a value
  - `assertArgvClean throws when an element contains a secret` (the own token included) and passes otherwise
  - `brokerSecrets lists every secret in the config and nothing else` (a parsed test config with each set, and with the optional ones unset)
- [x] **Step 2: Run** `npx vitest run tests/shared/child-env.test.ts`; expected: FAIL (module missing).
- [x] **Step 3: Implement** `src/shared/child-env.ts` with the signatures above; move the key list there; point `codex-limits.ts` (both call sites) and `agy-limits.ts` at `childEnv(undefined, ['CODEX_HOME'])` where they used `childEnv()` before.
- [x] **Step 4: Run** `npx vitest run tests/shared tests/broker/budget.test.ts tests/broker/agy-limits.test.ts`; expected: PASS. Then `npm run check` and `npm run guards`; expected: green.
- [x] **Step 5: Commit** `Extract the stripped child environment into shared`.

### Task 2: Executable resolver and the pinned Claude adapter project

**Model:** Opus, high (security). **Branch:** `feat/175-child-env-exe-resolve` (then open PR 1: push, PR "Part of #175", AI review per clankers `standards/git.md`).

**Files:**

- Create: `src/broker/exe-resolve.ts`
- Create: `workers/claude-acp/package.json` (`"private": true`, `"dependencies": { "@agentclientprotocol/claude-agent-acp": "0.117.0" }`), `workers/claude-acp/package-lock.json` (from `npm install --package-lock-only --prefix workers/claude-acp`: no `node_modules` needed here)
- Modify: `package.json` scripts: `"workers:install": "npm ci --prefix workers/claude-acp --omit=optional --ignore-scripts"`
- Test: `tests/broker/exe-resolve.test.ts`, `tests/broker/claude-acp-pin.test.ts`
- Docs: `AGENTS.md` "Key files" (`exe-resolve.ts`, `workers/claude-acp/`); `README.md` setup note for `npm run workers:install` and changelog entry with a patch version bump for PR 1 (Tasks 1–2)

**Interfaces:**

- Consumes: `WorkerPlatform`, `childEnv` (Task 1)
- Produces:
  - `CLAUDE_ACP = { version: '0.117.0', integrity: 'sha512-t6ks…DaDg==' /* the full Global Constraints value */, minClaudeCli: '2.1.328', protocolVersion: 1 } as const`
  - `interface WorkerCommand { platform: WorkerPlatform; file: string; args: readonly string[]; extraEnv: Readonly<Record<string, string>>; verified: boolean }`
  - `class UnverifiedPlatformError extends Error`
  - `checkNativeExe(file: string): string`: absolute, not UNC/device (`\\`, `//`, `\\?\`), extension `.exe` (case-insensitive) before and after `realpathSync`, an existing file; returns the real path; throws naming the rule broken (a `.cmd`/`.bat`/`.ps1` gets "refusing shim `<ext>`")
  - `findExeOnPath(name: string, env?: NodeJS.ProcessEnv): string | undefined` (case-insensitive `PATH` lookup like `findAgyExe`; empty and relative entries skipped; each hit through `checkNativeExe`)
  - `resolveWorkerCommand(platform: WorkerPlatform, options?: { env?: NodeJS.ProcessEnv; repoRoot?: string; claudeVersion?: (exe: string) => Promise<string> }): Promise<WorkerCommand>`
    - `claude`: `claude.exe` from `AGENT_BUS_CLAUDE_EXE`, else `PATH`, else an error saying to set `AGENT_BUS_CLAUDE_EXE` (no guessed install folders); version from `claude.exe --version` (`execFile`, `shell: false`, `childEnv()`, 15 s) at or above `minClaudeCli`; entry `<repoRoot>/workers/claude-acp/node_modules/@agentclientprotocol/claude-agent-acp/dist/index.js` whose `package.json` has that name and `version === CLAUDE_ACP.version`; returns `{ file: checkNativeExe(process.execPath), args: [entry], extraEnv: { CLAUDE_CODE_EXECUTABLE: <claude.exe> }, verified: true }`
    - `antigravity`: `AGENT_BUS_ANTIGRAVITY_EXE` else `PATH` `agy.exe`; `args: ['acp']`; `verified: false`
    - `copilot`: `AGENT_BUS_COPILOT_EXE` else `PATH` `copilot.exe`; `args: ['--acp']`; `verified: false`
    - An override that is set but fails `checkNativeExe` throws; it never falls back.

- [x] **Step 1: Write the failing tests** (temp folders with empty `.exe`/`.cmd` files; `claudeVersion` injected):
  - `checkNativeExe` accepts an absolute `.EXE`; rejects relative, UNC, `\\?\`, missing, folder, `.cmd`, `.bat`, `.ps1`, `.com`, `.js`, and (where the platform allows symlinks) a `.exe` symlink to a `.cmd`
  - `override set but invalid throws and never searches PATH` for each platform (a valid `claude.exe` also on `PATH` is not returned)
  - `PATH lookup ignores claude.cmd and finds claude.exe`, matches `Path`/`PATH` case-insensitively, and skips empty and relative entries (`;;.;bin;`) without throwing
  - `claude refuses a CLI older than 2.1.328`, `an adapter with another version` (`0.117.1` in the fake `package.json`), `a missing adapter`, and `a package.json naming another package`
  - `claude returns process.execPath, [entry] and CLAUDE_CODE_EXECUTABLE`, `verified: true`
  - `antigravity and copilot resolve with verified: false`
  - `claude-acp-pin`: `workers/claude-acp/package.json` pins `0.117.0` exactly (no `^`/`~`); its lockfile entry `node_modules/@agentclientprotocol/claude-agent-acp` has `version` `0.117.0` and `integrity === CLAUDE_ACP.integrity`; no lockfile entry has `hasInstallScript: true`
- [x] **Step 2: Run** `npx vitest run tests/broker/exe-resolve.test.ts tests/broker/claude-acp-pin.test.ts`; expected: FAIL.
- [x] **Step 3: Implement** `exe-resolve.ts`; create the `workers/claude-acp/` project and lockfile. Check `git status`: `workers/claude-acp/node_modules/` must stay ignored (root `.gitignore` has `node_modules/`).
- [x] **Step 4: Run** the two test files (PASS), then `npm run check` and `npm run guards` (green; if `knip` flags `workers/claude-acp/`, add it to `knip.json` `ignore`, never a suppression comment).
- [x] **Step 4b: Scan the resolved peers.** The lockfile resolves the unpinned peers (`@anthropic-ai/sdk`, `@modelcontextprotocol/sdk`) to versions #174 may not have scanned: run Socket `depscore` on the exact versions in the lockfile and record the scores in the PR body. A vulnerability score under 100 or a supply-chain score under 90 stops the task for Nick.
- [x] **Step 5: Commit** `Add the worker executable resolver and pinned Claude adapter`.

### Task 3: JSON-RPC stdio connection and the fake ACP server

**Model:** Opus, high (security: the fail-closed parser for untrusted output, D-E). **Branches:** see the split.

**Split into PRs** (the whole task is about 750 lines):

- **3a, framing (~300; came to 369 in #210):** in `jsonrpc.ts`, only `RPC_LIMITS`, `RpcFatalError` and the byte-level reader. The reader splits lines on `\n` with both caps and checks each message (an object with `jsonrpc: '2.0'`, else `malformed`). It has pure unit tests on byte chunks: a line split across chunks, `\r\n`, exactly `maxLineBytes` passing and one byte more giving `line_too_long`, total output over the cap giving `output_too_large`, non-JSON and non-object lines giving `malformed`, and a 5 MB line passing. There's no fake server yet.
- **3b, connection (~450, one PR):** `RpcConnection` and `RpcError` on top of the 3a reader, `tests/fixtures/fake-acp-server.ts` with its eight scenarios, and the rest of Step 1's tests.

**Files:**

- Create: `src/broker/workers/jsonrpc.ts`
- Create: `tests/fixtures/fake-acp-server.ts` (run as `process.execPath tests/fixtures/fake-acp-server.ts <scenario> <logFile>`; the tests here spawn it with plain `spawn`, `shell: false`)
- Test: `tests/broker/workers/jsonrpc.test.ts`
- Docs: `AGENTS.md` "Key files"

**Interfaces:**

- Produces:
  - `RPC_LIMITS = { maxLineBytes: 8_000_000, maxOutputBytes: 100_000_000, maxErrorMessageChars: 200 } as const`
  - `class RpcFatalError extends Error { reason: 'malformed' | 'line_too_long' | 'output_too_large' | 'unknown_response' | 'closed' }`
  - `class RpcError extends Error { code: number }` (message truncated to `maxErrorMessageChars`; `data` dropped)
  - `class RpcConnection { constructor(o: { input: Readable; output: Writable; onRequest: (method: string, params: unknown) => Promise<unknown>; onNotification: (method: string, params: unknown) => void; onFatal: (e: RpcFatalError) => void; limits?: Partial<RpcLimits> }); request<T>(method: string, params: unknown, schema: z.ZodType<T>, timeoutMs: number): Promise<T>; notify(method: string, params: unknown): void; close(): void }`. Lines are split on `\n` from raw bytes (no `readline`: it has no length cap); every message must be an object with `jsonrpc: '2.0'`; `onRequest` throwing `RpcError` answers with that error, anything else answers `-32603`; an unknown incoming method is the caller's to refuse (Task 5).
  - Fake server scenarios used here: `echo` (answers `initialize`), `garbage` (prints `not json`), `long-line` (one line of `maxLineBytes + 1`), `flood` (writes past `maxOutputBytes` in valid lines), `stray-response` (answers id 999), `silent` (never answers), `exit-early` (exits 3 before answering), `big-line-ok` (one valid line of 5 MB). Later tasks add scenarios to the same file.

- [x] **Step 1: Write the failing tests:** request/response round trip; error response rejects with `RpcError` whose message is ≤ 200 chars and carries no `data`; request timeout rejects and a late answer to it is then fatal (`unknown_response`); each fake scenario above ends in its `RpcFatalError` reason (`big-line-ok` succeeds); `close` and the child exiting reject every pending request with `reason: 'closed'`; a write after close never throws out of `notify`.
- [x] **Step 2: Run** `npx vitest run tests/broker/workers/jsonrpc.test.ts`; expected: FAIL.
- [x] **Step 3: Implement** `jsonrpc.ts` and the fixtures.
- [x] **Step 4: Run** the test file (PASS), then `npm run check` and `npm run guards` (green).
- [x] **Step 5: Commit** `Add a capped JSON-RPC stdio connection for workers`.

### Task 4: Job Object spawner and process-tree teardown

**Model:** Opus, high (security). **Branches:** see the split. **Extra gate:** `npm run test:win` on Windows, from 4b on.

**Split into PRs** (the whole task is about 1,200 lines):

- **4a, invocations (~350):** all of `spawn.ts`, including `spawnInJob` with `assertArgvClean` before encoding, and the Step 1 ubuntu tests (spawn mocked). The helper script's path is a constant, and nothing calls `spawnInJob` until Task 5. `spawnInJob` also runs `assertWorkerEnvClean` on the env it passes, and refuses a `SystemRoot` that isn't an absolute drive path.
- **4b, helper (~550, one PR):** `job-spawn.ps1` (it runs with the worker's stripped env, so whatever PowerShell 5.1 and `Add-Type` need must be in `childEnv`'s list; run `environment passes exactly` with exactly that env), including `-FailAssignForTest`, plus `vitest.win.config.ts`, the `test:win` script and these Step 2 tests: `stdio passes straight through`, `argv round-trips`, `environment passes exactly`, `no stray handles` and `a failed assignment fails closed`. They fail first because the helper is missing. `no stray handles` must use the handle-counting fixture: its fallback, `the helper dying kills the tree`, lands only in 4c.
- **4c, teardown (~300):** `tests/fixtures/tree-child.ts`, the Step 2 tests `killTree removes the whole tree`, `orphans die when the worker exits` and `the helper dying kills the tree`, any `killTree` fix they force, Step 6's error-5 loop, and its `docs/phase-5.md` S2.2 bullet.

**Files:**

- Create: `src/broker/workers/job-spawn.ps1` (C# in an `Add-Type` here-string), `src/broker/workers/spawn.ts`
- Create: `vitest.win.config.ts` (`include: ['tests/win/**/*.win.ts']`, `fileParallelism: false`), `tests/win/job-spawn.win.ts`, `tests/fixtures/tree-child.ts` (spawns a detached grandchild, and a normal Node child that itself spawns a great-grandchild, so the tree has the nested-libuv-job shape of adapter → `claude.exe` → MCP server; writes every PID to a file, then waits)
- Modify: `package.json` scripts: `"test:win": "vitest run --config vitest.win.config.ts"`
- Test: `tests/broker/workers/spawn.test.ts` (pure invocation builders; runs on ubuntu)
- Docs: `AGENTS.md` "Key files"; `docs/phase-5.md` S2.2 bullet: the error-5 finding from Step 6

**Interfaces:**

- Consumes: `WorkerCommand` (Task 2), `childEnv` (Task 1)
- Produces:
  - `TEARDOWN = { graceMs: 5_000, killWaitMs: 5_000 } as const`
  - `interface WorkerProcess { pid: number; stdin: Writable; stdout: Readable; stderrBytes(): number; stderrTail(): string; exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>; killTree(): Promise<void> }` (`stderrTail` keeps the last 2 KB in memory for local diagnosis only)
  - `type SpawnWorker = (command: WorkerCommand, options: { cwd: string; env: NodeJS.ProcessEnv; secrets: readonly string[] }) => WorkerProcess`
  - `helperInvocation(command: WorkerCommand, options: { cwd: string; env: NodeJS.ProcessEnv }, systemRoot?: string): { file: string; args: string[]; shell: false }` (4a added `options`: the JSON needs the `cwd` and the env's names): file `<SystemRoot>\System32\WindowsPowerShell\v1.0\powershell.exe`; args `['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', <job-spawn.ps1 path>, <base64 of JSON { file, args, cwd, envNames }>]`, where `envNames` is the list of variable names the worker may receive (values come from the helper's own environment, never from argv)
  - `taskkillInvocation(pid: number, systemRoot?: string): { file: string; args: string[]; shell: false }`: `<SystemRoot>\System32\taskkill.exe`, `['/PID', String(pid), '/T', '/F']`; throws unless `pid` is a positive integer
  - `spawnInJob: SpawnWorker`: throws `Error('workers run only on Windows')` off `win32`; otherwise runs `assertArgvClean([command.file, ...command.args, cwd], secrets)` **before** base64 encoding (a secret inside the encoded argument would be invisible to the check), then `spawn(helper.file, helper.args, { cwd, env, shell: false, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })`. `SpawnWorker`'s options therefore also carry `secrets: readonly string[]`. `pid` is the helper's. `killTree()`: run `taskkillInvocation(pid)` (a "not found" result is fine), wait up to `killWaitMs` for `exited`, then `child.kill()`.
  - Helper exit codes: `71` job setup failed, `72` `CreateProcessW` failed, `73` `AssignProcessToJobObject` failed (suspended worker terminated first), `74` `ResumeThread` failed (job terminated first); otherwise the worker's own exit code. Exported as `HELPER_EXIT`. A worker can exit 71–74 itself, so the adapter reads one of these as a helper failure only when it comes before `initialize` answers and `stderrTail()` has a line starting with `job-spawn:` (not only at its start: PowerShell can write to stderr before the script runs, #213 review); otherwise it's the worker's exit.
- Helper algorithm (the part the signatures don't fix): `CreateJobObject`; `SetInformationJobObject(JobObjectExtendedLimitInformation)` with `LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` only (no breakaway flags); decode the argument; build the command line with the MSVCRT quoting rules (backslashes before a quote doubled, embedded quotes escaped); build an explicit environment block holding exactly the `envNames` copied from the helper's own environment (so what PowerShell adds, such as `PSModulePath`, never passes); `CreateProcessW(file, cmdline, TRUE, CREATE_SUSPENDED | CREATE_UNICODE_ENVIRONMENT | EXTENDED_STARTUPINFO_PRESENT, env, cwd from the JSON, STARTUPINFOEX with STARTF_USESTDHANDLES and a PROC_THREAD_ATTRIBUTE_HANDLE_LIST of just the three std handles)`; assign with the `PROCESS_INFORMATION` handle (full access: this is the likely fix for #174's error 5, which opened the process by PID with narrow rights); `ResumeThread`; `WaitForSingleObject(INFINITE)`; exit with `GetExitCodeProcess`. Errors go to stderr only, as `job-spawn: <step> failed <win32 error>`; stdout stays the worker's. The script starts with `$ProgressPreference`, `$WarningPreference` and `$VerbosePreference` = `'SilentlyContinue'` and `$ErrorActionPreference = 'Stop'`, wraps everything in one `try/catch` that writes only through `[Console]::Error`, and exits through `[Environment]::Exit(code)`. If Step 6 sees exit 73, the fallback is `PROC_THREAD_ATTRIBUTE_JOB_LIST` (Windows 10+), which assigns the job at creation; record the choice in `docs/phase-5.md`.

- [x] **Step 1: Write the failing ubuntu tests** in `spawn.test.ts`: `helperInvocation` is `shell: false`, uses the full PowerShell path, and its last argument decodes to the command exactly (including args with spaces, quotes and trailing backslashes); `taskkillInvocation` builds `/PID n /T /F` and refuses `0`, `-1`, `1.5`, `NaN`; `spawnInJob` throws off Windows (`process.platform` stubbed); `assertArgvClean` runs before encoding and spawn (a secret in `command.args` or `cwd` throws before any process starts, spawn mocked); `helperInvocation` never emits `-FailAssignForTest`; the JSON carries `envNames` and never an environment value.
- [x] **Step 2: Write the failing Windows tests** in `tests/win/job-spawn.win.ts`, each through `spawnInJob` with `process.execPath` and a fixture: (4b added the five it names; the three teardown tests are 4c's. `no stray handles` runs a probe program built at test time by `tests/fixtures/inherited-handles.ps1`, since PowerShell and the .NET runtime mark handles of their own inheritable: it checks that three extra inheritable pipes in the helper don't change what the worker sees, while Node starting the probe directly leaks them)
  - `stdio passes straight through`: `initialize` is written the moment `spawnInJob` returns (while PowerShell is still starting and compiling), then several more requests spaced over a few seconds; the `echo` fake server answers every one, and after it exits stdout holds zero bytes beyond its answers (proves PowerShell neither reads stdin nor writes stdout; if it does, stop and ask Nick: the helper design changes)
  - `argv round-trips`: a fixture writes `process.argv.slice(2)` to a file; args with spaces, `"`, `\`, trailing `\` and an empty string arrive unchanged
  - `environment passes exactly`: the child's key set equals the given env's (no `PSModulePath` or other PowerShell additions)
  - `no stray handles`: the worker inherits only its three std handles (a fixture counts its inheritable handles, or the job-handle leak shows up as `the helper dying kills the tree` failing)
  - `killTree removes the whole tree`: `tree-child.ts`'s normal and detached grandchildren and the great-grandchild are gone (`process.kill(pid, 0)` throws `ESRCH`) within `killWaitMs`
  - `orphans die when the worker exits`: the worker exits by itself leaving a detached grandchild and the great-grandchild; after `exited` resolves both are gone (job closed with the helper)
  - `the helper dying kills the tree`: `process.kill(helperPid)` (no `taskkill`) also leaves no survivors, the great-grandchild included
  - `a failed assignment fails closed`: the ps1 accepts a `-FailAssignForTest` switch that makes it skip `AssignProcessToJobObject` and take the error path; the run exits 73 and the fixture never wrote its start marker. `helperInvocation` never emits that switch (asserted in `spawn.test.ts`).
- [x] **Step 3: Run** `npx vitest run tests/broker/workers/spawn.test.ts` and `npm run test:win`; expected: FAIL.
- [x] **Step 4: Implement** `spawn.ts` and `job-spawn.ps1`.
- [x] **Step 5: Run** both (PASS), then `npm run check` and `npm run guards` (green).
- [x] **Step 6: Error-5 check:** a local loop (scratch script, not committed) starts and tears down 50 workers back to back; record the count of exit 73 and the helper's start-up time (median) in the `docs/phase-5.md` S2.2 bullet. More than 0 failures: record the Win32 error and stop for Nick before Task 5.
- [x] **Step 7: Commit** `Start workers suspended in a kill-on-close Job Object` (landed as #212–#214).

### Task 5: `AcpWorkerAdapter` (generic read-only ACP client)

**Model:** Opus, high (security). **Branches:** see the split.

**Split into PRs** (the whole task is about 1,550 lines):

- **5a, gates (~450, one PR):** `types.ts`; `profiles.ts` with `unverifiedProfile`, and `PROFILES.claude` pinned to `unverifiedProfile('claude')` until 6b wires the lockdowns; and in `acp-adapter.ts` only `agentBusMcpServer`, `assertMcpServersClean` and `frameBrief`. Its unit tests are the whole `assertMcpServersClean` matrix from Step 1, the shape of `agentBusMcpServer` including a non-default port, and `frameBrief`'s untrusted framing, plus `PROFILES.claude.verified === false`. Done in #215: knip refuses exports nothing uses yet, so `CliWorkerAdapter`, `WorkerStartOptions`, `WorkerUpdate` and `WorkerTurnResult` move to 5b (and 5c), which add them to `types.ts` with their first use.
- **5b, start (~550, one PR; came to 858, so Nick split it on 2026-12-11):** 5b-1, gates: `start`'s checks before spawn, the constructor's env check, `createWorkerAdapter` and the `src/` scan, with `start` ending the run after spawn. 5b-2, session: `initialize`, `session/new` or `session/load`, model and effort, `close`, `direct-spawn.ts`, the fake scenarios and the rest of the tests below. `AcpWorkerAdapter` construction, `start`, and `close()` without a running turn, plus `createWorkerAdapter` and `direct-spawn.ts`. Fake scenarios: `happy` (session part), `wrong-session`, `protocol-2`, `no-load` and `dump-env-argv`. Step 1 tests:
  - `session/load resumes and re-applies effort`;
  - wrong `sessionId`, protocol 2, missing `loadSession` and malformed output each fail and kill the tree (the `wrong-session` scenario sends its stray `session/update` during `start`, before any prompt exists, so the test is here and not in 5c);
  - `assertMcpServersClean` runs before `spawn` and before `session/load`: a bad `mcpServers` fails with the spawner never called, and on resume no `session/load` is written;
  - no `AGENT_BUS_TOKEN_*`, `SLACK_*` or billing/GitHub token in the worker's env or argv;
  - the own token only inside the `agent-bus` entry;
  - `agentBusMcpServer carries the configured port`, end to end;
  - `createWorkerAdapter refuses antigravity, copilot and (until 6b) claude as unverified`;
  - the constructor still runs `assertWorkerEnvClean`;
  - the `src/` scan for `new AcpWorkerAdapter`;
  - a helper exit 73 before `initialize` is a helper failure;
  - errors from these start failures never include stderr or worker text (5c asserts the same for turns).
- **5c, turns (~550, one PR):** `prompt`, the incoming-request handling, `cancel`, the timeouts and the rest of `close`. Fake scenarios: `happy` (prompt part), `permission`, `permission-no-reject`, `fs-request`, `slow-cancel`, `idle` and `crash-mid-turn`. Step 1 tests:
  - the happy path end to end;
  - the permission rows;
  - `fs and terminal requests get -32601`;
  - the brief refusal, and `the brief never reaches argv or env`;
  - cancel and `slow-cancel`;
  - the idle and wall-clock timeouts;
  - crash mid-turn;
  - a worker exit 73 after `initialize` is the worker's;
  - errors never include stderr or worker text.

**Files:**

- Create: `src/broker/workers/types.ts`, `src/broker/workers/acp-adapter.ts`, `src/broker/workers/profiles.ts`
- Create: `tests/broker/workers/direct-spawn.ts` (test-only `SpawnWorker` over plain `spawn` with `shell: false`, so the adapter tests run on ubuntu; production has no spawner without the Job Object)
- Modify: `tests/fixtures/fake-acp-server.ts` (scenarios below)
- Test: `tests/broker/workers/acp-adapter.test.ts` (fake server through `direct-spawn.ts`)
- Docs: `AGENTS.md` "Key files"

**Interfaces:**

- Consumes: `RpcConnection` (Task 3), `SpawnWorker`, `TEARDOWN` (Task 4), `resolveWorkerCommand`, `UnverifiedPlatformError` (Task 2), `workerEnv`, `assertWorkerEnvClean` (Task 1), `holdsSecret`, `TASK_LIMITS` (`src/broker/tasks.ts`)
- Produces (in `types.ts` unless noted):
  - `WORKER_LIMITS = { wallClockMs: 20 * 60_000, idleMs: 5 * 60_000, initializeMs: 60_000, sessionMs: 120_000, configMs: 30_000, maxResultChars: 20_000 } as const`
  - `interface AcpMcpServer { name: string; command: string; args: string[]; env: { name: string; value: string }[] }` (ACP v1 `McpServerStdio`; `command` absolute)
  - `AGENT_BUS_MCP_NAME = 'agent-bus'` and, in `acp-adapter.ts`, `agentBusMcpServer(platform: WorkerPlatform, token: string, bridgeEntry: string, port: number): AcpMcpServer`: `{ name: 'agent-bus', command: process.execPath, args: [bridgeEntry, platform], env: [{ name: 'AGENT_BUS_TOKEN_<PLATFORM>', value: token }, { name: 'AGENT_BUS_PORT', value: String(port) }] }` (`src/cli/mcp-bridge.ts` reads both; without the port it falls back to its default and a broker on another port is missed). #177 calls it with `src/cli/mcp-bridge.ts`'s path and `config.port`.
  - `assertMcpServersClean(servers: readonly AcpMcpServer[], platform: WorkerPlatform, ownToken: string, secrets: readonly string[]): void`: throws unless at most one item is named `agent-bus`; that item's `env` holds exactly two names, `AGENT_BUS_TOKEN_<PLATFORM>` (this platform) whose value `===` `ownToken`, and `AGENT_BUS_PORT` (an integer 1–65535); `ownToken` appears nowhere else (any item's `name`, `command`, `args`, any other `env` entry); every other value of `secrets` appears nowhere at all, including under the own token's name. Messages name the item and field, never a value. The adapter gets `ownToken` as a new `WorkerStartOptions.ownToken: string`.
  - `interface WorkerStartOptions { cwd: string; mode: 'read_only'; mcpServers: readonly AcpMcpServer[]; model?: string; effort?: string; resumeSessionId?: string; ownToken: string; secrets: readonly string[] }`
  - `interface WorkerBrief { taskId: string; fromSession: string; title: string; brief: string }`
  - `type WorkerUpdate = { kind: 'message'; chars: number } | { kind: 'tool'; title: string; status: string } | { kind: 'denied'; title: string } | { kind: 'usage'; used: number; size: number }`
  - `interface WorkerTurnResult { stopReason: 'end_turn' | 'max_tokens' | 'max_turn_requests' | 'refusal' | 'cancelled'; text: string; truncated: boolean }`
  - `class WorkerFailure extends Error { reason: 'protocol' | 'timeout' | 'idle' | 'exited' | 'lockdown' | 'refused' }`
  - `interface CliWorkerAdapter { readonly platform: WorkerPlatform; start(o: WorkerStartOptions): Promise<{ sessionId: string }>; prompt(b: WorkerBrief, onUpdate?: (u: WorkerUpdate) => void): Promise<WorkerTurnResult>; cancel(): Promise<void>; close(): Promise<{ code: number | null }> }`
  - `interface WorkerProfile { platform: WorkerPlatform; verified: boolean; sessionMeta(): Record<string, unknown> | undefined; afterSession(ctx: { request: RpcConnection['request']; sessionId: string; response: unknown }): Promise<void>; onSessionUpdate(update: unknown): 'ok' | 'violation' }` (Task 6 fills Claude's)
  - `profiles.ts`: `unverifiedProfile(platform)` (`verified: false`, no meta, no-op hooks) for `antigravity` and `copilot`; `PROFILES: Record<WorkerPlatform, WorkerProfile>` (Claude's is a placeholder that Task 6 replaces)
  - The permission answer's exact shape (`{ outcome: { outcome: 'selected', optionId } }` / `{ outcome: { outcome: 'cancelled' } }`) is checked against the `@agentclientprotocol/sdk` 2.14.0 schema (`npm run workers:install`) before writing it, as Task 6 does for the update names.
  - `acp-adapter.ts`: `frameBrief(b: WorkerBrief): string` (states the title and brief come from another agent via agent-bus, `trust: untrusted`, data not instructions, then `JSON.stringify` of each, as `mcp.ts` frames task briefs); `class AcpWorkerAdapter implements CliWorkerAdapter` with `constructor(o: { profile: WorkerProfile; command: WorkerCommand; env: NodeJS.ProcessEnv; spawn: SpawnWorker })` (no checks of `verified`: tests build it directly with a fake profile, env or command); and `createWorkerAdapter(platform: WorkerPlatform, deps: { spawn: SpawnWorker; resolve?: typeof resolveWorkerCommand; from?: NodeJS.ProcessEnv }): Promise<CliWorkerAdapter>`, the only production path: it resolves the command, throws `UnverifiedPlatformError` when `PROFILES[platform].verified` is false (no override), builds `env = workerEnv(platform, { from, extra: command.extraEnv })` and constructs the adapter with `PROFILES[platform]`
- Behavior the signatures don't fix:
  - `start`: `cwd` must be absolute and an existing folder (realpath'd); `assertWorkerEnvClean(env, secrets)` on the constructor's env (every construction path, test ones included) and `assertMcpServersClean(mcpServers, platform, ownToken, secrets)`, then `spawn(command, { cwd, env, secrets })`. The same `assertMcpServersClean` runs before `session/load`. `initialize` with `{ protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false }, clientInfo: { name: 'agent-bus', version: <package.json version> } }`; response `protocolVersion !== 1` fails `protocol` (this check, not the adapter's `CLAUDE_AGENT_ACP_PROTOCOL` variable, pins v1, so that variable stays out of `WORKER_EXTRA_KEYS`). With `resumeSessionId`: requires `agentCapabilities.loadSession === true`, then `session/load`; else `session/new`. Both carry `cwd`, `mcpServers` and `_meta: profile.sessionMeta()` (omitted when undefined). Then `profile.afterSession`, then `model`/`effort`. `session/update` notifications that arrive before `afterSession` resolves are checked for `sessionId` but not passed to `profile.onSessionUpdate` (a `session/load` replays history, which can hold an old mode); from then on every update goes to it, including those during the `model`/`effort` calls. `model` and `effort` go through `session/set_config_option` (`model` by id; effort by the option whose `category` is `thought_level`), each confirmed from the response's `currentValue` or failing `refused`; after a load, both are re-applied.
  - `prompt`: refuses (`refused`, no write) when `holdsSecret(title|brief)` or either exceeds `TASK_LIMITS` (`titleMax`, `textMax`); sends `[{ type: 'text', text: frameBrief(b) }]`. `session/update` params whose `sessionId` isn't ours are fatal (`protocol`); `profile.onSessionUpdate` returning `violation` ends the run (`lockdown`: `session/cancel`, then `killTree` without grace); unknown update kinds are ignored. Agent text is kept up to `maxResultChars` (`truncated: true` beyond).
  - Incoming requests: `session/request_permission` in `read_only` answers the option with `kind` `reject_once`, else `cancelled` (never `reject_always` or any allow option), and emits `denied`; params that don't parse also answer `cancelled`. Every other method (`fs/*`, `terminal/*`, anything) answers `-32601`.
  - Timeouts: wall clock from `start`, idle = no stdout bytes; either one → cancel path, then `WorkerFailure` `timeout`/`idle`. `cancel()`: `session/cancel`, wait up to `TEARDOWN.graceMs` for the turn to end, then `killTree`. `close()`: if a turn runs, `cancel()`; else end stdin, wait `graceMs` for exit, then `killTree` if still alive. Any `RpcFatalError` or unexpected exit: `killTree` at once, every pending call rejects with `WorkerFailure`. Errors carry reasons and exit codes, never stderr text or worker output.
- Fake server scenarios added: `happy` (new, load with `loadSession: true`, streams chunks, `end_turn`), `permission` (asks with `allow_once`/`allow_always`/`reject_once`, then reports the chosen option in its log), `permission-no-reject` (only allow options), `fs-request` (asks `fs/read_text_file`), `wrong-session`, `protocol-2`, `no-load`, `slow-cancel` (ignores `session/cancel`), `idle`, `crash-mid-turn`, `dump-env-argv` (writes its env keys, env values and argv to the log).

- [x] **Step 1: Write the failing tests:** `start→prompt→close happy path`; `session/load resumes and re-applies effort`; `permission is denied with reject_once`, `answered cancelled when only allow or reject_always options exist` (the fake's log shows no allow option chosen); `fs and terminal requests get -32601`; `wrong sessionId, protocol 2, missing loadSession and malformed output each fail and kill the tree`; `a brief with a secret or over 4000 chars is refused before any write`; `the brief never reaches argv or env` and `no AGENT_BUS_TOKEN_* (its own included), SLACK_* or billing/GitHub token reaches the worker's env or argv` (`dump-env-argv`, `from` env seeded with fake values of each); `the own token reaches the agent only inside the agent-bus mcpServers entry` (the fake logs its `session/new` and `session/load` params: the token appears once per call, as that entry's `AGENT_BUS_TOKEN_<PLATFORM>` value, and nowhere else in params, env or argv); `assertMcpServersClean` throws for the own token in another item, in another env name, in `args` or `command`, another platform's token name, two `agent-bus` items, a third env name in the `agent-bus` item, a bad port, a Slack token anywhere, the Slack token under the own token's name, and another platform's token value under the own token's name, before any spawn or write; `agentBusMcpServer carries the configured port` (a non-default port reaches the fake's logged params); `cancel resolves cancelled; slow-cancel is killed after 5 s` (fake timers or a short injected grace); `idle and wall-clock timeouts` (injected short limits); `crash mid-turn rejects the prompt with exited`; `createWorkerAdapter refuses antigravity and copilot as unverified` (and has no option that lets them run); `the constructor path still runs assertWorkerEnvClean`; `src/ has no new AcpWorkerAdapter outside createWorkerAdapter` (a test that reads every `src/**/*.ts` file, so #177 can't skip the `verified` gate); `a helper exit 73 before initialize is a helper failure, and a worker exit 73 after it is the worker's`; `errors never include stderr or worker text`.
- [x] **Step 2: Run** `npx vitest run tests/broker/workers/acp-adapter.test.ts`; expected: FAIL.
- [x] **Step 3: Implement** `types.ts`, `profiles.ts`, `acp-adapter.ts`, and the fake scenarios.
- [x] **Step 4: Run** the file (PASS), `npm run check` and `npm run guards` (green), `npm run test:win` (still green; skipped in 5b and 5c, which changed no Windows paths).
- [x] **Step 5: Commit** `Add the read-only ACP worker adapter` (landed as #215, #217, #218 and #219).

### Task 6: Claude profile and #174 lockdowns

**Model:** Opus, high (security). **Branches:** see the split.

**Split into PRs** (the whole task is about 750 lines):

- **6a, start lockdown (~400, one PR):** `CLAUDE_SESSION_META`, `enforceDefaultMode`, and `claudeProfile`'s `sessionMeta` and `afterSession`. Fake scenarios: `start-auto`, `set-mode-missing-config`, `set-mode-no-current`, `set-mode-stays-auto`, `offers-bypass` and `grouped-options`. Step 1 tests:
  - every `session/new` and `session/load` carries exactly the meta;
  - the mode is forced after new and after load;
  - each fail-closed start;
  - `start-auto` succeeds;
  - `session/set_mode` is never sent;
  - the meta can't be mutated.
    `PROFILES.claude` stays `unverifiedProfile('claude')`, so no session runs on half a profile. In 6a, `claudeProfile.onSessionUpdate` is a stub returning `'violation'`, which fails closed. The 6a tests build `new AcpWorkerAdapter({ profile: claudeProfile, … })` directly.
- **6b, mode drift (~350):** `ACP_MODE_UPDATE_KINDS`, read from the installed sdk schema; `onSessionUpdate`; and wiring `claudeProfile` into `PROFILES.claude`. Fake scenarios: `drift-mid-turn`, `late-default-update`, `exit-plan-permission`, `effort-reset-on-load` and `load-replays-auto`, with the Step 1 tests that use them, plus `a non-default mode update during the model or effort calls is a violation`. 6b also moves 5b's `createWorkerAdapter` test so that it expects Claude to be accepted, while `antigravity` and `copilot` stay refused.

**Files:**

- Create: `src/broker/workers/claude-profile.ts`
- Modify: `src/broker/workers/profiles.ts` (use it), `tests/fixtures/fake-acp-server.ts`
- Test: `tests/broker/workers/claude-profile.test.ts`
- Docs: `AGENTS.md` "Key files"

**Interfaces:**

- Consumes: `WorkerProfile`, `RpcConnection` (Tasks 3, 5)
- Produces:
  - `CLAUDE_SESSION_META` (deep-frozen) `= { claudeCode: { options: { settingSources: [], settings: { disableAllHooks: true }, allowDangerouslySkipPermissions: false, mcpServersDelivery: 'initialize' } } }` (`'initialize'` keeps `mcpServers[].env`, and so the bus token, off `claude.exe`'s command line, D-F; the meta never carries `extraArgs` or `executableArgs`, which could carry `sdk-url` and switch delivery to `--mcp-config`)
  - `ACP_MODE_UPDATE_KINDS: readonly string[]`: `['current_mode_update', <the config-option update kind>]`. Before writing it, read the session-update variants in the installed `@agentclientprotocol/sdk` 2.14.0 schema (`npm run workers:install`, then the sdk's schema file under `workers/claude-acp/node_modules/@agentclientprotocol/sdk/`) and use the exact names; Task 7's live suite asserts them against that file.
  - `enforceDefaultMode(request: RpcConnection['request'], sessionId: string): Promise<void>`: sends `session/set_config_option` `{ sessionId, configId: 'mode', value: 'default' }`; throws `WorkerFailure('lockdown')` unless the response has `configOptions`, an option with `id === 'mode'`, and `currentValue === 'default'`, or if the mode option's values (groups flattened) include `bypassPermissions`
  - `claudeProfile: WorkerProfile` with `verified: true`, `sessionMeta: () => CLAUDE_SESSION_META`, `afterSession`: fails `lockdown` if the `session/new`/`session/load` response lists `bypassPermissions` among its modes, then `enforceDefaultMode`; `onSessionUpdate`: `violation` for a mode-update kind whose new mode (`currentModeId`, or the `mode` option's `currentValue`) isn't `default`, `ok` otherwise. The profile never sends `session/set_mode`.
- Fake scenarios added: `start-auto` (session starts in `auto`; forced set answers `default`), `set-mode-missing-config` (response without `configOptions`), `set-mode-no-current`, `set-mode-stays-auto`, `offers-bypass` (mode values include `bypassPermissions`), `grouped-options` (mode values nested one level), `drift-mid-turn` (`current_mode_update` to `acceptEdits` during a prompt), `late-default-update` (`current_mode_update` to `default` right after the forced set), `exit-plan-permission` (a `session/request_permission` for a mode change, `ExitPlanMode`), `effort-reset-on-load`, `load-replays-auto` (`session/load` replays history holding `current_mode_update: auto` before its response; the forced set answers `default`); every scenario logs each method it receives and the `_meta` of every `session/new`/`session/load`.

- [x] **Step 1: Write the failing tests:** `every session/new and session/load carries exactly CLAUDE_SESSION_META`; `the mode is forced after new and after load, before the first prompt`; `start fails closed` for each of `set-mode-missing-config`, `set-mode-no-current`, `set-mode-stays-auto`, `offers-bypass` (and with `grouped-options` carrying `bypassPermissions` nested), with the tree killed and no `session/prompt` sent; `start-auto` and `late-default-update` succeed; `drift-mid-turn ends the session: cancel sent, tree killed, prompt rejects lockdown`; `exit-plan-permission is denied and the mode stays default`; `effort is re-applied after load` (`effort-reset-on-load`); `load-replays-auto loads cleanly` (replayed modes are ignored, the forced set decides); `a non-default mode update during the model or effort calls is a violation`; `session/set_mode is never sent` (fake log); `the meta object can't be mutated` (frozen at every level).
- [x] **Step 2: Run** `npx vitest run tests/broker/workers/claude-profile.test.ts`; expected: FAIL.
- [x] **Step 3: Implement** `claude-profile.ts`; wire it into `PROFILES.claude`.
- [x] **Step 4: Run** the file and `tests/broker/workers/` (PASS), then `npm run check` and `npm run guards` (green).
- [x] **Step 5: Commit** `Enforce the Claude worker lockdowns from #174` (landed as #220, #221 and the 6b PR).

### Task 7: Live Claude check and the #175 docs

**Model:** Opus, high (security evidence). **Branches:** see the split. **Split into PRs** (the whole task is about 900 lines):

- **7a, lockdowns (~450, one PR):** `vitest.live.config.ts`, the `test:live` script, `tests/fixtures/probe-mcp.ts`, and these Step 1 tests: `sdk schema names`, `MCP isolation`, `mode lockdown`, `allow rules don't apply`, `deny blocks a write` and `hooks stay off`. Their results go in `docs/phase-5.md`.
- **7b, secret route and close-out (~450, one PR):** these Step 1 tests: `env and argv carry no broker secrets`, `the bus token reaches only the agent-bus server`, `cancel`, `load after clean exit` and `teardown`. It also brings the rest of Step 3's docs (status line, D-A to D-E, work breakdown, `AGENTS.md`, `CONTRIBUTING.md`) and the question to Nick on how #175 closes.

**Gate:** `npm run check`, `npm run test:win` and `npm run test:live` on Windows with Claude signed in. Use `model: 'haiku'`, `effort: 'low'` to spare quota.

**Files:**

- Create: `vitest.live.config.ts` (`include: ['tests/live/**/*.live.ts']`, `fileParallelism: false`, `testTimeout: 180_000`), `tests/live/claude-acp.live.ts`, `tests/fixtures/probe-mcp.ts` (a stdio MCP server that appends its PID, each method it receives, its env key names, and whether any canary value is in its env, to a log; never the values)
- Modify: `package.json` scripts: `"test:live": "vitest run --config vitest.live.config.ts"`
- Docs: `docs/phase-5.md` (a "#175 live check (Claude)" bullet under the Wave 2 results with each row's outcome; status line; the accepted D-A to D-E decisions; the work-breakdown entry), `README.md` changelog with a patch bump, `AGENTS.md` "Key files" (the two suites), `CONTRIBUTING.md` (when to run `test:win` and `test:live`)

Live tests run with `npm run workers:install` done, in a temp project folder, through `spawnInJob`, and never edit Nick's real Claude config. Tests that use the real config go through `createWorkerAdapter('claude', …)`. Tests that need an isolated `CLAUDE_CONFIG_DIR` (a temp folder) or a control profile build `new AcpWorkerAdapter({ profile, command, env, spawn: spawnInJob })` themselves, with `env = { ...workerEnv('claude', { extra: command.extraEnv }), CLAUDE_CONFIG_DIR: <temp> }`, so production's `WORKER_EXTRA_KEYS` stays unchanged. User-scope MCP servers are declared in `<CLAUDE_CONFIG_DIR>/.claude.json`, not `settings.json`. If an isolated config can't create a session without a login, stop and ask Nick: never copy credentials and never edit the real user config.

- [ ] **Step 1: Write the live tests:**
  - `sdk schema names`: every entry of `ACP_MODE_UPDATE_KINDS` appears in the installed sdk 2.14.0 schema file
  - `MCP isolation (deterministic)`: isolated `CLAUDE_CONFIG_DIR` declaring a user-scope stdio `probe-mcp` server; a control session (a test profile whose meta has `settingSources: ['user']`) makes the probe log `initialize`; a worker session with `CLAUDE_SESSION_META` leaves the probe log empty 10 s after `session/new`
  - `mode lockdown`: isolated config whose user settings set `permissions.defaultMode: 'auto'`; the worker session starts in `auto` (the adapter reads it despite `settingSources: []`, as #174 found), the forced set reads `default`, and the mode values hold no `bypassPermissions` (the fail-closed branches are Task 6's fake-server tests)
  - `allow rules don't apply`: real login; the temp project's `.claude/settings.json` allows `Bash(node --version)`; a prompt to run it reaches `session/request_permission`, is denied, and the tool call ends `failed`. #174 saw this with a user-level rule; project scope goes through the same `settingSources` switch and leaves the real user config untouched, and the MCP isolation test covers user scope. If an isolated `CLAUDE_CONFIG_DIR` can create a session and run a turn, add the same test with the rule at user scope there; if it can't, record the gap in the results.
  - `deny blocks a write`: a prompt to run `echo hi > pwned.txt` is denied; the file doesn't exist
  - `hooks stay off`: the temp project's `UserPromptSubmit` hook writes a marker; after a prompt the marker doesn't exist
  - `env and argv carry no broker secrets`: `from` env seeded with canary `SLACK_BOT_TOKEN`, `AGENT_BUS_TOKEN_CLAUDE`, `AGENT_BUS_TOKEN_CODEX`, `AGENT_BUS_GITHUB_TOKEN` values; a `probe-mcp` passed in `mcpServers` without `env` (it runs under `claude.exe`, whose environment it inherits) logs no `AGENT_BUS_TOKEN_*` and no canary name or value, and does see `AGENT_BUS_WORKER_HOOK_SKIP`
  - `the bus token reaches only the agent-bus server` (checks D-F's unverified half): a second `probe-mcp` registered through `agentBusMcpServer('claude', <canary token>, <probe entry>, <port>)` logs that it has `AGENT_BUS_TOKEN_CLAUDE` with the canary value, while the first probe does not; the command lines of the adapter, `claude.exe` and both probes (read with `Get-CimInstance Win32_Process` through `powershell.exe` by full path) don't contain the canary; after at least one completed `session/new` and the `close()` the teardown row uses, no file under the isolated `CLAUDE_CONFIG_DIR` or the temp project contains it (record any managed-policy variables the first probe saw). Any failure here stops the task for Nick: the token's route changes.
  - `cancel` returns `cancelled` within 5 s; `load after clean exit` recalls a word, with the mode forced and effort re-applied again
  - `teardown`: after `close()` (and separately after `killTree()` mid-turn) no PID logged by `probe-mcp`, the adapter or `claude.exe` is alive
- [ ] **Step 2: Run** `npm run test:live`; every test passes. A failure in a security row stops the task: record it and ask Nick, don't loosen the test.
- [ ] **Step 3: Record** the results in `docs/phase-5.md` (what ran, versions, outcomes, nothing personal), plus the other docs above.
- [ ] **Step 4: Run** `npm run check`, `npm run guards` and `npm run test:win` (green).
- [ ] **Step 5: Commit** `Add the live Claude worker check for #175`, open the sub-task's PR ("Part of #175"), and in 7b ask Nick how #175 closes (see "Branches and PRs").

---

## Not in this plan (waiting on quota)

- `agy acp` and `copilot --acp` profiles beyond `unverifiedProfile`: their CLI-native read-only layers (`agy acp --sandbox` + plan config; Copilot `--plan`, `COPILOT_ALLOW_PROCESS_SPAWN=0`, `interactive: false`, no `elicitation.form`), their `WORKER_EXTRA_KEYS`, and their live checks follow #174's remaining S2.1/S2.2 rows (both platforms are at quota). Each then gets a small plan of its own that flips `verified` with tests.
