import { defineConfig } from 'vitest/config';
import { resolve } from 'node:path';

export default defineConfig({
  resolve: {
    alias: { '@shared': resolve(__dirname, 'src/shared') },
  },
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    globals: false,
    // 离线硬闸：所有单测都在这个环境变量下跑
    env: { STARBASE_OFFLINE: '1' },
    testTimeout: 20000,
  },
});
