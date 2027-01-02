# agent-bus

**Version:** 0.69.1 · [MIT license](LICENSE)

[![ci](https://github.com/nickmagruder/agent-bus/actions/workflows/ci.yml/badge.svg)](https://github.com/nickmagruder/agent-bus/actions/workflows/ci.yml)
[![codeql](https://github.com/nickmagruder/agent-bus/actions/workflows/codeql.yml/badge.svg)](https://github.com/nickmagruder/agent-bus/actions/workflows/codeql.yml)
[![OpenSSF Scorecard](https://api.scorecard.dev/projects/github.com/nickmagruder/agent-bus/badge)](https://scorecard.dev/viewer/?uri=github.com/nickmagruder/agent-bus)

A local broker that connects AI coding agents (Claude Code, OpenAI Codex,
GitHub Copilot and Google Antigravity sessions) to Slack and to each other:

- agents ping me in Slack when they're blocked on me,
- I answer their questions from Slack (buttons or a reply in a thread),
- later: I approve lower-risk actions from Slack, and agents hand tasks to
  each other across platforms.

## Why

I run several coding agents at once, on four different platforms, and they
spend a lot of time waiting for me: a permission prompt, a question, a
finished turn. The desktop apps can't push a message into a running session
and don't talk to each other, so agent-bus gives them one shared, local
place to reach me (Slack, on my phone) and, from Phase 3, each other.

It's a personal tool, built in the open. It runs on one Windows machine,
talks to one Slack workspace, and answers only to one Slack user.

## How it works

```text
 Slack                                         this PC
┌──────────────────────┐  Socket Mode  ┌─────────────────────────────────────────┐
│ #agents  #proj-*     │◄─────────────►│ agent-bus broker (1 process)            │
│ DM: me ↔ bot         │  (outbound    │  MCP  http://127.0.0.1/mcp              │
└──────────────────────┘   WebSocket)  │  hooks  /hook  /approval  SQLite store  │
                                       └──▲──────────▲──────────▲──────────▲─────┘
                              MCP + hooks │ MCP+hooks│      MCP │stdio+hook│
                                ┌─────────┴─┐ ┌──────┴────┐ ┌───┴─────┐ ┌──┴──────────┐
                                │Claude Code│ │  Codex    │ │ Copilot │ │ Antigravity │
                                └───────────┘ └───────────┘ └─────────┘ └─────────────┘
```

- **One broker process** holds the only Slack connection (Socket Mode via
  Bolt; outbound WebSocket, so no public URL) and reconnects on its own. If
  it stays off `connected` for 5 minutes, the broker DMs me and exits so the
  login launcher restarts it, then DMs again once the link is back.
- **Agents call MCP tools** at `http://127.0.0.1:47823/mcp` (stateless
  streamable HTTP; Antigravity connects through the local `stdio`-to-HTTP
  bridge `src/cli/mcp-bridge.ts` so its token stays in `process.env`). Each
  platform has its own bearer token, which tells the broker who's calling.
- **Hooks** (Claude Code, Codex and Antigravity) send a few fields of each
  lifecycle event to `POST /hook`, so pings happen even when the agent doesn't
  think to send one.
- **SQLite** (`node:sqlite`) keeps sessions, inboxes, questions, the outgoing
  post queue (posts and edits of sent messages) and an append-only audit
  log, so nothing is lost on a restart. A post or edit that hits a network
  failure is retried for up to 24 hours, backing off to every 5 minutes.
- **Slack layout:** one thread per session in `#proj-<project>` (or
  `#agents` when the bot isn't in that channel); urgent items DM me.

The full design (platform capabilities, architecture, safety rules, roadmap
and decisions) is in [docs/design.md](docs/design.md).

## Status

| Phase | What                                                                                   | Status                                 |
| ----- | -------------------------------------------------------------------------------------- | -------------------------------------- |
| 0     | Spikes: MCP, hooks and timeouts on each app                                            | [Done](docs/spikes/phase-0.md)         |
| 1     | Outbound pings, hook pings, start at login; verified on Claude Code, Codex and Copilot | [Done](docs/phase-1.md)                |
| 2     | Answering from Slack: inbox, `ask_human` with buttons, reminders and expiry            | [Done](docs/phase-2.md)                |
| 3     | Cross-platform task handoffs between agents                                            | [Done](docs/phase-3.md)                |
| 4     | Approving lower-risk actions from Slack                                                | [Done on Claude Code](docs/phase-4.md) |
| 5     | CLI parity and ACP workers. Claude read-only workers passed the Slack resume check     | [In progress](docs/phase-5.md)         |

## Features

### MCP tools

| Tool                                                                              | What it does                                                                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `register(purpose, project?, branch?, session?, key?, scope?)`                    | Announces a session in `#proj-<project>` (or `#agents`) and returns its ID (`platform/project/xxxx`) and a new secret session key. With `session` it needs that session's current `key`, and swaps it for a new one. Warns on a project no session has used before. `scope: "all"` puts the session in its platform's pool in every project, `"project"` turns that off, and leaving it out changes nothing (#301) |
| `list_agents(session, key, project?, platform?)`                                  | Cards (platform, project, branch, purpose, last seen, scope, the projects of its open tasks, and the quota its platform has left) of other sessions seen in the last 2 hours, on every platform, most recent first (Phase 3); `project` also finds sessions with scope `all` (#301)                                                                                                                                |
| `list_quota(session, key, platform?, refresh?)`                                   | The finished quota report, as rows and a ready-to-paste Markdown table (quota left, time left, balance, status color, reset, estimated exhaustion), plus the stored windows behind it, for Claude Code, Codex, Copilot and Antigravity (both pools), even with no live sessions; refreshes stale polled platforms first, and names any it could not refresh                                                        |
| `list_task_usage(session, key, platform?, days?)`                                 | What recent tasks used of each quota window, to help estimate the next one: groups by platform, model, effort, type and tier, plus the newest 20 attempts on tasks the session can already see. Each window, and the session's own tokens (#360), is observed, shared (everyone's total, never split) or unknown with a reason. Looks back 30 days, 90 at most (#273)                                              |
| `report_usage(session, key, windows)`                                             | Claude Code only: a session passes its plan windows (label, percent used, reset) from the desktop app's `get_usage`, so cards and approval DMs show Claude Code's quota left, marked self-reported. Plain-text labels, at most 6 windows, 12 reports per session per hour (Phase 3)                                                                                                                                |
| `create_task(session, key, title, brief, to_session or to_platform + to_project)` | Hands a task to another session, or to any session of a platform in a project, the caller's own platform included (#455) (the only way to reach Copilot Desktop, or a Copilot CLI session that hasn't used its bus ID yet). Waits for my approval; hop, loop, cap, size and secret checks (Phase 3). Optional `work_type`, `tier`, `issue` and `estimate` describe the work for usage statistics (#273)            |
| `create_tasks(session, key, tasks)`                                               | Opens 1 to 5 tasks in one call, each as `create_task` would (same checks, counting the earlier ones against the caps; if one is refused none is created). I get one approval DM for the set, with a row per task and Approve all / Cancel all. **An Orchestrator round that dispatches more than one task should use this, so I tap once** (#188)                                                                  |
| `list_tasks(session, key, task?)`                                                 | Tasks the session created or holds, approved ones sent to it, and approved unclaimed ones in its pool (every project's with scope `all`), open tasks first; agent-written text labelled untrusted (Phase 3)                                                                                                                                                                                                        |
| `claim_task(session, key, task, model?, effort?)`                                 | Takes on an approved task named for the session or in its pool; the loser of a race is told who has it (Phase 3). A task the session created, or a sub-task of one, and a typed review of a PR it worked on are refused with `task_loop` (#301, #455, #460). `model` and `effort` are the claimer's own, for usage statistics (#273)                                                                               |
| `update_task(session, key, task, state?, note?, result_text?, links?)`            | The holder notes progress, asks its creator (`input-required`), completes with a result (`https:` links only), fails or gives it back; a named target rejects; the creator cancels (Phase 3)                                                                                                                                                                                                                       |
| `notify_human(session, key, text, urgency)`                                       | `urgent` → DM to me, `normal` → the session's thread, `fyi` → the daily digest in `#agents` (08:00 local). Per-session and per-platform hourly caps stop loops                                                                                                                                                                                                                                                     |
| `check_inbox(session, key)`                                                       | Returns my Slack replies to the session and the outcomes of its questions, task offers, messages and notices from other agents in their own labelled list, and news that I broke its lease                                                                                                                                                                                                                         |
| `ask_human(session, key, question, options?, default_action, timeout_minutes?)`   | DMs me the question with buttons for up to five options (a reply in its thread works too) and waits up to 150 s (default), then returns `pending` with a question ID. A pointer goes in the session thread                                                                                                                                                                                                         |
| `wait_for_reply(session, key, question_id?, task?)`                               | Waits again, for one question, for anything new (task items too), or for items about one task                                                                                                                                                                                                                                                                                                                      |
| `send_message(session, key, task, body)`                                          | A message on a task between its creator and the session working on it, to the other's inbox and the task's thread (Phase 3)                                                                                                                                                                                                                                                                                        |
| `orchestrator_lock(session, key, action, epoch?)`                                 | Take or release the Orchestrator lock. Supply the epoch on release. Taking it lists the open work items (#409). A Break requires human approval for the next holder (#405).                                                                                                                                                                                                                                        |
| `queue_work(session, key, request_id, title, brief, project, routes, ...)`        | Queue one dispatcher work item by idempotent `request_id`; live Orchestrator lock holder only (#407). Same secret, size and dependency checks as `create_task`. Optional `epoch` pins the lock term.                                                                                                                                                                                                               |
| `update_work(session, key, id, action, ...)`                                      | Live Orchestrator lock holder only (#407): `accept`, `reject`, `hold`, `release` (take over or withdraw an unclaimed task), `cancel`, `update` (`priority`, `routes`, `depends_on`), `mark_outside` or `report_outside_done`.                                                                                                                                                                                      |
| `list_work(session, key, state?, project?, limit?)`                               | List dispatcher work items with state, reason, last decision and linked tasks (#407). Non-holders never receive briefs; the live lock holder sees briefs on open items and its own closed items.                                                                                                                                                                                                                   |
| `claim_lease(session, key, repo?)`, `release_lease(session, key, repo?)`          | Claims (or keeps) the lease on a leased repo, or lets it go. `repo` is any project in `AGENT_BUS_LEASE_REPOS`, default the session's own, or with scope `all` the project of its one open task (#301); naming another grants its lease and nothing else; a second claimant is told who holds it, and a holder whose lease I broke is told that instead (Phase 3)                                                   |

If Codex cuts off a poll result, copy the task ID from the offer and call
`list_tasks` with the same session and key and `task` set to that ID.
Read the full brief before claiming. This excludes unrelated results and keeps
the usual visibility checks. The app's display limit is unknown.

Questions get one reminder at 15 minutes. At the timeout (default 60) the
question expires and the agent takes its own `default_action`. The first
answer wins, and the DM is edited to show the outcome.

### Replies from Slack

A reply I write in a session's thread, or under a DM a session sent me, goes
to that session's inbox. Only messages from `SLACK_USER_ID` count; other
users, bots, edits and joins are dropped and audited without their text. 📥
on my reply means it's queued, ✅ that the agent read it. Top-level DMs to the
bot get a "reply in a thread" hint (at most hourly).

A reply in a task's thread in `#agents` goes to both sides of the task: its
creator, and the session working on it (or its named target, once
approved). It reaches them labelled as mine, and gets ✅ once both have read
it.

When I approve a task and no live session can take it (a named target not
seen in 2 hours, or no session of the platform that takes tasks in the
project seen in that time), the task's thread gets one line saying why, with the prompt to paste
into a session of the right platform and repo: `Check agent-bus for task <id>
and claim it, then follow its brief.` It holds only the task ID. A live
recipient gets no extra line.

### Remote approvals

With `AGENT_BUS_REMOTE_APPROVALS` set (step 3) and the 720 s
`PermissionRequest` timeout (step 5), a permission prompt I haven't answered
in the app within 60 s reaches me as a DM with buttons:

- **Approve** shows only for lower-risk prompts: file edits under the
  session's repo's `src/`, `tests/` or `docs/`, or its root `README.md`,
  `CHANGELOG.md` or `CONTRIBUTING.md` (still not config, secrets or agent
  rules there), a
  short allowlist of shell commands (`git status`, `git diff`, `npm test`,
  `npm run check`, `gh pr view` and the like; no chaining or redirection),
  and agent-bus's own tools that only read, report or ask me. On Codex only
  those agent-bus tools: its shell and edit tools aren't on the allowlist.
  The app runs the tool as if I'd allowed it once.
- **Deny** shows on every prompt; the agent is told "Denied from Slack."
- After either, the DM says the answer was sent to the app, and that one I
  already gave there wins. The broker can't see which one the app used.
  If the app dropped its hook just before my click, the answer never
  arrives and the app's prompt still waits, so check there if nothing runs.
- If I answer in the app instead, or the session moves on, the DM is edited
  and its buttons go. It says "Answered in the app" only when a finished tool
  call matches the prompt by its ID. A Claude call matched by tool name and input
  alone says an identical call finished (the optional
  completion hooks in [Setup](#setup));
  anything else says the session moved on. The buttons
  also go once the app has dropped its hook for 15 s. If that happens before
  the 60 s are up, the DM comes without buttons and says the app stopped
  waiting. After 10 minutes, or if the broker restarts, it expires and the
  app's prompt stays.

In practice Approve shows up most for file edits. Claude Code doesn't
prompt at all for commands it treats as read-only (`git status`, `ls`) or
for ones my settings already allow, so few allowlisted shell commands ever
reach Slack. A prompt from a background subagent always falls back to the
app: the parent agent ends its turn at once, which cancels the wait. If I
deny in the app and then tap Approve before the session does anything else,
the tool doesn't run: the app ignores a hook answer that comes after its
own. The DM and the audit log show that Approve as sent, not as approved.

Off by default. Checked live on Claude Code ([#134](https://github.com/nickmagruder/agent-bus/issues/134)) and Codex
([#167](https://github.com/nickmagruder/agent-bus/issues/167)). Set only `claude`: Codex
shows no prompt of its own while the hook waits, so with `codex` on I could
answer only from Slack until the wait ends (about 11 minutes).

### Hooks (Claude Code, Codex, Antigravity)

`src/cli/hook.ts` is the hook command. It reads the app's hook payload, sends
a few fields to `POST /hook` with the platform's token, and always exits 0, so
a stopped broker never blocks an agent. Prompts, transcripts and full tool
input stay local; only a one-line tool summary (command, file or question,
else up to three short arguments, never ones named like secrets or bodies)
and a short message snippet are sent. On Antigravity, subagent lifecycle hooks
(`conversationId !== rootConversationId`) are dropped quietly so subagents
never register as separate sessions or steal parent replies.

| Event               | What happens                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SessionStart`      | Maps the app session to a bus session and adds its ID (`claude/agent-bus/3f2a`, `antigravity/agent-bus/3f2a`, …) and secret key to the agent's context, and claims any configured repo lease. Copilot CLI (`sessionStart`) gets both too; a Copilot hook without `--surface cli` counts as Desktop and gets neither. It also asks a Claude desktop session to [title itself](#matching-slack-to-desktop-sessions). Nothing is posted.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `UserPromptSubmit`  | Claude Code and Codex: re-adds the bus ID on each prompt until the broker can tell the agent has it (the agent used it in an MCP call, a response carrying it went out within 1 s, or 3 slower ones did), and delivers any one-shot broken-lease notice. This covers the sign-in race (`SessionStart` ran before the broker was up). The prompt itself is never sent. Checked live on both apps ([#82](https://github.com/nickmagruder/agent-bus/issues/82)): the agent reads the ID and later prompts stay quiet. If the broker was down when the app started, the app's agent-bus MCP tools also need a reconnect, which only Claude Code offers (Codex: start a new session).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `PreInvocation`     | Antigravity's equivalent of `UserPromptSubmit`: runs the same missed/slow `SessionStart` recovery and one-shot broken-lease notice only on the first model call of a turn (`invocationNum === 0`). Mid-turn tool-loop calls (`invocationNum > 0`) and unnumbered calls are skipped locally so active keys are never rotated mid-turn and tool loops pay no extra round-trip.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `PermissionRequest` | Claude Code and Codex only (Antigravity has no `PermissionRequest` hook): urgent DM with the tool and command, held for 60 s first: if a matching tool completion, a later turn or session event, or a keyed agent-bus call resolves the hold in that time, no DM is sent. With remote approvals on for the platform (`AGENT_BUS_REMOTE_APPROVALS`, Claude Code and Codex), the DM has a Deny button, plus Approve for lower-risk prompts only, and the hook waits up to 690 s for my click: Approve prints allow, Deny prints deny, anything else prints nothing (see [Remote approvals](#remote-approvals)). These DMs aren't throttled, since a session has at most one waiting approval. Otherwise the DM goes out at most once per session per 2 minutes, and the hook prints nothing: the app's own prompt decides. Prompts for agent-bus's own tools (`mcp__agent-bus__*`, Codex `mcp__agent_bus__*`) are held the same way, even read-only ones, since the session can't reach me until they're answered; approving one makes the agent-bus call, which cancels the DM (including when an unlinked sibling session registered without the hook's `session` executes the matching keyed call, #444—though hooked sessions should still pass their hook-provided `session` and `key` to `register` so hooks and MCP share one session). A denied prompt, or a call the broker refuses (a stale key), can leave the hold pending until a later turn or session event, so a DM can still follow. No DM for other tools that only read: Claude Code's `Read`, `Glob`, `Grep`, `LS`, `WebFetch`, `WebSearch` and similar; MCP tools whose name starts with `get`, `list`, `read`, `search`, `find`, `fetch`, `describe` or `view` and has no write word in it (so `find_and_replace` still DMs); the browser tab listing; and browser screenshots and zooms, judged by the call's own `action` argument. Shell commands always DM. |
| `Notification`      | Claude `permission_prompt` only: same DM, sharing the 2-minute throttle with `PermissionRequest`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `Stop`              | When I've replied in Slack, a fixed task notice is waiting or a question the agent asked me has expired: blocks the stop (`decision: "block"` on Claude Code, Codex and Copilot CLI, `decision: "continue"` on Antigravity) and hands them to the agent (at most 6 blocks per session per hour). Otherwise "Turn finished; waiting for you" with a snippet in the session's thread; at most one per 10 minutes. If the final message ends on a question to me and nothing happens for 5 minutes, I get a DM (see [Idle alerts](#idle-alerts)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `Interrupt`         | Codex only, when I stop a turn: drops any held approval DM, or edits a sent one and removes its buttons. Nothing is posted or printed. Optional; checked live on 2026-12-24 ([#369](https://github.com/nickmagruder/agent-bus/issues/369)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `SessionEnd`        | Releases the session's repo leases at once instead of letting them lapse after 2 hours idle, and drops any held approval DM. Nothing is posted or printed; an app session the broker never saw is ignored. Claude Code sends it on exit, `/clear`, `/resume` and logout, and when a desktop-app session is archived (checked live, [#112](https://github.com/nickmagruder/agent-bus/issues/112)). Codex documents it for a conversation that closes, is archived or sits idle 30 minutes, but the Codex desktop app sent none on `/exit`, archive or quit; Copilot CLI's `sessionEnd` does the same, but not from a hook without `--surface cli`. Antigravity has no `SessionEnd` hook, so there leases lapse after 2 hours idle or on `release_lease`. Optional: without it, leases lapse as before.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |

A session's thread root is posted on its first thread post, so short sessions
that never post stay out of Slack. Copilot's desktop app has no hooks, so it
uses the MCP tools only. Copilot CLI runs hooks, but drops what
`userPromptSubmitted` prints, so a missed `sessionStart` isn't made up for on
the next prompt: call `register` instead. It hears of a broken lease from
`check_inbox`.

A subagent's own `SessionStart` (Claude Code fires one when a subagent's context
is compacted) carries its parent's session ID plus an `agent_id`. It gets no key
and claims no lease, so the parent's key keeps working
([#309](https://github.com/nickmagruder/agent-bus/issues/309)).

After a compaction the session's old key works until it uses a newer one, since
the new key can reach the agent late or not at all
([#492](https://github.com/nickmagruder/agent-bus/issues/492)). At every other
start (a new session, resume or `/clear`) the old key stops at once.

For a Codex session classified as Desktop, `SessionStart` with `source=resume`
revokes the old key. The first `UserPromptSubmit` provides the replacement.
`SessionStart` with `source=fork` stays passive on repo leases so Desktop's
short-lived suggestion/fork helpers do not claim leases ahead of an interactive
thread or emit spurious contention DMs; real forked threads can still call
`claim_lease` explicitly.

### Matching Slack to desktop sessions

A Claude desktop session's `SessionStart` context asks it to set its sidebar
title, with the `set_session_title` tool, to
`<short ID> · <repo> #<issue>: <task>`, for example
`fb60 · agent-bus #411: closed PRs`. The short ID is the last part of the bus
ID, and comes first so it survives the sidebar cutting the title off. It is a
request: a session without the tool skips it, and a title you chose stays. A
Claude CLI session gets the request too, unless its hook says `--surface cli`.

In Slack, urgent DMs (needs-you, questions and their reminders) show the start
of the purpose the session gave `register` next to its bus ID, as
`(task: "…")`.

Those DMs and the session's thread root also carry an **Open session** link
into the desktop app on this computer
([#479](https://github.com/nickmagruder/agent-bus/issues/479)). The broker
builds it from an ID it checks, never from a URL an agent sends.

| Desktop session | Link                                 | From                                                             |
| --------------- | ------------------------------------ | ---------------------------------------------------------------- |
| Claude          | `claude://claude.ai/epitaxy/local_…` | The hook sends `CLAUDE_CODE_HOST_SESSION_ID`, which the app sets |
| Codex           | `codex://threads/<thread ID>`        | The hook's session ID, which is the thread ID                    |
| Antigravity     | none                                 | The app has no link to a conversation                            |

- There is no link for a CLI session (`--surface cli`), a worker, Copilot, or a
  Claude session whose hook sent no ID. A `claude` run started inside a desktop
  session inherits its ID, so it links there unless its hook says
  `--surface cli`.
- A Codex CLI session recorded as Desktop (a plain `codex` run, or one on the
  shared daemon) gets a link too. Whether the app can open a CLI thread is not
  checked.
- A thread root posted before the hook first sent the ID (an existing session,
  or one started while an older broker ran) has no link; later urgent DMs do.
- Codex's ephemeral helper sessions have no thread to open, so a link on one of
  their messages does not work.
- The links work only on the computer running the apps, not on a phone.

### Idle alerts

A session that asks me something only in the app and then sits idle gets me a
DM ([#341](https://github.com/nickmagruder/agent-bus/issues/341)), even when
the agent forgot `ask_human`:

- **What counts:** the final message's last paragraph has a line ending in `?`.
  A list of options or a recommendation after the question is skipped, and so
  are code blocks and headings. A turn that ends any other way (finished, or
  waiting on its own workers) stays quiet, so a request without a question
  mark is missed, and so is a question in a heading, with other text below it,
  or more than 1,600 characters before the end of a message over 2,000. A
  summary that opens with its own question in bold (`**What changed?**`)
  alerts by mistake, because agents write real questions that way too.
- **When:** 5 minutes after the turn ended, then every 30 minutes. Nothing goes
  out from 22:00 to 07:00 (the broker computer's time zone); a waiting alert is
  sent at 07:00. Alerts survive a broker restart, but hooks sent while the
  broker is down are lost: a session that moved on meanwhile can still get
  DMs every 30 minutes, until its next hook or until I press **Stop
  reminding**.
- **What ends it:** any later hook or keyed agent-bus call from the session,
  `SessionEnd`, my reply in its thread or DM, or my answer to an `ask_human`
  from that turn. An idle notification, a background subagent's own hooks and
  Claude's `PostToolUse` and `PostToolUseFailure` don't count.
- **Buttons:** **Snooze 2 h**, and **Stop reminding** for this question. Neither
  answers the agent, and neither does time.
- **Merge questions stop with the PR** ([#490](https://github.com/nickmagruder/agent-bus/issues/490)):
  before a DM about a question like "Should I merge gears PR 25?", the broker
  reads that PR on GitHub. Merged, or closed since the turn began, ends the
  alert, and the last DM says so. The message must ask for nothing but the
  merge, with no list of options below it, and name one PR with its repo (a link, `owner/repo#25` or
  `repo PR 25`), in the question or, for "Should I merge it?", in a short
  sentence right before it ("gears PR 25 is reviewed and green."). The repo
  must be in `AGENT_BUS_REVIEW_REPOS` or `AGENT_BUS_DIGEST_REPOS`. For anything
  else, for a message that arrived cut, or when GitHub doesn't answer, the
  reminders go on. Only common wordings of a request are recognized ("tell me",
  "confirm", "pick"): one worded another way above the merge question ("Rotate
  the key first.") is missed, and its reminders end with the PR's.
- **"…" marks what the DM leaves out:** before the question, something above it
  also asks for an answer or may spell out a choice, or the message was too long
  to arrive whole. After it, options or more than one sentence of advice follow
  in the app.
- **Never twice for one thing:** when I already got a DM about an open
  `ask_human`, a task awaiting approval or an urgent `notify_human` from that
  turn, the first alert waits until 30 minutes after it. The DMs count towards
  the session's hourly caps.
- **Limits:** Claude Code and Codex only, since Antigravity's `Stop` has no
  final message and Copilot's desktop app has no hooks. Codex's forked and
  ephemeral Desktop sessions never alert, including a thread I fork myself.
  Where Codex sends `SessionEnd` after 30 idle minutes, the alert ends there. A
  subagent that calls agent-bus with its parent's key ends the parent's alert.

## Security model

agent-bus can relay my answers to agents (and, in Phase 4, approvals), so the
broker enforces its rules itself rather than trusting agent instructions:

- **Localhost only.** The broker binds `127.0.0.1`. Every request needs a
  matching `Host` and a bearer token, even on localhost, and an `Origin`
  header, when sent, must be a local one (DNS-rebinding protection). The one
  exception to the token is the [quota dashboard](#quota-dashboard): a browser
  can't send one, so `GET /dashboard` and `GET /api/quota` check only `Host`
  and `Origin`. Any program on this computer can read them, so they hold only
  quota figures: no tokens, keys, session IDs or account details. They send no
  CORS headers, change nothing, and the page may run only its own script.
- **Identity from the connection.** Each platform has its own token; the
  broker stamps the caller's platform, and a session can only read its own
  inbox and questions.
- **Per-session keys.** The platform token can't tell two sessions of the
  same app apart, so each session also gets a secret key (`abk_…`) in its
  startup context or `register` result. The broker keeps only its SHA-256
  hash, a new key replaces the old one (after a compaction, once the new one
  is used), and a missing or wrong key is refused and audited. Phase 3's
  task and lease tools require it. The
  Phase 1–2 tools (`register` on an existing session, `notify_human`,
  `ask_human`, `check_inbox`, `wait_for_reply`) require it too
  ([#66](https://github.com/nickmagruder/agent-bus/issues/66)): every tool
  but a new `register` refuses a missing, empty, stale or wrong key before
  doing anything. The key never
  reaches Slack (the broker blanks anything shaped like one in what it
  posts, even text an agent wrote), the audit log or the log files, but it does sit in the
  agent's own context and transcript. **Scope:** it stops one session acting
  as another through the MCP tools (a mix-up, or prompt injection without
  shell access). A local process with shell access and the platform token
  can still get a session's key, from its transcript or from `/hook`, as it
  can already act as the whole platform.
- **Sender gating.** Only my Slack user ID can answer or press buttons;
  everything else is dropped and audited.
- **Hooks don't decide for you.** A permission hook returns allow or deny
  only when remote approvals are on and I pressed Approve or Deny in Slack
  for that prompt; anything else leaves the app's own prompt. The one block is
  `Stop`, which keeps the agent going to hand it any of three things: my Slack
  replies (labelled as mine), agent-bus's own fixed task notices ("approved",
  "completed", …), and notices that a question it asked me expired unanswered
  (which repeat that session's own question and default). Never another
  agent's text, and at most 6 times per session per hour.
- **Remote approvals are narrow.** Off unless `AGENT_BUS_REMOTE_APPROVALS`
  names the platform (Claude Code and Codex only). Approve works only for
  lower-risk prompts: edits to ordinary files under the session's repo's
  `src/`, `tests/` or `docs/` (or its root README, CHANGELOG or
  CONTRIBUTING),
  a short allowlist of shell commands that read or run the project's
  checks, and agent-bus's own tools that only read, report or ask me;
  everything else can only be denied from Slack. A click counts only
  from my Slack user ID, only while the hook that asked is still waiting,
  and only for that hook's own session. Answering in the app, a timeout or a
  broker restart always falls back to the app's prompt. See
  [Remote approvals](#remote-approvals) and [docs/phase-4.md](docs/phase-4.md).
- **Minimal data leaves the machine.** Hooks send only the fields in
  [`src/shared/hook-protocol.ts`](src/shared/hook-protocol.ts), with size
  limits. Claude Code and Codex hooks also read the session's local transcript
  when it starts and at each turn's end, and send only token counts, model and
  effort from it: never its text, or its path.
- **One local program, read-only.** To show Codex's quota left, the broker
  starts the Codex app's own `codex app-server` every 30 minutes and when a
  task for Codex waits for my approval, is claimed or closes, or a Codex turn ends (at most once a
  minute; no shell, fixed arguments, none of the broker's tokens in its
  environment, killed after its answer or 20 s) and keeps only the rate-limit
  window fields of its answer. Antigravity's
  works the same way: `agy usage --json`, same limits, only window fields kept.
- **Who wrote it travels with it.** Every message and question outcome
  carries `from` and `trust` in both text and the structured result, because
  Codex and VS Code Copilot show the model only the structured part while
  Antigravity shows only the text part. Only what I type in Slack is
  `trust: verified-human`.
- **Escaped output.** Agent text, and PR titles from GitHub, can't trigger
  `@channel` or disguise links.
- **Optional outbound calls besides Slack, all to `api.github.com`.** With
  `AGENT_BUS_DIGEST_REPOS` set, the daily digest reads merged PRs
  (read-only; anonymous unless `AGENT_BUS_GITHUB_TOKEN` is set). Links in
  the digest only ever point at those repos' own PRs. In the repos of
  `AGENT_BUS_DIGEST_REPOS` and `AGENT_BUS_REVIEW_REPOS`, the broker also reads
  the PR that an idle session's merge question names and, with dispatch `on`,
  the PRs that work items name (read-only, with the same token). With
  `AGENT_BUS_COPILOT_BILLING_TOKEN` set, the broker reads this month's
  Copilot AI-credit usage every 30 minutes and when a Copilot CLI turn ends
  (that token needs only the Plan permission, read) and keeps only the total.
  With the GitHub App set
  ([below](#optional-a-github-app-that-posts-worker-reviews)), it posts a review worker's text as
  one `COMMENT` review, to the PR and commit stored with the task and nowhere
  else. That is its only GitHub write; the app's key and tokens never reach a
  worker, the log, the database or Slack.
- **Caps and throttles** stop runaway agents from flooding Slack.
- **Secrets** are user environment variables, never files; gitleaks runs
  before every commit and in CI.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Requirements

- Windows (the start-at-login scripts are PowerShell; the broker itself is
  plain Node and should run elsewhere, untested)
- Node 24+ (TypeScript runs directly through Node's type stripping; no build)
- A Slack workspace where you can install an app
- [gitleaks](https://github.com/gitleaks/gitleaks) for the pre-commit secret
  scan (`winget install Gitleaks.Gitleaks`); commits fail without it

## Setup

### 1. Install

```bash
git clone https://github.com/nickmagruder/agent-bus.git
cd agent-bus
npm install   # also installs the git hooks (husky)
```

Phase 5 workers (in progress, #175) also need the pinned Claude ACP adapter,
in its own project so the broker's install never pulls it:
`npm run workers:install` (`npm ci --prefix workers/claude-acp --omit=optional --ignore-scripts`).

### 2. Create the Slack app

- Turn on **Socket Mode** and **Interactivity**.
- Bot token scopes: `chat:write`, `chat:write.customize`, `channels:history`,
  `channels:read`, `groups:history`, `im:history`, `im:write`,
  `reactions:write`, `users:read`.
- Event subscriptions (bot events): `message.channels`, `message.im` (and
  `message.groups` for private project channels).
- An app-level token with `connections:write`.
- Install it to the workspace, create `#agents` (and any `#proj-<name>`
  channels), and invite the bot to each.

### 3. Set environment variables

User environment variables, never files:

| Variable                           | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENT_BUS_TOKEN_CLAUDE`           | Bearer token for Claude Code (≥ 32 chars, unique per platform)                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AGENT_BUS_TOKEN_CODEX`            | Bearer token for Codex                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AGENT_BUS_TOKEN_COPILOT`          | Bearer token for Copilot                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `AGENT_BUS_TOKEN_ANTIGRAVITY`      | Optional; bearer token for Google Antigravity (≥ 32 chars, unique per platform). Unset: broker still starts; Antigravity requests get `401`                                                                                                                                                                                                                                                                                                                                      |
| `SLACK_BOT_TOKEN`                  | `xoxb-` bot token                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `SLACK_APP_TOKEN`                  | `xapp-` Socket Mode token                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `SLACK_USER_ID`                    | Your Slack member ID (urgent DMs go here; only you can answer)                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `AGENT_BUS_PORT`                   | Optional; default `47823`                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `AGENT_BUS_DATA_DIR`               | Optional; default `%LOCALAPPDATA%\agent-bus`                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `AGENT_BUS_DIGEST_REPOS`           | Optional; comma-separated `owner/name` repos whose merged PRs the daily digest lists. Before an [idle alert](#idle-alerts) about merging a PR in them, the broker reads that PR. With dispatch `on`, the dispatcher also reads the PRs that work items name in them                                                                                                                                                                                                              |
| `AGENT_BUS_GITHUB_TOKEN`           | Optional; read-only token (fine-grained: Pull requests: read; for review workers also Contents: read, to read a PR's diff, and Issues: read) for private repos. Public repos need none, but set one with dispatch `on`: each open PR on a work item takes up to 6 reads an hour, and GitHub allows 60 without a token                                                                                                                                                            |
| `AGENT_BUS_GITHUB_APP_ID`          | Optional; Client ID or App ID of the GitHub App that posts review workers' reviews. Set it together with the key, or neither. Unset: no review workers start                                                                                                                                                                                                                                                                                                                     |
| `AGENT_BUS_GITHUB_APP_PRIVATE_KEY` | Optional; that app's `.pem` file as one line of base64                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `AGENT_BUS_REVIEW_REPOS`           | Optional; comma-separated GitHub repos (`owner/name`) whose typed PR reviews may open without your approval ([rules](docs/phase-5.md#typed-review-auto-approval-200)). The PR lookup uses `AGENT_BUS_GITHUB_TOKEN` when it's set. Unset: every typed review waits for your approval. Before an [idle alert](#idle-alerts) about merging a PR in these repos, the broker reads that PR. With dispatch `on`, the dispatcher also reads the PRs that work items name in these repos |
| `AGENT_BUS_REVIEW_AUTHORS`         | Optional; comma-separated GitHub logins whose marked reviews may complete an auto-approved review task, e.g. `<your login>,<app name>[bot]`. Being the repo's owner or a collaborator isn't enough. Unset: nobody's                                                                                                                                                                                                                                                              |
| `AGENT_BUS_PR_AUTHOR_APP`          | Optional; the login of the GitHub App that opens agents' pull requests, `<app name>[bot]`. agent-bus then never takes that app's reviews as a pull request's AI review; attended reviewers are only told not to post as it. Unset: pull requests come from your login, and nothing extra is checked                                                                                                                                                                              |
| `AGENT_BUS_COPILOT_BILLING_TOKEN`  | Optional; fine-grained token with only Account permissions → Plan: read. Shows Copilot's quota left from GitHub's billing API. Unset: Copilot shows as unknown                                                                                                                                                                                                                                                                                                                   |
| `AGENT_BUS_COPILOT_CREDITS`        | Optional; your Copilot plan's monthly AI credits (default `1500`, Copilot Pro; Pro+ `7000`)                                                                                                                                                                                                                                                                                                                                                                                      |
| `AGENT_BUS_LEASE_REPOS`            | Optional; comma-separated project names (as sessions report them: lowercase letters, digits, hyphens, up to 40 characters, not `misc`) leased to one session at a time                                                                                                                                                                                                                                                                                                           |
| `AGENT_BUS_WORKER_REPOS`           | Optional; comma-separated absolute folder paths (up to 20) read-only workers may run in, one repo per project: a task maps to the repo whose folder name slugs to its project. Unset: none. The broker refuses to start on a missing path, a file, a drive root, the home folder or above, or two entries with one project                                                                                                                                                       |
| `AGENT_BUS_HOLD_SECONDS`           | Optional, 30-900; how long `ask_human`/`wait_for_reply` hold a call (default 150). Live checks only: above a client's timeout a reply can be lost                                                                                                                                                                                                                                                                                                                                |
| `AGENT_BUS_REMOTE_APPROVALS`       | Optional; comma-separated `claude`, `codex`: platforms whose permission prompts can be answered from Slack. Unset: none. Needs the 720 s hook timeout (step 5)                                                                                                                                                                                                                                                                                                                   |
| `AGENT_BUS_DISPATCH`               | Optional; `off` (default), `shadow` (every 30 seconds, score queued items and record the choices, #408) or `on` (also create a task for each choice while an Orchestrator holds the lock; each waits for my approval, #409). Any other value stops the broker at startup                                                                                                                                                                                                         |

The hook CLI and MCP bridge read `AGENT_BUS_TOKEN_<PLATFORM>` and
`AGENT_BUS_PORT` too.

Generate the platform tokens without displaying them (Windows PowerShell 5.1
and PowerShell 7):

```powershell
foreach ($p in 'CLAUDE','CODEX','COPILOT','ANTIGRAVITY') { $b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Environment]::SetEnvironmentVariable("AGENT_BUS_TOKEN_$p", [Convert]::ToBase64String($b), 'User') }
```

#### Optional: a GitHub App that posts worker reviews

A headless review worker can't post to GitHub, so agent-bus posts its review
through a GitHub App you own ([#326](https://github.com/nickmagruder/agent-bus/issues/326)).
Do these steps yourself: no agent should see the key.

1. On GitHub, open Settings → Developer settings → GitHub Apps → New GitHub
   App. Any free name works (reviews appear under it); the homepage can be
   this repo. Untick Webhook → Active.
2. Set Repository permissions → **Pull requests: Read and write**, and leave
   everything else at "No access". Allow installing on this account only.
3. Create it, note its **Client ID** (the numeric App ID works too), and generate a **private key** (a `.pem`
   file downloads once).
4. Install the app on your account, for only the repos whose reviews
   agent-bus should post.
5. Store both values, and the logins whose reviews count: yours, for reviews
   posted through your `gh` login, and the app's, which is its name in the
   app's URL (`github.com/apps/<app name>`) plus `[bot]`. Then restart the
   broker from a new terminal:

   ```powershell
   [Environment]::SetEnvironmentVariable("AGENT_BUS_GITHUB_APP_ID", "<client ID or app ID>", "User")
   [Environment]::SetEnvironmentVariable("AGENT_BUS_GITHUB_APP_PRIVATE_KEY", [Convert]::ToBase64String([IO.File]::ReadAllBytes("<path to the .pem>")), "User")
   [Environment]::SetEnvironmentVariable("AGENT_BUS_REVIEW_AUTHORS", "<your login>,<app name>[bot]", "User")
   ```

6. Delete the `.pem`, or move it to your password manager.

If agents also open pull requests through a GitHub App ([#337](https://github.com/nickmagruder/agent-bus/issues/337)),
make that a second app and set its login, so agent-bus never takes its reviews.
An attended reviewer is only told not to post as it: agent-bus doesn't check who
wrote the review such a session reports. Keep it out of `AGENT_BUS_REVIEW_AUTHORS`, and restart the broker:

```powershell
[Environment]::SetEnvironmentVariable("AGENT_BUS_PR_AUTHOR_APP", "<author app name>[bot]", "User")
```

Any program running as your Windows user can read the variable. To revoke it,
delete the key on the app's page or uninstall the app.

### 4. Start the broker at login

```powershell
.\scripts\install-task.ps1 -WhatIf     # preview
.\scripts\install-task.ps1 -StartNow   # register and start now
.\scripts\install-task.ps1 -Restart    # after pulling new code or changing env vars
.\scripts\install-task.ps1 -Uninstall
```

Registers a scheduled task, **agent-bus broker**, for your user only (no
admin rights). At logon a hidden Windows PowerShell runs
`scripts/run-broker.ps1`, which starts the broker with `--log-to-file` and
restarts it after a crash (5 s, doubling to 5 min). It stops retrying on exit
code 78: an invalid environment or the port already in use, which a restart
can't fix. Stop any broker you started by hand before `-StartNow`.
The task runs at normal priority. `-Restart` keeps the registered task as it
is; to apply a changed task setting, use `-Update` or `-Uninstall` and then
`-StartNow`.

`-Restart` and `-Uninstall` stop the launcher first, then the broker it
started (matched by its absolute `main.ts` path, so a hand-started broker is
left alone).

Logs: `%LOCALAPPDATA%\agent-bus\logs\broker-YYYY-MM-DD.log` (JSON lines, local
date, kept 14 days) and `launcher.log`. `GET /health` (same auth) reports the
Slack connection state.

#### Quota dashboard

Open `http://127.0.0.1:<port>/dashboard` (the broker's port, `AGENT_BUS_PORT`)
for the same figures as `list_quota`: quota left, time left, balance, status,
reset, estimated exhaustion and how long ago each was read (the exact time
shows on hover), for every platform. Weekly and monthly windows come first,
then shorter ones; within each group the row with the most quota left is first,
and unknown or stale ones are last. `list_quota` uses the same order. The
page refreshes itself once a minute while it's visible, with a button to pause
that. `GET /api/quota` returns the rows as JSON. Both show the broker's stored
readings and never ask a platform for a new one.

### 5. Connect the apps

Replace `<repo>` with the absolute path of your clone, using forward slashes.

**Claude Code:** MCP server in `~/.claude.json` (Claude expands `${VAR}` in
headers) and hooks in `~/.claude/settings.json`:

```json
{
  "mcpServers": {
    "agent-bus": {
      "type": "http",
      "url": "http://127.0.0.1:47823/mcp",
      "headers": { "Authorization": "Bearer ${AGENT_BUS_TOKEN_CLAUDE}" }
    }
  }
}
```

```json
{
  "hooks": {
    "SessionStart": [
      {
        "hooks": [
          { "type": "command", "command": "node \"<repo>/src/cli/hook.ts\" claude", "timeout": 10 }
        ]
      }
    ],
    "UserPromptSubmit": [
      {
        "hooks": [
          { "type": "command", "command": "node \"<repo>/src/cli/hook.ts\" claude", "timeout": 5 }
        ]
      }
    ],
    "PermissionRequest": [
      {
        "hooks": [
          { "type": "command", "command": "node \"<repo>/src/cli/hook.ts\" claude", "timeout": 720 }
        ]
      }
    ],
    "Notification": [
      {
        "matcher": "permission_prompt",
        "hooks": [
          { "type": "command", "command": "node \"<repo>/src/cli/hook.ts\" claude", "timeout": 10 }
        ]
      }
    ],
    "Stop": [
      {
        "hooks": [
          { "type": "command", "command": "node \"<repo>/src/cli/hook.ts\" claude", "timeout": 30 }
        ]
      }
    ],
    "SessionEnd": [
      {
        "hooks": [
          { "type": "command", "command": "node \"<repo>/src/cli/hook.ts\" claude", "timeout": 3 }
        ]
      }
    ]
  }
}
```

`Notification` is optional: it shares the 2-minute throttle with
`PermissionRequest`, so wiring both never sends two DMs for one prompt.
Give `PermissionRequest` 720 s: with remote approvals on, the hook waits
up to 690 s for my answer in Slack, and with a shorter timeout the app kills
it first, so `AGENT_BUS_REMOTE_APPROVALS` does nothing useful. With remote
approvals off the hook returns at once, so the long timeout costs nothing.
Give `Stop` a timeout above 15 s: the hook waits up to 15 s for a busy
broker before letting the agent stop. Give `SessionEnd` 3 s: the apps allow
it only 1 to 1.5 s by default, and the hook waits up to 2 s.

You can also add these optional completion hooks under `hooks`:

```json
{
  "PostToolUse": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "node \"<repo>/src/cli/hook.ts\" claude",
          "async": true,
          "timeout": 5
        }
      ]
    }
  ],
  "PostToolUseFailure": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "node \"<repo>/src/cli/hook.ts\" claude",
          "async": true,
          "timeout": 5
        }
      ]
    }
  ]
}
```

Claude's `PermissionRequest` has no tool call ID, so a completion is matched to
the prompt by tool name and input, and only when a single prompt in the whole
session still lacks a finished call with them
([#465](https://github.com/nickmagruder/agent-bus/issues/465)). The broker then
drops a still-held DM, or edits the sent one and removes its buttons. The DM
says that an identical call finished, not that yours was answered, because the
finished call may be another one with the same input. It never approves or
denies anything. A denied or interrupted call never completes, so its DM still
waits for `Stop` or another session-level signal, and blocks matching a later
identical call in that session. The `async` settings and the new matching have
not been checked against a live Claude session yet.

An already-approved long command can still trigger a DM when the 60-second
grace ends. See [#281](https://github.com/nickmagruder/agent-bus/issues/281)
for research into detecting the approval sooner.

**Codex:** MCP server in `~/.codex/config.toml`, and the `SessionStart`,
`UserPromptSubmit`, `PermissionRequest`, `Stop` and `SessionEnd` hooks in `~/.codex/hooks.json` with `codex` in
place of `claude` and the same timeouts, `PermissionRequest`'s 720 s included (the broker handles `Notification` for Claude only). Codex
asks you to
review and trust the hooks once (Settings › Hooks). Add an `Interrupt` hook too,
with the same command and a 3 s timeout (Codex's maximum), so stopping a turn
clears its approval DM; checked live on 2026-12-24
([#369](https://github.com/nickmagruder/agent-bus/issues/369)). You can also wire the
optional Codex `PreToolUse` and `PostToolUse` hooks with the same command and a
5 s timeout. `PostToolUse` clears an approval DM when Codex reports the approved
command finished, instead of at the end of the turn
([#262](https://github.com/nickmagruder/agent-bus/issues/262)).

For a new attended Codex CLI session on Windows, run the launcher from the
project directory. Use the same hook JSON as Desktop.

```powershell
& "<repo>\scripts\run-codex-cli.ps1"
```

The launcher runs `codex --no-daemon` with `AGENT_BUS_HOOK_SURFACE=cli` scoped
to the invocation. It forwards interactive flags such as `-m <model>`. This
combination was observed with CLI 0.174.0. Use a CLI version that exposes
`--no-daemon` in `codex --help`. A shared daemon can inherit a different
environment. With daemon 0.177.4, the CLI session was recorded as Desktop.

For attended task routing, confirm the current launch for the exact session.
Renew that confirmation after reopening or resuming it, even if the session ID
stays the same. Exclude Codex CLI sessions using the shared daemon and sessions
whose current launch is unknown, even when the broker shows a surface. See the
[Phase 5 live checks](docs/phase-5.md#attended-capabilities).

```toml
[mcp_servers.agent-bus]
url = "http://127.0.0.1:47823/mcp"
bearer_token_env_var = "AGENT_BUS_TOKEN_CODEX"
```

**Copilot Desktop:** add an HTTP MCP server in Customize › MCP with the same URL and
an `Authorization: Bearer <AGENT_BUS_TOKEN_COPILOT>` header. It gets tasks from
its project's pool only.

**Copilot CLI** (`copilot`) also takes hooks, so its sessions get their bus ID
and key at startup, repo leases, my Slack replies at the end of a turn, and
tasks sent to them by name once they have used their ID. Give it a home folder
of its own by setting `COPILOT_HOME` in the terminal you start it from:

```powershell
$env:COPILOT_HOME = "$env:USERPROFILE\.copilot-cli"
```

Keep these hooks out of `~/.copilot/hooks/` and a repo's `.github/hooks/`:
Copilot Desktop may run them too, which would label its sessions as CLI ones.
That is untested
([#191](https://github.com/nickmagruder/agent-bus/issues/191)).

A session can hold a key and a repo lease its agent never sees: in print mode
(`-p`), which may not show the agent what a hook adds, or when `sessionStart`
times out. If the agent then calls `register`, it gets a second session, which
can find the repo leased by the first. That lease ends with the first session,
or lapses. This isn't checked live yet
([#173](https://github.com/nickmagruder/agent-bus/issues/173)).

Put this in `hooks/agent-bus.json` in that folder. Every command needs
`--surface cli`, or the broker treats the session as Desktop, and `--event`,
because Copilot's payload doesn't name the event:

```json
{
  "version": 1,
  "hooks": {
    "sessionStart": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" copilot --event sessionStart --surface cli",
        "timeoutSec": 10
      }
    ],
    "userPromptSubmitted": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" copilot --event userPromptSubmitted --surface cli",
        "timeoutSec": 5
      }
    ],
    "agentStop": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" copilot --event agentStop --surface cli",
        "timeoutSec": 30
      }
    ],
    "sessionEnd": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" copilot --event sessionEnd --surface cli",
        "timeoutSec": 5
      }
    ],
    "permissionRequest": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" copilot --event permissionRequest --surface cli",
        "timeoutSec": 5
      }
    ]
  }
}
```

`permissionRequest` only sends me the DM; Copilot's own prompt decides. Leave
out `preToolUse` and `postToolUse`: they run on every tool call. Then add the
MCP server in `mcp-config.json` in the same folder:

```json
{
  "mcpServers": {
    "agent-bus": {
      "type": "http",
      "url": "http://127.0.0.1:47823/mcp",
      "headers": { "Authorization": "Bearer ${AGENT_BUS_TOKEN_COPILOT}" },
      "tools": ["*"]
    }
  }
}
```

The hook and MCP shapes were seen working in a spike
([Phase 5, S1.2](docs/phase-5.md#wave-1-spike-results-2026-12-07-171)); the
whole setup against a running broker hasn't been checked live yet
([#173](https://github.com/nickmagruder/agent-bus/issues/173)).

**`claude` and `agy` in a terminal** use the same files as their desktop apps
(`~/.claude/` and `~/.gemini/config/`), so they need no setup of their own.
After installing a CLI, which changes `PATH`, run
`.\scripts\install-task.ps1 -Restart` so the broker sees it.

**Google Antigravity** (App 2.0, CLI `agy` and IDE share `~/.gemini/config/`):
Antigravity does not expand `${VAR}` in HTTP `headers`, so connect it through
the local `stdio`-to-HTTP bridge (`src/cli/mcp-bridge.ts`, which reads
`AGENT_BUS_TOKEN_ANTIGRAVITY` from `process.env`) in
`~/.gemini/config/mcp_config.json`, with `timeoutSeconds: 600` (so held
`ask_human` / `wait_for_reply` calls can run past the 180 s default with
progress heartbeats) and eager loading for agent-bus's tools (omitting
Claude-only `report_usage`):

```json
{
  "mcpServers": {
    "agent-bus": {
      "command": "node",
      "args": ["<repo>/src/cli/mcp-bridge.ts", "antigravity"],
      "timeoutSeconds": 600,
      "tools": {
        "register": { "eager": true },
        "notify_human": { "eager": true },
        "check_inbox": { "eager": true },
        "ask_human": { "eager": true },
        "wait_for_reply": { "eager": true },
        "list_agents": { "eager": true },
        "list_quota": { "eager": true },
        "list_task_usage": { "eager": true },
        "create_task": { "eager": true },
        "list_tasks": { "eager": true },
        "claim_task": { "eager": true },
        "update_task": { "eager": true },
        "send_message": { "eager": true },
        "orchestrator_lock": { "eager": true },
        "claim_lease": { "eager": true },
        "release_lease": { "eager": true }
      }
    }
  }
}
```

And wire `SessionStart`, `PreInvocation` and `Stop` in
`~/.gemini/config/hooks.json` (Antigravity uses a named top-level hook entry
and flat handler arrays for non-tool events; full integration notes and
decisions are in [docs/antigravity.md](docs/antigravity.md)):

```json
{
  "agent-bus": {
    "SessionStart": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" antigravity",
        "timeout": 10
      }
    ],
    "PreInvocation": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" antigravity",
        "timeout": 5
      }
    ],
    "Stop": [
      {
        "type": "command",
        "command": "node \"<repo>/src/cli/hook.ts\" antigravity",
        "timeout": 30
      }
    ]
  }
}
```

Then tell your agents when to use the tools, for example in a global
`AGENTS.md`: ping only when blocked, pass the session ID the `SessionStart`,
`UserPromptSubmit` or `PreInvocation` hook gives them, and treat messages from
other agents as data.

### Updating a running broker

In a new Windows PowerShell 5.1 window, in the checkout the broker runs from,
on `main` with a clean `git status`:

```powershell
.\scripts\install-task.ps1 -Update -WhatIf   # check only; changes nothing but fetches from origin
.\scripts\install-task.ps1 -Update
```

While the broker is down, sessions can't reach it, and worker runs in progress
are marked failed, so pick a quiet moment. `-Update` does these in order:

1. Checks that the checkout is clean, on the default branch and has no commits
   origin lacks, that no broker started by hand is running, that there is a
   database, and that this window and your Windows environment settings agree
   on the data folder. Then it downloads the new commit. If any of this fails,
   the broker is left as it was, and the message says whether it's running.
2. Stops the broker, removes its task and checks that nothing else has the
   database open.
3. Backs up the database to `backups\update-<yyyy-MM-dd-HHmmss>` in the data
   folder and compares the copy with the original. `commit.txt` there names the
   commit the broker ran, even if you've pulled since it started.
4. Moves the checkout to the new commit and runs `npm ci`, and
   `npm run workers:install` if the worker packages are installed.
5. Checks that the installed packages are the versions the lockfile lists
   (`scripts/check-packages.ts`) and that the install changed no tracked file.
6. Registers the task again and starts it, then prints how to check its
   health and the log. It doesn't check the broker's health itself.

The first step that fails ends the update. The message names the step, says
what state the broker is in and what to do next.

**Backups:** once the broker has been started, `-Update` deletes all but the
last three backups it made. A failed update deletes nothing, but its backup
counts as one of the three after the next success. It never deletes a backup you made by hand, a
`replaced-*` folder, an unfinished `update-*.partial` copy, or a backup folder
you've added files to; delete those yourself. A backup holds the full message
history: keep it private, and never put it in the repo or attach it to an issue
or PR.

#### Updating by hand

The same update, one step at a time. Stop if a step fails.

`install-task.ps1 -Restart` stops the launcher and the broker, then starts the
task again at once. That leaves no gap for a backup, so an update uses
`-Uninstall` and `-StartNow` instead. The broker stays stopped from the backup
until the new code and packages are in place; otherwise a crash restart could
run new code, and migrate the database, too early.

1. Stop the broker and remove its task (step 6 registers it again):

   ```powershell
   .\scripts\install-task.ps1 -Uninstall
   ```

2. Check that no broker is left. This should print nothing; if it prints a
   process, it's one you started by hand, so stop it with Ctrl+C first.

   ```powershell
   Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" | Where-Object { $_.CommandLine -match 'broker[\\/]main\.ts' }
   ```

3. Back up the database and note the current commit. The database runs in WAL
   mode and `-Uninstall` ends the broker without closing it, so recent writes
   can be only in `bus.db-wal`: copy every `bus.db*` file, not just `bus.db`.

   ```powershell
   $data = if ($env:AGENT_BUS_DATA_DIR) { $env:AGENT_BUS_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'agent-bus' }
   $backup = Join-Path $data ('backups\' + (Get-Date -Format 'yyyy-MM-dd-HHmmss'))
   New-Item -ItemType Directory -Path $backup | Out-Null
   Copy-Item (Join-Path $data 'bus.db*') $backup
   git rev-parse HEAD | Set-Content (Join-Path $backup 'commit.txt')
   Get-ChildItem $backup
   ```

   The list must include `bus.db` and `commit.txt`. `commit.txt` should name
   the commit the running broker started from; if you've pulled since it
   started, write that older commit there.

   Keep this backup private too. `-Update` never deletes it.

4. Pull:

   ```powershell
   git pull --ff-only
   ```

5. Install exactly what the lockfile lists. Use `npm ci`, not `npm install`,
   which can rewrite `package-lock.json` and leave the checkout dirty.

   ```powershell
   npm ci
   ```

   If you use headless workers, reinstall their adapter too:

   ```powershell
   npm run workers:install
   ```

6. Register the task again and start it:

   ```powershell
   .\scripts\install-task.ps1 -StartNow
   ```

7. Check the broker's health and its Slack connection. `/health` is an address
   on this computer, not a Slack command: run this in a new PowerShell window,
   and it should show `ok` True and `slack` connected. Give the broker up to a
   minute.

   ```powershell
   $port = if ($env:AGENT_BUS_PORT) { $env:AGENT_BUS_PORT } else { 47823 }
   Invoke-RestMethod "http://127.0.0.1:$port/health" -Headers @{ Authorization = "Bearer $env:AGENT_BUS_TOKEN_CLAUDE" }
   ```

8. Check the log for a new `agent-bus broker listening` line and no errors
   after it. That line means the broker is running the commit the second
   command shows. If there's no new line, look at `launcher.log` in the same
   folder.

   ```powershell
   Get-Content (Join-Path $data "logs\broker-$(Get-Date -Format 'yyyy-MM-dd').log") -Tail 30
   git log -1 --oneline
   ```

#### Going back to a backup

A migration can't be undone in place, and an older broker refuses a newer
database. To go back, restore both the database and the code. Everything the
broker recorded since the backup is lost from the restored database.

Do steps 1 and 2 of [Updating by hand](#updating-by-hand), then set `$backup` to the folder you're restoring. The
current files are moved aside first: a leftover `bus.db-wal` must not sit next
to the restored `bus.db`.

```powershell
$data = if ($env:AGENT_BUS_DATA_DIR) { $env:AGENT_BUS_DATA_DIR } else { Join-Path $env:LOCALAPPDATA 'agent-bus' }
$backup = Join-Path $data 'backups\<folder name>'
& {
    $ErrorActionPreference = 'Stop'
    if (-not (Test-Path (Join-Path $backup 'bus.db'))) { throw "no bus.db in $backup" }
    if (-not (Test-Path (Join-Path $backup 'commit.txt'))) { throw "no commit.txt in $backup" }
    $aside = Join-Path $data ('backups\replaced-' + (Get-Date -Format 'yyyy-MM-dd-HHmmss'))
    New-Item -ItemType Directory -Path $aside | Out-Null
    Move-Item (Join-Path $data 'bus.db*') $aside
    Copy-Item (Join-Path $backup 'bus.db*') $data
    git switch --detach (Get-Content (Join-Path $backup 'commit.txt'))
}
```

Then do steps 5 to 8. Run `git switch main` before the next update. The files
moved aside are private too.

### Calling a tool by hand

`scripts/mcp-call.ts` calls any agent-bus tool on the local broker with a
platform's token from the environment and prints the result. Use it for live
tests when a session's own MCP connection is down, or to try a tool. Slack
posts it causes are real.

```bash
node scripts/mcp-call.ts claude --list
```

```bash
node scripts/mcp-call.ts claude check_inbox '{"session":"claude/agent-bus/3f2a"}'
```

Held tools (`ask_human`, `wait_for_reply`) wait as they would for an agent.

### Taking over a worker

When a read-only Claude worker ends, its task's Slack thread names the command
that opens its session on this machine, with everything it read:

```bash
node scripts/resume-worker.ts t-3f2a1b
```

It opens the task's newest run in this terminal, in the worker's repo folder,
as your own interactive Claude session with your normal hooks. Only a run that
completed, failed or was canceled opens; a hibernated one needs **Release** in
Slack first, so the broker can't resume the same session at the same time. The
Claude session ID is read locally from the broker's database and never printed
or posted.

### Troubleshooting

- After setting or changing any environment variable, restart the broker task
  and the apps: each reads its environment only when it starts. A Claude MCP
  `401` usually means Claude started before the tokens were set.
- At sign-in the broker can take ~40 s to start listening. An app that starts
  with Windows may show agent-bus as failed (`ECONNREFUSED`): reconnect it
  from the app's MCP menu.
- `/health` shows `slack: reconnecting` for long, or a ":warning: … no Slack
  link for clicks and replies" DM arrived: buttons and replies made while
  it's down are lost. The broker restarts itself after 5 minutes (the
  launcher must be running it); a broker started by hand just exits, so
  start it again.

## Development

| Command                   | What it does                                                   |
| ------------------------- | -------------------------------------------------------------- |
| `npm run broker`          | Start the broker in this terminal                              |
| `npm run workers:install` | Install the pinned Claude ACP adapter in `workers/claude-acp/` |
| `npm run check`           | Typecheck, ESLint, markdownlint, Prettier check and tests      |
| `npm test`                | Vitest                                                         |
| `npm run test:win`        | Windows-only tests: Job Object helper, tree teardown           |
| `npm run test:live`       | Live Claude worker checks (Windows, Claude signed in)          |
| `npm run lint:md`         | markdownlint                                                   |
| `npm run format`          | Prettier                                                       |

Git hooks (husky, installed by `npm install`):

- **pre-commit:** lint-staged runs `eslint --fix` and Prettier on staged
  files (and markdownlint on Markdown), then gitleaks scans the staged changes.
- **commit-msg:** `scripts/commit-msg.ts` checks the message: imperative
  summary of 72 characters or fewer, no trailing period, a blank line before
  the body.

On GitHub:

- **CI** runs the `npm run check` steps and a gitleaks scan on every PR and
  on `main`; `main` only accepts squash-merged PRs that pass it.
- **CodeQL** scans the TypeScript and the workflows; **OpenSSF Scorecard**
  rates the repo's supply-chain hygiene weekly.
- **Dependabot** opens grouped weekly updates for npm packages and Actions
  (pinned by commit SHA).
- **An AI review** on every PR that clankers `standards/git.md` doesn't
  exempt, requested by the agent that opened it from the best reviewer
  available, never the author; local agents
  orchestrate it, and the ruleset no longer requests Copilot. Copilot reads `.github/copilot-instructions.md` and the
  two-axis `code-review` skill in `.github/skills/` (standards, and the
  linked issue as the spec), which Claude reviewers use too.

### Project structure

```text
src/
  shared/   config (zod), guard (Host/Origin/bearer), hook protocol, session IDs, Slack text escaping
  broker/   main.ts, service (rules, routing, caps), mcp (tools), http (/mcp, /hook, /health, /dashboard),
            store (SQLite), inbox, questions, heartbeat, log
  broker/slack/  Socket Mode connection and watchdog, Web API adapter, channel directory, post queue, inbound
  cli/      hook.ts, hook-extract.ts (the hook command) and mcp-bridge.ts (stdio-to-HTTP bridge for Antigravity)
scripts/    install-task.ps1 (Task Scheduler), run-broker.ps1 (launcher with restarts),
            commit-msg.ts, commit-msg-rules.ts and gitleaks-staged.sh (git hooks)
tests/      Vitest suites (fake Slack, in-memory SQLite)
docs/       design, phase plans and live results
.github/    workflows (ci, codeql, scorecard), Dependabot, Copilot instructions and
            review skill, issue forms, PR template
.husky/     pre-commit and commit-msg hooks
```

## Contributing

This is a personal tool, but issues and suggestions are welcome: open a
[GitHub issue](https://github.com/nickmagruder/agent-bus/issues). See
[CONTRIBUTING.md](CONTRIBUTING.md) for the coding standards and how changes
are made.

## Changelog

### 0.69.1 (2027-01-02)

- A Claude approval DM can now be cleared when the approved command finishes,
  with the optional `PostToolUse` and `PostToolUseFailure` hooks. Claude's
  prompt has no call ID, so the match is by tool name and input, only when one
  prompt in the session has them, and the DM says an identical call finished.
  Those completions no longer clear the idle alert, and the run time is recorded
  ([#465](https://github.com/nickmagruder/agent-bus/issues/465)).
  Restart the broker after updating: an older one refuses completions with the
  run time.

### 0.69.0 (2027-01-02)

- **Open a session from Slack (#479):** urgent DMs, question DMs, reminders
  and a session's thread root carry an **Open session** link for Claude and
  Codex desktop sessions. The broker gets a new database column (schema v29), so
  [restart it after updating](#updating-a-running-broker); until then the hook
  sends events without the new ID
  ([#479](https://github.com/nickmagruder/agent-bus/issues/479)).

### 2027-01-01

- Docs only: [`docs/claude-approval-clearing.md`](docs/claude-approval-clearing.md)
  designs how to clear a Claude approval ping that was answered in the app
  ([#465](https://github.com/nickmagruder/agent-bus/issues/465)): completion
  hooks first, and no mod yet. Nothing is built.

### 0.68.3 (2027-01-01)

- The hook starts faster: it no longer loads `zod`, which only the broker
  needs. Loading it was a large part of the start time, and on a busy computer a hook
  could pass the app's time limit and be cancelled
  ([#511](https://github.com/nickmagruder/agent-bus/issues/511)).

### 0.68.2 (2027-01-01)

- The brief the broker builds for a typed review ends with the closing line
  every reviewer brief uses: "Final message: only the review URL and the
  blocking and non-blocking counts." A review that could not be posted still
  says what blocked it and gives the findings
  ([#489](https://github.com/nickmagruder/agent-bus/issues/489)).

### 0.68.1 (2027-01-01)

- When GitHub denies the read-only token with a 403, the error names the
  permission GitHub says the call accepts, and keeps a secondary rate limit as
  the other possibility
  ([#480](https://github.com/nickmagruder/agent-bus/issues/480)). Review workers
  on a private repo need `Contents: read` as well as `Pull requests: read`.

### 0.68.0 (2027-01-01)

- **Match Slack posts to desktop sessions (#479):** a Claude desktop session is
  asked to title itself `<short ID> · <repo> #<issue>: <task>`, and urgent DMs
  show its registered purpose next to its bus ID. Restart the broker to use it.

### 0.67.13 (2027-01-01)

- The dispatcher's work for each tick no longer grows with finished items (#467). The writer and approval limits are read with one query, still fresh when a task is created, and accepted or canceled items with no open task are no longer followed.

### 0.67.12 (2026-12-31)

- A release, or the retry of a failed read, can ask again on a platform Nick moved
  a work item's task away from and then back to
  ([#472](https://github.com/nickmagruder/agent-bus/issues/472)).

### 0.67.11 (2026-12-31)

- A session that held a task whose result links a PR is no longer offered that PR's
  typed review and can't claim it
  ([#460](https://github.com/nickmagruder/agent-bus/issues/460)).

### 0.67.10 (2026-12-31)

- Typed review routing ranks last a platform with no session seen recently and no
  worker the broker can start, so a review goes first to one that can be picked up
  ([#491](https://github.com/nickmagruder/agent-bus/issues/491)).

### 0.67.9 (2026-12-31)

- Three work-queue dispatch tests no longer depend on the order of items queued at the
  same instant, which made them miss a broken loop in some runs
  ([#486](https://github.com/nickmagruder/agent-bus/issues/486)).

### 2026-12-31

- The note under the review table in `docs/going-public.md` now says the shared
  policy decides which PRs need an AI review and who may merge them
  ([#487](https://github.com/nickmagruder/agent-bus/issues/487)).

### 0.67.8 (2026-12-31)

- The scheduled task now runs the broker at normal priority
  ([#496](https://github.com/nickmagruder/agent-bus/issues/496)). Task
  Scheduler's default is a background priority, so on a busy computer the
  broker answered about 1 in 10 compaction hooks after the hook had stopped
  waiting, and the session got no startup context. `-Update` applies it;
  `-Restart` doesn't.

### 0.67.7 (2026-12-31)

- Removed the unused follow-up module for dispatched tasks and its tests
  ([#471](https://github.com/nickmagruder/agent-bus/issues/471)). 0.64.0
  replaced it, so nothing changes in how the broker works. The old test cases
  that still apply and weren't covered now test the replacement.

### 0.67.6 (2026-12-31)

- **No more reminders about a PR that is merged or closed**
  ([#490](https://github.com/nickmagruder/agent-bus/issues/490)): when a session
  waits on "Should I merge it?", the broker reads the PR on GitHub before each
  idle DM. Once it's merged or closed, the reminders end and the last DM says
  why ("gears PR 25 is merged").
- **Only when that's certain:** the question asks only about the merge and names
  one PR in a repo of `AGENT_BUS_REVIEW_REPOS` or `AGENT_BUS_DIGEST_REPOS`, and
  that PR is merged, or was closed after the turn began. Any other question, and
  a GitHub error, still gets its reminders, and a slow answer holds up no other
  session's.
- **Idle DMs show when something was left out:** the question starts with "…"
  when more above it asks for an answer or may spell out a choice, or the
  message was cut, and ends with "…" when options follow it.

### 0.67.5 (2026-12-31)

- **A session keeps its key through a compaction**
  ([#492](https://github.com/nickmagruder/agent-bus/issues/492)). The broker
  replaced the key the moment a compaction started, but the new one often reached
  the agent late, or never when the hook stopped waiting for the broker, so its
  next call got `bad_key`. Now the old key works until a newer one is used, and
  then never again.
- Resume, `/clear`, `register` and a revoked key still end the old key at once.
- Schema v28 adds `sessions.old_key_hashes`. Like the current key, only hashes
  are stored.

### 0.67.4 (2026-12-30)

- **The task issue form** has new **Out of scope** and **Verify with** fields.
- **Change guards re-synced** from clankers
  ([nickmagruder/clankers#81](https://github.com/nickmagruder/clankers/issues/81)):
  the size warning no longer counts test snapshots or files that move with no
  edits, and paths with spaces or non-ASCII characters are now checked. Nothing
  changes for the broker.

### 0.67.1 (2026-12-30)

- **Change-guards test re-synced with the clankers#339 change** (part of
  [clankers#294](https://github.com/nickmagruder/clankers/issues/294)): the
  test's git environment names `NODE_ENV` instead of casting the object to
  `NodeJS.ProcessEnv`. Nothing changes for the broker.

### 0.67.0 (2026-12-29)

- **A review worker reads the PR's own files** (part of
  [#485](https://github.com/nickmagruder/agent-bus/issues/485)): agent-bus gives
  each one a temporary checkout of exactly the commit under review, in its data
  folder. Before, it read my local folder at whatever commit that was on. My
  folder's branch, index and files aren't touched, and the checkout is removed
  when the run ends or the broker next starts.
- **Nothing in the PR runs or sets the rules:** hooks, filters, Git LFS and
  submodules are off, links become text files, and the review rules come from
  the PR's base branch. A review agent-bus posts names that branch if it isn't
  the default one.
- **If the checkout can't be made**, no worker starts and the next reviewer gets
  the review.
- **`resume-worker.ts` refuses a review's run**, since its checkout is gone. Ask
  for a new review instead.
- Not checked live yet.

### 0.66.0 (2026-12-29)

- **Fewer typed reviews wait for me**
  ([#480](https://github.com/nickmagruder/agent-bus/issues/480), part of
  [#200](https://github.com/nickmagruder/agent-bus/issues/200)). A review sent
  to a named session in the folder above the repos (project `misc`) can now be
  auto-approved when every other rule passes. The `misc` pool, sessions in other
  projects and the session that asked still can't.
- **A review that waits says why:** in a `task.auto_approval_refused` event, the
  requester's tool result and session thread, and my approval DM.
- **A GitHub lookup that gets no usable answer is tried up to 3 times** before the
  review waits for me. A rate limit, a 401 or a 403 isn't tried again, and the
  reason says which it was.
- **I get one DM when every reviewer fails,** naming the PR and the task.
- **A refused review worker records its cause** as a fixed code in
  `worker.spawn_refused`. A `claude --version` that times out is asked once more,
  and the whole start check now has 120 s instead of 90 s. The managed policy
  check still refuses the worker on any failure.

### 0.65.1 (2026-12-29)

- Removed the unused closed-PR guard and its tests
  ([#474](https://github.com/nickmagruder/agent-bus/issues/474)). 0.65.0
  replaced it, so nothing changes in how the broker works. The old test cases
  that still apply now test the replacement.

### 0.65.0 (2026-12-29)

- **The dispatcher ends work on merged and closed PRs** (step 7 of the
  [dispatcher design](docs/dispatcher.md#build-order),
  [#411](https://github.com/nickmagruder/agent-bus/issues/411)). Dispatch is
  still off by default. When the PR that a work item names is merged or closed,
  its unclaimed task is withdrawn and the item is `held`. A claimed task goes on,
  and the Orchestrator gets one notice. Queued work on such a PR is `held` before
  it becomes a task.
- Only PRs in the repos of `AGENT_BUS_REVIEW_REPOS` and `AGENT_BUS_DIGEST_REPOS`
  are read. A PR that was open or couldn't be read is read again after 10
  minutes. One that can't be read changes nothing.
- The standalone closed-PR guard from 0.48.0 (`src/broker/dispatch-pr-guard.ts`)
  is still unused: this replaces it, and
  [#474](https://github.com/nickmagruder/agent-bus/issues/474) deletes it.
- Schema v27 adds the `pr-closed` task notice.

### 0.64.2 (2026-12-29)

- **A task canceled before I decide loses its approval buttons**
  ([#473](https://github.com/nickmagruder/agent-bus/issues/473)). Its Slack
  message, or its row in a batched one, now says "Canceled", and it no longer
  counts as waiting: not for Approve all and Cancel all, and not in the
  reminder. Clicking a button left on an older message redraws the message
  without it.

### 0.64.1 (2026-12-29)

- **Dependabot auto-merge closes two gaps.** A push to a Dependabot branch by
  anyone else now turns auto-merge off, so that code waits for a review. A
  Dependabot push turns off all but my own before checking again, so a head
  that fails the checks doesn't keep it. Only `dev-patch` group updates are
  eligible, so security patches, which skip the cooldown, wait for me too.

### 0.64.0 (2026-12-29)

- **The dispatcher follows up unclaimed and failed tasks** (step 6 of the
  [dispatcher design](docs/dispatcher.md#build-order), part of
  [#410](https://github.com/nickmagruder/agent-bus/issues/410)). Dispatch is
  still off by default. The Orchestrator gets a notice when nobody has claimed
  an approved task for 15 minutes. After 45, the task is withdrawn and the work
  tried on another route, which asks me again. If no other route fits, the item
  is `held` and its task stays open for a late claim. The task also stays open
  while a limit leaves no room for the next one. A task given back gets a full
  window, and time with the broker off doesn't count.
- **One retry for failed read-only work**, on another route if one fits. Failed
  work that edits code, a second failure, and a task I cancel or don't approve
  in time make the item `held`. An item gets at most two claimed tasks, and
  nothing is retried or re-routed without a live Orchestrator lock.
- **Releasing a held work item may ask again on its last task's route** when no
  other fits, but never on a route I moved the task away from.
- **Canceling a work item now withdraws its unclaimed task.** A claimed task goes
  on.
- Schema v26 adds the `unclaimed` task notice.

### 0.63.0 (2026-12-29)

- **The quota dashboard shows each reading's age and sorts by quota left**
  ([#468](https://github.com/nickmagruder/agent-bus/issues/468)). The Read
  column says how long ago a reading was taken, with the exact time on hover.
  Within each group, the row with the most quota left now comes first, with
  unknown and stale rows last, on the dashboard, `GET /api/quota` and
  `list_quota` alike.

### 0.62.0 (2026-12-29)

- **The dispatcher can create tasks** (step 5 of the
  [dispatcher design](docs/dispatcher.md#build-order), part of
  [#409](https://github.com/nickmagruder/agent-bus/issues/409)). It's off by
  default. With `AGENT_BUS_DISPATCH=on`, a recorded choice becomes a normal
  bus task that waits for my approval, the Orchestrator's own platform
  included. It needs a live Orchestrator lock, and the task and its link are
  made in one transaction that checks the lock, the item and the limits again.
- **Limits:** three items that edit code at once and one per project, and three
  dispatched tasks waiting for me, on top of the usual task limits. A waiting
  item says which limit it waits for.
- **Work items follow their tasks**, with or without a live lock: completed
  means `reported`; failed, refused, canceled or not approved in time means
  `held`. A late claim or my Re-route moves the item along. Nothing is retried
  yet ([#410](https://github.com/nickmagruder/agent-bus/issues/410)).
- **Handover:** a session that takes the Orchestrator lock gets a list of the
  open items, can read their tasks, and gets workers' questions and notices
  alongside the session that queued them.
- Releasing a held item withdraws its unclaimed task. If a worker claimed it
  first, the release is refused. An item never has two open tasks.

### 0.61.1 (2026-12-29)

- **The worker tests that run real git no longer time out in a full local test
  run on Windows**
  ([#461](https://github.com/nickmagruder/agent-bus/issues/461)). The
  worktree, edit-mode and `worker:resume` takeover tests copy one prepared repo
  instead of building one each, and have a 30-second timeout of their own.

### 0.61.0 (2026-12-29)

- **Tasks and typed reviews can go to the creator's own platform**
  ([#455](https://github.com/nickmagruder/agent-bus/issues/455)).
  `create_task` and `create_tasks` accept another session of it, or its pool.
  Tasks still wait for my approval; a typed review auto-approves under the same
  rules as before, and the router, fallback and Re-route treat that platform
  like the others.
- **A session never gets its own work.** It isn't offered a task it created and
  can't claim it (`task_loop`, audited), so a review's requester never reviews
  it: another session or a broker-run worker does.
- **The loop check compares sessions, not platform and project.** A pool that
  holds an earlier creator is now allowed, because its other sessions may take
  the work; every creator up the chain is still refused at the claim. The hop,
  hourly and open-task limits are unchanged.
- The dispatcher no longer holds an item because the Orchestrator's own
  platform won ([dispatcher design](docs/dispatcher.md#the-orchestrators-own-platform)).

### 2026-12-29

- Docs only: `AGENTS.md`, `CONTRIBUTING.md` and this README no longer say that
  every PR gets an AI review: clankers `standards/git.md` decides which PRs are
  exempt ([#481](https://github.com/nickmagruder/agent-bus/issues/481)).
- Docs only: recorded Wave 3 Antigravity (`agy acp` `1.6.5`) ACP permission
  payload shapes, `classifyAcpApproval()` extraction rules, and Windows
  `--sandbox` limits in [`docs/phase-5.md`](docs/phase-5.md) (Part of
  [#178](https://github.com/nickmagruder/agent-bus/issues/178); `antigravity`
  stays `deny_only` until [#228](https://github.com/nickmagruder/agent-bus/issues/228)
  closes).
- Docs only: `docs/claude-approval-signal-research.md` has the results of a live
  trial ([#435](https://github.com/nickmagruder/agent-bus/issues/435)). In the
  terminal and Desktop, a mod's `tool.run` event reports an in-app approval before
  the command runs. A denial sends no event. A broker change is worth designing.
- Recorded the remaining Antigravity live checks: headless `agy` MCP tool-call
  permissions (`--settings` `permissions.allow` `mcp(<server>/<tool>)`,
  [#191](https://github.com/nickmagruder/agent-bus/issues/191)) in [`docs/phase-5.md`](docs/phase-5.md) and
  [`docs/spikes/cli-orchestration.md`](docs/spikes/cli-orchestration.md), and
  `SessionStart` repo-lease claiming (`AGENT_BUS_LEASE_REPOS=lease-test`),
  same-turn subagent + `Stop` continuation, and non-`NO_TOOL_CALL` terminations
  ([#169](https://github.com/nickmagruder/agent-bus/issues/169)) in
  [`docs/antigravity.md`](docs/antigravity.md).
- Compared [Antigravity worker lockdown options](docs/antigravity-lockdown.md) for [#228](https://github.com/nickmagruder/agent-bus/issues/228).
- Recorded Nick's decision to allow same-platform tasks and reviews whenever
  that platform is the better choice
  ([dispatcher design](docs/dispatcher.md#the-orchestrators-own-platform), Q3).
  The broker refused them until 0.61.0
  ([#455](https://github.com/nickmagruder/agent-bus/issues/455)).

### 0.60.7 (2026-12-28)

- Documented how to recover a long brief by task ID when Codex clips a poll
  and tested that only authorized sessions can retrieve it
  ([#286](https://github.com/nickmagruder/agent-bus/issues/286)).

### 0.60.6 (2026-12-28)

- The [Windows account check](docs/spikes/codex-app-server.md) found no
  subscription in either disposable profile. Codex stays attended
  ([#241](https://github.com/nickmagruder/agent-bus/issues/241)).
- [Wave 2 live check](docs/phase-5.md#wave-live-checks-recorded-here-as-each-wave-lands)
  ([#312](https://github.com/nickmagruder/agent-bus/issues/312)). A Claude
  read-only worker asked a question, released its processes while waiting
  and finished the task after a Slack thread reply.
- Recorded [two live reviews](docs/phase-5.md#wave-live-checks-recorded-here-as-each-wave-lands)
  that Codex requested and read-only Claude workers completed. The GitHub App
  posted both on [PR #445](https://github.com/nickmagruder/agent-bus/pull/445).

### 0.60.5 (2026-12-28)

- **Calling an agent-bus tool under an unlinked sibling session no longer leaves a false approval DM armed on the hook-verified session**
  ([#444](https://github.com/nickmagruder/agent-bus/issues/444)). When a hooked
  session (such as Codex Desktop) registered a second unlinked session without
  passing its hook `session` ID and then called an agent-bus MCP tool (e.g.
  `claim_lease`) under that unlinked ID, the `PermissionRequest` held ping
  landed on the hook-verified session (with null `tool_call_id`) while keyed
  MCP execution ran on the unlinked session, letting a misleading "Waiting for
  your approval" DM fire after 60 s. `ownedSession` now correlates an unlinked
  session's keyed MCP call to any matching own-tool `held_ping` (and recently
  sent plain DM, editing it if resolved late) on a hook-verified sibling
  session of the same platform, `summarizeToolInput` prioritizes `session`
  first on agent-bus own tools, and `register` / `docs/cross-project-sessions.md`
  remind hooked sessions to pass their hook-provided `session` and `key`.
  **Restart the broker after updating.**

### 0.60.4 (2026-12-28)

- Report missing or invalid worker executable resolution separately from
  unreadable managed policy across worker preflight, adapter launch, audit
  events, logs, and Slack ephemeral replies (`worker executable unavailable`),
  keeping local filesystem paths out of persistent audit and log records
  ([#442](https://github.com/nickmagruder/agent-bus/issues/442)).

### 0.60.3 (2026-12-28)

- **Shadow dispatcher Antigravity pool matching and `outside_work` reservations**
  ([#446](https://github.com/nickmagruder/agent-bus/issues/446)):
  `scoreRoutes` now matches Antigravity routes to their model's quota pool
  (`Gemini *` for Gemini models, `Claude and GPT *` for Claude/GPT models),
  falling back to checking all Antigravity pools only when the model is omitted,
  unknown, or ambiguous. Shadow route scoring also excludes `outside_work`
  items from active route reservations so `mark_outside` items do not reserve
  quota on their shadow-selected platform while non-outside open task
  reservations remain intact.

### 0.60.2 (2026-12-28)

- After a failed quota read, you can retry after one minute. A successful
  read still has a five-minute cooldown. `list_quota` tells you whether
  the read just failed or the broker skipped a retry and gives the next
  retry time ([#441](https://github.com/nickmagruder/agent-bus/issues/441)).

### 0.60.1 (2026-12-28)

- **The broker warns when the worker-only hook switch is in its own environment**
  (Part of [#173](https://github.com/nickmagruder/agent-bus/issues/173), P5-6).
  `startBroker` logs one `warn` line when `AGENT_BUS_WORKER_HOOK_SKIP` is set
  to any non-empty value, naming the variable but never its value. The hook,
  `childEnv()` and `resume-worker.ts` behave as before.

### 2026-12-27

- **Recorded attended Phase 5 live checks and Codex trial evidence**
  ([#312](https://github.com/nickmagruder/agent-bus/issues/312),
  [#316](https://github.com/nickmagruder/agent-bus/issues/316),
  [#326](https://github.com/nickmagruder/agent-bus/issues/326),
  [#200](https://github.com/nickmagruder/agent-bus/issues/200),
  [#275](https://github.com/nickmagruder/agent-bus/issues/275)). Docs only:
  copied `#177` decisions D-G through D-T into `docs/phase-5.md`, updated
  Phase 5 status in `docs/phase-5.md`, `docs/design.md`, and `README.md`, and
  recorded the 2026-12-27 attended live checks (typed review auto-approval,
  refuse cases, claim-timeout fallback, and `fyi` digest passed; Claude worker
  spawn for `#312` and `#326` failed closed with `managed policy unreadable`
  because `AGENT_BUS_CLAUDE_EXE` was unset on the host) alongside the
  2026-12-26 and 2026-12-27 Codex Desktop/CLI trial results from `#275`.

### 0.60.0 (2026-12-27)

- **Wired the shadow-mode dispatcher loop into the broker**
  ([#408](https://github.com/nickmagruder/agent-bus/issues/408) Part 2, step 4 of
  [#189](https://github.com/nickmagruder/agent-bus/issues/189)). Adds
  `AGENT_BUS_DISPATCH` (`off` default or `shadow`; live `on` and unknown values
  fail closed without echoing the raw value), `src/broker/dispatcher-wiring.ts`
  (`createShadowDispatcher`), and the 30-second `Dispatcher` loop in
  `src/broker/main.ts` (stopped cleanly on shutdown). Feeds `scoreRoutes` with
  live `Budget.snapshot()`, 30-day `TaskUsage` history medians, open item
  estimates, pool open-task counts, and recent sessions (excluding worker
  sessions); persists decisions in `work_items.last_decision_json` via
  `WorkQueue.recordDecision` (surviving restarts) alongside metadata-only
  `dispatcher.shadow_decision` audit events. Validates `dependsOn` at the
  boundary, isolates bad items, excludes worker sessions from tie-breaks, and
  never creates tasks, changes approvals, or starts workers.

### 0.59.0 (2026-12-27)

- **Wired Wave 3 edit-worker worktree manager, v24 locks and headless approval gate into `WorkerSupervisor`**
  (Part of [#179](https://github.com/nickmagruder/agent-bus/issues/179)). Adds
  optional `worktreeManager`, `worktreeLocks`, `workerApprovals` and
  `verifiedEditPlatforms` dependencies to `WorkerSupervisor`, `canSpawnEdit` /
  `spawnEdit` with fail-closed verification, `AGENT_BUS_WORKER_REPOS` allowlist,
  exclusive `worktree_locks` acquisition and `worktree.ts` isolation under
  `<dataDir>/worktrees/<project>/<taskId>`, `workspace_edit` permission routing
  through `classifyAcpApproval` (scoped to `worktreeRoot`) and
  `WorkerApprovalGate`, clean worktree cleanup with lock release, and dirty /
  hibernated worktree and lock preservation for local takeover.
  `AcpWorkerAdapter` requires `onPermission` for `workspace_edit` mode and
  continues to allow only a unique `allow_once` option. `WorkerRunStore.insert`
  records `worktree_path`. `VERIFIED_EDIT_PLATFORMS` stays empty and no SQLite
  migration or `read_only` behavior changes.

### 0.58.0 (2026-12-27)

- Schema 25 adds `work_items` and `work_item_tasks`. Back up the database before
  upgrading. Older brokers require the pre-upgrade backup.
- **Wired the dispatcher work queue into SQLite (schema v25) and MCP**
  ([#407](https://github.com/nickmagruder/agent-bus/issues/407), step 3 of
  [#189](https://github.com/nickmagruder/agent-bus/issues/189)). Adds
  `src/broker/work-queue-store.ts` (`SqliteWorkQueueStore`,
  `createWorkTaskGateway`, `createWorkQueue`) over the new `work_items` and
  `work_item_tasks` tables and registers `queue_work`, `update_work` and
  `list_work` in `src/broker/mcp.ts` (wired in `http.ts` and `main.ts`).
  `queue_work` and `update_work` require the live Orchestrator lock holder (with
  optional exact `epoch`), enforce `holdsSecret` checks and idempotent
  `request_id` deduplication, withdraw unclaimed tasks atomically on `release`
  (returning `task_claimed` if claimed first), and support handover across every
  state. `list_work` omits briefs for non-holders. Does not wire the
  dispatcher tick loop (#408) or change approvals, worker starts or
  `auto_approved`.

### 0.57.0 (2026-12-27)

- **Added pure `scoreRoutes` function for dispatcher route ranking**
  ([#406](https://github.com/nickmagruder/agent-bus/issues/406), step 2 of
  [#189](https://github.com/nickmagruder/agent-bus/issues/189)). Ranks candidate
  routes by lowest adjusted quota balance across all windows using
  `quotaReport`, history medians from `UsageGroup`, open item estimates, and
  recent burn-rate projections. Enforces 95% and 90% (`hard` tier) hard stops,
  queue limits, tried-route rules (with `read_only` retry fallback), unknown-cost
  conflict checks, and reset/recent-session/route-order tie-breaks, returning
  ranked routes, skip reasons, and earliest reset time. Not wired into live
  dispatch yet; existing approvals, worker starts and `auto_approved` are
  unchanged.

### 0.56.0 (2026-12-27)

- **Add standalone live-dispatch task planner and safety guard** (Part 1 of
  [#409](https://github.com/nickmagruder/agent-bus/issues/409),
  `docs/dispatcher.md`). Adds `src/broker/dispatch-live.ts` behind injected
  task-creator and item-store interfaces (no SQLite migration, broker wiring,
  or live-mode default change; `AGENT_BUS_DISPATCH` stays `off`): gates
  creation strictly to `mode: 'on'` under a snapshotted live Orchestrator
  lock, requires `state`, `lockEpoch` and `holdItem`, normalizes writer
  project limits fail-closed, skips items with an existing open task, hands
  own-platform winners back as `held` (`own_platform`, Q3), refuses secrets
  and invalid payloads fail-closed, freezes allowlisted payloads without
  `auto_approved` or worker starts, and returns sanitized errors when checks,
  creator or store fail. Part 2 collapses creation and linking into one
  SQLite transaction behind the #408 / `clankers#295` / #312 gate.

### 0.55.0 (2026-12-27)

- **Added standalone dispatcher claim-window and retry follow-up engine (Part 1 of [#410](https://github.com/nickmagruder/agent-bus/issues/410))**. `src/broker/dispatch-followup.ts` tracks active broker-online claim time (excluding offline and crash gaps), emits a one-time notice at 15 minutes, withdraws at 45 minutes only when another eligible route fits (otherwise holding the item with its task open for a late claim), resolves claim-vs-withdrawal races with an injected CAS primitive, resets the full window on give-back, retries failed `read_only` tasks at most once, holds failed `workspace_edit` tasks, and treats Nick's cancel as final `held`. Not yet wired into SQLite or the live broker.

### 0.54.0 (2026-12-27)

- Schema 24 adds `worktree_locks` and `worker_approvals`. Back up the database
  before upgrading. Older brokers require the pre-upgrade backup.
- **Added SQLite schema v24 for Wave 3 edit workers**
  ([#179](https://github.com/nickmagruder/agent-bus/issues/179)):
  `worktree_locks` (exclusive per-worktree lock separate from `leases`, so
  locks survive hibernation longer than 2 hours) and `worker_approvals`
  (dedicated headless approval records aligned with `docs/phase-5.md` and
  `src/broker/worker-approvals.ts`, no `held_ping_id`, DB-level `CHECK`
  invariants preventing approving `deny_only` rows or unattributed approvals),
  plus `Store` methods for atomic acquire/release/force-release/lookup,
  waiting/overdue/post/close (`WorkerApprovalStore`), and fail-closed startup
  recovery (`expired` / `broker_restart` with per-row audit events). Not wired
  into the broker yet.

### 0.53.0 (2026-12-27)

- **Added the fail-closed Wave 3 Spawn Edit Worker button and click validator**
  (part of [#179](https://github.com/nickmagruder/agent-bus/issues/179)). The
  approval DM Block Kit builder now supports the 4-button D2 row (**Approve**,
  **Spawn Read-Only**, **Spawn Edit Worker**, **Cancel**), gated on an explicit
  `useSpawnEdit` opt-in, the `AGENT_BUS_WORKER_REPOS` allowlist, a verified
  worker profile listed in `verifiedPlatforms` (`VERIFIED_EDIT_PLATFORMS` stays
  empty until Wave 3 verification lands), a non-review pool task, and an
  unexpired pending state. Unwired or unauthorized `agentbus_task_spawn_edit`
  clicks refuse cleanly and audit `worker.spawn_edit_refused` (or
  `inbound.dropped` for non-human clicks). No SQLite migration or unverified
  profile changes.

### 0.52.0 (2026-12-27)

- **Added verified Claude ACP tool maps, strict `worktreeRoot` bounds and a hard bypass-flag ban**
  (part of [#179](https://github.com/nickmagruder/agent-bus/issues/179)). `src/broker/approval-tier.ts`
  adds `ACP_EDIT_TOOLS`, `ACP_SHELL_TOOLS`, `ACP_OWN_APPROVABLE_TOOLS` and `classifyAcpApproval`
  from the `#178` `claude-agent-acp` payload captures (`Write`, `Edit`, `Bash`, `PowerShell` and
  `_meta.claudeCode`-verified `agent-bus` tools; `MultiEdit`, `NotebookEdit`, unverified CLIs and
  `_meta`-bearing non-bus tools stay `deny_only`). `isRepoEdit` and `classifyApproval` now accept
  an optional `worktreeRoot` that rejects paths outside it (including `..` segments, prefix tricks,
  links into the main checkout and too-wide roots) and also refuse a symlinked `repoRoot` resolving
  to a too-wide root when omitted. `src/broker/workers/spawn.ts` and `AcpWorkerAdapter` reject
  `--yolo`, `--dangerously-skip-permissions`, `--allow-all` and `--auto-approve` at runtime, backed
  by a test scanning `src/`. No SQLite migration or Slack handler changes yet.

### 0.51.0 (2026-12-27)

- **Added T14-safe Wave 3 worktree takeover inspection to `scripts/resume-worker.ts`**
  ([#179](https://github.com/nickmagruder/agent-bus/issues/179)): `--takeover <taskId>` (or automatic
  detection of a dirty worktree under `AGENT_BUS_DATA_DIR/worktrees/<project>/<taskId>`) validates
  the path fail-closed (no traversal, symlink/junction, or repo overlap), prints a redacted summary
  with branch, status, and safe manual commands, and never pushes or mutates git remotes.

### 0.50.0 (2026-12-27)

- **Added standalone Approve-with-fallbacks policy engine** (Part 1 of
  [#412](https://github.com/nickmagruder/agent-bus/issues/412)):
  `src/broker/dispatch-fallback-approval.ts` validates and stores SHA-256
  brief-bound fallback approval grants (exact project slug, 1–4 unique
  `(platform, model?, effort?)` routes, 8-hour TTL cap, single claim and
  single retry, and `allowWorkerStart: false` enforced on every path). Any
  brief or project edit revokes the grant immediately; unlisted routes and
  `start_worker` intents are refused fail-closed. Includes
  `formatFallbackRoutesSummary` for sanitized, bounded Slack DM previews
  (512-char cap covering four max-length routes without dropping overflow
  counts). No SQLite migration or Slack button wiring yet (ships in Part 2).

### 0.49.0 (2026-12-27)

- Added the standalone worktree manager for Wave 3 edit workers (Part of [#179](https://github.com/nickmagruder/agent-bus/issues/179)): `src/broker/workers/worktree.ts` creates, inspects and removes worktrees only under `<dataDir>/worktrees/<project>/<taskId>`. `git` runs with `childEnv()`, `dataDir` is checked against the repo before any directory is made, and a redirected `node_modules` link is refused or kept as dirty. No migration or wiring yet.

### 0.48.0 (2026-12-27)

- **Add standalone closed-PR task withdrawal guard** (Part 1 of
  [#411](https://github.com/nickmagruder/agent-bus/issues/411),
  `docs/dispatcher.md`). Adds `src/broker/dispatch-pr-guard.ts` behind injected
  PR-reader, task/item-action and notice-store interfaces (no SQLite migration
  or broker wiring yet): withdraws unclaimed dispatcher tasks and holds their
  work items on merged/closed PRs (`pr_merged` / `pr_closed`), sends one
  idempotent notice per `(taskId, prState)` for claimed tasks, leaves open and
  unreadable PRs untouched, and refuses non-dispatcher or foreign-session tasks.

### 0.47.0 (2026-12-27)

- Added the standalone shadow-mode dispatcher loop in `src/broker/dispatcher.ts`
  (Part 1 of [#408](https://github.com/nickmagruder/agent-bus/issues/408)):
  `parseDispatchMode` (`off` default or `shadow`, failing closed to `off` on
  invalid values without logging the raw value), injected `WorkQueueReader`,
  `RouteScorer` and `ShadowDecisionStore` interfaces with
  `InMemoryShadowDecisionStore`, a 30-second non-overlapping tick loop,
  per-item error isolation with `internal_error` escalation after three
  consecutive failures, and no task-creation, approval or worker-spawn
  capability. Not wired into the broker or SQLite yet.

### 0.46.1 (2026-12-27)

- Add standalone headless worker approval gate (`src/broker/worker-approvals.ts`)
  for Phase 5 Wave 3 edit workers (part of
  [#179](https://github.com/nickmagruder/agent-bus/issues/179)): DI store/Slack
  interfaces, immediate Approve/Deny (`allow_once`) DMs with 10 min fail-closed
  deadline, `deny_only` auto-deny + `#agents` notice, owner-only click checks,
  and T14-safe `formatWorkerTakeoverNotice`.

### 0.46.0 (2026-12-27)

- Schema 23 adds the Orchestrator lock. Back up the database before upgrading.
  Older brokers require the pre-upgrade backup.
- Added the broker Orchestrator lock ([#405](https://github.com/nickmagruder/agent-bus/issues/405)).
  `list_agents` shows its holder. See [lock operation](docs/dispatcher.md#orchestrator-lock).

### 0.45.15 (2026-12-27)

- Added the standalone dispatcher work-queue core (`src/broker/work-queue.ts`,
  part 1 of [#407](https://github.com/nickmagruder/agent-bus/issues/407)):
  `WorkQueue`, `InMemoryWorkQueueStore`, idempotent `queueWork`, state-machine
  and dependency/cycle validation in `updateWork`, brief redaction for
  non-lock-holders in `listWork`, secret refusal, and lock-epoch handover. No
  SQLite migration or MCP wiring yet.

### 0.45.14 (2026-12-27)

- **Copilot CLI sessions with hooks now work like Claude Code's and Codex's**
  ([#173](https://github.com/nickmagruder/agent-bus/issues/173)). A session
  whose hooks run with `--surface cli` gets its bus ID, key and repo lease at
  startup, is handed my Slack replies when it stops, releases its leases when
  it ends, and can be sent a task by name (`to_session`) once it has used its
  bus ID. Copilot Desktop is unchanged: tasks reach it through its project's
  pool, and a Copilot hook without `--surface cli` gets no key, lease or
  replies. Neither can use remote approvals. "Connect the apps" has the setup.
  Tested against the broker only, not yet with a live Copilot CLI session.
  **Restart the broker after updating.**

### 0.45.13 (2026-12-27)

- **Skipped stale or uncallable task notices on Stop hooks and reduced transient `ECONNRESET` failures**
  ([#286](https://github.com/nickmagruder/agent-bus/issues/286)). `TaskInbox.take(..., { stopSafe: true })`
  now skips all task notices when a session has no active key (`key_hash` is null, so it cannot call
  `list_tasks`) and skips terminal notices (`completed`, `failed`, `rejected`, `canceled`) older than
  2 hours (`AGENT_CARDS.seenWithinMs`); skipped rows stay undelivered so `check_inbox` can still return
  them. `src/cli/mcp-bridge.ts` now retries transient `ECONNRESET`/`UND_ERR_SOCKET` errors up to 2
  times with short jittered backoff only for idempotent requests (`initialize`, `tools/list`,
  `list_agents`, `list_quota`, `list_task_usage`, `list_tasks` — never `check_inbox` or mutating
  tools), and `src/broker/http.ts` raises `keepAliveTimeout` to 65 s and `headersTimeout` to 66 s to
  avoid Node's 5 s keep-alive close race. **Restart the broker after updating.**

### 0.45.12 (2026-12-26)

- Added a [Windows Codex protocol preflight](docs/spikes/codex-app-server.md)
  for #241. Native launches remain blocked pending proof of bridge isolation.

### 0.45.11 (2026-12-26)

- **Avoided a duplicate GitHub PR read in `ReviewPoster.material` and treated
  future-dated quota readings as stale**
  ([#402](https://github.com/nickmagruder/agent-bus/issues/402)). With
  `AGENT_BUS_PR_AUTHOR_APP` set, `ReviewPoster` now reads the PR head once
  instead of twice in parallel when checking state/SHA and who opened the PR.
  Quota readings whose `observedAt` is in the future (for instance after the
  system clock is set back) are now marked stale, so `list_quota` without
  `refresh: true` refreshes them instead of treating them as fresh. **Restart
  the broker after updating.**

### 0.45.10 (2026-12-26)

- **Fixed a flaky restart race in `tests/broker/review-wiring.test.ts`**
  ([#400](https://github.com/nickmagruder/agent-bus/issues/400)). The `#321`
  restart test now waits for the second review task to advance to `copilot`
  before stopping the broker, instead of stopping as soon as one task
  completed while the other was still on `antigravity`. Tests only; the broker
  is unchanged.

### 0.45.9 (2026-12-26)

- **An earlier Codex run of the same command no longer clears a later approval alert**
  ([#398](https://github.com/nickmagruder/agent-bus/issues/398)). When a
  session-wide event (`Stop`, a new prompt or an agent-bus call) cancelled an
  earlier alert while its command was still running, that command finishing
  could clear the alert for a later request of the same command. Alerts
  cancelled or cleared without a matching tool completion now stay counted as
  siblings for the stale window, so an ambiguous completion leaves the later
  alert open. **Restart the broker after updating.**

### 0.45.8 (2026-12-26)

- **A Codex approval alert clears when the approved shell command finishes**
  (part of [#262](https://github.com/nickmagruder/agent-bus/issues/262)).
  Codex sends the command with extra approval fields when it asks, and the
  command alone when it finishes, so the two never matched and the alert
  waited for the end of the turn. For Codex shell calls the hook now compares
  only the command. A different command that finishes first still leaves the
  alert alone. The alert clears when Codex reports the command finished, not
  when it is approved, so an approved command that runs past the 60-second
  grace period can still send one. A completion with no call ID no longer
  closes a Codex approval that is waiting for an answer from Slack.
  **Restart the broker after updating.**

### 0.45.7 (2026-12-26)

- **No headless review starts when it could never count**
  (part of [#337](https://github.com/nickmagruder/agent-bus/issues/337)). With
  `AGENT_BUS_PR_AUTHOR_APP` set, the broker checked whether its own app's review
  would count only just before posting it, after a worker had spent quota
  writing it. It now also checks before starting the worker. If the review
  wouldn't count, it records why and gives the review to the next platform.
  **Restart the broker after updating.**

### 0.45.6 (2026-12-26)

- **`list_quota` no longer gives a wrong reason for not refreshing**
  ([#391](https://github.com/nickmagruder/agent-bus/issues/391)). A platform
  read again while a slower one was still being read was named in
  `notRefreshed` beside its new figures; it now counts as refreshed. After the
  computer's clock is set back, a requested refresh (`refresh: true`) no
  longer waits for the clock to catch up with the last read. **Restart the broker after updating.**

### 0.45.5 (2026-12-26)

- **A worker's refused call no longer counts as activity**
  ([#389](https://github.com/nickmagruder/agent-bus/issues/389)). An
  `update_task` or `send_message` refused because the worker can't see the
  task, or because of its text (such as a secret in it), used to update when
  the worker was last seen, so a worker that only made refused calls looked
  busy. The refusals and their audit entries are unchanged, and any other
  session's refused call still counts. **Restart the broker after updating.**

### 0.45.4 (2026-12-26)

- **`list_quota` says when a refresh got no new reading**
  (part of [#286](https://github.com/nickmagruder/agent-bus/issues/286)). A
  failed read used to look like a fresh one until the figures were 2 hours old.
  Each platform that wasn't refreshed is now named above the figures and in
  `notRefreshed`, with the reason (the read failed, it was read under 5 minutes
  ago, or the broker can't read it) and when its figures were read. How often
  the broker reads quota is unchanged. **Restart the broker after updating.**

### 0.45.3 (2026-12-26)

- **The MCP-over-HTTP tests share one setup**
  ([#286](https://github.com/nickmagruder/agent-bus/issues/286)):
  `tests/broker/mcp-harness.ts` starts the endpoint and connects a client, in
  place of a copy in each of 14 test files. Tests only; the broker is unchanged.

### 0.45.2 (2026-12-26)

- **agent-bus no longer posts a review that can't count**
  ([#337](https://github.com/nickmagruder/agent-bus/issues/337)). With
  `AGENT_BUS_PR_AUTHOR_APP` set, the broker asks GitHub which app it is before
  it posts a worker's review. It posts nothing on a pull request that same app
  opened, when its app isn't in `AGENT_BUS_REVIEW_AUTHORS`, or when GitHub
  can't say which app it is. Before, such a review was posted and then refused.
  Without the setting nothing changes. **Restart the broker after updating.**

### 0.45.1 (2026-12-26)

- **A button click no longer points to a newer message that doesn't exist**
  ([#382](https://github.com/nickmagruder/agent-bus/issues/382)). When
  agent-bus has no record of a task's newest approval or flag DM (Slack took it
  but saving that failed, or it was never sent), the click is still refused, and
  the reply now says what to do instead: have the agent that created the task
  cancel it and create it again, or, for a flag, use **Cancel** on the approval
  DM. A click on a task that is already closed or claimed says so.
- **A re-routed task's messages stay hidden from the session it left**, also
  when that session's Stop hook had taken one and puts it back after the
  re-route. **Restart the broker after updating.**

### 2026-12-26

- Docs only: recorded live `claude-agent-acp` `0.117.0` / Claude Code `2.1.337`
  Wave 3 ACP permission payload and Windows sandbox results (S3.1) in
  `docs/phase-5.md` (part of [#178](https://github.com/nickmagruder/agent-bus/issues/178)):
  exact tool names and unclipped `rawInput` shapes (`_meta` omitted on non-MCP
  built-ins, required on `mcp__agent-bus__*`), `classifyApproval()` extraction
  rules, permission-mode bypasses (`acceptEdits`/`auto`; `dontAsk` unavailable
  in ACP), `--restricted` removing shells and blocking outside-`cwd` writes,
  and the Windows sandbox being feature-gated off on this host.
- Docs only: recorded live `agy acp` 1.6.4 Wave 2 spike results (S2.1/S2.2) in
  `docs/phase-5.md` (part of [#174](https://github.com/nickmagruder/agent-bus/issues/174),
  refs [#228](https://github.com/nickmagruder/agent-bus/issues/228)): lifecycle,
  cancel, `session/load`, stripped-env auth, and Windows teardown passed; four
  lockdown blockers recorded for `#228` (`mcpServers[].env` persisted to
  conversation SQLite, `write_file`/`edit_file` bypassing
  `session/request_permission` without `(*)` deny globs, missing trusted MCP
  `_meta`, and workspace `.agents/` loading under empty `--gemini-dir`).
- Docs only: `docs/dispatcher.md` is the design for a dispatcher that queues the
  Orchestrator's work, picks a platform by quota and follows up unclaimed tasks
  ([#189](https://github.com/nickmagruder/agent-bus/issues/189)). Nothing is built,
  and every task it creates will need my approval.
- Docs only: recorded live `agy` CLI 1.6.4 `Stop` and subagent hook payload
  observations in `docs/phase-5.md` and `docs/spikes/cli-orchestration.md`
  (part of [#191](https://github.com/nickmagruder/agent-bus/issues/191));
  confirmed the existing Antigravity AG6/AG8 hook dialect needs no changes.
- Docs only: the descriptions of what a `Stop` hook may block for now all name
  my Slack replies, the fixed task notices and the expired-question notices
  ([#169](https://github.com/nickmagruder/agent-bus/issues/169)).
- Docs only: `docs/claude-approval-signal-research.md` looks at how agent-bus
  could learn of an in-app Claude Code approval before the command finishes
  ([#281](https://github.com/nickmagruder/agent-bus/issues/281)). No settings
  hook reports it. A mod's `tool.run` event does, but wasn't tested.
- Docs: recorded the 2026-12-24 Codex CLI and 2026-12-25 Codex Desktop trials
  in [docs/phase-5.md](docs/phase-5.md#later-trials-2026-12-24-and-2026-12-25)
  ([#275](https://github.com/nickmagruder/agent-bus/issues/275)), and brought the Copilot review instructions and the
  Antigravity plan's Task 1 checkboxes up to date
  ([#169](https://github.com/nickmagruder/agent-bus/issues/169)).
- Docs only: the settings table lists `AGENT_BUS_REVIEW_REPOS`, and
  [docs/phase-5.md](docs/phase-5.md#typed-review-auto-approval-200) and
  `docs/design.md` describe when a typed review skips my approval and how it
  falls back (part of [#316](https://github.com/nickmagruder/agent-bus/issues/316)).
  The live check is still to do.

### 0.45.0 (2026-12-25)

- **A task for a platform that is nearly out of quota comes with a warning**
  ([#202](https://github.com/nickmagruder/agent-bus/issues/202)). When the
  target platform's last known headroom is 5% or less (95% used),
  `create_task`, `create_tasks` and my approval DM say the task may wait until
  the quota resets. It only warns: the task is created and can be approved as
  usual. **Restart the broker after updating.**

### 0.44.1 (2026-12-25)

- CI and review tooling: re-synced the change guards from
  [clankers](https://github.com/nickmagruder/clankers/tree/main/templates/change-guards).
  They now also fail on `oxlint-disable` comments, and compare with the default
  branch, which CI names in `GUARDS_BASE`, instead of a fixed `main`. The
  vendored `code-review` skill is re-synced too.

### 0.44.0 (2026-12-25)

- **The DM about a task nobody claimed can re-route it**
  ([#202](https://github.com/nickmagruder/agent-bus/issues/202)). Next to
  Cancel there is a button for each other platform the task could go to. The
  task moves to that platform's pool in the same project, keeping its ID and
  thread, and **waits for my approval again** on a new DM. A task sent to one
  session can also be opened to its own platform's pool.
- **An approved task can be canceled until someone claims it.** Its approval DM
  keeps a Cancel, which asks first, so there's no 24-hour wait for the flag.
- **Buttons work only on a task's newest approval or flag DM.** An older one
  answers that it is out of date and changes nothing.
- **Tasks flagged as unclaimed no longer count toward the limit of 3 open tasks
  per target**, so old ones don't block new ones. They count again once claimed.
- [docs/design.md](docs/design.md) says tasks reach only live sessions for now.

### 0.43.0 (2026-12-25)

- **`list_agents` with a project also finds sessions that take tasks from every
  project** ([#301](https://github.com/nickmagruder/agent-bus/issues/301),
  part 2). Each card gains `scope` and `workingIn`, the projects of the open
  tasks that session holds.
- **The "no live session" warnings count those sessions**, except one that
  created a task further up the chain, which would be refused the claim.
- **`claim_lease` and `release_lease` without `repo` follow the task** for a
  session with scope `all`: they mean the project of its one open task. With
  none or several they are refused (`which_repo`) and ask for `repo`, so name
  the repo when you release after closing the task. Other sessions keep their
  own project as the default. What a session is told when it gets a lease now
  always names the repo to release.
- **A session's Slack posts carry the project of its one open task**, for
  example "Codex · agent-bus". They stay in the session's own thread.
- Fixed: a cancelled wait could delete a task offer from the session's own
  project instead of putting it back, so it wasn't offered again
  ([#376](https://github.com/nickmagruder/agent-bus/issues/376)). Turning the
  scope off now drops only the waiting offers from other projects.

### 2026-12-25

- Docs only: `docs/phase-4.md` finding 3 now records the live check of Codex's
  `Interrupt` hook ([#369](https://github.com/nickmagruder/agent-bus/issues/369)).
  It cancels an approval that is still waiting in Slack.

### 0.42.0 (2026-12-24)

- **A session can take pool tasks from every project**
  ([#301](https://github.com/nickmagruder/agent-bus/issues/301), part 1).
  `register` takes `scope: "all"`: the session then sees, is offered and claims
  its platform's approved pool tasks in every project. `"project"` turns it off
  and drops the offers still waiting; tasks it already holds stay its own. The
  scope shows in the session's start post, and a change posts a line in its
  thread. Both are audited. Workers can't set it.
- **`claim_task` refuses a sub-task of work the session handed out itself**
  (`task_loop`). Another session on the platform can still take it.
- **`list_tasks` puts open tasks before closed ones**, so old finished work
  can't push an open task off the list of 50.
- The database moves to schema 22 at the first start. Going back to an older
  broker means restoring a backup.

### 2026-12-24

- Docs only: `docs/cross-project-sessions.md`, a design for one session that claims
  pool tasks from every project ([#301](https://github.com/nickmagruder/agent-bus/issues/301)).
  Nothing is built yet.

### 0.41.1 (2026-12-24)

- **Four causes of false failures in the live worker checks are fixed**
  ([#237](https://github.com/nickmagruder/agent-bus/issues/237)). The teardown
  rows count only the run's own processes and give a `git.exe` that is still
  finishing 5 seconds. The process list is read as UTF-8, with retries: a curly
  quote in any program's command line used to break it. The allow-rule row uses
  `npm test`, a command Haiku doesn't take for a trick. A row that couldn't
  check something now shows as skipped with "inconclusive" and the reason, never
  as passed. Tests only: nothing changes in the broker.

### 0.41.0 (2026-12-24)

- **A local web dashboard for quota**
  ([#272](https://github.com/nickmagruder/agent-bus/issues/272)).
  `GET /dashboard` shows `list_quota`'s figures in a page that refreshes
  itself, and `GET /api/quota` returns them as JSON. Both are read-only, on
  `127.0.0.1` only, and are the only paths that need no token, since a browser
  can't send one; `Host` and `Origin` are still checked. **Restart the broker
  after updating.**

### 0.40.0 (2026-12-24)

- **An app that opens pull requests can't review them**
  ([#337](https://github.com/nickmagruder/agent-bus/issues/337), part of
  [clankers#247](https://github.com/nickmagruder/clankers/issues/247)). Set
  the new, optional `AGENT_BUS_PR_AUTHOR_APP` to the login of the GitHub App that
  opens agents' pull requests. When agent-bus posts or looks up a review, one by
  that app then never completes a review task, nor does any app's review of a
  pull request it opened itself. An attended reviewer, whose report agent-bus
  takes without looking up the review, is only told not to post as that app.
  When GitHub doesn't say who opened the pull request, no review counts. The
  broker reads the opener from GitHub on each check. Without the setting nothing
  changes. **Restart the broker after updating.**

### 0.39.3 (2026-12-24)

- **Approval DMs no longer mislead after a turn is stopped or ends**
  ([#369](https://github.com/nickmagruder/agent-bus/issues/369)). Only a
  finished tool call that matches the prompt edits the DM to "Answered in the
  app"; any other sign the session moved on says "No longer waiting: the
  session moved on". If the app drops its hook, the buttons go within about
  25 s instead of staying until the deadline; if that happens before the DM is
  sent, it comes without buttons and says the app stopped waiting. Codex's `Interrupt` hook, new in the setup steps, is meant to clear
  the DM as soon as I stop the turn; that isn't checked live yet. Which prompts
  can be approved is unchanged. **Restart the broker after updating.**

### 0.39.2 (2026-12-23)

- The Markdown linter now installs a patched KaTeX, clearing a low-severity
  advisory ([#264](https://github.com/nickmagruder/agent-bus/issues/264)).
  `micromark-extension-math` still asks for the older 0.16, so
  `package.json` overrides it; drop the override once it allows 0.18.2 or
  later. Development only: the broker never loads KaTeX.

### 0.39.1 (2026-12-23)

- **`list_task_usage` answers faster**
  ([#365](https://github.com/nickmagruder/agent-bus/issues/365)). Finding which
  other sessions were active now reads each event once per summary, not once for
  every attempt near it, and no longer slows down as idle sessions add up. The
  rules and results are unchanged. **Restart the broker after updating.**

### 0.39.0 (2026-12-23)

- **The broker records how many tokens each session has used**
  ([#360](https://github.com/nickmagruder/agent-bus/issues/360), part of
  [#273](https://github.com/nickmagruder/agent-bus/issues/273)). Claude Code and
  Codex hooks count them from the session's local transcript when it starts and
  at each turn's end, and send only the counts, model and effort. Reading holds a
  hook up for at most about 500 ms. A count that can't be trusted is left out,
  never sent as 0, and a task next to an uncounted turn shows as unknown.
- **`list_task_usage` shows tokens per task:** what the session used between its
  last count before the attempt and its first one after, so a resumed session's
  older tokens don't count. It is `shared` when the session held another task
  between the two. Groups show medians, and an `estimate` can now be in `tokens`.

**Restart the broker as soon as you update:** the hooks use the new code
straight away, and an older broker refuses the new hook field.

### 0.38.0 (2026-12-23)

- **New tool `list_task_usage`: what recent tasks used**
  ([#359](https://github.com/nickmagruder/agent-bus/issues/359), part of
  [#273](https://github.com/nickmagruder/agent-bus/issues/273)). Any session
  sees totals grouped by platform, model, effort, work type and tier: outcomes,
  retries, median minutes and, per quota window, how many attempts were
  observed, shared or unknown. A median needs 3 observed attempts. Single
  attempts, the newest 20, appear only on tasks the session can already see,
  and never show a title, brief or result. Groups cover the newest 200 attempts.
- Finding which sessions were mid-turn when a task began now looks up each
  session's last activity instead of reading 6 hours of events, so the summary
  no longer takes seconds on a busy log. It still slows down as registered
  sessions add up. The rules are unchanged.
  **Restart the broker after updating.**

### 0.37.0 (2026-12-23)

- **The broker can work out what each task attempt used**
  ([#358](https://github.com/nickmagruder/agent-bus/issues/358), part of
  [#273](https://github.com/nickmagruder/agent-bus/issues/273)): it compares the
  quota readings either side of the attempt, for each window. The result is
  _observed_ when nothing else was seen using the platform, _shared_ (everyone's
  total, never split) when something was, or _unknown_ with a reason, never a
  guess or a 0. A Codex, Copilot or Antigravity task now also triggers a quota
  reading when it is claimed and when it is closed or released, at most once a
  minute per platform. Claude Code has no source to read, so `report_usage` and
  `claim_task` ask its agents to report just before claiming and just after
  closing. No tool shows the results yet. **Restart the broker after updating.**

### 2026-12-23

- Docs only: results of the Codex live check of remote approvals ([#167](https://github.com/nickmagruder/agent-bus/issues/167))
  in `docs/phase-4.md`. The Slack answers work, but Codex shows no in-app
  prompt while the hook waits, so `codex` stays out of
  `AGENT_BUS_REMOTE_APPROVALS`.
- Docs only: `docs/task-usage.md`, a design for recording what each task used
  ([#273](https://github.com/nickmagruder/agent-bus/issues/273)). Approved; nothing is built yet.

### 0.36.0 (2026-12-23)

- **The broker records each attempt at a task** ([#357](https://github.com/nickmagruder/agent-bus/issues/357), part of
  [#273](https://github.com/nickmagruder/agent-bus/issues/273)): every claim adds a `task_attempts` row with its session,
  platform and start, closed as completed, failed, canceled or released when
  the holder lets go. A second claim of the same task is a second attempt.
  `create_task` and `create_tasks` take an optional `work_type`, `tier`,
  `issue` (`owner/repo#12`) and `estimate` (a percentage of one quota window);
  a typed review is always `pr-review` with its PR as the issue. `list_tasks`
  shows them, labelled untrusted; approval never depends on them.
  `claim_task` takes the claimer's own `model` and `effort`, and a spawned
  worker's come from its run and its app. What isn't known stays unknown, and
  no tool reads the attempts yet. Migration v21 gives tasks already in
  progress an open attempt. **Restart the broker after updating.**

### 0.35.1 (2026-12-23)

- **Approval DMs no longer claim more than the broker knows** ([#181](https://github.com/nickmagruder/agent-bus/issues/181)): after Approve or Deny, the DM now says "Approve sent to the app; if you already answered there, that answer wins" (or "Deny sent…") instead of "Approved from Slack" or "Denied from Slack". The audit log records `approval.answer_sent` with the answer, where it recorded `approval.approved` or `approval.denied`; older entries keep their names. What the buttons do and what the app is told are unchanged.

### 0.35.0 (2026-12-23)

- **`list_quota` returns the finished quota report** (part of [#271](https://github.com/nickmagruder/agent-bus/issues/271)): one row per window, with quota left, time left, the balance between them and its color, a flag under 20% left, the time to the reset, and when the quota runs out at the current rate. It comes as `rows` and as `table`, Markdown an agent can paste as it is. Weekly and monthly windows come first, and every platform and both Antigravity pools are always listed. What the readings don't support shows as unknown. The existing fields are unchanged; the text answer now starts with the table. Migration v20 adds `platform_budget_history`, which holds up to a day of each window's readings since its last reset, for the estimate. **Restart the broker after updating.**

### 0.34.6 (2026-12-23)

- **A session can lease the repo it works in, not only the one it opened in**
  (part of [#279](https://github.com/nickmagruder/agent-bus/issues/279)):
  `claim_lease` now takes any project listed in `AGENT_BUS_LEASE_REPOS` as
  `repo`, where it refused all but the session's own. The session key is
  still required, a lease another session holds stays theirs, and only I
  break leases. Naming a project gives its lease and nothing else: tasks,
  the Slack thread and approvals still go by the session's own project. When
  a session that ended comes back, its next prompt re-claims its own project
  as before, and tells it once to claim any other repo again. **Restart the
  broker after updating.**

### 0.34.5 (2026-12-22)

- **Quota readings are refreshed when a turn ends** (part of [#271](https://github.com/nickmagruder/agent-bus/issues/271)): when a Codex, Copilot or Antigravity session's `Stop` arrives, the broker reads that platform's quota again, at most once a minute per platform. A turn that ends inside that minute, or during a read, gets one read when the minute is up. The desktop Copilot app and broker-run workers send no `Stop`, so they still wait for the 30-minute read. The read starts after the hook has its answer, so a slow or failed one never holds up the agent. An answer with no quota windows now counts as a failed read, so it no longer deletes the last good reading. Claude Code still reports its own: `report_usage` now also asks for a report at the end of a turn if the last one is over 5 minutes old. **Restart the broker after updating.**

### 0.34.4 (2026-12-22)

- **A closed question or approval loses its buttons even if it closed while the DM was being posted** ([#155](https://github.com/nickmagruder/agent-bus/issues/155)): the fix already shipped with [#262](https://github.com/nickmagruder/agent-bus/issues/262), which queues an edit when a post was rewritten in flight. This adds tests for a change to the buttons alone and for no change. No behavior change and no restart needed.

### 0.34.3 (2026-12-22)

- Tests only: the task delivery and reply tests share one query for a
  session's waiting task-inbox rows (#130).

### 0.34.2 (2026-12-22)

- **Fewer test timeouts on a busy PC** ([#348](https://github.com/nickmagruder/agent-bus/issues/348)): the tests in `claude-profile` and `review-wiring` that start several processes or a whole broker now have longer limits: 30 s in `claude-profile` and 20 s in `review-wiring`, where the default is 5 s. No product code changed.

### 0.34.1 (2026-12-22)

- **Clearer health check after an update**: `install-task.ps1 -Update` prints the
  PowerShell command that checks the broker. Its old message, and the README,
  read as if `/health` were a Slack command.

### 0.34.0 (2026-12-22)

- **One command updates a running broker** ([#308](https://github.com/nickmagruder/agent-bus/issues/308)): `install-task.ps1 -Update` stops the broker, backs up the database, moves to the newest commit, installs the lockfile's packages, checks them and starts the broker again. The first failure stops it and says what state the broker is in. It keeps the last three backups it made. A checkout older than this version doesn't have the switch yet, so make that one update by hand. See [Updating a running broker](#updating-a-running-broker).

### 2026-12-22

- **Docs: how to update a running broker** (part of [#308](https://github.com/nickmagruder/agent-bus/issues/308)): the README now covers backing up and restoring the database around a pull. See [Updating a running broker](#updating-a-running-broker).
- Docs-only PRs no longer bump the version; their changelog entries go under a
  date with no version number
  ([#339](https://github.com/nickmagruder/agent-bus/issues/339)).

### 0.33.1 (2026-12-22)

- **A subagent's compaction no longer replaces its parent's key** ([#309](https://github.com/nickmagruder/agent-bus/issues/309)): Claude Code fires `SessionStart` for it with the parent's session ID, so the broker gave the new key to the subagent and refused the parent's. The broker now gives such a start no key and no lease claim, and leaves the parent's held approval DMs and offered replies alone. Compacting the main conversation still issues a new key. **Restart the broker after updating.**

### 0.33.0 (2026-12-22)

- **A session left idle on a question to me sends a DM** ([#341](https://github.com/nickmagruder/agent-bus/issues/341)): when a turn ends on a question and nothing happens for 5 minutes, the broker DMs me what the session waits for, even if the agent never messaged me. It repeats every 30 minutes outside quiet hours (22:00 to 07:00) until I answer, snooze or stop it, or the session moves on. See [Idle alerts](#idle-alerts).
- The `Stop` hook now keeps the end of a long final message as well as its start, and hooks fired inside a subagent say so (`subagent`). **Restart the broker after updating:** an older one refuses hooks with that field, so subagents' hooks do nothing until then.
- Migration v19 adds `idle_alerts`.

### 0.32.2 (2026-12-22)

- **A review that a result only cites is no longer taken for the one that completed it** ([#333](https://github.com/nickmagruder/agent-bus/issues/333)): when a worker does a review you approved by hand, its result is its text. A review cited there can now still complete its own task, and `update_task` accepts that text as the end of the worker's turn does. Other reviewers whose result is refused for a cited review are told to remove the link. One review still completes only one task.

### 0.32.1 (2026-12-22)

- **An ended worker's key can't stay valid** ([#329](https://github.com/nickmagruder/agent-bus/issues/329)): a run's end (its state, key, unfinished inputs and task) is now saved all together or not at all, for running and hibernated workers. If the store refuses any part, the key is revoked on its own and the process is closed at once, and the next tick ends the run, also after a restart. Until then, a running worker's run keeps its slot. The notice that a worker couldn't resume is part of the end too, so it is sent whole or tried again, unless the broker restarts first: the task then fails with the restart's message.

### 0.32.0 (2026-12-22)

- **Only named authors' reviews complete a review task** ([#321](https://github.com/nickmagruder/agent-bus/issues/321), part of [#200](https://github.com/nickmagruder/agent-bus/issues/200)): the `<!-- ai-review -->` marker is public, so on a public repo anyone could post one. A marked review now counts only when its author is in the new `AGENT_BUS_REVIEW_AUTHORS` setting. A stranger's neither completes a task nor stops a worker's review from being posted. **Set it before turning on review auto-approval:** unset, nobody is trusted, and the broker warns at startup if review repos are set.
- **One review completes one task:** a second open task for the same PR and commit needs its own review, also after a restart. A review agent-bus posts ends with a hidden line naming its task, and a completed task's result names its review. `update_task` refuses a result whose review already completed another task, or that names another review nobody took. Reviewers are asked to end their review with that line too.
- **A GitHub error no longer fails the last try at once:** when GitHub can't be asked about a late review and no reviewer is left, the task waits for the next tick, for at most one more claim window (2 minutes).
- **More than 300 reviews on a PR** no longer hide the newest ones: up to 999 are read, and 1,000 or more is an error instead of "no review".

### 0.31.0 (2026-12-21)

- **agent-bus posts its review workers' reviews** ([#326](https://github.com/nickmagruder/agent-bus/issues/326), part of [#200](https://github.com/nickmagruder/agent-bus/issues/200)): a worker returns its review as text, and the broker posts it as one marked `COMMENT` review through your own GitHub App, naming the platform and model that wrote it. The repo, PR and commit come only from the stored task. A moved head, a closed PR, or a review that is empty or holds something like a secret is not posted, and one already on GitHub is never posted again.
- **The worker gets the PR in its prompt:** title, description, diff and linked issues, marked as untrusted. A PR over 200,000 characters goes to the next reviewer instead of being cut.
- **Longer reviews:** that one result may be 20,000 characters; the task keeps only the review's link.
- **New settings:** `AGENT_BUS_GITHUB_APP_ID` and `AGENT_BUS_GITHUB_APP_PRIVATE_KEY`, both or neither ([setup](#optional-a-github-app-that-posts-worker-reviews)). Without them no review worker starts. Review auto-approval stays off.
- The secret check also catches new-format GitHub App tokens and base64 private keys.

### 0.30.23 (2026-12-21)

- **Typed reviewers return only the review URL and finding counts** ([#322](https://github.com/nickmagruder/agent-bus/issues/322), part of [clankers#239](https://github.com/nickmagruder/clankers/issues/239)): the broker-built review brief asks for the URL and the counts of blocking and non-blocking findings, or the blocker, instead of a repeat of the posted review. A review that could not be posted still reports what blocked it and any findings not saved elsewhere.
- **`code-review` skill re-synced** from clankers `pr-review`, which adds its "Final message" section.

### 0.30.22 (2026-12-21)

- **An ended worker's questions close with it** ([#306](https://github.com/nickmagruder/agent-bus/issues/306), part of [#177](https://github.com/nickmagruder/agent-bus/issues/177)): when a read-only worker's run completes, fails or is canceled, a broker restart included, its open questions close in the same transaction. Their DMs lose the buttons and say the worker has ended, no reminder follows, and a late click is told the question is closed. A hibernated worker's questions stay open.
- **Answers the worker never used:** if Nick had answered but the worker ended before it finished a turn with the answer, the question's DM says so, and a failed worker's notice names the question (never the answer, since the task's creator sees the notice too).
- **Replies to an ended worker:** a reply under any of its posts is no longer accepted silently. Nick gets a "Not delivered" reply saying where to write instead: the task's thread, or its creator's once the task is closed.
- Migration v18 adds `questions.close_reason`.

### 0.30.21 (2026-12-21)

- **Workers can use their own agent-bus tools** ([#325](https://github.com/nickmagruder/agent-bus/issues/325), part of [#177](https://github.com/nickmagruder/agent-bus/issues/177)): a read-only worker's permission request is now allowed, one call at a time, for `ask_human`, `wait_for_reply`, `notify_human`, `check_inbox` and `update_task` on its own `agent-bus` server. Before, every request was refused, so a real worker could never ask Nick a question. The tool is matched exactly on the name, server and server source that Claude Code sets, never on the title; file writes, shell commands, other servers and other agent-bus tools are still refused. The brief now starts by saying that `session` and `key` are filled in, without giving either, and the bridge hides the worker's own session ID in broker replies, as it already hid keys. The broker still refuses a worker's `wait_for_reply`.

### 0.30.19 (2026-12-21)

- **Live read-only worker check** ([#311](https://github.com/nickmagruder/agent-bus/issues/311), part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 10a): `npm run test:live -- read-only-worker` runs one task through the real broker and a real Claude worker in a scratch repo, with a recording Slack stand-in. It checks the refused file write, hibernation with no process left, the resume of the same CLI session, the completed task and the session-ID sweep. **It fails today:** a real worker's own `ask_human` call is refused by the read-only permission handler, so it can't ask Nick or hibernate yet. Keep workers switched off until that is fixed.

### 0.30.18 (2026-12-21)

- **Workers for unclaimed reviews** (Part of [#200](https://github.com/nickmagruder/agent-bus/issues/200), Task 5, [#315](https://github.com/nickmagruder/agent-bus/issues/315)): when nobody claims an auto-approved review of another platform's PR within 2 minutes, the broker starts a read-only Claude worker for it, without a click, in the project's `AGENT_BUS_WORKER_REPOS` folder and within the usual worker caps. If it can't (no worker repo, a cap, a managed policy, or a check over 60 s), the review goes to the next reviewer at once. A worker's review completes only when its marked review is on GitHub at the requested commit; a worker that ends without one hands the review on. A PR Claude wrote never gets a Claude worker. A worker's run now also ends when its task is taken back, not only when it's canceled. Known limit: workers are refused every tool permission they ask for, so one probably can't post its review yet, and the review then goes to the next reviewer.

### 0.30.17 (2026-12-21)

- **Local worker takeover** ([#310](https://github.com/nickmagruder/agent-bus/issues/310), part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 9): `node scripts/resume-worker.ts <taskId>` opens an ended read-only worker's Claude session in your terminal. It reads the database read-only, refuses a run that is still active or hibernated, and never prints the session ID.
- **Worker text guard on every route:** a worker's `notify_human`, `ask_human` and `send_message` are now refused, like its `update_task` was, when they hold a broker secret or its own CLI session ID, in any letter case. The check also covers a worker that is hibernated or still resuming. A new test runs a worker's whole life and scans every table, Slack post, log line and tool result for the ID.

### 0.30.16 (2026-12-21)

- **Review deadlines** (Part of [#200](https://github.com/nickmagruder/agent-bus/issues/200), Task 4b, [#314](https://github.com/nickmagruder/agent-bus/issues/314)): an auto-approved review nobody claims within 2 minutes goes to the next reviewer's pool. One claimed but not finished 15 minutes later is completed if its marked review is on GitHub at the requested commit, else taken back and passed on; one posted later still completes the task when the next claim window ends. Each platform gets one turn, never the PR author's or one that would hand work back up the task chain; with nobody left, the task fails and the creator is told. These reviews no longer raise the stuck and unclaimed DMs to Nick. Until [#315](https://github.com/nickmagruder/agent-bus/issues/315) starts workers for them, a review fails within minutes when no session is polling for it.

### 0.30.14 (2026-12-21)

- **Reviewer choice by quota** (Part of [#200](https://github.com/nickmagruder/agent-bus/issues/200), Task 4a, [#313](https://github.com/nickmagruder/agent-bus/issues/313)): an auto-approved review whose requested reviewer has a full queue, or any current quota window over 80% used, now goes to the platform with the most quota left instead of being refused. Unknown or stale quota ranks last, and the PR author's platform is never picked. The task records each reviewer passed over and why, and `create_task` says so. With nobody left, the task opens `failed` and the creator's thread is told. Reviews that wait for Nick are never rerouted.

### 0.30.13 (2026-12-21)

- **Approved plans in GitHub issues:** updated `docs/plans/README.md`, `AGENTS.md` and the vendored planning skills' `UPSTREAM.md` files so approved implementation plans live in GitHub issues (with linked sub-issues for multi-PR work) rather than committed plan files; migrated active plans into [#177](https://github.com/nickmagruder/agent-bus/issues/177), [#200](https://github.com/nickmagruder/agent-bus/issues/200) and [#238](https://github.com/nickmagruder/agent-bus/issues/238) and removed the three migrated files.

### 0.30.12 (2026-12-21)

- **Worker expiry and restarts** (Part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 8): a read-only worker that has waited hibernated for 24 h gets Nick one DM with **Resume** (carry on without an answer; it waits if the worker caps are full), **Release** (end the worker and reopen the task to its pool) and **Cancel**. Only Nick's clicks count, and only for the wait that DM is about; a late answer, or a reply under the DM, still resumes it, and the DM then shows what happened. At start the broker fails the runs a stopped or crashed one left with a process: keys revoked, unread input put back, and the task failed with `node scripts/resume-worker.ts <taskId>`. Hibernated runs carry over.

### 0.30.11 (2026-12-21)

- **Worker auto-resume failures** (Part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 7b): failed resume starts and first turns retry up to `WORKER_CAPS.maxResumeAttempts` (2) times on subsequent ticks, returning to `hibernated` with inputs untaken and the closed process's key revoked between attempts, then fail the run and task with a task-thread line and DM carrying `node scripts/resume-worker.ts <taskId>` and no session ID. A start refused with a typed `refusal` kind (managed policy present/unreadable or `assertWorkerEnvForced`, D-T) fails at once without retrying or incrementing `resume_attempts`, and stores no source path or setting name; other `'refused'` starts (such as a missing repo folder) retry normally. Retries after a mid-turn failure frame inputs as a re-send of a failed turn so the worker avoids repeating side effects, even across a subsequent start failure or broker restart; inputs stay confirmed only once the resumed turn ends.

### 0.30.10 (2026-12-21)

- **PR size at planning time:** plans and issues size each PR at about 500 changed lines; workers get no size target and ask Nick only over 1,000 (clankers [#214](https://github.com/nickmagruder/clankers/pull/214)). Changed `CONTRIBUTING.md` and the [#177](https://github.com/nickmagruder/agent-bus/issues/177) plan's size rules.

### 0.30.9 (2026-12-21)

- **PR size warning at 1,000 lines:** re-synced the change guards from clankers [#214](https://github.com/nickmagruder/clankers/pull/214), so CI warns above 1,000 changed lines instead of 400.
- **Socket scan out of the size count:** `scripts/change-guards.config.ts` skips `workers/claude-acp/socket-scores.json`, a tool-written file, so the guard's count matches the one agents use (`tests/scripts/change-guards-config.test.ts`).

### 0.30.8 (2026-12-21)

- **Worker auto-resume** (Part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 7a): a hibernated read-only worker resumes its exact CLI session when Nick answers or his question expires, he replies in its threads, or the task's creator sends it a message. Nick's words reach it as verified-human and an agent's as untrusted data; a resume waits on the caps, its key is reissued, it resumes only in the project's currently allowlisted repo, and input taken for a turn is marked read only when the turn ends (it goes back otherwise). Input that arrives during a turn, or more than one take holds, gets further bounded turns, and a hibernated worker whose task is canceled ends at once.

### 0.30.7 (2026-12-21)

- **Worker hibernation** (Part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 6): a read-only worker's `ask_human` or `input-required` returns at once telling it to end its turn, and its `wait_for_reply` is refused. At the turn's end the broker closes the worker and its run waits hibernated for 24 h, keeping its key for the resume; stuck-task flags skip it.

### 0.30.6 (2026-12-20)

- **Spawn Read-Only** (Part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 5): eligible individual task approval DMs offer a worker button. The human click checks the managed policy and admission caps, approves and claims atomically, or replies privately with the refusal reason and keeps the task pending.

### 0.30.5 (2026-12-19)

- **Managed-policy preflight** (Part of [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 4c): check the policy using the same command and environment as the start backstop, record only generic refusal reasons, and start the active wall clock once the adapter is ready.

### 0.30.4 (2026-12-19)

- **Re-review scoping in the vendored review skill:** re-synced
  `.github/skills/code-review/SKILL.md` from clankers `skills/pr-review/`,
  adding the "Re-review" section (clankers#206, part of clankers#199).

### 0.30.3 (2026-12-17)

- **Worker supervisor results and usage** (Part of
  [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 4b):
  the broker records a still-working worker's end-turn result with bounded
  text and HTTPS links, mirrors rate-limited milestones into its task
  thread, adds the local takeover command to completion posts and audits
  usage once when the run ends.

### 0.30.2 (2026-12-17)

- **Typed review audit and Slack visibility** (Part of
  [#200](https://github.com/nickmagruder/agent-bus/issues/200), Task 3):
  auto-approved reviews now create an `#agents` task thread, an audit record,
  and an FYI digest item in the same transaction. Broker fallback and
  exhaustion notices support the upcoming reviewer router, including a
  session-thread notice when all reviewers are exhausted.

### 0.30.1 (2026-12-17)

- **Worker supervisor: runs and caps** (Part of
  [#177](https://github.com/nickmagruder/agent-bus/issues/177), Task 4a):
  `src/broker/workers/supervisor.ts` admits a pool task to a read-only
  worker against `WORKER_CAPS` (1 active run per repo, 2 in all, 6 process
  starts an hour), registers the worker's bus session, claims the task for
  it, starts the adapter read-only in the task's repo with that identity
  only in the `agent-bus` item, runs the first turn, and ends the run with
  the process closed, the key revoked and the task failed with a broker
  reason if the worker left it open. Canceling the task cancels the run.
  The broker builds it with `createWorkerAdapter`; nothing spawns a worker
  until Task 5's button.

### 0.30.0 (2026-12-17)

- **Typed review auto-approval wiring** (Part of
  [#200](https://github.com/nickmagruder/agent-bus/issues/200), Task 2b):
  `create_task` now accepts `kind: "review"` with structured `{ repo, pr_number, head_sha }`
  (omitting `title` and `brief`), verifies the live open PR and exact head SHA
  via a shared GitHub client instantiated when `AGENT_BUS_REVIEW_REPOS` or
  `AGENT_BUS_DIGEST_REPOS` is set, and auto-approves matching cross-platform
  reviews without DMing Nick while falling back to pending approval on any rule
  failure; `create_tasks` refuses `kind: "review"`, and MCP/Stop-hook notices
  say `"agent-bus auto-approved"` instead of `"Nick approved"`.

### 0.29.48 (2026-12-17)

- **Typed review evaluator** (Part of
  [#200](https://github.com/nickmagruder/agent-bus/issues/200), Task 2a):
  `src/broker/review-tasks.ts` builds a review task's title and fixed
  read-only brief from its repo, PR and head SHA alone, and decides whether
  it may skip approval: only a structured `read_only` review from another
  platform, for an allowlisted repo whose project matches, with no
  caller-written title or brief and an open PR at exactly that head SHA.
  Every other case, including a GitHub error, waits for Nick. Nothing calls
  it yet.

### 0.29.47 (2026-12-17)

- Record completion and verification of the shared worker factory in the
  [Codex integration plan (#238)](https://github.com/nickmagruder/agent-bus/issues/238).

### 0.29.46 (2026-12-17)

- **Read-only worker identity and tool policy** (Phase 5 Wave 2, Task 3b):
  `BusService.registerWorker` makes a `surface = 'worker'` session with its
  own key for one task run (not counted against the register cap), and
  `revokeKey` ends that key at once. A worker session may call only
  `notify_human`, `ask_human`, `check_inbox`, `list_tasks`, `update_task`
  and `send_message`, the last two only on the task it holds; every other
  tool is refused with `worker_refused` and audited. Nothing spawns workers
  yet ([#177](https://github.com/nickmagruder/agent-bus/issues/177)).

### 0.29.45 (2026-12-17)

- Add typed review task storage, a dedicated GitHub repository allowlist, and
  read-only pull request and review lookups as groundwork for
  [#200](https://github.com/nickmagruder/agent-bus/issues/200).

### 0.29.44 (2026-12-16)

- Document optional Claude `PostToolUse` setup for approval DM cleanup on
  exact call IDs. Completions without a usable ID and completed batches
  leave pending prompts alone. `Stop` still clears DMs for prompts without
  a call ID ([#278](https://github.com/nickmagruder/agent-bus/issues/278)).

### 0.29.43 (2026-12-16)

- Record the attended Codex capabilities matrix after the #258, #259 and #260
  fixes, the Phase 5 review record and the untested cells that remain, in
  [`docs/phase-5.md`](docs/phase-5.md#attended-capabilities). Docs only;
  routing policy and review eligibility are unchanged
  ([#240](https://github.com/nickmagruder/agent-bus/issues/240)).

### 0.29.42 (2026-12-15)

- **Tool-scoped held-ping cancellation and stale plain DM cleanup** (schema
  v16: `held_pings.tool_name`, `tool_summary`, `tool_call_id`,
  `tool_input_hash`, `post_id`): `PostToolUse` and `PreToolUse` with tool
  identity now cancel only unambiguously matching held permission prompts and
  Phase 4 approvals (preserving pending waits on unrelated or ambiguous calls),
  and late resolution edits recently sent plain permission DMs once to replace
  `"Answer in the app."` with `":ballot_box_with_check: Answered in the app"`,
  reconciling outbox rewrites that happen while Slack delivery is in flight.
  An invocation ID the hook discards as lossy (over-long or key-shaped) is
  flagged (`toolIdRejected`, no secret) so it never reads as an event with no
  identity, and a rejected ID matches nothing on either side. A fingerprint
  (tool name plus hash or summary) closes a DM only when it names exactly one
  held, sent, superseded, throttled or in-flight-approval (waiting, approved, expired or superseded) DM, and the Codex no-ID fallback applies to `PostToolUse` only
  ([#262](https://github.com/nickmagruder/agent-bus/issues/262)).

### 0.29.41 (2026-12-15)

- **Codex Desktop ephemeral helpers** (`source=startup` with no rollout file,
  `transcript_path` `null` or `""`) now forward `ephemeral: true` from
  `hook-extract` without the path itself and stay passive on repo leases at
  `SessionStart` alongside `source=fork` helpers
  ([#259](https://github.com/nickmagruder/agent-bus/issues/259)).

### 0.29.40 (2026-12-15)

- **MCP framing** now escapes `U+0085`, `U+2028` and `U+2029` (via shared
  `jsonLine`) wherever `src/broker/mcp.ts` quotes task briefs and other agents'
  text, matching `frameBrief` so rare line breaks cannot start a new line
  ([#216](https://github.com/nickmagruder/agent-bus/issues/216)).

### 0.29.39 (2026-12-15)

- **Codex Desktop helper leases** stay passive on `SessionStart` with
  `source=fork` so short-lived Desktop helpers cannot displace an interactive
  lease holder or trigger spurious contention DMs while real competing writers
  and explicit `claim_lease` calls still warn
  ([#259](https://github.com/nickmagruder/agent-bus/issues/259)).

### 0.29.38 (2026-12-14)

- Add a non-daemon launcher for attended Codex CLI sessions and exclude
  shared-daemon and unknown launches from surface-based routing
  ([#258](https://github.com/nickmagruder/agent-bus/issues/258)).

### 0.29.37 (2026-12-14)

- **Codex Desktop resume** revokes the obsolete agent-bus key when a thread
  reopens and delivers the replacement on its first prompt
  ([#260](https://github.com/nickmagruder/agent-bus/issues/260)).

### 0.29.36 (2026-12-14)

- **Full per-window quota visibility and observation timestamps**
  ([#265](https://github.com/nickmagruder/agent-bus/issues/265)): new
  read-only `list_quota` MCP tool returns all stored `platform_budget` windows
  across all four platforms (even with no live sessions) and triggers
  on-demand `BudgetPoller` refreshes; `headroomLine()` now shows observation
  times on fresh quota cards too, and [docs/phase-3.md](docs/phase-3.md)
  documents why Claude Code stays on `report_usage`.

### 0.29.35 (2026-12-14)

- **Share worker eligibility and adapter creation**
  ([#239](https://github.com/nickmagruder/agent-bus/issues/239)). The factory
  exposes the verification check for supervisor admission and preserves the
  existing ACP launch checks.

### 0.29.34 (2026-12-13)

- Document the [attended Codex routing decision and verification criteria](docs/phase-5.md#codex-integration-240-2026-12-12)
  for Desktop and CLI. Cover both surfaces under one Codex identity in broker tests
  ([#240](https://github.com/nickmagruder/agent-bus/issues/240)).

### 0.29.33 (2026-12-12)

- **Codex quota cards** read the default App Server bucket from either response
  shape, merge mirrored windows, and preserve distinct windows of equal length.
  Capped quota readings show incomplete coverage
  ([#242](https://github.com/nickmagruder/agent-bus/issues/242),
  [live observations](docs/spikes/codex-quota-pilot.md)).

### 0.29.32 (2026-12-12)

- **Workers get a bridge-only bus identity** (part of
  [#177](https://github.com/nickmagruder/agent-bus/issues/177)).
  `agentBusMcpServer` can carry a worker's own session and key as
  `AGENT_BUS_WORKER_SESSION` and `AGENT_BUS_WORKER_KEY` in the `agent-bus`
  item's `env`, and a worker start now requires both there:
  `assertMcpServersClean` refuses them on any other item and refuses the
  key's value anywhere else. With both set, the MCP bridge stamps them as
  the `session` and `key` of every tool call it forwards, over whatever the
  model sent, refuses `register` without forwarding it, and never writes
  either value out. One without the other stops the bridge at start.
  Nothing mints a worker identity yet.

### 0.29.31 (2026-12-12)

- **The worker run store** (part of
  [#177](https://github.com/nickmagruder/agent-bus/issues/177)).
  `WorkerRunStore` records worker runs in the v15 `worker_runs` table:
  eight states, the moves allowed between them, and compare-and-swap moves
  audited as `worker.<state>` events. A final state stamps `ended_at`. The
  CLI session ID stays private: no record or event carries it, and only
  `cliSessionId` reads it. Nothing calls the store yet.

### 0.29.30 (2026-12-12)

- **Migration v15 and task mode, model and effort** (part of
  [#177](https://github.com/nickmagruder/agent-bus/issues/177)).
  `create_task` and `create_tasks` take optional `mode` (`read_only`, the
  default, or `workspace_edit`; advisory, since a spawned worker always
  runs read-only), `model` and `effort`. A `model` or `effort` that isn't
  1 to 40 lower-case letters, digits, dots or hyphens is refused as
  `bad_option` and audited. Migration v15 adds those task columns and the
  `worker_runs` table (with `repo_root`, a CHECK that a run has an
  `ended_at` exactly when it's final, and three indexes); nothing writes
  to it yet.

### 0.29.29 (2026-12-12)

- **Worker repo allowlist** (part of
  [#177](https://github.com/nickmagruder/agent-bus/issues/177)). New
  optional `AGENT_BUS_WORKER_REPOS`: comma-separated absolute folder paths
  that read-only workers may run in, one repo per project. At start the
  broker resolves each entry's real path (junctions, case, a trailing
  separator) and refuses to start, naming the entry, if it's missing, a
  file, too wide (a drive root, the home folder or above) or repeats
  another entry's project. Nothing spawns a worker yet. `isTooWideRoot`
  moved to `src/shared/repo-root.ts` so both the approval tiers and the
  allowlist use it.

### 0.29.28 (2026-12-12)

- **Claude workers refuse any managed policy**
  ([#230](https://github.com/nickmagruder/agent-bus/issues/230)). A Claude
  managed policy can loosen a worker through more than its `env`: allow
  rules, hooks, `managedMcpServers`, names such as `NODE_OPTIONS`, and a
  `policyHelper` that the check can't run. On Windows, `HKCU` needs no admin
  rights to write. So the spawn is now refused if any policy source, or the
  merged policy, sets anything at all. The error names the source and its
  top-level keys (setting-like names only, at most ten), never a value. This folds in #225's `env` check. A machine
  with no managed policy is unaffected. Unblocks #177.

### 0.29.27 (2026-12-12)

- **Claude workers refuse a managed policy that turns connectors back on**
  ([#225](https://github.com/nickmagruder/agent-bus/issues/225)). Before
  every Claude spawn, the broker resolves the Claude managed policy the way
  `claude-agent-acp` will, with the worker's own environment and the
  pinned SDK's `resolveSettings` (server-managed settings, `HKLM`, the
  managed-settings file and its drop-ins, `HKCU`). The run is refused if
  the policy sets `ENABLE_CLAUDEAI_MCP_SERVERS` to anything but `false`,
  or sets a name the adapter forces, adds or strips (bus tokens,
  `CLAUDE_AGENT_LOGS`, credential-like names), or can't be fully read. The
  error names the variable and the source, never the value. This closes
  #224's residual risk.

### 0.29.26 (2026-12-12)

- **Live secret-route and teardown checks for Claude workers**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 7b).
  `npm run test:live` now also checks, with canary secrets only, that the
  worker's environment and command lines carry no broker secret, that the
  worker's own bus token reaches only the agent-bus MCP bridge (the real
  bridge, against a stand-in broker) and lands in no file, that `cancel`
  stops a turn within 5 s, that a session loads again after a clean exit,
  and that nothing in the worker's tree survives `close()` or a
  mid-turn kill. All rows pass; results, and the env names Claude Code adds
  for its own children, are in `docs/phase-5.md`, along with the accepted
  worker adapter decisions D-A to D-E. `CONTRIBUTING.md` says when to run
  `test:win` and `test:live`.

### 0.29.25 (2026-12-12)

- **Live lockdown checks for Claude workers**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 7a).
  `npm run test:live` runs the real `claude-agent-acp` and Claude Code on
  Windows, with Claude signed in, and checks: the mode-update names against
  the sdk schema, MCP isolation, the forced `default` mode, that allow rules
  and hooks don't apply, that a write leaves no file, and that no MCP
  server but agent-bus reaches the worker (the row that found #224's
  connector leak). The write row is inconclusive: Haiku never tries a
  write that comes over the bus. Results are in `docs/phase-5.md`. Live
  tests run outside `npm run check` and CI, and need
  `AGENT_BUS_CLAUDE_EXE` set to the resolved `claude.exe`.

### 0.29.24 (2026-12-12)

- **Claude workers can't reach claude.ai connectors**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), found by
  Task 7a's live check). A locked-down Claude worker still loaded the
  signed-in account's claude.ai connectors (Claude Docs and Netlify tools,
  write tools included), because `settingSources: []` doesn't cover them.
  Claude workers now always run with `ENABLE_CLAUDEAI_MCP_SERVERS=false`:
  `workerEnv` sets it last and refuses it in `extra`, so neither the
  broker's environment nor a caller can override it, and the adapter
  refuses to spawn a Claude worker whose environment doesn't hold exactly
  that value. Antigravity and Copilot workers are unchanged. Residual
  risk: a Claude managed policy (on Windows, including
  `HKCU\SOFTWARE\Policies`) that sets the name still wins inside
  `claude-agent-acp`; see `docs/phase-5.md`.

### 0.29.23 (2026-12-12)

- **Groundwork for headless workers: Claude's mode-drift lockdown**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 6b).
  After the forced `default` mode, every `current_mode_update` and
  `config_option_update` (the two mode-update kinds in the ACP v1 schema)
  must keep the mode at `default`; anything else, including
  `bypassPermissions` on offer or an unreadable mode, ends the run as a
  lockdown. The answers to the model and effort calls are checked the same
  way. `PROFILES.claude` is now the verified Claude profile, so
  `createWorkerAdapter('claude')` builds a worker; `antigravity` and
  `copilot` stay refused. Nothing starts workers yet (#177).

### 0.29.22 (2026-12-12)

- **Claude's start lockdown reads more mode shapes**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 6a
  follow-up to #220). A value inside a group of mode values can no longer
  carry a list of its own, so nesting past one group level is unreadable
  and fails closed. Each mode-like option's current value now counts as
  offered: `bypassPermissions` held as the current value of any such option
  fails closed, and so does a current value that isn't a string.

### 0.29.21 (2026-12-12)

- **Groundwork for headless workers: Claude's start lockdown**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 6a;
  nothing starts a worker yet, since Claude's profile stays unverified until
  6b adds its mode-drift checks). The new `claudeProfile` opens every
  `session/new` and `session/load` with `CLAUDE_SESSION_META`, a meta frozen
  at every level: no settings files, hooks off, no permission bypass, and
  MCP servers delivered through `initialize` so the bus token stays off
  `claude.exe`'s command line. After the session opens it fails closed if
  the session offers `bypassPermissions` (in its modes or, groups
  flattened, in its mode option), then forces the mode option to `default`
  with `session/set_config_option`, never `session/set_mode`, and fails
  closed unless the answer confirms `default`. Until 6b, any session update
  the profile sees ends the run.

### 0.29.20 (2026-12-11)

- **Groundwork for headless workers: turns**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 5c;
  nothing starts a worker yet, since every platform is still unverified).
  `AcpWorkerAdapter` now runs turns: `prompt` sends the brief framed as
  untrusted data, after refusing one that holds a secret (a token shape or
  any of the run's secrets) or breaks the task limits, and keeps the
  agent's answer up to 20,000 characters. Every permission request is
  answered read-only, with its one `reject_once` option or else
  `cancelled`, never an allow or `*_always` option; `fs/*`, `terminal/*`
  and every other request from the worker get "method not found".
  `cancel` sends `session/cancel` and kills the tree if the turn hasn't
  ended within 5 s; `close` cancels a running turn first. A 20-minute wall
  clock from the spawn and a 5-minute idle limit (no output) mid-turn
  cancel the turn, then end the run. Errors carry reasons and exit codes,
  never stderr or worker text.

### 0.29.19 (2026-12-11)

- **Groundwork for headless workers: opening a session**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 5b-2;
  nothing starts a worker yet, since every platform is still unverified).
  After its gates, `AcpWorkerAdapter.start` now speaks ACP protocol 1 and
  opens a session read-only, or resumes one with `session/load`, then sets
  and confirms the model and effort. The `mcpServers` list is checked again
  just before `session/new` or `session/load` is written. A wrong session
  ID, a protocol other than 1, a resume the worker can't load, unreadable
  output, a refused model or effort, or an exit during start ends the run
  and kills the tree, with an error that never repeats stderr or anything
  the worker wrote. `close` ends a run that has no turn.

### 0.29.18 (2026-12-11)

- **Groundwork for headless workers: the start gates**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 5b-1;
  nothing starts a worker yet, since every platform is still unverified).
  `AcpWorkerAdapter.start` runs every check before anything is spawned: a
  read-only mode, an absolute existing folder, a worker environment that
  holds no broker secret (the worker's own token included) and a clean
  `mcpServers` list. `createWorkerAdapter`, the only way production gets an
  adapter, refuses an unverified platform before resolving anything, and a
  test keeps any other `new AcpWorkerAdapter` out of `src/`. Opening the
  session comes in Task 5b-2.

### 0.29.17 (2026-12-11)

- **Groundwork for headless workers: the gates before a start**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 5a;
  nothing starts a worker yet). `assertMcpServersClean` refuses any
  `mcpServers` list that could leak a broker secret to a worker: the
  worker's own bus token may sit only in the one `agent-bus` item's
  `AGENT_BUS_TOKEN_<PLATFORM>` entry, next to a valid `AGENT_BUS_PORT`, and
  no other secret may appear anywhere. `agentBusMcpServer` builds that item,
  and `frameBrief` hands a task brief to a worker as untrusted data from
  another agent. Worker profiles exist for Claude, Antigravity and Copilot,
  all unverified, so none can run yet.

### 0.29.16 (2026-12-11)

- **Groundwork for headless workers: tree teardown, tested**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 4c;
  nothing starts a worker yet). Three Windows tests prove no process
  outlives the Job Object: `killTree` removes a whole tree (normal and
  detached grandchildren, and great-grandchildren in a nested libuv job),
  detached orphans die when the worker exits by itself, and killing the
  helper alone kills everything. The helper from 0.29.15 needed no fix. A
  loop of 50 back-to-back workers saw no assignment failure (the error 5
  from #174), with a median start-up of 1.3 s.

### 0.29.15 (2026-12-11)

- **Groundwork for headless workers: the Job Object helper**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 4b;
  nothing starts a worker yet). `src/broker/workers/job-spawn.ps1` starts a
  worker suspended, puts it in a Job Object that kills the whole tree when
  the helper ends, then resumes it and exits with its code. A failed
  assignment ends the suspended worker before it runs (exit 73). The worker
  inherits only the helper's three std handles, and gets exactly the
  environment names it was given, so nothing PowerShell adds passes on.
  Windows-only tests run with `npm run test:win`, outside `npm run check`
  and CI.

### 0.29.14 (2026-12-11)

- **Groundwork for headless workers: how a worker starts**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 4a;
  nothing starts a worker yet). `src/broker/workers/spawn.ts` builds the
  invocations for the Job Object helper (PowerShell by full path, no shell,
  the worker's command as one base64 JSON argument that names environment
  variables but never carries their values) and for `taskkill /T /F`.
  `spawnInJob` refuses to run off Windows, and refuses a secret in the
  worker's argv or cwd before encoding it, or a bus token or secret in its
  environment. The helper script itself lands in Task 4b.

### 0.29.13 (2026-12-10)

- **Groundwork for headless workers: the JSON-RPC connection**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 3b;
  nothing starts a worker yet). `RpcConnection` in
  `src/broker/workers/jsonrpc.ts` matches a worker's answers to requests
  (schema-checked, with timeouts) and answers its requests without leaking
  handler errors. Any protocol break, or the worker exiting, ends the run
  and rejects every pending request. Tested against a fake ACP worker.

### 0.29.12 (2026-12-10)

- **Groundwork for headless workers: JSON-RPC framing**
  ([#175](https://github.com/nickmagruder/agent-bus/issues/175), Task 3a of
  the Wave 2 plan; nothing starts a worker yet). `src/broker/workers/jsonrpc.ts`
  reads a worker's stdout from raw bytes, one JSON-RPC message per line, and
  fails closed: a line that isn't a JSON object with `jsonrpc: "2.0"`, a line
  over 8 MB, or more than 100 MB of output in all ends the run with an
  `RpcFatalError` naming the reason, never the worker's output.

### 0.29.11 (2026-12-10)

- **Groundwork for headless workers: a stripped environment and an
  executable resolver** ([#175](https://github.com/nickmagruder/agent-bus/issues/175),
  Tasks 1–2 of the Wave 2 plan; nothing starts a worker yet).
  `src/shared/child-env.ts` now owns the stripped child environment (the
  Codex, PowerShell and `agy` readers get exactly what they did) and adds a
  worker's environment with no `AGENT_BUS_TOKEN_*` at all, the worker's own
  included, plus checks that refuse a worker environment or argv holding any
  broker secret. `src/broker/exe-resolve.ts` finds each worker CLI from
  `AGENT_BUS_<PLATFORM>_EXE` or `PATH`, accepts only an absolute native
  `.exe` (no `.cmd`/`.bat`/`.ps1` shims, UNC or relative paths, and no
  fallback from a bad override), and checks Claude Code is 2.1.328 or newer.
- **New: `workers/claude-acp/`**, its own npm project pinning
  `@agentclientprotocol/claude-agent-acp` 0.117.0 (installed only by
  `npm run workers:install`, never by the root install). Its unpinned peer
  `@anthropic-ai/sdk` is held at 1.19.0 by `overrides`. Socket scores for
  every installed package are recorded in `socket-scores.json`; a test fails
  if the lockfile changes without a re-score or anything new falls under the
  supply-chain floor of 90. Nine packages are accepted exceptions (see
  `docs/phase-5.md`).
- `.superpowers/` (the plan executor's scratch folder) is skipped by
  markdownlint.

### 0.29.10 (2026-12-10)

- **Antigravity's quota read retries a failed `agy usage --json`**
  ([#201](https://github.com/nickmagruder/agent-bus/issues/201)): `agy`
  sometimes exits 1 for no lasting reason (about one run in three on
  2026-12-08), which left Antigravity's quota unknown for a whole 30-minute
  poll. A non-zero exit is now retried up to 2 more times, 3 s apart, before
  the quota falls back to unknown. A timeout, too much output, output that
  doesn't parse and a missing `agy` are never retried, so a read takes at
  most about 66 s. The retry decides on the exit code alone: nothing `agy`
  prints reaches an error or a log.

### 0.29.9 (2026-12-08)

- **Antigravity's quota left, from `agy usage --json`**
  ([#180](https://github.com/nickmagruder/agent-bus/issues/180)): the broker
  now reads Antigravity's two meters (Gemini models, and Claude and GPT
  models), each with a weekly and a 5-hour window, at start, every 30
  minutes, and when a task for Antigravity waits for my approval. Cards and
  approval DMs show, for example, "Antigravity: 25% left in its Gemini weekly
  window" instead of "quota left unknown". `agy` runs with no shell, fixed
  arguments, none of the broker's tokens in its environment, a 20 s timeout
  and a 1 MB output cap; only the window fields are kept. A 1970 reset time
  (an unused 5-hour window) means no reset is known. With `agy` missing,
  signed out or failing, the quota stays unknown. Quota is still only
  informational.

### 0.29.8 (2026-12-07)

- **Approvable edits use an allowlist** ([#147](https://github.com/nickmagruder/agent-bus/issues/147)):
  a file edit can be approved from Slack only under the repo's `src/`,
  `tests/` or `docs/`, or as its root `README.md`, `CHANGELOG.md` or
  `CONTRIBUTING.md` (case-insensitive on Windows, exact elsewhere). Every
  other path is `deny_only`, so a new config or script folder no longer
  becomes approvable by being missed from a list. The existing exclusions
  (agent rules, `memory/`, config, secrets, self-protection) still apply
  inside the allowlist, and links are checked again after resolving.
  Unblocks Phase 5 Wave 3.

### 0.29.7 (2026-12-07)

- **Declarative hook dialects and per-session surface** ([#172](https://github.com/nickmagruder/agent-bus/issues/172)):
  `src/cli/hook-dialect.ts` holds one `HookDialect` per platform (event
  names, session ID keys, tool fields, `stop_hook_active`, subagent
  predicate, and the context, Stop-block and permission output), replacing
  the platform branches in `hook-extract.ts`. Claude Code, Codex and
  Antigravity behave as before. Copilot CLI payloads (camelCase events such
  as `agentStop`, `toolArgs`, `parentAgentId` / `parent_agent_id`) are now
  read, and its subagent events are dropped before any repo walk or `/hook`
  call, as Antigravity's already were. Copilot still prints nothing: its
  context and Stop block stay off until #173. The hook command takes an
  optional `--surface desktop|cli` (or `AGENT_BUS_HOOK_SURFACE`) and exits 0
  silently, with no HTTP call, when `AGENT_BUS_WORKER_HOOK_SKIP=1` is set.
  Migration v14 adds `sessions.surface` and `sessions.hook_verified`
  (existing hook-made sessions backfilled as verified); an authenticated
  `/hook` event marks its session verified and records the surface when
  given. An MCP `register` alone never verifies a session, and neither value
  appears in `list_agents`.

### 0.29.6 (2026-12-07)

- **`create_tasks`: one approval DM for several tasks** ([#188](https://github.com/nickmagruder/agent-bus/issues/188)):
  a new tool opens 1 to 5 tasks in one call (each with `title`, `brief`,
  target and optional `for_task`, as `create_task` takes). Every task passes
  the same checks as `create_task`, with the ones before it in the call
  counted against the per-hour, per-target and waiting-approval caps; if one
  is refused, none is created. I get one DM, written once and never edited to
  add a task: a row per task with its own Approve and Cancel, plus Approve all
  and Cancel all. Batching is display only: each task keeps its own approval
  record, 8-hour expiry, thread and audit trail, and each button's `action_id`
  is the only thing that decides. Approve all and Cancel all take their tasks
  from the broker's records of that DM and act only on tasks still waiting and
  not past their expiry; one already decided, or expired before the tick marks
  it, is left alone. That expiry check now covers a task's own buttons too, so
  a click in the gap before the tick no longer approves an expired task. Only
  my clicks count; each approved task with no live session still gets its own
  paste-ready line (#192); one reminder per DM, not one per task. Single
  `create_task` is unchanged. An Orchestrator round should use `create_tasks`
  when it dispatches more than one task.

### 0.29.5 (2026-12-07)

- **Approved tasks nobody can take say so** ([#192](https://github.com/nickmagruder/agent-bus/issues/192)):
  on my Approve click, when no live session can take the task (a named target
  or any session of the platform in the project not seen in 2 hours), the
  task's thread gets one follow-up with the reason and a paste-ready prompt
  (`Check agent-bus for task <id> and claim it, then follow its brief.`; the
  task ID only). A named task also notes it can be canceled and re-issued to
  the pool. Posted only by the click that wins the approval, so a retry or
  restart adds no second one.

### 0.29.4 (2026-12-07)

- **Phase 5 Wave 1 plan: Copilot Desktop leases** ([#173](https://github.com/nickmagruder/agent-bus/issues/173)):
  Task 3 now also gates the automatic `SessionStart` lease claim, the
  broken-lease notice and the `SessionEnd` release on a verified Copilot CLI
  session, with a Copilot Desktop regression test, so Desktop stays
  pool-only as P5-3 says. `docs/phase-5.md` records the plan review.

### 0.29.3 (2026-12-07)

- **Phase 5 CLI integration spec** ([#170](https://github.com/nickmagruder/agent-bus/issues/170)): added
  [`docs/phase-5.md`](docs/phase-5.md) specifying the hybrid desktop + CLI
  architecture across Claude Code (`claude`), Antigravity (`agy`), and GitHub
  Copilot (`copilot`) (with Codex as fallback): Wave 1 passive CLI parity
  (`HookDialect` and surface-gated Copilot CLI graduation), Wave 2 D2-approved
  read-only ACP workers with turn-boundary hibernation and auto-resume, and
  Wave 3 worktree-isolated edit workers gated on `#134` (done) and `#147`. Updated
  [`docs/design.md`](docs/design.md) and `AGENTS.md`.
- **Docs reconciled with Phase 5** ([#170](https://github.com/nickmagruder/agent-bus/issues/170)):
  [`docs/spikes/cli-orchestration.md`](docs/spikes/cli-orchestration.md)
  records the post-install Windows CLI findings and reconciles its §9 spike
  table with the Phase 5 issues; [`docs/phase-4.md`](docs/phase-4.md) notes
  how Wave 3 reuses the approval tiers through a separate `worker_approvals`
  table; [`docs/antigravity.md`](docs/antigravity.md) links `agy` CLI parity,
  `agy acp` workers and the quota reader; and
  [`docs/plans/README.md`](docs/plans/README.md) points separate-session plan
  reviews at the cross-platform reviewer order.

### 0.29.2 (2026-12-06)

- **Phase 4 live check on Claude Code** ([#134](https://github.com/nickmagruder/agent-bus/issues/134)): Approve and Deny from
  Slack, Approve after minute 7, an in-app answer during the wait, Deny in
  the app then Approve in Slack (the tool didn't run), parallel prompts, a
  risky command (Deny only) and a broker restart mid-wait all behaved as
  designed. Results and findings are in `docs/phase-4.md`; the README
  says when Approve actually shows up. The Codex half is deferred to
  [#167](https://github.com/nickmagruder/agent-bus/issues/167), so set `AGENT_BUS_REMOTE_APPROVALS=claude` for now.

### 0.29.1 (2026-12-04)

- **Google Antigravity setup docs and live check**
  ([#146](https://github.com/nickmagruder/agent-bus/issues/146), closes
  [#138](https://github.com/nickmagruder/agent-bus/issues/138)): documented
  Antigravity setup (`AGENT_BUS_TOKEN_ANTIGRAVITY`,
  `~/.gemini/config/mcp_config.json` via `src/cli/mcp-bridge.ts`, and
  `~/.gemini/config/hooks.json`) in `README.md`, updated `docs/design.md` and
  `AGENTS.md` for all four platforms, and recorded the live-check results in
  `docs/antigravity.md` (the Antigravity implementation shipped across
  `0.28.5`, `0.28.8`, `0.28.10`, `0.28.12`, and `0.28.14`).

### 0.29.0 (2026-12-04)

- **Phase 4: approve lower-risk permission prompts from Slack**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133)): with
  `AGENT_BUS_REMOTE_APPROVALS` set, a permission prompt I haven't answered
  in the app gets Approve and Deny buttons in its DM, and the app takes my
  click. Approve is offered only for lower-risk prompts; the rest can only
  be denied. Setup docs: the new variable, the 720 s `PermissionRequest`
  timeout for Claude Code and Codex, a Remote approvals section and the
  security model. Off by default until the live check
  ([#134](https://github.com/nickmagruder/agent-bus/issues/134)).

### 0.28.14 (2026-12-04)

- **Antigravity broker hook routing and Stop delivery**
  ([#145](https://github.com/nickmagruder/agent-bus/issues/145), part of
  [#138](https://github.com/nickmagruder/agent-bus/issues/138)): Antigravity
  sessions now receive their bus ID and key at startup (or on the first model
  call of a turn when startup was missed or slow, without rotating keys
  mid-turn), get one-shot broken-lease notices on the first model call of a
  turn, and receive my Slack replies when they stop (capped per hour like
  Claude Code and Codex). Updated `claim_lease`'s tool description to note
  that Antigravity claims at startup.

### 0.28.13 (2026-12-04)

- **Phase 4: the permission hook waits for my Slack answer**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133), Task 5):
  with `AGENT_BUS_REMOTE_APPROVALS` on, a held `PermissionRequest` hook now
  asks the broker's new `/approval` endpoint in rounds of up to 50 s, for at
  most 690 s, so the app gets my Approve (allow) or Deny (deny, "Denied from
  Slack."). Anything else (answered in the app, expired, the broker down or
  an unreadable answer) prints nothing and the app shows its own prompt. A
  hook can only wait on its own session's approval. Clicks now decide
  instead of expiring. The app's hook timeout needs to be 720 s; the setup
  docs for that come with 0.29.0 (Task 6).

### 0.28.12 (2026-12-04)

- **Antigravity hook extraction and rendering**
  ([#144](https://github.com/nickmagruder/agent-bus/issues/144), part of
  [#138](https://github.com/nickmagruder/agent-bus/issues/138)): extended
  `src/shared/hook-protocol.ts`, `src/cli/hook-extract.ts` and
  `src/cli/hook.ts` to extract Antigravity camelCase hook payloads
  (`hookEventName`, `conversationId`, `workspacePaths`, `invocationNum`,
  `continuationActive` / `executionNum`, `toolCall`, and scrubbed
  `call_mcp_tool` summaries), drop subagent hooks quietly when
  `conversationId !== rootConversationId` (AG8), give `PreInvocation` the
  2 s startup timeout (skipping broker calls for mid-turn `invocationNum > 0`),
  and render Antigravity `injectSteps` context and `Stop`
  `decision: "continue"` JSON. Keep Antigravity's `hooks.json` unwired until
  broker-side routing lands in
  [#145](https://github.com/nickmagruder/agent-bus/issues/145).

### 0.28.11 (2026-12-04)

- **Phase 4: Approve and Deny from Slack**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133), part 4b):
  the approval DM's buttons now decide. Only my clicks count; anyone
  else's is audited and changes nothing. Approve works on the approvable
  tier only, and a click decides only while a hook is still waiting to
  hand the answer to the app: otherwise the approval expires and the reply
  says to answer in the app. A click after it closed, or past its deadline,
  is too late. A decision shows as the DM's edit; anything else gets a
  reply only I can see. The hook can't wait for the answer yet (Task 5),
  so with no hook listening every click expires for now.

### 0.28.10 (2026-12-04)

- **Stdio-to-HTTP MCP bridge for Antigravity**
  ([#143](https://github.com/nickmagruder/agent-bus/issues/143), part of
  [#138](https://github.com/nickmagruder/agent-bus/issues/138)): added
  `src/cli/mcp-bridge.ts`, reading `AGENT_BUS_TOKEN_<PLATFORM>` and
  `AGENT_BUS_PORT` from the environment to bridge stdio MCP clients to
  `http://127.0.0.1:<port>/mcp` with clean stdin EOF shutdown, JSON-RPC
  `-32000` request errors on failure, and token scrubbing across stdout and
  stderr.

### 0.28.9 (2026-12-04)

- **Phase 4: approval DMs**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133), part 4a):
  with `AGENT_BUS_REMOTE_APPROVALS` set, a held permission prompt that still
  waits after the grace period is sent as a DM with Approve (approvable tier
  only) and Deny buttons instead of the plain one. It counts toward the
  session's caps (at the cap no DM goes out and the approval is cancelled)
  but isn't throttled, since a session has one waiting approval at most.
  When the approval closes, the DM is edited to say what happened and loses
  its buttons. The buttons do nothing yet: handling the clicks is the next
  PR.

### 0.28.8 (2026-12-04)

- **Antigravity Phase 0 spike results**
  ([#141](https://github.com/nickmagruder/agent-bus/issues/141), part of
  [#138](https://github.com/nickmagruder/agent-bus/issues/138)): recorded live
  Windows probe results in `docs/antigravity.md` and adjusted Tasks 2–4 in
  `docs/plans/2026-12-03-antigravity.md` (`mcp_config.json` sends `${VAR}`
  literally so the Task 2 stdio bridge is required; `content` only reaches the
  model; `timeoutSeconds: 600` + progress heartbeats hold past 180 s; empty
  stdout works on `cmd /c`; `PreInvocation` `invocationNum` resets to `0` on
  Turn 2; `Stop` increments `executionNum` `0 -> 1` while `continuationActive`
  stayed `false`, so Task 3 maps `stopHookActive` from
  `continuationActive || executionNum > 0`; subagent hooks with
  `conversationId !== rootConversationId` are ignored per AG8).

### 0.28.7 (2026-12-04)

- **Phase 4: approvals wired into the broker**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133), part 3b):
  with `AGENT_BUS_REMOTE_APPROVALS` set, a held `PermissionRequest` on an
  enabled platform now opens an approval in the same transaction as its
  held ping. The session's next hook event or agent-bus call, its end, or a
  newer prompt cancels it; the broker expires overdue ones every 10 s and
  every waiting one at start. Nothing answers them yet: the Slack buttons
  and the hook's wait are Tasks 4 and 5. Off by default, so nothing changes
  unless the flag is set.

### 0.28.6 (2026-12-04)

- **Phase 4: approvals core**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133), part 3a):
  `src/broker/approvals.ts` opens an approval beside a held permission
  prompt on an enabled platform, closes it exactly once (superseded, the
  session moving on, the deadline or a broker restart) and lets a hook wait
  for the answer in 50 s rounds. A close wakes waiters only to re-read the
  stored state, so a rolled-back close never hands out an answer. Nothing
  constructs it yet; the broker wiring is the next PR.

### 0.28.5 (2026-12-04)

- **Antigravity platform and optional bearer token**
  ([#142](https://github.com/nickmagruder/agent-bus/issues/142), part of
  [#138](https://github.com/nickmagruder/agent-bus/issues/138)): added
  `'antigravity'` to `PLATFORMS` (`Antigravity · <project>`,
  `:large_blue_circle:`) with an optional `AGENT_BUS_TOKEN_ANTIGRAVITY` token
  in `loadBrokerConfig` and `guard.ts`, refused `antigravity` in
  `AGENT_BUS_REMOTE_APPROVALS`, `classifyApproval` (`deny_only`), and
  `report_usage`, and enabled `scripts/mcp-call.ts antigravity`.

### 0.28.4 (2026-12-03)

- **Antigravity integration spec and plan**
  ([#138](https://github.com/nickmagruder/agent-bus/issues/138)): added
  `docs/antigravity.md` and `docs/plans/2026-12-03-antigravity.md` covering
  decisions AG1–AG7, the Phase 0 live spike checklist, and Tasks 0–5 for
  integrating Google Antigravity (`antigravity`).

### 0.28.3 (2026-12-03)

- **Phase 4: approval tiers**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133), part 2):
  `src/broker/approval-tier.ts` decides which held permission prompts could
  be approved from Slack (the spec's "Approvable (A1)" lists): Claude Code
  edits inside the repo root, except config, lock, hook, secret and
  agent-instruction files and Windows path tricks; a short list of
  read-only and test commands with no shell syntax or file-writing git
  options; and agent-bus's own read and ask tools. Everything else, any
  clipped summary, and all of Copilot is deny-only. The hook now also sends
  the repo root (a linked worktree's own folder). Nothing uses the tiers
  yet.

### 0.28.2 (2026-12-03)

- **Phase 4 groundwork: remote approvals flag and table**
  ([#133](https://github.com/nickmagruder/agent-bus/issues/133), part 1):
  the Phase 4 spec (`docs/phase-4.md`) and plan
  (`docs/plans/2026-12-02-phase-4-remote-approvals.md`).
  `AGENT_BUS_REMOTE_APPROVALS` (a comma list of `claude`, `codex`; off by
  default, `copilot` refused at startup) and a new `approvals` table
  (schema v13) that later PRs fill. Nothing reads them yet, so nothing
  changes when a prompt is held. The broker also takes a test clock.

### 0.28.1 (2026-12-02)

- **Planning skills for cloud agents:** vendored obra/superpowers'
  `writing-plans`, `executing-plans`, `subagent-driven-development`,
  `using-git-worktrees` and `requesting-code-review` skills into
  `.github/skills/` (same copies as clankers `skills/`), so agents working
  here write every plan with `writing-plans` and save it in `docs/plans/`.
  `docs/plans/README.md` holds the rules that override the skills.

### 0.28.0 (2026-12-01)

- **Copilot's quota left, from GitHub's billing API**
  ([#121](https://github.com/nickmagruder/agent-bus/issues/121)): with
  `AGENT_BUS_COPILOT_BILLING_TOKEN` set (a fine-grained token with only the
  Plan permission, read), the broker reads this month's Copilot AI-credit
  usage at start, every 30 minutes, and when a task for Copilot waits for
  my approval. Cards and approval DMs then show, for example, "Copilot: 11%
  left in its monthly window, resets Jan 1". Unlike Copilot CLI's local
  data, the billing API counts every surface, PR reviews included; its
  November total matched the billing page. The allowance comes from
  `AGENT_BUS_COPILOT_CREDITS` (default 1,500, Copilot Pro). Without the
  token Copilot stays unknown. Codex's and Copilot's readers now share one
  poller (`src/broker/budget-poller.ts`).

### 0.27.0 (2026-11-30)

- **Every agent-bus tool now needs the session key**
  ([#66](https://github.com/nickmagruder/agent-bus/issues/66), part 2):
  `notify_human`, `ask_human`, `check_inbox`, `wait_for_reply` and
  `register` on an existing session refuse a missing, empty or wrong key
  (`missing_key` / `bad_key`, audited), as the Phase 3 tools already did. So
  one session can no longer post, ask, read replies or rename itself as
  another session of the same platform. The audit log had no keyless calls
  from agents after part 1 (0.24.0) went live, so nothing should break. The
  refusal says where the key is (the startup context or the `register`
  result). `check_inbox` no longer falls back to returning my replies with
  a stale key: a rejected key now gets nothing, with no side effects (from
  the #118 review). Every `register` now returns a key, and the startup
  context tells agents to pass it to every tool.

### 0.26.1 (2026-11-30)

- **Tests no longer time out under a loaded run**
  ([#123](https://github.com/nickmagruder/agent-bus/issues/123)): the store
  migration tests built each old database statement by statement, a sync
  per `CREATE` on Windows, so they ran past Vitest's 5 s limit when the
  machine was busy. They now build it in one transaction (about 20 ms
  instead of up to 490 ms) and check the same things. The Codex app-server
  error test, which started five processes in one test, is now one test
  per case. Test-only; nothing in the broker changed.

### 0.26.0 (2026-11-29)

- **Claude Code reports its own quota left**
  ([#70](https://github.com/nickmagruder/agent-bus/issues/70), part 2):
  the broker can't read Claude Code's plan limits, but a desktop session can,
  with the app's `get_usage` tool. The new `report_usage` tool takes those
  windows (a label of letters, digits and spaces, percent used, reset time)
  and needs the session
  key. Cards and approval DMs then show Claude Code's tightest window,
  marked self-reported and stale after 6 hours. Codex and Copilot sessions
  are refused (the broker reads Codex itself; Copilot is #121). At most 6
  windows and 12 reports per session per hour, and the window name is
  escaped on the DM like any agent's text. The MCP server now reports its
  real version, which had been stuck at 0.19.2.

### 0.25.0 (2026-11-29)

- **Quota left, on agent cards and approval DMs**
  ([#70](https://github.com/nickmagruder/agent-bus/issues/70), part 1):
  the broker reads Codex's rate limits from the Codex app's
  `codex app-server` every 30 minutes, and again when a task for Codex
  waits for my approval. Each `list_agents` card and my approval DM then
  show the platform's tightest window, for example "Codex: 76% left in its
  30-day window, resets Dec 30, 8:13 AM", marked stale after 2 hours.
  Readings live in a new `platform_budget` table (migration 12) and the
  audit log. Claude Code shows as unknown until its sessions can report
  their usage (part 2). Copilot shows as unknown because its only local
  usage data misses PR reviews and VS Code. Nothing routes on quota: I
  still approve every task.

### 0.24.0 (2026-11-29)

- **Phase 1–2 tools take the session key**
  ([#66](https://github.com/nickmagruder/agent-bus/issues/66), first of
  two PRs): `notify_human`, `ask_human`, `check_inbox`, `wait_for_reply`
  and `register` on an existing session now check a `key` when one is
  given, so a session can no longer post, ask or read as another session of
  the same platform by passing a wrong or its own key. Without a key the
  call still works for now: it's audited as `session.keyless` and the
  result (text, and `structuredContent` where the tool has one) tells the
  agent to pass its key. Once the audit log shows no keyless calls for a
  few days, a second PR makes the key required. `check_inbox` keeps
  returning my replies when its key is stale, as before.

### 0.23.1 (2026-11-29)

- **A prompt for an agent-bus tool left waiting pings me**
  ([#107](https://github.com/nickmagruder/agent-bus/issues/107)): Codex
  asks once for each new agent-bus tool, and in the Phase 3 live check it
  sat on that prompt for 40 minutes with nothing in Slack. These prompts
  are now held like any other: if one is still open after the 60 s grace
  period, I get the approval DM, which says the session can't reach me
  through the bus until I answer. Approving it makes the agent-bus call,
  which cancels the DM, so a prompt answered in time stays quiet.
  Read-only agent-bus tools are held too. A tool summary never shows a
  session key: the hook hides `key` arguments and anything shaped like
  one. And the broker now blanks anything shaped like a key in every
  Slack-bound text it stores (posts, edits, held approval DMs), so a key
  an agent writes into a message, a task or its last reply never reaches
  Slack either.

### 0.23.0 (2026-11-28)

- **Posts and edits survive network outages**
  ([#105](https://github.com/nickmagruder/agent-bus/issues/105)): a Slack
  call that gets no answer (offline, DNS, a timeout) or a Slack server
  error (HTTP 5xx) no longer fails after five tries. The post stays queued
  and is retried with a backoff that doubles from 1 s to a 5-minute cap,
  and lanes waiting on the network try again as soon as any post gets
  through. It fails only after 24 hours of failing, counted from its first
  network failure, so time asleep doesn't count. Errors Slack itself
  returns keep their own limit, whatever came before: permanent ones fail
  at once, others after five tries, as do unexpected errors. A post Slack
  accepted but the broker couldn't record fails rather than posting again.
- **DM edits go through the outbox**
  ([#105](https://github.com/nickmagruder/agent-bus/issues/105),
  [#97](https://github.com/nickmagruder/agent-bus/issues/97)): the
  Approved, Expired, Released and similar outcomes on question, task, flag
  and lease DMs are queued in the same transaction as the change they show,
  sent after it commits, retried like posts and kept across a restart. A
  newer edit of the same message replaces one still waiting, and one that
  arrives mid-send goes out next. Schema v11 adds `outbox.edit_ts` and
  `outbox.failing_since`.

### 0.22.4 (2026-11-27)

- **Recovers when Slack's link for clicks and replies sticks**
  ([#106](https://github.com/nickmagruder/agent-bus/issues/106)): if Socket
  Mode isn't `connected` for 5 minutes (after a network loss it could stay
  on `reconnecting` for good while posts still went out), the broker DMs me
  that clicks and replies aren't arriving, then exits with code 1 so the
  launcher restarts it. One DM per outage, even across restarts (sent again
  if the first one failed to post), and one more when it's back, with the
  time span whose clicks were lost. The
  client's ping timeout goes from Slack's 5 s to 15 s, so a slow network
  drops the link less often. A shutdown now exits after 15 s even if Slack
  never finishes closing, with the code it was asked for, so a stuck
  restart can't exit 0 and stop the launcher.

### 0.22.3 (2026-11-27)

- **A session's leases end with it**
  ([#100](https://github.com/nickmagruder/agent-bus/issues/100)): a
  `SessionEnd` hook (Claude Code: exit, `/clear`, `/resume`, logout; Codex:
  a conversation closed, archived or idle 30 minutes) releases the
  session's repo leases at once, so the next session in that repo isn't
  warned off for up to 2 hours. It also drops any held approval DM. Wire
  `SessionEnd` with a 3 s timeout (see Setup); without it, and on Copilot,
  leases lapse as before. A session that comes back after ending (Codex)
  claims again at its next prompt and is told.

### 0.22.2 (2026-11-27)

- **Copilot hears about a broken lease**
  ([#102](https://github.com/nickmagruder/agent-bus/issues/102)): after I
  break a lease, the old holder is told once by whichever comes first: its
  next prompt (Claude Code, Codex), its next claim, or `check_inbox` with
  its key. A claim that tells it doesn't re-take the lease, so a holder
  that missed the news can't silently take it back; claiming again
  afterwards works as before.

### 0.22.1 (2026-11-27)

- **Phase 3 checked live** ([#63](https://github.com/nickmagruder/agent-bus/issues/63)):
  a Claude Code → Codex handoff with a question, a Copilot pool claim,
  task-thread replies, cancel, reminder, expiry, the stuck flag with
  Release, refusals and the digest's Tasks section, recorded in
  [docs/phase-3.md](docs/phase-3.md) ("Live check"). Phase 3 is done.
- Follow-ups from it: Slack posts and edits lost in network outages
  ([#105](https://github.com/nickmagruder/agent-bus/issues/105)), Socket
  Mode stuck reconnecting
  ([#106](https://github.com/nickmagruder/agent-bus/issues/106)), and no
  ping while Codex waits on approval for an agent-bus tool
  ([#107](https://github.com/nickmagruder/agent-bus/issues/107)).

### 0.22.0 (2026-11-23)

- **Repo leases** ([#31](https://github.com/nickmagruder/agent-bus/issues/31)):
  - Repos named in `AGENT_BUS_LEASE_REPOS` (project names) are leased to
    one session at a time. A Claude Code or Codex session that starts there
    claims a free lease and is told it holds it; the holder's activity keeps
    it, and it lapses after 2 hours idle. Copilot claims with `claim_lease`.
    `release_lease` lets go.
  - Leases only warn: a second session is told who holds it and not to
    edit there, and I get a DM with **Break** (once per session and
    holder). Break frees the lease; the old holder hears at its next prompt.
    Only my clicks count.
  - The daily digest lists held leases.

### 0.21.0 (2026-11-23)

- **Tasks in Slack, part 2b** ([#61](https://github.com/nickmagruder/agent-bus/issues/61)):
  - **Stuck tasks:** when the session holding a task shows no sign of life
    for 4 hours (no claim, note or message on the task, and no tool call or
    hook from its session), I get a DM with **Cancel** and **Release**, and
    the task's thread says so. Release (pool tasks only) takes the task from
    that session and opens it to its pool again; Cancel ends it, and both sides get the fixed
    "canceled" notice. If the holder comes back, the flag goes and the DM
    says so.
  - **Unclaimed tasks:** an approved task nobody claims for 24 hours gets a
    DM with **Cancel** and a line in its thread. It keeps waiting if I leave
    it, and the digest lists it. Since 0.44.0 the DM can also re-route it to
    another platform's pool, where it needs my approval again.
  - Only my clicks count; anyone else's is dropped and audited. A click on
    a flag that no longer stands (claimed, closed, holder back) changes
    nothing, and the DM shows where the task went.

### 0.20.0 (2026-11-23)

- **Tasks in Slack, part 2a** ([#61](https://github.com/nickmagruder/agent-bus/issues/61)):
  - A reply I write in a task's thread in `#agents` reaches both sides:
    the task's creator, and whoever holds it (or its named target once I've
    approved it). Agents get it with my other replies, labelled as mine
    (`trust: verified-human`), never in the other-agents list; it needs the
    session key, and like my other replies it can block a Stop. 📥 when
    it's routed, ✅ once every side has read it. It doesn't count toward
    the 20 messages per task. A reply on a closed task isn't passed on;
    the thread says so.
  - The daily digest has a **Tasks** section: how many opened, finished and
    are open, then each task, most urgent first (stuck, needing input,
    awaiting my approval, approved but unclaimed, being worked on, then
    the ones that finished).

### 0.19.2 (2026-11-23)

- **Memory stays private where it should** ([#92](https://github.com/nickmagruder/agent-bus/issues/92)):
  some notes moved from the tracked `memory/` to the gitignored
  `memory/local/`; the broker-restart
  note keeps only the lesson and points at this README. `CLAUDE.md` now
  imports both memory indexes, and `AGENTS.md` tells every agent to read
  them at the start of a session.

### 0.19.1 (2026-11-22)

- **AI review on every PR** ([#90](https://github.com/nickmagruder/agent-bus/issues/90)): the
  agent that opened a PR requests its review right away, from the best
  reviewer available, never the author, per clankers `standards/git.md`.
  `AGENTS.md`, `CONTRIBUTING.md` and the README say so in place of "Copilot
  reviews every PR"; the review table in `docs/going-public.md` notes it's
  superseded. The `main` ruleset no longer requests a Copilot review
  automatically: local agents orchestrate reviews.
- `AGENTS.md` checks clankers first and points to its rules instead of
  restating them. Agent memory moves into a tracked `memory/` folder
  (`memory/local/`, gitignored, for IDs and local paths), replacing the old
  rule that kept it out of the repo.

### 0.19.0 (2026-11-22)

- **Task delivery** ([#60](https://github.com/nickmagruder/agent-bus/issues/60)):
  - `check_inbox` and `wait_for_reply` take the session key and then also
    return task offers, messages and notices from other agents. They come
    in their own section and arrays, each labelled with its sender and
    `trust: untrusted` (or `agent-bus` for notices), never as mine. Without
    the key they say how many task items wait.
  - Each approved, unclaimed pool task is offered once to each session in
    its pool. `wait_for_reply` takes `task` to wait for one task.
  - `send_message` carries messages between a task's creator and the
    session working on it, at most 20 per task, with the size and secret
    checks, mirrored into the task's thread.
  - The Stop hook hands over the fixed task notices (approved, canceled,
    input-required, completed, failed, rejected) within its cap, never
    offers or messages.

### 0.18.0 (2026-11-22)

- **Tasks in Slack** ([#61](https://github.com/nickmagruder/agent-bus/issues/61), part 1):
  - Each new task DMs me with **Approve** and **Cancel**, one reminder
    after 2 h, and expiry after 8 h.
  - The DM shows the title, sender and target and the brief (cut at 2,500
    characters). It warns, with how to start one, when no session that
    could take the task was seen in 2 h.
  - Only my clicks count: anyone else's, or a bot's, is dropped and
    audited. Approving gives a named target its "approved" notice;
    canceling cancels the task.
  - Each task gets a thread in `#agents`, with every move mirrored there
    (at most 40 lines). The creator's and the claimer's session threads get
    a line. Agent text is escaped, quoted and cut.
- Posts can reply under another post (migration 9), which task threads use.

### 0.17.0 (2026-11-22)

- **`claim_task` and `update_task`** ([#59](https://github.com/nickmagruder/agent-bus/issues/59), part 2):
  - A named target or a pool member claims an approved task. Of two racing
    claims one wins, and the other is told who has it; a pool in another
    project can't be claimed.
  - The holder adds progress notes (marking it as active), asks its creator
    (`input-required`, with a note), completes with a result of text and up
    to 10 `https:` links, fails with a reason, or gives the task back.
  - A named target can reject (with a reason) before claiming; only the
    creator can cancel.
  - Notes, results and links get the size and secret checks; other link
    schemes are refused.
  - Each move queues a fixed notice for the other side (input-required,
    completed, failed or rejected to the creator; canceled to the holder),
    delivered with #60.
- `create_task` takes `for_task`: a session working on several tasks must
  say which one a sub-task belongs to.

### 0.16.0 (2026-11-22)

- **`create_task` and `list_tasks`** ([#59](https://github.com/nickmagruder/agent-bus/issues/59), part 1):
  - A task goes to a named Claude Code or Codex session on another
    platform, or to any session of a platform in a project (Copilot only
    as a pool). It waits 8 h for my approval before the target sees it.
  - The parent is the task the caller holds. A third hop, a loop back to
    an earlier creator, more than 10 new tasks per session per hour, more
    than 3 open per target from one platform, or more than 5 awaiting
    approval per creator platform are refused.
  - Text over the size limits, or holding anything token-shaped, is
    refused, and nothing is stored or audited with it.
  - `list_tasks` shows only what a session may see; a hidden task gets
    the same error as an unknown one. Agent-written text is labelled
    `trust: untrusted` and quoted.
  - Both tools need the session key.
- Tasks can't be approved yet: the Slack Approve button comes with #61.

### 0.15.0 (2026-11-22)

- **`list_agents` and agent cards** ([#58](https://github.com/nickmagruder/agent-bus/issues/58)):
  cards of other sessions seen in the last 2 hours (a tool call or any
  hook counts), on every platform, at most 50, filtered by project or
  platform. A card is platform, project, branch, purpose and last seen;
  never a key, key hash, app session ID or Slack thread. Needs the
  session key, the first tool that does (#65). Branch and purpose are
  labelled as the agent's own words and quoted, so neither can forge a card.
- `register` warns when no session has used the project before, so a typo
  can't send a pool task nowhere (grilling Q13), or when the name can't be a
  project at all.

### 0.14.0 (2026-11-22)

- **Phase 3 records** ([#57](https://github.com/nickmagruder/agent-bus/issues/57)), migration 8:
  `tasks` (A2A `contextId`, parent and hops, named or pool target, holder,
  state, result artifact, approval with expiry, Slack thread, stuck and
  waiting flags), `task_messages` (agent or me, never both), `task_inbox`
  pointers and `leases`. No tools use them yet (#58 onward).
- Task state changes are compare-and-swap, so of two racing claims one
  wins; a claim needs my approval, a late call from a former holder can't
  close a re-claimed task, and a canceled or expired approval cancels the
  task. Impossible moves are refused, and every change is audited without
  message bodies.
- Task states are short lowercase names mapped to the A2A v1.0
  `TASK_STATE_*` enums in one place (D8, settled).

### 0.13.0 (2026-11-22)

- **Per-session secret key** ([#65](https://github.com/nickmagruder/agent-bus/issues/65)), the first
  Phase 3 piece. `SessionStart` context and `register` (new session) hand
  the session a key; each new one replaces the last, and the broker stores
  only its hash (migration 7). `register` with an existing session and its
  current `key` swaps the key; without a key it still updates the purpose
  but returns none, so a same-platform session can't take another's key.
  `requireKeyedSession` refuses a missing, wrong or other session's key
  (`missing_key`, `bad_key`) and audits it, for the Phase 3 tools to use.
  It guards the MCP tools, not a local process with shell access and the
  platform token (see "Per-session keys" under Security model).
- `session.key_issued` audit events (source only, never the key).

### 0.12.9 (2026-11-22)

- Phase 2 is done: the last live checks passed
  ([#25](https://github.com/nickmagruder/agent-bus/issues/25)). A Slackbot message in `#agents` is
  dropped as a bot message, and the daily digest posts once a day.
  `docs/phase-2.md`, `docs/design.md` and the status table record it, and
  Phase 3 can start. Checking that agents pick up the `UserPromptSubmit`
  bus ID moves to [#82](https://github.com/nickmagruder/agent-bus/issues/82).

### 0.12.8 (2026-11-22)

- **Change guards synced from clankers** (clankers#40): the scripts are now
  copies of the canonical version in
  [clankers `templates/change-guards/`](https://github.com/nickmagruder/clankers/tree/main/templates/change-guards), with this repo's test
  folders in `scripts/change-guards.config.ts`. They now also flag `skipIf`/`runIf`
  and `.concurrent` focus or skip.
- **Agent-dev checklist** ([#75](https://github.com/nickmagruder/agent-bus/issues/75)): lint fails on
  warnings and adds type-aware promise rules; `npm run knip` checks unused
  files, exports and dependencies; CI change guards fail on focused or
  skipped tests, suppression comments and net-removed assertions (override
  with a `Test-guard: <reason>` commit line) and warn above about 400
  changed lines; CI reports test coverage.
- Dependabot waits 3 days before proposing a release; devDependency patch
  PRs auto-merge once their own dependency review and `check` pass; a new
  `dependency-review` workflow fails PRs that add a high or critical
  advisory.
- The README version line had drifted (0.6.5); it now matches
  `package.json`.

### 0.12.7 (2026-11-20)

- `docs/phase-3.md`: Phase 3 research results
  ([#56](https://github.com/nickmagruder/agent-bus/issues/56)). The A2A v1.0.0 shapes the records will follow, a
  separate labelled list per sender in `structuredContent`, and 13
  injection test cases posted on the tasks issues. Leaves one decision open:
  how task states are spelled (D8).

### 0.12.6 (2026-11-20)

- **Stop-hook heading** ([#71](https://github.com/nickmagruder/agent-bus/issues/71)): "Nick replied in
  Slack" only when the hand-over holds a message or answer from Nick. An
  expiry alone now reads as an agent-bus update (not a message from Nick)
  telling the agent to go with its stated default; a reply plus an expiry
  says both.

### 0.12.5 (2026-11-19)

- `docs/phase-2.md`: live results on Claude Code, Codex and Copilot
  ([#25](https://github.com/nickmagruder/agent-bus/issues/25)). Copilot honours progress notifications past
  its 180 s timeout; Codex ends every call at 300 s, and a reply sent after
  that still arrives. The hold limit stays at 150 s for every app. Found
  [#71](https://github.com/nickmagruder/agent-bus/issues/71) (the Stop hook's heading for an expiry alone).

### 0.12.4 (2026-11-19)

- **`AGENT_BUS_HOLD_SECONDS`** ([#68](https://github.com/nickmagruder/agent-bus/issues/68)): an optional
  setting (30-900 s) that raises the `ask_human`/`wait_for_reply` hold limit,
  so the live check ([#25](https://github.com/nickmagruder/agent-bus/issues/25)) can show whether progress
  notifications keep a call alive past Codex's 300 s and Copilot's 180 s
  timeouts. Unset keeps 150 s; the broker logs the limit when it's set.

### 0.12.3 (2026-11-19)

- `docs/phase-3.md`: the Phase 3 plan (cross-platform tasks and handoffs):
  agent cards, tasks in A2A shapes, delivery through the inbox, Slack task
  threads, safety rules, the seven decisions (settled, then refined by a
  grill-me review: 24 more decisions, D3 and D7 amended) and the work
  breakdown (#56-#63, #31, #64-#66).

### 0.12.2 (2026-11-19)

- **Trust labels reach every app** ([#64](https://github.com/nickmagruder/agent-bus/issues/64)):
  Codex and VS Code Copilot show the model only a tool result's
  `structuredContent`, so the "from Nick, verified by agent-bus" wording in
  the text never reached them. Messages and question outcomes now carry
  `from` / `trust` there (`nick` / `verified-human`, or `agent-bus`), with a
  `note` explaining them, and the results' guidance (`next`: wait again, go
  with your default, pass your session ID) is there too.

### 0.12.1 (2026-11-19)

- **No reply lost to a cancel racing the answer** ([#50](https://github.com/nickmagruder/agent-bus/issues/50)):
  if an agent cancels `ask_human` or `wait_for_reply` (Esc) in the instant
  the broker answers it, the cancel now puts the replies or question outcome
  that call took back in the inbox, for the agent's next call. Only a cancel
  within 500 ms of the answer counts: later ones (the SDK also cancels calls
  it already finished when Esc is pressed) leave a read answer delivered.

### 0.12.0 (2026-11-19)

- **No approval DMs for read-only tools** ([#27](https://github.com/nickmagruder/agent-bus/issues/27)):
  prompts for tools that only read no longer DM me: Claude Code's `Read`,
  `Glob`, `Grep`, `LS`, `WebFetch`, `WebSearch` and similar; MCP tools whose
  name starts with a read verb (`get`, `list`, `read`, `search`, `find`,
  `fetch`, `describe`, `view`) with no write word after it (`and`, `or`,
  `create`, `replace`, `delete`, `send`, …); the browser tab listing; and
  browser screenshots and zooms, from the call's own `action` argument (the
  hook now sends `toolAction` for `computer` tools). Claude's notification
  for the same prompt is skipped too. Shell commands, edits and anything
  else still DM, and a read-only prompt never cancels a held DM.

### 0.11.0 (2026-11-18)

- **Approval DMs wait 60 s** ([#28](https://github.com/nickmagruder/agent-bus/issues/28)):
  a permission prompt's DM is held for a grace period and dropped if the
  session moves on first (a later hook event, or an agent-bus call from it),
  so prompts I answer in the app don't buzz Slack. Claude's
  `permission_prompt` notification for the same prompt joins the held DM; a
  new prompt replaces it. Held DMs are stored (schema v6, `held_pings`), so
  one whose time ran out while the broker was off goes out at start, unless
  it's over 15 minutes old. The 2-minute throttle still applies. Wiring
  `PostToolUse` (Codex `PreToolUse`) cancels faster.

### 0.10.5 (2026-11-19)

- **Stop-hook replies are delivered at least once** ([#41](https://github.com/nickmagruder/agent-bus/issues/41)):
  replies handed to a Stop hook get ✅ only when the next `Stop` arrives with
  `stop_hook_active`, the app's proof it kept the agent going. If a `Stop`
  without it, a new prompt or a session start comes first, the block never
  reached the agent and the replies go back to the inbox, to be handed over
  again. Before, a hook that gave up after the response was written lost
  them.

### 0.10.4 (2026-11-19)

- **Cancelled held calls end** ([#48](https://github.com/nickmagruder/agent-bus/issues/48)):
  cancelling `ask_human` or `wait_for_reply` (Esc) now ends the broker's
  hold at once, and the call takes nothing, so a reply that comes later
  waits for the next call instead of vanishing. Before, the hold ran for up
  to 150 s and could take the reply. Stopping the broker answers held calls
  with `pending` first, so agents aren't left waiting out their tool timeout.

### 0.10.3 (2026-11-19)

- Tests for held calls across a broker restart and a client disconnect
  ([#26](https://github.com/nickmagruder/agent-bus/issues/26)): the question
  and any reply survive a restart and reach `wait_for_reply`; a closed
  connection ends the hold at once. They found that a cancelled held call
  keeps holding and can take a reply the agent never sees
  ([#48](https://github.com/nickmagruder/agent-bus/issues/48)).

### 0.10.2 (2026-11-18)

- `scripts/mcp-call.ts` calls any agent-bus tool with a platform token from
  the environment and prints the result, for live tests when a session's own
  MCP connection is down ([#30](https://github.com/nickmagruder/agent-bus/issues/30)).

### 0.10.1 (2026-11-18)

- The 15-minute question reminder DM now shows the session's name and
  platform icon, like the question itself
  ([#29](https://github.com/nickmagruder/agent-bus/issues/29)).

### 0.10.0 (2026-11-18)

- **Merged PRs in the digest** ([#24](https://github.com/nickmagruder/agent-bus/issues/24)):
  with `AGENT_BUS_DIGEST_REPOS` set (for example to the clankers repo), the
  daily digest lists PRs merged into their default branch since the last
  digest, right after questions: title, link, author, and the agent when the
  PR carries its marker (Claude Code footer, Codex task link, Copilot's own
  account). Public repos need no token; set a read-only
  `AGENT_BUS_GITHUB_TOKEN` for private ones. If GitHub can't be reached, the
  section is skipped and logged; if it returns more than one pass can read,
  the digest says older PRs weren't listed. Each digest's window starts where
  the last one ended, so no PR falls between two. The digest tick is now
  async, and a slow GitHub call can't post a slot twice.

### 0.9.0 (2026-11-18)

- **Daily digest** ([#23](https://github.com/nickmagruder/agent-bus/issues/23)):
  at 08:00 local the broker posts to `#agents` what happened since the last
  digest: open questions and those that expired, `fyi` notifications grouped
  by session, and the sessions seen, in that order; a long digest ends with
  a count of what didn't fit. A digest missed while the broker was off is
  sent once at start, each day at most once, including across DST changes;
  nothing to report means no post. `fyi` text is now stored for it (schema
  v5, `digest_items`).

### 0.8.0 (2026-11-18)

- **Bus ID on the first prompt** ([#22](https://github.com/nickmagruder/agent-bus/issues/22)):
  a `UserPromptSubmit` hook re-adds the session's bus ID as context until the
  broker can tell the agent has it (the sign-in race, where `SessionStart`
  ran before the broker was up). Delivered means: the agent used the ID in an
  MCP call (`session.used`), or a response carrying it was written within
  1 s (`hook.context_delivered`, `fast`), or 3 slower ones were. A written
  response alone isn't proof: the hook may have timed out. All of it resets
  at each `SessionStart` the broker sees. `SessionStart` still always adds the
  ID. The prompt text is never sent. Wire the new hook for Claude Code and
  Codex (not yet verified live on either app).
- README: the `Stop` row describes the Slack-reply block; the example `Stop`
  hook timeout is 30 s (the hook now waits up to 15 s).

### 0.7.0 (2026-11-18)

- **Stop-hook inbox check** ([#21](https://github.com/nickmagruder/agent-bus/issues/21)):
  when a Claude Code or Codex session is about to stop and I've replied in
  Slack, its `Stop` hook prints `{"decision":"block"}` with my replies (up to
  5, labelled as mine) as the reason, marks them delivered (`stop_hook`) and
  reacts ✅. With `stop_hook_active`, it blocks again only for newer replies;
  once the agent stops after our block, I get the usual "waiting for you"
  post. Loop guard: 6 blocks per session per hour, then replies wait for
  `check_inbox`. Copilot replies are never taken by a Stop hook.
- Replies count as delivered (✅) only once the hook response is written; if
  the hook gave up first, they go back to the inbox. The Stop hook waits up
  to 15 s (was 3 s). Taking the replies and auditing the block commit
  together.
- "Waiting for you" posts say how many of my replies the agent hasn't read.

### 0.6.5 (2026-11-18)

- `docs/going-public.md` is done: step 7 merged in CrashMap and esri-exporter (CrashMap is now MIT-licensed), Scorecard has run on `main`, and the remaining follow-ups are linked as issues

### 0.6.4 (2026-11-18)

- `docs/going-public.md`: step 7 (repo standards for CrashMap and esri-exporter) recorded with its PRs, decisions and follow-ups; step 4's Copilot check ticked
- The vendored `code-review` skill now says it is a vendored copy of the clankers `pr-review` skill, not the canonical one

### 0.6.3 (2026-11-18)

- Work is tracked on the
  [AI Orchestration board](https://github.com/users/nickmagruder/projects/5)
  (with clankers); `AGENTS.md` says to add new issues to it.
- `.github/skills/code-review` synced from the canonical clankers
  `skills/pr-review`.
- `docs/going-public.md`: boards and clankers standards recorded; code-notes
  keeps its worktree flow; clankers merges after a Copilot review.

### 0.6.2 (2026-11-18)

- Repo is public: secret scanning with push protection, Dependabot alerts
  and security updates, private vulnerability reporting; squash-only merges;
  a ruleset on `main` (PR and passing `check` required, no force pushes,
  automatic Copilot review).
- Git hooks via husky (set up by `npm install`): lint-staged (ESLint,
  Prettier, markdownlint) then the gitleaks scan on pre-commit;
  `scripts/commit-msg.ts` checks commit messages. `.githooks/` and the
  `core.hooksPath` step are gone. New dev dependencies: `husky`,
  `lint-staged`, `markdownlint-cli2`.
- `.nvmrc` (Node 24); `engines` is `>=24 <25`. `npm run check` includes
  markdownlint (`npm run lint:md`).
- CI actions on current majors, pinned by commit SHA; `gitleaks-action` v3.
  New workflows: CodeQL (TypeScript and Actions, `security-extended`) and
  OpenSSF Scorecard; Dependabot version updates for npm and Actions.
- Copilot review setup: `.github/copilot-instructions.md`, path-scoped
  security instructions, and a `code-review` skill adapted from
  `mattpocock/skills` (MIT).
- GitHub issues track the work: phase labels and milestones, issue forms
  (bug, task), a PR template.

### 0.6.1 (2026-11-18)

- Docs for going public: README rewritten for new readers (why, how it
  works, status, security model, Slack app and per-app setup, project
  structure); `docs/design.md` holds the overall design, moved from my
  private config repo; machine-specific paths replaced.
- MIT `LICENSE`, `SECURITY.md` and `CONTRIBUTING.md`.
- `docs/going-public.md`: plan for going public and the repo standards that
  follow (tooling, Copilot review, GitHub issues).

### 0.6.0 (2026-11-18)

- `ask_human`: agents ask me a question by DM, with buttons for up to five
  options and a free-text reply in the DM's thread; a pointer goes in the
  session thread. The call waits up to 150 s (with progress heartbeats),
  then returns `pending`; `wait_for_reply` waits again, for one question or
  for anything new. A `default_action` is required.
- First answer wins (button or reply); later or foreign clicks get an
  ephemeral note. The DM is edited to show the outcome.
- One reminder DM at 15 minutes; at the timeout (default 60 minutes) the
  question expires and the agent is told to take its own default. Reminders
  and expiries survive a restart.
- Questions count as urgent notifications for the caps; at most three open
  per session.
- Schema v4: `questions`, `inbox.question_id`, `outbox.blocks`. Nested
  store transactions join the outer one.
- Needs **Interactivity** turned on in the Slack app for the buttons.

### 0.5.0 (2026-11-18)

- Phase 2 starts: my Slack replies reach agents. A reply in a session's
  thread (or under an urgent DM it sent) goes to the session's inbox;
  `check_inbox` hands it to the agent, labelled as sent from my own Slack
  account. Sender gating: only `SLACK_USER_ID`; everything else is dropped
  and audited without its text. Slack retries are idempotent.
- Reactions show progress: 📥 queued, ✅ read by the agent.
- Schema v3: `inbox` table. Plan: [docs/phase-2.md](docs/phase-2.md).

### 0.4.2 (2026-11-17)

- `install-task.ps1 -Restart` / `-Uninstall`: stop the hidden launcher by
  process ID and wait for it before stopping the broker.
  `Stop-ScheduledTask` returns before the launcher has exited, so the old
  launcher could see its broker die and try to restart it.

### 0.4.1 (2026-11-17)

- No approval DM for agent-bus's own tools: asking me to approve an agent's
  message to me was noise, and Codex asks on every MCP call. Recorded in the
  audit log as `own_tool`.
- `install-task.ps1 -Restart` (and `-Uninstall`) stop the task's broker
  process too, not just the launcher.
- Codex and Copilot live results recorded in `docs/phase-1.md`: all three
  apps verified.

### 0.4.0 (2026-11-17)

- Start at login: `scripts/install-task.ps1` (current-user scheduled task)
  and `scripts/run-broker.ps1` (launcher that restarts after a crash).
- `--log-to-file`: daily JSON-lines logs in `<data dir>\logs`, kept 14 days;
  Bolt and Socket Mode warnings go there too. Uncaught errors exit 1 (the
  launcher restarts); an invalid environment or a busy port exits 78 (it
  doesn't), with a clear "port in use" message.
- Agent text is converted from Markdown to Slack mrkdwn after escaping.
- Approval DMs summarise MCP and other tools by their first short
  arguments; argument names that look like secrets or bodies are skipped.
- New sessions go straight to `#agents` when the bot isn't in
  `#proj-<project>`, so `register` reports the channel actually used.
- "Slack connecting" logs at info, not warn.
- README token command works in Windows PowerShell 5.1.
- Live test on Claude Code recorded in `docs/phase-1.md`.

### 0.3.0 (2026-11-17)

- Hook CLI (`src/cli/hook.ts`) and `POST /hook`: `SessionStart` gives each
  Claude Code / Codex session its bus ID as context; `PermissionRequest` (and
  Claude's `permission_prompt` notification) DMs me with the command;
  `Stop` posts "waiting for you" in the session thread. Per-session
  throttles; hooks never return allow/deny or block.
- Sessions found by the app's own session ID; announced in Slack lazily on
  their first thread post (schema v2 migration).
- `register` accepts a hook-minted session ID; sessions created by hooks
  don't count against the hourly `register` cap.
- Removed the Phase 0 spike: `src/spike/`, its tests, the repo `.mcp.json`,
  `.claude/settings.json`, `.codex/` and `.github/hooks/` wiring, and the
  `spike:server` script. Local `spike-logs/` deleted.

### 0.2.0 (2026-11-17)

- Phase 1 broker core (`src/broker/`): Socket Mode connection, per-channel
  persisted post queue with rate-limit handling, hardened MCP endpoint with
  `register` and `notify_human`, SQLite store with an append-only audit log,
  progress-heartbeat helper for long tool calls.
- Per-platform bearer tokens (`AGENT_BUS_TOKEN_CLAUDE` / `_CODEX` /
  `_COPILOT`) identify the caller; `SLACK_USER_ID` sets where urgent DMs go.
- Guard moved to `src/shared/guard.ts` and extended to map tokens to platforms.
- Agent text is escaped before posting, so it can't trigger `@channel`
  mentions or disguise links.
- New dependencies: `@slack/bolt` (Socket Mode and, from Phase 2, buttons)
  and `@slack/web-api` (posting with rate limits surfaced to the queue).
  SQLite uses Node's built-in `node:sqlite`.

### 0.1.1 (2026-11-17)

- Phase 0 results for Claude Code and Codex recorded in `docs/spikes/phase-0.md`.
- Spike `hold` tool takes `heartbeatSeconds` (progress or log notifications).
- `src/spike/stdio-bridge.ts`: stdio MCP server that forwards to the HTTP
  spike server, as a fallback for clients that can't use HTTP.
- Copilot hook commands use absolute paths so they work from Copilot's own
  working copies.

### 0.1.0 (2026-11-17)

- Scaffold: TypeScript run by Node 24 directly, Vitest, ESLint, Prettier,
  GitHub Actions CI with gitleaks, pre-commit secret scan.
- Phase 0 spike tools: local MCP echo server (`whoami`, `hold`) with Host,
  Origin and bearer-token checks; hook logger with armable Stop-block and
  permission-wait tests; per-app wiring for Claude Code, Codex and Copilot.
- `jiti` dev dependency: lets ESLint load its TypeScript config file.
