---
name: plan-review
description: 'Get a plan reviewed by a separate Claude session before executing it, especially security-critical ones'
type: feedback
---

After writing a plan with `writing-plans` and doing its self-review, have a
separate Claude session review it (read-only, findings ranked by severity,
each checked against the code) before execution starts. Fold every finding
into the spec and plan, and note the review in the spec.

**Why:** on 2026-12-02 Nick asked whether the Phase 4 plan had been
reviewed by another Claude. The separate review then found 3 blockers the
self-review missed, among them Node's `fetch` dropping a held response
after 300 s and cancels that stopped working once the DM was sent.

**How to apply:** offer (or, when asked, start) the review session right
after the self-review, before asking which execution method to use. Brief
it on the spec, the plan and the code the plan touches. Related:
[[pr-review-sessions]].
