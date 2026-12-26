import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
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
