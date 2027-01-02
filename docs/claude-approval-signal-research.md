# Claude Code in-app approval signals

Research for [#281](https://github.com/nickmagruder/agent-bus/issues/281),
2026-12-26, with a live trial for
[#435](https://github.com/nickmagruder/agent-bus/issues/435) on 2026-12-29.
Can agent-bus learn that I approved a Claude Code prompt in the app before the command
finishes, and know which call it was?

## Answer

- **No settings hook does this.** Two other supported features report it, each
  with the call's exact `tool_use_id`: a mod's `tool.run` event, which fires
  after the approval and before the tool runs, and the OpenTelemetry
  `claude_code.tool_decision` event, which is exported in batches.
- **The call is identified, but the waiting Slack ping isn't.** That ping comes
  from the `PermissionRequest` hook, which has no `tool_use_id`. Matching the two
  is still ambiguous when identical calls wait at once.
- **A live trial confirmed `tool.run`** in the terminal and the Desktop Code tab, both
  on Claude Code 2.1.358. It fired before the command ran, with the same call ID as
  `tool.check`.
- **A broker change is worth designing**, for approvals only. A denial or an
  interruption at the prompt produced no further event from either hook.

The OpenTelemetry route wasn't tested. The trial mod is removed, and no hook, setting
or code in agent-bus changed.

## Scope

- **Read in part, not in full:** the relevant sections and keyword matches of the
  pages linked below, plus the Claude Code changelog up to 2.1.358 and Anthropic's
  published type declarations for mods.
- **Web searches:** none. Every claim rests on a primary page, not a search summary.
- **Checked by comparing versions:** when `tool.run` first appeared in the published
  declarations.
- **Tested live on 2026-12-29:** `tool.check` and `tool.run` only. See
  [Live trial](#live-trial-2026-12-29).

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

## Live trial (2026-12-29)

**Setup:** a throwaway mod logged the start and end of `tool.check` and `tool.run`,
and passed every call through unchanged. It logged event names, IDs, tool names,
outcomes and times, but no commands or output. I answered every prompt by hand, in one
session per app, with prompts on (`default` permission mode) and Sonnet 5.6. Each case
ran once per app, using Bash calls that only started a timer or printed a word.

| App                             | Claude Code | `tool.run` fires? |
| ------------------------------- | ----------- | ----------------- |
| Terminal                        | 2.1.358     | Yes               |
| Desktop Code tab, local session | 2.1.358     | Yes               |

**Observed**, with the same pattern in both apps:

| Case                               | Events, in order                                                                                     |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| One 25-second command, allowed     | `tool.check` returns `ask`, `tool.run` starts, then ends about 25 seconds later                      |
| Two different calls in one message | The full sequence for the first call, then for the second. Each call has its own ID                  |
| Two identical calls in one message | The same, and the IDs still differ                                                                   |
| A subagent's call                  | The same as one call, plus an `agentId` on every event                                               |
| Denied at the prompt               | `tool.check` returns `ask`, then nothing                                                             |
| Interrupted while the prompt waits | `tool.check` returns `ask`, then nothing                                                             |
| Interrupted while the command runs | `tool.run` starts, then ends with an error and its abort signal set, long before the 60-second timer |

- **Timing:** in the 25-second case, `tool.run` started 13.6 seconds (terminal) and 15.2
  seconds (Desktop) after `tool.check` returned `ask`, while the prompt waited for me. The
  command then ran for 25.4 and 25.3 seconds. So the signal comes at the approval, not
  at the end.
- **IDs:** each call kept one `tool_use_id` across all its events.
- **Parallel calls ran one at a time.** The second call's `tool.check` came only after the
  first call's `tool.run` had ended, so two prompts never waited together.
- **The subagent's launch** is a call of its own. Its `tool.run` ended in under 0.1
  seconds, before the subagent's command was even checked.
- **Loading:** a mod in the project's `.claude/skills` folder didn't load in a
  `claude -p` run before the folder had been opened interactively, and did afterwards.
  The likely reason is folder trust, which wasn't tested on its own.

**Not tested:**

- two prompts waiting at once in one session, for example from two subagents or from
  tools that can run in parallel
- the order of `tool.run` and the `PermissionRequest` hook, which the mod didn't log
- "always allow", auto mode, and approvals sent from Slack
- tools other than Bash, apart from one file read and the subagent launch
- the VS Code panel, SSH, WSL and cloud sessions, and other Claude Code versions

## Is a broker change worth designing?

**Judgment:** yes, as a small addition to what agent-bus does now.

- **What it fixes:** the stale ping during a long command that I approved in the app. The
  broker could clear it when `tool.run` starts, instead of waiting for `PostToolUse`.
- **What it doesn't fix:** a denial or an interruption at the prompt. The two look the same
  to these events and like a prompt still waiting, so the existing signals must still
  clear those pings. A missing `tool.run` must never be read as a denial.
- **Matching:** the ping still has no call ID, so the rules in
  [Matching the approval to the waiting ping](#matching-the-approval-to-the-waiting-ping)
  stand. One call waiting at a time, as seen here, gives a single match. If two identical
  calls ever wait together, leave both pings alone.
- **Cost:** a mod that stays installed and runs with my full user access. The design should
  weigh that against how much a stale ping matters, send no more than the hooks already
  send, and keep working when the mod is missing or `tool.run` changes.

Before building it, test two prompts waiting at once and the order of `tool.run` and
`PermissionRequest`. Installing any mod is still my decision.

## Follow-up (2027-01-01)

The design and its recommendation are in
[clearing a stale Claude approval ping](claude-approval-clearing.md)
([#465](https://github.com/nickmagruder/agent-bus/issues/465)). It corrects one
assumption above: a Claude ping isn't cleared at `PostToolUse` today, because it
has no call ID to match.

**The two gaps are still not tested.** Two prompts waiting at once needs only a
log-only `PermissionRequest` hook. The order of `tool.run` and
`PermissionRequest` needs a mod loaded, which I haven't approved. The design note
says how to test them.

[types]: https://github.com/anthropics/claude-code/blob/9ec81ab821ef357344c499f9bdaa9d5b55e0950d/mods/types/claude-code.d.ts
[first-run]: https://github.com/anthropics/claude-code/blob/f1f87e56d3b823cedf87c55d7b972150644ae310/mods/types/claude-code.d.ts
