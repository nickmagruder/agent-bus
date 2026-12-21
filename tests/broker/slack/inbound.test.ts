import type { App } from '@slack/bolt';
import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../src/broker/log.ts';
import { registerTaskActions, toTaskClick } from '../../../src/broker/slack/inbound.ts';
import { TASK_ACTION, type TaskSlack } from '../../../src/broker/task-slack.ts';

describe('Spawn Read-Only task click', () => {
  it('reads spawn_ro from a Slack button payload', () => {
    expect(
      toTaskClick(
        { user: { id: 'U_TEST' } },
        {
          type: 'button',
          action_id: 'agentbus_task_spawn_ro',
          block_id: 't-example',
        },
      ),
    ).toEqual({ taskId: 't-example', action: 'spawn_ro', userId: 'U_TEST' });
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
      body: { user: { id: string } };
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
      body: { user: { id: 'U_TEST' } },
      action: { type: 'button', action_id: 'agentbus_task_spawn_ro', block_id: 't-example' },
      respond,
    });
    await vi.waitFor(() => expect(order).toEqual(['ack', 'decide']));
    expect(respond).not.toHaveBeenCalled();
    resolve({ outcome: 'spawn_refused:managed_policy', text: details });
    await pending;
    expect(JSON.stringify(log.mock.calls)).not.toContain(details);
    expect(respond).toHaveBeenCalledTimes(1);
    expect(decideByButton).toHaveBeenCalledWith('t-example', 'spawn_ro', 'U_TEST');
    expect(respond).toHaveBeenCalledWith({
      response_type: 'ephemeral',
      replace_original: false,
      text: details,
    });
  },
);
