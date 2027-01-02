# Clearing a stale Claude approval ping

Design for [#465](https://github.com/nickmagruder/agent-bus/issues/465),
2027-01-01. **Status: step 1's broker change is built (0.68.4). Nothing is
installed**, and step 2 is only proposed. The checks under
"Check before building" have not been run: run them before adding the hooks.
The [decisions](#decisions) are mine to
make; the first is made. Background:
[in-app approval signals](claude-approval-signal-research.md).

The problem: I approve a Claude Code prompt in the app, and the Slack DM for it
goes out anyway when the 60-second grace ends, with buttons that can no longer
do anything.

## Recommendation

1. **Clear the ping when the call finishes**, with `PostToolUse` and
   `PostToolUseFailure` hooks. It needs no mod.
2. **Don't install a mod yet.** Have step 1 record how long each call ran, and
   decide from those numbers.

## What happened before 0.68.4

Nothing clears a Claude permission ping because its call ran.
`PermissionRequest` sends no `tool_use_id`, so the held ping has none, and the
broker won't match a completion that has an ID to a ping that doesn't (Codex is
the one exception). The documented optional `PostToolUse` hook therefore doesn't
help Claude either. The ping is cleared only by a later session signal: `Stop`,
`UserPromptSubmit`, `SessionStart`, `SessionEnd`, a keyed agent-bus call or a
newer prompt. So any prompt approved in the app can still DM, not only one for a
long command. Separately, the DM's buttons go at the approval's deadline (10
minutes after the grace) or at a broker restart, and it then reads "Expired".
They also go when its hook stops listening, and it then says the app stopped
waiting. A command running longer than the deadline has no live buttons by the
time its completion arrives.

## How often it happens

From my broker database and session transcripts on 2027-01-01, counts only. A
ping was matched to a call by the hash of tool name and input, recomputed from
the transcript. The script isn't committed.

- 220 Claude permission pings. 112 carry no tool name or hash (all from
  2026-12-22 or earlier) and are left out.
- Of the other 108, 61 were sent, each with an approval attached.
- 49 of the 61 matched a call. The other 12 didn't; why wasn't checked.

| Of the 49 sent pings                | Shell | `AskUserQuestion` | Other | Total |
| ----------------------------------- | ----- | ----------------- | ----- | ----- |
| Result within 60 s: stale when sent | 10    | 9                 | 1     | 20    |
| Refused                             | 2     | 0                 | 0     | 2     |
| Result later: waiting, or running   | 14    | 12                | 1     | 27    |

- **Completion hooks** could have prevented up to 20.
- **A mod** could have prevented at most 15 more: the later shell and other
  results. That is an upper bound, because the transcript doesn't separate the
  wait for my answer from the run time. An `AskUserQuestion` result is the answer
  itself, so its 12 later pings were right to send.

## Step 1: clear at completion

**Hooks:** `PostToolUse` and `PostToolUseFailure`, both `async: true` so no call
waits on them ([hooks reference](https://code.claude.com/docs/en/hooks)), running
the same `agent-bus hook` command, with a matcher for the tools that can prompt.

**Broker**, to ship before the hook config:

- Map `PostToolUseFailure` to a completion. Today any event other than a prompt
  means the session moved on, and one outside `TOOL_EVENTS` isn't limited to one
  call, so adding that hook first would drop every ping of the session.
- Let a Claude completion match a ping with no call ID by tool name and input
  hash, **only when exactly one candidate ping has them**. The sibling check in
  `matchesToolScope` already does this for Codex's plain pings. Applying it to a
  waiting approval is [decision 1](#decisions).
- A ping cleared that way doesn't say "Answered in the app", which is what
  `movedOnLine` writes for `PostToolUse`: a name and hash match doesn't prove
  that this prompt was answered. It says an identical call finished and to check
  the app.
- Either way the completion records the call as done, separately from the DM's
  wording. `store.ts` treats only the `PostToolUse` reason as done, so a new
  reason for the wording would leave the finished call a candidate, and later
  runs of the same command would never be cleared. This includes a ping already
  closed by a newer prompt or a keyed call while its command still ran, which
  today's code doesn't record. Even then, a denied call never completes and two
  identical calls that overlapped are never told apart: both only leave DMs as
  they are today. A prompt denied from Slack never
  runs, so it is not a candidate.
- A Claude completion doesn't clear the idle alert. The hooks are `async`, so one
  can arrive after the `Stop` that armed the alert.
- Pass on `duration_ms` and record it when a ping is cleared. The call's end
  minus its run time shows when it was approved, so the log then says how many
  DMs a signal at approval would have prevented.

**What it leaves:** a command still running at 60 seconds still gets the DM. Its
message is edited when the command ends instead of at `Stop`.

**Risk:** a completion from an identical call could clear the ping of one still
waiting, if the finished call isn't among the candidates: it never pinged, or its
ping is older than the 15 minutes (`APPROVAL.staleMs`) candidates go back, which
a long command can easily be. So the build should count candidates for this
match over the whole session; an extra one only leaves a DM as it is today. For a
call that never pinged the risk remains. I lose that DM and its buttons; the
app's prompt stays, and nothing is ever approved by clearing. The wrongly
cleared call is then recorded as done while it still waits, so if an identical
prompt follows, its completion can clear that one too, and so on while
identical prompts keep overlapping.

**Cost:** one hook process per matched call. Process start can take seconds on a
loaded machine, which `async` keeps out of the call's way but not off the CPU.

**Check before building**, with a log-only hook:

- Two background subagents that each need approval, neither answered: does the
  second `PermissionRequest` arrive while the first waits? This is the first of
  the issue's two gaps.
- `tool_input` hashes the same at `PermissionRequest` and `PostToolUse`,
  `AskUserQuestion` above all: its answer may be added to the input. If so, its 9
  pings aren't fixed this way.
- A background command's `PostToolUse` fires when it starts.
- A parallel subagent's `PostToolUse` between a read-only prompt and its
  `Notification` doesn't break the pairing in `justSkippedReadOnly`.

## Step 2, if the numbers justify it: a `tool.run` mod

- **Mod:** one `tool.run` handler that reports the call without waiting for the
  broker and then passes it on unchanged. No `tool.check` handler, so no code in
  it returns a decision.
- **Sends:** session ID, tool name, input hash and call ID, which the completion
  hooks already send. Not the command or its output.
- **Broker:** a new `ToolRun` event in `TOOL_EVENTS` that clears the DM but
  doesn't mark the call done: the call has only started. Its ping stays a
  candidate (as any reason other than `PostToolUse` does in `store.ts`), and the
  broker stores the call ID on it. The completion with that ID then matches that
  ping only, never an identical waiting one by hash. It also records that
  already closed ping's call as done, which today's code can't: it only closes
  pings still held or sent. The DM gets its own line after `ToolRun`, that an
  identical call started and to check the app. Broker first: an older one
  would treat the unknown event as the session moving on and drop every ping.
- **Risk added:** `tool.run` fires for allowed calls too, so an identical call
  that needed no prompt could clear a waiting ping, as in step 1.
- **Order:** the report may arrive before the `PermissionRequest` request does.
  If the test below shows it can, the broker keeps each report for 30 seconds,
  the hook sends its process start time, and a ping is dropped only for a report
  newer than that start, so an earlier identical call can't suppress it.
- **Excluded:** `AskUserQuestion` and `ExitPlanMode` until their timing is tested.
- **Identical waiting calls:** a newer prompt already supersedes the older ping,
  so only the newest DM stays, and the superseded one still counts as a
  candidate: neither report clears the newest by hash. A subagent's calls are in
  the same session and follow the same rule.
- **Missing or broken mod:** today's behaviour, plus step 1. No report is ever
  read as a denial or as "still waiting".

**Open:** how the mod authenticates to the broker. It can make HTTP requests, but
whether it can read the platform token, or run `agent-bus hook` instead so the
token and hashing stay in one place, wasn't checked.

### What keeping it installed costs

- It runs with my full user access in every session. A `tool.check` handler can
  answer `allow`, so a changed copy of the mod could approve calls; how far my
  rules still apply then depends on Claude Code's built-in guard
  ([mods overview](https://code.claude.com/docs/en/plugins/mods/overview)).
- Its source must not sit under `src/`, `tests/` or `docs/`, where edits can be
  approved from Slack, and it must be installed as a reviewed copy, not loaded
  from a checkout that agents edit. Every update is then a reinstall.
- `tool.run` is in the type declarations but not on the mod pages read for the
  research, so a release could change it and the mod would stop working
  silently.
- It doesn't run in Desktop WSL sessions, nor in SSH sessions when installed only
  on this computer.

## Not covered by either step

A denial or an interruption at the prompt sends no completion, so those pings
still wait for a session signal. So does cancelling a command that is running:
the [hooks reference](https://code.claude.com/docs/en/hooks) says that doesn't
fire `PostToolUseFailure`. It also describes an `Interrupt` event for an
interrupt that ends the turn, which the broker already treats as the session
moving on; whether adding that hook covers these cases wasn't tested.

## Not tested

Neither of the issue's two gaps was tested:

- **Two prompts waiting at once** in one session. The
  [Phase 4 live check](phase-4.md#results-claude-code-2026-12-06) saw a second
  parallel subagent prompt supersede the first, but that doesn't show they
  overlapped: an in-app answer leaves the first ping held either way. This needs
  only the log-only `PermissionRequest` hook in step 1's checks, no mod.
- **The order of `tool.run` and `PermissionRequest`.** This needs a mod loaded,
  which I haven't approved: a throwaway log-only one beside that hook, both
  writing timestamps, removed afterwards.

The design above doesn't depend on either answer: identical waiting calls are
left alone, and step 2 handles either order.

## Decisions

1. **May a completion clear a waiting Claude approval matched only by tool name
   and input?** This relaxes the strict identity rule for approvals
   ([#262](https://github.com/nickmagruder/agent-bus/issues/262)). It can only
   take Slack buttons away, never approve, but it can take them from a prompt
   that still waits when an identical call that never pinged finishes, and
   then, in turn, from later identical prompts.
   **Decided 2027-01-01: yes**, with the limits above.
2. **Add the two hooks to my Claude settings** once the broker change is out, and
   a log-only one first for the checks above. Recommended: yes.
3. **Install a mod?** Recommended: not now.
4. **Load a throwaway mod to test the event order?** Recommended: only if the
   numbers from step 1 make step 2 worth considering.
