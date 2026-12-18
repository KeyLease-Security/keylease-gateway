import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

/**
 * `@keylease/cli/*` is a workspace dependency whose published entry points live
 * in `dist/`. Tests and type-checks run straight from source, so alias the two
 * subpaths we consume to the CLI sources.
 */
export default defineConfig({
  resolve: {
    alias: [
      {
        find: '@keylease/cli/token',
        replacement: fileURLToPath(new URL('../cli/src/token.ts', import.meta.url)),
      },
      {
        find: '@keylease/cli/soroban',
        replacement: fileURLToPath(new URL('../cli/src/client/soroban.ts', import.meta.url)),
      },
    ],
  },
  test: {
    environment: 'node',
    include: ['src/**/*.test.ts'],
    restoreMocks: true,
    coverage: {
      enabled: true,
      provider: 'v8',
      reporter: ['text', 'json', 'html'],
      reportsDirectory: './coverage',
      include: ['src/**/*.ts'],
      // Explicitly exclude test fixtures and build artifacts
      exclude: [
        'src/**/*.test.ts',
        'src/bench/**',
        'dist/**',
      ],
      thresholds: {
        lines: 85,
        branches: 80,
        functions: 85,
        statements: 85,
      },
    },
  },
});
