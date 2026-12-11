// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for the consolidated "Download audit pack" client library (RUNDET-03,
 * Phase 49 Plan 01, Task 1). Covers the GET-first/build-on-404 sequencing,
 * the locked filename contract, and the hook's synchronous in-flight guard.
 */
import { describe, it, expect, vi, afterEach } from "vitest";
import { renderHook, act } from "@testing-library/react";
import {
  auditPackFilename,
  AUDIT_PACK_ERROR_MESSAGES,
  fetchAuditPack,
  saveBlob,
  useAuditPackDownload,
} from "./audit-pack";

const RUN_ID = "60e84d4f-1b5e-45db-a7db-84de19673105";

const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  toastMock.mockClear();
});

function jsonResponse(status: number, body: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 404 ? "Not Found" : status === 500 ? "Internal Server Error" : "OK",
    json: () => Promise.resolve(body),
    blob: () => Promise.resolve(new Blob(["zip-bytes"])),
  } as unknown as Response;
}

describe("auditPackFilename", () => {
  it("builds audit_<first-8-chars>.zip", () => {
    expect(auditPackFilename(RUN_ID)).toBe("audit_60e84d4f.zip");
  });
});

describe("fetchAuditPack", () => {
  it("GET 200 makes exactly one request and returns ok:true, built:false", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET" });
      return Promise.resolve(jsonResponse(200, {}));
    });

    const result = await fetchAuditPack(RUN_ID, fetchImpl as unknown as typeof fetch);

    expect(calls).toEqual([{ url: `/api/runs/${RUN_ID}/audit-pack`, method: "GET" }]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.built).toBe(false);
  });

  it("GET 404 NO_AUDIT_PACK -> POST 200 -> GET 200 issues GET, POST, GET in order and returns built:true", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    let getCount = 0;
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (method === "GET") {
        getCount += 1;
        if (getCount === 1) {
          return Promise.resolve(jsonResponse(404, { error: { code: "NO_AUDIT_PACK" } }));
        }
        return Promise.resolve(jsonResponse(200, {}));
      }
      return Promise.resolve(jsonResponse(200, { ok: true }));
    });

    const result = await fetchAuditPack(RUN_ID, fetchImpl as unknown as typeof fetch);

    expect(calls.map((c) => c.method)).toEqual(["GET", "POST", "GET"]);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.built).toBe(true);
  });

  it("GET 404 NO_AUDIT_PACK -> POST 404 NO_MANIFEST returns ok:false with the mapped message and makes no second GET", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      const method = init?.method ?? "GET";
      calls.push({ url, method });
      if (method === "GET") {
        return Promise.resolve(jsonResponse(404, { error: { code: "NO_AUDIT_PACK" } }));
      }
      return Promise.resolve(jsonResponse(404, { error: { code: "NO_MANIFEST" } }));
    });

    const result = await fetchAuditPack(RUN_ID, fetchImpl as unknown as typeof fetch);

    expect(calls.filter((c) => c.method === "GET")).toHaveLength(1);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.code).toBe("NO_MANIFEST");
      expect(result.message).toBe(AUDIT_PACK_ERROR_MESSAGES.NO_MANIFEST);
    }
  });

  it("GET 500 returns ok:false with the server message and never POSTs", async () => {
    const calls: Array<{ url: string; method: string }> = [];
    const fetchImpl = vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET" });
      return Promise.resolve(jsonResponse(500, { error: { message: "boom" } }));
    });

    const result = await fetchAuditPack(RUN_ID, fetchImpl as unknown as typeof fetch);

    expect(calls.filter((c) => c.method === "POST")).toHaveLength(0);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toBe("boom");
  });
});

describe("saveBlob", () => {
  it("sets the anchor's download attribute and schedules a revoke", () => {
    vi.useFakeTimers();
    const createObjectURL = vi.fn(() => "blob:fake-url");
    const revokeObjectURL = vi.fn();
    vi.stubGlobal("URL", { createObjectURL, revokeObjectURL });

    const clickSpy = vi.fn();
    const anchor = { href: "", download: "", click: clickSpy } as unknown as HTMLAnchorElement;
    const createElementSpy = vi.spyOn(document, "createElement").mockReturnValue(anchor);

    saveBlob(new Blob(["x"]), "audit_60e84d4f.zip");

    expect(anchor.download).toBe("audit_60e84d4f.zip");
    expect(clickSpy).toHaveBeenCalledTimes(1);
    expect(revokeObjectURL).not.toHaveBeenCalled();

    vi.advanceTimersByTime(60_000);
    expect(revokeObjectURL).toHaveBeenCalledWith("blob:fake-url");

    createElementSpy.mockRestore();
    vi.useRealTimers();
  });
});

describe("useAuditPackDownload", () => {
  it("two download() calls in the same tick issue exactly one GET; isBuilding settles back to false", async () => {
    let resolveGet!: (res: Response) => void;
    const getPromise = new Promise<Response>((resolve) => {
      resolveGet = resolve;
    });
    let getCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        getCalls += 1;
        return getPromise;
      }),
    );
    vi.stubGlobal("URL", { createObjectURL: vi.fn(() => "blob:fake-url"), revokeObjectURL: vi.fn() });
    const anchor = { href: "", download: "", click: vi.fn() } as unknown as HTMLAnchorElement;
    const realCreateElement = document.createElement.bind(document);
    const createElementSpy = vi
      .spyOn(document, "createElement")
      .mockImplementation((tag: string) => (tag === "a" ? anchor : realCreateElement(tag)));

    const { result } = renderHook(() => useAuditPackDownload(RUN_ID));

    let p1!: Promise<void>;
    let p2!: Promise<void>;
    act(() => {
      p1 = result.current.download();
      p2 = result.current.download();
    });

    expect(result.current.isBuilding).toBe(true);
    expect(getCalls).toBe(1);

    await act(async () => {
      resolveGet(jsonResponse(200, {}));
      await Promise.all([p1, p2]);
    });

    expect(getCalls).toBe(1);
    expect(result.current.isBuilding).toBe(false);

    createElementSpy.mockRestore();
  });
});
