// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Partner CSMS credentials.
 *
 * This is the ONE place a partner CSMS secret is read for a WebSocket connection,
 * and the ONE place base64 encoding for HTTP Basic authentication happens
 * anywhere in this tree. ASVS V6 (43-RESEARCH.md § Security Domain) forbids
 * hand-rolling the encoding in more than one location — a second copy is the
 * kind of thing that ends up subtly wrong (padding, encoding, scheme casing)
 * in exactly one of its two call sites.
 *
 * The store is loaded ONCE per adapter construction and held in memory for the
 * run. It is never re-read per connection: a 1000-VCN enrollment burst would
 * otherwise turn into a thousand synchronous file reads on the connection hot
 * path (43-RESEARCH.md Pitfall 3).
 *
 * The store file is untracked BY DESIGN. Its default location,
 * `vendor/private/csms-credentials.json`, sits inside a gitignored directory
 * and is written by the registrar (plan 43-04), which owns mode `600`. The read
 * side here neither creates the file nor relaxes its mode.
 *
 * The filename is vendor-neutral on purpose: `auth: basic` is generic HTTP
 * Basic auth, gated only on the scenario's own `auth` field
 * (`adapters/ocpp16j/index.ts`), not on which CSMS a scenario points at. The
 * store has no per-vendor namespace — it is a flat `identity -> secret` map,
 * so two scenarios for different CSMS vendors that happen to use the same
 * charge box identity share one entry. `setCredential` in
 * `server/partnerCsmsCredentials.ts` guards the Scenario Builder's save path
 * against silently clobbering an existing entry.
 *
 * Base64 is NOT encryption. The value produced here is a credential in the
 * clear for anyone who can read the request, so it may only cross a `wss://`
 * (TLS) connection in production. A local mock CSMS over `ws://` is the only
 * sanctioned plaintext use.
 *
 * Neither the secret nor the encoded token is ever logged, returned in an
 * error message, or placed in the WebSocket URL (D-02) — `csms_url` flows into
 * `resolved_scenario.json`, `run_manifest.json`, telemetry and the run-list UI.
 */

import { readFileSync } from 'fs';

/**
 * Default location of the credential store: a gitignored path (`.gitignore`
 * covers `vendor/private/`), deliberately outside both the tracked tree and
 * the database. Relative, so it resolves against the process working
 * directory — the same convention `SEED_CSMS_URL`-style config uses.
 */
export const DEFAULT_CREDENTIALS_PATH = 'vendor/private/csms-credentials.json';

/**
 * Where to read the credential store from.
 *
 * `PARTNER_CSMS_CREDENTIALS_FILE` overrides the default when set to a non-empty
 * value. An empty string is treated as unset — an exported-but-blank env var
 * is a misconfiguration, not a request to read the file at `""`.
 */
export function resolveCredentialsPath(): string {
  const fromEnv = process.env.PARTNER_CSMS_CREDENTIALS_FILE;
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv;
  return DEFAULT_CREDENTIALS_PATH;
}

/**
 * Read and validate the credential store: a flat JSON object of charge box
 * identity to secret.
 *
 * Fail-closed, in the `validateSiteLimitSchedule` house style
 * (`server/bridge.ts`): throw immediately on the first malformed field with a
 * message naming the specific problem and the file path; never fall through to
 * a permissive default; never return a partial map.
 *
 * The thrown message names the offending KEY and NEVER the offending VALUE —
 * an error string is the most likely place a secret escapes into a log.
 *
 * @returns a frozen map, so a caller cannot mutate the store every VCN shares.
 * @throws when the file is absent or unreadable, the content is not valid
 *   JSON, the parsed root is not a plain object, or any value is not a
 *   non-empty string.
 */
export function loadCredentialStore(filePath: string): Readonly<Record<string, string>> {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf-8');
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
    throw new Error(`Cannot read the partner CSMS credential store at ${filePath}: ${code}.`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`The partner CSMS credential store at ${filePath} is not valid JSON.`);
  }

  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const got = Array.isArray(parsed) ? 'an array' : parsed === null ? 'null' : typeof parsed;
    throw new Error(
      `The partner CSMS credential store at ${filePath} must be a flat JSON object of charge box ` +
        `identity to secret (got ${got}).`,
    );
  }

  const store: Record<string, string> = {};
  for (const [identity, secret] of Object.entries(parsed as Record<string, unknown>)) {
    if (typeof secret !== 'string' || secret.length === 0) {
      // Names the key and the type only. Never interpolate `secret` itself —
      // a non-string value can still carry a credential inside it.
      throw new Error(
        `The partner CSMS credential store at ${filePath} has a non-string or empty secret for ` +
          `identity "${identity}".`,
      );
    }
    store[identity] = secret;
  }
  return Object.freeze(store);
}

/**
 * Fail a run closed when the credential store does not cover every charge box
 * identity the cohort will present (D-04 — proposed by a Chief of Staff agent,
 * ratified by the human operator on 2026-09-23).
 *
 * The rejected alternative was to connect the uncredentialed VCN anyway and
 * record the partner's refusal as a partial result. That means deliberately
 * sending requests a partner's production system must reject, which is noise in
 * their logs at best. This platform already refuses to do the equivalent
 * elsewhere: `validateSiteLimitSchedule` (`server/bridge.ts`) fails a run before
 * a single request is sent rather than degrading to a permissive default.
 *
 * Unlike `validateSiteLimitSchedule`, this accumulates rather than throwing on
 * the first problem: an operator fixing a 50-station credential file wants
 * every missing identity in one round trip, not one per attempt. The missing
 * list is SORTED before formatting so the message is byte-identical across runs
 * regardless of VCN iteration order — a diff-stable message can be pasted into
 * an issue and compared.
 *
 * A present-but-empty store value counts as MISSING. An identity mapped to `""`
 * would otherwise build a header whose decoded value ends in a bare separator,
 * which a partner's endpoint refuses — exactly the request this guard exists to
 * keep off the wire.
 *
 * This function does not log. It throws; the caller decides what reaches an
 * operator. The thrown message names identities ONLY and never a value from the
 * store (T-43-DISC-11) — an error string is the most likely place a secret
 * escapes into run logs and telemetry.
 *
 * @throws when `identities` is empty (an `auth: basic` scenario that resolved
 *   zero identities is a configuration error, not a trivially satisfied
 *   preflight), or when any identity has no usable secret.
 */
export function preflightPartnerCsmsCredentials(
  identities: readonly string[],
  store: Readonly<Record<string, string>> | null | undefined,
): void {
  if (!Array.isArray(identities) || identities.length === 0) {
    throw new Error(
      'Partner CSMS credential preflight: no charge box identities were resolved for this cohort. ' +
        'An auth: basic run must present at least one identity; check the scenario\'s ' +
        'vcn_cohort, cbid_prefix, charge_box_identity and cbid_overrides.',
    );
  }

  const missing: string[] = [];
  for (const identity of identities) {
    const secret = store?.[identity];
    if (typeof secret !== 'string' || secret.length === 0) {
      if (!missing.includes(identity)) missing.push(identity);
    }
  }
  if (missing.length === 0) return;

  missing.sort();
  throw new Error(
    `Partner CSMS credential preflight failed: ${missing.length} of ${identities.length} charge box ` +
      `${identities.length === 1 ? 'identity has' : 'identities have'} no usable secret in the ` +
      `credential store. Missing: ${missing.join(', ')}. ` +
      'The run was aborted before any WebSocket was opened — no upgrade request was sent. ' +
      'Register these charge boxes and regenerate the credential store, then re-run.',
  );
}

/** Hosts for which plaintext `ws://` is sanctioned: a local test double only. */
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]', '::1']);

/**
 * Refuse to send a credential over a plaintext transport to anything but a
 * local test double (ASVS V9, `43-RESEARCH.md` § Security Domain; threat
 * T-43-V9-02).
 *
 * `csms_url` is user-editable scenario content, so a scenario — not the
 * platform — currently decides whether a credential travels encrypted. This
 * guard takes that decision back for the `auth: basic` case.
 *
 * Plaintext loopback is permitted explicitly and narrowly so the in-process
 * mock CSMS the tests use still works. Nothing else is permitted.
 *
 * This deliberately does NOT auto-upgrade `ws://` to `wss://`. Silently
 * rewriting an endpoint a scenario named is a different failure: a run must be
 * about the endpoint the operator asked for, and `csms_url` flows verbatim into
 * `resolved_scenario.json` and `run_manifest.json` as the record of what was
 * contacted.
 *
 * Does not log. Throws.
 */
export function assertSecureTransport(csmsUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(csmsUrl);
  } catch {
    throw new Error(
      `Partner CSMS transport preflight failed: csms_url "${csmsUrl}" is not a valid URL. ` +
        'An auth: basic run requires a wss:// endpoint (or a loopback ws:// test double).',
    );
  }

  if (parsed.protocol === 'wss:') return;
  if (parsed.protocol === 'ws:' && LOOPBACK_HOSTS.has(parsed.hostname)) return;

  throw new Error(
    `Partner CSMS transport preflight failed: refusing to send HTTP Basic credentials over ` +
      `"${parsed.protocol}" to host "${parsed.hostname}". Basic auth is base64, not ` +
      'encryption, so an auth: basic run requires wss:// — plaintext ws:// is permitted only ' +
      'for a loopback test double. The scheme is NOT auto-upgraded; fix csms_url in the ' +
      'scenario so the run is about the endpoint you intended.',
  );
}

/**
 * Build the value of an `Authorization` request header for HTTP Basic auth.
 *
 * @param identity the charge box identity, used verbatim as the Basic-auth
 *   username. It MUST come from `OcppMessaging.getChargeBoxIdentity()` — the
 *   one CBID resolver — so the username can never diverge from the identity in
 *   the WebSocket URL path.
 * @param secret the per-charge-box password from the credential store.
 * @returns `Basic ` followed by the base64 of `identity:secret`.
 * @throws when either argument is empty — an empty half would produce a
 *   syntactically valid header that authenticates as nobody, which a CSMS may
 *   accept as an anonymous connection. Fail closed instead. The thrown message
 *   names neither value.
 */
export function basicAuthHeaderValue(identity: string, secret: string): string {
  if (typeof identity !== 'string' || identity.length === 0) {
    throw new Error('basicAuthHeaderValue: identity must be a non-empty string');
  }
  if (typeof secret !== 'string' || secret.length === 0) {
    throw new Error(
      `basicAuthHeaderValue: secret for identity "${identity}" must be a non-empty string`,
    );
  }
  return `Basic ${Buffer.from(`${identity}:${secret}`).toString('base64')}`;
}
