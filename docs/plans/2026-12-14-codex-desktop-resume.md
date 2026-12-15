# Codex Desktop Resume Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Restore authenticated agent-bus calls on the first prompt after Codex Desktop reopens a saved thread.

**Architecture:** For a broker-classified Codex Desktop resume, revoke the old key at `SessionStart` and issue its replacement through `UserPromptSubmit`. A response carrying only a lease notice cannot stand in for credential delivery.

**Tech Stack:** Node.js, TypeScript, SQLite, Vitest, MCP Streamable HTTP.

**Spec:** [#260](https://github.com/nickmagruder/agent-bus/issues/260) and the [Phase 5 attended checks](../phase-5.md#codex-integration-240-2026-12-12).

## Global Constraints

- The broker stores only the session key hash and rejects superseded keys immediately.
- Keep the existing Codex CLI attribution, lease events, and approval and routing behavior.
- Use disposable sessions and report only authentication outcomes for attended verification.

## Review Focus

- A Desktop client may keep its old context even when the resume response is written promptly. Do not hand it two keys before it can act.
- An authenticated call with the new prompt key stops prompt-time refreshes.
- A missed or slow prompt delivery still follows the existing retry rules.
- Codex CLI resume and Desktop startup still count fast start responses as deliveries.

## Task 1 — Restore delivery after Desktop resume

**Files:** `tests/broker/session-key.test.ts` exercises hooks and keyed MCP calls. `src/broker/service.ts` handles resume, `src/broker/store.ts` clears the saved hash, and `src/broker/http.ts` records receipt only when the response carries credentials. `README.md`, `docs/phase-3.md`, `docs/phase-5.md`, and the version files describe the result.

**Interface:** `Store.clearSessionKey(id: string): void` clears the hash and issuance timestamp. An internal `HookResult.contextHasKey` flag enables HTTP receipt tracking and stays out of the response body. Successful use of an issued key still confirms delivery.

- [x] Add an HTTP regression simulating a resumed Desktop that drops fast `SessionStart` context. Use unmarked hooks to exercise the existing Desktop default. Assert one stable session ID, `bad_key` from `check_inbox` with the old key, success with the first prompt's key, and continued success when the next prompt stays quiet. Check logs and storage using booleans so failures cannot print secrets.
- [x] Run `npm test -- tests/broker/session-key.test.ts` and observe the missing first-prompt context before changing delivery logic.
- [x] Clear the key for `codex` + `SessionStart` + `resume` when the saved surface is `desktop`. Use the existing successful-use check and resend path once a key exists. Add coverage for a lease-only response, a missed prompt response, and an already-classified CLI whose resume event has no marker.
- [x] Run the targeted tests, `npm run check`, change guards and the secret scan. Record attended evidence or the gap in the #240 Phase 5 section, including the resume source, stable session identity, first prompt and MCP authentication outcome. Update the changelog and bump the patch version. The npm lockfile is tool-generated.
- [x] Commit `Restore agent-bus keys after Codex Desktop resume`. Request independent review and leave the PR in draft if attended evidence or any other acceptance criterion is outstanding.

The branch review led to keeping lease processing outside the revocation
transaction and asserting that receipt metadata stays off the HTTP wire.
The initial local check passed 2,234 tests with two workers. The attended
Desktop quit/reopen result is recorded in the [Phase 5 notes](../phase-5.md#desktop-resume-authentication-260).
