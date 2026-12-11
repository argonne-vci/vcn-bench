// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Server-side helpers for the Scenario Builder's partner CSMS credential-entry UI.
 *
 * Reuses the already-tested read/write helpers from the registrar and the
 * adapter rather than duplicating file-handling logic:
 *  - `resolveCredentialsPath` (adapters/ocpp16j/partner_csms_credentials.ts) is the
 *    same path resolution the adapter's run-time read uses, so the UI's
 *    status check and a real run's credential read always mean the same file.
 *  - `loadCredentialStore`/`persistSecrets` (tools/partner-csms-registrar.ts) already
 *    implement the null-on-missing read and the atomic, mode-0600 merge write.
 *    `partner-csms-registrar.ts` is a pure library with no self-invocation — the
 *    real CLI entrypoint is the separate tools/partner-csms-registrar-cli.ts, kept
 *    out of this import graph on purpose so it can never end up bundled into
 *    dist/index.js (see that file's header comment for why that matters).
 *
 * Never logs a secret. Status responses carry booleans only.
 */
import { resolveCredentialsPath } from "../adapters/ocpp16j/partner_csms_credentials.js";
import { loadCredentialStore, persistSecrets } from "../tools/partner-csms-registrar.js";

/** Matches the shape every charge box identity in this codebase already takes. */
const IDENTITY_SHAPE = /^[A-Za-z0-9_-]{1,100}$/;

export function isValidChargeBoxIdentity(id: string): boolean {
  return typeof id === "string" && IDENTITY_SHAPE.test(id);
}

/**
 * Report which of the given identities have a stored secret — `true`/`false`
 * only, never the secret itself. A missing credential file means "nothing
 * configured," not an error.
 */
export function getConfiguredStatus(identities: readonly string[]): Record<string, boolean> {
  const store = loadCredentialStore(resolveCredentialsPath());
  const configured: Record<string, boolean> = {};
  for (const identity of identities) {
    configured[identity] = typeof store?.[identity] === "string" && store[identity].length > 0;
  }
  return configured;
}

/**
 * Whether one identity already has a stored secret.
 *
 * The store has no per-vendor namespace (see the module-level comment in
 * partner_csms_credentials.ts) — a scenario for a different CSMS that happens to
 * reuse this identity would share the same entry. Callers use this to decide
 * whether a save needs confirmation before clobbering it.
 */
export function hasConfiguredCredential(identity: string): boolean {
  return getConfiguredStatus([identity])[identity] ?? false;
}

/** Store a (trimmed) secret for one charge box identity. */
export function setCredential(identity: string, secret: string): void {
  persistSecrets(resolveCredentialsPath(), { [identity]: secret });
}
