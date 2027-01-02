# Phase 4: Approve lower-risk prompts from Slack

Status (2026-12-23): built, off by default, and checked live on Claude
Code and Codex (results below). Codex shows no in-app prompt while the hook
waits, so it stays out of the flag ([#167](https://github.com/nickmagruder/agent-bus/issues/167)): set
`AGENT_BUS_REMOTE_APPROVALS=claude`. Plan:
[`plans/2026-12-02-phase-4-remote-approvals.md`](plans/2026-12-02-phase-4-remote-approvals.md).
The plan was reviewed by a separate Claude session on 2026-12-02 (3
blockers, 12 should-fix, 3 nits); all its findings are folded in below.
Issues: build [#133](https://github.com/nickmagruder/agent-bus/issues/133)
(plan Tasks 1–6, in small PRs: Task 1, the off-by-default flag and the
`approvals` table, in #136; Task 2, the approval tiers, in #137; Task 3, the approvals core, in #150 and #151; Task 4, the Slack buttons, in #153 and #157; Task 5, the hook's `/approval` wait, in #159; Task 6, the setup docs and 0.29.0, in the docs PR), live check
[#134](https://github.com/nickmagruder/agent-bus/issues/134) (Task 7).

Until now a permission prompt only pings me (Phase 1, held 60 s since
0.11.0) and the app's own prompt decides. Phase 4 lets the
`PermissionRequest` hook wait for my answer in Slack and return it to the
app, for prompts that are low risk. Risky prompts stay approvable only in
the app; I can still deny them from Slack.

## What exists to build on

- `PermissionRequest` fires on Claude Code and Codex desktop; Copilot
  desktop runs no hooks, so it's out of scope.
- Phase 0: a `PermissionRequest` hook can wait (120 s tested) and decide.
  On Claude Code the in-app prompt shows in parallel and an in-app answer
  wins; a later hook answer is ignored. Both apps honoured
  `{"hookSpecificOutput":{"hookEventName":"PermissionRequest","decision":{"behavior":"deny","message":…}}}`.
  `allow` wasn't tried live then, and whether Codex shows its in-app prompt
  while the hook waits wasn't known. The live check settled both: `allow`
  works on both apps, and Codex shows no prompt.
- Held approval DMs (`held_pings`, `APPROVAL` in `src/broker/service.ts`):
  60 s grace, cancelled session-wide by turn/session events or agent-bus
  calls, and tool-scoped by `PostToolUse`/`PreToolUse` when tool identity is
  present (#262); read-only prompts are never held (#27).
- Slack buttons, sender gating to `SLACK_USER_ID`, message edits through the
  outbox (`questions.ts`, `leases.ts`).

## Decisions (2026-12-02)

| #   | Topic                  | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| A1  | What I can approve     | An allowlist: file edits inside the session's git repo (not its config, build or agent files), a short list of single shell commands, and agent-bus's own non-task tools. Everything else is `deny_only`.                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| A2  | Deny                   | Every held prompt gets a Deny button. App-only prompts say "approve in the app".                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| A3  | How long it waits      | Until the DM's grace (60 s) plus 10 minutes. The hook polls in rounds of at most 50 s (Node's `fetch` drops a response after 300 s), up to 690 s. The hook's own `timeout` in app config is 720 s; with the flag on and a shorter timeout, the app kills the hook and nothing useful happens.                                                                                                                                                                                                                                                                                                                                                              |
| A4  | Switch                 | Opt-in: `AGENT_BUS_REMOTE_APPROVALS` lists the platforms (`claude`, `codex`). Unset or empty means today's notify-only behaviour.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A5  | What allow means       | Allow this one call. The hook never returns `updatedInput` or `updatedPermissions` ("always allow"), so Slack can't widen a rule.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A6  | Never allow by default | A timeout, cancel, broker restart, bad response or any error ends in empty output: the app's prompt. Only an `approved` answer for the hook's own approval ID prints allow.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| A7  | Read-only prompts      | Unchanged: not held, no DM, no wait (#27). Holding them would make every read wait on a hook.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A8  | One wait per session   | A new `PermissionRequest` supersedes the session's waiting approval (its hook prints nothing), as it supersedes a held DM today. Parallel subagents in one session fall back to the app for the older prompt.                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| A9  | Tier is the broker's   | The broker classifies from the fields the hook sends; a clipped command or path, or one longer than the DM shows (300 chars), is `deny_only`. The stored tier is checked again when I press Approve.                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| A10 | Buttons tell the truth | Approve and Deny decide only while a hook is still listening (a poll is open, or one ended under 15 s ago). Otherwise the click closes the approval as expired, the DM says "The app stopped waiting: if it still asks, answer there", and no answer is recorded as sent. The broker's tick closes it the same way without a click (#369). A decision's DM and audit entry say only that the answer was sent, since the app ignores it if I already answered there (#181).                                                                                                                                                                                 |
| A11 | Cancels cover the wait | An in-app answer cancels the approval at any point in the wait, not only during the 60 s grace: turn/session events (`Stop`, Codex's `Interrupt`, `UserPromptSubmit`, `SessionStart`, `SessionEnd`) and keyed agent-bus calls cancel session-wide, while `PostToolUse`/`PreToolUse` with tool identity only cancels the matching call (#262). A subagent's `SessionStart` (its compaction, sent with the parent's session ID) cancels nothing: it doesn't show that a prompt was answered (#309). The cost: if a subagent's prompt was answered in the app and its next event is that start, the approval stays open until a later cancel or its deadline. |

### Approvable (A1)

- **File edits** (Claude Code `Edit`, `MultiEdit`, `Write`; not Codex's
  `apply_patch`, whose summary is a whole patch, not the one file it writes):
  - the hook sends the repo root (`findRepo`); no repo, or a root at a
    filesystem root or at or above the home folder, means `deny_only`;
  - the path is absolute, resolves inside the repo root with no `..`
    escape, and still does after resolving links and junctions on disk;
  - the path is on the allowlist
    ([#147](https://github.com/nickmagruder/agent-bus/issues/147), decided
    2026-12-07): under a top-level `src/`, `tests/` or `docs/` folder, or
    the root file `README.md`, `CHANGELOG.md` or `CONTRIBUTING.md`
    (case-insensitive on Windows, exact elsewhere), checked before and
    after resolving links; every other path is `deny_only`, and the
    exclusions below still apply inside the allowlist;
  - Windows forms are refused outright: a `:` after the drive prefix
    (streams), a segment ending in `.` or a space, a segment with `~` and a
    digit (8.3 short names), Windows device names (`CON`, `PRN`, `AUX`,
    `NUL`, `COM*`, `LPT*`, `CONIN$`, `CONOUT$`, with or without an extension),
    a path starting with `\\` or `//`;
  - no segment (case-insensitive) is `.git`, `.github`, `.claude`,
    `.codex`, `.agents`, `.cursor`, `.gemini`, `.husky`, `.vscode`, `.idea`,
    `.devcontainer`, `memory`, `scripts`, or `node_modules`;
  - the file name (case-insensitive) isn't `.env*`, `*.pem`, `*.key`,
    `package.json`, `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock`,
    `pnpm-lock.yaml`, `knip.json`, `lefthook.yml`, `.pre-commit-config.yaml`,
    `*.config.*`, `*.workspace.*`, `tsconfig*.json`, `.*rc` / `.*rc.*`
    (`.npmrc`, `.nvmrc`, `.prettierrc.*`, `.eslintrc.*`, `.lintstagedrc.*`),
    `.markdownlint*`, `.mcp.json`, `CLAUDE*.md` / `AGENTS*.md` (including
    `CLAUDE.local.md` and `AGENTS.override.md`), `.gitattributes`,
    `.gitmodules`, or shell/batch scripts (`*.ps1`, `*.psm1`, `*.sh`,
    `*.bash`, `*.cmd`, `*.bat`);
  - self-protection (case-insensitive): not `src/broker/approval-tier.ts`,
    `src/broker/approvals.ts`, `src/shared/guard.ts`, or `src/cli/hook*`.
- **Shell** (Claude Code `Bash`, `PowerShell`; not Codex's shell
  tool: its summary is the whole command, but it hasn't been added): the command (with only
  leading/trailing spaces and tabs trimmed) is unclipped, at most 300 chars,
  only printable ASCII and tabs, contains none of
  ``; | & $ ( ) < > ` { } ' " \ * ? [ ] @ ! #``, its words start with one
  of these (extra words allowed only where marked `…`), and no extra word
  contains `:` (providers like `env:`, drives, `HEAD:path`;
  `npm run test:coverage` keeps its colon), reaches outside the working
  folder (leading `/`, `~`, `..`, or `=` followed by `/`, `~`, or `..`;
  `HEAD~1` and `a..b` are fine), is `-h` or `-w`, starts with `--ext`,
  `--out` or `--exec`, or is a prefix (`> 2` chars) of `--output`,
  `--ext-diff`, `--exec`, `--no-index`, `--help`, `--web` or
  `--show-signature` (with or without `=`; `--oneline` and `--` are fine):
  - `git status …`, `git diff …`, `git log …`, `git show …`,
    `git branch --show-current`
  - `npm test`, `npm run check`, `npm run lint`, `npm run typecheck`,
    `npm run test:coverage`, `npx vitest run`
  - `gh pr view …`, `gh pr checks …`, `gh pr diff …`, `gh pr list …`,
    `gh issue view …`, `gh issue list …`, `gh run view …`, `gh run list …`
  - `ls …`, `pwd`
- **agent-bus's own tools** (#107), matched exactly per platform (Claude
  `mcp__agent-bus__<name>`, Codex `mcp__agent_bus__<name>`): `register`,
  `notify_human`, `check_inbox`, `ask_human`, `wait_for_reply`,
  `list_agents`, `list_quota`, `list_tasks`, `report_usage`. Task, message and lease
  tools reach other agents: app-only.

**Accepted risk:** an approvable source or test edit followed by an
approvable `npm test` runs that code, and the DM shows the edit's path, not
its content. That is the ordinary edit-and-test loop; the exclusions above
keep config, build, hook, agent-instruction, and approval/guard files out
of it, so two taps can't change what future sessions load, how the
toolchain runs, or how approvals are decided.

Changing these lists is a security change: it needs tests for each entry
added (CONTRIBUTING).

## Flow

1. The hook CLI sends `PermissionRequest` to `/hook` as today, plus the repo
   root. With the platform enabled and the prompt held (not read-only), the
   broker also creates an approval and answers `{action: 'held', approvalId}`.
2. The CLI then calls `POST /approval {approvalId, appSessionId}` in rounds: each round
   answers within 50 s with `waiting` or a final outcome, and the CLI asks
   again until 690 s have passed.
3. When the grace ends the held DM is sent with buttons: Approve (tier
   `approvable` only) and Deny.
4. My click (only `SLACK_USER_ID`) decides it while a hook is listening
   (A10); the DM is edited to the outcome. A click on a closed approval gets
   an ephemeral "too late".
5. The next `/approval` round returns the outcome; the CLI prints allow or
   deny for `approved` / `denied`, nothing otherwise.
6. A matching `PostToolUse`/`PreToolUse` or any later turn/session hook event
   or agent-bus call from the session cancels the approval (A11) and edits
   the DM. At broker start, approvals still `waiting` are expired.

Claude `PostToolUse` requires the same usable invocation ID as the held
prompt. A matched event edits a sent DM, including for a tool that ran past
the grace period. Claude's documented `PermissionRequest` has no invocation
ID, so since #465 a `PostToolUse` or `PostToolUseFailure` may match such a
prompt by tool name and input hash, `waiting` approvals included, but only when
one prompt in the whole session has them and no finished call yet. The DM then
says an identical call finished, not that the prompt was answered. Anything
else still relies on `Stop` or another session-level signal.
A `PostToolBatch` cannot tie an ID-less prompt to a completed batch and does
not clear approvals. See [#278](https://github.com/nickmagruder/agent-bus/issues/278)
and the approval-time signal research in
[#281](https://github.com/nickmagruder/agent-bus/issues/281).
Codex's `PermissionRequest` has no invocation ID either, but its plain DMs may
match on the tool name and input hash. For shell calls that hash covers only
the command, because `PostToolUse` leaves out the approval fields that
`PermissionRequest` carries. A `waiting` Codex approval never closes on that
hash alone; it stays open until `Stop` or another session-level signal
([#262](https://github.com/nickmagruder/agent-bus/issues/262)).
The independent plan review on 2026-12-16 found two blockers. The updated
plan covers legacy fieldless events and verifies the ID-less prompt after
the DM is sent.

## Build notes

Built in eight PRs (#136, #137, #150, #151, #153, #157, #159 and the docs
PR), each with an AI review. Where the build
differs from the plan:

- **Own session only.** `/approval` also takes the hook's app session ID,
  and `Approvals.waitForHook` answers `unknown` for any other session's
  approval, so one session can't keep another's approval listening with the
  platform's shared token (review of #150).
- **A hook that already hung up** gets no round: `/approval` checks the
  connection after reading the body, since a close before then is never
  seen (review of #159).
- **Clicks:** another user's click is refused before the approval is looked
  up, so a stranger learns nothing about an ID; past its deadline a click
  expires the approval at once rather than waiting for the 10 s tick; only
  a decision is logged (reviews of #150 and #157).
- **DM posts and edits** go out only after the transaction that records
  them commits, and a DM rewritten while its first post was in flight gets a
  follow-up edit (#155, fixed with #262).
- **The CLI waits only on Claude Code and Codex**, the apps that can take a
  decision from the hook; Copilot and Antigravity are refused in
  `AGENT_BUS_REMOTE_APPROVALS` at startup.
- **Rule docs** (`AGENTS.md`, `CONTRIBUTING.md`, `design.md`, the README
  security model, reviewers' instructions) changed with #159, where hooks
  started deciding, rather than with the setup docs.

## Live check

Run on Claude Code and Codex desktop after the build (results below):
allow and deny from Slack honoured, including after minute 5; an in-app
answer during the wait wins; deny in the app, then Approve in Slack before
the session's next event: the tool must not run; a second tool call in the
same session still prompts while one hook waits; Codex shows its in-app
prompt while the hook waits (if not, Codex stays out of
`AGENT_BUS_REMOTE_APPROVALS`); which input field Codex's shell and edit
summaries come from; a 720 s hook timeout accepted by both apps; a risky
command shows Deny only.

### Results: Claude Code (2026-12-06)

Run in the Claude Code desktop app on 0.29.1, in a new session in a scratch
repo in Ask permissions mode, with the 720 s timeout and
`AGENT_BUS_REMOTE_APPROVALS=claude`. Each step was checked in the
`approvals` and `events` tables. The test prompt was a `Write` of a new
file. Claude Code ran `git status` without prompting even in manual
mode (it treats it as read-only), so no shell prompt reached the hook.

| Case                                     | Result                                                                                                                |
| ---------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| Approve at about 2 min                   | Pass: `allow` honoured (its first live run); the file was written and the DM edited                                   |
| Approve at 7 min 35 s                    | Pass: still listening past Node's 300 s; written                                                                      |
| Deny from Slack                          | Pass: the tool didn't run; the DM was edited                                                                          |
| Answer in the app during the wait        | Pass: the session's next event (Stop) cancelled the approval and the DM said "answer in the app" before I could tap   |
| Deny in the app, then Approve in Slack   | Pass: the tool didn't run. Finding 1 below                                                                            |
| Two prompts at once (parallel subagents) | Pass: both prompts answered in the app; the second superseded the first (A8). Finding 2 below                         |
| Risky command (`git push --dry-run`)     | Pass: `deny_only`; the DM had only Deny, and Deny was honoured                                                        |
| Broker restart mid-wait                  | Pass: the restart expired the approval (`broker_restart`) and edited the DM to Expired; Allow in the app still worked |
| 720 s hook timeout                       | Accepted by Claude Code                                                                                               |

Findings:

1. **Approved, but not run.** Denying in the app produces no hook event
   until the session does something else, so the approval stays open and a
   quick Slack Approve is recorded and shown as "Approved". The app ignores
   that late answer, so nothing runs; only the DM and audit are wrong. This
   is A11's limit (a cancel comes only from the session's next event).
   Fixed in 0.35.1 ([#181](https://github.com/nickmagruder/agent-bus/issues/181)):
   the DM says the answer was sent to the app, where one already given wins,
   and the audit records `approval.answer_sent` instead of
   `approval.approved` or `approval.denied`.
2. **Background subagents fall back to the app.** When subagents run in the
   background, the parent ends its turn at once, and that Stop cancels the
   waiting approval within a second. Their prompts get the plain "answer in
   the app" DM, never buttons.
3. **Approve shows up mostly for edits.** Claude Code skips the prompt for
   commands it treats as read-only and for ones the user's settings allow,
   which covers almost all of the shell allowlist here.
4. **More DMs from other sessions.** With the flag on, every Claude Code
   session not in auto mode gets approval DMs (Deny only for risky prompts),
   not just the one under test.

### Results: Codex (2026-12-23)

Run in the Codex desktop app (Codex CLI 0.180.0-alpha.5) on broker 0.35.1
([#167](https://github.com/nickmagruder/agent-bus/issues/167)), in a
scratch repo in "Ask for approval" mode (`on-request` approvals,
`workspace-write` sandbox, network off), with the 720 s timeout and
`AGENT_BUS_REMOTE_APPROVALS=claude,codex` for the test only. Each step was
checked in the `approvals` and `events` tables and Codex's own session log.

| Case                                          | Result                                                                                                                                                 |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------ |
| In-app prompt while the hook waits            | **None.** Codex shows only "thinking" until the hook returns                                                                                           |
| Deny from Slack (a file write)                | Pass: DM after about 63 s with Deny only; Codex got "Denied from Slack." and wrote nothing                                                             |
| Approve an agent-bus tool (`list_quota`)      | Pass: Approve and Deny shown; the call went ahead within a second of the click (it then failed on an argument the test prompt left out)                |
| Risky command (`Remove-Item -Recurse -Force`) | Pass: `deny_only`; the DM had only Deny                                                                                                                |
| Answer in the app during the wait             | Not possible: there is no prompt to answer                                                                                                             |
| Deny in the app, then Approve in Slack (#181) | Not possible as written. Closest case, Stop in Codex and then Approve 4 s later: the tool didn't run. Finding 3 below                                  |
| Timeout                                       | Pass: expired at the 10-minute deadline and the DM changed to Expired; the hook ended after 669 s and Codex then showed its own prompt, where Deny won |
| Late click                                    | Pass: an Approve after Stop did nothing; an expired DM has no buttons left to press                                                                    |
| Duplicate clicks                              | Pass: the buttons go after the first click, and one answer was recorded                                                                                |
| 720 s hook timeout                            | Accepted by Codex                                                                                                                                      |

Not run on Codex: an Approve after minute 5, two prompts at once, and a
broker restart mid-wait (all passed on Claude Code), and a true disconnect,
such as quitting Codex mid-wait. The closest runs to a disconnect are the
Stop case above and the hook that gave up on a slow broker (finding 1).

**Decision: `codex` stays out of `AGENT_BUS_REMOTE_APPROVALS`.** With it on,
someone at the keyboard can't answer a prompt in the app for up to about 11
minutes; they can only use Slack or stop the turn. The flag was set back to
`claude` after the test.

Codex's tools, as its hook reports them. Both summaries come from
`tool_input.command`: that is the field [OpenAI's hook docs](https://developers.openai.com/codex/hooks)
name for both tools, and the recorded summaries match it. The raw payload
itself wasn't captured.

| Tool  | Name          | Summary                               | Allowlist                                                                                         |
| ----- | ------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------- |
| Shell | `Bash`        | The whole command, as one string      | Meets the rule for `SHELL_TOOLS.codex`; not added, since it does nothing while the flag is off    |
| Edit  | `apply_patch` | The whole patch text, not a file path | Doesn't meet the rule for `EDIT_TOOLS.codex` (the one file the call writes), so it stays app-only |

Findings:

1. **A slow broker loses the remote approval, safely.** On an overloaded PC
   the hook gave up after about 9 s, and Codex showed its own prompt.
2. **Codex can end its turn while an approval waits.** It polls the held call
   and may give up: once after about 9 minutes, with "The approval request
   is still pending". That Stop cancels the approval, the command doesn't
   run, and the DM said "Answered in the app" though nobody answered. Fixed in
   0.39.3 ([#369](https://github.com/nickmagruder/agent-bus/issues/369)): it
   now says the session moved on.
3. **Stopping the turn in Codex didn't reach the broker.** The approval
   stayed open with its buttons, and a click then said the answer was sent to
   the app. Nothing ran; only the DM was misleading. Since 0.39.3
   ([#369](https://github.com/nickmagruder/agent-bus/issues/369)) Codex's
   `Interrupt` hook cancels the approval, and one whose hook has stopped
   listening expires within about 25 s. Checked live on 2026-12-24 (0.42.0,
   Codex Desktop, `codex` in the flag for the test only): `Interrupt` fired
   while the `PermissionRequest` hook was still holding, and the approval was
   cancelled. Its DM text was updated within the same second (read from the
   broker's outbox, not looked at in Slack). The 25 s expiry wasn't exercised,
   because `Interrupt` closed the approval first, so it's still unknown whether
   a stop ends the `PermissionRequest` hook. Check both if `codex` is
   reconsidered.

## Phase 5 headless worker relationship

Phase 4's `approvals` table (`held_ping_id NOT NULL UNIQUE REFERENCES held_pings(id)`),
60 s grace period, and `/approval` HTTP polling stay scoped to interactive
desktop/CLI `PermissionRequest` hooks. Phase 5 Wave 3 ([`phase-5.md`](phase-5.md),
[#178](https://github.com/nickmagruder/agent-bus/issues/178),
[#179](https://github.com/nickmagruder/agent-bus/issues/179) — gated on
[#134](https://github.com/nickmagruder/agent-bus/issues/134) (done) and
[#147](https://github.com/nickmagruder/agent-bus/issues/147)) reuses
`classifyApproval()` through a separate `worker_approvals` table for ACP
`session/request_permission` callbacks: `approvable` edits (rooted at the
worker's dedicated git worktree) and safe commands post an immediate Slack
Approve/Deny DM (`allow_once`, fail-closed on timeout/restart), while
`deny_only` requests auto-deny immediately with a thread notice and local
takeover command.
