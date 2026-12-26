# Dispatcher

Status (2026-12-26): **proposed; nothing here is built or approved**. Parts that
wait on an answer from Nick are marked "Proposed (Q1)" and so on; the questions
are at the end. Issue: [#189](https://github.com/nickmagruder/agent-bus/issues/189).
Related: read-only workers ([#177](https://github.com/nickmagruder/agent-bus/issues/177)),
typed reviews ([#200](https://github.com/nickmagruder/agent-bus/issues/200)),
cross-project sessions ([#301](https://github.com/nickmagruder/agent-bus/issues/301)),
[task usage](task-usage.md). Code references are to `main` at `cde5ae2`.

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
| Tick and restart        | The pattern of `ReviewRouter` (`src/broker/review-router.ts:271`)                          |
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

```text
queued ──> dispatched ──> reported ──> accepted
  ^            │  │            │
  │ retry or   │  └──> held <──┘ rejected by the Orchestrator
  └─ re-route ─┘        │
  ^─────────────────────┘ released by the Orchestrator
```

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

Four, each needing the session's key. Only the lock holder can use the first
three. `list_work` shows other sessions the state and reason, not the brief.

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
3. **Writers.** At most three `workspace_edit` items dispatched at once, and one
   per project. The Orchestrator's rules also allow a second writer in a repo
   with its own worktree. The broker can't check that, so the first version
   doesn't allow it.
4. **Approvals.** At most three of its tasks may wait for Nick at once, leaving
   room for others under the cap of five.
5. **Refresh.** Ask for a new reading for any listed platform whose reading is
   over 15 minutes old. A wrong choice was once made on an old one (#286).
6. **Score** the routes and create a task on the best, in one transaction that
   checks steps 1 to 4 again.

Today's clankers rule uses a bus task only when a session is known to be polling,
and otherwise hands Nick a brief to paste. With the dispatcher, the claim window
covers that case, and step 8 of the build order changes the rule.

If no route fits, the item stays `queued` with the reason for each route and the
earliest reset time.

The task's creator is the session that queued the item, so its hourly limit,
notices and audit entries apply as for `create_task`. An `ACTOR` value for the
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
- **Also skipped:** a platform with a full queue, and a route already tried.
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

`create_task` refuses a task for the creator's own platform
(`src/broker/tasks.ts:1382`). Leaving that platform out of the scoring would hide
the best choice whenever it has the most quota left.

**Proposed (Q3):** it's scored like the others. If it wins, no task is created;
the item becomes `held` with the reason `own_platform`. The Orchestrator starts a
session in its own app and marks the item as being done outside the bus, and its
estimate counts until it closes. The refusal stays.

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
shadow mode. If no other route fits, the item becomes `held` and its task stays open
for a late claim.

Withdrawing and claiming are compare-and-swap updates on the same row, so one
wins. A worker that loses gets the normal "canceled" answer.

**Retries.** An item gets two tasks that someone claimed, at most.

- A failed `read_only` task is tried once more, on another route if there is one.
- A failed `workspace_edit` task makes the item `held`. It may have left a branch
  or half an edit, and someone has to look first.
- A second failure makes the item `held`, for Nick through the Orchestrator.
- A task Nick cancels, or doesn't approve in time, makes the item `held`. The
  dispatcher never answers a refusal by asking on another platform.

**Closed PRs.** If an item names a PR in a repo the broker can already read, and
that PR is merged or closed, an unclaimed task is withdrawn and the item is
`held`. A claimed one gets a notice only. Other sessions' tasks aren't touched.

## Orchestrator lock

Today it's a file on one machine that sessions agree to respect. It becomes a
one-row table: holder, epoch, when it was taken, when it was last seen active.

- **Taking it** is one compare-and-swap that also raises the epoch.
- **Every write checks it.** `queue_work`, `update_work` and the tick compare
  holder and epoch in their own transaction, so a session that lost the lock
  can't change the queue afterwards.
- **It lapses** after 2 hours without activity, as leases do. Release and Nick's
  **Break** in Slack end it at once.
- **It grants little:** queueing work that Nick must still approve. It isn't a
  trust level. Briefs from the holder stay `untrusted`, and typed review tasks
  from it can be refused, an option Nick noted on #200.
- **A new holder doesn't inherit a running queue.** Queued items from an earlier
  epoch wait until the new holder releases each one, so nobody dispatches a brief
  they haven't read.
- **Proposed (Q2):** a free lock needs no click. Slack gets a post with **Break**.
  A lock someone holds can't be taken; it has to lapse, be released or be broken.

The file stays as the fallback while the broker is off. While both exist, the
prompt takes the file first, then the bus lock.

## Failures and restarts

Everything is in SQLite. Open estimates and counts are worked out from rows each
time, so nothing has to be rebuilt.

| Event                               | Result                                                                                                              |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Broker stops between steps          | Creating the task and linking it are one transaction: both happened, or neither                                     |
| Broker starts                       | One tick at once. Claim times count from the later of approval and start, since nobody could claim while it was off |
| A worker run dies with the broker   | `reconcile` fails its task as today. The retry rule then applies                                                    |
| The caller loses the answer         | It sends the same `request_id` again                                                                                |
| Quota can't be read                 | Unknown, ranked last                                                                                                |
| Orchestrator's turn or session ends | Open tasks go on. Results wait in its inbox. Once the lock lapses, no retry or re-route happens                     |
| One item throws                     | Logged; the others go on. After three ticks in a row it's `held` with `internal_error`                              |
| Slack is down                       | Tasks are created and their DMs are queued, as today; the limit of three waiting stops a flood                      |
| Older broker after the migration    | It refuses the newer schema, as today; going back means restoring a backup                                          |

**Turning it off.** `AGENT_BUS_DISPATCH` is `off` (default), `shadow` or `on`.
Breaking the lock stops new dispatch at once, without a restart. Neither affects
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
7. **Existing limits still apply**, including one level of sub-tasks: a dispatched
   task counts as if the Orchestrator had created it.

**Proposed (Q1): one click for the listed routes.** Today a move to another
platform needs a new approval. That protects Nick, but it's also a stall: a
re-route at night waits until morning. The proposal is an extra button on a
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

| Step | What                                                                              | Lines | Needs                       | Main tests                                                                                                     |
| ---- | --------------------------------------------------------------------------------- | ----- | --------------------------- | -------------------------------------------------------------------------------------------------------------- |
| 1    | Lock: table, `orchestrator_lock`, lapse, **Break**, holder in `list_agents`       | 450   | Q2                          | Two takers, one wins; lapse; an old epoch is refused; break; restart; migration                                |
| 2    | `scoreRoutes`: a pure function, not used yet                                      | 350   | None                        | Tables of cases from entries 10, 16, 17 and 18; unknown, stale and many windows; 95% and 90%; ties             |
| 3    | Queue: tables, `queue_work`, `update_work`, `list_work`                           | 500   | 1                           | Same `request_id` twice; every state change; dependencies; secrets refused; other sessions don't see the brief |
| 4    | Shadow mode: the tick records decisions and creates nothing                       | 400   | 2, 3                        | No task is ever created; reasons recorded; restart; one bad item doesn't stop others                           |
| 5    | Live dispatch: creates tasks; own-platform hold                                   | 450   | 4 and its results, #312, Q3 | Always `pending`; limits; a change between score and create; no lock, no task                                  |
| 6    | Claim window, withdrawal, retries                                                 | 450   | 5                           | Claim against withdrawal; broker off during the window; failed edit is held; Nick's cancel is final            |
| 7    | Closed-PR check                                                                   | 250   | 5                           | Merged, closed, unreadable; claimed tasks untouched                                                            |
| 8    | clankers: the Orchestrator's rules use the tools, and an ADR updates its ADR 0005 | 200   | 5, live check               | clankers' own checks                                                                                           |
| 9    | **Proposed (Q1):** Approve with fallbacks                                         | 450   | 6, Q1                       | Any edit cancels it; an unlisted platform is refused; no worker starts; expiry; one retry                      |

**After step 4, stop and look.** Run shadow mode for two Orchestrator blocks or
20 decisions, whichever is later. Compare each choice with the Orchestrator's, and
record approval and claim times of the real tasks. Go on to step 5 if most differences are ones the
Orchestrator agrees with, and set the claim times from the data.

A live check on Windows follows steps 5 and 6: a task approved and claimed, one
withdrawn and re-routed, and a broker restart with items in every state.

## Questions for Nick

| #   | Question                                                                                       | Recommendation                                                                                  |
| --- | ---------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| Q1  | May one click approve a task for a list of platforms shown on the DM?                          | Yes, as a separate button, built last. Until then each re-route asks again                      |
| Q2  | Does taking a free Orchestrator lock need your click?                                          | No: a Slack post with **Break**. The lock can only queue work you still approve                 |
| Q3  | If the Orchestrator's own platform wins, hand the item back, or allow same-platform bus tasks? | Hand it back. Allowing them reverses a Phase 3 decision, and the app can already start sessions |
| Q4  | Should dispatch pause at night, or when you're away?                                           | No setting: at most three tasks wait for you, and the lock lapses after 2 idle hours            |
| Q5  | Build it now, or finish the open worker checks (#312) first?                                   | Steps 1 to 4 now, since they start nothing. Step 5 after the shadow results and #312            |
