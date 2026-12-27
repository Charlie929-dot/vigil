import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Concurrent Git Bash and MCP subprocess startups compete heavily on Windows.
    ...(process.platform === 'win32' ? { minWorkers: 1, maxWorkers: 3, testTimeout: 20000 } : {}),
    include: [
      'scripts/**/*.test.mjs',
      'src/**/*.test.{ts,tsx,js,mjs}',
      'server/**/*.test.{ts,js,mjs}',
      'electron/**/*.test.{ts,js,mjs}',
      'extension/**/*.test.{ts,js,mjs}',
    ],
    exclude: ['node_modules/**', 'release/**', 'dist/**', 'dist-electron/**', 'dist-native/**'],
  },
});
