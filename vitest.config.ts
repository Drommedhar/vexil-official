import { defineConfig } from 'vitest/config';
import path from 'node:path';

export default defineConfig({
  resolve: {
    alias: {
      '@drommedhar/shared': path.resolve(__dirname, 'packages/shared/src/index.ts'),
      '@drommedhar/core': path.resolve(__dirname, 'packages/core/src/index.ts'),
    },
  },
  test: {
    globals: false,
    environment: 'node',
    include: ['packages/**/test/**/*.test.ts'],
    testTimeout: 15000,
  },
});
