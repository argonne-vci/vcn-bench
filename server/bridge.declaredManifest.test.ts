// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * RDECL-08 — run_manifest.json must carry the operator's declared metadata in its own
 * `operator_declared` namespace, and the run's measured values in `measured`, so a reader
 * cannot mistake a claim for a measurement.
 *
 * WHY THIS DRIVES THE REAL BRIDGE (the shape is copied from bridge.siteLimitManifest.test.ts):
 *   The thing under test is the WRITE SITE — that the bridge reads the stored run row rather
 *   than the request body, and passes the values through to `createRunManifest`.
 *   Hand-building a manifest would test `createRunManifest`, which
 *   `core/contracts/run_manifest.test.js` already covers, and would prove nothing here.
 *   So each case runs a stub-adapter scenario to completion and reads the manifest the
 *   bridge actually wrote.
 */

import { describe, it, expect, afterAll, beforeEach, afterEach } from "vitest";
import { join } from "path";
import { rmSync, existsSync, readFileSync } from "fs";
import { storage } from "./storage.js";
import * as bridge from "./bridge.js";
import * as runGuard from "./runGuard.js";
import type { OperatorMetadata } from "../shared/schema.js";

const createdRunDirs: string[] = [];

/** Distinctive markers — none of these could occur by accident in a manifest. */
const DECLARED = {
  label: "DECL_LABEL_7Q",
  csmsProduct: "DECL_PRODUCT_7Q",
  csmsVersion: "DECL_VERSION_7Q",
  environment: "DECL_ENV_7Q",
  tags: ["decl-tag-7q", "decl-other-7q"],
  operatorMetadata: {
    algorithm: "DECL_ALGO_7Q",
    ticket: "DECL_TICKET_7Q",
    operator: "DECL_OPERATOR_7Q",
    notes: "DECL_NOTES_7Q",
  } as OperatorMetadata,
};

const ALL_MARKERS = [
  "DECL_LABEL_7Q", "DECL_PRODUCT_7Q", "DECL_VERSION_7Q", "DECL_ENV_7Q",
  "decl-tag-7q", "decl-other-7q",
  "DECL_ALGO_7Q", "DECL_TICKET_7Q", "DECL_OPERATOR_7Q", "DECL_NOTES_7Q",
];

/** Stub adapter, one VCN, legal nominal voltage (240 — see VALID_NOMINAL_VOLTAGES). */
const SCENARIO_YAML = [
  "name: declared-manifest-test",
  'version: "1.0"',
  "model:",
  "  nominal_voltage_v: 240",
  "vcn_cohort:",
  "  count: 1",
  "timeline: []",
  "adapter:",
  "  type: stub",
  "  options: {}",
  "",
].join("\n");

type DeclaredInput = Partial<typeof DECLARED>;

async function runBridgeOnce(declared: DeclaredInput): Promise<string> {
  const run = await storage.createRun({
    scenarioName: "declared-manifest-test",
    vcnCount: 1,
    userId: "test-user-id",
    orgId: "test-org-id",
    ...declared,
  });
  createdRunDirs.push(join(process.cwd(), "runs", run.id));
  try {
    await bridge.startRun(run.id, {
      scenarioYaml: SCENARIO_YAML,
      scenarioName: "declared-manifest-test",
      vcnCount: 1,
      csmsUrl: "ws://127.0.0.1:1",
      seed: 4242,
      concurrency: 3,
      sampleIntervalMs: 1000,
    } as Parameters<typeof bridge.startRun>[1]);
  } catch {
    // startRun swallows internally; defensive only
  }
  return run.id;
}

function readManifest(runId: string): Record<string, any> {
  const p = join(process.cwd(), "runs", runId, "run_manifest.json");
  expect(existsSync(p), `run_manifest.json must exist for ${runId}`).toBe(true);
  return JSON.parse(readFileSync(p, "utf-8")) as Record<string, any>;
}

let savedSidecarEnv: string | undefined;

beforeEach(() => {
  runGuard._reset();
  savedSidecarEnv = process.env.OPTIVGI_SIDECAR_URL;
  // Port 1 refuses immediately: no schedule is pushed by this scenario anyway, and the
  // clearing DELETE is expected to fail fast rather than hit a real sidecar.
  process.env.OPTIVGI_SIDECAR_URL = "http://127.0.0.1:1";
});

afterEach(() => {
  if (savedSidecarEnv === undefined) delete process.env.OPTIVGI_SIDECAR_URL;
  else process.env.OPTIVGI_SIDECAR_URL = savedSidecarEnv;
});

afterAll(() => {
  const runsRoot = join(process.cwd(), "runs");
  for (const dir of createdRunDirs) {
    expect(dir.startsWith(runsRoot + "/"), `run dir must be inside runs/: ${dir}`).toBe(true);
    const seg = dir.slice(runsRoot.length + 1);
    expect(seg.length > 0 && !seg.includes("/"), `run-id segment: "${seg}"`).toBe(true);
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  }
});

describe("RDECL-08: run_manifest.operator_declared", () => {
  it("writes the nine declared values from the run row", async () => {
    const runId = await runBridgeOnce(DECLARED);
    const declared = readManifest(runId).operator_declared;
    expect(declared).toEqual({
      label: "DECL_LABEL_7Q",
      csms_product: "DECL_PRODUCT_7Q",
      csms_version: "DECL_VERSION_7Q",
      environment: "DECL_ENV_7Q",
      tags: ["decl-tag-7q", "decl-other-7q"],
      algorithm: "DECL_ALGO_7Q",
      ticket: "DECL_TICKET_7Q",
      operator: "DECL_OPERATOR_7Q",
      notes: "DECL_NOTES_7Q",
    });
  });

  it("keeps every declared value out of the blocks a reader reads as evidence", async () => {
    const runId = await runBridgeOnce(DECLARED);
    const m = readManifest(runId);
    const evidence = JSON.stringify({
      execution: m.execution,
      scenario: m.scenario,
      adapter: m.adapter,
      measured: m.measured,
      cohort: m.cohort,
      telemetry: m.telemetry,
    });
    for (const marker of ALL_MARKERS) expect(evidence).not.toContain(marker);
  });

  it("writes null — not {} — when the run declares nothing", async () => {
    const runId = await runBridgeOnce({});
    const m = readManifest(runId);
    expect(m).toHaveProperty("operator_declared");
    expect(m.operator_declared).toBeNull();
  });

  it("fills a field the operator left blank with null, keeping all nine keys", async () => {
    const runId = await runBridgeOnce({ label: "DECL_LABEL_7Q" });
    const declared = readManifest(runId).operator_declared;
    expect(declared.label).toBe("DECL_LABEL_7Q");
    expect(declared.notes).toBeNull();
    expect(declared.tags).toBeNull();
    expect(Object.keys(declared)).toHaveLength(9);
  });
});

describe("RDECL-08: run_manifest.measured", () => {
  it("writes the six measured values from the run row", async () => {
    const runId = await runBridgeOnce(DECLARED);
    const measured = readManifest(runId).measured;
    // Phase 41 records the EFFECTIVE URL the adapter was handed, after the params override
    // and after credential stripping — not the requested one, and not null just because the
    // adapter is a stub. `ws://127.0.0.1:1` normalises to a trailing slash on the round trip.
    expect(measured.csms_url).toBe("ws://127.0.0.1:1/");
    expect(measured.seed).toBe(4242);
    expect(measured.concurrency).toBe(3);
    expect(measured.sample_interval_ms).toBe(1000);
    expect(measured.app_version).toBeTruthy();
    expect(Object.keys(measured).sort()).toEqual([
      "app_version", "concurrency", "csms_url", "sample_interval_ms", "seed", "site_cap_kw",
    ]);
  });

  it("bumps the schema version so a consumer can tell the two blocks are present", async () => {
    const m = readManifest(await runBridgeOnce({}));
    expect(m.schema_version).toBe("1.3.0");
    expect(m.contracts.run_manifest).toBe("1.3.0");
  });
});
