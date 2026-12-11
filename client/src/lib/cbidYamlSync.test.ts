// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * CBID-01/03/04/05: charge box identity YAML sync.
 *
 * The invariant that matters most here is the round trip. The whole reason this
 * module writes into raw YAML instead of through BuilderState is that
 * builderStateToYaml rebuilds the adapter block from a fixed field list and
 * drops anything it does not know about — which is exactly how cbid_prefix came
 * to be silently reset on every save before v1.6.
 */
import { describe, it, expect } from "vitest";
import { parse as yamlParse } from "yaml";
import {
  DEFAULT_CBID_PREFIX,
  EMPTY_CBID_CONFIG,
  cbidFromPrefix,
  parsePastedCbids,
  readCbidConfigFromYaml,
  readCohortIdentityFromYaml,
  resolveAllCbids,
  resolveCbid,
  syncCbidConfigToYaml,
} from "./cbidYamlSync";

const BASE_YAML = `name: probe
version: "1.0"
adapter:
  type: ocpp16j
  options:
    cbid_prefix: VCN-BENCH
    csms_url: ws://localhost:9000
vcn_cohort:
  count: 4
model:
  nominal_voltage_v: 240
timeline: []
`;

function optionsOf(yaml: string): Record<string, unknown> {
  const doc = yamlParse(yaml) as any;
  return doc.adapter.options as Record<string, unknown>;
}

describe("cbidFromPrefix", () => {
  it("pads to three digits", () => {
    expect(cbidFromPrefix("VCN-BENCH", 0)).toBe("VCN-BENCH_000");
    expect(cbidFromPrefix("VCN-BENCH", 42)).toBe("VCN-BENCH_042");
  });

  it("does not truncate past three digits — index 1000 keeps all four", () => {
    // Matches the adapter, which pads to a MINIMUM of three.
    expect(cbidFromPrefix("P", 1000)).toBe("P_1000");
  });
});

describe("resolveCbid precedence", () => {
  it("uses the prefix when there is no override", () => {
    expect(resolveCbid({ prefix: "VCN-BENCH", overrides: {} }, 2)).toEqual({
      value: "VCN-BENCH_002",
      origin: "prefix",
    });
  });

  it("prefers a per-VCN override", () => {
    expect(resolveCbid({ prefix: "VCN-BENCH", overrides: { "2": "ACME-XYZ" } }, 2)).toEqual({
      value: "ACME-XYZ",
      origin: "custom",
    });
  });

  it("reports the cohort identity when one is set and no override exists", () => {
    expect(resolveCbid({ prefix: "VCN-BENCH", overrides: {} }, 2, "EXACT")).toEqual({
      value: "EXACT",
      origin: "cohort",
    });
  });

  it("lets a per-VCN override beat the cohort identity, matching the adapter", () => {
    expect(
      resolveCbid({ prefix: "VCN-BENCH", overrides: { "2": "ACME-XYZ" } }, 2, "EXACT"),
    ).toEqual({ value: "ACME-XYZ", origin: "custom" });
  });

  it("falls back to the default prefix when none is configured", () => {
    expect(resolveCbid({ prefix: "", overrides: {} }, 1).value).toBe(
      `${DEFAULT_CBID_PREFIX}_001`,
    );
  });

  it("resolveAllCbids returns one entry per VCN, in order", () => {
    expect(resolveAllCbids({ prefix: "P", overrides: { "1": "X" } }, 3)).toEqual([
      "P_000",
      "X",
      "P_002",
    ]);
  });
});

describe("readCbidConfigFromYaml", () => {
  it("reads the prefix and the overrides, stripping the vcn_ key prefix", () => {
    const yaml = BASE_YAML.replace(
      "    csms_url: ws://localhost:9000",
      "    csms_url: ws://localhost:9000\n    cbid_overrides:\n      vcn_0: ACME-001\n      vcn_3: ACME-XYZ",
    );
    expect(readCbidConfigFromYaml(yaml)).toEqual({
      prefix: "VCN-BENCH",
      overrides: { "0": "ACME-001", "3": "ACME-XYZ" },
    });
  });

  it("ignores keys that are not vcn_<digits> — the adapter would ignore them too", () => {
    const yaml = BASE_YAML.replace(
      "    csms_url: ws://localhost:9000",
      "    csms_url: ws://localhost:9000\n    cbid_overrides:\n      vcn_0: GOOD\n      vcn_a3f2c1d9: BAD\n      nonsense: BAD",
    );
    expect(readCbidConfigFromYaml(yaml).overrides).toEqual({ "0": "GOOD" });
  });

  it("ignores empty-string overrides", () => {
    const yaml = BASE_YAML.replace(
      "    csms_url: ws://localhost:9000",
      '    csms_url: ws://localhost:9000\n    cbid_overrides:\n      vcn_0: ""',
    );
    expect(readCbidConfigFromYaml(yaml).overrides).toEqual({});
  });

  it("defaults the prefix when the scenario has no adapter block", () => {
    expect(readCbidConfigFromYaml("name: x\nvcn_cohort:\n  count: 1\n")).toEqual({
      prefix: DEFAULT_CBID_PREFIX,
      overrides: {},
    });
  });

  it("survives unparseable YAML", () => {
    expect(readCbidConfigFromYaml("{{{ not yaml")).toEqual({
      prefix: DEFAULT_CBID_PREFIX,
      overrides: {},
    });
  });
});

describe("readCohortIdentityFromYaml", () => {
  it("returns charge_box_identity when set", () => {
    const yaml = BASE_YAML.replace(
      "    cbid_prefix: VCN-BENCH",
      "    cbid_prefix: VCN-BENCH\n    charge_box_identity: EXACT-ID",
    );
    expect(readCohortIdentityFromYaml(yaml)).toBe("EXACT-ID");
  });

  it("returns null when absent", () => {
    expect(readCohortIdentityFromYaml(BASE_YAML)).toBeNull();
  });
});

describe("syncCbidConfigToYaml", () => {
  it("writes the prefix", () => {
    const out = syncCbidConfigToYaml(BASE_YAML, { prefix: "ACME", overrides: {} }, 4);
    expect(optionsOf(out).cbid_prefix).toBe("ACME");
  });

  it("writes only genuine overrides, keyed vcn_<index>", () => {
    const out = syncCbidConfigToYaml(
      BASE_YAML,
      { prefix: "VCN-BENCH", overrides: { "0": "ACME-001", "2": "ACME-XYZ" } },
      4,
    );
    expect(optionsOf(out).cbid_overrides).toEqual({
      vcn_0: "ACME-001",
      vcn_2: "ACME-XYZ",
    });
  });

  it("omits an override equal to the prefix-derived value — that is not a change", () => {
    const out = syncCbidConfigToYaml(
      BASE_YAML,
      { prefix: "VCN-BENCH", overrides: { "1": "VCN-BENCH_001", "2": "REAL" } },
      4,
    );
    expect(optionsOf(out).cbid_overrides).toEqual({ vcn_2: "REAL" });
  });

  it("deletes the key entirely when nothing differs — a sparse map, not an empty one", () => {
    const withOverrides = syncCbidConfigToYaml(
      BASE_YAML,
      { prefix: "VCN-BENCH", overrides: { "0": "ACME" } },
      4,
    );
    expect(optionsOf(withOverrides).cbid_overrides).toBeDefined();

    const cleared = syncCbidConfigToYaml(withOverrides, { prefix: "VCN-BENCH", overrides: {} }, 4);
    expect(optionsOf(cleared).cbid_overrides).toBeUndefined();
  });

  it("ignores overrides beyond the cohort size", () => {
    const out = syncCbidConfigToYaml(
      BASE_YAML,
      { prefix: "VCN-BENCH", overrides: { "0": "IN", "99": "OUT" } },
      4,
    );
    expect(optionsOf(out).cbid_overrides).toEqual({ vcn_0: "IN" });
  });

  it("leaves other adapter options alone", () => {
    const out = syncCbidConfigToYaml(BASE_YAML, { prefix: "ACME", overrides: {} }, 4);
    expect(optionsOf(out).csms_url).toBe("ws://localhost:9000");
  });

  it("does not add an adapter block to a stub scenario", () => {
    // No adapter block means the stub adapter, which has no identity concept.
    // Adding one would silently change which adapter the scenario runs on.
    const stub = "name: x\nvcn_cohort:\n  count: 1\ntimeline: []\n";
    const out = syncCbidConfigToYaml(stub, { prefix: "ACME", overrides: { "0": "Z" } }, 1);
    expect((yamlParse(out) as any).adapter).toBeUndefined();
  });

  it("returns unparseable input unchanged", () => {
    expect(syncCbidConfigToYaml("{{{ nope", EMPTY_CBID_CONFIG, 1)).toBe("{{{ nope");
  });
});

describe("round trip", () => {
  it("write → read → write is stable", () => {
    const cfg = { prefix: "ACME", overrides: { "0": "A-1", "3": "A-4" } };
    const once = syncCbidConfigToYaml(BASE_YAML, cfg, 4);
    const readBack = readCbidConfigFromYaml(once);
    expect(readBack).toEqual(cfg);

    const twice = syncCbidConfigToYaml(once, readBack, 4);
    expect(readCbidConfigFromYaml(twice)).toEqual(cfg);
    expect(optionsOf(twice)).toEqual(optionsOf(once));
  });

  it("a prefix set by the user survives read-back — the pre-v1.6 bug", () => {
    const out = syncCbidConfigToYaml(BASE_YAML, { prefix: "MY-SITE", overrides: {} }, 4);
    expect(readCbidConfigFromYaml(out).prefix).toBe("MY-SITE");
  });
});

describe("parsePastedCbids", () => {
  it("maps lines onto VCN indices in order", () => {
    expect(parsePastedCbids("A\nB\nC", 3)).toEqual({
      overrides: { "0": "A", "1": "B", "2": "C" },
      used: 3,
      ignored: 0,
    });
  });

  it("trims whitespace and skips blank lines rather than treating them as clears", () => {
    // A pasted spreadsheet column routinely has trailing newlines.
    expect(parsePastedCbids("  A  \n\n B \n\n", 3).overrides).toEqual({ "0": "A", "1": "B" });
  });

  it("handles CRLF", () => {
    expect(parsePastedCbids("A\r\nB", 2).overrides).toEqual({ "0": "A", "1": "B" });
  });

  it("reports extra lines instead of silently dropping them", () => {
    const r = parsePastedCbids("A\nB\nC\nD", 2);
    expect(r.overrides).toEqual({ "0": "A", "1": "B" });
    expect(r.used).toBe(2);
    expect(r.ignored).toBe(2);
  });

  it("handles fewer lines than VCNs", () => {
    const r = parsePastedCbids("A", 5);
    expect(r).toEqual({ overrides: { "0": "A" }, used: 1, ignored: 0 });
  });
});
