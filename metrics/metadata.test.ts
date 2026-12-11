// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Tests for metrics/metadata.ts — single source of truth for
 * per-metric direction-of-good, normalizability, unit, label, and tolerance.
 *
 * Plan 14-01 (Phase 14 / Run Comparison). See PLAN.md `<behavior>` block.
 */

import { describe, it, expect } from "vitest";
import {
  METRIC_METADATA,
  type MetricMetadata,
  computeDelta,
  normalizeMetric,
  isNormalizable,
} from "./metadata.js";
import { METRIC_LABELS } from "../client/src/components/run/scorecard-categories.js";

// ---------------------------------------------------------------------------
// Authoritative key list — verified by direct import below to fail when
// scorecard-categories.tsx adds a key without a metadata entry.
// Legacy short-form keys (timing_fidelity, tracking_error, etc.) are kept in
// METRIC_LABELS only as display labels for old runs; they are NOT metric keys
// emitted by the metrics pipeline and are exempt from the snapshot assertion.
// ---------------------------------------------------------------------------
const LEGACY_DISPLAY_ONLY_KEYS = new Set([
  "timing_fidelity",
  "tracking_error",
  "protocol_conformance",
  "scale_capacity",
  "reproducibility",
]);

describe("metrics/metadata.ts", () => {
  describe("METRIC_METADATA — snapshot coverage", () => {
    it("has an entry for every non-legacy key in scorecard-categories METRIC_LABELS", () => {
      const labelKeys = Object.keys(METRIC_LABELS).filter(
        (k) => !LEGACY_DISPLAY_ONLY_KEYS.has(k),
      );
      const missing = labelKeys.filter((k) => !(k in METRIC_METADATA));
      expect(missing, `Missing METRIC_METADATA entries: ${missing.join(", ")}`).toEqual([]);
    });

    it("includes both back-compat timing key and the two new timing keys", () => {
      expect(METRIC_METADATA.timing_fidelity_p99_ms).toBeDefined();
      expect(METRIC_METADATA.scheduler_tick_drift_p99_ms).toBeDefined();
      expect(METRIC_METADATA.handler_dispatch_latency_p99_ms).toBeDefined();

      for (const key of [
        "timing_fidelity_p99_ms",
        "scheduler_tick_drift_p99_ms",
        "handler_dispatch_latency_p99_ms",
      ]) {
        const m = METRIC_METADATA[key];
        expect(m.direction_of_good).toBe("lower");
        expect(m.normalizable).toBe(false);
        expect(m.unit).toBe("ms");
        expect(m.category).toBe("platform_health");
      }
    });

    it("never marks a rate/latency/memory metric as normalizable (D-16)", () => {
      const offenders: string[] = [];
      for (const [key, meta] of Object.entries(METRIC_METADATA)) {
        const looksLikeRate =
          key.endsWith("_pct") ||
          key.endsWith("_rate") ||
          key.endsWith("_s") ||
          key.endsWith("_ms") ||
          key.endsWith("_mb");
        if (looksLikeRate && meta.normalizable) {
          offenders.push(key);
        }
      }
      expect(offenders, `These keys must NOT be normalizable: ${offenders.join(", ")}`).toEqual([]);
    });

    it("marks kW/kWh/count metrics as normalizable", () => {
      expect(METRIC_METADATA.safety_envelope_violations.normalizable).toBe(true);
      expect(METRIC_METADATA.session_energy_throughput_kwh.normalizable).toBe(true);
    });

    it("every entry has a non-empty key, label, unit, and a known category", () => {
      const knownCategories = new Set([
        "reliability",
        "responsiveness",
        "fleet_performance",
        "energy",
        "interoperability",
        "platform_health",
      ]);
      for (const [key, meta] of Object.entries(METRIC_METADATA)) {
        expect(meta.key, `entry ${key} has wrong key field`).toBe(key);
        expect(meta.label.length, `entry ${key} has empty label`).toBeGreaterThan(0);
        expect(typeof meta.unit, `entry ${key} unit type`).toBe("string");
        expect(
          knownCategories.has(meta.category),
          `entry ${key} category=${meta.category}`,
        ).toBe(true);
        expect(
          ["higher", "lower", "exact_zero", "toward_100"].includes(meta.direction_of_good),
          `entry ${key} direction_of_good=${meta.direction_of_good}`,
        ).toBe(true);
      }
    });
  });

  describe("computeDelta", () => {
    const higher: MetricMetadata = {
      key: "uptime_pct",
      label: "Control Service Uptime",
      unit: "%",
      category: "reliability",
      direction_of_good: "higher",
      normalizable: false,
      rounding_tolerance: 0.005,
    };
    const lower: MetricMetadata = {
      key: "scheduler_tick_drift_p99_ms",
      label: "Scheduler Tick Drift (p99)",
      unit: "ms",
      category: "platform_health",
      direction_of_good: "lower",
      normalizable: false,
    };
    const exactZero: MetricMetadata = {
      key: "safety_envelope_violations",
      label: "Safety Envelope Violations",
      unit: "",
      category: "platform_health",
      direction_of_good: "exact_zero",
      normalizable: true,
    };

    // F136 — two-sided metric: the ideal is 100, not an extreme.
    const toward100: MetricMetadata = {
      key: "sampling_fidelity_pct",
      label: "Sampling Fidelity",
      unit: "%",
      category: "energy",
      direction_of_good: "toward_100",
      normalizable: false,
    };

    it("toward_100: moving closer to 100 from below = improvement", () => {
      expect(computeDelta(90, 97, toward100).verdict).toBe("improvement");
    });

    it("toward_100: moving closer to 100 from above = improvement", () => {
      expect(computeDelta(110, 103, toward100).verdict).toBe("improvement");
    });

    it("toward_100: rising ABOVE 100 is a regression, not an improvement", () => {
      // This is the case "higher" got wrong for the predecessor metric:
      // over-reconstructing by 4% is worse than by 2%, but "higher" painted
      // it green. Mutation check for the toward_100 branch.
      expect(computeDelta(102, 104, toward100).verdict).toBe("regression");
    });

    it("toward_100: falling further below 100 is a regression", () => {
      expect(computeDelta(97, 90, toward100).verdict).toBe("regression");
    });

    it("toward_100: equidistant from 100 on either side is neutral", () => {
      // 98 and 102 are the same reconstruction error, opposite sign.
      expect(computeDelta(98, 102, toward100).verdict).toBe("neutral");
    });

    it("higher direction: candidate > baseline = improvement", () => {
      const r = computeDelta(95, 99, higher);
      expect(r.delta).toBeCloseTo(4);
      expect(r.verdict).toBe("improvement");
    });

    it("higher direction: candidate < baseline = regression", () => {
      const r = computeDelta(99, 95, higher);
      expect(r.delta).toBeCloseTo(-4);
      expect(r.verdict).toBe("regression");
    });

    it("lower direction: candidate < baseline = improvement", () => {
      const r = computeDelta(50, 10, lower);
      expect(r.verdict).toBe("improvement");
    });

    it("lower direction: candidate > baseline = regression", () => {
      const r = computeDelta(10, 50, lower);
      expect(r.verdict).toBe("regression");
    });

    it("exact_zero: candidate === 0 = improvement", () => {
      const r = computeDelta(5, 0, exactZero);
      expect(r.verdict).toBe("improvement");
    });

    it("exact_zero: any non-zero candidate = regression", () => {
      const r = computeDelta(0, 3, exactZero);
      expect(r.verdict).toBe("regression");
    });

    // WR-07: (0, 0) is the common zero-violation pair — must be neutral,
    // not silently green as the prior implementation reported.
    it("exact_zero: candidate === 0 AND baseline === 0 is neutral", () => {
      expect(computeDelta(0, 0, exactZero).verdict).toBe("neutral");
    });

    it("rounding_tolerance: delta within tolerance returns neutral", () => {
      // tolerance = 0.005; delta = 0.004 should be neutral even though direction would flag it
      const r = computeDelta(95.0, 95.004, higher);
      expect(r.verdict).toBe("neutral");
    });

    it("rounding_tolerance: delta exactly at tolerance is neutral", () => {
      const r = computeDelta(95.0, 95.005, higher);
      expect(r.verdict).toBe("neutral");
    });

    it("rounding_tolerance: delta beyond tolerance escalates to direction verdict", () => {
      const r = computeDelta(95.0, 95.01, higher);
      expect(r.verdict).toBe("improvement");
    });

    it("pct is 0 when baseline is 0 (avoid divide-by-zero)", () => {
      const r = computeDelta(0, 5, lower);
      expect(r.pct).toBe(0);
    });

    it("pct = (delta/baseline)*100 when baseline non-zero", () => {
      const r = computeDelta(100, 110, higher);
      expect(r.pct).toBeCloseTo(10);
    });
  });

  describe("normalizeMetric", () => {
    const normMeta: MetricMetadata = {
      key: "session_energy_throughput_kwh",
      label: "Session Energy Throughput",
      unit: "kWh",
      category: "energy",
      direction_of_good: "higher",
      normalizable: true,
    };
    const nonNormMeta: MetricMetadata = {
      key: "uptime_pct",
      label: "Control Service Uptime",
      unit: "%",
      category: "reliability",
      direction_of_good: "higher",
      normalizable: false,
    };

    it("divides by vcnCount when normalizable", () => {
      expect(normalizeMetric(100, 10, normMeta)).toBe(10);
    });

    it("returns value unchanged when not normalizable", () => {
      expect(normalizeMetric(95.5, 10, nonNormMeta)).toBe(95.5);
    });

    it("returns value unchanged when vcnCount=0 (avoid NaN)", () => {
      expect(normalizeMetric(100, 0, normMeta)).toBe(100);
    });

    it("returns value unchanged when vcnCount<0", () => {
      expect(normalizeMetric(100, -5, normMeta)).toBe(100);
    });
  });

  describe("isNormalizable", () => {
    it("returns true for known normalizable keys", () => {
      expect(isNormalizable("session_energy_throughput_kwh")).toBe(true);
      expect(isNormalizable("safety_envelope_violations")).toBe(true);
    });

    it("returns false for rate/latency keys", () => {
      expect(isNormalizable("uptime_pct")).toBe(false);
      expect(isNormalizable("curtailment_response_time_p95_s")).toBe(false);
      expect(isNormalizable("timing_fidelity_p99_ms")).toBe(false);
      expect(isNormalizable("scheduler_tick_drift_p99_ms")).toBe(false);
      expect(isNormalizable("handler_dispatch_latency_p99_ms")).toBe(false);
      expect(isNormalizable("rss_peak_mb")).toBe(false);
    });

    it("returns false for unknown keys", () => {
      expect(isNormalizable("does_not_exist")).toBe(false);
    });
  });
});
