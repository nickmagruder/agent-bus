# Codex CLI Launch Attribution Implementation Plan

> **For agentic workers:** Use the vendored `executing-plans` skill for inline implementation. Steps use checkboxes for execution progress.

**Goal:** Give interactive Codex CLI users a launch path that supplies the CLI marker without sharing an App Server daemon.

**Architecture:** Add a PowerShell launcher that sets the surface marker for one invocation and passes `--no-daemon` to Codex. Document an attended routing rule based on the confirmed launch path for each session, since the hook label alone cannot prove Desktop or CLI identity.

**Tech Stack:** PowerShell 5.1, TypeScript, Vitest.

**Spec:** [Phase 5 attended routing](../phase-5.md#codex-integration-240-2026-12-12) and [issue #258](https://github.com/nickmagruder/agent-bus/issues/258).

## Global constraints

- Keep Codex Desktop's hook setup, resume, authentication, and approval policy intact.
- Keep peer routing gated. Exclude daemon-backed and unknown-launch sessions from use as attended routing candidates.
- Do not start, stop, or reconfigure the shared daemon.
- Use 0.29.38 after #263 ships at 0.29.37.
- Size excludes the npm-generated `package-lock.json` changes.

## Review focus

- Tests cover the launch arguments, parent marker restoration on success and error, and broker registration with and without the marker.
- An inherited daemon marker can look like CLI evidence. The documented gate requires launch provenance for both Desktop and CLI.

## Task 1. Provide the verified CLI launch path

**Files:** Add `scripts/run-codex-cli.ps1` and `tests/win/codex-cli-launch.win.ts`. Update `tests/cli/hook.test.ts`, `README.md`, `docs/phase-5.md`, `docs/plans/README.md`, and the release version locations.

**Interfaces:** Invoke the launcher in PowerShell from the project directory, using the installed `codex` command and forwarding its arguments. The existing hooks continue to read `AGENT_BUS_HOOK_SURFACE`.

- [x] Add a Windows test with a fake Codex command. Check ordinary invocation versus the launcher, including `--no-daemon`, the marker, forwarded args and restoration. Run `npm run test:win -- tests/win/codex-cli-launch.win.ts` and confirm the launcher is missing.
- [x] Add the launcher and repeat the Windows test. Add hook-to-broker fixtures for no-daemon CLI, daemon without the marker, and Desktop. Require hook verification and the observed stored labels.
- [x] Document supported versions, explicit attended routing exclusion, and the provenance of the sanitized #240 observations. Record the limits of fixture evidence.
- [x] Run local checks. `npm run check` and the coverage retry with `VITEST_MAX_WORKERS=2` each passed all 2,235 tests. The first Windows coverage run reported a timeout and a temporary-directory cleanup failure. All 12 Windows tests passed separately. Change guards and the staged secret scan passed.
- [x] Request independent review on the draft PR. The completed review is recorded on [PR #261](https://github.com/nickmagruder/agent-bus/pull/261#pullrequestreview-6337209711).
- [x] Correlate a fresh attended launcher session and a shared-daemon launch with their broker registrations. See the [Phase 5 trial notes](../phase-5.md#surface-evidence-and-routing-exclusion).
