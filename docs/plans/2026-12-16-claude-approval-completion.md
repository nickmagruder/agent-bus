# Claude approval completion implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan. Track steps using the checkboxes.

**Goal:** Clear Claude approval notifications when the broker receives an exact tool completion and preserve pending approvals when the completion cannot be correlated.

**Architecture:** Document the optional Claude `PostToolUse` configuration and reuse the broker's strict tool-call matching and existing Slack edit. Claude permission requests without an invocation ID retain the turn-level `Stop` fallback. Ignore Claude `PostToolBatch` for approval cleanup because its batch membership cannot be tied to an ID-less prompt.

**Tech Stack:** Node 24, TypeScript, Vitest, SQLite and Slack.

**Spec:** [Phase 4, A11](../phase-4.md), [#278](https://github.com/nickmagruder/agent-bus/issues/278), [Claude hook reference](https://code.claude.com/docs/en/hooks#permissionrequest-input).

## Global constraints

- Keep the 60-second grace, Slack approval decisions and `Stop` cleanup.
- A parallel completion, including one with identical arguments, must leave the other prompt pending. Match Claude completion by exact invocation ID. Reject absent or unusable identity.
- Keep the installed app configuration and live broker out of the test. The upstream setup example is the installation entry point in this repository.
- Track research into an approval-time signal in [#281](https://github.com/nickmagruder/agent-bus/issues/281).

## Review focus

- Claude `PermissionRequest` has no call ID in its documented payload. `PostToolBatch` describes one completed batch and does not prove the pending permission request belongs to that batch. In-process calls can share a broker session. The CLI version is known, but no live parallel/subagent capture was obtained.
- Identical scalar arguments or hashes do not establish invocation identity. Missing identity must not trigger the broker's session-wide cancellation path.
- A delayed exact completion must update the original DM without leaving action buttons, and `Stop` must have no additional approval edit after completion.

Independent plan review on 2026-12-16 found two blockers. The plan now
updates both legacy Claude fieldless-event assertions and verifies the
documented ID-less payload after the grace period. The Codex compatibility
case remains covered.

### Task 1: Wire exact completion cleanup and preserve ambiguous waits

**Files:** `src/broker/service.ts`, `tests/broker/hooks.test.ts`, `README.md`, `AGENTS.md`, `docs/phase-4.md`, `docs/plans/README.md`, `package.json`, `package-lock.json`, `src/broker/mcp.ts`, and this plan.

**Interfaces:** Use the existing `BusService.hook` path, `HookInput.toolCallId`, `exactToolCallId` and `Approvals.cancelForSession`. Keep the hook protocol, store and Slack APIs unchanged.

- [x] Update the two legacy Claude fieldless-completion cases to require exact identity or fall back to `Stop`. Add the ID-less Bash approval regression. Assert the unrelated completion and batch leave the still-held prompt pending, and after grace the still-actionable DM remains unchanged until `Stop` edits it once and removes the buttons.
- [x] Extend the existing late-DM test with an unrelated completion using identical arguments and a different ID, followed by the exact completion. Assert one edit of the original DM with `Answered in the app` and no action blocks. Assert the later `Stop` creates no additional edit.
- [x] Run `npm test -- tests/broker/hooks.test.ts tests/broker/approvals.test.ts` and verify the new ambiguity regression fails before the fix.
- [x] Stop Claude `PostToolBatch` and Claude `PostToolUse` without an exact call ID from entering cancellation. Reuse the existing scoped matcher for valid completion events.
- [x] Document optional Claude `PostToolUse` with a five-second timeout and document the exact-match and `Stop` behavior. Update Phase 4 and bump the patch version and changelog.
- [x] Run the targeted tests (243 passed), the full check with three Vitest workers (2,295 passed), and the staged secret scan (clean). Commit the implementation and check the committed diff with the change guards before pushing.
