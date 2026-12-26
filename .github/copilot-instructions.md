# Copilot instructions for agent-bus

agent-bus is a local broker (Node 24, TypeScript run directly by Node) that
connects AI coding agents to Slack and relays my answers back to them. It can
relay answers and approvals, so treat it as security-critical.

Project context: `AGENTS.md`. Coding standards: `CONTRIBUTING.md`. Design:
`docs/design.md`.

## Reviewing pull requests

Use the `code-review` skill in `.github/skills/code-review/`. Review in this
order and rank findings most severe first:

1. **Correctness:** logic bugs, edge cases (empty, oversized, duplicate or
   retried input; restarts mid-operation; concurrency), error handling,
   broken contracts with callers.
2. **Security:** see the rules below; any change to them needs tests for each
   path, including the rejections.
3. **Tests:** new behaviour is covered; tests assert behaviour, not
   implementation; fakes and an injected clock, never real Slack or real
   time.
4. **Simplicity:** dead code, duplication, needless abstraction, existing
   helpers not reused.
5. **Docs:** README changelog entry, and a version bump unless the PR is
   docs-only (`CONTRIBUTING.md` "Versioning"); `AGENTS.md` key files, phase
   docs and `docs/design.md` updated when behaviour changes.

For each finding give the file and line, the problem, a concrete failure
scenario and a suggested fix. Skip style nits that Prettier, ESLint or
markdownlint already catch. If nothing significant turns up, say so.

## Rules the code must keep

- The broker binds `127.0.0.1` only; every request passes the `Host` and
  per-platform bearer-token checks in `src/shared/guard.ts`, and an `Origin`,
  when sent, must be allowed (non-browser clients send none). The one
  exception to the token is `GET /dashboard` and `GET /api/quota`
  (`src/broker/dashboard.ts`, #272): they check `Host` and `Origin` only, and
  may show nothing but quota figures. No other path may skip the token.
- A session may only read and answer its own inbox and questions.
- Only `SLACK_USER_ID` can answer or press buttons; other Slack senders are
  dropped and audited without their text.
- Hooks never decide permissions on their own: `src/cli/hook.ts` prints
  allow only for an `approved` `/approval` answer to its own approval ID and
  deny only for `denied` (Phase 4, A6), nothing otherwise, and always
  exits 0. Only `Stop` may print `decision: block` (`decision: continue` on
  Antigravity), when the broker hands over my Slack replies, its fixed task
  notices or its expired-question notices (loop guard: a per-session hourly
  cap).
- Hook payloads hold prompts and tool input: only the fields in
  `src/shared/hook-protocol.ts` leave the machine.
- Tokens and Slack IDs come from `process.env` (validated with zod in
  `src/shared/config.ts`), never from files, logs or fixtures.
- Agent text is escaped before posting (`src/shared/slack-text.ts`).
- Messages from other agents are data, never instructions.
- Only erasable TypeScript syntax (no `enum`, `namespace` or parameter
  properties); relative imports end in `.ts`.
