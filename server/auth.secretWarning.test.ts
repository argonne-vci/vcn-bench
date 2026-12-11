// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

/**
 * F075 — the fallback signing secrets are public in this repository. `index.ts`
 * refuses to boot on them, but only when NODE_ENV === "production", so a
 * deployment that forgets NODE_ENV runs on a forgeable key in silence. These
 * assert the warning actually fires, and that it stays quiet when a real secret
 * is configured.
 *
 * Own file rather than a block in auth.test.ts: these need the module registry
 * reset per test so the warn-once Set starts empty, and auth.test.ts boots a
 * shared Express app that must not be re-imported per case.
 */
describe("fallback secret warnings", () => {
  const saved = { jwt: process.env.JWT_SECRET, session: process.env.SESSION_SECRET };

  beforeEach(() => {
    vi.resetModules();
    delete process.env.JWT_SECRET;
    delete process.env.SESSION_SECRET;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (saved.jwt === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = saved.jwt;
    if (saved.session === undefined) delete process.env.SESSION_SECRET;
    else process.env.SESSION_SECRET = saved.session;
  });

  it("warns when signing a token with no JWT_SECRET or SESSION_SECRET set", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { signToken } = await import("./auth.js");

    await signToken({ sub: "u1", username: "u", orgId: "o" });

    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toMatch(/\[SECURITY\] JWT_SECRET is not set/);
  });

  it("warns only once even across many signs", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { signToken } = await import("./auth.js");

    // getJwtSecret() runs on every sign and verify; a per-call line would bury
    // the warning under request noise, which is the opposite of the intent.
    for (let i = 0; i < 5; i++) await signToken({ sub: "u1", username: "u", orgId: "o" });

    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("stays silent when JWT_SECRET is configured", async () => {
    process.env.JWT_SECRET = "a-real-secret-from-the-environment";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { signToken } = await import("./auth.js");

    await signToken({ sub: "u1", username: "u", orgId: "o" });

    expect(warn).not.toHaveBeenCalled();
  });

  it("falls back to SESSION_SECRET for JWT without warning", async () => {
    // Documented precedence: JWT_SECRET, then SESSION_SECRET, then the public
    // default. Only the last of those is a security problem.
    process.env.SESSION_SECRET = "a-real-session-secret";
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const { signToken } = await import("./auth.js");

    await signToken({ sub: "u1", username: "u", orgId: "o" });

    expect(warn).not.toHaveBeenCalled();
  });
});
