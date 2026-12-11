// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import {
  computeSettledDeviation,
  formatFinishedAt,
  formatMmSs,
  deriveRunProps,
  deriveDashboardMode,
  doneVariant,
  scenarioDurationS,
  SETTLE_WINDOW_S,
  ABOVE_LIMIT_FRACTION,
  type SettledSample,
} from "./live-dashboard-model.js";

describe("computeSettledDeviation", () => {
  it("counts every sample when the limit never changes", () => {
    const samples: SettledSample[] = [];
    for (let t = 0; t <= 120; t += 2) {
      samples.push({ tS: t, limitKw: 100, meteredKw: 103 });
    }

    const result = computeSettledDeviation(samples);

    expect(result.peakDeviationKw).toBeCloseTo(3, 10);
    expect(result.timeAboveS).toBeCloseTo(122, 10); // 61 samples * 2s dt
  });

  it("excludes the 30s settling window after a limit step from peak and time-above", () => {
    const samples: SettledSample[] = [];
    // Steady at limit 100, tracking it exactly, up to t=58 — no deviation here
    // so the later segment is unambiguously the peak's only source.
    for (let t = 0; t <= 58; t += 2) {
      samples.push({ tS: t, limitKw: 100, meteredKw: 100 });
    }
    // Step to limit 50 at t=60; metered lags at 100 until t=70, a 50kW overshoot
    // that must be excluded (it falls inside the 30s settling window).
    samples.push({ tS: 60, limitKw: 50, meteredKw: 100 });
    samples.push({ tS: 62, limitKw: 50, meteredKw: 100 });
    for (let t = 70; t <= 88; t += 2) {
      samples.push({ tS: t, limitKw: 50, meteredKw: 50 });
    }
    // From t=90 onward (settle window: 60 + SETTLE_WINDOW_S = 90) metered
    // overshoots by 3kW — this must be the only source of the peak.
    for (let t = 90; t <= 120; t += 2) {
      samples.push({ tS: t, limitKw: 50, meteredKw: 53 });
    }

    const result = computeSettledDeviation(samples);

    expect(SETTLE_WINDOW_S).toBe(30);
    // The t=60 sample's 50kW overshoot must not win — only the t>=90 3kW does.
    expect(result.peakDeviationKw).toBeCloseTo(3, 10);
    expect(result.peakAtS).toBeGreaterThanOrEqual(90);
  });

  it("does not count metered exactly 1.02x the limit as above it", () => {
    const samples: SettledSample[] = [
      { tS: 0, limitKw: 100, meteredKw: 102 }, // exactly 2% over — not "above"
      { tS: 2, limitKw: 100, meteredKw: 102.01 }, // just over 2% — is "above"
    ];

    expect(ABOVE_LIMIT_FRACTION).toBeCloseTo(0.02, 10);

    const result = computeSettledDeviation(samples);

    // Only the second sample's dt counts toward time-above. With 2 samples,
    // the first sample's dt is 2 (to the next sample); the second (last)
    // sample's dt is the median of the single positive dt, i.e. 2.
    expect(result.timeAboveS).toBeCloseTo(2, 10);
  });

  it("excludes limit<=0 and null-metered samples from peak/time-above; energy still integrates non-null samples using the median dt for the last one", () => {
    const samples: SettledSample[] = [
      { tS: 0, limitKw: 100, meteredKw: 50 }, // dt to next = 2
      { tS: 2, limitKw: 0, meteredKw: 60 }, // limit<=0 — never eligible for peak/time-above
      { tS: 4, limitKw: 100, meteredKw: null }, // null metered — never eligible either (the
      // 0->100 recovery here is itself a detected "change", but tS=50 below is
      // placed well past its 30s settling window so it is excluded on its own
      // merits, not as a side effect of this transient blip)
      { tS: 50, limitKw: 100, meteredKw: 40 }, // last sample — dt uses the median of {2, 2, 46} = 2
    ];

    const result = computeSettledDeviation(samples);

    // Eligible samples for peak/time-above: only tS=0 (50kW) and tS=50
    // (40kW), both under the limit. Neither is above it.
    expect(result.timeAboveS).toBe(0);
    expect(result.peakDeviationKw).toBeCloseTo(-50, 10); // max(50-100, 40-100) = -50

    // Energy integrates every non-null sample regardless of limit<=0 or
    // settling: (50*2 + 60*2 + 40*2) / 3600 — the median dt for the last
    // sample (index 3) is the median of positive dts {2, 2, 46} = 2.
    const expectedEnergy = (50 * 2 + 60 * 2 + 40 * 2) / 3600;
    expect(result.energyKwh).toBeCloseTo(expectedEnergy, 10);
  });

  it("returns the empty-input defaults", () => {
    expect(computeSettledDeviation([])).toEqual({
      peakDeviationKw: null,
      peakAtS: null,
      timeAboveS: 0,
      energyKwh: 0,
    });
  });
});

describe("formatFinishedAt", () => {
  it("renders 'today at HH:MM' for a same-day timestamp", () => {
    const now = new Date(2026, 8, 28, 14, 0);
    const date = new Date(2026, 8, 28, 9, 26);
    expect(formatFinishedAt(date, now)).toBe("today at 09:26");
  });

  it("renders 'yesterday at HH:MM' for the prior calendar day", () => {
    const now = new Date(2026, 8, 29, 1, 0);
    const date = new Date(2026, 8, 28, 23, 5);
    expect(formatFinishedAt(date, now)).toBe("yesterday at 23:05");
  });

  it("renders 'on Mon D at HH:MM' for anything older", () => {
    const now = new Date(2026, 9, 5, 12, 0);
    const date = new Date(2026, 8, 28, 20, 8);
    expect(formatFinishedAt(date, now)).toBe("on Sep 28 at 20:08");
  });
});

describe("deriveRunProps", () => {
  it("derives run props from valid scenario YAML", () => {
    const yaml = `
vcn_cohort:
  count: 5
adapter:
  options:
    csms_url: "ws://example:9000"
model:
  seed: 42
  sample_interval_ms: 2000
  site_cap_kw: 100
`;

    expect(deriveRunProps(yaml)).toEqual({
      vcnCount: 5,
      csmsUrl: "ws://example:9000",
      seed: 42,
      sampleIntervalMs: 2000,
      siteCapKw: 100,
    });
  });

  it("falls back to ScenarioCard's defaults when the YAML cannot be parsed", () => {
    expect(deriveRunProps("not: [valid")).toEqual({
      vcnCount: 1,
      csmsUrl: "ws://localhost:9000",
      seed: null,
      sampleIntervalMs: 1000,
      siteCapKw: null,
    });
  });
});

describe("formatMmSs", () => {
  it("renders 134 seconds as 2:14", () => {
    expect(formatMmSs(134)).toBe("2:14");
  });

  it("zero-pads seconds under 10", () => {
    expect(formatMmSs(65)).toBe("1:05");
  });

  it("clamps a negative input to 0:00", () => {
    expect(formatMmSs(-5)).toBe("0:00");
  });
});

describe("deriveDashboardMode", () => {
  it("is idle when nothing is active", () => {
    expect(deriveDashboardMode({ isRunActive: false, snapshot: null, ended: null })).toBe("idle");
  });

  it("is connecting when active but no snapshot has arrived yet", () => {
    expect(deriveDashboardMode({ isRunActive: true, snapshot: null, ended: null })).toBe(
      "connecting",
    );
  });

  it("is live once a snapshot exists", () => {
    expect(deriveDashboardMode({ isRunActive: true, snapshot: {}, ended: null })).toBe("live");
  });

  it("is done when ended is present, even over a stale snapshot", () => {
    expect(deriveDashboardMode({ isRunActive: false, snapshot: {}, ended: {} })).toBe("done");
  });
});

describe("doneVariant", () => {
  it("maps completed to finished", () => {
    expect(doneVariant("completed")).toBe("finished");
  });

  it("maps cancelled to cancelled", () => {
    expect(doneVariant("cancelled")).toBe("cancelled");
  });

  it("maps failed to failed", () => {
    expect(doneVariant("failed")).toBe("failed");
  });

  it("falls back to finished for an unrecognized status", () => {
    expect(doneVariant("unknown")).toBe("finished");
  });
});

describe("scenarioDurationS", () => {
  it("uses the explicit time.duration_ms when set", () => {
    const yaml = `
vcn_cohort:
  count: 2
adapter:
  options:
    csms_url: "ws://localhost:9000"
time:
  duration_ms: 300000
timeline: []
`;
    expect(scenarioDurationS(yaml)).toBe(300);
  });

  it("falls back to the latest block's span end when no duration is set", () => {
    const yaml = `
vcn_cohort:
  count: 2
adapter:
  options:
    csms_url: "ws://localhost:9000"
timeline:
  - offset_ms: 0
    action: control.setpoint
    target: vcn_0
    duration_ms: 240000
    params:
      kw: 10
`;
    expect(scenarioDurationS(yaml)).toBe(240);
  });

  it("returns null when the YAML cannot be parsed", () => {
    expect(scenarioDurationS("not: [valid")).toBeNull();
  });

  it("returns null when there is no duration and no blocks", () => {
    const yaml = `
vcn_cohort:
  count: 2
adapter:
  options:
    csms_url: "ws://localhost:9000"
timeline: []
`;
    expect(scenarioDurationS(yaml)).toBeNull();
  });
});
