# Cross-project sessions

Status (2026-12-24): **design, waiting for Nick's approval; nothing is built**.
Issue: [#301](https://github.com/nickmagruder/agent-bus/issues/301). Related:
leases on another repo ([#279](https://github.com/nickmagruder/agent-bus/issues/279)),
native workers ([#177](https://github.com/nickmagruder/agent-bus/issues/177)).
Code references are to `main` at `0ef5efd`.

## Problem

A session sees pool tasks only for its own platform and project. One worker
that serves every repo therefore registers one session per project, which costs
a Slack card and a `list_tasks` call for each, and a key for each in its context.

## Design in short

- `register` takes `scope: "all"`. The session keeps its ID, project, channel
  and thread, and gains one flag.
- The flag widens one rule: a pool task matches on platform alone, instead of
  platform and project. Approval, named targets and keys work as they do now.
- The broker works out the project a session is working in from the task it
  holds. No second copy is stored.

`scope: "project"` turns the flag off. Leaving `scope` out of a refresh keeps
the current value, so updating a purpose can't change it. The result returns
the scope: an older broker may ignore the argument, so a worker checks for
`"all"` before it relies on it.

`project: "*"` is not used, because `projectSlug` turns it into `misc`
(`src/shared/session-id.ts`), the same as any unusable name.

## The four open questions

### 1. Does a claim move the session, or create a child?

**Recommendation: neither.** The claim sets the task's holder, as today
(`src/broker/tasks.ts:789-826`), and the task's project comes from the task.

- **Moving the session** doesn't fit: the project is part of the session's ID,
  and its channel is chosen once, when it is created
  (`src/broker/service.ts:1590-1612`). Changing the project alone would leave
  an ID, a channel and a thread that disagree with it.
- **A child session** brings back a second key for the agent to hold, and the
  app's hooks would still report to the parent. `claimForWorker` isn't a
  precedent: it creates no session. `registerWorker` does
  (`src/broker/service.ts:666`), for a new process that the broker starts and
  gives its own key. Here the same process carries on.

### 2. Can it hold more than one lease?

**Recommendation: yes, with no new broker limit.** Leases are stored per repo,
and any session can already claim several by name (issue #279,
`src/broker/mcp.ts:1022-1028`). One task at a time stays a worker rule.

What changes is the default when `repo` is left out. Today it is the session's
project, which for a root session is `misc`. For a cross-project session it
becomes the project of the one open task it holds. With no open task, or more
than one, the call is refused and asks for `repo`. `release_lease` follows the
same rule, so after closing its task a worker must name the repo; the refusal
lists the leases it still holds.

**Alternative:** allow one lease per cross-project session. It would block a
task that edits two repos, and limit these sessions more than ordinary ones.

### 3. Where do lease-break notices go?

**Recommendation: to the session, through the routes that exist.** The issue
says the hook delivers them for the working folder's repo. The code keys them
by session: `takeBrokenNotice` looks up breaks by session ID
(`src/broker/leases.ts:319`). It is called from the prompt hook
(`src/broker/leases.ts:108`), `claim_lease` and `check_inbox`
(`src/broker/mcp.ts:836`).

The gap in today's workaround is that the hook knows only the home session,
while the leases belong to the extra ones. If the worker refreshes its **home**
session with `scope: "all"`, using that session's ID and key, the leases and
the hook share one session and the gap closes.

A long turn has no prompt, so the worker still calls `check_inbox` before each
commit and `claim_lease` before each push. A break is told once, to whichever
call asks first, and all of them now reach the same agent.

After a session ends and resumes, only its own project's lease is taken back
automatically. For other repos it is told to claim again
(`src/broker/leases.ts:150-170`), which is the safer result here.

**Alternative:** send notices by folder. A root folder has no repo, and two
sessions in one repo would hear each other's notices.

### 4. Does `list_agents` with a project include them?

**Recommendation: yes.** `project: X` returns sessions in X and live
cross-project sessions, still narrowed by `platform` when that is given. Each
card gains `scope`, and `workingIn`: the projects of the open tasks it holds.
The caller can then tell an idle root worker from one busy elsewhere.

The approval DM's "no session was seen" warning uses the same query
(`src/broker/task-slack.ts:827-845`), so it stops warning when a cross-project
worker is live. Without this it would tell Nick to start a worker he already has.

**Alternative:** a separate `include_cross_project` argument. Every caller
asking "is a worker polling for X?" would have to know about it, and one that
didn't would get a wrong answer.

## Security

**What it can newly see.** Approved, unclaimed pool tasks for its own platform
in every project, with their full briefs, in `list_tasks` and as inbox offers.

**What stays closed:**

- Other platforms' tasks, tasks awaiting approval, tasks named to another
  session, and tasks another session holds. An unknown ID and a hidden task
  still get the same answer (T7).
- Its own platform's rule on creating tasks, its caps, and Nick's replies to
  other sessions.
- Repos and shell access: the broker grants none, and a lease is advisory.

**This is not a new privilege.** `register` accepts any project name from any
holder of the platform token (`src/broker/service.ts:637-650`), so a session
can already reach each pool by registering there. The flag makes that one step
and visible: it is audited, and shown on the Slack card and in `list_agents`.

**What does change is concentration.** One key now reaches every pool on its
platform, instead of one pool each. The key itself works as before: tied to one
session and platform, replaced on every `register`, never logged. Changing
scope on an existing session needs its current key.

**Refused for broker-started workers.** A `worker` session belongs to one task,
so `scope: "all"` is refused there even if its tool policy is ever loosened.

**Briefs from several projects share one context.** A malicious brief in one
project could try to steer work in another. Root workers have this risk today.
Approval by Nick, or by the fixed review rules, stays the control, and briefs
stay labeled as untrusted.

**One check would break if left alone.** `loopsBack` stops a session from
handing a sub-task to a pool that holds the creator of a task further up the
chain (`src/broker/tasks.ts:1414-1435`). It compares projects. A cross-project
creator sits in `misc`, so the loop would be missed and its own work could come
back to it. The check must treat that creator as a member of every pool on its
platform. It runs when the sub-task is created, so `claim_task` must repeat it
for a cross-project caller, in case the flag was turned on afterwards.

## Changes and tests

A migration is needed: schema 21 to 22 adds
`cross_project INTEGER NOT NULL DEFAULT 0` to `sessions`. Existing sessions
stay as they are. No other table changes. As with any schema change, going back
to an older broker means restoring a backup.

| Done when                                                     | Change                                                                                                                                                     | Tests                                                                                                                                                                                                                                                                                                               |
| ------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Register as cross-project; see and claim every project's pool | `register` and `reregister`; one shared rule used by `visibleTasks`, `aimedAt`, `canSee`, `offerPoolTasks` and the offer re-check in `toItem`; `loopsBack` | Sees and claims in two projects; not another platform's, unapproved, named or held tasks; both forms of the visibility rule agree; offers dropped after the scope is turned off; two claims, one winner; loop refused at creation and at claim; worker refused; wrong key changes nothing; migration keeps old rows |
| Lease, Slack thread and card use the task's project           | Lease default from the held task; `workingIn` on the card; name on Slack posts                                                                             | Default with zero, one and two open tasks; explicit `repo` still wins; break notice reaches the home session by prompt, claim and inbox; post name before, during and after a task                                                                                                                                  |
| `list_agents` by project includes them                        | `sessionsSeenFiltered` and `noRecipientGap`                                                                                                                | Found for any project, only on its platform, only while live; no false "no session" warning; cards carry no task ID or title                                                                                                                                                                                        |
| clankers root mode drops the extra sessions                   | `skills/work-bus-tasks/SKILL.md`, and an ADR replacing 0008                                                                                                | Live check: one root worker claims a task in each of two repos                                                                                                                                                                                                                                                      |

**Slack.** Each task already has its own thread in `#agents`, whose first post
names the target project (`src/broker/task-slack.ts:250` and `:990`). Claims,
notes and results go there whoever holds the task, so that part needs no
change. `notify_human` posts go to the session's own thread. The design keeps
them there and shows the task's project in the post's name while exactly one
task is open, for example "Codex · agent-bus".

**Busy pools.** `list_tasks` returns the 50 most recently changed tasks
(`src/broker/tasks.ts:65`), and each inbox read returns 10 task items. Those
limits now cover every project together. They are enough for today's volume; the
worker keeps reading its inbox while items remain.

## Pull requests

Sizes are estimates of changed lines, tests and docs included.

1. **Scope and claiming (about 450).** Migration, `register`, the shared pool
   rule, `loopsBack`, audit entry. This includes everything security-relevant,
   so it gets the fullest review.
2. **Finding and working (about 350).** `list_agents`, the approval warning,
   lease defaults, Slack post name. It needs PR 1.
3. **clankers (about 150).** Root mode and the new ADR, once both are released
   and the live broker runs them. Until then root workers keep today's method.

Each agent-bus PR is a minor version. A live check follows PR 2.

## Decisions for Nick

1. **Which projects does "all" cover?** Suggested: every project on the bus, as
   the issue asks. Root mode today leaves out practice repos and folders outside
   the root. With "all", a worker would see their pool tasks and has to leave
   them, while the approval DM would count it as available for them. The
   alternative is a list of allowed projects in the broker's settings: stricter,
   about 80 more lines, and one more list to keep current.
2. **Where should a root worker's `notify_human` updates appear?** Suggested:
   its one thread in `#agents`, named for the task's project. The alternative is
   the task's thread, which keeps updates beside the task, but a reply there
   reaches the task's creator as well as the worker.
