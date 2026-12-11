// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Explicit, named exceptions to UIAUD-02's >=400 failure boundary. Each entry
// names one exact (pathname, status) pair the app deliberately returns and
// the client already handles as a normal state — never a blanket "ignore all
// 4xx" rule. Anything not listed here, including a DIFFERENT status code on
// one of these same paths, still fails. See deferred-items.md #1 and #4.
export interface ExpectedFailureEntry {
  pathname: string;
  status: number;
  statusText: string;
  reason: string;
}

export const EXPECTED_STATUS_ALLOWLIST: ExpectedFailureEntry[] = [
  {
    pathname: "/api/runs/active",
    status: 404,
    statusText: "Not Found",
    reason:
      "server/routes.ts:529-542 intentionally 404s when no run is active; the client treats this as the normal idle state (deferred-items.md #1).",
  },
  {
    pathname: "/api/auth/me",
    status: 401,
    statusText: "Unauthorized",
    reason:
      "GET /api/auth/me intentionally 401s when no session cookie exists; client/src/context/auth-context.tsx:46 treats this as the normal logged-out state (deferred-items.md #4).",
  },
];

export function findExpectedEntry(url: string, status: number): ExpectedFailureEntry | undefined {
  let pathname: string;
  try {
    pathname = new URL(url).pathname;
  } catch {
    return undefined;
  }
  return EXPECTED_STATUS_ALLOWLIST.find((e) => e.pathname === pathname && e.status === status);
}

// The generic browser-emitted console.error text for a failed resource load
// (distinct from any script-level console.error) — same status code can only
// mean one of our named entries in practice, so removing one occurrence per
// recorded expected failure is exact, not a blanket string match.
export function genericLoadFailureMessage(entry: ExpectedFailureEntry): string {
  return `Failed to load resource: the server responded with a status of ${entry.status} (${entry.statusText})`;
}
