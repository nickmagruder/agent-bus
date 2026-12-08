# Batch task approvals into one Slack DM Implementation Plan

> **For agentic workers:** executed inline (`executing-plans`).

**Goal:** Several tasks one session creates can be approved or canceled from one Slack DM, without changing how any approval is decided.

**Architecture:** Opt-in `batch` key on `create_task` (Nick chose this over an automatic time window, 2026-12-07). Tasks of one creator with the same key share one approval DM: they point at the same outbox post (`approval_post_id`), and the DM is rendered from the broker's records of the tasks on that post. Every row's Approve and Cancel are the existing buttons (`agentbus_task_approve|cancel`, block ID = task ID); the footer adds `agentbus_batch_approve|cancel` (block ID `batch-<post>`), which name no task: the broker decides each task still waiting and unexpired on that post through the same compare-and-swap as a single click (P5-7: the button `action_id` binds each approval).

**Tech Stack:** Node 24, TypeScript, `node:sqlite`, Vitest.

**Spec:** [GitHub issue #188](https://github.com/nickmagruder/agent-bus/issues/188), within [`docs/phase-3.md`](../phase-3.md).

## Decisions

- Opt-in key, not automatic: no behaviour change without it; a time window would delay or rewrite every lone task's DM.
- "Reject" is the existing **Cancel** (approval `canceled`, task `canceled`), so a batch uses the same words.
- Approve all and Cancel all skip a task that is decided, not `submitted`, or past `approval_expires_at` (the 30 s tick expires it), so an expired task is never approved in the gap before the tick.
- A batch DM holds at most `TASK_SLACK.batchMax` (10) tasks (2 blocks each, under Slack's 50); the per-platform cap of 5 waiting tasks bounds it further. The next keyed task starts a new DM.
- Schema v14 adds `tasks.batch_key` (write-once, only used to find the DM to join). Phase 5's planned v14 renumbers when it lands.

## Tasks

- [x] Migration, `NewTask.batchKey`, `findBatchPeer`, `tasksOnApprovalPost` (`task-store.ts`, `store.ts`).
- [x] `create_task` `batch` argument, validated (`mcp.ts`, `tasks.ts`).
- [x] `TaskSlack.created` joins a peer's DM and re-renders it; one `showApprovalPost` renders any DM from its tasks.
- [x] `applyDecision` shared by the single and batch buttons; `decideBatchByButton`, audit `task.batch_decided`.
- [x] `toBatchClick` and the Bolt handler (`slack/inbound.ts`).
- [x] Tests (`tests/broker/task-batch.test.ts`): grouping, no-key and lone-key shapes, join after send, single approval inside a batch, mixed approved/canceled/expired, repeat clicks, non-Nick clicks, forged block IDs, #192 follow-up per task, wake.
- [x] README (tool table, changelog), `AGENTS.md` key file, version 0.29.6.

## Known limit

A joining task edits the sent DM through the fire-and-forget editor; two edits in quick succession could land out of order. Any later click re-renders the DM from the records, so it self-corrects, and no button's authority depends on the display.
