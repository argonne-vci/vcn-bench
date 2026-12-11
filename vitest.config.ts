// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { defineConfig } from 'vitest/config';
import path from 'path';

export default defineConfig({
  test: {
    environment: 'node',
    globals: false,
    // Phase 50 Plan 01: 'client/src/hooks/**/*.test.ts' added alongside the
    // pre-existing 'client/src/lib/**/*.test.ts' entry — useViewportWidth.ts
    // is pure (non-JSX) hook logic named `.test.ts` per its own plan, and
    // without this entry the file silently never ran (not picked up by
    // 'client/src/**/*.test.tsx', the only other client/src/hooks pattern
    // here, which requires the .tsx extension every existing hook test uses).
    include: ['adapters/**/*.test.ts', 'vcn_runtime/**/*.test.ts', 'vcn_runtime/**/*.test.js', 'core/**/*.test.ts', 'core/**/*.test.js', 'server/**/*.test.ts', 'shared/**/*.test.ts', 'client/src/lib/**/*.test.ts', 'client/src/hooks/**/*.test.ts', 'metrics/**/*.test.ts', 'client/src/**/*.test.tsx', 'tools/**/*.test.ts', 'scenario/**/*.test.ts', 'scenarios/**/*.test.ts', 'audit/**/*.test.js'],
    exclude: ['node_modules/**'],
    testTimeout: 15000,
    hookTimeout: 10000,
    pool: 'forks',
    // NOTE: `environmentMatchGlobs` used to live here mapping *.test.tsx -> jsdom.
    // Vitest 4 REMOVED that option, so it was silently ignored — verified by
    // probing `typeof document` in a .tsx test under this config: undefined.
    // It worked anyway only because all 27 .test.tsx files carry their own
    // `// @vitest-environment jsdom` docblock. Removed rather than migrated,
    // because dead config that looks load-bearing is worse than no config.
    // A new .test.tsx MUST include that docblock or it will run in node (F127).
    setupFiles: ['client/src/test-setup.ts'],
    coverage: {
      provider: 'v8',
      // Was `['adapters/ocpp16j/**/*.ts']` only, so the reported number looked
      // whole-repo and covered one directory (TECH_DEBT_AUDIT F069). Now every
      // directory the `include` globs above run tests against.
      include: [
        'adapters/**/*.{ts,js}',
        'vcn_runtime/**/*.{ts,js}',
        'core/**/*.{ts,js}',
        'server/**/*.ts',
        'shared/**/*.ts',
        'metrics/**/*.ts',
        'scenario/**/*.{ts,js}',
        'audit/**/*.js',
        'telemetry/**/*.js',
        'tools/**/*.ts',
        'client/src/**/*.{ts,tsx}',
      ],
      exclude: [
        '**/*.test.ts',
        '**/*.test.tsx',
        '**/*.test.js',
        '**/*.d.ts',
        'client/src/components/ui/**',  // vendored shadcn, not our code
        'client/src/test-setup.ts',
      ],
    },
  },
  resolve: {
    alias: {
      '@shared': path.resolve(__dirname, './shared'),
      '@': path.resolve(__dirname, './client/src'),
    },
    extensions: ['.ts', '.tsx', '.js', '.jsx'],
  },
});
