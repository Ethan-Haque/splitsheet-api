import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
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
    env: {
      // Receipt-upload tests write real files. Send them to a throwaway temp
      // directory instead of the repo's uploads/, which is where the app
      // itself stores them. Set here because src/config.ts reads the variable
      // at import time.
      UPLOADS_DIR: mkdtempSync(path.join(tmpdir(), 'splitsheet-test-uploads-')),
    },
  },
})
