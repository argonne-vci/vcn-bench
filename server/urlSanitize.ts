// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Strip `user:pass@` userinfo from a URL before it can ever reach durable
 * storage (D-05). A credential written to a run row also lands in every
 * backup taken before a later fix, so this must run BEFORE persistence, not
 * be masked at render time.
 *
 * Uses the Node built-in WHATWG `URL` class rather than a regular
 * expression — regex userinfo stripping misses percent-encoded characters
 * and IPv6 literal hosts. `URL` is a global; no import needed.
 */
export function stripUrlCredentials(rawUrl: string): string | null {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return null;
  }
  parsed.username = "";
  parsed.password = "";
  return parsed.toString();
}

/**
 * Does this CSMS URL point at an EC2 host? Opti-VGI is only ever deployed
 * co-located with CitrineOS on EC2 (see `docs/optivgi-sidecar.md` —
 * CitrineOS OCPP on :8092, the sidecar on :5100, same
 * box), and every EC2 host in this project is referenced by a raw public
 * IPv4 address — there is no DNS name for it (`ec2-deploy.sh`,
 * `ec2-preflight.sh --host <ec2-ip>`, etc. all take a literal IP). A CSMS on
 * a named host (a DNS-hosted CSMS, a local mock at `localhost`) is never EC2.
 *
 * Deliberately NOT a comparison against `OPTIVGI_SIDECAR_URL`'s own
 * hostname: the documented, recommended way to reach the sidecar is an SSH
 * tunnel (`ssh -N -L 5100:localhost:5100 ...`, see `.env.example`), so
 * `OPTIVGI_SIDECAR_URL` is routinely `http://localhost:5100` even when the
 * CSMS itself is genuinely on EC2 — comparing hostnames there would always
 * disagree and permanently disable dispatch for the one case it should fire.
 */
export function isEc2CsmsUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  const hostname = parsed.hostname;
  if (hostname === "localhost" || hostname === "127.0.0.1") return false;
  return /^\d{1,3}(\.\d{1,3}){3}$/.test(hostname);
}
