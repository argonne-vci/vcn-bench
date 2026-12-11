# Contributing to VCN Bench

Thanks for your interest in improving VCN Bench. This document covers how to
set up the project, run the checks that gate a merge, and submit a change.

## Development setup

Follow the [Quick Start](README.md#quick-start) in the README to install
dependencies and run the app locally. In short:

```bash
npm install
npm run dev        # starts the dashboard
npm run mock:csms  # in a second terminal, starts the bundled mock CSMS
```

The Python tools under `tools/` (EV-model fitting/validation, the Opti-VGI
sidecar) are optional and only needed if you're touching that code:

```bash
uv sync
```

## Before you open a pull request

Run the same checks CI runs:

```bash
npm test          # Vitest test suite
npm run lint      # ESLint (npm run lint:fix to autofix)
npm run check     # TypeScript type-check (both tsconfigs)
```

If you changed Python under `tools/`:

```bash
uv run pytest tools/optivgi-sidecar/test_app.py tools/internal/test_optivgi_app_override.py
```

All of the above must pass before CI will. If you're not sure whether your
change needs new tests, add them next to the file you changed — tests live
co-located with source (`foo.test.ts` beside `foo.ts`).

## Making a pull request

1. Fork the repo and create a branch for your change.
2. Keep the change focused — one logical fix or feature per PR.
3. Write a clear PR description: what changed and why, not just what.
4. Make sure `npm test`, `npm run lint`, and `npm run check` all pass.
5. Open the PR against `main`. A maintainer will review it.

## Reporting bugs and requesting features

Use the GitHub issue templates (bug report / feature request) — they ask for
the information needed to act on a report quickly: steps to reproduce,
expected vs. actual behavior, and environment details.

## Code style

There's no code formatter in this repo on purpose — ESLint
(`eslint.config.js`) is scoped to correctness and dead code, not layout, so
there's nothing to disagree with it on. Match the style of the surrounding
file.

## Security issues

Do not open a public issue for a security vulnerability. See
[SECURITY.md](SECURITY.md) for how to report one privately.
