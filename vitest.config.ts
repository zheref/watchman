import { defineConfig } from 'vitest/config';

// One Vitest run at the root covers every package and apps/web; each keeps its own vitest.config.ts.
// It also writes the two artifacts nen reads: JUnit results (nen shu test-report) and an lcov
// coverage report (nen shu coverage). Both paths are git-ignored.
export default defineConfig({
  test: {
    projects: ['packages/*', 'apps/web', 'apps/mobile', 'artifacts', 'scripts', 'scripts/lan'],
    reporters: ['default', ['junit', { outputFile: '.nen/test-results/vitest.xml' }]],
    coverage: {
      enabled: true,
      provider: 'v8',
      include: [
        'packages/*/src/**/*.ts',
        'packages/*/scripts/**/*.ts',
        'apps/web/src/**/*.{ts,tsx}',
        'apps/mobile/src/**/*.{ts,tsx}',
        'artifacts/*.tsx',
        'scripts/lan/**/*.ts',
      ],
      // Barrels only re-export and test helpers are not product code; any other index.ts that
      // carries logic stays measured.
      exclude: [
        '**/*.test.{ts,tsx}',
        '**/*.d.ts',
        '**/src/test/**',
        'scripts/lan/vitest.config.ts',
        'packages/core/src/index.ts',
        'packages/mcp/src/index.ts',
        'packages/ui/src/index.ts',
        'apps/web/src/components/metro/index.ts',
        // The root layout is the composition root: it loads next/font, which only runs inside a
        // Next build. It is proved by `next build` and the /theme screenshots (UZF-19 exemption).
        'apps/web/src/app/layout.tsx',
        // The mobile views (src/app, src/components, theme.ts) are measured: apps/mobile's render
        // lane draws them through react-native-web under happy-dom (zheref/watchman#16).
      ],
      reporter: ['text-summary', 'lcov'],
      reportsDirectory: 'coverage',
    },
  },
});
