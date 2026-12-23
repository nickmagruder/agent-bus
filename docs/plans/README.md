# Implementation plans

Every implementation plan for agent-bus is written with the `writing-plans`
skill. Use the skill for every plan, whatever its size: a one-file change gets
one task. Drafts stay in an uncommitted local file (Claude Code plan-mode file
or session scratchpad); once approved, the plan moves into GitHub issues and no
plan file is committed. These rules override the skill where they differ. They
copy what the maintainer's shared standards say, so agents that can't read those
standards still follow them.

The skill and its executors are vendored in `.github/skills/` from
[obra/superpowers](https://github.com/obra/superpowers) (see each folder's
`UPSTREAM.md`): `writing-plans`, `executing-plans`,
`subagent-driven-development`, `using-git-worktrees` and
`requesting-code-review`.

## Plans

Newest first; status lives in each plan's issue.

### Active plans (in GitHub issues)

- [#273](https://github.com/nickmagruder/agent-bus/issues/273): per-task usage stats (design in [task-usage.md](../task-usage.md), waiting for approval)
- [#341](https://github.com/nickmagruder/agent-bus/issues/341): DM when a session sits idle on a question to Nick
- [#200](https://github.com/nickmagruder/agent-bus/issues/200): typed review tasks auto-approved and auto-run without Nick
- [#238](https://github.com/nickmagruder/agent-bus/issues/238): Codex integration (attended routing, quota-aware selection and gates for native workers)
- [#177](https://github.com/nickmagruder/agent-bus/issues/177): D2 Spawn Read-Only workers, hibernation and auto-resume

### Finished plans (pre-2026-12-21)

Plan files finished before 2026-12-21 stay here as a historical record.

- [Claude approval completion](2026-12-16-claude-approval-completion.md)
  covers exact completion matching and safe handling of ID-less prompts
  ([#278](https://github.com/nickmagruder/agent-bus/issues/278)).
- [Codex CLI launch attribution](2026-12-14-codex-cli-launch.md) covers the
  non-daemon launcher and routing exclusion ([#258](https://github.com/nickmagruder/agent-bus/issues/258)).
- [Codex Desktop resume](2026-12-14-codex-desktop-resume.md) covers credential delivery after reopening a thread ([#260](https://github.com/nickmagruder/agent-bus/issues/260)).
- [`2026-12-14-quota-visibility.md`](2026-12-14-quota-visibility.md): full per-window quota visibility, card observation timestamps, and Claude source notes ([#265](https://github.com/nickmagruder/agent-bus/issues/265)).
- [`2026-12-10-phase-5-wave-2-worker-adapter.md`](2026-12-10-phase-5-wave-2-worker-adapter.md): the ACP worker adapter ([#175](https://github.com/nickmagruder/agent-bus/issues/175))
- [`2026-12-07-batch-task-approvals.md`](2026-12-07-batch-task-approvals.md): batched task approvals ([#188](https://github.com/nickmagruder/agent-bus/issues/188))
- [`2026-12-06-phase-5-wave-1-cli-parity.md`](2026-12-06-phase-5-wave-1-cli-parity.md): Phase 5 Wave 1, CLI parity
- [`2026-12-03-antigravity.md`](2026-12-03-antigravity.md): Google Antigravity integration
- [`2026-12-02-phase-4-remote-approvals.md`](2026-12-02-phase-4-remote-approvals.md): Phase 4, remote approvals

## Rules

- **Where the draft goes:** an uncommitted local file — the plan-mode file in
  Claude Code plan mode, else the session's scratchpad (this overrides the
  skill's `docs/superpowers/plans/`). A reviewer that can't read that file gets
  the draft as an issue comment marked "Draft".
- **Move approved plans into issues:** once approved, move the plan into GitHub
  issues before any task starts, and don't keep or commit a plan file:
  - **One PR:** the whole plan goes in that PR's issue.
  - **Several PRs:** the parent issue gets everything the tasks share (goal,
    spec link, decisions, constraints, Review Focus, PR split) and lists every
    sub-issue with a checkbox under `## Sub-issues`. Each sub-issue gets the
    full text of its own tasks, says to read the parent first, and is linked to
    the parent with GitHub's `sub_issues` API (not just `"Part of #N"` text).
  - Copy the text verbatim (don't summarize) and turn relative links into full
    URLs. An issue body holds 65,536 characters; put any overflow in a comment
    on the same issue and link it from the body.
- **Public repo:** before posting a plan to GitHub issues, read every line as a
  stranger would: no tokens, Slack IDs, personal paths, local setup or
  private-repo details (the same check as `AGENTS.md` "Memory"). An edit doesn't
  remove old text from an issue's history.
- **Changing an approved plan:** edit the issue body, and comment with what
  changed and why. Results go in comments on the issue they belong to.
- **Spec:** the plan header's **Spec** line links the design doc
  (`docs/design.md` or a phase doc) or, failing that, the GitHub issue.
- **No spec yet:** when the only spec is a roadmap line or an issue with no
  design, write the phase or design doc first (open decisions asked as
  questions), then plan from it.
- **Review before executing:** a plan with more than one task, or one that
  touches security, approval, concurrency or data-migration code, gets a
  review from a separate session (never the plan's author; the reviewer is
  picked as clankers `standards/git.md` "Who reviews" says) after the
  skill's self-review and before any task starts. It reads the spec, the
  plan and the code the plan touches, read-only, and ranks its findings by
  severity, each checked against the code. Fold each finding into the spec
  and plan or record why it's rejected, note the review (date and blocker
  count) in the phase doc (or as an issue comment when that's the spec), then
  ask for the execution method.
- **PR size:** the plan says which tasks each PR holds and estimates each PR's
  changed lines, aiming for about 500. That estimate is for planning only:
  write no size target or size stop for the executor.
- **Status:** the steps' `- [ ]` boxes in the issue are the executor's working
  list; tick them there as steps finish.
- **Commit messages** are a plain imperative summary of 72 characters or
  less ("Add CSV export"), not the template's `feat:` prefix. Agents end them
  with their tool's co-author line.
- **Plan file for executors:** both executor skills read the plan from a file.
  Save the issue's body (or the parent's body followed by the sub-issue's, plus
  any overflow comment; `gh issue view <n> --json body --jq .body`) to one file
  in the scratchpad. It's a working copy: never commit it, and if it differs
  from the issue, the issue wins.
- **Executing:** the handoff's two options are `subagent-driven-development`
  and `executing-plans`. Both run the final whole-branch review with
  `requesting-code-review/code-reviewer.md`. The PR still gets its own AI
  review afterwards, using `.github/skills/code-review/`.
- **Worktrees** (`using-git-worktrees`): this is the declared preference, so
  don't ask. Use one the session already has, else the harness's worktree
  tool, else a worktree outside the repo (the session's scratch or temp
  folder). Set it up by linking `node_modules` from the main checkout (or `npm ci`
  if there isn't one) and running `npx husky`, not `npm install`. Never use `.worktrees/` in the repo: the skill would then
  commit a `.gitignore` change.
- **Merging:** executors never merge, push to `main` or publish without
  asking. A PR merges only when the maintainer asks. `requesting-code-review`
  is the author's own in-branch review: it never replaces the PR's AI review,
  in a plan or outside one.

## Skill names

`superpowers:<name>` means the vendored `<name>` skill. The ones that aren't
vendored map like this:

| Named, not vendored              | Use instead                                                             |
| -------------------------------- | ----------------------------------------------------------------------- |
| `brainstorming`                  | Split the spec into separate plans yourself                             |
| `test-driven-development`        | Write the failing test first, watch it fail, then make it pass (Vitest) |
| `systematic-debugging`           | Find the root cause, simplest checks first; never patch the symptom     |
| `verification-before-completion` | Run `npm run check` and read its output before saying it's done         |
| `finishing-a-development-branch` | Push the branch, open a PR and request its AI review                    |
| `using-superpowers` references   | Without a subagent tool, use `executing-plans`                          |
