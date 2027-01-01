# Dispatcher

Status (2026-12-29): **steps 1 to 7 of the build order are built**, and dispatch is
off by default (`AGENT_BUS_DISPATCH`). The live Windows check of steps 5 and 6 is
still to do, and step 7 hasn't run against real PRs. Nick has answered
the five open questions, and "(Q1)" and so on point to the answers under
"Decisions" at the end. Issue: [#189](https://github.com/nickmagruder/agent-bus/issues/189).
Related: read-only workers ([#177](https://github.com/nickmagruder/agent-bus/issues/177)),
typed reviews ([#200](https://github.com/nickmagruder/agent-bus/issues/200)),
cross-project sessions ([#301](https://github.com/nickmagruder/agent-bus/issues/301)),
[task usage](task-usage.md). Code references are to `main` at `dc8d49d`.

Today an LLM session, the Orchestrator, both decides what should be done and
does the bookkeeping: it reads quotas, picks a platform, creates the task, and
notices when nobody takes it. The dispatcher is the second half, as ordinary
broker code.

## Design in short

- **A module in the broker** (`src/broker/dispatcher.ts`) with a 30-second tick,
  built like `ReviewRouter`. No new process, and no model calls.
- **The Orchestrator queues work items.** Each has a brief, a priority, what it
  depends on, and the platforms it may run on, with a model and effort for each.
- **The dispatcher picks one of those platforms by quota**, creates a normal bus
  task there, and follows it. It never picks a platform that isn't listed.
- **Every task still waits for Nick's click.** The dispatcher can't approve,
  start a worker, or take work from a session that has claimed it.
- **It works only while an Orchestrator holds the lock**, which moves from a
  local file into the broker.
- **It starts in shadow mode**: it records what it would have done and creates
  nothing, so its choices can be compared with the Orchestrator's first.

## What the log shows

Issue 189 has 18 logged entries from 2026-12-07 to 2026-12-21, numbered here in
the order they were posted. Several have been solved since.

| Entry | By hand                                                                    | Now                                                                              |
| ----- | -------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| 1     | Chose a platform by quota; found an open task whose PR had already merged  | Dispatcher: scoring, closed-PR check                                             |
| 2, 3  | Approved tasks sat unclaimed until Nick prompted a session                 | Partly solved by #301; dispatcher: claim window                                  |
| 4     | Split out #192, a DM when nobody can take a task                           | Built                                                                            |
| 5     | Read four quota sources; rerouted; needed a Trust click; canceled old work | Quota is in `list_quota`; dispatcher: scoring, withdrawal. The Trust click stays |
| 6     | A review went to an over-quota platform; review comments had no owner      | First part built for typed reviews (#314). Second: see "Left out"                |
| 7     | Swept worktrees and branches                                               | See "Left out"                                                                   |
| 8     | Target refused for too many open tasks, none its own                       | Dispatcher: counts in every decision                                             |
| 9     | Create failed with a connection reset; checked by hand, then retried       | Dispatcher: idempotent queueing                                                  |
| 10    | Canceled two tasks past the hard stop and moved them                       | Nick can re-route (#202); dispatcher: re-route                                   |
| 11    | Quota checks and a three-task pilot (#242)                                 | Pilot still open; it doesn't turn on automatic dispatch                          |
| 12    | Matched sessions to issues; one depended on another                        | Dispatcher: dependencies                                                         |
| 13    | Listed the gaps in quota readings                                          | Built (#265), except that the broker can't poll Claude                           |
| 14    | Answered workers' questions before they reached Nick                       | Stays with the Orchestrator                                                      |
| 15    | Two approved reviews unclaimed for over 12 minutes                         | Built for typed reviews (#314, #315); dispatcher: claim window                   |
| 16    | Worked out quota balances by hand                                          | Balances are in `list_quota`; dispatcher: scoring                                |
| 17    | Cost guess of 40 points was about 80; approval late; branch behind twice   | History built (#273); dispatcher: uses it. Branch updates stay with the author   |
| 18    | Compared four quotas against the 90% stop                                  | Dispatcher: scoring                                                              |

**What this supports.** Choosing by quota (entries 1, 5, 9, 10, 16, 17 and 18)
and unclaimed work (2, 3 and 15) come up again and again, so both are worth
automating.

**What it doesn't.** The log is too thin to settle these, so the design picks a
cautious default and shadow mode collects the evidence:

- **Which model and effort suit which work.** One entry compares a cost guess
  with the result. There is no basis for an automatic table.
- **The timeouts.** Only entries 15 and 17 give minutes, and all three waits were
  for reviews.
- **Retries.** No entry describes a failed task that was tried again. The rule
  below comes from clankers, not from the log.
- **Dependencies and priorities.** One entry (12) and none.

## Who does what

| Stays with the Orchestrator                               | Moves to the dispatcher                               |
| --------------------------------------------------------- | ----------------------------------------------------- |
| Breaking work down and writing briefs                     | Keeping the queue, in order                           |
| Priorities and dependencies                               | Holding an item until its dependencies are accepted   |
| Which platforms suit an item; model and effort on each    | Choosing among them by quota and queue room           |
| A cost estimate when there's no history                   | Looking up the history; reserving quota for open work |
| Checking results, then accepting an item                  | Reporting results, stalls and refusals                |
| Answering workers' questions, or passing them to Nick     | Noticing that an approved task isn't claimed          |
| What to do after a second failure, or a failed edit       | One retry of read-only work                           |
| Proposing to cancel or reassign work that someone started | Withdrawing its own tasks that nobody has claimed     |

Nick keeps every approval, every worker start, breaking the lock, and anything
outward-facing. Typed reviews keep their own router: the dispatcher never picks
a reviewer, as the Orchestrator may not either.

## What already exists

| Need                    | Reused                                                                                     |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| Assignment and approval | `create_task` with `mode`, `model`, `effort`, type, tier and issue; the approval DM        |
| Limits                  | `TASK_LIMITS` (`src/broker/tasks.ts:50`), including 3 open per target and 5 awaiting Nick  |
| Tick and restart        | The pattern of `ReviewRouter` (`src/broker/review-router.ts:285`)                          |
| Ranking                 | The shape of `rankReviewCandidates` (`src/broker/review-router.ts:81`): pure, with reasons |
| Quota                   | `Budget.refresh`, `platform_budget` and its history, the balances behind `list_quota`      |
| Cost                    | The medians behind `list_task_usage`, which need three observed attempts                   |
| Reach                   | `noRecipientGap` (`src/broker/task-slack.ts:988`), root workers (#301), the unclaimed DM   |
| Notices                 | The fixed-text notices a task's creator already gets                                       |
| Workers                 | **Spawn Read-Only** and `WorkerSupervisor`, with their caps, unchanged                     |
| Lock                    | The lease pattern: lapses after 2 idle hours, and Nick can **Break** it. It's a new table  |

New: a queue, a scoring function, the tick, and the lock.

## Alternatives

| Option                                    | For                                                          | Against                                                                                       |
| ----------------------------------------- | ------------------------------------------------------------ | --------------------------------------------------------------------------------------------- |
| **A. Module in the broker** (recommended) | Same transaction as the task; tested pattern; no new secrets | More code in the broker; a bug there can affect Slack                                         |
| B. Separate process using the MCP tools   | Can't crash the broker                                       | Needs its own identity and key, a second thing to keep running, and races every state change  |
| C. Keep it in the Orchestrator's prompt   | Nothing to build                                             | The state today: costs model tokens, and stops noticing when its turn ends                    |
| D. A workflow engine or job queue         | Retries and timers ready-made                                | A second store beside SQLite; no notion of approval or quota; against "keep the broker small" |

**A**, because each decision reads the queue, the quota and the target's open
tasks, then creates a task. In the broker that is one SQLite transaction. B has
to handle a change between each step.

If the shadow results don't beat C, stop after step 4 of the build order. The
lock and queue are still useful alone.

## Queue

A new table, `work_items`, not new states on `tasks`. A task has one target, and
its approval expires after 8 hours. An item can wait for days, and can lead to
more than one task. Not chosen: a `queued` task state, which would add a state
A2A doesn't have and make every task query handle it.

| Field                            | Notes                                                                                   |
| -------------------------------- | --------------------------------------------------------------------------------------- |
| `id`, `request_id`               | `request_id` comes from the caller. Sending it again returns the same item (entry 9)    |
| `created_by`, `lock_epoch`       | The session and the lock term it was queued under                                       |
| `title`, `brief`, `project`      | The limits and secret check of `create_task`, applied when queued                       |
| `mode`, type, tier, `issue_ref`  | As on a task. Mode here only makes rules stricter (below)                               |
| `routes`                         | One to four: `{ platform, model?, effort?, estimate? }`                                 |
| `priority`                       | 1 to 3; oldest first within each. Nothing already dispatched is interrupted             |
| `depends_on`                     | Items that must be `accepted` first. They must exist already, so there can't be a cycle |
| `pr`                             | Optional repo and number, for the closed-PR check. Never read out of the brief          |
| `state`, `reason`, `reason_code` | Below. `reason` is broker text, never an agent's                                        |

`work_item_tasks` links an item to each task made for it, with the scores behind
the choice. A task's own state stays in `tasks` and is never copied.

### States

| From         | To           | When                                                                                          |
| ------------ | ------------ | --------------------------------------------------------------------------------------------- |
| `queued`     | `dispatched` | The dispatcher creates a task                                                                 |
| `queued`     | `dispatched` | The Orchestrator marks it as being done outside the bus, once its shadow decision is recorded |
| `queued`     | `held`       | The Orchestrator holds it, or its PR is merged or closed                                      |
| `dispatched` | `reported`   | Its task completes, or the Orchestrator says outside work is finished                         |
| `dispatched` | `queued`     | A retry or re-route, once the old task is closed                                              |
| `dispatched` | `held`       | A failure or refusal that isn't retried, nobody claims it, or its PR is merged or closed      |
| `held`       | `dispatched` | Its open task is claimed late or Nick re-routes it, or it's being done outside the bus        |
| `held`       | `queued`     | The Orchestrator releases it (below)                                                          |
| `reported`   | `accepted`   | The Orchestrator checked the result                                                           |
| `reported`   | `held`       | The Orchestrator rejected it                                                                  |

**An item never has two open tasks.** Releasing a `held` item withdraws its
unclaimed task in the same transaction. If the task was claimed first, the release
is refused and the item goes to `dispatched`. Canceling an item also withdraws
its unclaimed task, pending or approved, in the same transaction. A claimed task
goes on, and its outcome no longer changes the item.

| State        | Meaning                                                                                 |
| ------------ | --------------------------------------------------------------------------------------- |
| `queued`     | Waiting for a dependency, quota, room or the lock. `reason_code` says which             |
| `dispatched` | Has one open task, or is being done outside the bus                                     |
| `reported`   | The worker says it's finished. Nobody has checked                                       |
| `accepted`   | The Orchestrator checked it. Only this releases items that depend on it                 |
| `held`       | The dispatcher won't act until the Orchestrator does. A task may still be open          |
| `canceled`   | Withdrawn, from any state before `accepted`. A claimed task isn't stopped by this alone |

`completed` alone doesn't release dependents, because it's a worker's claim, and
checking results is the Orchestrator's job.

### Tools

Four, each needing the session's key. `orchestrator_lock` is open
to any session; only the lock holder can use `queue_work` and `update_work`.
`list_work` shows other sessions the state and reason, not the brief.

- `orchestrator_lock`: take, or release.
- `queue_work`: one item, by `request_id`.
- `update_work`: accept, hold, release, cancel, change priority or routes, or
  mark an item as being done outside the bus.
- `list_work`: items, the last decision for each, and why others are waiting.

## Assignment

On each tick, and when an item, a task or the lock changes, the dispatcher takes
items in order and applies these steps:

1. **Lock.** With no live holder, create nothing.
2. **Dependencies.** All must be `accepted`.
3. **Writers.** At most three `workspace_edit` items at once, and one per project.
   An item counts while it has an open task, whatever its state, and while it's
   `reported` or being done outside the bus. So a late claim, a canceled item whose
   worker is still going, and a worker fixing its own PR all count. The Orchestrator's rules also allow a second writer in a repo
   with its own worktree. The broker can't check that, so the first version
   doesn't allow it.
4. **Approvals.** At most three of its tasks may wait for Nick at once, leaving
   room for others under the cap of five.
5. **Refresh.** Ask for a new reading for any listed platform whose reading is
   over 15 minutes old, or has a window that has reset since. A wrong choice was
   once made on an old one (#286).
6. **Score** the routes and create a task on the best, in one transaction that
   checks steps 1 to 4 again.

Today's clankers rule uses a bus task only when a session is known to be polling,
and otherwise hands Nick a brief to paste. With the dispatcher, the claim window
covers that case, and step 8b of the build order changes the rule.

If no route fits, the item stays `queued` with the reason for each route and the
earliest reset time.

The task's creator is the item's `created_by`, so the hourly limit, notices and
audit entries apply as for `create_task`. A new lock holder can take an item over
("Handover"). An `ACTOR` value for the
dispatcher marks the entry.

### Scoring

A pure function, `scoreRoutes`, returns the ranked routes and why others were
skipped. It applies the rules in clankers `standards/orchestrator.md`, which the
Orchestrator works out by hand today. For each quota window of a platform:

```text
fits:    used now + recent rate × hours to reset + open estimates + cost
         stays under the hard stop
balance: quota left − open estimates − cost − time left in the window
         (each as a percentage; `list_quota` already gives left − time left)
```

A route must fit in every window. Its score is its lowest balance, and the
highest score wins.

- **Hard stop:** 95%, or 90% for a `hard` item whose window won't reset before it
  ends. A `hard` item is assumed to take five hours. The tier stands in for the
  clankers cost classes C3 and C4, which the broker doesn't know.
- **Also skipped:** a platform with a full queue, and a route already tried. Two
  cases may use the last task's route again when no other fits: the retry of a
  failed `read_only` task, and an item the Orchestrator released from `held`.
  Neither uses a route Nick moved the task away from, unless he moved it back and
  the last task ended there. If he moved it to a platform that `routes` doesn't
  list, add that route (`update`) before releasing the item. Without it, a release
  can still withdraw the open task and leave the item `queued` as
  `no_eligible_route`.
- **Unknown quota** ranks after every known one, and the decision says so.
- **Ties:** the earlier reset, then a platform with a session seen recently that
  can claim the task, then the order of `routes`. Being seen is only a tie-break:
  in entry 15 a live session didn't claim.
- **Cost:** the median for the same platform, model, effort, type and tier, if
  `list_task_usage` has one. Otherwise the route's estimate. Otherwise unknown,
  which is said, and the item may not run beside another of unknown cost on that
  platform.
- **Open estimates** are those of the platform's other open items. They count in
  full until the task closes. The rules say to count shared use once, but the
  broker can't tell how much of a reading came from one task when several run.
  This counts some use twice and errs on the safe side: the one comparison we
  have was wrong by half in the other direction (entry 17).

Work nobody queued, such as a session Nick started, shows only in the
readings. Reviews keep their simpler 80% rule.

### Model and effort

The Orchestrator sets them for each route, because they differ by platform and
follow from what the work needs. The dispatcher passes them on unchanged. They
bind only a worker the broker starts; in an app session they are a request, and
`task_attempts` records what was used. A default table by type and tier can come
later, once `list_task_usage` has medians to base it on.

### The Orchestrator's own platform

It's scored like the others, with no handicap. If it wins, the dispatcher
creates a normal task for that platform, which waits for Nick's approval like
any other (Q3, changed 2026-12-29, built in 0.61.0,
[#455](https://github.com/nickmagruder/agent-bus/issues/455)). `claim_task`
refuses a task's own creator, so another session on that platform has to take
it.

Shadow mode records such a win as `would_dispatch`, and live mode creates the
task. Decisions recorded before 0.61.0 still read
as `hold_own_platform`, and the Orchestrator can still hold an item by hand
with the reason `own_platform`.

## Timeouts and retries

All times are constants in one place, like `REVIEW_THRESHOLDS`.

| Waiting for      | Limit             | Then                                                                                |
| ---------------- | ----------------- | ----------------------------------------------------------------------------------- |
| Nick's approval  | 8 hours, as today | `held`. It isn't asked again unless the Orchestrator releases it                    |
| A claim          | 15 minutes        | A notice to the Orchestrator. The task stays open                                   |
| A claim          | 45 minutes        | If another route fits, the task is withdrawn and tried there, which asks Nick again |
| A silent holder  | 4 hours, as today | The existing stuck notice. The dispatcher never takes back claimed work             |
| Input            | None              | As today: the creator gets the notice                                               |
| The Orchestrator | 2 idle hours      | The lock lapses and nothing new is created                                          |

The 45 minutes is longer than the longest gap between polls of a worker running
clankers' `work-bus-tasks` (44 minutes). A shorter limit would withdraw tasks that
a polling worker was about to take. Both claim times are guesses to check in
shadow mode. The window starts at the task's `open_since`, so a task that
a worker gives back, or that Nick releases, gets a full one. Time before the
broker started doesn't count, so a restart starts the window again. If no other route
fits, the item becomes `held` and its task stays open
for a late claim.

Withdrawing and claiming are compare-and-swap updates on the same row, so one
wins. A worker that loses gets the normal "canceled" answer.

**Retries.** An item gets two tasks that someone claimed, at most.

- A failed `read_only` task is tried once more, on another route if one fits, or
  else on the same one.
- A failed `workspace_edit` task makes the item `held`. It may have left a branch
  or half an edit, and someone has to look first.
- A second failure makes the item `held`, for Nick through the Orchestrator.
- A task Nick cancels, or doesn't approve in time, makes the item `held`. The
  dispatcher never answers a refusal by asking on another platform.

**Nick's Re-route.** It moves the same task to another platform and back to
`pending`. The item becomes `dispatched` and follows the task: the link records the
new platform, and the old route counts as tried. If the platform isn't in `routes`,
its estimate is unknown.

**Closed PRs.** If an item names a PR in a repo the broker can already read, and
that PR is merged or closed, an unclaimed task is withdrawn and the item is
`held`. For a claimed one the Orchestrator gets a notice, once, and the task goes
on. Other sessions' tasks aren't touched. A PR that can't be read changes nothing.

## Orchestrator lock

Step 1 (#405) stores the holder, epoch, acquisition and activity timestamps
and any outstanding approval request in one row. Steps 3 to 7 built the queue
operations below.

- **Taking it** is one compare-and-swap that also raises the epoch.
- **Every decision checks it.** `queue_work`, `update_work` and the tick compare
  holder and epoch in their own transaction before they queue, create, withdraw,
  retry or re-route. A session that lost the lock can't change the queue.
- **Recording an outcome doesn't need it.** When a task is claimed, completes, fails
  or expires, its item is updated even with no live lock. A failure that would be
  retried makes the item `held` instead.
- **It lapses** after 2 hours without activity, as leases do. Release and Nick's
  **Break** in Slack end it at once. After a **Break**, the next taker needs Nick's
  click; otherwise the session Nick stopped could take it straight back.
- **It grants little:** queueing work that Nick must still approve, and reading and
  messaging on other sessions' open items ("Handover"). It isn't a trust level. Briefs from the holder stay `untrusted`, and typed review tasks
  from it can be refused, an option Nick noted on #200.
- **A free lock needs no click** (Q2). Slack gets a post with **Break**.
  A lock someone holds can't be taken; it has to lapse, be released or be broken.

Call `orchestrator_lock(session, key, action: "take")` with the current key.
Only `held` grants ownership. Save the returned epoch. Retrying take while
holding the lock returns that same epoch. A busy response identifies the
holder. Release with `action: "release"` and the exact epoch. A stale term
cannot release a later one, even if the same session took both. The
`orchestrator` field of `list_agents` shows the live holder or null and epoch.

After Break, the first caller gets `approval_required`. Nick's Allow button
grants that specific request. Retry take to learn the result. Requests time
out after ten minutes or on key rotation. The click requirement survives
timeouts and restarts. Session activity renews only live terms.

### Handover

A new holder is often a new session, so it must be able to finish what the last one
started.

- **It can read** the brief, tasks and results of every open item. The tasks' own
  rule (`canSee`, creator and holder only) gets this one exception, which ends with
  the lock.
- **It gets the notices** for those tasks from then on, and a list of the open items
  when it takes the lock. The task's creator still gets its own.
- **It can message** on those tasks, so it can answer a worker's question.
  Replies go to the task's creator, as today, and also to the current holder if
  there is one.
- **`queued` items wait** until it releases each one, so nobody dispatches a brief
  they haven't read. Releasing sets `created_by` and the epoch to the new holder, so
  the hourly limit and the rule against claiming your own task follow the session
  that decided.
- **`dispatched` items carry on.** Their tasks keep their creator. The new holder has
  to take an item over in the same way before it's retried or re-routed; until
  then a failure makes it `held`.
- **`reported` and `held` items** wait for the new holder to accept, reject or
  release them.

The file stays as the fallback while the broker is off. While both exist, the
prompt takes the file first, then the bus lock.

## Failures and restarts

Everything is in SQLite. Open estimates and counts are worked out from rows each
time, so nothing has to be rebuilt.

| Event                               | Result                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| Broker stops between steps          | Creating the task and linking it are one transaction: both happened, or neither                                                                   |
| Broker starts                       | One tick at once. A claim window counts from the later of the task's `open_since` and the start, since nobody could claim while it was off        |
| A worker run dies with the broker   | `reconcile` fails its task as today. The retry rule then applies                                                                                  |
| The caller loses the answer         | It sends the same `request_id` again                                                                                                              |
| Quota can't be read                 | Unknown, ranked last                                                                                                                              |
| An item's PR can't be read          | Logged and counted as open; read again after 10 minutes                                                                                           |
| Orchestrator's turn or session ends | Open tasks go on and their outcomes are recorded. Results wait for it, or for the next holder. Once the lock lapses, no retry or re-route happens |
| One item throws                     | Logged; the others go on. After three ticks in a row it's `held` with `internal_error`                                                            |
| Slack is down                       | Tasks are created and their DMs are queued, as today; the limit of three waiting stops a flood                                                    |
| Older broker after the migration    | It refuses the newer schema, as today; going back means restoring a backup                                                                        |

**Turning it off.** `AGENT_BUS_DISPATCH` is `off` (default), `shadow` or `on`.
**Break** stops new dispatch at once, without a restart, until Nick allows the next
taker. Neither affects
tasks that exist.

## Security

The dispatcher adds reach, not authority. What must hold:

1. **It never approves.** It isn't given `TaskSlack` or the approval method. Its
   tasks start as `pending`, like any other, and `auto_approved` stays for typed
   reviews only.
2. **It never starts a worker.** The spawn click still sets what a worker may do,
   and `mode` stays advice. In an item, `workspace_edit` only adds limits. An
   item that says `read_only` gets no extra trust; at worst it gets one retry,
   which Nick has to approve.
3. **It decides on fields, not text.** Briefs, results and notes are stored,
   escaped and shown. Nothing in them is read to pick a platform, state or PR.
4. **A worker can't steer it far.** Saying `completed` releases nothing. Saying
   `failed` gives at most one more task.
5. **Self-reported quota is untrusted.** A false figure from `report_usage` can
   move work between the listed routes. It can't add one or skip approval.
6. **No new identity or secret.** The tools use the session key. Briefs get the
   same secret check as tasks. Audit entries hold IDs, codes and scores, no text.
7. **The lock holder can read and message more than today:** the briefs and results
   of open items another holder queued, and messages on their tasks. It's the only
   new access, it ends with the lock, and what it reads or sends is still another
   agent's text.
8. **Existing limits still apply**, including one level of sub-tasks: a dispatched
   task counts as if the Orchestrator had created it.

**One click for the listed routes (Q1).** Today a move to another
platform needs a new approval. That protects Nick, but it's also a stall: a
re-route at night waits until morning. Step 9 adds an extra button on a
dispatched task's DM, **Approve with fallbacks**, beside **Approve**. The DM lists
each platform, model and effort. The click covers that exact brief, project and
list, for one claim and one retry, until the 8-hour limit; any edit cancels it. It
never covers starting a worker. This does widen what one click means, so it's the
last step, and everything before it works without it.

## Left out

- **Waking an idle app session.** No supported way exists. Root workers that poll
  and workers the broker starts are the answers to entries 2 and 3.
- **Tracking review comments** (entry 6). It needs its own data about GitHub, and
  the PR's author already watches its PR. One entry isn't enough to design from.
- **Sweeping worktrees and branches** (entry 7). It deletes files, needs git in
  every repo, and has nothing to do with tasks. It belongs in clankers.
- **Updating a branch that is behind** (entry 17). The author's job; the broker
  has no write access to code.
- **Dispatch with no Orchestrator**, or on a schedule. The Orchestrator is
  attended by rule.
- **Starting edit workers.** That is
  [#179](https://github.com/nickmagruder/agent-bus/issues/179).

## Build order

Each step is one PR with its tests and docs, and a minor version. Sizes are
estimates of changed lines. Migrations start at schema 23, or the next free one.

| Step | Issue                                                                                                                                            | What                                                                                                                                                                                                                          | Lines | Needs                                                                                 | Main tests                                                                                                                                                                                                                                                                             |
| ---- | ------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1    | [#405](https://github.com/nickmagruder/agent-bus/issues/405)                                                                                     | Lock: table, `orchestrator_lock`, lapse, **Break**, holder in `list_agents`                                                                                                                                                   | 450   | None                                                                                  | Two takers, one wins; lapse; an old epoch is refused; after a break, no taker without a click; restart; migration                                                                                                                                                                      |
| 2    | [#406](https://github.com/nickmagruder/agent-bus/issues/406)                                                                                     | `scoreRoutes`: a pure function, not used yet                                                                                                                                                                                  | 350   | None                                                                                  | Tables of cases from entries 10, 16, 17 and 18; unknown, stale and many windows; 95% and 90%; ties                                                                                                                                                                                     |
| 3    | [#407](https://github.com/nickmagruder/agent-bus/issues/407)                                                                                     | Queue: tables, `queue_work`, `update_work`, `list_work`                                                                                                                                                                       | 500   | 1                                                                                     | Same `request_id` twice; every state change; dependencies; secrets refused; other sessions don't see the brief; handover in every state                                                                                                                                                |
| 4    | [#408](https://github.com/nickmagruder/agent-bus/issues/408)                                                                                     | Shadow mode: the tick records decisions and creates nothing                                                                                                                                                                   | 400   | 2, 3                                                                                  | No task is ever created; reasons recorded; restart; one bad item doesn't stop others                                                                                                                                                                                                   |
| 5    | [#409](https://github.com/nickmagruder/agent-bus/issues/409)                                                                                     | Live dispatch: creates tasks, on the Orchestrator's own platform too                                                                                                                                                          | 450   | 4 and its results, #312, [#455](https://github.com/nickmagruder/agent-bus/issues/455) | Always `pending`; limits; a change between score and create; no lock, no task; an outcome after the lock lapses; a release racing a claim; the writer limit with a late claim and with claimed work canceled; handover with open tasks, including a worker's question; Nick's Re-route |
| 6    | [#410](https://github.com/nickmagruder/agent-bus/issues/410)                                                                                     | Claim window, withdrawal, retries                                                                                                                                                                                             | 450   | 5                                                                                     | Claim against withdrawal; a task given back; broker off during the window; failed edit is held; Nick's cancel is final                                                                                                                                                                 |
| 7    | [#411](https://github.com/nickmagruder/agent-bus/issues/411)                                                                                     | Closed-PR check                                                                                                                                                                                                               | 250   | 5                                                                                     | Merged, closed, unreadable; claimed tasks untouched                                                                                                                                                                                                                                    |
| 8    | 8a: [clankers#295](https://github.com/nickmagruder/clankers/issues/295), 8b: [clankers#296](https://github.com/nickmagruder/clankers/issues/296) | clankers, in two PRs. 8a, before the shadow run: take the bus lock and queue work as well as dispatching by hand, marking each item as done outside the bus. 8b: dispatch through the queue, and an ADR updating its ADR 0005 | 200   | 8a: 4. 8b: 6, live check                                                              | clankers' own checks                                                                                                                                                                                                                                                                   |
| 9    | [#412](https://github.com/nickmagruder/agent-bus/issues/412)                                                                                     | **Approve with fallbacks** (Q1)                                                                                                                                                                                               | 450   | 6                                                                                     | Any edit cancels it; an unlisted platform is refused; no worker starts; expiry; one retry                                                                                                                                                                                              |

**As built in step 5:**

- The transaction that creates the task also checks that the chosen route is still
  on the item. If the routes changed after the scores, the next tick scores again.
- A refusal that passes with time, such as the hourly limit or five open approvals,
  leaves the item `queued` with `waiting_limit`. Any other makes it `held` with
  `task_refused`.
- An item whose stored routes can't be used counts as one that throws: after three
  ticks it's `held` with `internal_error`.
- An item that was queued under an earlier lock term isn't dispatched until the new
  holder releases it (`waiting_release`).

**As built in step 6:**

- The claim times and the limit of two claimed tasks are `CLAIM_WINDOW` in
  `src/broker/dispatch-tasks.ts`. The tick checks them, so they run only with
  dispatch `on` and a live lock. With dispatch off or in shadow mode, a failed
  task makes its item `held`.
- The 15-minute notice is a task notice, `unclaimed`, to the lock holder. It's sent
  once per window and dropped if someone claims the task before it's read.
- At 45 minutes, "another route fits" means one the item hasn't tried, by the same
  scoring as a new choice. A platform that is full or out of quota doesn't fit.
- Creating the next task and withdrawing the unclaimed one are one transaction. If a
  worker claimed the task first, nothing changes. If the next task would have to wait
  for a limit, such as three tasks waiting for Nick or the hourly task limit, the
  unclaimed one stays open until there is room.
- Items whose window ended are scored with the queued ones, in the queue's order.
- Only the retry of a failed read may use a route again, and only the one that just
  failed: never one nobody claimed, or one Nick moved the task away from and didn't
  move it back to.
- An item from an earlier lock term isn't retried or re-routed: it becomes `held`
  until the new holder releases it.
- An item with two claimed tasks can't be dispatched again, even after a release:
  it goes back to `held`. Queue new work instead.

**As built in step 7:**

- Each tick checks the PRs before it follows up claims or scores anything, so it
  runs only with dispatch `on` and a live lock. The repos it may read are those in
  `AGENT_BUS_REVIEW_REPOS` and `AGENT_BUS_DIGEST_REPOS`; a PR anywhere else is
  never looked up.
- A PR that was open, or couldn't be read, is read again after 10 minutes, since
  GitHub allows 60 reads an hour without a token. So a task may stay open that
  long after its PR closes.
- Withdrawing the task and holding the item (`pr_closed`) are one transaction, which
  reads the lock, the item and the task again after the PR was read. If a worker
  claimed the task first, it goes on.
- Queued work on a merged or closed PR becomes `held` before it gets a task. A held
  item's task that is still open for a late claim is withdrawn too.
- Releasing such an item holds it again while its PR is closed. If the work is still
  needed, queue it again without the PR.
- The notice for a claimed task is `pr-closed`. Each lock holder gets it once per
  task, also after a restart, and it's dropped if the task ends before it's read.
- A task from an earlier lock term isn't withdrawn, claimed or not: the new holder
  gets the notice. Once the holder releases the item, the next check withdraws the
  task if nobody has claimed it.

**After steps 4 and 8a, stop and look.** Run shadow mode for two Orchestrator blocks or
20 decisions, whichever is later. Compare each choice with the Orchestrator's, and
record approval and claim times of the real tasks. Go on to step 5 if most
differences are ones the Orchestrator agrees with, and set the claim times from
the data.

A live check on Windows follows steps 5 and 6: a task approved and claimed, one
withdrawn and re-routed, and a broker restart with items in every state.

## Decisions

Nick answered these on 2026-12-26, and changed Q3 on 2026-12-29.

| #   | Question                                                                                       | Decision                                                                                               |
| --- | ---------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Q1  | May one click approve a task for a list of platforms shown on the DM?                          | Yes, as a separate button, **Approve with fallbacks**, built last. Until then each re-route asks again |
| Q2  | Does taking a free Orchestrator lock need a click?                                             | No: a Slack post with **Break**, and a click only after a **Break**                                    |
| Q3  | If the Orchestrator's own platform wins, hand the item back, or allow same-platform bus tasks? | Allow them, reviews included (built in 0.61.0, #455). First answer: hand it back                       |
| Q4  | Should dispatch pause at night, or when Nick is away?                                          | No setting: at most three tasks wait for approval, and the lock lapses after 2 idle hours              |
| Q5  | Build it now, or finish the open worker checks (#312) first?                                   | Steps 1 to 4 now, since they start nothing. Step 5 after the shadow results and #312                   |
