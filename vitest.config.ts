import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
    globalSetup: ['./test/global-setup.ts'],
    setupFiles: ['./test/setup.ts'],
    // Suites share one test database; run files sequentially.
    fileParallelism: false,
    testTimeout: 15000,
    hookTimeout: 30000,
  },
})
