# Should the broker start Antigravity workers?

**Recommendation for Nick — 2026-12-29.** Wait for upstream on the Antigravity
part of [#228](https://github.com/nickmagruder/agent-bus/issues/228).
Keep [the profile](../src/broker/workers/profiles.ts) unverified and
[the factory](../src/broker/workers/factory.ts) closed to it. On `1.6.4`, a
successful resume can restore a conversation that contains credentials, and a
worker can change files without ever asking the broker. (Update 2026-12-29: in
the [`1.6.5` Wave 3 spike](phase-5.md#wave-3-permission-payload--sandbox-results-2026-12-29-178-antigravity-agy-acp-165),
`write_file` and tested `edit_file` calls prompted `session/request_permission`
in `mode: "default"`, while `edit_file` outside the worktree, `plan` mode, and
the other three blockers remain untested or open.) Either finding alone
disqualifies this build for read-only work.

## Evidence and scope

All Antigravity observations below come from the findings and controls in
the [Windows spike on 1.6.4](phase-5.md#wave-2-spike-results-2026-12-26-174-antigravity-agy-acp-164).
That record includes the lifecycle and teardown controls. This comparison
uses [Claude's implementation](https://github.com/nickmagruder/agent-bus/issues/175)
and its [live checks](../tests/live/claude-acp.live.ts).
No new live runs. Every option, cost and expected protection below is an
**unverified proposal**. Low cost means configuration and probes, medium
adds profile or lifecycle work, high adds a new security boundary. Upstream
delivery dates are unknown. Costs describe local effort.

The four controls must work together. For example, even perfect identification
of the requested tool cannot prevent a workspace server from executing at
startup. Test the actual effects as well as the permission replies.

## Can a resumed conversation expose credentials?

[Spike finding 1](phase-5.md#wave-2-spike-results-2026-12-26-174-antigravity-agy-acp-164)
found the bearer and worker key in conversation SQLite after a turn and in
the write-ahead log after resume. Creation alone passed. Only the session
and port field **names** were confirmed. Off-machine transmission is unknown.
[Claude's initialize delivery](../src/broker/workers/claude-profile.ts)
keeps secrets off command lines. The [adapter's assertMcpServersClean](../src/broker/workers/acp-adapter.ts)
limits where they enter the request. Neither check controls subsequent storage.

- **A. Require upstream to omit secrets before recording anything (recommended,
  medium).** Retain the [stdio bridge](../src/cli/mcp-bridge.ts) and its
  worker identity checks. This could prevent durable copies while the CLI
  still sees live credentials. Require a documented handling policy for
  outbound metadata too. With synthetic values for all four fields, scan
  databases, journals, logs, crash artifacts and captured outbound payloads
  after a turn, cancellation, forced exit and reload. Treat opaque payloads
  as unresolved. Deleting a directory at exit would miss the live exposure.
- **B. Authenticate outside the CLI (high).** Have a broker-owned relay bind
  an authenticated process channel to one run. Give the CLI no reusable
  credential, including in endpoint names or arguments. This could keep
  stored configuration harmless, but another child might impersonate the
  bridge or replay a connection. Prove exclusive binding, cross-run denial,
  revocation on crash and fresh binding on resume. Reject this route if the
  host cannot distinguish the intended bridge from a sibling.

## What stops a write when no request arrives?

[Spike finding 2](phase-5.md#wave-2-spike-results-2026-12-26-174-antigravity-agy-acp-164)
records silent writes inside and outside the workspace even with the sandbox.
Plan mode wrote its own plan. [Claude's mode checks](../src/broker/workers/claude-profile.ts)
enforce default mode and detect drift. The [adapter](../src/broker/workers/acp-adapter.ts)
can reject only requests it receives.

- **A. Use isolated deny rules alone (low).** `write_file(*)` and
  `edit_file(*)` blocked the two observed paths. Bare names failed.
  Additional tools and internal writes could bypass the list. Probe create,
  overwrite, delete, rename, move, shell redirection and plan output with
  each rule missing or malformed. Check file contents outside the repo too.
- **B. Require a read-only filesystem boundary plus those rules (recommended,
  high).** Expose only a read-only project view to the worker tree and
  restrict writable state to private per-run storage. This could contain
  unknown tools but still permits state writes and leaves network access
  unresolved. Verify effective access before launch, then try linked paths,
  sibling folders and child processes. Compare host files and the view
  before and after each attempt. Fail startup if isolation is unavailable.
  Test whether the CLI still authenticates and resumes under that identity.

## Who vouches for the MCP tool?

[Spike finding 3](phase-5.md#wave-2-spike-results-2026-12-26-174-antigravity-agy-acp-164)
shows null `_meta`. [Claude's busTool](../src/broker/workers/claude-profile.ts)
checks CLI-supplied server identity, dynamic source and tool name. The
[adapter](../src/broker/workers/acp-adapter.ts) then checks the
[worker allowlist](../src/broker/workers/types.ts) for a one-time grant.
[Broker policy](../src/broker/service.ts) checks calls that reach it.
It cannot authenticate a different server's permission prompt.

- **A. Wait for CLI-authenticated identity (recommended, medium).** Keep
  returning `undefined` until the CLI binds each call to the exact server
  instance supplied by the broker and the exact tool. This preserves denial
  of lookalikes but blocks worker questions and progress through MCP today.
  Test duplicate server names, forged titles and arguments, absent or
  conflicting metadata, disallowed tools and calls outside an active turn.
  Verify only the intended bridge receives one allowed call.
- **B. Offer a transcript-only worker (high, scope change).** Supply zero
  servers and reject every MCP request. This removes the need to grant
  tool permissions only if workspace discovery is also suppressed. It loses
  the [worker question and resume flow](../src/broker/workers/supervisor.ts).
  Test zero server starts and broker calls, cancellation and delivery of a
  bounded final result. Require a separate product decision before pursuing it.

## Can opening the repo run its configuration?

[Spike finding 4](phase-5.md#wave-2-spike-results-2026-12-26-174-antigravity-agy-acp-164)
shows an empty `--gemini-dir` suppressed global customizations but workspace
hooks fired and MCP processes started. [Claude's session options](../src/broker/workers/claude-profile.ts)
disable hooks and settings sources. [Claude's connector correction](phase-5.md#wave-2-spike-results-2026-12-10-174-claude-only)
also illustrates why the visible tool list needs checking.

- **A. Require upstream workspace suppression (recommended, medium).**
  Combine a private `--gemini-dir` with a verified switch disabling project
  discovery before startup. This would preserve the real project layout.
  Account connectors and ancestor discovery still need testing. Seed harmless
  hooks and servers globally, in parents and in nested workspaces. Check
  process starts, marker files and advertised tools on new and loaded
  sessions. Include a positive control where the probes fire.
- **B. Stage a filtered snapshot (high).** Supply only approved regular files
  in a private tree with clean parents, excluding workspace configuration,
  links and junctions. This could remove startup triggers but changes what
  the worker sees and may go stale. Test traversal, concurrent replacement,
  nested configuration, access back to the original tree and snapshot
  integrity on resume. Filtering alone gives no write protection.

## Decisions for Nick

1. **Wait for upstream or drop support?** Keep Antigravity blocked in
   [#228](https://github.com/nickmagruder/agent-bus/issues/228). Revisit
   when a candidate addresses persistence, trusted identity and workspace
   suppression. If those guarantees cannot be obtained and a separate
   isolation layer is too costly, drop this worker target.
2. **Fund isolation?** Require an independently enforced read-only boundary
   before any verification. Defer the relay and filtered snapshot unless
   upstream leaves a gap worth funding.
3. **Require bus tools?** Keep the existing worker contract. Decline a
   transcript-only variant unless losing interactive handoff is acceptable.

Before enabling anything, require all four sets of probes on the same pinned
build with synthetic credentials, plus fake-server refusals and a clean
restart. On every load reapply model and thought level, verify default mode
and stop on drift. The [resume observation](phase-5.md#wave-2-spike-results-2026-12-26-174-antigravity-agy-acp-164)
recorded both settings resetting. A failed or inconclusive gate keeps the
profile disabled.
