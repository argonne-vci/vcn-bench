#!/usr/bin/env npx tsx
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Real CLI entrypoint for the partner CSMS registrar (see tools/partner-csms-registrar.ts
 * for the tool itself — argument/environment contract, pool generation,
 * registration, verification, teardown).
 *
 * Deliberately a SEPARATE file from partner-csms-registrar.ts. That file is a
 * library imported by server/partnerCsmsCredentials.ts, which is bundled into
 * dist/index.js. A self-invoking `import.meta.url === process.argv[1]` guard
 * living in a file that gets bundled is unsafe: esbuild collapses every
 * module into one output file, so import.meta.url resolves to the bundle's
 * own URL for code from every original source file — making the guard true
 * the instant someone runs `node dist/index.js`. That shipped once: starting
 * the production server silently ran this tool's main(), either crashing the
 * server on a missing PARTNER_CSMS_* env var or, with those vars set, running a
 * real registration against the partner CSMS's production database on every boot.
 * Keeping the self-invocation in a file nothing else imports is what makes
 * that impossible — this file is only ever reached by running it directly.
 */
import { main } from "./partner-csms-registrar.js";

process.exit(await main(process.argv.slice(2), process.env));
