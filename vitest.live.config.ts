import { defineConfig } from 'vitest/config';

/**
 * Live Claude worker checks (`npm run test:live`, D-D): the real
 * `claude-agent-acp` and `claude.exe` under the Job Object helper. Windows
 * only, with `npm run workers:install` done and Claude signed in; not in
 * `npm run check` or CI. Files run one at a time: each starts real workers.
 */
export default defineConfig({
  test: {
    include: ['tests/live/**/*.live.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 180_000,
    hookTimeout: 180_000,
  },
});
