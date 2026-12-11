import { defineConfig } from 'vitest/config';

/**
 * Windows-only tests (`npm run test:win`, D-D): the Job Object helper on a
 * real machine. Not in `npm run check` or CI, which run on ubuntu. Files run
 * one at a time, since each starts real process trees.
 */
export default defineConfig({
  test: {
    include: ['tests/win/**/*.win.ts'],
    environment: 'node',
    fileParallelism: false,
    testTimeout: 60_000,
    hookTimeout: 30_000,
  },
});
