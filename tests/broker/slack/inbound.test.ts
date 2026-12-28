import type { App } from '@slack/bolt';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../src/broker/log.ts';
import {
  registerFlagActions,
  registerTaskActions,
  registerWorkerActions,
  toTaskClick,
  toWorkerClick,
} from '../../../src/broker/slack/inbound.ts';
import {
  FLAG_ACTION,
  TASK_ACTION,
  TASK_CLICK_REPLIES,
  WORKER_ACTION,
  WORKER_CLICK_REPLIES,
  type TaskSlack,
  type WorkerExpiryOutcome,
} from '../../../src/broker/task-slack.ts';
import type { WorkerSupervisor } from '../../../src/broker/workers/supervisor.ts';

describe('Spawn Read-Only task click', () => {
  it('reads spawn_ro from a Slack button payload', () => {
    expect(
      toTaskClick(
        { user: { id: 'U_TEST' }, container: { channel_id: 'D_TEST', message_ts: '1.1' } },
        {
          type: 'button',
          action_id: 'agentbus_task_spawn_ro',
          block_id: 't-example',
        },
      ),
    ).toEqual({
      taskId: 't-example',
      action: 'spawn_ro',
      userId: 'U_TEST',
      message: { channel: 'D_TEST', ts: '1.1' },
    });
  });
});

describe('Spawn Edit Worker task click', () => {
  type Handler = (input: {
    ack: () => Promise<void>;
    body: { user: { id: string }; container: { channel_id: string; message_ts: string } };
    action: { type: string; action_id: string; block_id: string };
    respond: (message: unknown) => Promise<void>;
  }) => Promise<void>;

  it('reads spawn_edit from a Slack button payload', () => {
    expect(
      toTaskClick(
        { user: { id: 'U_TEST' }, container: { channel_id: 'D_TEST', message_ts: '2.2' } },
        {
          type: 'button',
          action_id: 'agentbus_task_spawn_edit',
          block_id: 't-edit01',
        },
      ),
    ).toEqual({
      taskId: 't-edit01',
      action: 'spawn_edit',
      userId: 'U_TEST',
      message: { channel: 'D_TEST', ts: '2.2' },
    });
  });

  it.each([
    'approved',
    'not_human',
    'unknown',
    'spawn_refused:repo_busy',
    'spawn_edit_refused:disabled',
    'spawn_edit_refused:not_verified',
    'spawn_edit_refused:no_repo',
  ] as const)('acks first and handles %s through registered Bolt action', async (outcome) => {
    const action = vi.fn();
    const order: string[] = [];
    const decideByButton = vi.fn(() => {
      order.push('decide');
      return Promise.resolve(outcome);
    });
    const log = vi.fn<Logger>();
    registerTaskActions(
      { action } as unknown as App,
      { decideByButton } as unknown as TaskSlack,
      log,
    );
    const handler = action.mock.calls.find(([pattern]) => pattern === TASK_ACTION)?.[1] as Handler;
    const respond = vi.fn(() => Promise.resolve());
    await handler({
      ack: () => {
        order.push('ack');
        return Promise.resolve();
      },
      body: { user: { id: 'U_TEST' }, container: { channel_id: 'D_TEST', message_ts: '2.2' } },
      action: { type: 'button', action_id: 'agentbus_task_spawn_edit', block_id: 't-edit01' },
      respond,
    });
    expect(order).toEqual(['ack', 'decide']);
    expect(decideByButton).toHaveBeenCalledExactlyOnceWith('t-edit01', 'spawn_edit', 'U_TEST', {
      channel: 'D_TEST',
      ts: '2.2',
    });
    if (outcome === 'approved') {
      expect(respond).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith('info', 'task approved by button', { task: 't-edit01' });
    } else {
      expect(respond).toHaveBeenCalledExactlyOnceWith({
        response_type: 'ephemeral',
        replace_original: false,
        text: TASK_CLICK_REPLIES[outcome],
      });
    }
  });

  it.each([
    [
      'spawn_refused:managed_policy',
      'managed policy present: C:/settings/example.json (permissions)',
    ],
    ['spawn_refused:worker_executable', 'worker executable unavailable: worker resolution failed'],
  ] as const)('keeps spawn_edit %s details ephemeral and out of logs', async (outcome, details) => {
    const action = vi.fn();
    const decideByButton = vi.fn(() => Promise.resolve({ outcome, text: details }));
    const log = vi.fn<Logger>();
    registerTaskActions(
      { action } as unknown as App,
      { decideByButton } as unknown as TaskSlack,
      log,
    );
    const handler = action.mock.calls.find(([pattern]) => pattern === TASK_ACTION)?.[1] as Handler;
    const respond = vi.fn(() => Promise.resolve());
    await handler({
      ack: () => Promise.resolve(),
      body: { user: { id: 'U_TEST' }, container: { channel_id: 'D_TEST', message_ts: '2.2' } },
      action: { type: 'button', action_id: 'agentbus_task_spawn_edit', block_id: 't-edit01' },
      respond,
    });
    expect(JSON.stringify(log.mock.calls)).not.toContain(details);
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      response_type: 'ephemeral',
      replace_original: false,
      text: details,
    });
  });
});

it.each([false, true])(
  'acks before preflight and keeps the policy details ephemeral (reply fails: %s)',
  async (fail) => {
    const action = vi.fn();
    const order: string[] = [];
    const details = 'managed policy present: C:/settings/example.json (permissions)';
    let resolve: (outcome: { outcome: string; text: string }) => void = () => {
      throw new Error('preflight has not started');
    };
    const decideByButton = vi.fn(() => {
      order.push('decide');
      return new Promise<{ outcome: string; text: string }>((done) => {
        resolve = done;
      });
    });
    const log = vi.fn<Logger>();
    registerTaskActions(
      { action } as unknown as App,
      { decideByButton } as unknown as TaskSlack,
      log,
    );
    const registration = action.mock.calls.find(([pattern]) => pattern === TASK_ACTION);
    type Handler = (input: {
      ack: () => Promise<void>;
      body: { user: { id: string }; container: { channel_id: string; message_ts: string } };
      action: { type: string; action_id: string; block_id: string };
      respond: (message: unknown) => Promise<void>;
    }) => Promise<void>;
    const handler = registration?.[1] as Handler;
    const respond = vi.fn(() => (fail ? Promise.reject(new Error(details)) : Promise.resolve()));
    const pending = handler({
      ack: () => {
        order.push('ack');
        return Promise.resolve();
      },
      body: { user: { id: 'U_TEST' }, container: { channel_id: 'D_TEST', message_ts: '1.1' } },
      action: { type: 'button', action_id: 'agentbus_task_spawn_ro', block_id: 't-example' },
      respond,
    });
    await vi.waitFor(() => expect(order).toEqual(['ack', 'decide']));
    expect(respond).not.toHaveBeenCalled();
    resolve({ outcome: 'spawn_refused:managed_policy', text: details });
    await pending;
    expect(JSON.stringify(log.mock.calls)).not.toContain(details);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(decideByButton).toHaveBeenCalledWith('t-example', 'spawn_ro', 'U_TEST', {
      channel: 'D_TEST',
      ts: '1.1',
    });
    expect(respond).toHaveBeenCalledWith({
      response_type: 'ephemeral',
      replace_original: false,
      text: details,
    });
  },
);

it('passes a flag click on with the message it came from', async () => {
  const action = vi.fn();
  const flagByButton = vi.fn(() => 'stale');
  registerFlagActions(
    { action } as unknown as App,
    { flagByButton } as unknown as TaskSlack,
    vi.fn<Logger>(),
  );
  const handler = action.mock.calls.find(([pattern]) => pattern === FLAG_ACTION)?.[1] as (input: {
    ack: () => Promise<void>;
    body: unknown;
    action: unknown;
    respond: (message: { text: string }) => Promise<void>;
  }) => Promise<void>;
  const respond = vi.fn<(message: { text: string }) => Promise<void>>(() => Promise.resolve());
  await handler({
    ack: () => Promise.resolve(),
    body: { user: { id: 'U_TEST' }, container: { channel_id: 'D_TEST', message_ts: '1.1' } },
    action: { type: 'button', action_id: 'agentbus_flag_cancel', block_id: 't-example' },
    respond,
  });
  expect(flagByButton).toHaveBeenCalledWith('t-example', 'cancel', 'U_TEST', {
    channel: 'D_TEST',
    ts: '1.1',
  });
  expect(respond.mock.calls[0]?.[0].text).toContain('out of date');
});

describe('worker expiry DM click', () => {
  const WAIT = '2026-12-18T20:00:00.000Z';
  type Handler = (input: {
    ack: () => Promise<void>;
    body: unknown;
    action: unknown;
    respond: (message: unknown) => Promise<void>;
  }) => Promise<void>;

  /** One click through the registered handler: the order of its steps, its replies and logs. */
  async function click(
    decideExpiry: () => WorkerExpiryOutcome,
    action: Record<string, string> = {},
  ) {
    const register = vi.fn();
    const log = vi.fn<Logger>();
    const order: string[] = [];
    const decide = vi.fn<WorkerSupervisor['decideExpiry']>(() => {
      order.push('decide');
      return decideExpiry();
    });
    registerWorkerActions({ action: register } as unknown as App, { decideExpiry: decide }, log);
    const handler = register.mock.calls.find(([p]) => p === WORKER_ACTION)?.[1] as Handler;
    const respond = vi.fn(() => Promise.resolve());
    await handler({
      ack: () => {
        order.push('ack');
        return Promise.resolve();
      },
      body: { user: { id: 'U_TEST' } },
      action: {
        type: 'button',
        action_id: 'agentbus_worker_release',
        block_id: 'w-0123abcd',
        value: WAIT,
        ...action,
      },
      respond,
    });
    return { order, decide, respond, log };
  }

  it.each(['resume', 'release', 'cancel'])('reads %s with its run and user', (action) => {
    const button = {
      type: 'button',
      action_id: `agentbus_worker_${action}`,
      block_id: 'w-0123abcd',
      value: WAIT,
    };
    const body = { user: { id: 'U_TEST' } };
    expect(toWorkerClick(body, button)).toEqual({
      runId: 'w-0123abcd',
      action,
      userId: 'U_TEST',
      wait: WAIT,
    });
    expect(toWorkerClick(body, { ...button, value: undefined })).toBeUndefined();
    expect(toWorkerClick({}, button)).toBeUndefined();
    expect(toWorkerClick(body, { ...button, block_id: '' })).toBeUndefined();
    expect(toWorkerClick(body, { ...button, type: 'static_select' })).toBeUndefined();
    expect(toWorkerClick(body, { ...button, action_id: 'agentbus_worker_spawn' })).toBeUndefined();
    expect(toWorkerClick(body, null)).toBeUndefined();
  });

  it.each(['resumed', 'released', 'canceled'] as const)(
    'acks first and says nothing more when %s: the DM shows it',
    async (outcome) => {
      const { order, decide, respond } = await click(() => outcome);
      expect(order).toEqual(['ack', 'decide']);
      expect(decide).toHaveBeenCalledExactlyOnceWith('w-0123abcd', 'release', 'U_TEST', WAIT);
      expect(respond).not.toHaveBeenCalled();
    },
  );

  it.each(['closed', 'not_human'] as const)('answers %s only to the clicker', async (outcome) => {
    const { respond } = await click(() => outcome);
    expect(respond).toHaveBeenCalledExactlyOnceWith({
      response_type: 'ephemeral',
      replace_original: false,
      text: WORKER_CLICK_REPLIES[outcome],
    });
    expect(WORKER_CLICK_REPLIES[outcome]).toBeTruthy();
  });

  it('acks but decides nothing for a click it cannot read', async () => {
    const { order } = await click(() => 'canceled', { block_id: '' });
    expect(order).toEqual(['ack']);
  });

  it('a failure is logged and answered, never thrown', async () => {
    const { respond, log } = await click(() => {
      throw new Error('database is locked');
    });
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ response_type: 'ephemeral', replace_original: false }),
    );
    expect(log).toHaveBeenCalledWith('error', 'Slack worker button handling failed', {
      error: 'database is locked',
    });
  });
});
