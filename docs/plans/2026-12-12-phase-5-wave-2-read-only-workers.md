# Phase 5 Wave 2: Read-Only Workers Implementation Plan (#177, Claude)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **One task per session.** Each task (or sub-task) is sized for a fresh executor in its own session and worktree. Every task names its model and effort.
>
> **Review gate before executing:** per [`docs/plans/README.md`](README.md), a separate session reviews this plan and [`docs/phase-5.md`](../phase-5.md) read-only before Task 1 starts. This plan's PR review was that review: 2026-12-12, by a separate Claude session (PR #222: 1 blocker, 7 should-fix and 3 nits, all folded in; noted in `docs/phase-5.md`).
>
> **Committed apart from its work (exception to `docs/plans/README.md` "Committing"):** Nick approves this plan before any code, so it lands in its own docs PR first, as the Wave 1 and #175 plans did.
>
> **Starts after #175 closes.** Task 1 needs #175's Task 6b (`claudeProfile` wired into `PROFILES.claude`, `verified: true`), 7a and 7b (the live suites) and the `fix/175-6a-mode-shapes` follow-up merged. Before Task 1, its executor reads `src/broker/workers/` on `main` and checks every #175 name this plan consumes (the "Consumes" lines below); if one differs, stop and report, so the plan is corrected before any code.

**Goal:** Let Nick click **Spawn Read-Only** on a task's approval DM to run it on a headless, read-only Claude worker that hibernates (no process) when it asks him something and resumes the exact CLI session when he answers.

**Architecture:** A `WorkerSupervisor` (`src/broker/workers/supervisor.ts`) owns every run: it mints the worker's bus session, starts `createWorkerAdapter('claude')` in an allowlisted repo, feeds it the task brief, mirrors milestones into the task thread, records the result, and drives the `worker_runs` state machine (migration v15) through hibernation, resume, expiry and broker restarts. The worker's bus identity reaches only the agent-bus MCP bridge (like D-F's token), and the broker refuses every tool a read-only worker has no business calling. Unit tests run in CI against #175's fake ACP server through an injected adapter factory; the live check runs locally.

**Tech Stack:** Node 24 (type stripping), TypeScript, `zod`, `node:sqlite`, `@slack/bolt` Block Kit, Vitest; #175's `AcpWorkerAdapter` with `@agentclientprotocol/claude-agent-acp` 0.117.0.

**Spec:** [`docs/phase-5.md`](../phase-5.md): decisions P5-2, P5-7, P5-8, P5-9, P5-10, "Orchestration & SQLite schema deltas" (v15), "Continuity" and the Wave 2 live check, within [`docs/design.md`](../design.md). Issue: [#177](https://github.com/nickmagruder/agent-bus/issues/177). Builds on [`2026-12-10-phase-5-wave-2-worker-adapter.md`](2026-12-10-phase-5-wave-2-worker-adapter.md) (#175).

**Branches and PRs** (one task per PR and one branch per PR, each started from `main` after the previous PR merged; every PR body says "Part of #177", carries a changelog entry and a patch bump; the last one says "Closes #177" if Nick agrees, see Task 10b). PR size is set here, at planning time (clankers `standards/git.md` "Pull requests", 2026-12-21): the estimates below aim at about 500 changed lines per PR, counting tests and docs, not lockfiles or tool-written files. They are for planning only, not a target for the worker.

**Estimates are scaled from #175's actuals.** #211–#220 landed at 1.3–1.4× their estimates (3b 450 → 693, 5a 450 → 627, 5c 550 → 705, 6a 400 → 576; only 4c came in under), and review fixes added 30–100 lines each. The figures below already include that factor; they are what the PR is expected to show after its review fixes.

| Task | Branch                         | Estimate (lines) | Model        |
| ---- | ------------------------------ | ---------------- | ------------ |
| 1    | `feat/177-worker-repos`        | ~350             | Opus, high   |
| 2a   | `feat/177-migration-v15`       | ~400             | Opus, high   |
| 2b   | `feat/177-worker-run-store`    | ~500 (one PR)    | Opus, high   |
| 3a   | `feat/177-worker-bridge-ident` | ~450 (one PR)    | Opus, high   |
| 3b   | `feat/177-worker-tool-policy`  | ~400             | Opus, high   |
| 4a   | `feat/177-supervisor-runs`     | ~550 (one PR)    | Opus, high   |
| 4b   | `feat/177-supervisor-results`  | ~450 (one PR)    | Opus, high   |
| 4c   | `feat/177-spawn-policy-check`  | ~350             | Opus, high   |
| 5    | `feat/177-spawn-button`        | ~600 (one PR)    | Opus, high   |
| 6    | `feat/177-hibernate`           | ~500 (one PR)    | Opus, high   |
| 7a   | `feat/177-resume`              | ~550 (one PR)    | Opus, high   |
| 7b   | `feat/177-resume-failures`     | ~450 (one PR)    | Opus, high   |
| 8    | `feat/177-expiry-reconcile`    | ~550 (one PR)    | Opus, high   |
| 9    | `feat/177-resume-script`       | ~500 (one PR)    | Opus, high   |
| 10a  | `test/177-live-worker`         | ~450 (one PR)    | Opus, high   |
| 10b  | `docs/177-live-check`          | ~250             | Sonnet, high |

Total about 7,250 lines over 16 PRs (D-T added 4c and about 100 lines to Tasks 5 and 7b). Every task but 10b touches identity, the supervisor, hibernation, Slack buttons or the migration, so it gets Opus, high (Nick, 2026-12-12); 10b is the live check with Nick and the docs.

**Size:** no size target while coding: write what the task needs. Only if the PR would go over 1,000 changed lines (from the worktree root, `git diff --shortstat origin/main...HEAD -- . ':(glob,exclude)**/package-lock.json' ':(glob,exclude)workers/claude-acp/socket-scores.json'`), push the last green commit, stop and ask Nick. Never push failing tests in order to stop.

**How a split task runs:** as in the #175 plan, the parent task's Interfaces, behaviour and tests are the spec, and its "Split into PRs" block says which share each sub-task takes. Each sub-task writes its failing tests, watches them fail, implements, runs `npm run check` and `npm run guards`, commits and opens its PR, titled with the parent's commit message and the sub-task's part.

## Decisions this plan makes

D-G to D-T continue #175's lettering. D-G to D-K are Nick's answers of 2026-12-12; D-L to D-S are this plan's, open to the plan review; D-T is Nick's correction of 2026-12-12 for the managed-policy refusal #175 added after this plan was written. Task 10b copies the accepted ones into `docs/phase-5.md`.

- **D-G Claude only (Nick, 2026-12-12).** A task gets **Spawn Read-Only** only when `isVerifiedWorker(task.targetPlatform)` returns true, which today means `claude`. `createWorkerAdapter`'s gate is unchanged: `antigravity` and `copilot` stay refused as unverified, and this plan adds no switch for them. Their rows of #177's done-when and of the Wave 2 live check move to a follow-up issue that waits on #174's remaining spikes; Task 10b opens it and asks Nick whether #177 closes for Claude.
- **D-H The worker's bus identity reaches only the bridge (Nick, 2026-12-12).** For each run the broker creates a `surface = 'worker'` session (project = the task's project, `hook_verified = 0`) and mints its `abk_` key. The session ID and key travel exactly like D-F's token: as `env` entries of the `agent-bus` `mcpServers` item (`AGENT_BUS_WORKER_SESSION`, `AGENT_BUS_WORKER_KEY`), never in the worker's own environment, argv or brief. `src/cli/mcp-bridge.ts` stamps them into the `session` and `key` arguments of every `tools/call` it forwards, overwriting whatever the model sent, so the model never sees the key. The same session and key serve every resume of that run. The key is in `WorkerStartOptions.secrets`, so #175's checks refuse it anywhere else.
- **D-I One repo per project (Nick, 2026-12-12).** `AGENT_BUS_WORKER_REPOS` is comma-separated absolute repo paths. At startup the broker `realpath`s each one, refuses any that `isTooWideRoot()` flags, that isn't a folder, or whose `projectSlug(basename)` repeats another entry's (case-insensitive), and fails to start naming the entry. A task maps to a worker repo only when its `targetProject` equals exactly one entry's slug. It never reads `AGENT_BUS_LEASE_REPOS`.
- **D-J A click spawns or refuses, never queues (Nick, 2026-12-12).** Spawn Read-Only approves the task and claims it for the worker session in one transaction, then starts the run. If a cap or eligibility check, or the managed-policy check (D-T), fails at click time, nothing is approved, the click gets an ephemeral reply naming the reason (which cap, or why the task isn't eligible), and the DM keeps its buttons.
- **D-K Resume input framing (Nick, 2026-12-12).** On resume, Nick's question answer, his DM and task-thread replies are framed as from `verified-human`; a creator's `send_message` is framed as untrusted agent data, the way `frameBrief` frames a brief.
- **D-L Who may spawn.** Only pool tasks (`targetSession` null): a task named for a session was meant for that session. Single-task approval DMs only: a batched DM (#188) gets no spawn button. The task's advisory `mode` doesn't hide the button: Nick's `action_id` is the binding authority (P5-7), and the button always runs read-only.
- **D-M Caps.** Active runs are those in `starting`, `running`, `hibernating` or `resuming` (a `hibernated` run has no process and doesn't count). At most 1 active run per repo and 2 in total; at most 6 process starts an hour across spawns and resumes (`WORKER_CAPS.startsPerHour`, counted from the `worker.starting` events `insert` appends and the `worker.resuming` events `move` appends). A resume blocked by a cap stays `hibernated` with its trigger kept, and the supervisor tries again on its tick; that wait isn't a resume attempt.
- **D-N Worker tool policy.** A `surface = 'worker'` session may call `notify_human`, `ask_human`, `check_inbox`, `list_tasks`, `update_task` and `send_message` (the last two only on the task it holds). Every other tool (`register`, `create_task`, `create_tasks`, `claim_task`, `claim_lease`, `release_lease`, `list_agents`, `report_usage`, `wait_for_reply`) is refused with `BusError('worker_refused', …)` and audited as a denial. The bridge also refuses `register` itself in worker mode, so a model can't mint a second identity.
- **D-O Who records the result.** The worker should finish with `update_task` (`completed` with its result, or `failed`). If a turn ends `end_turn` with the task still `working` and no hibernation trigger (a resume first moves an `input-required` task back to `working`, Task 7a), the broker completes it with the turn's text (cut to `WORKER_LIMITS.maxResultChars`) as `result.text` and the `https://` URLs found in it (at most 20) as `result.links`, noted as recorded by the broker. Any other stop reason fails the task with the reason, never the worker's text. The completion line in the task thread carries the local takeover command, `node scripts/resume-worker.ts <taskId>` (P5-10), never the session ID.
- **D-P Hibernation trigger.** A worker's `ask_human` creates its question as usual (DM, reminder, expiry to its default) and returns at once with `WORKER_HIBERNATE_TEXT`; `update_task` to `input-required` moves the task and returns the same text; `wait_for_reply` is refused with it. A worker session never holds a call: a second `ask_human` while the run is already `hibernating` creates its question and returns the same text, and `ask_human` or `update_task` to `input-required` in any state but `running` or `hibernating` is refused with `worker_refused`. The run moves `running → hibernating` and records `resume_trigger`. When the turn ends, the supervisor closes the adapter (stdin closed, #175's 5 s grace, then the tree) and moves the run to `hibernated` with `hibernate_expires_at` 24 h on. A question that expires while the worker is hibernated wakes it like an answer: its input is "no answer; go with your stated default". A wake whose take finds nothing (the worker already took the answer with `check_inbox` before its turn ended) leaves the run `hibernated` and counts as neither a start nor an attempt; that run waits for its next input or the 24 h expiry DM.
- **D-Q Time limits.** `WORKER_LIMITS.wallClockMs` (20 min) and `idleMs` (5 min) apply to each active stretch (a start or a resume), not to time spent hibernated. A stretch's clock starts when the adapter is ready: when `start()` (fresh, or with `resumeSessionId` before `resume(inputs)`) has returned its session ID, not when the process is spawned, so the managed-policy read (up to 30 s, D-T) and the spawn don't count against it. On `main` the adapter's wall timer starts at the spawn (after the policy read); Task 4c moves it to the point `start()` returns, leaving the spawn-to-ready phase bounded by #175's `initializeMs`, `sessionMs` and `configMs`. A running worker that gets a reply finishes its turn first; the supervisor then runs one more turn with the queued input before deciding the run's end, within the same stretch.
- **D-R Restart reconciliation.** At broker start: `starting`, `running` and `resuming` runs become `failed` (`last_error: 'broker restarted'`), and so do `hibernating` runs (the Job Object helper outlives a crashed broker until the worker exits, so a live process may still hold that CLI session; resuming it could load a session mid-turn). Their keys are revoked, their taken but unconfirmed `worker_resume` inputs are untaken (so Nick's reply reaches the takeover session's `check_inbox`), and their tasks fail with a note pointing at `scripts/resume-worker.ts`. `hibernated` runs (closed before the crash) stay, and one whose expiry passed during the downtime gets its expiry DM on the first tick.
- **D-S `cli_session_id` stays in two places (T14).** Only `WorkerRunStore.cliSessionId(runId)` reads it, and only the supervisor (to resume) and `scripts/resume-worker.ts` (locally) call that. It never appears in event data, log lines, Slack text or blocks, `AgentCard`, task results or errors; Task 9 adds the test that scans all of them after a full run.
- **D-T Managed-policy refusals (Nick, 2026-12-12).** Since #224, #229 and #231, every Claude `start()` first reads the managed policy in a child process (up to 30 s) and throws `WorkerFailure('refused', …)` if any is set (the message names the source and the setting names, never values) or if it can't be read; `assertWorkerEnvForced` throws the same reason if the forced env (connectors off) is missing. `'refused'` also covers other start checks (a missing `cwd`, the `mcpServers`, env and brief checks, a failed model or effort set), so Task 4c tags the three this decision is about with a typed `WorkerFailure.refusal` kind rather than matching message text. So:
  1. **The Spawn click checks the policy first.** After the click is acked (Slack's 3 s), the click handler awaits `WorkerSupervisor.preflight(task)` (Task 4c) before its transaction approves or claims anything; `canSpawn` stays synchronous and policy-blind. A policy that is set, or can't be read, refuses the click as D-J says: nothing approved, the DM keeps its buttons, and an ephemeral reply names the source and the setting names, never values. Persistent records (the task's failure reason, the task thread, events, logs) say only `managed policy present` (or `managed policy unreadable`), never the source path or setting names. The adapter's own pre-spawn check stays as the backstop for a policy set between the click and the start.
  2. **A refused resume isn't retried.** A resume whose `start` throws `WorkerFailure('refused', …)` (the policy or `assertWorkerEnvForced`) fails the run at once, isn't retried and doesn't count against `maxResumeAttempts` (Task 7b), when its `refusal` kind is set (the policy is present or unreadable, or the forced env is missing). Any other `'refused'` start (a repo folder gone, say) takes the normal retry path.
  3. **Timing.** `wallClockMs` and `idleMs` start when the adapter is ready, not at spawn (D-Q); Task 10a's live check allows for the policy reader's start time.
  4. **`scripts/resume-worker.ts` isn't a worker** (Task 9): it opens Nick's own interactive session, so it neither forces connectors off nor runs the policy check.

## Global Constraints

- Everything in the #175 plan's Global Constraints still holds: `shell: false`; no secrets or briefs in argv or the worker's environment; the Claude lockdowns on every `session/new` and `session/load`; `reject_once` for every permission request; Job Object start and `taskkill /T /F` teardown; never log ACP params.
- In production, `workers/factory.ts` supplies `isVerifiedWorker` for admission, and every worker must go through the verification gate in `createWorkerAdapter` before construction. Tests inject an `AdapterFactory`.
- Workers run read-only only: `WorkerStartOptions.mode` is always `'read_only'`, whatever the task's `mode` says (P5-7).
- Broker secrets that may reach a worker run, all only as `env` entries of the `agent-bus` `mcpServers` item: the worker's own `AGENT_BUS_TOKEN_CLAUDE` (D-F) and its session key (D-H). `secrets` for every start is `brokerSecrets(config)` plus that key.
- Caps (P5-8): `WORKER_CAPS = { perRepo: 1, global: 2, startsPerHour: 6, maxResumeAttempts: 2, hibernateTtlMs: 24 * 60 * 60_000 }`.
- Briefs and resume inputs go over ACP stdin only, framed as untrusted except D-K's verified-human inputs; `holdsSecret()` and `TASK_LIMITS.textMax` (4,000) apply to the brief.
- Milestones and results posted to Slack are agent text: escaped and cut with `agentText`, inside the thread's `mirrorPerTask` (40) and `reservedForStates` (4) budget.
- Slack buttons: Nick's click is the only authority; `userId` must be his (T5), and every button handler checks the task's current state in the same transaction that acts on it.
- Migration v15 is append-only (`MIGRATIONS` gains one entry); columns and CHECKs exactly as `docs/phase-5.md` lists them, plus D-I's `repo_root` (see Task 2a).
- Tests for every path of every security check (AGENTS.md "Working rules"); no `.only`/`.skip`/`skipIf`, no lint or type suppressions; `npm run check` and `npm run guards` green before each commit.
- Public repo: no tokens, Slack IDs, personal paths or account details in tracked files, tests or fixtures (use `C:\\repos\\example`-style paths). Commit messages: plain imperative, 72 characters or less, with the tool's co-author line.

## Review Focus

- **A reply that arrives while the run is `hibernating`** (the question is asked but the turn hasn't ended): it must not be lost or start a second process; the supervisor resumes right after the run reaches `hibernated`. Test: Task 7a, `a wake during hibernating resumes once the run is hibernated`.
- **Two wake triggers at once** (Nick answers and the creator sends a message within one tick): one resume, one prompt holding both inputs in arrival order, one process. Test: Task 7a, `two wakes in one tick resume once with both inputs`.
- **Nick cancels the task while the run is `starting` or `resuming`:** the start is abandoned, the tree killed, the run `canceled`, the worker session's key revoked, and no later wake restarts it. Tests: Task 4a (`starting`) and Task 7a (`resuming`).
- **A worker repo path given through a junction, in a different case, or with a trailing separator** (`C:\Repos\Agent-Bus\`): `realpath` and case-insensitive slug matching treat it as the same repo; two entries for one repo are refused. Test: Task 1.
- **The broker is down across a hibernated run's expiry:** on the next start the expiry DM goes out once, the run stays `hibernated` until Nick clicks, and a late answer still resumes it. Test: Task 8.

---

### Task 1: Worker repo allowlist (`AGENT_BUS_WORKER_REPOS`)

**Model:** Opus, high. **Branch:** `feat/177-worker-repos`.

**Files:**

- Create: `src/shared/repo-root.ts` (move `isTooWideRoot` here from `src/broker/approval-tier.ts`, which re-imports it; `src/shared/` must not import `src/broker/`)
- Create: `src/broker/workers/repos.ts`
- Modify: `src/shared/config.ts` (parse `AGENT_BUS_WORKER_REPOS`), `src/broker/approval-tier.ts` (import), `src/broker/main.ts` (resolve at startup, fail to start on an error)
- Test: `tests/shared/repo-root.test.ts` (the existing `isTooWideRoot` tests move here; keep their assertion count), `tests/broker/workers/repos.test.ts`, `tests/shared/config.test.ts`
- Docs: `AGENTS.md` "Key files" and "Working rules", `README.md` setup (the variable and what it allows)

**Interfaces:**

- Produces:
  - `config.workerRepos: string[]` (raw entries, absolute paths, trimmed; empty when unset). zod refuses a relative path, an empty entry or more than 20 entries.
  - `isTooWideRoot(root: string, home?: string): boolean` in `src/shared/repo-root.ts`, unchanged behaviour
  - `interface WorkerRepo { root: string; project: string }` and `resolveWorkerRepos(entries: readonly string[], fs?: { realpath(p: string): string; isDirectory(p: string): boolean }, home?: string): WorkerRepo[]`: throws `Error('AGENT_BUS_WORKER_REPOS: <entry> …')` naming the problem (missing, not a folder, too wide, repeats `<project>`)
  - `class WorkerRepos { constructor(repos: readonly WorkerRepo[]); forProject(project: string): WorkerRepo | undefined }`

- [ ] **Step 1: Write the failing tests:** `resolveWorkerRepos realpaths each entry` (a junction and a trailing separator map to the target); `refuses a missing path`, `a file`, `a drive root`, `the home folder` and `a folder above home`; `refuses two entries with one slug` (`C:\\a\\Agent-Bus` and `D:\\b\\agent-bus`); `forProject matches only the exact slug`; `config refuses a relative entry and accepts an empty variable`; `main refuses to start on a bad entry` (through the startup function's error, no process exit in tests).
- [ ] **Step 2: Run** `npx vitest run tests/broker/workers/repos.test.ts tests/shared/repo-root.test.ts tests/shared/config.test.ts`; expected: FAIL.
- [ ] **Step 3: Implement** the move, `resolveWorkerRepos` and `WorkerRepos`; wire into `main.ts`.
- [ ] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [ ] **Step 5: Commit** `Add the worker repo allowlist (AGENT_BUS_WORKER_REPOS)`.

### Task 2: Migration v15, task fields and the `worker_runs` store

**Model:** Opus, high (data migration). **Branches:** see the split.

**Split into PRs** (the whole task is about 900 lines):

- **2a, migration and task fields (~400):** the v15 entry, `TaskRecord.mode/model/effort`, `create_task`/`create_tasks` accepting them, and the migration tests.
- **2b, `WorkerRunStore` (~500, one PR):** the store, its transitions and its tests.

**Files:**

- Modify: `src/broker/store.ts` (v15), `src/broker/task-store.ts` (`TaskRecord` fields, insert, `toTask`), `src/broker/tasks.ts` (validation), `src/broker/mcp.ts` (`create_task`, `create_tasks` input schemas and descriptions)
- Create: `src/broker/workers/run-store.ts` (2b)
- Test: `tests/broker/store.test.ts` (migration), `tests/broker/tasks.test.ts`, `tests/broker/mcp.test.ts`, `tests/broker/workers/run-store.test.ts` (2b)
- Docs: `AGENTS.md` "Key files" (`run-store.ts`; `store.ts` line gains v15); `docs/phase-5.md`'s v15 list gains `repo_root`, the `ended_at` CHECK and the three indexes (2a)

**Interfaces:**

- Produces (2a):
  - v15 exactly as `docs/phase-5.md` lists it, plus `repo_root TEXT NOT NULL` on `worker_runs` (the per-repo cap needs it; `worktree_path` stays for Wave 3), the CHECK `(state IN ('completed','failed','canceled')) = (ended_at IS NOT NULL)`, and indexes `worker_runs_by_task (task_id)`, `worker_runs_active (state, repo_root)`, `worker_runs_by_session (session_id)`.
  - `TaskRecord.mode: 'read_only' | 'workspace_edit'`, `model?: string`, `effort?: string`; `TASK_MODES`; `MODEL_NAME = /^[a-z0-9][a-z0-9.-]{0,39}$/` for both `model` and `effort` (they reach `session/set_config_option`)
- Produces (2b), in `run-store.ts`:
  - `WORKER_RUN_STATES` (the eight), `type WorkerRunState`, `RESUME_TRIGGERS`, `type ResumeTrigger`
  - `WORKER_RUN_MOVES: Record<WorkerRunState, readonly WorkerRunState[]>`: `starting → running | failed | canceled`; `running → hibernating | hibernated | completed | failed | canceled` (`hibernated` only for a resumed run whose first prompt failed with retries left, Task 7b); `hibernating → hibernated | completed | failed | canceled` (`completed` when the worker finishes the task after asking, D-O); `hibernated → resuming | failed | canceled`; `resuming → running | hibernated | failed | canceled` (`hibernated` when a retry is still allowed); final states move nowhere
  - `interface WorkerRunRecord` (every column but `cli_session_id`), `class WorkerRunStore { constructor(store: Store, now?: () => Date); insert(run: NewWorkerRun): WorkerRunRecord; get(id): WorkerRunRecord | undefined; forTask(taskId): WorkerRunRecord[]; bySession(sessionId): WorkerRunRecord | undefined; active(): WorkerRunRecord[]; move(id, from: WorkerRunState, to: WorkerRunState, patch?: WorkerRunPatch): WorkerRunRecord | undefined; setCliSessionId(id, value: string): void; cliSessionId(id): string | undefined; hibernatedDue(now: Date): WorkerRunRecord[] }`
  - `move` is a compare-and-swap on `from` that throws on a move `WORKER_RUN_MOVES` doesn't allow, sets `ended_at` on a final state, and appends a `worker.<to>` audit event (`insert` appends `worker.starting`) whose data holds `runId`, `taskId`, `platform`, `from` and `reason` only (never `cli_session_id`)

- [ ] **Step 1 (2a): Write the failing tests:** `v15 adds the task columns with their defaults` (an existing v14 task row reads `mode: 'read_only'`); `v15 refuses a bad worker_runs state, trigger or mode`; `v15 refuses ended_at without a final state`; `create_task accepts mode, model and effort`; `create_task refuses a model or effort outside MODEL_NAME` (`"opus; rm"`, 41 chars, upper case); `create_tasks accepts them per task`.
- [ ] **Step 1 (2b):** `insert starts a run in starting and appends worker.starting`; one test per allowed move and `move throws on every move WORKER_RUN_MOVES doesn't list` (table-driven over all 64 pairs); `move is a compare-and-swap` (a stale `from` returns undefined and changes nothing); `a final move sets ended_at`; `active lists starting, running, hibernating and resuming only`; `hibernatedDue returns runs past hibernate_expires_at`; `no WorkerRunRecord and no event carries cli_session_id` (set one, read every record and event, search for its value).
- [ ] **Step 2: Run** the test files; expected: FAIL.
- [ ] **Step 3: Implement** (2a: the migration, fields, schemas; 2b: the store).
- [ ] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [ ] **Step 5: Commit** `Add migration v15 and the worker run store`.

### Task 3: Worker identity and tool policy

**Model:** Opus, high (security). **Branches:** see the split.

**Split into PRs** (the whole task is about 850 lines):

- **3a, the bridge carries the identity (~450, one PR):** `agentBusMcpServer` gains the session entries, `assertMcpServersClean` allows them only there, and the bridge stamps them.
- **3b, the broker's side (~400):** `BusService.registerWorker`, the `worker_refused` policy and the key's revocation.

**Files:**

- Modify: `src/broker/workers/acp-adapter.ts` (`agentBusMcpServer`, `assertMcpServersClean`), `src/cli/mcp-bridge.ts` (worker mode), `src/broker/service.ts` (`registerWorker`, `revokeKey`, the policy), `src/broker/mcp.ts` (apply the policy before each tool), `src/broker/store.ts` (only if `revokeKey` needs a statement)
- Test: `tests/broker/workers/acp-adapter.test.ts`, `tests/cli/mcp-bridge.test.ts`, `tests/broker/service.test.ts`, `tests/broker/mcp.test.ts`; and, because the worker entries become required (3a), update every existing start in `tests/broker/workers/claude-profile.test.ts`, `tests/broker/workers/create-worker-adapter.test.ts` and #175's live suites (`tests/live/`, Tasks 7a and 7b) to pass them, keeping each file's assertion count (the guards count them)
- Docs: `AGENTS.md` "Key files" (`mcp-bridge.ts` worker mode; `service.ts`)

**Interfaces:**

- Consumes: `agentBusMcpServer`, `assertMcpServersClean`, `AGENT_BUS_MCP_NAME` (#175 Task 5)
- Produces:
  - `agentBusMcpServer(platform, token, bridgeEntry, port, worker?: { session: string; key: string }): AcpMcpServer`: with `worker`, two more `env` entries, `AGENT_BUS_WORKER_SESSION` and `AGENT_BUS_WORKER_KEY`
  - `assertMcpServersClean` requires those two names in the `agent-bus` item (a worker never runs with a bridge that could forward `register` under the platform token), accepts them nowhere else, and refuses the key's value anywhere else (it is in `secrets`); `worker` becomes required wherever `AcpWorkerAdapter.start` is reached
  - Bridge worker mode: on when both variables are set, refused (exit with a message, no forwarding) when only one is. Every forwarded `tools/call` gets `params.arguments.session` and `.key` set to them, replacing any the model sent; a `tools/call` for `register` gets a JSON-RPC error and is never forwarded. The bridge never writes either value to stderr (extend `scrubToken`).
  - `BusService.registerWorker(input: { platform: WorkerPlatform; project: string; taskId: string }): { session: SessionRecord; key: string }`: `surface = 'worker'`, purpose `worker for <taskId>`, source `worker`; not counted against `LIMITS.registerPerPlatform` (the spawn caps bound it)
  - `BusService.revokeKey(sessionId: string): void`: clears `key_hash`, so the key stops working at once
  - `WORKER_TOOLS: ReadonlySet<string>` = D-N's six; `BusErrorCode` gains `'worker_refused'`; `update_task` and `send_message` from a worker session are refused unless the task's `holder` is that session

- [ ] **Step 1 (3a): Write the failing tests:** `agentBusMcpServer adds the worker entries`; `assertMcpServersClean refuses the worker key outside the agent-bus item`, `refuses AGENT_BUS_WORKER_SESSION or _KEY on another item`; `start refuses an agent-bus item without the worker entries` (and with only one of them); `the bridge stamps session and key over the model's values` (the fake broker sees the stamped values); `the bridge refuses register in worker mode` (never forwarded); `the bridge refuses to start with only one of the two variables`; `the bridge's stderr never holds the key` (a forwarding failure whose message contains it).
- [ ] **Step 1 (3b):** `registerWorker makes a worker session with a key`; `registerWorker isn't counted against registerPerPlatform`; for each tool outside `WORKER_TOOLS`, `a worker session is refused <tool>` with `worker_refused` and an audited denial (table-driven); `update_task on another task is refused`; `send_message on another task is refused`; `revokeKey makes the next call fail as an unknown key`; `a desktop session's tools are unchanged` (one call each of `create_task`, `claim_task`, `wait_for_reply`).
- [ ] **Step 2: Run** the files; expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [ ] **Step 5: Commit** `Give workers a bridge-only bus identity and tool policy`.

### Task 4: `WorkerSupervisor`: runs, caps and results

**Model:** Opus, high (security, concurrency). **Branches:** see the split.

Task 4a starts after [#239](https://github.com/nickmagruder/agent-bus/issues/239) lands the shared factory.

**Split into PRs** (the whole task is about 1,350 lines):

- **4a, runs and caps (~550, one PR):** `spawn`, the caps, the first turn, cancel and the end of a run.
- **4b, results, milestones and usage (~450, one PR):** D-O, milestone lines, `worker.usage`.
- **4c, managed-policy preflight (~350; D-T):** `checkWorkerPolicy`, `WorkerSupervisor.preflight`, the typed refusal kinds, the wall timer starting when `start()` returns (D-Q), and recording a refused start without the policy's details. Task 5's click calls `preflight`.

**Files:**

- Create: `src/broker/workers/supervisor.ts`, `tests/broker/workers/supervisor.test.ts`, `tests/broker/workers/fake-adapter.ts` (a scripted `CliWorkerAdapter` for supervisor tests; the fake ACP server stays for adapter-level tests)
- Modify: `src/broker/main.ts` (build it with `createWorkerAdapter`), `src/broker/task-slack.ts` (`workerLine`, 4b), `src/broker/workers/types.ts` (`WORKER_CAPS`), `src/broker/workers/factory.ts` (`checkWorkerPolicy`, 4c), `src/broker/workers/acp-adapter.ts` (the refusal kinds at their throw sites, the wall timer; 4c), `src/broker/workers/managed-policy.ts` (`ManagedPolicyError`, 4c), `src/broker/workers/types.ts` (`WorkerFailure.refusal`, 4c)
- Test (4c): `tests/broker/workers/create-worker-adapter.test.ts`, `tests/broker/workers/managed-policy.test.ts`, `tests/broker/workers/acp-adapter.test.ts`
- Docs: `AGENTS.md` "Key files"

**Interfaces:**

- Consumes: `isVerifiedWorker`, `AdapterFactory` and `createWorkerAdapter` from `workers/factory.ts` (#239; 4c tests also use the optional `readPolicy` dep), `CliWorkerAdapter`, `WorkerStartOptions`, `WorkerUpdate`, `WorkerTurnResult`, `WorkerFailure` (`'refused'`), `brokerSecrets`, `agentBusMcpServer` (#175 and Task 3), `ReadManagedPolicy`, `readManagedPolicy`, `assertNoManagedPolicy` (`managed-policy.ts`, #229, #231; 4c), `WorkerRepos` (Task 1), `WorkerRunStore` (Task 2), `BusService.registerWorker/revokeKey` (Task 3)
- Produces:
  - `type SpawnRefusal = 'not_verified' | 'not_pool' | 'no_repo' | 'repo_busy' | 'global_cap' | 'hourly_cap' | 'not_pending'`
  - `class WorkerSupervisor { constructor(deps: SupervisorDeps); canSpawn(task: TaskRecord): SpawnRefusal | undefined; spawn(task: TaskRecord): { runId: string }; cancelForTask(taskId: string, reason: string): Promise<void>; tick(): void; stopAll(): Promise<void> }`. `SupervisorDeps` holds the store, `WorkerRunStore`, `TaskService`, `TaskSlack`, `BusService`, `WorkerRepos`, the config, `AdapterFactory`, `now`, and the bridge entry and port.
  - `spawn` (called inside Task 5's click transaction after the approval) registers the worker session, inserts the run, claims the task for it, and starts the adapter asynchronously: `start({ cwd: repo.root, mode: 'read_only', mcpServers: [agentBusMcpServer(…, { session, key })], model, effort, ownToken, secrets })`, saves the returned session ID with `setCliSessionId`, moves `starting → running`, and prompts with `{ taskId, fromSession: task.createdBy, title, brief }`.
  - The end of a run (any final state) closes the adapter, revokes the key, and moves the task if it's still open (D-O).
  - `TaskSlack.workerLine(task: TaskRecord, text: string): void` (4b): a `note`-kind mirror line
  - `WORKER_MILESTONES = { minGapMs: 30_000 }` (4b): at most one milestone line per task every 30 s; `tool` updates with status `completed` and every `denied` update qualify, as `:gear: <title>` and `:no_entry: denied: <title>` through `agentText(…, 80)`
  - `worker.usage` audit event (4b) at each run's end: `{ runId, taskId, platform, turns, used, size, durationMs }` from the last `usage` update; kept out of `budget.ts`
  - (4c) `checkWorkerPolicy(platform: WorkerPlatform, deps: { resolve?; from?; readPolicy? }): Promise<void>` in `factory.ts`: takes the same `resolve` and `from` that `createWorkerAdapter` gets (`main.ts` passes both the same values) and resolves the command and builds the worker env through the same helper, then runs the same `assertNoManagedPolicy(await readPolicy(command, env))`, so the preflight reads exactly what the adapter's backstop reads; a no-op for a platform other than `claude`. Throws a `ManagedPolicyError` with `kind: 'present' | 'unreadable'` and the same messages (source and setting names, no values; a reader failure fails closed).
  - (4c) `WorkerSupervisor.preflight(task: TaskRecord): Promise<{ refused: string } | undefined>` (`SupervisorDeps` gains `checkPolicy: (platform) => Promise<void>`, production `checkWorkerPolicy`): `refused` is the thrown message, for the click's ephemeral reply only. It appends a `worker.spawn_refused` event `{ taskId, reason: 'managed policy present' | 'managed policy unreadable' }` (from the error's `kind`) and logs the same, never the message.
  - (4c) `WorkerFailure` gains an optional `refusal?: 'policy_present' | 'policy_unreadable' | 'env_forced'`, set by the adapter where it throws for a `ManagedPolicyError` and for `assertWorkerEnvForced`; every other `'refused'` throw leaves it unset. A start that throws `WorkerFailure('refused', …)` (the backstop) records `last_error`, the task's failure reason and the thread line as `managed policy present`, `managed policy unreadable` or `worker start refused` (`env_forced` and an unset kind); the message itself is never stored, posted or logged.
  - (4c) The adapter's wall timer starts when `start()` returns its session ID, not at the spawn (D-Q); the start's own phases keep their `initializeMs`, `sessionMs` and `configMs` limits.

- [ ] **Step 1 (4a): Write the failing tests:** `canSpawn` returns each `SpawnRefusal` in turn (an unverified platform, a named target, an unmapped project, a busy repo, two active runs, six starts this hour, an approval not pending) and undefined for an eligible task; `spawn starts the adapter read-only in the repo with the worker identity` (the fake adapter records the options: `mode`, `cwd`, both `mcpServers` env entries, `secrets` holding the key); `a hibernated run doesn't count toward the caps`; `a resume counts toward startsPerHour`; `a start that fails moves the run to failed and the task to failed with the reason, never adapter text`; `a spawn whose first prompt fails goes to failed, never hibernated` (`running → hibernated` is only for a resumed run, 7b); `cancelForTask during starting abandons the start: tree closed, run canceled, key revoked`; `cancelForTask during running cancels the turn then closes`; `every final state revokes the key`; `stopAll closes every live adapter`.
- [x] **Step 1 (4b):** `a turn that ends end_turn with the task still working completes it with the text and links` (links: only `https://`, at most 20, text cut to `maxResultChars`); `the completion line holds the resume-worker command and no session ID`; `a worker's own update_task completed wins` (the broker doesn't overwrite); `a non end_turn stop fails the task with the reason`; `milestones are rate-limited to one per 30 s per task`; `milestone titles are escaped and cut`; `milestones stop at the thread budget`; `worker.usage is audited once per run without cli_session_id`.
- [x] **Step 1 (4c):** `checkWorkerPolicy reads the policy with the env createWorkerAdapter builds` (with a non-default `from` and an injected `resolve`, the injected `readPolicy` sees the same command and env as the adapter's own check); `checkWorkerPolicy throws naming the source and setting names, never values`; `checkWorkerPolicy fails closed when the reader rejects`; `checkWorkerPolicy does nothing for another platform`; `preflight returns the refusal and records only managed policy present`, `preflight records managed policy unreadable when the reader fails`; `preflight returns undefined with no policy`; `a start refused by the adapter's policy check fails the run and task with managed policy present` (the source path and setting names appear in no event, thread line, log or task field); `a start refused as unreadable records managed policy unreadable`; `a start refused by assertWorkerEnvForced records worker start refused`; `only the policy and forced-env refusals set refusal` (a missing `cwd` leaves it unset); `the wall clock starts when start returns` (a slow policy read and a slow `initialize` don't count against `wallClockMs`).
- [ ] **Step 2: Run** `npx vitest run tests/broker/workers/supervisor.test.ts` (4c adds `create-worker-adapter.test.ts` and `managed-policy.test.ts`); expected: FAIL.
- [ ] **Step 3: Implement**; use `isVerifiedWorker` in `canSpawn` and wire the supervisor into `main.ts` with `(p) => createWorkerAdapter(p, { spawn: spawnInJob })` (`stopAll` in the shutdown path, `tick` on `TaskSlack`'s tick).
- [ ] **Step 4: Run** the file and `tests/broker/` (PASS), then `npm run check` and `npm run guards`.
- [ ] **Step 5: Commit** `Add the worker supervisor`.

### Task 5: D2 **Spawn Read-Only** button

**Model:** Opus, high (approval path). **Branch:** `feat/177-spawn-button`. One PR, ~600 (D-T's policy step adds about 50 lines to the refusal path the caps already use).

**Files:**

- Modify: `src/broker/task-slack.ts` (`TASK_ACTION`, `approvalMessage`, `decideByButton`, `TASK_CLICK_REPLIES`), `src/broker/slack/inbound.ts` (`toTaskClick`), `src/broker/tasks.ts` (`decideApproval` claim-for-worker variant, if `TaskStore` needs it), `src/broker/main.ts`
- Test: `tests/broker/task-slack.test.ts`, `tests/broker/slack/inbound.test.ts`
- Docs: `AGENTS.md` "Key files" (`task-slack.ts`, `inbound.ts`), `README.md` (the button)

**Interfaces:**

- Consumes: `WorkerSupervisor.canSpawn/spawn` (Task 4a), `WorkerSupervisor.preflight` (Task 4c)
- Produces:
  - `TASK_ACTION = /^agentbus_task_(approve|spawn_ro|cancel)$/`; `TaskClick.action: 'approve' | 'spawn_ro' | 'cancel'`
  - `approvalMessage(task, …, options: { spawnable: boolean })`: the **Spawn Read-Only** button (`action_id: 'agentbus_task_spawn_ro'`, block ID the task ID) sits between Approve and Cancel when `spawnable` (`canSpawn` returned undefined or only a cap refusal when the DM was drawn); never on `batchApprovalMessage`
  - `decideByButton(taskId, 'spawn_ro', userId)` (async for this action): Nick's user ID only (else `not_human`); then, after the click's `ack()` (already first in `inbound.ts`), `await preflight(task)` before any transaction (D-T): a refusal returns `spawn_refused:managed_policy` with the preflight's text for the ephemeral reply (sent through `respond`, whose URL outlives the up-to-30 s check), changes nothing and keeps the DM's buttons; then `canSpawn` again inside the transaction (the task may have been decided or canceled during the check); on a refusal, returns `spawn_refused:<SpawnRefusal>` and changes nothing; else approves, calls `spawn`, mirrors `:robot_face: Nick spawned a read-only worker.`, redraws the DM without buttons
  - `TASK_CLICK_REPLIES` gains one ephemeral line per `SpawnRefusal` (for example `repo_busy`: "A worker is already running in that repo; try again when it's done. The task is unchanged.")

- [x] **Step 1: Write the failing tests:** `the approval DM shows Spawn Read-Only for an eligible task` and `hides it for an unverified platform, a named target, an unmapped project`; `a batched DM has no spawn button`; `a spawn click from anyone but Nick changes nothing`; `a spawn click approves, claims for the worker and spawns once` (a double click spawns once; the second gets `closed`); `a spawn click on a task already approved, canceled or expired spawns nothing`; for each cap, `a spawn click over <cap> leaves the task pending with its buttons and replies with the reason`; `a spawn click under a managed policy approves nothing, keeps the buttons and replies naming the source and setting names` (and the task, thread and events hold neither); `a spawn click whose policy can't be read is refused the same way`; `a task canceled during the policy check spawns nothing`; `toTaskClick reads spawn_ro`; `Approve and Cancel behave as before` (existing tests untouched).
- [x] **Step 2: Run** the files; expected: FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [x] **Step 5: Commit** `Add the Spawn Read-Only button to task approval DMs`.

### Task 6: Turn-boundary hibernation

**Model:** Opus, high. **Branch:** `feat/177-hibernate`. One PR, ~500.

**Files:**

- Modify: `src/broker/service.ts` (`ask` from a worker), `src/broker/mcp.ts` (`ask_human` returns at once for a worker; `wait_for_reply` refused), `src/broker/tasks.ts` (`updateTask` to `input-required` from a worker), `src/broker/workers/supervisor.ts` (hibernate at turn end), `src/broker/task-store.ts` (`dueStuckFlags`)
- Test: `tests/broker/workers/supervisor.test.ts`, `tests/broker/mcp.test.ts`, `tests/broker/task-store.test.ts`
- Docs: `AGENTS.md` "Working rules" (the hibernation exception to holding `ask_human`)

**Interfaces:**

- Produces:
  - `WORKER_HIBERNATE_TEXT` (in `supervisor.ts`), exact copy: "agent-bus: your question is with Nick. End your turn now: don't call wait_for_reply or keep working on anything that depends on the answer. This session resumes with his answer when it comes."
  - `WorkerSupervisor.hibernate(sessionId: string, trigger: 'question' | 'input_required'): boolean`: `running → hibernating` with `resume_trigger`; true and nothing to move when the run is already `hibernating`; for a worker session in any other state the tool is refused with `worker_refused` (D-P), never held
  - At turn end with the run `hibernating`: close the adapter, then `hibernating → hibernated`, `hibernated_at` now, `hibernate_expires_at` now + `WORKER_CAPS.hibernateTtlMs`; if the close fails, still `hibernated` when the CLI exited (exit code recorded in `last_error` as a number only)
  - `dueStuckFlags` skips a task whose holder session's newest run is `hibernating` or `hibernated` (`NOT EXISTS` subquery on `worker_runs_by_session`)

- [x] **Step 1: Write the failing tests:** `a worker's ask_human creates the question and returns WORKER_HIBERNATE_TEXT at once` (no held call: `Notifier.waiting` is 0); `a worker's update_task input-required returns the same text and hibernates`; `a worker's wait_for_reply is refused with it`; `a second ask_human in the same turn returns at once` (`Notifier.waiting` is 0, the run stays `hibernating`, both questions exist); `a worker's ask_human while starting, resuming or hibernated is refused`; `a worker that completes its task after asking ends completed` (`hibernating → completed`); `the turn's end moves hibernating to hibernated with a 24 h expiry and no live adapter`; `a turn that ends with the task completed after asking still completes` (the trigger is dropped); `dueStuckFlags skips a task held by a hibernated worker` and `still flags it once the run is failed`; `a desktop session's ask_human still holds` (unchanged).
- [x] **Step 2: Run** the files; expected: FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [x] **Step 5: Commit** `Hibernate read-only workers at the turn boundary`.

### Task 7: Auto-resume

**Model:** Opus, high. **Branches:** see the split.

**Split into PRs** (the whole task is about 950 lines):

- **7a, resume (~550, one PR):** wake listening, collecting the inputs, `session/load` and the resumed turn; queued input for a running worker (D-Q).
- **7b, failures (~450, one PR):** retries, the failure DM and `failed`; a start refused with a `refusal` kind fails at once (D-T).

**Files:**

- Modify: `src/broker/questions.ts` (`Notifier.onNotify`), `src/broker/store.ts` (`DeliveryVia` gains `'worker_resume'`), `src/broker/workers/acp-adapter.ts` and `types.ts` (resume framing), `src/broker/workers/supervisor.ts`, `src/broker/task-slack.ts` (failure line, 7b)
- Test: `tests/broker/workers/supervisor.test.ts`, `tests/broker/workers/acp-adapter.test.ts`, `tests/broker/questions.test.ts`
- Docs: `AGENTS.md` "Key files"

**Interfaces:**

- Consumes: `Questions.takeOutcome/untakeOutcome`, `Inbox.take/confirm/untake`, `TaskInbox.take/untakeIds/confirmStop`; (7b) `WorkerFailure` reason `'refused'` and its `refusal` kind (the managed-policy check and `assertWorkerEnvForced`, Task 4c)
- Produces:
  - `Notifier.onNotify(listener: (sessionId: string) => void): () => void`
  - `type WorkerInput = { from: 'verified-human'; kind: 'answer' | 'expired' | 'reply'; text: string } | { from: 'agent'; session: string; text: string }`
  - `CliWorkerAdapter.resume(inputs: readonly WorkerInput[], onUpdate?): Promise<WorkerTurnResult>` (on `AcpWorkerAdapter`): one `session/prompt` whose text frames each input per D-K, with `frameBrief`'s untrusted framing for `agent` inputs
  - `WorkerSupervisor` listens through `onNotify`; a wake for a session whose run is `hibernated` (or reaches it, Review Focus 1) starts a resume on the next microtask, coalescing wakes until the resume has taken its inputs. It checks the caps first (D-M): a blocked resume takes nothing and waits for the tick. Then it takes every pending input (`via: 'worker_resume'`), before any move: an empty take does nothing at all (no move, no event, no process, no attempt; D-P). Otherwise `hibernated → resuming`, `start({ …, resumeSessionId })`, then, if the task is `input-required`, move it to `working` (holder unchanged), `resuming → running`, `resume(inputs)`. The inputs stay taken but unconfirmed through the resumed turn: they are confirmed only when that turn ends (`end_turn`, or the run reaching `hibernating` or a final state through the worker's own call), and untaken whenever the start throws or the turn fails, so a retry (7b) prompts with the same inputs, framed as a re-send of input already sent in a turn that failed (so a worker that acted on them doesn't repeat side effects), and Nick's answer is never lost
  - (7b) a failed resume: `resume_attempts + 1`; at most `WORKER_CAPS.maxResumeAttempts` (2) retries, each on the next tick, back to `hibernated` between them; then `failed`, the task failed, and a task-thread line plus DM: "The worker for `<task title>` couldn't resume. Take it over locally: `node scripts/resume-worker.ts <taskId>`" (no session ID). A resume whose `start` throws a `WorkerFailure` with a `refusal` kind skips the retries (D-T): `resuming → failed` at once, `resume_attempts` unchanged, the inputs untaken, and the same line and DM, with the reason recorded as Task 4c records it. Any other `'refused'` start is retried like any failure

- [x] **Step 1 (7a): Write the failing tests:** `Nick's answer resumes the exact session with the answer framed as verified-human` (the fake adapter sees `resumeSessionId` equal to the stored one); `an expired question resumes with the expired input`; `a thread reply resumes`; `a creator send_message resumes, framed as untrusted`; `two wakes in one tick resume once with both inputs`; `a wake during hibernating resumes once the run is hibernated`; `a wake for a running worker is held until its turn ends, then runs one more turn`; `a resume blocked by a cap waits without counting an attempt`; `cancel during resuming ends canceled and a later wake does nothing`; `a failed start untakes the inputs` (they're still pending afterwards); `a cap-blocked resume takes no inputs, and the tick's later resume gets them`; `a wake whose take is empty changes nothing` (the run stays `hibernated`, no `worker.resuming` event, no adapter started, no attempt counted); `a resume moves an input-required task back to working, so an end_turn without update_task completes it`.
  - Built (7a) with one change to D-H: each resume reissues the worker session's key (`BusService.reissueWorkerKey`) instead of reusing it, since the broker keeps only its hash and a hibernated run must still resume after a broker restart (Review Focus 5); the closed process's key stops working. A wake also ends a `hibernated` run whose task was canceled (key revoked), closing the gap Task 6 left.
- [x] **Step 1 (7b):** `a failing resume is retried twice, then fails the run and the task` (once with a start that throws, `resuming → hibernated`, and once with a first prompt that rejects `WorkerFailure`, `running → hibernated`); `the failure line and DM hold the resume-worker command and no session ID`; `a resume that succeeds on retry clears nothing it shouldn't` (`resume_attempts` stays counted); `a resumed turn that fails mid-turn untakes its inputs and the retry prompts with the same inputs, framed as a re-send` (Nick's answer reaches the retried turn); `inputs are confirmed only when the resumed turn ends`; `a resume refused by the managed policy fails at once without a retry or an attempt` (one start, no `resuming → hibernated`, `resume_attempts` 0, inputs untaken, no source path or setting name stored); `a resume refused by assertWorkerEnvForced fails the same way`; `a resume whose repo folder is gone is retried as usual` (`'refused'` without a `refusal` kind).
- [x] **Step 2: Run** the files; expected: FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [x] **Step 5: Commit** `Resume hibernated workers on Nick's answer or a creator message`.

### Task 8: Hibernation expiry and broker-restart reconciliation

**Model:** Opus, high. **Branch:** `feat/177-expiry-reconcile`. One PR, ~550.

**Files:**

- Modify: `src/broker/workers/supervisor.ts` (`tick` expiry, `reconcile`), `src/broker/task-slack.ts` (the expiry DM), `src/broker/slack/inbound.ts` (its buttons), `src/broker/main.ts` (`reconcile` before Slack connects)
- Test: `tests/broker/workers/supervisor.test.ts`, `tests/broker/task-slack.test.ts`, `tests/broker/slack/inbound.test.ts`
- Docs: `AGENTS.md` "Key files"

**Interfaces:**

- Produces:
  - `WORKER_ACTION = /^agentbus_worker_(resume|release|cancel)$/` (block ID the run ID); `workerExpiryMessage(task: TaskRecord, run: WorkerRunRecord)`: "The worker for `<task title>` has waited 24 h for an answer." with **Resume**, **Release** and **Cancel**
  - `WorkerSupervisor.tick()` sends the expiry DM once per run (`hibernate_expires_at` passed and no DM yet; recorded with a `worker.expiry_dm` event)
  - `WorkerSupervisor.decideExpiry(runId, action, userId): 'resumed' | 'released' | 'canceled' | 'closed' | 'not_human'`: **Resume** resumes with the input "Nick asks you to carry on without an answer"; **Release** ends the run `canceled`, revokes the key and puts the task back in its pool (`working` or `input-required` → `submitted`, holder cleared, as the stuck-flag Release does for both held states); **Cancel** cancels the task and the run
  - `WorkerSupervisor.reconcile(): { failed: number; kept: number }` per D-R, run once at broker start

- [x] **Step 1: Write the failing tests:** `the expiry DM is sent once when hibernate_expires_at passes`; `a run that expired while the broker was down gets its DM on the first tick`; `a late answer after the expiry DM still resumes`; `Resume`, `Release` and `Cancel` each do what they say, only for Nick, and only while the run is still hibernated (`closed` otherwise); `reconcile fails starting, running and resuming runs and their tasks`; `reconcile fails hibernating runs and revokes their keys`; `Release puts an input-required task back in its pool`; `reconcile keeps hibernated runs`; `reconcile revokes the keys of every run it fails`; `reconcile untakes the worker_resume inputs of the runs it fails`.
  - Built with these additions: the expiry DM goes out once per 24 h wait, not once per run (a worker that asks again after a late answer gets a new expiry and could otherwise wait unseen), and not at all while input already waits on a cap; Resume is stored as an inbox input from Nick, so a cap-blocked resume, a retry or a restart keeps it; clicks count only once that wait's DM went out, and `decideExpiry` takes that wait's expiry from the button as a fourth argument, so an old DM never decides a later wait; the DM is redrawn when the run moves on or fails, and Nick's reply under it is an input; the tick retries a run `reconcile` couldn't fail.
- [x] **Step 2: Run** the files; expected: FAIL.
- [x] **Step 3: Implement.**
- [x] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [x] **Step 5: Commit** `Expire hibernated workers and reconcile runs on restart`.

### Task 9: `scripts/resume-worker.ts` and the T14 sweep

**Model:** Opus, high (security). **Branch:** `feat/177-resume-script`. One PR, ~500 (the T14 sweep runs a whole fake lifecycle).

**Files:**

- Create: `scripts/resume-worker.ts`, `tests/scripts/resume-worker.test.ts`, `tests/broker/workers/t14.test.ts`
- Modify: `package.json` (`"resume-worker"` script), `knip.json` if it needs the entry
- Docs: `README.md` (local takeover), `AGENTS.md` "Key files"

**Interfaces:**

- Consumes: `WorkerRunStore.cliSessionId`, `resolveWorkerCommand('claude')` (#175 `exe-resolve.ts`; its `extraEnv.CLAUDE_CODE_EXECUTABLE` is the checked `claude.exe`)
- Produces:
  - `node scripts/resume-worker.ts <taskId>`: opens the broker database read-only; takes the task's newest run; refuses (exit 2, a reason, no session ID) unless it is `failed`, `canceled` or `completed` (a `hibernated` run needs **Release** first, so the broker can't resume it at the same time); then starts that `claude.exe` with `--resume <id>` in `repo_root`, `shell: false`, `stdio: 'inherit'`, and `process.env` minus `AGENT_BUS_WORKER_HOOK_SKIP` (P5-6), so the interactive session gets its hooks and a normal bus identity
  - It isn't a worker (D-T): it opens Nick's own interactive session, so it doesn't force connectors off (`WORKER_FORCED_ENV`) or run the managed-policy check.
  - `buildResumeCommand(run, cliSessionId, env): { file: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv }` (tested without spawning)

- [ ] **Step 1: Write the failing tests:** `buildResumeCommand strips AGENT_BUS_WORKER_HOOK_SKIP in any case`; `uses repo_root and --resume`; `the script refuses a hibernated, running or unknown run without printing a session ID`; `the script refuses a task ID that isn't one` (shape check before the database); and in `t14.test.ts`, after a full fake run through spawn, hibernate, resume, expiry DM and failure: `cli_session_id appears in no event, outbox row, log line, list_agents card, task result or thrown error`.
- [ ] **Step 2: Run** the files; expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the files (PASS), then `npm run check` and `npm run guards`.
- [ ] **Step 5: Commit** `Add the local worker takeover script`.

### Task 10: Live check and the #177 docs

**Branches:** see the split.

**Split into PRs:**

- **10a, live suite (~450, one PR; Opus, high):** `tests/live/read-only-worker.live.ts` in #175's `npm run test:live` suite: a real supervisor, store and Claude worker (no Slack: a recording `TaskSlack` stand-in) in a scratch repo listed as the only worker repo, running a task whose brief makes the worker call `ask_human`. It checks: the run hibernates with no live PID from the worker tree (the Job Object's process list); an answer through `Questions` resumes the same CLI session (the worker repeats a word from before the hibernation) and the task ends `completed` with the result; a `session/request_permission` was answered `reject_once` at least once (the brief asks for a file write); the T14 sweep of Task 9 holds over the live run. Its timeouts allow for the managed-policy reader's start time (up to 30 s per start and resume, D-T) on top of the stretch limits, which start only when the adapter is ready (D-Q).
- **10b, live check with Nick and the docs (~250; Sonnet, high):** run the Wave 2 live check with Nick in Slack: he clicks **Spawn Read-Only** on a PR-review task for the scratch repo, answers the worker's question in Slack, and the task ends `completed`; check `0` live worker PIDs while hibernated and no stuck flag. Record the result under "Wave live checks" in `docs/phase-5.md`, copy D-G to D-T into its decisions, update its status lines, `docs/design.md`'s phase table, `README.md` (status, changelog) and `AGENTS.md` ("Planned for Phase 5" no longer lists #177's part). Open the follow-up issue for the `agy` and `copilot` rows (D-G), and ask Nick in the PR whether it closes #177.

- [ ] **Step 1 (10a): Write the live test**; run `npm run workers:install`, then `npm run test:live -- read-only-worker`; expected: PASS. It isn't in CI; paste its summary line into the PR body.
- [ ] **Step 2 (10a):** `npm run check` and `npm run guards`; commit `Add the live read-only worker check`.
- [ ] **Step 3 (10b):** run the check with Nick; record it and the docs; `npm run check`; commit `Record the Wave 2 read-only worker live check`.

## Not in this plan

- `agy` and `copilot` workers: they wait on #174's remaining spikes and then a follow-up issue (D-G); their profiles stay unverified here.
- **Spawn Edit Worker**, worktrees, `worker_approvals` and remote approvals: Wave 3 (#178, #179).
- Typed review tasks and auto-approval (#200).
