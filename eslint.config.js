// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// ESLint flat config. Added to close F036.
//
// Before this, the repo had NO linter — yet `eslint-disable` directives sat in 8
// files, enforcing nothing and implying a gate that did not exist. `tsc` was the
// only static check, and it missed most of the tree until F035.
//
// Scope note: this is deliberately a correctness-and-dead-code linter, not a style
// linter. There is no formatter in this repo, so anything that argues about layout
// would produce thousands of findings and teach people to ignore the tool. Rules
// here should fail only for things a reviewer would also flag.
import js from '@eslint/js';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';

export default tseslint.config(
  {
    // Not our source. `builds/` and `cache/` are generated, `vendor/` is upstream
    // Opti-VGI, and tools/citrineos-operator-ui is a gitignored third-party tree
    // (the source of ~36 phantom env vars and every TODO hit in a naive grep).
    ignores: [
      'node_modules/**',
      // F031: `uv sync` creates .venv/, whose site-packages ship bundled JS
      // (jupyter/plotly assets under matplotlib's deps). Gitignored at
      // .gitignore:9, but eslint walks the filesystem, not the index — without
      // this the Python install alone adds 178 lint ERRORS and breaks CI.
      '.venv/**',
      'venv/**',
      'dist/**',
      'build/**',
      'builds/**',
      'cache/**',
      'vendor/**',
      'runs/**',
      'demo-run-*/**',
      'audit_pack/**',
      'tools/citrineos-operator-ui/**',
      'tools/hasura-metadata/**',
      'tools/uat*-repro.mjs', // gitignored local UAT scratch (.gitignore:63)
      'client/src/components/ui/**', // vendored shadcn/ui, unmodified
      'coverage/**',
      '*.min.js',
    ],
  },

  js.configs.recommended,
  ...tseslint.configs.recommended,

  {
    // Type-aware linting is deliberately NOT enabled. It needs a full program per
    // run (slow on this tree) and `npm run check` already covers both tsconfigs,
    // so the type-checking value is there without the lint-time cost.
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.es2022 },
    },
    rules: {
      // tsc's noUnusedLocals/noUnusedParameters already covers this for typed
      // files and is stricter about it, so keep the lint copy advisory-only and
      // honour the conventional underscore escape hatch.
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_', caughtErrors: 'none' },
      ],
      // `any` is pervasive at the JS/TS boundary in this partially-migrated repo
      // (see F094). Warn so it stays visible without blocking.
      '@typescript-eslint/no-explicit-any': 'warn',
      // These are real defects, not style.
      'no-console': 'off', // CLI + server logging is intentional here
      'no-empty': ['error', { allowEmptyCatch: true }],
      // Grouped empty `case` labels that share one body are the intended idiom
      // here; ESLint counts an explanatory comment between them as content and
      // reports a fallthrough that does not exist.
      'no-fallthrough': ['error', { allowEmptyCase: true }],
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      'no-var': 'error',
      'prefer-const': 'error',
      // `declare global { namespace Express { interface User ... } }` in
      // server/auth.ts is how Express augments req.user. There is no ES-module
      // equivalent, so the rule's advice does not apply to declaration merging.
      '@typescript-eslint/no-namespace': ['error', { allowDeclarations: true }],
    },
  },

  {
    // Config files and a couple of tests legitimately use require(): tailwind
    // plugins are documented that way, and tests use it for lazy/mock loading.
    files: ['*.config.ts', '*.config.js', '**/*.test.{ts,tsx}'],
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },

  {
    // Browser globals + React rules for the client only.
    files: ['client/src/**/*.{ts,tsx}'],
    languageOptions: {
      globals: { ...globals.browser, ...globals.es2022 },
      parserOptions: { ecmaFeatures: { jsx: true } },
    },
    plugins: { 'react-hooks': reactHooks },
    rules: {
      // The one genuinely bug-finding React rule: a stale dependency array is a
      // real defect, not a preference.
      'react-hooks/exhaustive-deps': 'warn',
      'react-hooks/rules-of-hooks': 'error',
    },
  },

  {
    // Untyped JS periphery (core/, vcn_runtime/, scenario/, telemetry/, audit/).
    // These have no TypeScript source, so TS-specific rules do not apply.
    files: ['**/*.js', '**/*.mjs'],
    ...tseslint.configs.disableTypeChecked,
  },

  {
    // Tests may legitimately reach for `any` and keep unused fixtures around.
    files: ['**/*.test.{ts,tsx,js}', '**/*.spec.ts', 'client/src/test-setup.ts'],
    languageOptions: { globals: { ...globals.node, ...globals.browser } },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
    },
  },
);
