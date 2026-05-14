import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    setupFiles: ['tests/setup.ts'],
    globalTeardown: ['tests/global-teardown.ts'],
    testTimeout: 30_000,
    // Integration tests share one Postgres; run serially to avoid cross-test
    // interference on the catalog.
    fileParallelism: false,
  },
});
