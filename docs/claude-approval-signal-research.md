# Claude Code in-app approval signals

Research for [#281](https://github.com/nickmagruder/agent-bus/issues/281),
2026-12-26. Can agent-bus learn that I approved a Claude Code prompt in the app
before the command finishes, and know which call it was?

## Answer

- **No settings hook does this.** Two other supported features report it, each
  with the call's exact `tool_use_id`: a mod's `tool.run` event, which fires
  after the approval and before the tool runs, and the OpenTelemetry
  `claude_code.tool_decision` event, which is exported in batches.
- **The call is identified, but the waiting Slack ping isn't.** That ping comes
  from the `PermissionRequest` hook, which has no `tool_use_id`. Matching the two
  is still ambiguous when identical calls wait at once.

Nothing here was tested live. No hook, setting or code changed.

## Scope

- **Read in part, not in full:** the relevant sections and keyword matches of the
  pages linked below, plus the Claude Code changelog up to 2.1.358 and Anthropic's
  published type declarations for mods.
- **Web searches:** none. Every claim rests on a primary page, not a search summary.
- **Checked by comparing versions:** when `tool.run` first appeared in the published
  declarations.
- **Not checked:** whether the Claude Code versions in use here, in the terminal or
  inside the Desktop app, have `tool.run`.

## Settings hooks

**Sources say** ([hooks reference](https://code.claude.com/docs/en/hooks)):

| Event                                | When it runs                              | Call ID       | Reports an approval?                          |
| ------------------------------------ | ----------------------------------------- | ------------- | --------------------------------------------- |
| `PreToolUse`                         | Before the permission check               | Yes           | No, too early                                 |
| `PermissionRequest`                  | As the prompt is about to appear          | No            | No                                            |
| `Notification` (`permission_prompt`) | After about six seconds without an answer | No            | No                                            |
| `PermissionDenied`                   | On an auto mode classifier denial         | Yes           | No, and not for a denial in the dialog either |
| `PostToolUse`                        | After the tool finishes                   | Yes           | Only once the command is done                 |
| `PostToolBatch`                      | After every call in the batch             | Yes, per call | Later still                                   |

**Judgment:** the event list has no event for accepting a prompt, so hooks alone
can't close the gap in #281.

## Mods: `tool.run`

A mod is a plugin with functions that run inside Claude Code.

**Sources say:**

- `tool.run` fires "when a call has been allowed and is about to run", after
  whatever settled the ask, and never for a refusal
  ([type declarations][types]). Its input has the tool, its arguments, the
  `tool_use_id`, and `agentId` in a subagent.
- `tool.check` fires after `PreToolUse` and before the prompt. `next(e)` returns
  `allow`, `ask` or `deny`
  ([mod events](https://code.claude.com/docs/en/plugins/mods/events)). It carries
  `tool_use_id` on a real call. The declarations say the ID is "the same at every
  event of the call".
- An `ask` from `tool.check` doesn't always reach me: auto mode's classifier or a
  `PermissionRequest` hook can settle it first.
- Mods can make HTTP requests with `$.http.fetch`
  ([mods API](https://code.claude.com/docs/en/plugins/mods/api)).
- A mod hook that fails is skipped and the tool runs. A hook that may match a tool
  has side effects, such as turning off background web fetches for that tool.

**Surfaces** ([where mods run](https://code.claude.com/docs/en/plugins/mods/overview#where-mods-run)):

| Surface                         | Hooks run?                                    |
| ------------------------------- | --------------------------------------------- |
| Terminal                        | Yes, 2.1.287 or later                         |
| Desktop Code tab, local session | Yes, 2.1.286 or later                         |
| Desktop, SSH session            | Not for a mod installed only on this computer |
| Desktop, WSL session            | No                                            |
| VS Code panel                   | Yes                                           |
| `claude -p` and the Agent SDK   | Yes                                           |
| Cloud session                   | Only if the plugin reaches it                 |

**Version of `tool.run`:** those minimums are for mods in general. `tool.run` first
appears in the [declarations published 2026-11-14 UTC][first-run], between the
releases of 2.1.325 and 2.1.326. The changelog doesn't announce it. Its first
mention there is a 2.1.333 addition
([changelog](https://code.claude.com/docs/en/changelog)), so 2.1.333 is the
earliest version it confirms.

**Judgment:**

- This is the best candidate. It comes at the right moment and names the call.
- `tool.run` fires for every allowed call, prompted or not. That is fine for
  clearing a ping: once a call starts, its prompt is no longer waiting.
- `tool.run` is in the declarations but not on the mods pages read here, so it may
  change more than a documented hook would.

## OpenTelemetry: `tool_decision`

**Sources say** ([monitoring](https://code.claude.com/docs/en/monitoring-usage#tool-decision-event)):

- The event is logged when a permission decision is made. It has `decision`,
  `source`, `tool_name` and a `tool_use_id` that matches the one passed to hooks
  (since 2.1.119, per the changelog).
- In the terminal, `source` is `user_temporary` or `user_permanent` only for the
  answer at the prompt. In Agent SDK and `-p` sessions, later calls that match the
  saved grant report the same values.
- Desktop and VS Code host Claude Code through the SDK's `canUseTool` callback
  ([environment variables](https://code.claude.com/docs/en/env-vars)).
- It needs `CLAUDE_CODE_ENABLE_TELEMETRY=1`, a logs exporter and a collector. Logs
  export every 5 seconds by default (`OTEL_LOGS_EXPORT_INTERVAL`).
- Desktop Code tab sessions can export it, using variables in managed settings
  ([Desktop](https://code.claude.com/docs/en/desktop)).

**Judgment:**

- It names the approved call, but it is a weaker fit than `tool.run`. The broker
  would need an OTLP receiver, and a short command can finish before its batch is sent.
- In Desktop, `source` alone doesn't prove that I just answered a prompt.

## Agent SDK

**Sources say:** the `canUseTool` callback gets `toolUseID`
([TypeScript reference](https://code.claude.com/docs/en/agent-sdk/typescript)). The
`session_state_changed` message shows a session leaving `requires_action`, but the
documented fields include no call ID.

**Judgment:** both go to the program that hosts the session. For a Desktop session
that is the Desktop app, so agent-bus can't see them. They help only in sessions
agent-bus hosts itself.

## Matching the approval to the waiting ping

**Judgment:**

1. `PreToolUse` or `tool.check` gives a call's ID, tool name and input.
2. `PermissionRequest` then gives the tool name and input without the ID.
3. One waiting call with that input in that session gives a single match, unless a
   hook rewrote the input between the two events.
4. Two identical waiting calls can't be told apart. agent-bus should leave both
   pings alone, as it does now, and rely on `PostToolUse` or `Stop`.

Creating the ping from `tool.check` would give it an ID from the start. It would
also ping for asks that never reach me, and remote approvals would still answer
through `PermissionRequest`, so that needs its own design.

## Suggested next step

**Judgment:** try a small mod that only logs `tool.check` and `tool.run`, on both
the terminal and Desktop, before designing anything. It should record:

- whether `tool.run` arrives before a long command finishes, in each app
- the ID and order of events for one call, two different parallel calls and two
  identical parallel calls
- the same for a subagent's call
- what happens on a denial and on an interrupted turn

A mod runs with my full user access, so installing one is my decision.

[types]: https://github.com/anthropics/claude-code/blob/9ec81ab821ef357344c499f9bdaa9d5b55e0950d/mods/types/claude-code.d.ts
[first-run]: https://github.com/anthropics/claude-code/blob/f1f87e56d3b823cedf87c55d7b972150644ae310/mods/types/claude-code.d.ts
