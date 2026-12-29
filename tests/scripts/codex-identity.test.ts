import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { identityExitCode, probe } from '../../scripts/codex-identity.ts';

const init = JSON.stringify({ id: 1, result: { userAgent: 'test' } });
function reply(account: unknown): string {
  return JSON.stringify({ id: 2, result: { account, requiresOpenaiAuth: true } });
}
const subscription = reply({ type: 'chatgpt' });
const none = reply(null);

describe('manual identity gate', () => {
  it('requests the account once after initialization and drains notifications', async () => {
    const read = vi.fn();
    const close = vi.fn();
    const input = Readable.from([init, '{"method":"notice"}', subscription]);
    expect(await probe(input, read, close)).toBe('pass');
    expect(read).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
  });

  it('distinguishes a null account from a missing response', async () => {
    expect(await probe(Readable.from([init, none]), vi.fn(), vi.fn())).toBe('fail');
    expect(await probe(Readable.from([init]), vi.fn(), vi.fn())).toBe('unknown');
  });

  it.each([
    { name: 'early identity', lines: [subscription, init], requests: 0 },
    { name: 'duplicate initialize', lines: [init, init, subscription], requests: 1 },
    { name: 'duplicate account', lines: [init, subscription, none], requests: 1 },
    { name: 'non-subscription', lines: [init, reply({ type: 'apiKey' })], requests: 1 },
    { name: 'invalid shape', lines: [init, '{"id":2}'], requests: 1 },
    { name: 'unrelated response', lines: [init, '{"id":3}', subscription], requests: 1 },
    {
      name: 'malformed private reply',
      lines: [init, '{"account":private-account-canary}'],
      requests: 1,
    },
  ])('rejects $name with a fixed verdict', async ({ lines, requests }) => {
    const read = vi.fn();
    await expect(probe(Readable.from(lines), read, vi.fn())).resolves.toBe('unknown');
    expect(read).toHaveBeenCalledTimes(requests);
  });

  it.each([
    ['pass', 'fail', 0],
    ['fail', 'pass', 0],
    ['unknown', 'pass', 0],
    ['fail', 'fail', 1],
    ['unknown', 'fail', 2],
    ['fail', 'unknown', 2],
    ['unknown', 'unknown', 2],
  ] as const)('maps %s and %s to exit %i', async (first, second, code) => {
    const check = vi.fn(async (mode: 'keyring' | 'default') =>
      mode === 'keyring' ? first : second,
    );
    expect(await identityExitCode(check)).toBe(code);
    expect(check.mock.calls).toEqual(first === 'pass' ? [['keyring']] : [['keyring'], ['default']]);
  });
});
