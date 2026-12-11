// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect, vi, afterEach } from "vitest";
import { getQueryFn, queryClient } from "./queryClient.js";

/**
 * F054 — the default queryFn builds a URL with `queryKey.join("/")`, but no key in
 * this app is URL-shaped. It has only ever been safe because all 10 call sites pass
 * their own queryFn. These lock in that a key it cannot turn into a URL now fails
 * loudly instead of fetching garbage.
 */
describe("default queryFn key handling", () => {
  afterEach(() => vi.unstubAllGlobals());

  /**
   * Invoke the queryFn the way TanStack Query does. Its context type demands
   * `signal` and `meta` that this function never reads, so supply real ones
   * rather than casting the context away — a loose cast here would hide a real
   * signature change.
   */
  const ctx = (queryKey: unknown[]) =>
    ({
      queryKey: queryKey as readonly unknown[],
      signal: new AbortController().signal,
      meta: undefined,
      client: queryClient,
    }) as unknown as Parameters<ReturnType<typeof getQueryFn>>[0];

  const call = (queryKey: unknown[]) => getQueryFn({ on401: "throw" })(ctx(queryKey));

  it("rejects a key with a non-string segment instead of fetching garbage", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);

    // Previously became `scenarios/[object Object]` and 404'd silently.
    await expect(call(["scenarios", { isTemplate: true }])).rejects.toThrow(
      /every segment must be a string/,
    );
    // Previously became `/api/runs/1/20`, also a 404.
    await expect(call(["/api/runs", 1, 20])).rejects.toThrow(/every segment must be a string/);

    // The point of the guard: no request is made at all.
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still fetches when every segment is a string", async () => {
    const fetchSpy = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    });
    vi.stubGlobal("fetch", fetchSpy);

    await expect(call(["/api/runs"])).resolves.toEqual({ ok: true });
    expect(fetchSpy).toHaveBeenCalledWith("/api/runs", { credentials: "include" });
  });

  it("honours on401: returnNull for a string key", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue({ ok: false, status: 401 }));
    await expect(getQueryFn({ on401: "returnNull" })(ctx(["/api/auth/me"]))).resolves.toBeNull();
  });
});
