# Codex integration implementation plan

> **For agentic workers:** After independent plan review and maintainer approval, use
> `subagent-driven-development` or `executing-plans` per [local rules](README.md).
> Steps use checkbox (`- [ ]`) syntax. Track delivery in issues.

**Goal:** Route implementation to Codex, Claude and Antigravity by task fit and
available capacity. Graduate Codex from attended sessions to supervised
read-only work and finally isolated edits, with separate enablement decisions.

**Architecture:** Keep one Codex platform identity. Put native Codex App Server
behind the existing `CliWorkerAdapter` contract if a Windows spike proves
isolation and resume. Keep ACP for existing adapters. Share the supervisor,
human dispatch, run store and tool policy across transports.

**Tech Stack:** Node 24, TypeScript, Zod, node:sqlite, Vitest, Windows Job Objects,
Codex CLI over local stdio.

**Spec:** Proposed amendments to [Phase 5](../phase-5.md) P5-2 and P5-5 below.
[Phase 4](../phase-4.md) governs interactive approval. Build on the
[adapter](2026-12-10-phase-5-wave-2-worker-adapter.md) and
[supervisor](2026-12-12-phase-5-wave-2-read-only-workers.md) plans.
This draft grants no production access.

## Baseline at b10816f

| Area                 | Present                                                                                                                                                            | Gap                                                                                                                                                              |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Attended             | `src/shared/platform.ts` includes Codex. `service.ts` handles context and Stop. Registration, Slack question and verified reply, agent and task listings observed. | Verify Desktop and CLI separately for claims, replies, leases, restart and idle recovery. Approved tasks can sit idle (#202).                                    |
| Capacity             | `src/broker/codex-limits.ts` polls App Server independently of active sessions. `budget.ts` tracks windows.                                                        | Cards show the tightest window. The parser reads primary and secondary under `rateLimits`. Check additional limit groups and freshness before automated routing. |
| Interactive approval | Own MCP names recognized. Codex shell and edit sets empty in `approval-tier.ts`.                                                                                   | #167 deferred. Verify in-app and Slack races including #181 before broadening scope.                                                                             |
| Workers              | #175 shipped the adapter contract. #177 has repo checks, run storage and bridge identity through Task 3a (#236).                                                   | Codex absent from `WORKER_PLATFORMS`. Only Claude has a verified profile. #228 tracks the other ACP profiles. Task 3b policy and Tasks 4–10 remain.              |
| Dispatch             | Human-approved cross-platform work and manual briefs exist.                                                                                                        | #189 covers scheduling. #200 review automation has separate authorization. #179 edit isolation is pending.                                                       |

## Global constraints

- Amend P5-2 to make attended Codex a peer for implementation. Preserve existing
  Copilot availability, reviewer rules, same-platform task restrictions and
  human approval. Eligibility for one mode never implies another.
- Amend P5-5 to permit a native transport behind the shared interface only
  after evidence below. The present fallback condition depends on Claude
  failing. Successful Claude ACP tests cannot qualify Codex.
- Keep every launch opt-in. No automatic reviewer enrollment, paid API fallback,
  extra credits, global hook changes or production restarts in the pilot.
- Use a disposable project and synthetic data. Keep credentials, account
  details, transcripts, raw tool inputs and private paths out of tracked files.
  Treat agent output as untrusted. Enforce restrictions in the broker.
- One issue and PR per independently testable change. Estimates include docs
  and tests. At each green commit compare with the base and stop near 400
  changed lines for a split decision. Run `npm run check` before each commit.
  Record live evidence separately from fixture results. No live accounts in CI.
- Have a separate reviewer compare the plan, code and specs before execution.
  Resolve findings and record date and blocker count in the phase doc. Update
  the plan index and release notes with the first approved work PR.

## Review focus

1. Desktop closes without SessionEnd. A lease must eventually expire (A).
2. A fresh five-hour reading can mask an exhausted second window (B).
3. An app answer can race a delayed Slack button (C).
4. A resumed thread can load different tools or a different workspace (D, F).
5. A repeated approval or late reply can launch a second run (G, H).

## Sequence and ownership

The coordinator opens scoped issues and records pilot results. An attended
worker owns A, B and the routing proposal. A second worker can run D in a
separate worktree after its live test is authorized. Keep #177 Task 3b moving
on its own branch. Coordinate the factory boundary before its Task 4a. Only
one writer owns that boundary. Schedule C separately with a human present.

For every PR, record the assigned model, effort and issue branch in the brief.
For A–D live checks, write expected failures and passing observations first.
Reproduce code defects with a failing fixture before any fix. Never force an
unsafe live failure for the sake of a red test.

### E0. Extract the shared factory before #177 Task 4a (100–180 lines)

**Files:** move the entry point from `src/broker/workers/acp-adapter.ts` to
`src/broker/workers/factory.ts`. Update imports, the factory test and the
[supervisor plan](2026-12-12-phase-5-wave-2-read-only-workers.md) D-G and Tasks 4a–4c.

- [x] Pin existing verified, unverified and unknown-platform behavior in
      `tests/broker/workers/create-worker-adapter.test.ts`. Run that file with
      `npx vitest run` against the proposed exports and confirm missing exports.
- [x] Export `isVerifiedWorker(platform: Platform): platform is WorkerPlatform`
      and `type AdapterFactory = (platform: WorkerPlatform) => Promise<CliWorkerAdapter>`.
      Keep the existing async factory signature. Use the predicate in adapter creation and
      keep the final pre-spawn policy check. Supervisor admission is tracked in
      [#177 Task 4a](https://github.com/nickmagruder/agent-bus/issues/177).
- [x] Repeat the suite and typecheck. Commit before supervisor integration.
      This extraction needs no Codex registration or transport approval.

[#239](https://github.com/nickmagruder/agent-bus/issues/239) shipped in
[#252](https://github.com/nickmagruder/agent-bus/pull/252). The merged PR
records 2,237 local tests and 14 Windows live ACP tests passing.

### A. Verify attended operation and publish the routing decision (120–200 lines)

**Files:** `docs/phase-5.md`, `README.md`, `tests/broker/hooks.test.ts`,
`tests/broker/tasks.test.ts`, `tests/broker/leases.test.ts`.
**Interface:** existing named and pool task APIs, one `codex` identity per session.

- [x] Record P5-2 and the conditional P5-5 proposal. Leave review eligibility alone.
- [ ] Synchronize external routing policy in its own rules PR after verification.
- [ ] Run a harmless cross-platform task once per surface. Verify registration,
      trust labels, claim exclusivity, progress, human answer, completion and
      Stop delivery against broker events. Test manual inbox recovery.
- [ ] Close and reopen each client. Verify lease release on observed SessionEnd,
      otherwise expiry and safe reacquisition. Confirm same-platform refusal.
- [ ] For gaps, first reproduce in the named suite, run `npx vitest run tests/broker/hooks.test.ts tests/broker/tasks.test.ts tests/broker/leases.test.ts`,
      and isolate fixes in follow-ups. Commit the capabilities matrix and
      approved phase text. Route only verified attended paths.

### B. Verify quota-aware selection (150–250 lines, #189)

**Files:** `src/broker/codex-limits.ts`, `src/broker/budget.ts`,
`tests/broker/budget.test.ts`, `tests/broker/list-agents.test.ts`.
**Interface:** preserve `parseRateLimits(result: unknown): BudgetWindow[]`.
Use [App Server](https://learn.chatgpt.com/docs/app-server) schemas from the
installed version. Record only applicable quota windows and observation times.

- [ ] Add fixtures for primary plus secondary, map-only, mirrored entries,
      missing resets, unknown groups, malformed input and stale data. Assert
      no double counting, no account fields and no stale value shown as fresh.
- [ ] Run `npx vitest run tests/broker/budget.test.ts tests/broker/list-agents.test.ts`.
      Extend parsing only for demonstrated gaps. Preserve distinct applicable
      limits with equal durations. Keep unrelated model pools separate.
      In `budget.test.ts` verify the stored rows after `BudgetStore.record`.
      Use stable group-qualified window names for distinct applicable groups,
      merge mirrored entries and flag incomplete coverage at the window cap.
- [ ] Repeat the suite. Compare the card with a contemporaneous CLI reading.
      Commit verified window handling. Give #189 a separate visibility issue
      if the coordinator cannot obtain all applicable windows.
- [ ] Pilot three comparable attended tasks. Record model, effort, elapsed
      time, quota before and after, concurrent use, completion and rework.
      Choose by capability first, then projected headroom through reset
      including in-flight work. Report unknown data. Never infer capacity
      from subscription price. Reserve room for the coordinating session.

### C. Qualify optional interactive approvals (100–200 lines, #167)

**Files:** `docs/phase-4.md`, `src/broker/approval-tier.ts`,
`tests/broker/approval-tier.test.ts`, `tests/broker/approvals.test.ts`.
**Interface:** existing PermissionRequest handling and platform flag.

- [ ] With explicit permission for a temporary flag change and restart, save
      prior settings. Run #167 cases plus timeout, disconnect, late response,
      local denial and duplicate clicks. Check the final displayed state (#181).
- [ ] Restore settings after the trial even on failure. If local decisions
      are blocked or summaries incomplete, keep the affected path disabled.
- [ ] Before any allowlist proposal, pin observed complete summaries and
      deny-only cases in tests. Run `npx vitest run tests/broker/approval-tier.test.ts tests/broker/approvals.test.ts`
      before and after. Commit sanitized evidence separately from any change
      requiring approval. This gate is independent of read-only launch.

### D. Prove native transport feasibility (200–320 lines)

**Files:** create `docs/spikes/codex-app-server.md` and
`scripts/spike-codex-app-server.ts`. Reuse `src/broker/workers/spawn.ts`.
**Interface:** local stdio initialize, initialized, thread/start, turn/start,
turn/interrupt and thread/resume. Verify methods against the installed CLI.

- [ ] Run on Windows outside CI. Verify the exact executable and version
      under the Job Object helper. Capture sanitized protocol shapes only.
      Start with a disposable empty `CODEX_HOME` and existing OS-backed login
      if available. Fail if authentication needs copied credentials, API keys
      or inherited personal configuration. Never sign out the attended user.
- [ ] Require proof that scoped bridge credentials can travel via an in-memory
      stdin RPC parameter directly into the designated MCP child environment.
      Reject files, argv, worker environment, prompt or transcript delivery.
      If no supported route exists, stop here and request a separate design.
      Use canaries only. A successful model turn alone cannot pass this gate.
- [ ] Establish safe startup before any tool can run. Inspect effective
      configuration with `config/read` and verify active tools, policy layers
      and overrides before each thread start or resume. Refuse unknown or
      conflicting settings and any uncontrolled startup side effects.
- [ ] Define a pass/fail matrix before running. Use synthetic canaries and a
      fake bridge. Prove a missing required bridge prevents start and resume.
- [ ] Run `node scripts/spike-codex-app-server.ts` only in an approved isolated
      environment. Verify subscription authentication under stripped env,
      approved model and effort, no inherited plugins or other MCP servers,
      no recursive hooks, read-only filesystem and restricted network.
- [ ] Verify only the bridge receives its scoped identity. Check child
      environment, process arguments, logs and saved thread state for
      canaries. Confirm cancellation and process-tree teardown. Restart,
      resume the original thread and recheck all restrictions.
- [ ] Commit sanitized results. Any unproved restriction blocks E1–H.
      If native isolation fails, retain attended routing and return for an
      architecture decision. Evaluate third-party ACP separately after vetting.

### E1. Register disabled Codex support after D and E0 (250–370 lines)

**Files:** `src/shared/platform.ts`, `src/shared/child-env.ts`,
`src/broker/exe-resolve.ts`, `src/broker/workers/{profiles,acp-adapter,types}.ts`,
`src/broker/workers/factory.ts`, `tests/broker/workers/create-worker-adapter.test.ts`.
**Interface:** extend E0's factory without changing its signature.

- [ ] Pin refusal of Codex while disabled, unknown platforms and unverified
      ACP profiles. Confirm verified Claude still starts through ACP.
- [ ] Run `npx vitest run tests/broker/workers/create-worker-adapter.test.ts`.
      Separate ACP-only profiles from the worker union. Cover exhaustive
      environment and executable maps. Do not make union membership a launch grant.
- [ ] Require an explicit absolute `AGENT_BUS_CODEX_EXE` for the pilot.
      Fail on shims, missing paths or versions outside the exact tested list.
      Never fall back to quota-reader discovery. Add Codex entries to
      `WORKER_EXTRA_KEYS` and `WORKER_FORCED_ENV`. Force the isolated home
      proven in D per run and test that caller overrides cannot replace it.
- [ ] Check run-store decoding and existing database compatibility. Repeat
      the suite and typecheck. Commit the factory with Codex still disabled.

### F. Implement the native adapter behind the gate (three PRs)

**Files:** create `src/broker/workers/codex-rpc.ts`, `codex-adapter.ts` beside
it and matching tests under `tests/broker/workers/`. Consume `types.ts`.

- [ ] F1 (240–340 lines). Use a fake stdio server to test fragmented frames,
      invalid JSON, unsolicited requests, cancellation, timeout and exit.
      Run `npx vitest run tests/broker/workers/codex-rpc.test.ts` red then
      green. Extract bounded framing from `jsonrpc.ts` for both readers.
      Keep mandatory JSON-RPC 2.0 headers for ACP. Codex omits the header
      on the wire. Test each dialect against the other's frames and retain
      `RPC_LIMITS` and fatal parsing behavior. Bound input, validate messages, reject unexpected permissions
      and reap the job. Commit protocol handling.
- [ ] F2a (160–240 lines). Test policy construction and refusal in
      `tests/broker/workers/codex-policy.test.ts` before implementing
      `src/broker/workers/codex-policy.ts`. Derive read-only access, restricted
      network, no approval escalation and bridge-only tools from the stored
      mode and approved repo. Bind to the recorded task, model and effort.
      Recompute on resume. Refuse unavailable or inconsistent evidence.
      Apply D's effective configuration checks on every launch and resume.
      Pin broker values on thread/start, thread/resume and every turn/start
      using supported fields at each layer. Reject extra overrides and
      unverified effective settings. Repeat the suite and commit separately.
- [ ] F2b (260–380 lines). Implement `CodexAdapter implements CliWorkerAdapter`.
      Map start to a new or resumed thread, prompt to a single turn, cancel
      to interrupt and close to verified cleanup. Have the supervisor persist the returned
      thread identifier in `worker_runs.cli_session_id`. Require matching
      task, repo, model, effort and policy on resume. Fail on mismatch.
- [ ] Run `npx vitest run tests/broker/workers/codex-adapter.test.ts` before
      and after implementation. Cover refused model, missing bridge,
      permissions, changed workspace, partial output and exactly one terminal
      result. Commit without exposing a spawn button.

### G. Pilot supervised read-only work (two PRs, #177 and #202)

**Files:** planned `src/broker/workers/supervisor.ts`, `src/broker/task-slack.ts`,
`src/broker/workers/run-store.ts`, corresponding broker tests and `docs/phase-5.md`.
**Interface:** supervisor selects the approved task platform through E0 and E1.
Preserve the human-approved mode, model, effort and repo through resume.

- [ ] G1 (200–300 lines). After #177 policy, supervisor and D2 controls land,
      test duplicate click, competing claim, quota refusal, missing policy
      and disabled adapter. Run `npx vitest run tests/broker/workers` red
      then green. Commit opt-in read-only dispatch with no automatic reroute.
- [ ] G2 (200–300 lines). After #177 resume and restart handling, test one
      verified reply resumes exactly once, late replies do nothing and
      failure releases capacity. Repeat the worker suite and task Slack tests.
- [ ] Resolve relevant #237 flakes before sign-off. In an approved test repo
      demonstrate a cold launch, question, hibernation, restart, answer and
      completion with unchanged files and no surviving process. Commit results.
      Disable new launches on failure and reconcile outstanding runs.

### H. Qualify edits separately (#178 and #179)

**Files:** `docs/phase-5.md`, `src/broker/workers/types.ts`,
`src/broker/workers/codex-adapter.ts`, supervisor and associated tests.
**Interface:** adopt #179's workspace-edit contract only after it lands.

- [ ] H1 (150–250 lines). Document native permission events against #178.
      Require a dedicated worktree, explicit human authorization, bounded
      writes and the common approval policy. Unknown requests must fail closed.
- [ ] H2 (250–380 lines). Write failing tests for out-of-tree writes,
      expired or repeated decisions, cancellation and recovery. Implement
      only after separate security review. Run `npx vitest run tests/broker/workers`
      and verify a disposable edit changes only the approved worktree.
- [ ] Commit the gated integration. Obtain explicit approval to enable.
      On regression disable edits independently and preserve work for inspection.
      Automated PR review remains a separate decision under #200.

## Release decision

Record each capability as unverified, verified or disabled by client version.
Keep the last verified mode available if a later gate fails. A successful
pilot requires accounted quota, one owner per task, exactly one terminal
result, no leaked credentials and no unauthorized changes. A worker failure
must leave an actionable task for a human, never silently retry with more access.
