# Typed Review Tasks Auto-Approval Implementation Plan (#200)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.
>
> **One task per session.** Each task is sized for a fresh executor in its own session and worktree, with one PR per task.
>
> **Review gate before executing:** per [`docs/plans/README.md`](README.md), a separate session reviews this plan and the code it touches read-only before Task 1 starts. This plan's PR review serves as that gate.
>
> **Committed apart from its work (exception to `docs/plans/README.md` "Committing"):** Nick approves this plan before any implementation code, so it lands in its own plan-only PR first.

**Goal:** Auto-approve and auto-run cross-platform PR review tasks that match a strict, broker-verified read-only shape, with reviewer fallback, `fyi` digest visibility, and headless read-only worker dispatch (including cross-platform Claude fallback without a `start_session` card).

**Architecture:** Add migration v16 (`tasks.kind`, `tasks.review_json`, `tasks.auto_approved`), a dedicated `AGENT_BUS_REVIEW_REPOS` allowlist, and a live GitHub PR lookup in `src/broker/github.ts`. A pure evaluator (`src/broker/review-tasks.ts`) builds the fixed read-only reviewer brief and enforces every auto-approval rule fail-closed; a router (`src/broker/review-router.ts`) drives cross-platform fallback across live sessions and (once `#177` lands) `WorkerSupervisor` read-only workers, recording every decision in the audit log and daily `#agents` `fyi` digest.

**Tech Stack:** Node 24 (type stripping), TypeScript, `zod`, `node:sqlite`, Vitest, GitHub REST over `fetch`, `#175` `AcpWorkerAdapter`, `#177` `WorkerSupervisor`.

**Spec:** Issue [#200](https://github.com/nickmagruder/agent-bus/issues/200) (including the 2026-12-10 scope note and 2026-12-16 observation), within [`docs/design.md`](../design.md) and [`docs/phase-5.md`](../phase-5.md). Builds on [`2026-12-12-phase-5-wave-2-read-only-workers.md`](2026-12-12-phase-5-wave-2-read-only-workers.md) (`#177`).

## 2026-12-16 Observation: What Approved `t-a623e1` and `t-a74e5f`

- **Code check:** The only callers of `TaskStore.decideApproval` in `src/broker/` are `TaskSlack.applyDecision` (`src/broker/task-slack.ts`, invoked solely from Slack Approve/Cancel button handlers `decideByButton` and `decideBatchByButton`, both gated on `userId === this.humanUserId` and writing `by: "nick"`) and `TaskSlack.tick` (which only writes `'expired'` as `by: "agent-bus"`). The `#198` approval allowlist (`src/broker/approval-tier.ts`) governs Phase 4 held `PermissionRequest` hooks (`/approval`, `approvals` table) and never touches Phase 3 tasks (`tasks` table).
- **Broker audit record check:** Both `t-a74e5f` (created `2026-12-16T18:50:32Z`, approved `18:50:49Z`, +16.8 s) and `t-a623e1` (created `2026-12-16T18:52:33Z`, approved `18:52:47Z`, +13.6 s) had individual Slack approval DMs and recorded `task.approval` audit events with `{"from":"pending","to":"approved","by":"nick"}`. Nick approved both via Slack buttons; nothing auto-approved them.
- **Scope impact:** None of `#200` is live today. The entire `#200` scope remains unbuilt, and clankers `standards/git.md` ("pending agent-bus#200") remains accurate until Task 2 ships.

## PR Split, Dependencies, and Version Rules

One task per PR, branched from `origin/main` after its prerequisite merges. Each PR stays under clankers `standards/orchestrator.md` "PR size" (~400 changed lines excluding lockfiles; tests and docs count).

| Task | Branch                          | Estimate (lines) | Dependency / Status                                                    | Version bump & changelog |
| ---- | ------------------------------- | ---------------- | ---------------------------------------------------------------------- | ------------------------ |
| 1    | `feat/200-review-schema-github` | ~320             | **Can ship now**                                                       | PATCH + README changelog |
| 2    | `feat/200-typed-review-task`    | ~390             | After Task 1 (**can ship now**)                                        | MINOR + README changelog |
| 3    | `feat/200-review-audit-digest`  | ~340             | After Task 2 (**can ship now**)                                        | PATCH + README changelog |
| 4    | `feat/200-review-fallback`      | ~390             | After Task 3 (**can ship now**)                                        | PATCH + README changelog |
| 5    | `feat/200-review-workers`       | ~380             | **Blocked on `#177` (`WorkerSupervisor`, Tasks 3b–4c)**; `#175` merged | PATCH + README changelog |
| 6    | `docs/200-review-docs`          | ~220             | After Tasks 1–5                                                        | PATCH + README changelog |

- **Version & changelog rule (every PR):** Bump `package.json`, `package-lock.json`, `README.md` (`**Version:**`), and `SERVER_INFO.version` in `src/broker/mcp.ts` together, and add one dated bullet under `### YYYY-MM-DD` (local `America/Los_Angeles` date) in `README.md`. Use `Part of #200` in PR bodies for Tasks 1–5; Task 6 uses `Closes #200` if Nick agrees.
- **Size gate:** At each green commit (`npm run check` and `npm run guards`), run `git diff --shortstat origin/main...HEAD -- . ':(glob,exclude)**/package-lock.json'`. Over ~400, push the green commit, stop, and report the count.

## Done-When Mapping (#200)

| `#200` Done-when box                                                                            | Owning task                     |
| ----------------------------------------------------------------------------------------------- | ------------------------------- |
| Matching review task delivered without Nick; any rule failure waits for Nick; refuse-case tests | Tasks 1 & 2                     |
| No live target session → broker-spawned headless read-only worker posts one marked review       | Task 5                          |
| Claude fallback runs as a broker worker with no `start_session` card (cross-platform only)      | Task 5                          |
| Full queue, missing worker, quota > 80%, or review deadline advances fallback; steps recorded   | Task 4 (live) & Task 5 (worker) |
| Every auto-approval reaches `fyi` digest; only a fully failed order notifies Nick               | Task 3 & Task 4                 |
| Each auto-approval stores its audit record                                                      | Task 1 & Task 3                 |
| Docs (`docs/design.md`, `docs/phase-5.md`, `README.md`) and changelog updated                   | Task 6 (plus per-PR changelog)  |

## Global Constraints

- **Allowlist isolation:** `AGENT_BUS_REVIEW_REPOS` is a dedicated comma-separated `owner/name` list validated with `REPO_PATTERN`. Empty or unset means no repo is allowlisted (fail-closed). Never reuse `AGENT_BUS_DIGEST_REPOS` or `AGENT_BUS_WORKER_REPOS`.
- **No free-text brief path:** Auto-approval runs only when `kind === 'review'` with structured `{ repo, prNumber, headSha }` and no caller-supplied `brief`. Any free-text brief (even on a review-like task) falls through to Nick's normal approval DM.
- **Author identity & no self-review:** Author platform comes solely from the creator's authenticated session registration (`caller.platform`), never from tool arguments (optional `Co-Authored-By` mismatch logging and optional Orchestrator-lock refusal stay opt-in follow-ups unless enabled in Task 2). Same-platform requests remain refused by `resolveTarget`; cross-platform Claude worker fallback is strictly forbidden when `authorPlatform === 'claude'` (2026-12-10 scope note).
- **Live SHA verification:** Auto-approval requires a live GitHub check confirming `state === 'open'` and exact 40-lowercase-hex `headSha` match. Network errors, 4xx/5xx, closed/merged PRs, or SHA mismatches fail closed to pending Nick approval.
- **Read-only workers only:** Task 5 dispatches through `#177`'s `WorkerSupervisor` (`mode: 'read_only'`, `isVerifiedWorker`, `AGENT_BUS_WORKER_REPOS`). Never bypass `#175`/`#177` gates.
- **Quota thresholds:** Default `REVIEW_THRESHOLDS = { maxUsedPercent: 80, claimWindowMs: 2 * 60_000, reviewDeadlineMs: 15 * 60_000 }`. Unknown quota counts as available; stale readings do not trigger the 80% skip.
- **Security & hygiene:** Tests cover every rule and refuse path (`AGENTS.md` "Working rules"). No `.only`/`.skip`, no lint/type suppressions, erasable TypeScript only, `.ts` relative imports, `npm run check` and `npm run guards` green on every commit. Public repo: no tokens, Slack IDs, personal paths, or private-repo names.

## Review Focus

- **Free-text smuggling on `kind: 'review'`:** Caller passes `kind: 'review'` plus a non-empty `brief` or extra prompt fields; must never auto-approve (falls back to Nick's approval DM with no broker-built override). Test: Task 2, `falls back to pending approval when a review task includes a free-text brief`.
- **Force-push / stale SHA race:** PR head moves between author's `create_task` and GitHub lookup, or GitHub returns a 5xx/timeout; must fail closed to pending Nick approval, never auto-approve. Test: Task 2, `falls back to pending approval on stale SHA, closed PR, or GitHub error`.
- **Same-platform Claude fallback attempt:** A Claude-authored PR exhausts other platforms; broker must never select or spawn a Claude worker for it (stays outside the bus, fails order and notifies creator's thread). Test: Task 4 (`excludes author platform from fallback order`) and Task 5 (`never spawns Claude worker for a Claude-authored PR`).
- **Duplicate digest / audit entries on tick retries:** Router tick runs while a task is already transitioning or after broker restart; compare-and-swap on `review_json.attempts` ensures each fallback step and exhaustion notice records once. Test: Task 4, `advances fallback once per deadline without duplicate audit or digest rows`.
- **Allowlist case & repo spoofing:** `Owner/Repo` vs `owner/repo` matches canonically, while `owner/repo-evil` or `other/repo` fails closed. Test: Task 1 (`matches allowlist case-insensitively and rejects prefix lookalikes`).

---

### Task 1: Migration v16, `AGENT_BUS_REVIEW_REPOS`, and GitHub PR Lookup

**Files:**

- Modify: `src/shared/config.ts` (add `AGENT_BUS_REVIEW_REPOS` parsed with `REPO_PATTERN` into `config.reviewRepos: string[]`)
- Modify: `src/broker/store.ts` (append migration v16)
- Modify: `src/broker/task-store.ts` (extend `TaskRecord`, `NewTask`, add `TASK_KINDS`, `ReviewMetadata`, `insertReviewTask`, `recordReviewAttempt`)
- Modify: `src/broker/github.ts` (add `PullRequestHead`, `PullRequestReviewSummary`, `getPullRequest`, `listPullRequestReviews`)
- Test: `tests/shared/config.test.ts`, `tests/broker/task-store.test.ts`, `tests/broker/github.test.ts`

**Interfaces:**

- Produces:
  - `config.reviewRepos: readonly string[]` (canonical lowercase `owner/name`, empty when unset)
  - `TASK_KINDS = ['general', 'review'] as const`; `type TaskKind = (typeof TASK_KINDS)[number]`
  - `interface ReviewAttempt { platform: Platform; route: 'session' | 'worker'; startedAt: string; endedAt?: string; outcome?: 'claimed' | 'completed' | 'skipped_queue' | 'skipped_quota' | 'skipped_unavailable' | 'claim_timeout' | 'review_timeout' | 'worker_failed' }`
  - `interface ReviewMetadata { repo: string; prNumber: number; headSha: string; authorPlatform: Platform; rule?: string; attempts: ReviewAttempt[] }`
  - `TaskRecord` gains `kind: TaskKind`, `review: ReviewMetadata | null`, `autoApproved: boolean`
  - `GitHubApi.getPullRequest(repo: string, number: number): Promise<PullRequestHead | null>` returning `{ repo, number, state: 'open' | 'closed', headSha: string, url: string }` (null on 404; throws on network/5xx)
  - `GitHubApi.listPullRequestReviews(repo: string, number: number): Promise<PullRequestReviewSummary[]>` returning `{ id, commitId, body, submittedAt }[]`

- [ ] **Step 1: Write failing tests** for `AGENT_BUS_REVIEW_REPOS` validation (valid list, invalid entry refused, empty default, case-insensitive match rejecting prefix lookalikes), migration v16 column `CHECK`s and `TaskStore` invariant (`kind === 'review'` requires `review` metadata; `'general'` forbids it), `TaskStore` round-trip of `kind`/`review`/`autoApproved`, and `GitHubApi.getPullRequest` (open PR, closed PR, 404 → null, bad URL dropped, 5xx throws).
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/shared/config.test.ts tests/broker/task-store.test.ts tests/broker/github.test.ts` → FAIL.
- [ ] **Step 3: Implement** `AGENT_BUS_REVIEW_REPOS` in `src/shared/config.ts`, append migration v16 (`ALTER TABLE tasks ADD COLUMN kind TEXT NOT NULL DEFAULT 'general' CHECK (kind IN ('general', 'review'))`, `ALTER TABLE tasks ADD COLUMN review_json TEXT`, `ALTER TABLE tasks ADD COLUMN auto_approved INTEGER NOT NULL DEFAULT 0 CHECK (auto_approved IN (0, 1))`) in `src/broker/store.ts`, enforce the `kind`/`review` pairing in `src/broker/task-store.ts` (avoiding a `tasks` table rebuild), and add `getPullRequest` + `listPullRequestReviews` with `zod` schemas and `isOwnPrUrl` check in `src/broker/github.ts`.
- [ ] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Add review task schema, allowlist config, and GitHub PR lookup`).

---

### Task 2: Typed Review Task Creation, Broker Brief, and Auto-Approval Rules

**Files:**

- Create: `src/broker/review-tasks.ts`
- Modify: `src/broker/tasks.ts` (add `createReviewTask` / `kind: 'review'` handling on `TaskService`)
- Modify: `src/broker/mcp.ts` (extend `create_task` schema with optional `kind`, `review: { repo, pr_number, head_sha }`, making `brief` optional only when `kind === 'review'`)
- Modify: `src/broker/main.ts` (pass `github` and `config.reviewRepos` to `TaskService`)
- Test: `tests/broker/review-tasks.test.ts`, `tests/broker/tasks.test.ts`, `tests/broker/mcp.test.ts`

**Interfaces:**

- Consumes: Task 1's `config.reviewRepos`, `ReviewMetadata`, `GitHubApi.getPullRequest`, `TaskStore`.
- Produces:
  - `HEAD_SHA_PATTERN = /^[0-9a-f]{40}$/`
  - `buildReviewBrief(params: { repo: string; prNumber: number; headSha: string }): string` — fixed read-only reviewer brief matching clankers `standards/git.md` "Briefing the reviewer" (includes `<!-- ai-review -->`, read-only constraint, stop if head changed)
  - `evaluateReviewAutoApproval(params: { caller: SessionRecord; targetPlatform: Platform; review: { repo: string; prNumber: number; headSha: string }; hasFreeTextBrief: boolean; allowlist: readonly string[]; pr: PullRequestHead | null; githubError?: boolean }): { approved: true; rule: 'typed_review_v1' } | { approved: false; reason: 'free_text_brief' | 'repo_not_allowlisted' | 'pr_not_found' | 'pr_closed' | 'sha_mismatch' | 'same_platform' | 'github_unavailable' }`
  - `TaskService.createReviewTask(...)` — async wrapper around `GitHubApi.getPullRequest` that auto-approves (`approval = 'approved'`, `autoApproved = true`, `by = ACTOR.broker`) when every rule passes, skips Nick's approval DM, and wakes a named target; falls back to `approval = 'pending'` (normal Nick DM) on any non-fatal rule miss (wrong repo, closed PR, stale SHA, GitHub error, free-text brief); keeps existing `resolveTarget` refusal for same-platform calls.

- [ ] **Step 1: Write failing tests** covering every rule and refuse case: happy path auto-approved without DM; wrong repo → pending; closed PR → pending; stale SHA → pending; GitHub error/timeout → pending; free-text brief on `kind: 'review'` → pending; same platform → refused (`same_platform`); invalid SHA format → refused (`bad_option`); general task unaffected; broker-built brief contains `<!-- ai-review -->` and no caller text.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/review-tasks.test.ts tests/broker/tasks.test.ts tests/broker/mcp.test.ts` → FAIL.
- [ ] **Step 3: Implement** `src/broker/review-tasks.ts` and wire `TaskService` + `mcp.ts` + `main.ts`.
- [ ] **Step 4: Bump MINOR version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Add typed review task auto-approval and broker-built brief`).

---

### Task 3: Auto-Approval Audit Record, `fyi` Digest Visibility, and Exhaustion Notice

**Files:**

- Modify: `src/broker/task-slack.ts` (add `autoApproved(task, rule)` and `reviewExhausted(task, attempts)` on `TaskEvents` / `TaskSlack`)
- Modify: `src/broker/tasks.ts` (emit `events.autoApproved(task, rule)` inside the creation transaction)
- Modify: `src/broker/digest.ts` (format broker `fyi` review items cleanly without exposing untrusted text)
- Test: `tests/broker/task-slack.test.ts`, `tests/broker/digest.test.ts`

**Interfaces:**

- Consumes: Task 1's `ReviewMetadata`, Task 2's `evaluateReviewAutoApproval` result.
- Produces:
  - Audit event `task.auto_approved` with `{ task, rule, repo, pr, headSha, reviewer, authorPlatform }`
  - Audit event `task.review_fallback` with `{ task, from, to, reason }`
  - `TaskSlack.autoApproved(task, rule)`: creates the `#agents` task thread root with a fixed auto-approval line, records a broker `digest_items` (`fyi`) row, and sends **no** DM to Nick.
  - `TaskSlack.reviewFallback(task, from, to, reason)`: mirrors one state line to the task thread and appends one `digest_items` (`fyi`) row; sends **no** DM to Nick.
  - `TaskSlack.reviewExhausted(task)`: mirrors failure to the task thread and posts a `normal` line to the creator's session thread (`sessionLine`) summarizing the tried platforms and reasons.

- [ ] **Step 1: Write failing tests** asserting: auto-approved task queues no DM, creates `#agents` thread root, writes `task.auto_approved` audit event with all fields, and appears in the next `Digest.tick()` `fyi` post; fallback step writes `task.review_fallback` + `digest_items` with no DM; exhausted order posts `normal` notice to creator's thread.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/task-slack.test.ts tests/broker/digest.test.ts` → FAIL.
- [ ] **Step 3: Implement** `TaskSlack` methods, `TaskService` event wiring, and digest formatting.
- [ ] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Record auto-approved review audit events and fyi digest items`).

---

### Task 4: Cross-Platform Reviewer Fallback Order, Quota Thresholds, and Deadlines

**Files:**

- Create: `src/broker/review-router.ts`
- Modify: `src/broker/task-store.ts` (add `listOpenAutoReviewTasks()` and CAS `advanceReviewTarget(id, expectedAttemptCount, nextPlatform, attempt)`)
- Modify: `src/broker/main.ts` (construct and start `ReviewRouter` tick alongside `TaskSlack`)
- Test: `tests/broker/review-router.test.ts`

**Interfaces:**

- Consumes: Task 1's `ReviewAttempt`, `GitHubApi.listPullRequestReviews`; Task 3's `TaskSlack.reviewFallback` / `reviewExhausted`; `Budget.headroom(platform)`; `TaskStore` queue counts (`openPerTarget`).
- Produces:
  - `REVIEW_THRESHOLDS = { maxUsedPercent: 80, claimWindowMs: 2 * 60_000, reviewDeadlineMs: 15 * 60_000, tickMs: 30_000 } as const`
  - `REVIEW_PLATFORM_ORDER: readonly Platform[] = ['antigravity', 'codex', 'claude', 'copilot']` (filtered to exclude `authorPlatform`, starting from the author-selected initial `targetPlatform`)
  - `class ReviewRouter`:
    - `selectNextPlatform(task: TaskRecord): { platform: Platform } | { skip: ReviewAttempt } | null` — skips platforms whose `openPerTarget` queue is full or whose non-stale `Budget.headroom(p)` has `100 - percentLeft > REVIEW_THRESHOLDS.maxUsedPercent` (unknown/stale quota is allowed).
    - `tick(): Promise<void>` — for each open auto-approved review task: (a) if unclaimed past `claimWindowMs`, invokes optional `onClaimTimeout` hook (Task 5) or advances to next platform; (b) if claimed past `reviewDeadlineMs` without a posted `<!-- ai-review -->` review on GitHub at `headSha`, releases and advances; (c) when no platform remains, moves task to `failed` and calls `events.reviewExhausted(task)`.

- [ ] **Step 1: Write failing tests** covering: full queue skips to next platform; quota > 80% used skips to next platform (unknown and stale quota do not skip); unclaimed past `claimWindowMs` advances; claimed past `reviewDeadlineMs` without marked GitHub review advances; author platform is never selected; CAS prevents duplicate fallback/digest rows on concurrent ticks; exhausted order fails task and notifies creator's thread.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/review-router.test.ts` → FAIL.
- [ ] **Step 3: Implement** `src/broker/review-router.ts`, `TaskStore` helpers, and `main.ts` wiring.
- [ ] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Add cross-platform review fallback router and quota thresholds`).

---

### Task 5: Headless Read-Only Reviewer Worker Dispatch & Cross-Platform Claude Fallback (Blocked on `#177`)

> **Prerequisite:** `#177` Tasks 3b–4c (`WorkerSupervisor` read-only spawn, worker tool policy, managed-policy preflight) merged on `main`. `#175` (`AcpWorkerAdapter`, `PROFILES.claude`) is already merged.

**Files:**

- Modify: `src/broker/review-router.ts` (wire `onClaimTimeout` to `WorkerSupervisor`)
- Modify: `src/broker/main.ts` (inject `WorkerSupervisor` and `WorkerRepos` into `ReviewRouter`)
- Test: `tests/broker/review-router-workers.test.ts`

**Interfaces:**

- Consumes: Task 4's `ReviewRouter`; `#177`'s `WorkerSupervisor.preflight(task)` and `WorkerSupervisor.spawnReadOnly(task)`; `isVerifiedWorker(platform)` (`src/broker/workers/factory.ts`); `WorkerRepos.forProject(project)` (`src/broker/workers/repos.ts`); `GitHubApi.listPullRequestReviews`.
- Produces:
  - When an auto-approved review task is unclaimed after `claimWindowMs`: if `isVerifiedWorker(task.targetPlatform)` and `WorkerRepos.forProject(task.targetProject)` resolves and `task.targetPlatform !== task.review.authorPlatform`, runs `preflight` + `spawnReadOnly` (no `start_session` card, no Nick DM).
  - For Claude fallback: only runs when `authorPlatform !== 'claude'` (2026-12-10 scope note); a Claude-authored PR never spawns a broker Claude worker.
  - On worker completion: verifies a GitHub review carrying `<!-- ai-review -->` at `headSha` exists before accepting completion; if missing, or if `preflight`/worker fails (including managed-policy refusal, D-T), records `worker_failed` in `review.attempts` and advances the fallback order.

- [ ] **Step 1: Write failing tests** using `#175`'s fake ACP adapter / injected `WorkerSupervisor`: unclaimed review spawns read-only worker and completes when marked GitHub review appears; Antigravity-authored PR falls back to Claude worker with no `start_session` card; Claude-authored PR never spawns a Claude worker; unverified platform or unallowlisted worker repo skips worker spawn and advances fallback; managed-policy refusal advances fallback without retrying.
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/review-router-workers.test.ts` → FAIL.
- [ ] **Step 3: Implement** worker dispatch hook in `src/broker/review-router.ts` and `src/broker/main.ts`.
- [ ] **Step 4: Bump PATCH version, update `README.md` changelog, run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 5: Commit** (`Dispatch headless read-only workers for unclaimed auto-reviews`).

---

### Task 6: Docs, Live Verification, and Issue Closure

**Files:**

- Modify: `docs/design.md` (update Phase 5 status and typed review auto-approval summary)
- Modify: `docs/phase-5.md` (document `#200` decisions, thresholds, and live-check results)
- Modify: `README.md` (document `AGENT_BUS_REVIEW_REPOS` in Setup, bump PATCH version, add changelog entry)
- Modify: `AGENTS.md` (add `src/broker/review-tasks.ts` and `src/broker/review-router.ts` to Key files)

- [ ] **Step 1: Run local live verification** against a test PR on an allowlisted repo (auto-approval without DM, refuse case on stale SHA, `fyi` digest entry, and cross-platform headless worker review) and record results in `docs/phase-5.md`.
- [ ] **Step 2: Update** `docs/design.md`, `docs/phase-5.md`, `README.md`, and `AGENTS.md`.
- [ ] **Step 3: Run `npm run check` and `npm run guards`** → PASS.
- [ ] **Step 4: Commit** (`Document typed review auto-approval and record live check`) and open PR with `Closes #200` (if Nick agrees).
