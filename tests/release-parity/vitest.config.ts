import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    include: ['tests/release-parity/*.test.ts'],
    environment: 'node',
    testTimeout: 20_000,
  },
})
