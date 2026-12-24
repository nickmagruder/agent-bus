# Per-task usage stats

Status (2026-12-23): **design approved by Nick, with the suggested answers below**. PR 1
(attempts, [#357](https://github.com/nickmagruder/agent-bus/issues/357)), PR 2
(attribution, [#358](https://github.com/nickmagruder/agent-bus/issues/358)) and PR 3
(summary, [#359](https://github.com/nickmagruder/agent-bus/issues/359)) and PR 4 (tokens,
[#360](https://github.com/nickmagruder/agent-bus/issues/360)) are built. Issue: [#273](https://github.com/nickmagruder/agent-bus/issues/273).
Related: quota readings ([#271](https://github.com/nickmagruder/agent-bus/issues/271)),
turn-end refresh ([#352](https://github.com/nickmagruder/agent-bus/pull/352)),
dashboard ([#272](https://github.com/nickmagruder/agent-bus/issues/272)), the
wrong estimate that started this ([#189](https://github.com/nickmagruder/agent-bus/issues/189)).

An Orchestrator guesses what share of a quota window a task will use. This
records what finished tasks used, so the next guess has data behind it, and
says "unknown" wherever the data can't support a number.

## Recommendations

1. Record one row per **attempt** (a claim until that session closes or
   releases the task), written where the broker already changes a task's state.
2. Work out quota use **when asked**, from the `budget.reading` events the
   audit log already keeps. No second readings table.
3. Give a task a percentage only when nothing else was seen using the platform.
   Otherwise report the total as **shared** and never split it. Expect many
   shared results while several workers run on one platform.
4. Because of that, add **token counts** as a last PR. They belong to one
   session, so they survive sharing. They need the hook to read numbers from
   local transcripts, which is Nick's call (Q2).
5. Offer one read-only tool, `list_task_usage`, built on a function the #272
   dashboard can reuse.

## What to record, and where it comes from

| Field                                            | Source                                                                                                           | Trust                                                                  |
| ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| Task, attempt number, session, platform, project | `tasks` and the claim                                                                                            | Broker fact                                                            |
| Start, end, elapsed time                         | The claim and close moves. Includes waiting for answers, so it isn't working time                                | Broker fact                                                            |
| Outcome                                          | `completed`, `failed`, `canceled` or `released`, from the closing state                                          | Broker fact, but "completed" is the agent's claim, not a passed review |
| Retry                                            | Attempt number above 1. A new task made to redo a failed one isn't linked, so it isn't counted                   | Broker fact                                                            |
| Requested model and effort                       | `tasks.model`, `tasks.effort` (exist today)                                                                      | Creator's request                                                      |
| Actual model and effort                          | New optional `claim_task` arguments; for a spawned worker, the model its app reports in use and the run's effort | Self-reported, or what the broker asked the worker to use              |
| Type, tier, issue ref, estimate                  | New optional `create_task` / `create_tasks` arguments                                                            | Creator's words, limited to fixed forms                                |
| Quota used per window                            | Difference between two `budget.reading` events                                                                   | Derived; see "Attribution"                                             |
| Tokens per model and effort                      | Hook reads counters from the local transcript (PR 4)                                                             | The app's own count                                                    |

- **Type** is one of: `scheduled`, `pr-review`, `self-check`,
  `review-response`, `commit-pr-text`, `repo-chores`, `security`,
  `architecture`, `planning`, `research`, `tests`, `debugging`, `bug-fix`,
  `refactor`, `deps-migration`, `infra-ci`, `data-sql`, `ui-a11y`,
  `scripting`, `docs-rules`, `exploration`, `interactive`, `feature`. A typed
  review task gets `pr-review` without asking.
- **Tier** is `trivial`, `standard` or `hard`.
- **Issue ref** is `owner/repo#number`. A typed review task uses its PR.
- **Estimate** is one window name and a percentage of that window. Many tasks will be
  shared, so few such estimates can be checked. It can therefore also be, or add,
  a number of tokens: input, output and cache writes, without cache reads.

### Sources by platform

Checked on one Windows machine on 2026-12-23 by reading key and column names,
plus the code. "Unconfirmed" means nobody has shown it works.

|                                     | Claude Code                                                                                                                                                    | Codex                                                                                 | Copilot                                                                                                                    | Antigravity                                                                      |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| **Quota readings**                  | `report_usage` only, so an agent must call it. Self-reported                                                                                                   | App-server rate limits, polled                                                        | GitHub billing, monthly, needs a token. How soon a task's use shows up is **unconfirmed**                                  | `agy usage --json`, polled, two pools with two windows each                      |
| **Token counts**                    | Transcript `message.usage` with `message.model` and an `effort` field. Lines repeat a message, so count each `message.id` once. Subagents write separate files | Rollout `token_count` events hold running totals; `turn_context` has model and effort | The CLI's session store has per-turn tokens, model and effort. The desktop app, VS Code and PR reviews are **unconfirmed** | **Unconfirmed.** Conversation databases hold opaque blobs; no token column found |
| **Transcript path in hook payload** | Yes (`transcript_path`), seen at `SessionStart` and `Stop`                                                                                                     | Yes (`transcript_path`, null for ephemeral threads)                                   | **Unconfirmed**                                                                                                            | **Unconfirmed**                                                                  |
| **In PR 4**                         | Yes                                                                                                                                                            | Yes                                                                                   | No                                                                                                                         | No                                                                               |

Also unconfirmed:

- whether Codex writes a turn's last `token_count` before its `Stop` hook runs.
  If it doesn't, that count is unknown (see below);
- whether the Claude desktop app writes its transcript as early as the CLI does;
- whether Codex workers run these hooks. Claude workers don't: the broker
  starts them with hooks off, so their tokens are unknown. The `worker.usage`
  event's `used` and `size` are **context size**, not tokens consumed, and must
  never be shown as usage;
- whether a worker's prompt result carries token totals. The adapter parses
  only `stopReason`.

### Reading the transcripts

Checked on 2026-12-23, comparing key names and counts only: three live Claude
CLI turns, and transcripts already on the machine (195 Claude, 143 Codex).

- **Claude, live:** in all three turns the last message was in the file, with its
  final use, when `Stop` fired. At `SessionStart` the file didn't exist yet.
- **Claude, files:** a message's use sits on each of its lines, and the last line
  wins. None of 1,292 subagent message IDs appeared in the main file, so the
  subagent files are added to it.
- **Codex, files:** subagents do write their own rollouts, and all 99 named their
  parent thread. Those files are added to the parent's. Totals never fell.

A count is **unknown** when any part of it is in doubt: a count is missing or
isn't a whole number, a Codex reply came after the last `token_count`, a Codex
file starts from another's total, Codex reports cache writes (never seen above 0,
so it isn't known whether `input_tokens` includes them), or a session used more
than 8 pairs of model and effort. The same goes for a transcript over 64 MB with
its subagents, or one that takes over 500 ms to read.

The hook reads in a separate process and stops waiting after 500 ms, start-up
included (about 130 to 270 ms on an idle PC). A slow disk can't hold the hook up; the
count is unknown instead. So a busy PC gives more unknown counts.

The hook reads at `SessionStart` and `Stop` only, and never for a subagent's own
hook. When reading fails, the hook is sent as usual, without counts, and the broker
records that the turn wasn't counted.

## Attribution

All of it is computed on read, from three inputs: the attempt, the platform's
readings and the platform's other activity.

**Pick the two readings**, per window:

- _before_: the last reading in the 10 minutes up to the start; failing that,
  the first one soon after it;
- _after_: the first reading in the 10 minutes from the end; once those 10
  minutes have passed without one, the last reading shortly before the end. A
  polled read that began before the end may miss the last use, so it isn't one
  from the end.

"Soon after" and "shortly before" mean within a tenth of the attempt's length,
and never over 2 minutes, so little of the task's use can fall outside. _Before_
must be earlier than _after_: one reading never serves as both. Short tasks will
therefore often be unknown.

A 30-minute poll alone would usually miss those limits, so an attempt's start
and end each ask the poller for a reading, through #352's `turnEnded()`.
Claude has no poller: its agents call `report_usage` just before claiming and
just after closing a task.

**Then the first rule that fits decides:**

| Status                            | When                                                                                                                                   | Number shown                        |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| `unknown: open`                   | The attempt hasn't ended, or ended under 10 minutes ago with no reading since                                                          | None                                |
| `unknown: source_unconfirmed`     | The reading came from GitHub billing                                                                                                   | None                                |
| `unknown: no_before` / `no_after` | No reading in range, or the window isn't in it                                                                                         | None                                |
| `unknown: source_changed`         | The two readings have different sources                                                                                                | None                                |
| `unknown: no_reset_time`          | Either reading has no reset time, so a reset can't be ruled out                                                                        | None                                |
| `unknown: reset`                  | The reset times differ by over 5 minutes, the reset passed before the _after_ reading, or use fell between any two readings in between | None                                |
| `unknown: limit_reached`          | The _after_ reading is 100%. A full window can't rise further, so the difference is only a minimum                                     | None                                |
| `shared`                          | Something else used the platform between the two readings                                                                              | The total for everyone, labelled so |
| `observed`                        | None of the above                                                                                                                      | The difference                      |

**"Something else"** is any of:

- another attempt on the same platform, by any session, overlapping the time
  between the two readings;
- another session of the platform with a `hook`, `hook.subagent_start`,
  `session.used` or `budget.reading` event in that time;
- another session that was probably mid-turn when it began: its last `hook`
  or `hook.subagent_start` event in the 6 hours before wasn't an idle one. Idle
  means `SessionEnd`, a `Stop` the broker didn't block and no subagent sent, or a
  `SessionStart` not caused by compaction.
  A blocked `Stop` and a compaction both happen inside a turn that goes on;
- another worker run on the platform that hadn't ended before that time.
  Claude workers run with hooks off, so the run itself is the evidence. A
  hibernated run counts too, which marks some results shared needlessly.

An attempt stays open until its task closes or is released. If a session dies
holding a task, every later result on that platform is `shared` until someone
does that, including for tasks already held when the migration runs.

The first task in an unused window is often unknown: at 0% a window may have no
reset time (seen on Antigravity), or one that moves until use starts. That is
accepted, because the same readings could also mean a real reset.

Overlap is judged per platform, not per Antigravity pool, because the pool
depends on a model name the broker can't verify.

**What `observed` can't promise.** It means "nothing else was seen". The
readings cover the whole account, so use on another machine, in an
unregistered app or on the web is invisible. So is anything else the same
session did.

A registered session without hooks is mostly invisible too. `session.used` is
written once per `SessionStart`, so such a session gets one, on its first bus
call. After that it shows up only while it holds a task or when it reports
quota, even if it keeps calling the bus.

Percentages may be whole numbers: treat a difference as accurate to about 1
point, and 0 as "under 1".

**Never** split a shared total by time, tokens or task count, and never turn
an unknown into 0.

**Tokens** follow the same shape: the session's running totals after the end
minus those before the start. They are unknown when either is missing, when a
total fell, or when the hook couldn't count at the last turn end before the start or
the first one after the end (`not_counted`): the next count along would take in turns
outside the attempt. They are shared when the same session held another task at any
time between the two counts, including one done just before or after in the same
turn. Other sessions don't matter. A zero baseline is trusted only when a
session has just started or been cleared; a transcript that can't be found any
other time is unknown. Unlike quota readings, a count has no age limit: only the
session itself adds to its total. An attempt's figure covers whole turns, so it
includes whatever else the session did in the turns that hold the claim and the end.

**Known gap:** a turn that was interrupted or ended in an error runs no `Stop` hook,
so nothing marks it as uncounted. The same goes for a hook that never reached the
broker. If that turn came just before or after an attempt, its tokens are included in
the attempt's figure, which still says `observed`.

## Privacy

- **Stored:** the fields above and nothing else. Type and tier are fixed lists
  and the issue ref is a strict pattern. Model, effort and window names are
  short strings (40 characters, limited character set) in an agent's own words,
  so a pattern can't prove they're harmless. They are also refused if they look
  like a secret, and are always labelled self-reported.
- **Never stored:** prompts, replies, file names, transcript paths, keys, plan
  names, credits, prices or balances. Codex and Copilot keep plan and
  credit fields beside their counters; the reader names the fields it wants
  and ignores the rest.
- **The hook sends numbers only.** It reads the transcript on the same
  machine, sends model, effort and counts, and logs no content if reading
  fails.
- **Issue refs can name private repos.** They stay in the local database and
  appear only on tasks the caller may already see. Totals never include them.
- Tool results and log lines never go to Slack or GitHub from this feature.

## Storage and retention

Migration v21 (or the next free number when it's built):

- `task_attempts`: `id`, `task_id`, `attempt`, `session_id`, `platform`,
  `model`, `effort`, `settings_source` (`self` or `worker`), `started_at`,
  `ended_at`, `outcome`; unique on (`task_id`, `attempt`).
- Tasks already held when the migration runs get an open attempt, with its
  number and start taken from their `task.state` events.
- `tasks` gains `work_type`, `work_tier`, `issue_ref` and `estimate_json`.

PR 4 needs no table: each token reading is a `session.tokens` audit event.

**Readings:** `budget.reading` events already hold every reading with its time,
source, percentages and reset times, are indexed by platform and time, and are
never deleted. One range function serves this and the exhaustion estimate #271
wants. `platform_budget` stays "the latest reading only".

**Retention:** keep attempts as long as tasks, which are never deleted (Q4).
They are small, one per claim. The summary looks back 30 days by default and
90 at most, which bounds its cost. If the audit log is ever pruned, 90 days of
`budget.reading` and `hook` events must survive.

**No other backfill.** Attempts that ended before the migration aren't recorded:
they have no type, tier or actual model, so they couldn't be compared with
anything. A task released before it and claimed after it starts at attempt 1.

## The summary

`list_task_usage`, read-only, needs a session key like `list_quota`.

- **Input:** optional `platform`; `days`, 1 to 90, default 30.
- **Groups:** one per platform, model, effort, type and tier. Each has counts by
  outcome, retries, median elapsed minutes and, per window, how many were
  observed, shared and unknown, with the median and largest observed
  difference. A median needs at least 3 observed attempts; below that it's
  null. Where estimates exist, it shows the median estimate beside the median
  actual, for the attempts that have both and under the same minimum of 3.
- **Tokens:** each attempt has its counts per model and effort, as observed, shared
  or unknown. A group has the median of each count over its observed attempts, all
  of an attempt's models together, and token estimates beside actual use.
- **Attempts:** the newest 20 the caller may already see, with the reason for
  each unknown.
- **Cap:** groups cover the newest 200 attempts in the range, and the result
  says when older ones were left out. Each attempt is worked out the same way
  alone or in the summary, so the range's edge can't hide other activity.
- Missing model, type or tier shows as `unknown`, never as the requested value.

**For #272:** the tool and a later `GET /api/task-usage` call the same
`summarizeTaskUsage`. The dashboard route gets groups only, no attempts. This
issue builds no route or page.

## Build order

Each PR has its tests and docs, targets 450 to 650 changed lines and must stay
under 1,000. #352 merges first.

| PR                            | Contents                                                                  | Estimate |
| ----------------------------- | ------------------------------------------------------------------------- | -------- |
| 1. Record attempts            | Migration, attempt rows, the new `create_task` and `claim_task` arguments | 540      |
| 2. Work out quota use         | Reading range, attribution, readings at start and end                     | 600      |
| 3. Summary                    | `summarizeTaskUsage` and `list_task_usage`                                | 450      |
| 4. Tokens (only if Q2 is yes) | Hook reader, `session.tokens`, tokens in the summary                      | 640      |

PRs 1 to 3 are useful alone. An older broker refuses hook fields it doesn't
know, so PR 4's notes must say to restart the broker as soon as it's updated.

## Questions for Nick

|     | Question                                                                                                                                                    | Suggested answer                                                                               |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Q1  | Record only agent-bus tasks? Pasted briefs and side sessions have no task, so they'd be missing, and they still make other results `shared`                 | Yes for now. Add a way to record other work only if the gap proves large                       |
| Q2  | May the hook read token counters from local Claude and Codex transcripts and send only numbers? Without it, most tasks in a busy block get no usable figure | Yes, as the last PR                                                                            |
| Q3  | Who may read the summary?                                                                                                                                   | Any registered session sees the groups; single attempts only where it can already see the task |
| Q4  | How long to keep attempts?                                                                                                                                  | As long as tasks: no deletion                                                                  |
| Q5  | Use the 23 types and three tiers above, and keep them optional?                                                                                             | Yes. Orchestrators fill them in; other callers may skip them                                   |

## Review

2026-12-23, independent Claude review of the design and the draft plan at
`fd3d37f`: 6 blocking and 6 non-blocking findings, all accepted
([review](https://github.com/nickmagruder/agent-bus/pull/356#pullrequestreview-6475830999)).
Re-review at `27db4bd`: 1 blocking and 2 non-blocking, all accepted
([re-review](https://github.com/nickmagruder/agent-bus/pull/356#pullrequestreview-6475973902)).
