# Phase 4: Remote Approvals Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a Claude Code or Codex `PermissionRequest` hook wait for my Approve/Deny button in Slack and hand the answer to the app, for lower-risk prompts only.

**Architecture:** The broker classifies each held permission prompt into a tier, records an approval beside the held DM, and posts the DM with buttons when the 60 s grace ends. The hook CLI, after `/hook`, polls a new `/approval` endpoint in rounds of at most 50 s until I click, the session moves on, or its deadline passes; it prints allow or deny only for an explicit Slack answer, and nothing otherwise. A click decides only while a hook is still polling.

**Tech Stack:** Node 24 with type stripping, TypeScript, `node:sqlite`, `@slack/bolt`, zod, Vitest.

**Spec:** [`docs/phase-4.md`](../phase-4.md) (decisions A1 to A11, "Approvable (A1)"), within [`docs/design.md`](../design.md) "Safety rules".

**Issues:** [#133](https://github.com/nickmagruder/agent-bus/issues/133) (Tasks 1–6, one PR), [#134](https://github.com/nickmagruder/agent-bus/issues/134) (Task 7, live check).

## Global Constraints

- Only erasable TypeScript; relative imports end in `.ts`; `src/shared/` never imports `src/broker/`.
- Bind `127.0.0.1` only; every new request path goes through the existing guard (Host, Origin, per-platform bearer).
- Hooks must never fail the agent: catch everything, exit 0, and on any problem print nothing.
- Never print allow except for outcome `approved` of the approval ID the same hook was given (A6). Never return `updatedInput` or `updatedPermissions` (A5).
- Only `SLACK_USER_ID` can decide; other clicks are dropped and audited without text.
- Remote approvals are off unless `AGENT_BUS_REMOTE_APPROVALS` lists the platform (`claude`, `codex`); `copilot` is rejected at startup (A4).
- Times: deadline `APPROVAL.graceMs` (60 s) + `APPROVAL_WAIT.afterGraceMs` (10 min); one `/approval` round ≤ `APPROVAL_WAIT.roundMs` (50 s); a hook counts as listening for `APPROVAL_WAIT.liveMs` (15 s) after a round ends; CLI deadline 690 s; app hook `timeout` 720 s (A3, A10).
- Every change to approval logic or request checks has tests for every path (AGENTS.md); no `.skip`, `.only` or lint suppressions.
- Public repo: no tokens, Slack IDs or local paths in tracked files.
- Commit messages: plain imperative, ≤ 72 chars, ending with the tool's co-author line.

## Review Focus

- **The hook stops polling** (app killed it, short app timeout, broker restart): a later click must not say "approved". Tests: Task 4 `a click with no hook listening closes as expired`; Task 3 `expires waiting approvals at start`; Task 5 `cli prints nothing when /approval connection fails`.
- **I answer in the app after the DM went out:** the next hook event or agent-bus call cancels the approval even with no held ping left. Tests: Task 3 `cancels after the DM was sent, by Stop` and `… by an MCP call`.
- **A crafted click:** Approve on a `deny_only` approval, or a click from another user, must not decide. Tests: Task 4 `refuses approve on deny_only`, `ignores clicks from another user`.
- **Windows path forms and links:** trailing dots, streams, 8.3 names, UNC, junctions out of the repo, a session outside any repo. Tests: Task 2 `isRepoEdit` and `classifyApproval` cases.
- **Shell commands that look safe:** chaining, redirection, Unicode punctuation, UNC arguments, abbreviated git options, a tail past the 300 chars the DM shows. Tests: Task 2 `isSafeCommand` and length cases.

---

### Task 1: Config flag, approvals table and test clock

**Files:**

- Modify: `src/shared/config.ts` (env schema, `BrokerConfig`)
- Modify: `src/broker/store.ts` (new migration appended to `MIGRATIONS`, approval methods)
- Modify: `src/broker/main.ts` (`BrokerDeps.now`, passed to `BusService`)
- Test: `tests/broker/shared.test.ts`, `tests/broker/store.test.ts`

**Interfaces:**

- Produces: `BrokerConfig.remoteApprovals?: readonly Platform[]` (`loadBrokerConfig` fills `[]`; optional so existing test configs still typecheck).
- Produces: `BrokerDeps.now?: () => Date`, passed as `BusService`'s `now` (tests drive time with it).
- Produces in `store.ts`:
  - `type ApprovalTier = 'approvable' | 'deny_only'`
  - `type ApprovalState = 'waiting' | 'approved' | 'denied' | 'cancelled' | 'expired'`
  - `interface ApprovalRecord { id: string; sessionId: string; platform: Platform; heldPingId: number; tier: ApprovalTier; state: ApprovalState; reason: string | null; postId: number | null; createdAt: string; deadlineAt: string; closedAt: string | null }`
  - `createApproval(a: { id: string; sessionId: string; platform: Platform; heldPingId: number; tier: ApprovalTier; deadlineAt: Date }): ApprovalRecord`
  - `getApproval(id: string): ApprovalRecord | undefined`
  - `approvalForPing(heldPingId: number): ApprovalRecord | undefined`
  - `waitingApprovals(sessionId?: string): ApprovalRecord[]` (all sessions when omitted)
  - `overdueApprovals(now: Date): ApprovalRecord[]`
  - `closeApproval(id: string, state: Exclude<ApprovalState, 'waiting'>, reason: string): boolean` (compare-and-swap on `state = 'waiting'`)
  - `setApprovalPost(id: string, postId: number): void`

- [x] **Step 1: Write the failing tests**

In `tests/broker/shared.test.ts`, `loadBrokerConfig`:

- `remote approvals default to none`: env without the var → `remoteApprovals` equals `[]`.
- `parses AGENT_BUS_REMOTE_APPROVALS`: `' claude, codex '` → `['claude', 'codex']`.
- `rejects copilot and unknown platforms`: `'copilot'` and `'claud'` each throw, message contains `AGENT_BUS_REMOTE_APPROVALS`.

In `tests/broker/store.test.ts`:

- `creates and reads an approval`: created record has `state: 'waiting'`, `reason: null`, `postId: null`; `getApproval` and `approvalForPing` return it.
- `closes an approval once`: first `closeApproval(id, 'approved', 'button')` → `true`, second `closeApproval(id, 'denied', 'button')` → `false`, state stays `approved`, `closedAt` set.
- `lists overdue and waiting approvals`: one past deadline, one not, one closed → `overdueApprovals(now)` has only the first; `waitingApprovals()` has the first two; `waitingApprovals(sessionId)` filters.
- `rejects an unknown tier or state`: raw `INSERT` with `tier = 'maybe'` throws (CHECK constraint).

- [x] **Step 2: Run them to verify they fail**

Run: `npx vitest run tests/broker/shared.test.ts tests/broker/store.test.ts`
Expected: FAIL (`remoteApprovals` undefined, `createApproval` is not a function).

- [x] **Step 3: Implement**

Config: `AGENT_BUS_REMOTE_APPROVALS` as a comma list like `leaseRepoList`, each entry in `['claude', 'codex']`. Migration: table `approvals` with the record's columns (`id TEXT PRIMARY KEY`, `held_ping_id INTEGER NOT NULL REFERENCES held_pings (id)`, `post_id INTEGER REFERENCES outbox (id)`, CHECKs on `tier` and `state`), indexes `(session_id, state)` and `(state, deadline_at)`, commented `// vN: Phase 4 approvals waiting for a Slack answer.` `startBroker` passes `deps.now` (default `() => new Date()`) as `BusService`'s third argument.

- [x] **Step 4: Run them to verify they pass**

Run: `npx vitest run tests/broker/shared.test.ts tests/broker/store.test.ts tests/broker/held-pings.test.ts`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/shared/config.ts src/broker/store.ts src/broker/main.ts tests/broker/shared.test.ts tests/broker/store.test.ts
git commit -m "Add the remote approvals flag and approvals table"
```

### Task 2: Approval tiers and the repo root

**Files:**

- Create: `src/broker/approval-tier.ts`
- Modify: `src/shared/hook-protocol.ts` (`repoRoot` field), `src/broker/service.ts` (`HookInput.repoRoot`), `src/cli/hook-extract.ts` (`RepoInfo.root`, send `repoRoot`)
- Test: `tests/broker/approval-tier.test.ts`, `tests/cli/hook-extract.test.ts`

**Interfaces:**

- Consumes: `HookInput` from `src/broker/service.ts`; `ApprovalTier` from Task 1.
- Produces:
  - `hookRequestSchema.repoRoot` (optional, max `HOOK_LIMITS.path`) and `HookInput.repoRoot?: string | undefined`
  - `RepoInfo.root: string`: the folder holding `.git` (in a linked worktree, the worktree's own folder, not the main repo's)
  - `classifyApproval(platform: Platform, input: HookInput): ApprovalTier`
  - `isRepoEdit(filePath: string, repoRoot: string, realpath?: (p: string) => string): boolean` (`realpath` defaults to resolving the longest existing prefix with `fs.realpathSync.native`; tests inject one)
  - `isSafeCommand(command: string): boolean`
  - `EDIT_TOOLS: Record<Platform, ReadonlySet<string>>`, `SHELL_TOOLS: Record<Platform, ReadonlySet<string>>` (Codex empty until Task 7; Copilot always empty)
  - `SAFE_COMMANDS: readonly { words: readonly string[]; moreWords: boolean }[]`
  - `OWN_APPROVABLE_TOOLS: Record<Platform, ReadonlySet<string>>` (full names: Claude `mcp__agent-bus__<name>`, Codex `mcp__agent_bus__<name>`; Copilot empty)
  - `SHOWN_CHARS = 300` (what the DM shows; equals `SNIPPET_CHARS` in `service.ts`, which imports it from here)

The lists are exactly those in the spec's "Approvable (A1)" section.

- [x] **Step 1: Write the failing tests**

`isSafeCommand` (use `it.each`):

- true: `git status`, `git status --short`, `git diff HEAD~1 -- src`, `git log --oneline -5`, `git branch --show-current`, `npm test`, `npm run check`, `npx vitest run`, `gh pr view 12 --json title`, `ls -la src`, `pwd`, and `git status` with leading and trailing spaces (trimmed).
- false: `git status; rm -rf .`, `git log | tee x`, `npm test && curl x`, `git diff > out.txt`, `` git log `whoami` ``, `git log $(whoami)`, `git log --output=x`, `git log --out=x`, `git diff --ext-diff`, `git diff --ext`, `git branch -D main`, `git branch`, `npm test --watch`, `npm run build`, `npx vitest run --config x.ts`, `npx vitest run tests`, `git push`, `gh pr merge 1`, `gh pr view 1\nrm x`, `ls 'a b'`, `ls //host/share`, `ls \\host\share`, `git log —output=x` (em dash), `git log ‘x’` (curly quotes), `git status\u00a0-s` (no-break space), `pwd extra`, `Git Status` (case-sensitive), `''`.

`isRepoEdit` (inject `realpath` as identity unless stated):

- true: (`/repo/src/a.ts`, `/repo`), (`C:\repo\src\a.ts`, `C:\repo`), (`c:/Repo/src/a.ts`, `C:\repo`) (Windows compares case-insensitively).
- false, escapes: (`/repo/../etc/x`, `/repo`), (`C:\repo\..\other\a.ts`, `C:\repo`), (`/repo`, `/repo`), (`/repoX/a.ts`, `/repo`), (`src/a.ts`, `/repo`); and (`C:\repo\link\a.ts`, `C:\repo`) with `realpath` mapping `C:\repo\link` to `C:\other`.
- false, Windows forms: `C:\repo\.git.\config`, `C:\repo\.github \workflows\ci.yml`, `C:\repo\.npmrc.`, `C:\repo\.npmrc::$DATA`, `C:\repo\GITHUB~1\workflows\ci.yml`, `C:\repo\GIT~1\config`, `\\host\share\repo\a.ts` (with root `\\host\share\repo`).
- false, excluded: `.git/config`, `.GIT\config`, `.github/workflows/ci.yml`, `.claude/settings.json`, `.codex/hooks.json`, `.husky/pre-commit`, `.vscode/tasks.json`, `node_modules/.bin/vitest`, `.env.local`, `.npmrc`, `certs/a.pem`, `id.key`, `package.json`, `sub/package.json`, `package-lock.json`, `yarn.lock`, `pnpm-lock.yaml`, `vitest.config.ts`, `eslint.config.js`, `tsconfig.build.json`, `.mcp.json`, `CLAUDE.md`, `docs/AGENTS.md`, `.gitattributes` (each under `/repo`).

`classifyApproval`:

- `claude` `Edit` with `toolSummary: '/repo/src/a.ts'`, `repoRoot: '/repo'` → `approvable`; same with only `cwd: '/repo'` and no `repoRoot` → `deny_only`.
- `claude` `Bash` `git status` → `approvable`; `PowerShell` `npm test` → `approvable`; `Bash` `git push` → `deny_only`.
- `claude` `Bash` `git log` followed by a space and 400 chars of `a` → `deny_only` (over `SHOWN_CHARS`); a summary ending with `…` → `deny_only`; a `repoRoot` ending with `…` → `deny_only` for an edit.
- `claude` `NotebookEdit` → `deny_only` (its path isn't in the summary).
- `codex` any tool → `deny_only` while `SHELL_TOOLS.codex` and `EDIT_TOOLS.codex` are empty.
- `copilot` anything → `deny_only`.
- own tools: `claude` `mcp__agent-bus__ask_human` and `codex` `mcp__agent_bus__check_inbox` → `approvable`; `claude` `mcp__agent_bus__check_inbox` (another server's name) → `deny_only`; `claude` `MCP__AGENT-BUS__ask_human` → `deny_only`; `claude` `mcp__agent-bus__create_task`, `codex` `mcp__agent_bus__send_message`, `claude` `mcp__agent-bus__claim_lease` → `deny_only`.
- `WebFetch`, `mcp__github__create_issue`, no `toolName` → `deny_only`.

In `tests/cli/hook-extract.test.ts`:

- `sends the repo root`: a temp repo with `.git/HEAD` and payload `cwd` in a subfolder → request `repoRoot` is the temp repo folder.
- `sends the worktree folder as the root`: a `.git` file pointing into `<main>/.git/worktrees/x` → `repoRoot` is the worktree folder, `project` still the main repo's name.
- `no repo, no repoRoot`: `cwd` outside any repo → no `repoRoot` key.

- [x] **Step 2: Run them to verify they fail**

Run: `npx vitest run tests/broker/approval-tier.test.ts tests/cli/hook-extract.test.ts`
Expected: FAIL (module not found; `repoRoot` missing).

- [x] **Step 3: Implement**

`isSafeCommand`: trim; reject if empty, longer than `SHOWN_CHARS`, or not matching `/^[\x20-\x7E\t]+$/`; reject if matching ``/[;|&$()<>`{}'"]/``; split on runs of spaces and tabs; reject any word starting with `//`, `\\`, `--ext`, `--out` or `--exec`; find a `SAFE_COMMANDS` entry whose `words` equal the first words, with extra words only when `moreWords`.

`isRepoEdit`: pick `path.win32` when `repoRoot` matches `/^[A-Za-z]:[\\/]/`, else `path.posix` (CI runs on Linux, the broker on Windows). Reject first, on the raw string: a `:` after the drive prefix, a start of `\\` or `//`, any segment ending in `.` or space (other than `.` and `..` themselves, which `relative` handles), any segment matching `/~\d/`. Then require an absolute `filePath`; `relative(root, filePath)` must be non-empty, not start with `..`, not absolute; compare lowercased under `win32`. Check segments and the file name against the spec's lists, case-insensitively (`*.config.*` as `/\.config\./i`, `tsconfig*.json` as `/^tsconfig.*\.json$/i`, `.env*` as `/^\.env/i`). Finally run the containment check again on `realpath(filePath)` against `realpath(repoRoot)`.

`classifyApproval`: the tool is `input.toolName` (approvals open only on `PermissionRequest`, which carries it); no name → `deny_only`. A summary that is clipped (length ≥ `HOOK_LIMITS.text - 1`, or ends with `…`) or longer than `SHOWN_CHARS` makes any edit or shell prompt `deny_only`. Edits use `input.repoRoot` only; no root → `deny_only`. Own tools: exact `Set.has` on `OWN_APPROVABLE_TOOLS[platform]`, never the message text.

`findRepo`: return `root` as `dir` in both branches.

- [x] **Step 4: Run them to verify they pass**

Run: `npx vitest run tests/broker/approval-tier.test.ts tests/cli`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/broker/approval-tier.ts src/shared/hook-protocol.ts src/broker/service.ts src/cli/hook-extract.ts tests/broker/approval-tier.test.ts tests/cli/hook-extract.test.ts
git commit -m "Classify permission prompts into approval tiers"
```

### Task 3: Approvals core and service wiring

**Files:**

- Create: `src/broker/approvals.ts`
- Modify: `src/shared/hook-protocol.ts` (`APPROVAL_OUTCOMES`, `ApprovalOutcome`)
- Modify: `src/broker/service.ts` (`HookResult.approvalId`, `holdPermission`, `cancelHeldPings`, `useApprovals` setter like `useLeases`)
- Modify: `src/broker/main.ts` (construct, attach, start/stop the tick, expire at start, `Broker.approvals`)
- Test: `tests/broker/approvals.test.ts`

**Interfaces:**

- Consumes: Task 1 store methods, `remoteApprovals`, `BrokerDeps.now`; Task 2 `classifyApproval`; `APPROVAL` from `service.ts`; `MessageEditor` from `questions.ts`.
- Produces in `src/shared/hook-protocol.ts`: `APPROVAL_OUTCOMES = ['approved', 'denied', 'cancelled', 'expired', 'unknown', 'waiting'] as const` and `type ApprovalOutcome = (typeof APPROVAL_OUTCOMES)[number]` (`waiting` = "this round ended, ask again").
- Produces in `approvals.ts`:
  - `APPROVAL_WAIT = { afterGraceMs: 10 * 60_000, roundMs: 50_000, liveMs: 15_000, tickMs: 10_000 } as const`
  - `newApprovalId(): string` → `ap-` + 12 lowercase hex chars (`crypto.randomBytes`)
  - `class Approvals` with `constructor(options: { store: Store; clock: () => Date; enabled: ReadonlySet<Platform>; queue: { kick(): void }; humanUserId: string; editor?: MessageEditor })` (Task 4 uses `queue`, `humanUserId` and `editor`)
    - `open(session: SessionRecord, input: HookInput, heldPingId: number): ApprovalRecord | undefined` (undefined when the platform isn't enabled; closes the session's other waiting approvals as `cancelled`/`superseded` first, A8)
    - `wait(id: string, platform: Platform, signal: AbortSignal): Promise<ApprovalOutcome>`: `unknown` for a missing ID or another platform's; the closed state at once when closed; otherwise holds up to `roundMs` and answers the closed state or `waiting`; an aborted `signal` ends the round as `waiting` without closing anything
    - `isListening(id: string): boolean`: a `wait` is open for it, or one ended under `liveMs` ago
    - `close(id: string, state: Exclude<ApprovalState, 'waiting'>, reason: string): boolean` (audits `approval.<state>`, schedules a wake)
    - `cancelForSession(sessionId: string, reason: string): void`
    - `tick(): void` (expires overdue, reason `deadline`)
    - `expireWaitingAtStart(): void` (reason `broker_restart`)
    - `start(tickMs?: number): void`, `stop(): void`
- Produces in `service.ts`: `HookResult.approvalId?: string`, set only for a `PermissionRequest` that opened an approval; `useApprovals(approvals: Approvals): void`.
- Produces in `main.ts`: `Broker.approvals: Approvals`.

Wakes: `close` never resolves waiters directly. It schedules `queueMicrotask(() => recheck(id))`, and a woken waiter re-reads `getApproval(id)`; if still `waiting` (the transaction rolled back), it keeps waiting. So a rollback can't leave a waiter with an outcome the database doesn't have.

- [x] **Step 1: Write the failing tests**

Use `startBroker` as in `tests/broker/held-pings.test.ts`, with `remoteApprovals: ['claude']` and `deps.now` reading a mutable test time; reach the core through `broker.approvals`.

- `opens an approval for a held prompt when the platform is enabled`: `hook('claude', PermissionRequest Bash 'git status')` → `action: 'held'`, `approvalId` matches `/^ap-[0-9a-f]{12}$/`, stored tier `approvable`.
- `opens no approval when the platform is not enabled`: same with `remoteApprovals: []`, and with platform `codex` → no `approvalId`.
- `opens no approval for read-only prompts`: `Read` → `action: 'read_only'`, no `approvalId`.
- `Claude's Notification joins the held prompt without a second approval`: PermissionRequest then `Notification` `permission_prompt` → one waiting approval.
- `a Notification alone opens no approval`: only `Notification` `permission_prompt` → held ping, no approval.
- `a new prompt supersedes the waiting approval`: second PermissionRequest → first `cancelled`, reason `superseded`; an open `wait` on the first answers `cancelled`.
- `cancels on the session's next hook event, during the grace`: `Stop` → `cancelled`, reason `Stop`.
- `cancels after the DM was sent, by Stop`: advance 61 s, `service.flushHeldPings()` (the held ping closes `sent`), then `Stop` → `cancelled`.
- `cancels after the DM was sent, by an MCP call`: same, then an agent-bus MCP call from the session (as `held-pings` tests make one) → `cancelled`, reason `mcp`.
- `expires at the deadline`: advance past 60 s + 10 min, `tick()` → `expired`, reason `deadline`.
- `expires waiting approvals at start`: stop the broker with one waiting, start again on the same data dir → `expired`, reason `broker_restart`.
- `wait answers unknown for a missing or foreign ID`: random ID → `unknown`; a `claude` approval waited by `codex` → `unknown`.
- `wait answers at once when already closed`: `close(id, 'denied', 'button')` then `wait` → `denied`.
- `a round ends as waiting`: with fake timers, `wait` and advance `roundMs` → `waiting`; state still `waiting`.
- `an aborted wait leaves the approval waiting`: abort the signal → `waiting`; stored state still `waiting`.
- `isListening follows rounds`: true during `wait`; true 10 s after it ends; false 16 s after.
- `a rolled-back close wakes no one with an outcome`: inside `store.transaction`, `close(id, 'approved', 'x')` then throw → open `wait` keeps waiting; stored state `waiting`.
- `close runs once`: two `close` calls → second returns `false`; one `approval.approved` event in the audit log.

- [x] **Step 2: Run them to verify they fail**

Run: `npx vitest run tests/broker/approvals.test.ts`
Expected: FAIL (module not found).

- [x] **Step 3: Implement `Approvals` in `src/broker/approvals.ts` and wire it**

Waiters: `Map<string, Set<() => void>>` of recheck callbacks plus `Map<string, number>` of last round end times for `isListening`. `holdPermission` calls `approvals?.open(session, input, ping.id)` inside its transaction, for a new held ping from a `PermissionRequest` only, and returns the ID through `HookResult`. `cancelHeldPings` calls `approvals?.cancelForSession(session.id, reason)` even when no held pings are left (A11), in the same transaction as closing them when there are. `main.ts` builds `Approvals` with `enabled: new Set(config.remoteApprovals ?? [])`, the post queue, `config.slack.userId` and the Slack editor `Questions` uses; calls `expireWaitingAtStart()` right after the HTTP server binds its port (so a second broker failing with `EADDRINUSE` expires nothing; review of #151), `start(deps.tickMs)` with the other ticks, `stop()` in shutdown.

- [x] **Step 4: Run the new tests and the existing hook tests**

Run: `npx vitest run tests/broker/approvals.test.ts tests/broker/held-pings.test.ts tests/broker/hooks.test.ts`
Expected: PASS (existing tests unchanged).

- [x] **Step 5: Commit**

```bash
git add src/shared/hook-protocol.ts src/broker/approvals.ts src/broker/service.ts src/broker/main.ts tests/broker/approvals.test.ts
git commit -m "Track approvals for held permission prompts"
```

### Task 4: Approval DMs and buttons in Slack

Built in two PRs: the DM, its caps and its edits first (4a), then the clicks (4b: `decideByButton`, `APPROVAL_REPLIES`, `toApprovalClick`, `registerApprovalActions`). As built, `approvalMessage` also takes the session (for the DM's header) and `post` takes the approval record; the click handler checks `deadlineAt` itself, since the tick can lag by up to 10 s (review of #150). `decideByButton` refuses another user's click before looking the approval up (as the task buttons do), so a stranger learns nothing about an ID; the plan's order otherwise stands. Done in #153 and the clicks PR.

**Files:**

- Modify: `src/broker/approvals.ts` (message, post, button decision, DM edits)
- Modify: `src/broker/service.ts` (`flushHeldPings` posts approval DMs through `Approvals`; public `approvalDmAllowed`)
- Modify: `src/broker/slack/inbound.ts` (`registerApprovalActions`, `toApprovalClick`)
- Modify: `src/broker/main.ts` (register the action handler)
- Test: `tests/broker/approval-slack.test.ts`

**Interfaces:**

- Consumes: Task 3 `Approvals` (its `queue`, `humanUserId`, `editor`, `isListening`), `ApprovalRecord`.
- Produces in `service.ts`: `approvalDmAllowed(session: SessionRecord): boolean`: false exactly where `checkCaps(session, 'urgent', 'approval')` would throw `rate_limited` (the denial is audited the same way), true otherwise; never throws.
- Produces in `approvals.ts`:
  - `APPROVAL_ACTION = /^agentbus_approval_(approve|deny)$/` (block ID = approval ID)
  - `approvalMessage(approval: ApprovalRecord, pingText: string): { text: string; blocks: unknown[] }`: waiting → section with `pingText` (its last line replaced by "Answer here or in the app.", or for `deny_only` "Approve in the app; you can deny here."), then an actions block with Approve (`style: 'primary'`, `approvable` only) and Deny (`style: 'danger'`); closed → section plus a context line and no actions: `Approved from Slack`, `Denied from Slack`, `Answered in the app` (cancelled, reason not `superseded`/`rate_limited`), `Replaced by a newer prompt` (superseded), `Expired: answer in the app` (expired, reason `deadline`/`broker_restart`), `The app stopped waiting: answer in the app` (expired, reason `no_hook`).
  - `Approvals.post(ping: HeldPingRecord, session: SessionRecord, allowed: boolean): 'sent' | 'rate_limited'`: when `allowed`, enqueues the DM with blocks (`store.enqueue`, `DM_TARGET`, `postStyle` as in `questions.ts`), `setApprovalPost`, appends the `notify` event `hookPing` writes (`hook: 'permission'`, `urgency: 'urgent'`) so caps count it, and kicks the queue. Not throttled (A8 bounds it). When not `allowed`, closes the approval `cancelled`/`rate_limited` and returns `rate_limited`.
  - `Approvals.decideByButton(id: string, choice: 'approve' | 'deny', userId: string): 'approved' | 'denied' | 'not_you' | 'closed' | 'not_approvable' | 'no_hook' | 'unknown'`: order of checks: unknown ID, `userId !== humanUserId` (audit `approval.refused`, no text), not `waiting`, `approve` on `deny_only`, `!isListening(id)` (close `expired`/`no_hook`), then decide.
  - `APPROVAL_REPLIES: Partial<Record<ReturnType<Approvals['decideByButton']>, string>>`: `closed` → "Too late: this prompt was already answered or expired.", `not_approvable` → "This one can only be approved in the app.", `no_hook` → "The app stopped waiting: answer in the app.", `unknown` → "This approval no longer exists."
  - DM edits run from the recheck after commit: `updateQueuedPost` while queued, else `editor.update` with the post's channel and ts (as `questions.ts` does).
  - `toApprovalClick(body: unknown, action: unknown): { approvalId: string; choice: 'approve' | 'deny'; userId: string } | undefined`
  - `registerApprovalActions(app: App, approvals: Approvals, log: Logger): void`

- [x] **Step 1: Write the failing tests**

Same broker setup as Task 3. "With a hook listening" means a `broker.approvals.wait(id, 'claude', signal)` is open.

- `posts the approval DM with both buttons after the grace`: approvable prompt, advance 61 s, `flushHeldPings()` → FakeSlack DM has `agentbus_approval_approve` and `agentbus_approval_deny`, block ID = approval ID, held ping closed `sent`.
- `deny_only DM has Deny only`: `git push` → only `agentbus_approval_deny`; text contains "Approve in the app".
- `an approval DM is not throttled`: two prompts in one session 90 s apart (the first's DM sent, the second supersedes it) → both DMs posted; the first edited "Replaced by a newer prompt".
- `an approval DM counts toward the cap and stops at it`: with the session at `LIMITS.urgentPerSession` urgent notifies this hour → no DM, approval `cancelled`, reason `rate_limited`; one more `notify` event recorded per posted approval DM otherwise.
- `held pings without an approval post as before`: `remoteApprovals: []` → plain DM, no actions block.
- `approve decides while a hook listens and edits the DM`: → `approved`; the open `wait` answers `approved`; DM updated with "Approved from Slack" and no actions.
- `deny decides`: → `denied`; edit says "Denied from Slack".
- `a click with no hook listening closes as expired`: no `wait` open for 16 s → `no_hook`; state `expired`, reason `no_hook`; edit says "The app stopped waiting"; no `approval.approved` event.
- `refuses approve on deny_only`: → `not_approvable`; state stays `waiting`.
- `ignores clicks from another user`: `'U999OTHER'` → `not_you`; state `waiting`; audit event `approval.refused` without text.
- `click on a cancelled approval answers too late`: cancel via `Stop` after the DM went out, then click → `closed`; DM already edited "Answered in the app".
- `edits the DM on expiry`: `tick()` past the deadline → edit "Expired: answer in the app".
- `toApprovalClick parses only approval buttons`: valid payload → parsed; `action_id` `agentbus_answer_1`, missing block ID, non-button → `undefined`.

- [x] **Step 2: Run them to verify they fail**

Run: `npx vitest run tests/broker/approval-slack.test.ts`
Expected: FAIL.

- [x] **Step 3: Implement**

`flushHeldPings` checks `store.approvalForPing(ping.id)`; when one is `waiting`, it calls `approvals.post(ping, session, this.approvalDmAllowed(session))` instead of `hookPing`, inside the same transaction that closes the held ping. The handler acks first, answers with an ephemeral reply from `APPROVAL_REPLIES` when there is one, and logs errors like `registerLeaseActions`.

- [x] **Step 4: Run them to verify they pass**

Run: `npx vitest run tests/broker/approval-slack.test.ts tests/broker/approvals.test.ts tests/broker/held-pings.test.ts`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/broker/approvals.ts src/broker/service.ts src/broker/slack/inbound.ts src/broker/main.ts tests/broker/approval-slack.test.ts
git commit -m "Post approval DMs with Approve and Deny buttons"
```

### Task 5: `/approval` endpoint and the hook CLI

As built, `/approval` also takes the hook's `appSessionId`, and `Approvals.waitForHook` answers `unknown` unless the approval belongs to that app session, so one session can't keep another's approval listening with the platform's shared token (review of #150). The endpoint tests live in `tests/broker/approval-http.test.ts` (with an end-to-end run of the hook CLI against the broker) rather than `http.test.ts`, whose broker has remote approvals off; the no-approvals case is in `tests/broker/hook-delivery.test.ts`. The rule lines in `AGENTS.md`, `CONTRIBUTING.md`, `docs/design.md`, the README security model and the reviewers' instructions moved here from Task 6, since this PR is where hooks start deciding. Done in the wait PR.

**Files:**

- Modify: `src/shared/hook-protocol.ts`
- Modify: `src/broker/http.ts` (`HttpOptions.approvals`, the route)
- Modify: `src/broker/main.ts` (pass `approvals` to `startHttpServer`)
- Modify: `src/cli/hook.ts`, `src/cli/hook-extract.ts`
- Test: `tests/broker/http.test.ts`, `tests/cli/hook.test.ts`, `tests/cli/hook-extract.test.ts`

**Interfaces:**

- Consumes: Task 3 `Approvals.wait`, `APPROVAL_OUTCOMES`, `ApprovalOutcome`, `HookResult.approvalId`.
- Produces:
  - `approvalRequestSchema = z.strictObject({ approvalId: z.string().regex(/^ap-[0-9a-f]{12}$/) })`
  - `interface ApprovalResponse { outcome: ApprovalOutcome }`
  - `HookResponse.approvalId?: string`
  - `HttpOptions.approvals?: Approvals` (absent → every `/approval` answers `unknown`)
  - In `hook.ts`: `APPROVAL_CLI = { deadlineMs: 690_000, roundTimeoutMs: 60_000 } as const`
  - `renderPermissionDecision(platform: Platform, outcome: ApprovalOutcome | undefined): string` in `hook-extract.ts`

- [x] **Step 1: Write the failing tests**

`tests/broker/http.test.ts`:

- `answers /approval when decided`: open an approval, POST `/approval` with the `claude` token, decide by button while it's open → `200 {"outcome":"approved"}`.
- `/approval ends a round as waiting`: with fake timers advanced past `APPROVAL_WAIT.roundMs` → `{"outcome":"waiting"}`.
- `/approval rejects bad bodies`: `{}`, `{"approvalId":"x"}`, an extra field → 400.
- `/approval answers unknown for another platform's approval`: `codex` token → `{"outcome":"unknown"}`.
- `/approval without approvals configured answers unknown`.
- `/approval needs the guard`: no token → 401; GET → 405.
- `a dropped connection ends the round`: abort the client request → the approval stays `waiting`; `isListening` turns false after `liveMs`.

`tests/cli/hook-extract.test.ts`, `renderPermissionDecision`:

- `claude`/`codex` `approved` → exactly `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"allow"}}}`.
- `denied` → `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":"Denied from Slack."}}}`.
- `cancelled`, `expired`, `unknown`, `waiting`, `undefined` → `''`; `copilot` with `approved` → `''`.

`tests/cli/hook.test.ts` (fake `fetch`, fake clock for the deadline):

- `waits on /approval after a held PermissionRequest`: `/hook` returns `{action:'held', approvalId}`, then `/approval` returns `waiting` twice and `approved` → stdout is the allow JSON; four fetch calls; each `/approval` body is `{"approvalId":…}` with the same bearer.
- `stops asking at the deadline`: `/approval` always `waiting`, clock advances 60 s per call → stops once 690 s have passed, stdout `''`.
- `does not wait without an approvalId`: one fetch call, stdout `''`.
- `does not wait for other events`: `Stop` with a (bogus) `approvalId` → one call.
- `cli prints nothing when /approval connection fails`: second fetch rejects → stdout `''`, a `note`, no throw.
- `cli prints nothing on a non-200 or malformed /approval`: 500, and `{"outcome":"maybe"}` → `''`, no further rounds.
- `each round has its own timeout`: every `/approval` call's `signal` comes from `AbortSignal.timeout(APPROVAL_CLI.roundTimeoutMs)` (spy on `AbortSignal.timeout`).

- [x] **Step 2: Run them to verify they fail**

Run: `npx vitest run tests/broker/http.test.ts tests/cli`
Expected: FAIL.

- [x] **Step 3: Implement**

`http.ts`: accept `/approval` beside `/mcp` and `/hook` (POST only, same guard and body reader), validate, call `approvals.wait(id, verdict.platform, controller.signal)` with the controller aborted on `res` `close` when `!res.writableFinished` (as the `/hook` delivery settle does; never `req` `close`, which can fire once the body is read), answer JSON. `hook.ts`: only for `request.event === 'PermissionRequest'` and a string `approvalId`; loop while `waiting` and under `deadlineMs` from the first `/approval` call; any outcome not in `APPROVAL_OUTCOMES`, a non-200 or a thrown fetch ends the loop with `undefined`.

- [x] **Step 4: Run them to verify they pass**

Run: `npx vitest run tests/broker/http.test.ts tests/cli`
Expected: PASS.

- [x] **Step 5: Commit**

```bash
git add src/shared/hook-protocol.ts src/broker/http.ts src/broker/main.ts src/cli/hook.ts src/cli/hook-extract.ts tests/broker/http.test.ts tests/cli
git commit -m "Let the PermissionRequest hook wait for a Slack answer"
```

### Task 6: Docs, version and full check

As built, the rule lines moved to Task 5 (#159), and `docs/phase-4.md` gained a "Build notes" section. Done in the docs PR.

**Files:**

- Modify: `README.md`: Hooks table `PermissionRequest` row; Security model; setup: `AGENT_BUS_REMOTE_APPROVALS`, and `"timeout": 720` on `PermissionRequest` in the Claude and Codex config samples, with a line that the flag does nothing useful without that timeout (the app kills the hook first); changelog entry `0.29.0`
- Modify: `package.json`, `package-lock.json` (version `0.29.0`)
- Modify: `docs/design.md` (status line, Phase 4 row → "In progress", "Hooks don't decide" rule → Phase 4's rule with A6), `docs/phase-4.md` (build notes section), `AGENTS.md` (key files: `approval-tier.ts`, `approvals.ts`, `docs/phase-4.md`; Working rules "Hooks never return allow/deny" → the Phase 4 exception), `CONTRIBUTING.md` if it lists the hook rules, `SECURITY.md` scope if it names approvals

- [x] **Step 1: Update the docs and version as listed**

- [x] **Step 2: Run the full check**

Run: `npm run check`
Expected: exits 0 (typecheck, lint, knip, markdownlint, Prettier, tests).

- [x] **Step 3: Run the change guards**

Run: `npm run guards`
Expected: exits 0.

- [x] **Step 4: Commit**

```bash
git add README.md package.json package-lock.json docs AGENTS.md CONTRIBUTING.md SECURITY.md
git commit -m "Document remote approvals (0.29.0)"
```

### Task 7: Live check (with Nick)

Needs me at the keyboard and phone; an agent prepares and records, it doesn't click. Set the 720 s hook timeout first, then `AGENT_BUS_REMOTE_APPROVALS=claude` (later `claude,codex`), and restart the broker with `scripts/install-task.ps1 -Restart`.

**Files:**

- Modify: `docs/phase-4.md` (Live check results table and findings)
- Modify: `src/broker/approval-tier.ts`, `tests/broker/approval-tier.test.ts` (Codex tools, only if Step 4 allows)

- [x] **Step 1: Claude Code**: ask for `git status` without an allow rule. Approve in Slack at about 2 min → runs, DM edited. Approve at about 7 min (past Node's 300 s) → runs. Deny → the agent sees "Denied from Slack." Answer in the app at 90 s → DM edited "Answered in the app" on the next event; a later click says too late. Deny in the app, then press Approve in Slack before the session's next event → the tool doesn't run. While one hook waits, a second tool call from a parallel subagent still prompts. `git push --dry-run` → Deny only.
- [x] **Step 2: Codex** (#167, run 2026-12-23: no in-app prompt while the hook waits, so `codex` stays out of the flag; results, and the runs not done on Codex, in `docs/phase-4.md`): the same runs. Record whether the in-app prompt shows while the hook waits; if not, leave `codex` out of `AGENT_BUS_REMOTE_APPROVALS` and record that.
- [x] **Step 3: Restart mid-wait**: restart the broker during a wait → the app prompt still answers; the DM is edited "Expired"; a click says too late.
- [x] **Step 4: Codex tools** (#167, recorded 2026-12-23: `Bash` and `apply_patch`, neither added to the allowlist; the raw payload wasn't captured, so the input field comes from OpenAI's hook docs): from the broker's `hook` events and the raw hook payload (read locally, never committed), record each Codex shell and edit tool's name and the input field its summary comes from. Add a tool to `SHELL_TOOLS.codex` only if the summary is the whole command as one string, and to `EDIT_TOOLS.codex` only if it is the one file the call writes (not a multi-file patch). Add a test per tool added and one asserting any other Codex tool stays `deny_only`; run `npx vitest run tests/broker/approval-tier.test.ts` (PASS).
- [x] **Step 5: Record results and commit**

```bash
git add docs/phase-4.md src/broker/approval-tier.ts tests/broker/approval-tier.test.ts
git commit -m "Record the Phase 4 live check"
```
