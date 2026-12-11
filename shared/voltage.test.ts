// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * F133 — the accepted-voltage list lived in five places that had to agree and
 * had no mechanism to: the bridge, the preview, the builder's YAML reader, the
 * builder's validator, and five hardcoded <SelectItem>s in the picker. It had
 * already drifted once: 480 V was missing from the client copies, so a 480 V
 * scenario the server accepts was flagged as an error in the builder and could
 * not be selected at all.
 *
 * The source guard at the bottom is the part that matters — it fails if anyone
 * re-inlines the list. Same pattern as the F045 guard in metrics/types.test.ts
 * and the F051 one in client/src/lib/status.test.tsx.
 */

import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  NOMINAL_VOLTAGES,
  DEFAULT_NOMINAL_VOLTAGE_V,
  isValidNominalVoltage,
  nominalVoltageList,
} from "./voltage.js";

const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

describe("NOMINAL_VOLTAGES", () => {
  it("is the NA service list, ascending", () => {
    expect([...NOMINAL_VOLTAGES]).toEqual([120, 208, 240, 277, 480]);
  });

  it("includes 480 — the value that drifted", () => {
    // The concrete F133 symptom: the client copies omitted 480, so a scenario
    // the server would happily run could not be built in the UI.
    expect(NOMINAL_VOLTAGES).toContain(480);
  });

  it("excludes 230 — the EU value this project treats as a regression marker", () => {
    expect(NOMINAL_VOLTAGES).not.toContain(230);
  });

  it("defaults to 240 V NA L2 split-phase", () => {
    expect(DEFAULT_NOMINAL_VOLTAGE_V).toBe(240);
    expect(NOMINAL_VOLTAGES).toContain(DEFAULT_NOMINAL_VOLTAGE_V);
  });
});

describe("isValidNominalVoltage", () => {
  it("accepts every listed voltage", () => {
    for (const v of NOMINAL_VOLTAGES) expect(isValidNominalVoltage(v)).toBe(true);
  });

  it("rejects 230, and the shapes a half-typed field produces", () => {
    for (const v of [230, 0, -240, 2, 24, NaN, null, undefined, "240", {}, []]) {
      expect(isValidNominalVoltage(v)).toBe(false);
    }
  });
});

describe("nominalVoltageList", () => {
  it("renders every voltage, so an error message cannot omit one", () => {
    const list = nominalVoltageList();
    for (const v of NOMINAL_VOLTAGES) expect(list).toContain(String(v));
  });
});

describe("F133 — the list must stay in one place", () => {
  const CONSUMERS = [
    "server/bridge.ts",
    "server/preview.ts",
    "client/src/lib/scenarioBuilder.ts",
    "client/src/lib/scenarioValidation.ts",
    "client/src/components/scenarios/PropertiesPanel.tsx",
  ];

  it.each(CONSUMERS)("%s does not re-inline the voltage list", (file) => {
    const src = readFileSync(join(REPO_ROOT, file), "utf8");
    // Any spelling of the five values in sequence, with or without spaces.
    expect(src).not.toMatch(/120\s*,\s*208\s*,\s*240\s*,\s*277\s*,\s*480/);
  });

  it.each(CONSUMERS)("%s imports from shared/voltage", (file) => {
    const src = readFileSync(join(REPO_ROOT, file), "utf8");
    expect(src).toMatch(/from ["'](\.\.\/)?(@)?shared\/voltage(\.js)?["']/);
  });

  it("the picker renders its options from the shared list, not literals", () => {
    // The dropdown is the copy most easily forgotten, because it is markup
    // rather than code — that is exactly how 480 went missing from the UI.
    const src = readFileSync(
      join(REPO_ROOT, "client/src/components/scenarios/PropertiesPanel.tsx"),
      "utf8",
    );
    expect(src).toMatch(/NOMINAL_VOLTAGES\.map/);
    expect(src).not.toMatch(/<SelectItem value="480">/);
  });
});
