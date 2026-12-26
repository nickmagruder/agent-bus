---
applyTo: 'src/shared/guard.ts,src/shared/config.ts,src/shared/hook-protocol.ts,src/shared/slack-text.ts,src/broker/http.ts,src/broker/dashboard.ts,src/broker/approvals.ts,src/broker/approval-tier.ts,src/broker/mcp.ts,src/broker/review-tasks.ts,src/broker/service.ts,src/broker/inbox.ts,src/broker/questions.ts,src/broker/slack/inbound.ts,src/broker/store.ts,src/broker/log.ts,src/cli/**/*.ts'
---

# Security-critical code

These files decide who may call the broker, whose Slack messages reach an
agent, which session owns what, and what leaves the machine. Review every
change here as a possible security regression.

- **Request checks:** a missing or wrong `Host` or bearer token must be
  rejected before any work is done. An `Origin` is optional (hooks and other
  non-browser clients send none) but must be rejected when present and not
  allowed. Tokens are compared in constant time; one platform's token must
  never act as another platform. Only `GET /dashboard` and `GET /api/quota`
  (#272) need no token, since a browser can't send one: they still check `Host`
  and `Origin`, are read-only, and may show nothing but quota figures. Another
  path without a token, or a secret, session ID or account detail in these two,
  is a finding.
- **Ownership:** every tool that takes a session or question ID checks that the
  caller's platform owns it. Look for a new code path that skips the check.
- **Slack input:** only events from `SLACK_USER_ID` count. Bots, other users,
  edits, joins and retries are dropped (retries idempotently) and audited
  without their text. Button clicks are checked the same way.
- **Hooks:** return allow/deny only for an `approved`/`denied` `/approval`
  answer to the hook's own approval ID (Phase 4, A6), never otherwise; never
  throw out of `main`; exit 0 on every path. `/approval` answers only the
  caller's own app session's approvals. Only `Stop` may block, and only with the session's undelivered
  inbox as the reason (my Slack replies, outcomes of its own questions,
  including expired ones with the agent's own default, and agent-bus's fixed
  task notices; never another agent's text), within
  `LIMITS.stopBlocksPerSession` per hour. Replies handed to a Stop hook are
  confirmed (✅) only by the next `stop_hook_active` Stop, and go back to the
  inbox if the response isn't written or another turn event comes first
  (`src/broker/stop-hook.ts`); a change to that path needs tests for every
  branch. Only the fields defined in
  `src/shared/hook-protocol.ts` are sent, within its size limits; nothing
  named like a secret or a body.
- **Output to Slack:** agent text goes through the escaping in
  `src/shared/slack-text.ts` so it can't mention `@channel` or disguise a link.
- **Caps and throttles** must still apply on the new path.
- **Storage and logs:** no token, Slack secret or full hook payload is written
  to the database, the audit log or the log files; denied Slack messages are
  audited without their text.
- **Tests:** every new or changed check has a test for the accepted case and
  each rejected case. A PR that changes these files without such tests is a
  finding.
