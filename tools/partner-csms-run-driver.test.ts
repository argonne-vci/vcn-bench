// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// Phase 44 Plan 01 — Vitest coverage for tools/partner-csms-run-driver.ts
//
// All tests run OFFLINE: every network-touching function is exercised with an
// injected `fetchImpl`, exactly as tools/partner-csms-registrar.test.ts does. No real
// partner CSMS identity or hostname appears anywhere in this file (SEC-08) — the
// sentinel identity used for the no-leak assertion is an obviously-fake string.

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  applyPhase44Overrides,
  assertOutDirAllowed,
  checkScenarioPreflight,
  countScpDispatches,
  importScenario,
  pollRunToCompletion,
  CliError,
  DISCLOSURE_GUARD_ROOTS,
  type FetchLike,
} from "./partner-csms-run-driver.js";

// ── Fixtures ─────────────────────────────────────────────────────────────────

function baseScenarioDoc(overrides: Record<string, unknown> = {}) {
  return {
    name: "partner_csms_smoke_6vcn",
    version: "1.0.0",
    description: "test fixture",
    adapter: {
      type: "ocpp16j",
      options: {
        csms_url: "ws://localhost:9000/org",
        auth: "basic",
        cbid_overrides: {
          vcn_0: "FAKE_CBID_001",
          vcn_1: "FAKE_CBID_002",
          vcn_2: "FAKE_CBID_003",
          vcn_3: "FAKE_CBID_004",
          vcn_4: "FAKE_CBID_005",
          vcn_5: "FAKE_CBID_006",
        },
        voltage_v: 240,
        phases: 1,
        meter_values_interval_s: 10,
      },
    },
    vcn_cohort: { count: 6, enroll_window_ms: 0 },
    model: { nominal_voltage_v: 240 },
    timeline: [
      { offset_ms: 0, action: "program.enroll", target: "all" },
      { offset_ms: 30000, action: "control.session.start", target: "all" },
      { offset_ms: 60000, action: "control.session.stop", target: "all" },
      { offset_ms: 90000, action: "program.unenroll", target: "all" },
    ],
    ...overrides,
  };
}

function fakeResponse(status: number, body: unknown, ok?: boolean): Response {
  const okValue = ok ?? (status >= 200 && status < 300);
  return {
    ok: okValue,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
    arrayBuffer: async () => new TextEncoder().encode(JSON.stringify(body)).buffer,
  } as unknown as Response;
}

// ── applyPhase44Overrides ────────────────────────────────────────────────────

describe("applyPhase44Overrides", () => {
  it("sets adapter.options.skip_scp_wait to true and leaves per_vcn_id_tag absent", () => {
    const doc = baseScenarioDoc();
    const result = applyPhase44Overrides(doc, { fileLabel: "test.yaml" });
    expect(result.adapter.options.skip_scp_wait).toBe(true);
    expect("per_vcn_id_tag" in result.adapter.options).toBe(false);
  });

  it("leaves an existing per_vcn_id_tag value untouched", () => {
    const doc = baseScenarioDoc();
    (doc.adapter.options as Record<string, unknown>).per_vcn_id_tag = true;
    const result = applyPhase44Overrides(doc, { fileLabel: "test.yaml" });
    expect(result.adapter.options.per_vcn_id_tag).toBe(true);
  });

  it("rewrites control.session.stop so the interval from control.session.start equals sessionWindowMs, and shifts program.unenroll to 30000ms after stop", () => {
    const doc = baseScenarioDoc();
    const result = applyPhase44Overrides(doc, { fileLabel: "test.yaml", sessionWindowMs: 600_000 });
    const start = result.timeline.find((e: any) => e.action === "control.session.start");
    const stop = result.timeline.find((e: any) => e.action === "control.session.stop");
    const unenroll = result.timeline.find((e: any) => e.action === "program.unenroll");
    expect(stop.offset_ms - start.offset_ms).toBe(600_000);
    expect(unenroll.offset_ms).toBe(stop.offset_ms + 30_000);
  });

  it("defaults sessionWindowMs to 600000 when not supplied", () => {
    const doc = baseScenarioDoc();
    const result = applyPhase44Overrides(doc, { fileLabel: "test.yaml" });
    const start = result.timeline.find((e: any) => e.action === "control.session.start");
    const stop = result.timeline.find((e: any) => e.action === "control.session.stop");
    expect(stop.offset_ms - start.offset_ms).toBe(600_000);
  });

  it("throws naming the file and observed value when nominal_voltage_v is not a legal NA/EU voltage", () => {
    const doc = baseScenarioDoc({ model: { nominal_voltage_v: 999 } });
    expect(() => applyPhase44Overrides(doc, { fileLabel: "bad.yaml" })).toThrowError(/bad\.yaml/);
    expect(() => applyPhase44Overrides(doc, { fileLabel: "bad.yaml" })).toThrowError(/999/);
  });

  it("throws naming 230 when nominal_voltage_v is 230 (EU voltage regression)", () => {
    const doc = baseScenarioDoc({ model: { nominal_voltage_v: 230 } });
    expect(() => applyPhase44Overrides(doc, { fileLabel: "eu.yaml" })).toThrowError(/230/);
  });

  it("leaves vcn_cohort.enroll_window_ms at 0 after the override", () => {
    const doc = baseScenarioDoc();
    const result = applyPhase44Overrides(doc, { fileLabel: "test.yaml" });
    expect(result.vcn_cohort.enroll_window_ms).toBe(0);
  });

  it("does not touch cbid_overrides, auth, or csms_url", () => {
    const doc = baseScenarioDoc();
    const result = applyPhase44Overrides(doc, { fileLabel: "test.yaml" });
    expect(result.adapter.options.cbid_overrides).toEqual(doc.adapter.options.cbid_overrides);
    expect(result.adapter.options.auth).toBe("basic");
    expect(result.adapter.options.csms_url).toBe(doc.adapter.options.csms_url);
  });

  it("does not mutate the caller's document", () => {
    const doc = baseScenarioDoc();
    const before = JSON.parse(JSON.stringify(doc));
    applyPhase44Overrides(doc, { fileLabel: "test.yaml" });
    expect(doc).toEqual(before);
  });

  it("throws when the timeline is missing control.session.start/stop", () => {
    const doc = baseScenarioDoc({ timeline: [{ offset_ms: 0, action: "program.enroll", target: "all" }] });
    expect(() => applyPhase44Overrides(doc, { fileLabel: "no-timeline.yaml" })).toThrow(CliError);
  });
});

// ── countScpDispatches ───────────────────────────────────────────────────────

describe("countScpDispatches", () => {
  it("returns 0 for an empty event list, and 0 is not an error", () => {
    expect(countScpDispatches([])).toBe(0);
  });

  it("counts only adapter.msg_received events whose payload.action is SetChargingProfile", () => {
    const events = [
      { event_type: "adapter.msg_received", payload: { action: "SetChargingProfile" } },
      { event_type: "adapter.msg_received", payload: { action: "RemoteStartTransaction" } },
      { event_type: "adapter.msg_sent", payload: { action: "SetChargingProfile" } },
      { event_type: "adapter.msg_received", payload: { action: "SetChargingProfile" } },
      { event_type: "vcn.state_change", payload: {} },
    ];
    expect(countScpDispatches(events)).toBe(2);
  });

  it("tolerates events with no payload", () => {
    const events = [{ event_type: "adapter.msg_received" }];
    expect(countScpDispatches(events)).toBe(0);
  });
});

// ── importScenario ───────────────────────────────────────────────────────────

describe("importScenario", () => {
  it("POSTs to /api/scenarios/db with the Bearer token and returns the created id", async () => {
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetchImpl: FetchLike = async (url, init) => {
      capturedUrl = String(url);
      capturedInit = init;
      return fakeResponse(201, { id: "scenario-123" });
    };
    const id = await importScenario(
      "http://localhost:5099",
      "test-token",
      { name: "n", yamlContent: "y: 1" },
      fetchImpl,
    );
    expect(id).toBe("scenario-123");
    expect(capturedUrl).toBe("http://localhost:5099/api/scenarios/db");
    expect((capturedInit?.headers as Record<string, string>).Authorization).toBe("Bearer test-token");
  });

  it("throws a CliError naming the status code on a non-ok response", async () => {
    const fetchImpl: FetchLike = async () => fakeResponse(400, { error: { message: "bad" } });
    await expect(
      importScenario("http://localhost:5099", "t", { name: "n", yamlContent: "y" }, fetchImpl),
    ).rejects.toThrow(/400/);
  });

  it("throws when the response has no id", async () => {
    const fetchImpl: FetchLike = async () => fakeResponse(201, {});
    await expect(
      importScenario("http://localhost:5099", "t", { name: "n", yamlContent: "y" }, fetchImpl),
    ).rejects.toThrow(/no id/);
  });
});

// ── pollRunToCompletion ──────────────────────────────────────────────────────

describe("pollRunToCompletion", () => {
  it("returns the run body once status reaches a terminal state", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      const status = calls < 3 ? "running" : "completed";
      return fakeResponse(200, { id: "run-1", status });
    };
    const result = await pollRunToCompletion("http://localhost:5099", "t", "run-1", {
      fetchImpl,
      durationMs: 60_000,
      intervalMs: 1,
      sleep: async () => {},
    });
    expect(result.status).toBe("completed");
    expect(calls).toBe(3);
  });

  it("treats failed and cancelled as terminal", async () => {
    const fetchImpl: FetchLike = async () => fakeResponse(200, { status: "failed" });
    const result = await pollRunToCompletion("http://localhost:5099", "t", "run-1", {
      fetchImpl,
      durationMs: 60_000,
      sleep: async () => {},
    });
    expect(result.status).toBe("failed");
  });

  it("aborts immediately on HTTP 429 from the poll itself, naming the status code (D-03)", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      return fakeResponse(429, {}, false);
    };
    await expect(
      pollRunToCompletion("http://localhost:5099", "t", "run-1", {
        fetchImpl,
        durationMs: 60_000,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/429/);
    expect(calls).toBe(1);
  });

  it("aborts immediately on a 5xx from the poll itself, never retrying", async () => {
    let calls = 0;
    const fetchImpl: FetchLike = async () => {
      calls++;
      return fakeResponse(503, {}, false);
    };
    await expect(
      pollRunToCompletion("http://localhost:5099", "t", "run-1", {
        fetchImpl,
        durationMs: 60_000,
        sleep: async () => {},
      }),
    ).rejects.toThrow(/503/);
    expect(calls).toBe(1);
  });

  it("throws on deadline exceeded, naming the last observed status", async () => {
    let now = 0;
    const fetchImpl: FetchLike = async () => fakeResponse(200, { status: "running" });
    await expect(
      pollRunToCompletion("http://localhost:5099", "t", "run-1", {
        fetchImpl,
        durationMs: 10,
        intervalMs: 5,
        now: () => {
          now += 20;
          return now;
        },
        sleep: async () => {},
      }),
    ).rejects.toThrow(/timed out/);
  });
});

// ── checkScenarioPreflight ───────────────────────────────────────────────────

describe("checkScenarioPreflight", () => {
  it("passes a well-formed 6-VCN scenario with a matching pool", () => {
    const doc = baseScenarioDoc();
    const pool = ["FAKE_CBID_001", "FAKE_CBID_002", "FAKE_CBID_003", "FAKE_CBID_004", "FAKE_CBID_005", "FAKE_CBID_006"];
    const docWithWss = baseScenarioDoc({
      adapter: { type: "ocpp16j", options: { ...doc.adapter.options, csms_url: "wss://example.invalid/org" } },
    });
    const result = checkScenarioPreflight(docWithWss, "partner-csms-smoke-6vcn.yaml", { poolIdentities: pool });
    expect(result.ok).toBe(true);
    expect(result.identityCount).toBe(6);
  });

  it("fails naming the field when nominal_voltage_v is 230, not 240", () => {
    const doc = baseScenarioDoc({ model: { nominal_voltage_v: 230 } });
    const result = checkScenarioPreflight(doc, "partner-csms-smoke-6vcn.yaml", {});
    expect(result.ok).toBe(false);
    expect(result.failures.some((f) => f.includes("model.nominal_voltage_v") && f.includes("230"))).toBe(true);
  });

  it("fails naming the shortfall when cbid_overrides has 5 keys against count: 6", () => {
    const doc = baseScenarioDoc();
    const overrides = { ...(doc.adapter.options as any).cbid_overrides };
    delete overrides.vcn_5;
    const shortDoc = baseScenarioDoc({
      adapter: { type: "ocpp16j", options: { ...(doc.adapter.options as any), cbid_overrides: overrides } },
    });
    const result = checkScenarioPreflight(shortDoc, "partner-csms-smoke-6vcn.yaml", {});
    expect(result.ok).toBe(false);
    expect(result.failures.some((f) => f.includes("cbid_overrides") && f.includes("5") && f.includes("6"))).toBe(
      true,
    );
  });

  it("fails when adapter.options.csms_url is not wss:// (loopback ws:// still fails this check)", () => {
    const doc = baseScenarioDoc(); // csms_url is ws://localhost:9000/org in the fixture
    const result = checkScenarioPreflight(doc, "partner-csms-smoke-6vcn.yaml", {});
    expect(result.ok).toBe(false);
    expect(result.failures.some((f) => f.includes("csms_url") && f.includes("wss"))).toBe(true);
  });

  it("never prints a hostname, charge box identity, or secret — even on failure (sentinel check)", () => {
    const sentinelIdentity = "SENTINEL_DO_NOT_LEAK_THIS_IDENTITY";
    const sentinelHost = "sentinel-host.invalid";
    const sentinelSecret = "sentinel-secret-value";
    const doc = baseScenarioDoc({
      adapter: {
        type: "ocpp16j",
        options: {
          csms_url: `wss://${sentinelHost}/org`,
          auth: "basic",
          cbid_overrides: { vcn_0: sentinelIdentity },
          voltage_v: 230, // deliberately wrong, to force a failure path too
        },
      },
      vcn_cohort: { count: 1, enroll_window_ms: 0 },
    });
    const store = { [sentinelIdentity]: sentinelSecret };
    const result = checkScenarioPreflight(doc, "partner-csms-smoke-6vcn.yaml", { credentialStore: store });
    const allText = result.failures.join("\n");
    expect(allText).not.toContain(sentinelIdentity);
    expect(allText).not.toContain(sentinelHost);
    expect(allText).not.toContain(sentinelSecret);
  });

  it("reports credential coverage as counts, and fails when a secret is missing", () => {
    const doc = baseScenarioDoc({ vcn_cohort: { count: 1, enroll_window_ms: 0 }, adapter: {
      type: "ocpp16j",
      options: {
        csms_url: "wss://example.invalid/org",
        auth: "basic",
        cbid_overrides: { vcn_0: "FAKE_CBID_001" },
        voltage_v: 240,
      },
    } });
    const result = checkScenarioPreflight(doc, "partner-csms-smoke-6vcn.yaml", { credentialStore: {} });
    expect(result.ok).toBe(false);
    expect(result.credentialsChecked).toBe(1);
    expect(result.credentialsMissing).toBe(1);
  });
});

// ── assertOutDirAllowed ──────────────────────────────────────────────────────

describe("assertOutDirAllowed", () => {
  let sandbox: string;

  beforeEach(() => {
    sandbox = mkdtempSync(join(tmpdir(), "partner-csms-run-driver-test-"));
  });

  afterEach(() => {
    rmSync(sandbox, { recursive: true, force: true });
  });

  it("refuses an --out that resolves inside each of the nine disclosure-guard roots", () => {
    for (const root of DISCLOSURE_GUARD_ROOTS) {
      expect(() => assertOutDirAllowed(join(root, "sub"), sandbox)).toThrow(CliError);
    }
  });

  it("allows an --out under vendor/private", () => {
    expect(() => assertOutDirAllowed(join("vendor", "private", "rehearsal"), sandbox)).not.toThrow();
  });

  it("allows a plain untracked temp directory", () => {
    mkdirSync(join(sandbox, "scratch"), { recursive: true });
    expect(() => assertOutDirAllowed("scratch", sandbox)).not.toThrow();
  });
});

// Sanity: nothing in this fixture file is a real partner CSMS artifact.
describe("SEC-08 source hygiene", () => {
  it("uses only obviously-fake charge box identities in fixtures", () => {
    const doc = baseScenarioDoc();
    for (const identity of Object.values((doc.adapter.options as any).cbid_overrides)) {
      expect(String(identity)).toMatch(/^FAKE_CBID_/);
    }
  });
});
