# Typed Review Tasks Auto-Approval Implementation Plan (#200)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **One task per session.** Each task (or sub-task) is sized for a fresh executor in its own session and worktree, with one PR per task.
>
> **Review gate before executing:** per [`docs/plans/README.md`](README.md), a separate session reviews this plan and the code it touches read-only before Task 1 starts. This plan's PR review serves as that gate.
>
> **Committed apart from its work (exception to `docs/plans/README.md` "Committing"):** Nick approves this plan before any implementation code, so it lands in its own plan-only PR first.

**Goal:** Auto-approve and auto-run cross-platform PR review tasks that match a strict, broker-verified read-only shape, with capacity-ranked reviewer fallback, `fyi` digest visibility, and headless read-only worker dispatch (including cross-platform Claude fallback without a `start_session` card).

**Architecture:** Add migration v17 (`tasks.kind`, `tasks.review_json`, `tasks.auto_approved`), a dedicated `AGENT_BUS_REVIEW_REPOS` allowlist, and live GitHub PR + review lookups in `src/broker/github.ts`. A pure evaluator (`src/broker/review-tasks.ts`) builds the fixed read-only title and brief and enforces every auto-approval rule fail-closed; a router (`src/broker/review-router.ts`) ranks cross-platform fallback candidates by unrounded quota headroom across live sessions and (once `#177` lands) `WorkerSupervisor` read-only workers, recording every decision in the audit log and daily `#agents` `fyi` digest.

**Tech Stack:** Node 24 (type stripping), TypeScript, `zod`, `node:sqlite`, Vitest, GitHub REST over `fetch`, `#175` `AcpWorkerAdapter`, `#177` `WorkerSupervisor`.

**Spec:** Issue [#200](https://github.com/nickmagruder/agent-bus/issues/200) (including the 2026-12-10 scope note and 2026-12-16 observation), within [`docs/design.md`](../design.md) and [`docs/phase-5.md`](../phase-5.md). Builds on [`2026-12-12-phase-5-wave-2-read-only-workers.md`](2026-12-12-phase-5-wave-2-read-only-workers.md) (`#177`).

## 2026-12-16 Observation: What Approved `t-a623e1` and `t-a74e5f`

- **Code check:** The only callers of `TaskStore.decideApproval` in `src/broker/` are `TaskSlack.applyDecision` (`src/broker/task-slack.ts`, invoked solely from Slack Approve/Cancel button handlers `decideByButton` and `decideBatchByButton`, both gated on `userId === this.humanUserId` and writing `by: "nick"`) and `TaskSlack.tick` (which only writes `'expired'` as `by: "agent-bus"`). The `#198` approval allowlist (`src/broker/approval-tier.ts`) governs Phase 4 held `PermissionRequest` hooks (`/approval`, `approvals` table) and never touches Phase 3 tasks (`tasks` table).
- **Broker audit record check:** Both `t-a74e5f` (created `2026-12-16T18:50:32Z`, approved `18:50:49Z`, +16.8 s) and `t-a623e1` (created `2026-12-16T18:52:33Z`, approved `18:52:47Z`, +13.6 s) had individual Slack approval DMs and recorded `task.approval` audit events with `{"from":"pending","to":"approved","by":"nick"}`. Nick approved both via Slack buttons; nothing auto-approved them.
- **Scope impact & follow-up:** None of `#200` is live today. The full `#200` scope remains unbuilt; post this confirmation on `#200` now, and track the companion `clankers` `standards/git.md` ("Ask as a typed review task") update once Task 2b ships.

## PR Split, Dependencies, and Version Rules

One task per PR, branched from `origin/main` after its prerequisite merges. Each PR stays well under clankers `standards/orchestrator.md` "PR size" (~400 changed lines excluding lockfiles; tests and docs count) with headroom for review fixes.

| Task | Branch                             | Estimate (lines) | Dependency / Status                                                    | Version bump & changelog |
| ---- | ---------------------------------- | ---------------- | ---------------------------------------------------------------------- | ------------------------ |
| 1    | `feat/200-review-schema-github`    | ~320             | **Can ship now**                                                       | PATCH + README changelog |
| 2a   | `feat/200-review-evaluator`        | ~260             | After Task 1 (**can ship now**)                                        | PATCH + README changelog |
| 2b   | `feat/200-typed-review-wiring`     | ~320             | After Task 2a (**can ship now**)                                       | MINOR + README changelog |
| 3    | `feat/200-review-audit-digest`     | ~340             | After Task 2b (**can ship now**)                                       | PATCH + README changelog |
| 4a   | `feat/200-review-initial-fallback` | ~290             | After Task 3 (**can ship now**)                                        | PATCH + README changelog |
| 4b   | `feat/200-review-deadline-router`  | ~320             | After Task 4a (**can ship now**)                                       | PATCH + README changelog |
| 5    | `feat/200-review-workers`          | ~360             | **Blocked on `#177` (`WorkerSupervisor`, Tasks 3b–4c)**; `#175` merged | PATCH + README changelog |
| 6    | `docs/200-review-docs`             | ~220             | After Tasks 1–5                                                        | PATCH + README changelog |

- **Version & changelog rule (every PR):** Bump `package.json`, `package-lock.json`, `README.md` (`**Version:**`), and `SERVER_INFO.version` in `src/broker/mcp.ts` together, and add one dated bullet under `### YYYY-MM-DD` (local `America/Los_Angeles` date) in `README.md`. Use `Part of #200` in PR bodies for Tasks 1–5; Task 6 uses `Closes #200` if Nick agrees.
- **Size gate:** At each green commit (`npm run check` and `npm run guards`), run `git diff --shortstat origin/main...HEAD -- . ':(glob,exclude)**/package-lock.json'`. Over ~400, push the green commit, stop, and report the count.

## Done-When Mapping (#200)

| `#200` Done-when box                                                                            | Owning task                    |
| ----------------------------------------------------------------------------------------------- | ------------------------------ |
| Matching review task delivered without Nick; any rule failure waits for Nick; refuse-case tests | Tasks 1, 2a & 2b               |
| No live target session → broker-spawned headless read-only worker posts one marked review       | Task 5                         |
| Claude fallback runs as a broker worker with no `start_session` card (cross-platform only)      | Task 5                         |
| Full queue, missing worker, quota > 80%, or review deadline advances fallback; steps recorded   | Tasks 4a, 4b & 5               |
| Every auto-approval reaches `fyi` digest; only a fully failed order notifies Nick               | Tasks 3, 4a & 4b               |
| Each auto-approval stores its audit record                                                      | Tasks 1 & 3                    |
| Docs (`docs/design.md`, `docs/phase-5.md`, `README.md`) and changelog updated                   | Task 6 (plus per-PR changelog) |

## Global Constraints

- **Allowlist isolation:** `AGENT_BUS_REVIEW_REPOS` is a dedicated comma-separated `owner/name` list validated with `REPO_PATTERN`. Empty or unset means no repo is allowlisted (fail-closed). Never reuse `AGENT_BUS_DIGEST_REPOS` or `AGENT_BUS_WORKER_REPOS`.
- **No free-text brief or title path:** Auto-approval runs only when `kind === 'review'` with structured `{ repo, prNumber, headSha }`, `mode === 'read_only'` (or omitted), `target.project === projectSlug(repoName)`, and no caller-supplied `title` or `brief`. Any caller-supplied `title`, `brief`, `mode: 'workspace_edit'`, or project mismatch falls back to pending Nick approval (using the broker-built title/brief when omitted so `NOT NULL` columns stay populated). `create_tasks` refuses `kind: 'review'` (`bad_option`).
- **Author identity & no self-review:** Author platform comes solely from the creator's authenticated session registration (`caller.platform`), never from tool arguments (optional `Co-Authored-By` mismatch logging and optional Orchestrator-lock refusal stay opt-in follow-ups). Same-platform requests remain refused by `resolveTarget`; cross-platform Claude worker fallback is strictly forbidden when `authorPlatform === 'claude'` (2026-12-10 scope note).
- **Live SHA verification & TOCTOU safety:** Auto-approval requires a live GitHub check confirming `state === 'open'` and exact 40-lowercase-hex `headSha` match. Network errors, 4xx/5xx, closed/merged PRs, or SHA mismatches fail closed to pending Nick approval. All cap, target, and parent checks run inside one post-fetch SQLite transaction.
- **Honest receiver notices:** Auto-approved reviews never emit `"Nick approved..."`; keep `'approved'` in `task_inbox.notice` (matching migration v8's `CHECK` constraint without a table rebuild) and pass `autoApproved` into `noticeText(notice, taskId, autoApproved?)` from both `src/broker/mcp.ts` and `src/broker/stop-hook.ts` so receivers see `"agent-bus auto-approved..."`.
- **Read-only workers only:** Task 5 dispatches through `#177`'s `WorkerSupervisor` (`mode: 'read_only'`, `isVerifiedWorker`, `AGENT_BUS_WORKER_REPOS`). Never bypass `#175`/`#177` gates.
- **Quota thresholds:** `REVIEW_THRESHOLDS = { maxUsedPercent: 80, claimWindowMs: 2 * 60_000, reviewDeadlineMs: 15 * 60_000, tickMs: 30_000 }`. Decisions use unrounded `usedPercent` from `Budget.quota(p).windows`; unknown/stale quota counts as available and ranks after known fits.
- **Security & hygiene:** Tests cover every rule and refuse path (`AGENTS.md` "Working rules"). No `.only`/`.skip`, no lint/type suppressions, erasable TypeScript only, `.ts` relative imports, `npm run check` and `npm run guards` green on every commit. Public repo: no tokens, Slack IDs, personal paths, or private-repo names.

## Review Focus

- **Free-text smuggling via `title`, `brief`, `mode`, or `to_project`:** Caller passes `kind: 'review'` with a caller `title`/`brief`, `mode: 'workspace_edit'`, or `to_project` not matching `projectSlug(repoName)`; must never auto-approve. Test: Task 2a & 2b.
- **Concurrent async `create_task` TOCTOU & stale SHA race:** Two concurrent `kind: 'review'` calls cannot exceed `createdPerSessionPerHour` or `openPerTarget` across the GitHub `await`; a force-push or GitHub 5xx fails closed to pending Nick approval. Test: Task 2b.
- **Same-platform Claude fallback attempt:** A Claude-authored PR exhausts other platforms; broker never selects or spawns a Claude worker for it (fails order and notifies creator's thread). Test: Task 4a & Task 5.
- **Duplicate digest / audit entries and spurious Nick DMs:** CAS on `review_json.attempts` prevents duplicate fallback/digest rows on concurrent ticks; `TaskSlack.flagTick` excludes `autoApproved` review tasks so downtime never DMs Nick. Test: Task 4b.
- **Allowlist case & repo spoofing:** `Owner/Repo` vs `owner/repo` matches canonically, while `owner/repo-evil` or `other/repo` fails closed. Test: Task 1.

---

### Task 1: Migration v17, `AGENT_BUS_REVIEW_REPOS`, and GitHub PR Lookup

**Files:**

- Modify: `src/shared/config.ts` (parameterize `repoList(envName)` so errors name the right var; add `AGENT_BUS_REVIEW_REPOS` → `config.reviewRepos: string[]`)
- Modify: `src/broker/store.ts` (append migration v17)
- Modify: `src/broker/task-store.ts` (extend `TaskRecord`, `NewTask`, add `TASK_KINDS`, `ReviewMetadata`, `ReviewAttempt`, enforce `kind`/`review` pairing)
- Modify: `src/broker/github.ts` (add `PullRequestHead`, `PullRequestReviewSummary`, `getPullRequest`, paginated `listPullRequestReviews` filtering out `state === 'PENDING'`)
- Test: `tests/shared/config.test.ts`, `tests/broker/task-store.test.ts`, `tests/broker/github.test.ts`

**Interfaces:**

- Produces:
  - `config.reviewRepos: readonly string[]` (canonical lowercase `owner/name`, empty when unset)
  - `TASK_KINDS = ['general', 'review'] as const`; `type TaskKind = (typeof TASK_KINDS)[number]`
  - `interface ReviewAttempt { platform: Platform; route: 'session' | 'worker'; startedAt: string; endedAt?: string; outcome?: 'claimed' | 'completed' | 'skipped_queue' | 'skipped_quota' | 'skipped_unavailable' | 'claim_timeout' | 'review_timeout' | 'worker_failed' }`
  - `interface ReviewMetadata { repo: string; prNumber: number; headSha: string; authorPlatform: Platform; rule?: string; attempts: ReviewAttempt[] }`
  - `TaskRecord` gains `kind: TaskKind`, `review: ReviewMetadata | null`, `autoApproved: boolean`
  - `GitHubApi.getPullRequest(repo: string, number: number): Promise<PullRequestHead | null>` returning `{ repo, number, state: 'open' | 'closed', headSha: string, url: string }` (null on 404; throws on network/5xx)
  - `GitHubApi.listPullRequestReviews(repo: string, number: number): Promise<PullRequestReviewSummary[]>` (paginated `per_page=100` up to `GITHUB.maxPages`, excluding `state === 'PENDING'`, returning `{ id, commitId, body, state, submittedAt }[]`, with a nullable `commitId` when GitHub no longer has the reviewed commit)

- [x] **Step 1: Write failing tests** for `AGENT_BUS_REVIEW_REPOS` validation (error names `AGENT_BUS_REVIEW_REPOS`, case-insensitive match rejecting prefix lookalikes), migration v17 column `CHECK`s (including `json_valid(review_json)`) and `TaskStore` `kind`/`review` pairing invariant, `getPullRequest` (open, closed, 404 → null, bad URL dropped, 5xx throws), and `listPullRequestReviews` (pagination, `PENDING` drafts filtered out).
- [x] **Step 2: Run tests to verify failure:** `npx vitest run tests/shared/config.test.ts tests/broker/task-store.test.ts tests/broker/github.test.ts` → FAIL.
- [x] **Step 3: Implement** `repoList(envName)` + `AGENT_BUS_REVIEW_REPOS` in `src/shared/config.ts`, append migration v17 (`ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'general' CHECK (kind IN ('general', 'review'))`, `ALTER TABLE tasks ADD COLUMN review_json TEXT CHECK (review_json IS NULL OR json_valid(review_json))`, `ALTER TABLE tasks ADD COLUMN auto_approved INTEGER NOT NULL DEFAULT 0 CHECK (auto_approved IN (0, 1))`) in `src/broker/store.ts`, update `src/broker/task-store.ts`, and add `getPullRequest` + `listPullRequestReviews` in `src/broker/github.ts`.
- [x] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [x] **Step 5: Commit** (`Add review task schema, allowlist config, and GitHub PR lookup`).

---

### Task 2a: Typed Review Evaluator and Broker-Built Title/Brief

**Files:**

- Create: `src/broker/review-tasks.ts`
- Test: `tests/broker/review-tasks.test.ts`

**Interfaces:**

- Consumes: Task 1's `PullRequestHead`, `projectSlug` (`src/shared/session-id.ts`).
- Produces:
  - `HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/`
  - `buildReviewTitle(params: { repo: string; prNumber: number; headSha: string }): string` (`Review <repo>#<prNumber> at <shortSha>`)
  - `buildReviewBrief(params: { repo: string; prNumber: number; headSha: string }): string` — fixed read-only reviewer brief matching clankers `standards/git.md` "Briefing the reviewer" (includes `<!-- ai-review -->`, read-only constraint, stop if head changed)
  - `evaluateReviewAutoApproval(params: { callerPlatform: Platform; targetPlatform: Platform; targetProject: string; mode: TaskMode; review: { repo: string; prNumber: number; headSha: string }; hasFreeTextTitle: boolean; hasFreeTextBrief: boolean; allowlist: readonly string[]; pr: PullRequestHead | null; githubError?: boolean }): { approved: true; rule: 'typed_review_v1' } | { approved: false; reason: 'free_text_title' | 'free_text_brief' | 'workspace_edit_mode' | 'project_mismatch' | 'repo_not_allowlisted' | 'pr_not_found' | 'pr_closed' | 'sha_mismatch' | 'same_platform' | 'github_unavailable' }`

- [x] **Step 1: Write failing tests** covering every positive and refuse case of `evaluateReviewAutoApproval` and verifying `buildReviewTitle` / `buildReviewBrief` contain exact fields, `<!-- ai-review -->`, and no caller text.
- [x] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/review-tasks.test.ts` → FAIL.
- [x] **Step 3: Implement** `src/broker/review-tasks.ts`.
- [x] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [x] **Step 5: Commit** (`Add typed review auto-approval evaluator and broker brief builder`).

---

### Task 2b: Async `createReviewTask`, MCP Wiring, and Honest Receiver Notice

**Files:**

- Modify: `src/broker/tasks.ts` (add async `createReviewTask` with post-fetch transactional cap/target/parent checks, skipping `countAwaitingApproval` when auto-approved; keep `createTasks` refusing `kind: 'review'`)
- Modify: `src/broker/task-store.ts` (add `insertAutoApprovedTask`; keep `TaskNotice` as `'approved'` to satisfy migration v8's `task_inbox.notice` `CHECK` constraint)
- Modify: `src/broker/mcp.ts` (switch `create_task` to `runAsync`; extend schema with optional `kind`, `review: { repo, pr_number, head_sha }`; make `title` and `brief` optional only when `kind === 'review'`; pass `item.task.autoApproved` to `noticeText(notice, taskId, autoApproved?)` so auto-approved reviews never say `"Nick approved"`)
- Modify: `src/broker/stop-hook.ts` (pass `autoApproved` to `noticeText` so Stop-hook notices also say `"agent-bus auto-approved"`)
- Modify: `src/broker/main.ts` (lift `createGitHubApi` out of `Digest`, instantiated when either `AGENT_BUS_DIGEST_REPOS` or `AGENT_BUS_REVIEW_REPOS` is non-empty, with `BrokerDeps.github` override; pass `github` and `config.reviewRepos` to `TaskService`)
- Test: `tests/broker/tasks.test.ts`, `tests/broker/mcp.test.ts`, `tests/broker/stop-hook.test.ts`

**Interfaces:**

- Consumes: Task 1's `GitHubApi.getPullRequest`, `config.reviewRepos`; Task 2a's `buildReviewTitle`, `buildReviewBrief`, `evaluateReviewAutoApproval`.
- Produces:
  - `TaskService.createReviewTask(input): Promise<TaskRecord>`: fetches PR outside SQLite, then inside one transaction re-runs cap/target/parent checks; auto-approves (`approval = 'approved'`, `autoApproved = true`, `by = ACTOR.broker`) when `evaluateReviewAutoApproval` returns `approved: true`, waking a named target with `'approved'` rendered via `autoApproved: true`; otherwise inserts `approval = 'pending'` (using broker-built title/brief for any omitted field) so Nick gets the normal approval DM.

- [ ] **Step 1: Write failing tests** covering: happy path auto-approved without DM and honest auto-approved notice in both MCP (`check_inbox`/`wait_for_reply`) and Stop hook (never `"Nick approved"`); each fallback-to-pending case (wrong repo, closed PR, stale SHA, GitHub error, caller `title`, caller `brief`, `mode: 'workspace_edit'`, `to_project` mismatch); same-platform refused (`same_platform`); `create_tasks` rejects `kind: 'review'`; concurrent async `createReviewTask` calls respect `createdPerSessionPerHour` and `openPerTarget`; `AGENT_BUS_REVIEW_REPOS` works with empty `AGENT_BUS_DIGEST_REPOS`.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/tasks.test.ts tests/broker/mcp.test.ts tests/broker/stop-hook.test.ts` → FAIL.
- [ ] **Step 3: Implement** `createReviewTask`, `noticeText(..., autoApproved?)` in `mcp.ts` and `stop-hook.ts`, `mcp.ts` `runAsync` schema, and `main.ts` GitHub client lift.
- [ ] **Step 4: Bump MINOR version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Wire typed review auto-approval into create_task and MCP`).

---

### Task 3: Auto-Approval Audit Record, `fyi` Digest Visibility, and Exhaustion Notice

**Files:**

- Modify: `src/broker/service.ts` (add broker-internal `postToSessionThread(sessionId: string, mrkdwn: string)` calling `ensureAnnounced` + `store.enqueue` in-thread, without requiring a plaintext session key or MCP rate limit)
- Modify: `src/broker/task-store.ts` (add `setThreadPost(taskId: string, threadPostId: number)` so auto-approved tasks don't need non-null approval DM fields)
- Modify: `src/broker/task-slack.ts` (add `autoApproved(task, rule)`, `reviewFallback(task, from, to, reason)`, and `reviewExhausted(task)` on `TaskEvents` / `TaskSlack`)
- Modify: `src/broker/tasks.ts` (emit `events.autoApproved(task, rule)` inside the post-fetch transaction)
- Modify: `src/broker/digest.ts` (format broker `fyi` review items cleanly without exposing untrusted text)
- Test: `tests/broker/task-slack.test.ts`, `tests/broker/digest.test.ts`

**Interfaces:**

- Consumes: Task 1's `ReviewMetadata`; Task 2b's `createReviewTask`.
- Produces:
  - `BusService.postToSessionThread(sessionId: string, mrkdwn: string): void` (broker-internal helper that ensures the session is announced and queues an in-thread post)
  - Audit events `task.auto_approved` (`{ task, rule, repo, pr, headSha, reviewer, authorPlatform }`) and `task.review_fallback` (`{ task, from, to, reason }`).
  - `TaskSlack.autoApproved(task, rule)`: creates the `#agents` task thread root (`setThreadPost`), appends a `digest_items` row with `sessionId: task.createdBy` (`fyi`), and queues **no** DM to Nick.
  - `TaskSlack.reviewFallback(task, from, to, reason)`: mirrors one state line to the task thread and appends a `digest_items` row with `sessionId: task.createdBy` (`fyi`); queues **no** DM.
  - `TaskSlack.reviewExhausted(task)`: mirrors failure to the task thread and posts a `normal` notice to the creator's session thread via `BusService.postToSessionThread` (ensuring unannounced hook sessions are announced rather than silently dropped).

- [x] **Step 1: Write failing tests** asserting: auto-approved task queues no DM, stores `threadPostId` without approval post fields, writes `task.auto_approved` audit event, and appears in `Digest.tick()` `fyi` post (`sessionId: task.createdBy`); fallback step writes `task.review_fallback` + `digest_items` with no DM; `reviewExhausted` reaches both announced and unannounced hook creator sessions.
- [x] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/task-slack.test.ts tests/broker/digest.test.ts` → FAIL.
- [x] **Step 3: Implement** `setThreadPost`, `TaskEvents`/`TaskSlack` methods, `TaskService` event wiring, and digest formatting.
- [x] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS (67 files, 2,395 tests; Windows junction tests required execution outside the sandbox).
- [x] **Step 5: Commit** (`Record auto-approved review audit events and fyi digest items`).

---

### Task 4a: Capacity-Ranked Candidate Selection and Initial-Target Fallback

**Files:**

- Create: `src/broker/review-router.ts`
- Modify: `src/broker/tasks.ts` (invoke `ReviewRouter.selectInitialTarget` inside `createReviewTask`'s post-fetch transaction so a full queue or >80% quota on the initial target falls back immediately instead of refusing `create_task`)
- Test: `tests/broker/review-router.test.ts`, `tests/broker/tasks.test.ts`

**Interfaces:**

- Consumes: Task 1's `ReviewAttempt`; Task 3's `TaskSlack.reviewFallback` / `reviewExhausted`; `Budget.quota(platform).windows` (unrounded `usedPercent`); `TaskStore` open-task counts (`openPerTarget`).
- Produces:
  - `REVIEW_THRESHOLDS = { maxUsedPercent: 80, claimWindowMs: 2 * 60_000, reviewDeadlineMs: 15 * 60_000, tickMs: 30_000 } as const`
  - `REVIEW_PLATFORM_TIEBREAK: readonly Platform[] = ['antigravity', 'codex', 'claude', 'copilot']`
  - `rankReviewCandidates(authorPlatform, tried, budget, openCounts)`: excludes `authorPlatform` and already-tried platforms; skips platforms with `openCount >= openPerTarget` (`skipped_queue`) or any non-stale window with unrounded `usedPercent > REVIEW_THRESHOLDS.maxUsedPercent` (`skipped_quota`); ranks known fits by largest minimum remaining fraction ahead of unknowns/stale, breaking ties with `REVIEW_PLATFORM_TIEBREAK` (matching `standards/git.md` "Who reviews").
  - `ReviewRouter.selectInitialTarget(initialTarget, authorPlatform, project)`: checks the author's requested target first; if full or >80% used, records the skip attempt and returns the top-ranked remaining candidate (or exhausted).

- [ ] **Step 1: Write failing tests** covering: full queue on initial target routes to next ranked platform with `skipped_queue` recorded; unrounded `80.4%` used skips with `skipped_quota` while `80.0%` passes; unknown/stale quota ranks behind known fits; author platform is never selected; all platforms full/over-quota fails and notifies creator's thread.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/review-router.test.ts tests/broker/tasks.test.ts` → FAIL.
- [ ] **Step 3: Implement** candidate ranking and initial-target fallback in `src/broker/review-router.ts` and `src/broker/tasks.ts`.
- [ ] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Add capacity-ranked reviewer selection and initial-target fallback`).

---

### Task 4b: Claim/Review Deadline Router, CAS Target Advance, and Flag Suppression

**Files:**

- Modify: `src/broker/task-store.ts` (add `listOpenAutoReviewTasks()`, CAS `advanceReviewTarget(id, expectedAttemptCount, nextPlatform, attempt)` clearing `target_session = NULL` and resetting `open_since = at`, and exclude `autoApproved` review tasks from `dueWaitingFlags`/`dueStuckFlags`)
- Modify: `src/broker/review-router.ts` (add `tick()` loop with optional `onClaimTimeout` hook for Task 5)
- Modify: `src/broker/main.ts` (start/stop `ReviewRouter` tick alongside `TaskSlack`)
- Test: `tests/broker/review-router.test.ts`, `tests/broker/task-slack.test.ts`

**Interfaces:**

- Consumes: Task 1's `GitHubApi.listPullRequestReviews`; Task 3's `reviewFallback`/`reviewExhausted`; Task 4a's `rankReviewCandidates`.
- Produces:
  - `ReviewRouter.tick()`: for each open auto-approved review task:
    1. If `submitted` past `claimWindowMs`: invokes optional `onClaimTimeout(task)` (Task 5); if unhandled, calls `advanceReviewTarget` (clearing `target_session = NULL`, resetting `open_since = at`) to the next ranked platform.
    2. If `working` or `input-required` past `reviewDeadlineMs`: checks `listPullRequestReviews` for a non-`PENDING` review carrying `<!-- ai-review -->` at `headSha` — if present, completes the task; otherwise releases with `expectedHolder` and advances fallback.
    3. When no eligible platform remains, moves the task to `failed` and calls `events.reviewExhausted(task)`.

- [ ] **Step 1: Write failing tests** covering: unclaimed past `claimWindowMs` advances with `target_session = NULL` and fresh `open_since` (verified offered by `TaskInbox.offerPoolTasks`); claimed (`working` and `input-required`) past `reviewDeadlineMs` releases and advances when no review posted, or completes when marked non-`PENDING` review exists at `headSha`; CAS prevents duplicate fallback/digest rows on concurrent ticks; `TaskSlack.flagTick` never DMs Nick for `autoApproved` review tasks.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/review-router.test.ts tests/broker/task-slack.test.ts` → FAIL.
- [ ] **Step 3: Implement** `TaskStore` helpers, `ReviewRouter.tick()`, `flagTick` exclusion, and `main.ts` lifecycle wiring.
- [ ] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Add review claim and deadline fallback router with flag suppression`).

---

### Task 5: Headless Read-Only Reviewer Worker Dispatch & Cross-Platform Claude Fallback (Blocked on `#177`)

> **Prerequisite:** `#177` Tasks 3b–4c (`WorkerSupervisor` read-only spawn, worker tool policy, managed-policy preflight) merged on `main`. `#175` (`AcpWorkerAdapter`, `PROFILES.claude`) is already merged.

**Files:**

- Modify: `src/broker/workers/supervisor.ts` (add `canSpawnApproved(task)`, `spawnApprovedReadOnly(task)` clearing `targetSession` first, and a `beforeComplete` verification hook on `end_turn` completion)
- Modify: `src/broker/tasks.ts` (invoke the same `beforeComplete` check when a `surface === 'worker'` session calls `update_task(completed)` on an auto-approved review task)
- Modify: `src/broker/review-router.ts` (wire `onClaimTimeout` to `WorkerSupervisor`)
- Modify: `src/broker/main.ts` (inject `WorkerSupervisor` and `WorkerRepos` into `ReviewRouter`)
- Test: `tests/broker/review-router-workers.test.ts`

**Interfaces:**

- Consumes: Task 4b's `ReviewRouter`; `#177`'s `WorkerSupervisor` (`preflight`, `canSpawn`, `spawn`); `isVerifiedWorker(platform)` (`src/broker/workers/factory.ts`); `WorkerRepos.forProject(project)` (`src/broker/workers/repos.ts`); `GitHubApi.listPullRequestReviews`.
- Produces:
  - When an auto-approved review is unclaimed after `claimWindowMs`: if `isVerifiedWorker(task.targetPlatform)`, `WorkerRepos.forProject(task.targetProject)` resolves, `task.targetPlatform !== task.review.authorPlatform`, and `canSpawnApproved(task)` passes, runs `preflight` + `spawnApprovedReadOnly(task)` (no `start_session` card, no Nick DM).
  - For Claude fallback: runs **only** when `authorPlatform !== 'claude'` (2026-12-10 scope note); a Claude-authored PR never spawns a broker Claude worker.
  - Cap or policy refusal (`repo_busy`, `global_cap`, `hourly_cap`, managed-policy refusal D-T, or unverified/unallowlisted repo): records `skipped_unavailable` / `worker_failed` and advances fallback immediately without stalling or retrying.
  - Pre-completion hook (`beforeComplete`): gates **both** worker `update_task(completed)` (`src/broker/tasks.ts`) and `WorkerSupervisor`'s `end_turn` completion path (`src/broker/workers/supervisor.ts`), checking `GitHubApi.listPullRequestReviews` for a non-`PENDING` review carrying `<!-- ai-review -->` at `headSha` _before_ moving the task to terminal `completed`; if missing, refuses completion (or releases to `submitted` on turn end) and advances fallback.

- [ ] **Step 1: Write failing tests** using `#175`'s fake ACP adapter / injected `WorkerSupervisor`: unclaimed review spawns read-only worker and completes only once marked GitHub review appears; missing review on worker exit releases and advances fallback (never prematurely terminal `completed`); Antigravity-authored PR falls back to Claude worker with no `start_session` card; Claude-authored PR never spawns a Claude worker; `WORKER_CAPS` or managed-policy refusal advances fallback immediately.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/review-router-workers.test.ts` → FAIL.
- [ ] **Step 3: Implement** `canSpawnApproved` / `spawnApprovedReadOnly` / `beforeComplete` in `src/broker/workers/supervisor.ts` and wire `ReviewRouter` + `main.ts`.
- [ ] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Dispatch headless read-only workers for unclaimed auto-reviews`).

---

### Task 6: Docs, Live Verification, and Issue Closure

**Files:**

- Modify: `docs/design.md` (update Phase 5 status and typed review auto-approval summary)
- Modify: `docs/phase-5.md` (document `#200` decisions, thresholds, and live-check results)
- Modify: `README.md`, `package.json`, `package-lock.json`, `src/broker/mcp.ts` (document `AGENT_BUS_REVIEW_REPOS` in Setup, bump PATCH version across all four places, add changelog entry)
- Modify: `AGENTS.md` (add `src/broker/review-tasks.ts` and `src/broker/review-router.ts` to Key files)

- [ ] **Step 1: Run local live verification** against a test PR on an allowlisted repo (auto-approval without DM, refuse cases on stale SHA / free-text title, `fyi` digest entry, and cross-platform headless worker review) and record results in `docs/phase-5.md`.
- [ ] **Step 2: Update** `docs/design.md`, `docs/phase-5.md`, `README.md`, `package.json`, `package-lock.json`, `src/broker/mcp.ts`, and `AGENTS.md`, and note the companion `clankers` `standards/git.md` update.
- [ ] **Step 3: Run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 4: Commit** (`Document typed review auto-approval and record live check`) and open PR with `Closes #200` (if Nick agrees).
