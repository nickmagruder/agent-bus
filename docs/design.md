# agent-bus design

Status (2026-12-23): Phases 0 to 3 complete (Phase 2 checked live on Claude
Code, Codex and Copilot, #25; Phase 3's tasks, Slack approval and repo leases
checked live across all three, #63). Google Antigravity support is complete
and checked live ([spec](antigravity.md), #138, #146). Phase 4 is built, off
by default, and checked live on Claude Code and Codex
([spec](phase-4.md), #133, #134, #167); Codex stays off, since it shows no prompt while the hook
waits. Phase 5 (CLI surfaces, ACP headless workers
and turn-boundary hibernation) is specified ([spec](phase-5.md), #170).
Each phase's plan, decisions and live results live in its own doc:
[Phase 0](spikes/phase-0.md), [Phase 1](phase-1.md), [Phase 2](phase-2.md),
[Phase 3](phase-3.md), [Phase 4](phase-4.md), [Phase 5](phase-5.md), and
[Antigravity](antigravity.md).

This document is the overall design: goals, what the platforms allow, the
architecture, safety rules and the phase roadmap. It started as a plan in my
private config repo and moved here when the repo went public.

## Goals

Connect four coding-agent platforms to one Slack workspace so that:

1. **Agents can ask me for input.** A blocked session (a permission prompt, a
   question, a finished task waiting for review) pings me in Slack.
2. **I can answer from Slack.** My reply, or a button, reaches the waiting
   session.
3. **Agents can coordinate across platforms.** A Claude Code session can hand
   work to a Codex session or ask a Copilot session something, and I can watch
   it all in Slack.

Platforms:

| Platform           | Interactive surface now       | Phase 5 CLI & headless surface ([spec](phase-5.md))                     |
| ------------------ | ----------------------------- | ----------------------------------------------------------------------- |
| Claude Code        | Claude desktop app, Code tab  | `claude` CLI + ACP worker via `@agentclientprotocol/claude-agent-acp`   |
| Google Antigravity | Antigravity 2.0 App, CLI, IDE | `agy` CLI (shared `~/.gemini/config/`) + native `agy acp` worker        |
| GitHub Copilot     | GitHub Copilot desktop app    | `copilot` CLI (hooks, `--resume`, named tasks) + native `copilot --acp` |
| OpenAI Codex       | Codex desktop app (fallback)  | Attended CLI qualification pending; App Server reads quota              |

See [Phase 5](phase-5.md#codex-integration-240-2026-12-12) for the attended
qualification criteria and separate native worker proposal.

## What each platform can do

The design is limited by the weakest surface on each path. Verified in the
[Phase 0 spikes](spikes/phase-0.md) and the
[Antigravity spike](antigravity.md). Cells marked "to verify" are Phase 5
expectations ([spec](phase-5.md)) not yet checked by the Wave 1 and Wave 2
spikes (issues #171 and #174):

| Capability                                        | Claude Code (Desktop & `claude` CLI)                                                               | Google Antigravity (App, IDE & `agy` CLI)                                                              | GitHub Copilot (Desktop vs. `copilot` CLI)                                                                                                 | Codex (Desktop — fallback)                                                  |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------- |
| **MCP servers**                                   | Yes (shared `.mcp.json` / `~/.claude.json`; `${VAR}` headers)                                      | Yes (shared `~/.gemini/config/mcp_config.json`; `stdio` bridge `mcp-bridge.ts` because `${VAR}` fails) | Desktop: Customize › MCP. CLI: `~/.copilot/mcp-config.json` (verify `${VAR}` vs `mcp-bridge.ts` in #171)                                   | Yes, user config only (`~/.codex/config.toml`)                              |
| **MCP tool-call timeout**                         | 300 s; progress notifications keep a call alive                                                    | 180 s default; `timeoutSeconds: 600` + progress notifications hold cleanly past 180 s                  | Desktop: 180 s. CLI: verify > 180 s progress reset in #171                                                                                 | 300 s                                                                       |
| **Lifecycle hooks**                               | Yes: `SessionStart`, `UserPromptSubmit`, `PermissionRequest`, `Notification`, `Stop`, `SessionEnd` | Yes: `SessionStart`, `PreInvocation`, `Stop` (no `PermissionRequest` or `SessionEnd`)                  | Desktop: none. CLI (Phase 5 Wave 1, to verify #171): `sessionStart`, `userPromptSubmitted`, `permissionRequest`, `agentStop`, `sessionEnd` | Yes: `SessionStart`, `PermissionRequest`, `Stop` (trusted once in Settings) |
| **Headless worker RPC (Phase 5, to verify #174)** | ACP via `@agentclientprotocol/claude-agent-acp` (native `stream-json` fallback)                    | Native `agy acp` (stdio JSON-RPC) + `agy -p --json-schema --sandbox`                                   | Native `copilot --acp` (stdio JSON-RPC, `--plan`, `--sandbox`, `COPILOT_ALLOW_PROCESS_SPAWN=0`)                                            | Native `codex app-server` (used read-only for quota today; worker deferred) |
| **Session resume & continuity**                   | Stable `session_id`; CLI `claude --resume <id>` (to verify #171)                                   | Stable `conversationId`; CLI `agy --conversation <id>` (to verify #171)                                | Desktop: unstable (pool-only, D7). CLI: stable `sessionId` (`copilot --resume=<id>`; to verify #171)                                       | Stable thread IDs                                                           |
| **Push a message into a running session**         | Channels exist for the CLI only (deferred); workers: ACP `session/load` resume (to verify #174)    | None into interactive UI; workers: ACP `session/load` resume (to verify #174)                          | None into interactive UI; workers: ACP `session/load` resume (to verify #174)                                                              | Not documented on desktop                                                   |
| **Native agent-to-agent**                         | Cross-session messaging, agent teams (Claude only)                                                 | Subagents (`invoke_subagent`) and `/swarm` within Antigravity                                          | Agent HQ runs several vendors on one GitHub task                                                                                           | Parallel cloud tasks (no messaging)                                         |
| **Shared instructions file**                      | `CLAUDE.md` (imports `AGENTS.md`)                                                                  | `AGENTS.md` / `~/.gemini/config/` rules                                                                | `AGENTS.md` / Copilot instructions                                                                                                         | `AGENTS.md`                                                                 |

**Consequences:**

- **Outbound (agent → Slack) is easy everywhere** through an MCP tool, plus
  hooks where available.
- **Inbound (Slack → agent) can't be pushed into any desktop app today.** Three
  substitutes, in order of preference:
  1. **Blocking tool call:** `ask_human` / `wait_for_reply` hold until I answer
     (or return `pending` before the app's tool timeout). Works on all four.
  2. **Stop-hook inbox check:** when a session is about to stop, its `Stop`
     hook asks the broker for my unread replies, its fixed task notices and
     expired-question notices and, if there are any, hands them to the agent
     as the reason to keep going (Claude Code, Codex and Antigravity).
  3. **Inbox polling:** the agent calls `check_inbox` at natural checkpoints.
     Works everywhere, least reliable.
- **Remote approvals** use the `PermissionRequest` hook (Claude Code and Codex
  only; Copilot desktop and Antigravity have no `PermissionRequest` hook): post
  Approve/Deny, wait a few minutes, return allow/deny, else fall back to the
  in-app prompt. That's Phase 4 (checked live on both; use it on Claude Code only, #167;
  off unless `AGENT_BUS_REMOTE_APPROVALS` is set); otherwise hooks only notify.
- **Use native features where they exist.** Claude ↔ Claude coordination
  mostly stays on Claude Code's own features; the bus is for **cross-platform**
  traffic and for **me**. It also takes tasks and reviews for another session
  of the same platform, when that platform is the better choice
  ([#455](https://github.com/nickmagruder/agent-bus/issues/455)).

## Architecture

```text
 Slack                                         this PC (127.0.0.1)
┌──────────────────────┐  Socket Mode  ┌──────────────────────────────────────────────┐
│ #agents  #proj-*     │◄─────────────►│ agent-bus broker (1 process)                 │
│ DM: me ↔ bot         │  (outbound    │  - the only Slack connection                 │
└──────────────────────┘   WebSocket,  │  - HTTP MCP on http://127.0.0.1:47823/mcp    │
                           no public   │  - hook endpoints /hook, /approval           │
                           URL)        │  - sessions, tasks, worker_runs (SQLite)     │
                                       │  - Phase 5 ACP WorkerSupervisor (D2-gated)   │
                                       └──▲──────────────▲──────────────▲─────────────┘
                         Desktop + hooks  │   CLI+hooks  │              │ ACP stdio (shell:false)
                       ┌──────────────────┴──┐ ┌─────────┴──────────┐ ┌─┴──────────────────────┐
                       │ Claude / Antigravity │ │ claude / agy /     │ │ Spawned ACP workers    │
                       │ Copilot / Codex apps │ │ copilot CLIs (W1)  │ │ Read-only(W2)/Edit(W3) │
                       └─────────────────────┘ └────────────────────┘ └────────────────────────┘
```

Key choices:

- **One broker, one Slack connection.** Slack allows up to 10 Socket Mode
  connections per app and sends each event to _any_ of them, so per-session
  connections would misroute replies.
- **The broker is a local HTTP MCP server** (stateless streamable HTTP on
  `127.0.0.1`). Claude Code, Codex and Copilot point directly at one URL;
  Antigravity connects through the thin `stdio`-to-HTTP bridge
  `src/cli/mcp-bridge.ts` because its `mcp_config.json` does not expand
  `${VAR}` in HTTP headers (AG3).
- **Hooks call a tiny CLI** (`src/cli/hook.ts <platform>`) that forwards a
  few fields of the hook payload to the broker and always exits 0, so a
  stopped broker never blocks an agent.
- **Session identity** is `platform/project/xxxx` (for example
  `codex/esri-exporter/3f2a`). The `SessionStart` hook mints it on Claude Code,
  Codex, Antigravity and Copilot CLI; Copilot Desktop's agent calls `register`.
- **SQLite with idempotent writes** (`node:sqlite`), not a workflow engine:
  waits last minutes to hours on one PC, but pending questions, the post queue
  and reminders must survive a restart.
- **Slack layout:** `#proj-<name>` per project with one thread per session;
  `#agents` as the fallback and, later, for cross-agent tasks; DMs with the bot
  for urgent items only; a daily digest for `fyi` items.

### MCP tools

| Tool                                           | Status  | Purpose                                                                               |
| ---------------------------------------------- | ------- | ------------------------------------------------------------------------------------- |
| `register(purpose, project?, branch?, scope?)` | Phase 1 | Announce the session; returns its ID. Scope `all`: pool tasks in every project (#301) |
| `notify_human(session, text, urgency)`         | Phase 1 | `urgent` → DM, `normal` → session thread, `fyi` → digest; doesn't wait                |
| `check_inbox(session)`                         | Phase 2 | My Slack replies to the session and its questions' outcomes                           |
| `ask_human(session, question, options?, …)`    | Phase 2 | DM with buttons; waits up to 150 s, then returns `pending`                            |
| `wait_for_reply(session, question_id?, task?)` | Phase 2 | Waits again for one question, a task (Phase 3), or anything new                       |
| `create_task`, `claim_task`, `update_task`     | Phase 3 | Structured handoffs between agents, claimed atomically                                |
| `list_agents`, `list_tasks`, `send_message`    | Phase 3 | Who's online, what's open, discussion on a task                                       |

Phase 3 records follow [A2A](https://a2a-protocol.org/)'s shapes (an agent card
per session; tasks moving `submitted` → `working` → `input-required` →
`completed` / `failed` / `canceled`, or `rejected`) while the transport stays
MCP, leaving room for an A2A endpoint later. They use A2A v1.0.0's names,
including `contextId` and the result as an artifact, with the states spelled
in short lowercase (D8); the `TASK_STATE_*` enums appear only on an A2A
endpoint. `input-required` maps directly onto "needs a human".

**Tasks reach live sessions only.** Until workers can be spawned for any task
([#177](https://github.com/nickmagruder/agent-bus/issues/177),
[#179](https://github.com/nickmagruder/agent-bus/issues/179)), the broker
starts nobody for an approved task: a running session finds it through a hook,
`check_inbox`, `wait_for_reply` or `list_tasks`. With no such session, or none
with quota left, it waits. The exceptions are the read-only workers those
issues have shipped so far, where they are turned on: the spawn button on an
approval DM, and unclaimed auto-approved reviews (#200). For the rest, the
approval DM keeps a **Cancel** until someone claims the task, and after 24
hours unclaimed I get a DM that can also re-route it to another platform's
pool, which needs my approval again (#202). A dispatcher that queues work,
chooses the platform by quota and re-routes unclaimed tasks is built but off by default
([design](dispatcher.md), [#189](https://github.com/nickmagruder/agent-bus/issues/189)).

**One kind of task can skip my approval:** a typed, read-only review of an open
PR, at its current head commit, in a repo listed in `AGENT_BUS_REVIEW_REPOS`,
by any session but the one asking, on any platform (#200, #455). The broker
writes the title and brief. It then chooses the reviewer by quota and open tasks, ranking last a
platform with nobody to take it (#491), and passes the
review on when nobody claims or finishes it in time. A review that fails one of
the auto-approval rules waits for my approval like any other task, and says which
rule (#480).
The rules, limits and fallback are in
[phase-5.md](phase-5.md#typed-review-auto-approval-200). Auto-approval, refuse
cases, claim-timeout fallback and `fyi` digest entries passed a live check on
2026-12-27 ([#316](https://github.com/nickmagruder/agent-bus/issues/316)). On
2026-12-28 the broker posted two read-only Claude worker reviews on behalf of
Codex through the GitHub App ([#445](https://github.com/nickmagruder/agent-bus/pull/445),
[#326](https://github.com/nickmagruder/agent-bus/issues/326)).

## Safety rules

Enforced in the broker, not left to agent instructions:

- **Localhost only:** bind `127.0.0.1`; check `Host` on every request and
  `Origin` whenever one is sent (DNS-rebinding protection); require a bearer
  token even on localhost, except for the read-only quota dashboard
  (`GET /dashboard` and `GET /api/quota`, #272), which a browser opens and
  which holds only quota figures. Built on `@modelcontextprotocol/sdk` ≥ 1.24.
- **Identity comes from the connection, not the message.** Each platform has
  its own token and the broker stamps the sender; an agent can't claim to be
  me or another platform's agent. Within one platform, sessions are told
  apart by a per-session key, required by Phase 3 tools first (#65, #66).
- **Nobody takes back their own work.** A session is never offered, and can't
  claim, a task it created or one further down that task's chain (#301, #455).
  This compares session IDs, so between two sessions of one platform it's only
  as strong as the session key: an agent that registers a second session gets a
  second ID. A typed review is also kept from a session that held a task whose
  result links the PR (#460; [limits](phase-5.md#typed-review-auto-approval-200)).
- **Trust labels travel in both text and the structured result.** Codex and
  VS Code Copilot show the model only `structuredContent` when it's present
  (#64), whereas Antigravity shows only `content` text (AG3/spike), so who a
  message is from (`from`, `trust`) lives in both.
- **Sender gating:** only my Slack user ID can answer, send to a session or
  press buttons. Everything else is dropped and audited (without its text).
- **Hooks don't decide, except on my answer.** Since Phase 4, with remote
  approvals on, a `PermissionRequest` hook returns allow only for my Slack
  Approve of its own approval and deny for my Deny; a timeout, error or any
  other outcome returns nothing (A6). Every path is tested. Since Phase 2, `Stop` may block to
  hand the agent my Slack replies, agent-bus's fixed task notices or its
  expired-question notices, within a per-session hourly cap.
- **Minimal hook data:** prompts, transcripts and full tool input stay on the
  machine; only the fields in `src/shared/hook-protocol.ts` are sent.
- **Escaping:** agent text can't trigger `@channel` or disguise links.
- **Loop protection:** per-session and per-platform hourly caps; throttled
  hook pings; at most three open questions per session.
- **Safe timeouts:** an unanswered question expires to the agent's own
  `default_action`; an unanswered approval (Phase 4) falls back to the app,
  never to "allow".
- **Agent messages are data.** From Phase 3, messages between agents carry
  provenance and an untrusted label, and the receiving agent re-authorizes
  any action on its own rules. No agent can approve another's permission
  prompt.
- **Audit everything:** an append-only log of every call, post, answer and
  denial.
- **Secrets** live in user environment variables, never in files; gitleaks
  runs before commit and in CI.

## Phases

| Phase | Scope                                                                                                                                                                                                                                         | Status                                                                                                                                                                    |
| ----- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 0     | Spikes: MCP, hooks and timeouts on each desktop app                                                                                                                                                                                           | Done                                                                                                                                                                      |
| 1     | Outbound pings: broker, `register`, `notify_human`, hook pings, start at login; verified on all three apps                                                                                                                                    | Done                                                                                                                                                                      |
| 2     | I answer from Slack: inbox, `ask_human` with buttons, reminders and expiry, Stop-hook inbox check, digest                                                                                                                                     | Done                                                                                                                                                                      |
| 3     | Cross-platform tasks and handoffs: agent cards, task board, provenance (no signing, D4), per-session key, hop and rate limits                                                                                                                 | Done                                                                                                                                                                      |
| 4     | Remote approvals for lower-risk actions via `PermissionRequest`; risky actions stay app-only                                                                                                                                                  | Done on Claude Code; off on Codex (#167)                                                                                                                                  |
| 5     | Hybrid CLI parity (`HookDialect`, Copilot CLI graduation), D2-gated ACP headless workers (read-only Wave 2, worktree-isolated edit Wave 3) & turn-boundary hibernation ([spec](phase-5.md), [CLI investigation](spikes/cli-orchestration.md)) | In progress (Claude read-only spawn, hibernation and Slack resume passed [live](phase-5.md#wave-live-checks-recorded-here-as-each-wave-lands); other checks remain, #170) |

## Decisions

| Topic                | Decision                                                                                                                                                                                                                                                |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Primary surface      | Hybrid: desktop apps stay primary, with `claude`, `agy` and `copilot` CLIs adding interactive parity (Wave 1) and D2-approved ACP headless workers (Waves 2–3); Codex fallback                                                                          |
| Build vs adopt       | Build from scratch; adopt ACP (`agentclientprotocol.com`) for local CLI worker control while keeping SQLite in A2A v1.0.0 shapes (D8)                                                                                                                   |
| Approvals from Slack | Tiered: buttons only for lower-risk actions; pushes, deletes and outward-facing actions are approvable only in the app; unanswered approvals fall back. Phase 5 Wave 3 (planned): headless workers auto-deny `deny_only` and fail closed (P5-11, P5-12) |
| Agent-to-agent scope | Fire-and-forget structured handoffs first; agents blocking on each other only if missed. Phase 5 (planned): D2-approved headless workers hibernate at turn boundaries on `ask_human` / `input-required` and auto-resume via `session/load` (P5-9)       |
| Ping policy          | DM only when blocked (`urgent`); status to the session thread (`normal`); everything else to the digest (`fyi`). Finished tasks don't DM                                                                                                                |
| Durable state        | SQLite in the broker, not a workflow engine                                                                                                                                                                                                             |

## Risks

- **No push into desktop apps.** An idle desktop session won't see a message
  until it calls a tool or a hook fires (Phase 5 headless workers hibernate at
  turn end and auto-resume instead).
- **Copilot desktop vs. CLI split:** Copilot desktop has no hooks and unstable
  session IDs (pool-only, D7); the broker tracks `sessions.surface` and
  `hook_verified` so only hook-verified Copilot CLI sessions get named
  tasks, automatic leases, and `Stop` delivery.
- **Antigravity has no `PermissionRequest` or `SessionEnd` hooks**, so
  interactive Antigravity sessions stay out of Phase 4 hook approvals and rely
  on 2-hour lease lapse or `release_lease`; Phase 5 Wave 3 `agy acp` workers
  use ACP `session/request_permission` callbacks instead.
- **Spawned-worker host blast radius (Phase 5 Waves 2–3):** mitigated by D2
  human spawn buttons, `shell: false`, stripped `childEnv()`, canonical
  `AGENT_BUS_WORKER_REPOS`, Windows `taskkill /T /F` + Job Object cleanup,
  worktree isolation outside the repo, and a hard ban on `--yolo` /
  `--dangerously-skip-permissions`.
- **Blocking tools vs timeouts:** `ask_human` returns `pending` well before
  each app's tool timeout.
- **Prompt injection across agents:** guardrails in prompts alone leave most
  agents vulnerable; the broker-side controls carry the weight.
- **Vendor overlap:** native agent teams and Agent HQ may make parts of this
  redundant; keep the broker small.
- Slack's free plan keeps 90 days of history; the SQLite audit log is the
  record.

## Sources

Platform docs:

- [Claude Code channels](https://code.claude.com/docs/en/channels),
  [desktop](https://code.claude.com/docs/en/desktop)
- [Codex hooks](https://developers.openai.com/codex/hooks),
  [Codex config sample](https://developers.openai.com/codex/config-sample)
- [Customize the GitHub Copilot app](https://docs.github.com/en/copilot/how-tos/github-copilot-app/customize-github-copilot-app)
- [Slack Socket Mode](https://docs.slack.dev/apis/events-api/using-socket-mode/),
  [Slack rate limits](https://docs.slack.dev/apis/web-api/rate-limits)

Security and human-in-the-loop:

- [MCP TypeScript SDK DNS-rebinding advisory](https://github.com/modelcontextprotocol/typescript-sdk/security/advisories/GHSA-w48q-cv73-mx4w)
- [CSA: MCP transport trust gap](https://labs.cloudsecurityalliance.org/research/csa-research-note-mcp-transport-trust-gap-20261109-csa-style/)
- [Prompt injection in multi-agent systems (ICML 2026 workshop)](https://icml.cc/virtual/2026/67971)
- [Three attack surfaces in multi-agent communication](https://tianpan.co/blog/2026/04/10/three-attack-surfaces-multi-agent-communication)
- [Human-in-the-loop: when to add an approval gate](https://alejandrorioja.com/human-in-the-loop-ai-agents-when-to-build-an-approval-gate/)
