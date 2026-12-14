# Quota Visibility Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Expose all stored per-window quota readings and observation timestamps across all four platforms via MCP, show observation timestamps on every quota card, and document Claude's quota source limits.

**Architecture:** Extend `Budget` (`src/broker/budget.ts`) with per-window queries (`quota`, `allQuota`, `needsRefresh`) sharing row loading and reset/staleness helpers with `headroom()`, and update `headroomLine()` to format `(read <time>)` in the `${stale}` slot when fresh while keeping `(stale: read <time>)`. Add read-only `list_quota` in `src/broker/mcp.ts` wired to `BudgetPoller.refresh()` via `McpDeps.refreshBudget`, add `'list_quota'` to `OWN_APPROVABLE_NAMES` in `src/broker/approval-tier.ts`, and document the plan review and Claude source findings in `docs/phase-3.md`.

**Tech Stack:** Node 24, TypeScript (erasable syntax, `.ts` relative imports), Zod, `@modelcontextprotocol/sdk`, `node:sqlite`, Vitest.

**Spec:** [Issue #265](https://github.com/nickmagruder/agent-bus/issues/265), extending [Quota left](../phase-3.md#quota-left-70-part-1-0250-2026-11-29).

## Global Constraints

- Erasable TypeScript only; relative imports end in `.ts`; no `.only`, `.skip`, or lint/type suppressions.
- Public repo: no account identifiers, emails, tokens, Slack IDs, or local paths in code, docs, or fixtures.
- Self-reported window names are untrusted agent text: quote them in text summaries and carry a data-not-instructions note in both `content` and `structuredContent`.
- Keep PR diff under ~400 changed lines (excluding `package-lock.json`).

## Review Focus

- **Stale vs. reset-since-observed alignment:** Share `hasResetSinceObserved(row, nowMs)` (`observedMs < resetsMs && resetsMs <= nowMs`, guarded with `Number.isFinite`) across `headroomFromRows()`, `QuotaWindow.stale`, and `Budget.needsRefresh()`. Unused buckets with `resetsAt <= observedAt` stay live and non-stale; rows with `!isSource(row.source)` are skipped in `quota()` and trigger `needsRefresh()`.
- **No-live-session platforms & Antigravity pools:** `list_quota` returns all four platforms (`claude`, `codex`, `antigravity` both pools, `copilot`) even with zero active sessions, ordering stored rows deterministically (`ORDER BY used_percent DESC, window ASC`).
- **On-demand refresh, cooldown & concurrency:** Default `list_quota` refreshes missing/stale/invalid polled targets concurrently (`Promise.allSettled`); `refresh: true` bypasses `needsRefresh()` to attempt all targets (still bounded by `BUDGET_POLL.minGapMs` and `inFlight` coalescing inside `BudgetPoller.refresh()`); `refresh: false` skips polling. Rejecting pollers preserve cached rows.
- **Dual delivery & sanitization:** `list_quota` returns `note` plus every window field (`window`, `usedPercent`, `windowMinutes`, `resetsAt`, `source`, `observedAt`, `stale`, `incomplete`) in both `structuredContent` and `content` (`JSON.stringify`-quoting `self-reported` labels).
- **Keyed auth & approval tier:** `list_quota` validates via `requiredKeyArg` + `requireKeyedSession` (`platform: onPlatform` avoids shadowing), guards `!deps.budget` (`not_allowed`), and `approval-tier.test.ts` covers both admitted (`claude`/`codex`) and rejected (`copilot`/`antigravity`/cross-delimiter) cases for `list_quota`.

---

### Task 1: Per-window `Budget` queries and always-visible `headroomLine` timestamps

**Files:**

- Modify: `src/broker/budget.ts`
- Test: `tests/broker/budget.test.ts`, `tests/broker/copilot-billing.test.ts`, `tests/broker/list-agents.test.ts`

**Interfaces:**

- Produces in `src/broker/budget.ts`: `QuotaWindow`, `PlatformQuota`, `Budget.quota(platform)`, `Budget.allQuota(platforms?)`, `Budget.needsRefresh(platform)`, shared `headroomFromRows()`, and `headroomLine()` showing `(read ${time(headroom.observedAt)})` in place of `${stale}` when fresh (before `(incomplete coverage)`).

- [x] **Step 1: Write failing tests** in `tests/broker/budget.test.ts` (20-minute-old reading showing timestamp without stale warning, fresh + `incomplete: true` placement, `quota`/`allQuota`/`needsRefresh` across missing rows, empty `record(..., [])`, partial reset, `resetsAt <= observedAt`, stale-while-`headroom`-unknown, no account fields), update fresh `headroomLine` assertions in `tests/broker/budget.test.ts` and `tests/broker/copilot-billing.test.ts` (formatting `resetsAt` vs `observedAt` distinctly), and add a 20-minute-old reading card test in `tests/broker/list-agents.test.ts`.
- [x] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/budget.test.ts tests/broker/copilot-billing.test.ts tests/broker/list-agents.test.ts`.
- [x] **Step 3: Implement** Task 1 in `src/broker/budget.ts`.
- [x] **Step 4: Re-run tests** and verify PASS.
- [x] **Step 5: Commit** `src/broker/budget.ts` and the three test files.

### Task 2: `list_quota` MCP tool, on-demand refresh, approval tier, and docs

**Files:**

- Modify: `src/broker/mcp.ts`, `src/broker/main.ts`, `src/broker/approval-tier.ts`, `src/broker/budget-poller.ts`
- Modify: `docs/phase-3.md`, `docs/phase-4.md`, `README.md`, `AGENTS.md`, `package.json`, `package-lock.json`
- Test: `tests/broker/http.test.ts`, `tests/broker/approval-tier.test.ts`

**Interfaces:**

- Consumes: `Budget.quota`, `Budget.allQuota`, `Budget.needsRefresh`, `PlatformQuota`, `QuotaWindow`, `headroomLine` from `src/broker/budget.ts`.
- Produces in `src/broker/mcp.ts`: `McpDeps.refreshBudget?: ((platform: Platform) => Promise<boolean>) | undefined`, read-only `list_quota` tool returning `{ platforms, refreshed, note }` in `structuredContent` and per-window details + `note` in `content`.
- Produces in `src/broker/main.ts`: shared `refreshBudget` callback passed to `TaskSlack` and `startHttpServer`.
- Produces in `src/broker/approval-tier.ts`: `'list_quota'` in `OWN_APPROVABLE_NAMES`.

- [ ] **Step 1: Write failing tests** in `tests/broker/http.test.ts` (tool list; separate `startBroker` block with injected `now` and fake pollers for all 4 platforms with no live sessions, Antigravity both pools, `platform` filter, default stale/missing refresh, `refresh: true` respecting 5-min cooldown, `refresh: false`, rejecting poller preserving cache, `!deps.budget`, `missing_key`/`bad_key`/`wrong_platform`, no account IDs/secrets) and `tests/broker/approval-tier.test.ts` (`list_quota` admitted and rejected cases).
- [ ] **Step 2: Run tests to verify failure:** `npx vitest run tests/broker/http.test.ts tests/broker/approval-tier.test.ts`.
- [ ] **Step 3: Implement** `list_quota` in `src/broker/mcp.ts`, `refreshBudget` wiring in `src/broker/main.ts`, `'list_quota'` in `src/broker/approval-tier.ts`, and `src/broker/budget-poller.ts` comment.
- [ ] **Step 4: Update docs & version:** document Claude's quota source investigation (`statusLine.rate_limits` requires active CLI turn; no standalone CLI/API subscription endpoint; keep `report_usage`) in `docs/phase-3.md`, add `list_quota` to `docs/phase-4.md`, `README.md` (MCP tools table, Antigravity eager config, changelog), and `AGENTS.md`, and bump version (`0.29.36` in `package.json`, `package-lock.json`, `SERVER_INFO.version`, `README.md`).
- [ ] **Step 5: Verify & commit:** run `npm run check` and `npm run guards`, check `git diff --shortstat origin/main...HEAD -- . ':(glob,exclude)**/package-lock.json'`, and commit.
