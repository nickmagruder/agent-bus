# Batch task approvals into one Slack DM Implementation Plan

> **For agentic workers:** executed inline (`executing-plans`).

**Goal:** Several tasks one session creates can be approved or canceled from one Slack DM, without changing how any approval is decided.

**Architecture:** A new plural MCP tool `create_tasks` (Nick's decision, 2026-12-07, in the Orchestrator session) opens 1 to 5 tasks in one transaction and writes **one** approval DM for the set. The tasks share one outbox post (`approval_post_id`), and the DM is rendered from the broker's records of the tasks on that post, so no schema change is needed. Every row's Approve and Cancel are the existing buttons (`agentbus_task_approve|cancel`, block ID = task ID); the footer adds `agentbus_batch_approve|cancel` (block ID `batch-<post>`), which name no task: the broker decides each task still waiting and unexpired on that post through the same compare-and-swap as a single click (P5-7: the button `action_id` binds each approval).

**Tech Stack:** Node 24 (type stripping), TypeScript, `node:sqlite`, Vitest.

**Spec:** [GitHub issue #188](https://github.com/nickmagruder/agent-bus/issues/188), within [`docs/phase-3.md`](../phase-3.md).

## Decisions

- `create_tasks`, not a `batch` key on `create_task` and not an automatic time window (Nick, 2026-12-07; an earlier answer to the key was superseded). The DM is written once with every task in it: nothing is held and a posted DM is never edited to add a task, so "Approve all" covers exactly the set the caller meant. Single `create_task` is unchanged.
- "Reject" is the existing **Cancel** (approval `canceled`, task `canceled`).
- All or nothing: every task passes the checks `create_task` runs (size, secrets, target, hop and loop, hourly cap, open-per-target, waiting-approval cap), counting the call's earlier tasks against the caps; one refusal creates none.
- Size cap `TASK_LIMITS.batchMax` = 5, equal to the waiting-approval cap, so a call can fill it and the DM stays well under Slack's 50 blocks.
- Approve all and Cancel all, and a task's own buttons, skip a task that is decided, not `submitted`, or past `approval_expires_at` (the 30 s tick expires it), so an expired task is never approved in the gap before the tick.
- One reminder per DM, not per task.

## Tasks

- [x] `TaskService.createTasks` and the shared `prepare` checks (`tasks.ts`); `create_tasks` MCP tool (`mcp.ts`).
- [x] `TaskSlack.createdMany`: one DM for the set, written from the records once the tasks point at it; `created` is the one-task case.
- [x] `applyDecision` shared by the single and batch buttons, with the expiry check; `decideBatchByButton`, audit `task.batch_decided`.
- [x] `toBatchClick` and the Bolt handler (`slack/inbound.ts`).
- [x] Tests (`tests/broker/task-batch.test.ts`, `tasks.test.ts`): one DM, no edit, all-or-nothing validation, cumulative caps, single-task shape, mixed approved/canceled/expired, repeat clicks, non-Nick clicks, forged block IDs, #192 line per task, wake, one reminder, expired click before the tick.
- [x] README (tool table, changelog), `AGENTS.md`, `docs/phase-3.md`, version 0.29.6.
