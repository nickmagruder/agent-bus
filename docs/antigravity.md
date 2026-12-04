# Integrating Antigravity into agent-bus

Status (2026-12-03): planned, pending Phase 0 spike. Plan:
[`plans/2026-12-03-antigravity.md`](plans/2026-12-03-antigravity.md).
Issue: [#138](https://github.com/nickmagruder/agent-bus/issues/138).
The spec and plan were reviewed by a separate Antigravity session on
2026-12-03 (3 blockers, 6 should-fix, 3 nits); all findings are folded in
below and into the plan.

Adds Google Antigravity (`antigravity` — covering Antigravity 2.0 App,
Antigravity CLI `agy`, and Antigravity IDE) as a fourth platform alongside
Claude Code, Codex, and Copilot.

## Capabilities

Antigravity's three surfaces share global configuration under
`~/.gemini/config/` (`mcp_config.json`, `hooks.json`), workspace configuration
under `.agents/`, `AGENTS.md` instructions, and the same hook and MCP schemas.

| Capability           | Antigravity (documented; verify in Task 0 spike)                                                                           | Impact on agent-bus                                                                                                                         |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| **MCP transport**    | Streamable HTTP (`serverUrl` / `url`, `headers`) and `stdio` in `~/.gemini/config/mcp_config.json`                         | Connects to `http://127.0.0.1:47823/mcp`; `${VAR}` expansion in `headers` is undocumented (verify in spike, bridge over `stdio` if literal) |
| **MCP tool loading** | Lazy by default (`call_mcp_tool`), or eager (`mcp_<server>_<tool>`) via `tools.<name>.eager: true`                         | Configure `agent-bus` tools as eager (recommended) or handle `call_mcp_tool` in `hook-extract.ts` summaries                                 |
| **MCP tool timeout** | 180 s default (`timeoutSeconds: 600` raises it; progress support unverified)                                               | Default `holdMs` (150 s) stays under 180 s; set `timeoutSeconds: 600` and check progress heartbeats in spike                                |
| **Lifecycle hooks**  | `SessionStart`, `PreInvocation`, `PostInvocation`, `PreToolUse`, `PostToolUse`, `Stop` in `~/.gemini/config/hooks.json`    | Maps `SessionStart`, `PreInvocation` (prompt-context hook), and `Stop` (`decision: "continue"`, `continuationActive`)                       |
| **Permission hooks** | None (`PreToolUse` fires on every tool call before policy evaluation, with no indication of whether a UI prompt will show) | No automatic permission DMs and no Phase 4 remote approvals (`deny_only`, excluded from `AGENT_BUS_REMOTE_APPROVALS`)                       |
| **Session end hook** | None                                                                                                                       | Repo leases lapse after 2 h idle or explicit `release_lease` (Copilot also lacks `SessionEnd`; Codex supports it)                           |
| **Quota / usage**    | Shown in UI / CLI `/usage`; no documented local API or agent tool                                                          | `headroom('antigravity')` stays `unknown`                                                                                                   |
| **Instructions**     | `AGENTS.md` (workspace and hierarchical) and `~/.gemini/config/` rules                                                     | Shares `AGENTS.md` / `clankers` `standards/agent-comms.md`                                                                                  |

## Decisions (2026-12-03)

| #   | Topic                     | Decision                                                                                                                                                                                                                                                                                                                                                                                               |
| --- | ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AG1 | Platform identifier       | `'antigravity'` across `PLATFORMS`, `AGENT_BUS_TOKEN_ANTIGRAVITY`, session IDs (`antigravity/<project>/<id>`), and Slack (`Antigravity · <project>`, `:large_blue_circle:`). Covers Antigravity App, CLI, and IDE together.                                                                                                                                                                            |
| AG2 | Token requirement         | `AGENT_BUS_TOKEN_ANTIGRAVITY` is optional in `loadBrokerConfig` (`Partial<Record<Platform, string>>` for `tokens`). An unset token never blocks broker startup; requests claiming `antigravity` get `401` until configured.                                                                                                                                                                            |
| AG3 | MCP auth without `${VAR}` | Never store tokens in files. If the Task 0 spike confirms `mcp_config.json` sends `${AGENT_BUS_TOKEN_ANTIGRAVITY}` literally, Antigravity connects via a local `stdio`-to-HTTP bridge (`src/cli/mcp-bridge.ts`) that reads `AGENT_BUS_TOKEN_ANTIGRAVITY` from `process.env`.                                                                                                                           |
| AG4 | Hooks scope               | Wire `SessionStart`, `PreInvocation`, and `Stop` in `~/.gemini/config/hooks.json`. Because Antigravity has no `PermissionRequest` or `Notification` hook, Antigravity stays out of `AGENT_BUS_REMOTE_APPROVALS` (Phase 4) and uses `notify_human` / `ask_human` when blocked.                                                                                                                          |
| AG5 | `PreInvocation` safety    | `PreInvocation` fires before every model call (`invocationNum: 0` on the first call, incrementing on tool loops) and `injectSteps` persists in conversation history. It is NOT added to `TURN_EVENTS` (so it cannot put back a `Stop` offer mid-continuation and cause a repeat-block loop), and mid-turn tool loops must not rotate an already-issued session key or repeat `atPrompt` lease notices. |
| AG6 | `Stop` continuation       | `Stop` maps Antigravity's `continuationActive` to `stopHookActive` and prints `{"decision":"continue","reason":…}` when the broker returns `action: 'blocked'`.                                                                                                                                                                                                                                        |
| AG7 | Spike before code         | Run a live Phase 0 spike on Antigravity before implementing Tasks 2–4 so any undocumented payload, stdout, or timeout quirk adjusts the plan early.                                                                                                                                                                                                                                                    |

## Hook & MCP mapping

- **Hook stdin fields (Antigravity camelCase):**
  - `appSessionId`: `session_id` → `sessionId` → `conversationId`.
  - `event`: `--event` flag → `hook_event_name` → `hookEventName`.
  - `cwd`: `cwd` → `workspacePaths[0]` (when `cwd` is absent).
  - `stopHookActive`: `stop_hook_active` → `continuationActive`.
  - `toolName` / `toolSummary`: `tool_name` / `tool_input` → `toolCall.name` / `toolCall.args` (`command`, `CommandLine`, `file_path`, `path`, `Path`, `Target`, `url`, `pattern`, or `ServerName/ToolName` for `call_mcp_tool` with `HIDDEN_ARGUMENT` and `SESSION_KEY_IN_TEXT` scrubbing on `Arguments`).
- **Hook stdout for `platform === 'antigravity'`:**
  - `SessionStart` or `PreInvocation` with `response.context`:
    `{"injectSteps":[{"systemMessage":{"systemMessage":response.context}}]}`
  - `Stop` with `response.action === 'blocked'` and `response.reason`:
    `{"decision":"continue","reason":response.reason}`
  - Everything else: empty string (or `{}` across `renderHookOutput` and `hook.ts` error/early paths if the spike shows Antigravity requires valid JSON on stdout).

## Task 0 spike checklist

Run in a fresh Antigravity session against a local echo/logger server before building Tasks 2–4:

| Question                                                                                                                                                                                                                            | Result  |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------- |
| Does `mcp_config.json` expand `${AGENT_BUS_TOKEN_ANTIGRAVITY}` in `headers`?                                                                                                                                                        | Pending |
| Does Antigravity pass `structuredContent`, `content`, or both to the model?                                                                                                                                                         | Pending |
| Does `timeoutSeconds: 600` (and `notifications/progress` heartbeats) hold past 180 s?                                                                                                                                               | Pending |
| Exact stdin fields on `SessionStart`, `PreInvocation` (`invocationNum` across Turn 1 tool loop vs Turn 2, `lastUserInput`, `cwd` vs `workspacePaths`), and `Stop` (`continuationActive`, `fullyIdle`, any assistant message field)? | Pending |
| Does empty stdout (exit 0) succeed cleanly on `cmd /c` hooks when nothing is injected/continued, or is `{}` required?                                                                                                               | Pending |
| Does `Stop` `{"decision":"continue","reason":…}` re-enter the loop and set `continuationActive: true` on the next `Stop`?                                                                                                           | Pending |

## Live check (after build)

1. Start a fresh Antigravity session in a repo: `SessionStart` injects `antigravity/<project>/<id>` and secret key, and claims any configured repo lease.
2. Sign-in race: start a session with the broker down, then start the broker and send a prompt: `PreInvocation` delivers the bus ID and key once, then stays silent on later invocations and tool calls.
3. Outbound & interactive: `notify_human`, `ask_human` (buttons + reply), and `wait_for_reply` work; `from`/`trust` labels are visible to the model.
4. `Stop` continuation: reply in Slack while the agent works; `Stop` blocks with `decision: "continue"`, the agent acts on the reply, and the second `Stop` (`continuationActive: true`) confirms delivery with `✅`.
5. Cross-platform task: hand a task between Antigravity and Claude Code / Codex, verifying Slack approval, `list_agents`, `claim_task`, `send_message`, and `update_task`.
