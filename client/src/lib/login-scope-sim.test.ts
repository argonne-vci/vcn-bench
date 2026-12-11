// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { createScopeSim, SCOPE_HISTORY_LENGTH, LIMIT_SCHEDULE_KW } from "./login-scope-sim";

const STEP = 1 / 30;

function zeroRng(): number {
  return 0.5;
}

function makeClock(): () => string {
  let n = 0;
  return () => `T${n++}`;
}

describe("login-scope-sim", () => {
  it("SCOPE_HISTORY_LENGTH is 240", () => {
    expect(SCOPE_HISTORY_LENGTH).toBe(240);
  });

  it("LIMIT_SCHEDULE_KW matches the reference schedule", () => {
    expect(LIMIT_SCHEDULE_KW).toEqual([105, 45, 105, 70, 25, 90]);
  });

  it("starts with 240 points of limit 105 / actual 104 and one boot message", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "20:04:31" });
    const snap = sim.snapshot();
    expect(snap.history).toHaveLength(SCOPE_HISTORY_LENGTH);
    for (const point of snap.history) {
      expect(point.limit).toBe(105);
      expect(point.actual).toBe(104);
    }
    expect(snap.messages).toEqual([
      { time: "20:04:31", text: "BootNotification.conf  Accepted ×240", tone: "muted" },
    ]);
  });

  it("changes the limit to 45 on the first step where t >= 2.5 and pushes req/conf messages", () => {
    const clock = makeClock();
    const sim = createScopeSim({ rng: zeroRng, clock });
    // 75 steps of 1/30s = 2.5s exactly.
    for (let i = 0; i < 75; i++) sim.step(STEP);
    expect(sim.snapshot().readout.limit).toBe(45);
    const messagesAtChange = sim.snapshot().messages;
    expect(messagesAtChange[0]).toEqual({
      time: expect.any(String),
      text: "SetChargingProfile.req  limit 45.0 kW → 240 VCNs",
      tone: "primary",
    });

    // 0.6s later (18 more steps of 1/30s) the .conf message appears newest-first.
    for (let i = 0; i < 18; i++) sim.step(STEP);
    const messagesAfterConf = sim.snapshot().messages;
    expect(messagesAfterConf[0]).toEqual({
      time: expect.any(String),
      text: "SetChargingProfile.conf  Accepted ×240",
      tone: "muted",
    });
  });

  it("cycles through the schedule every 3.2s after the previous change", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    const seenLimits: number[] = [];
    let lastLimit = 105;
    // Run long enough to observe every schedule entry cycle through exactly once:
    // first change at 2.5s, then every 3.2s for 5 more changes = 2.5 + 5*3.2 = 18.5s.
    // Stop just short of the 7th change (at 21.7s) so the sequence has exactly 6 entries.
    const totalSteps = Math.ceil(20 / STEP);
    for (let i = 0; i < totalSteps; i++) {
      sim.step(STEP);
      const current = sim.snapshot().readout.limit;
      if (current !== lastLimit) {
        seenLimits.push(current);
        lastLimit = current;
      }
    }
    expect(seenLimits).toEqual([45, 105, 70, 25, 90, 105]);
  });

  it("with zero noise, actual settles within 2 kW of 45 by t=4.5s", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    const totalSteps = Math.round(4.5 / STEP);
    for (let i = 0; i < totalSteps; i++) sim.step(STEP);
    const { actual, limit } = sim.snapshot().readout;
    expect(limit).toBe(45);
    expect(Math.abs(actual - 45)).toBeLessThanOrEqual(2);
  });

  it("never lets actual go below 0", () => {
    // A low-noise rng that always pushes downward as hard as possible.
    const sim = createScopeSim({ rng: () => 0, clock: () => "00:00:00" });
    for (let i = 0; i < 20000; i++) sim.step(STEP);
    expect(sim.snapshot().readout.actual).toBeGreaterThanOrEqual(0);
  });

  it("keeps history length at 240 after many steps, dropping the oldest", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    for (let i = 0; i < 1000; i++) sim.step(STEP);
    expect(sim.snapshot().history).toHaveLength(SCOPE_HISTORY_LENGTH);
  });

  it("never exceeds 4 messages, newest first", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    // Run long enough to generate many schedule changes (2 messages each).
    const totalSteps = Math.ceil(30 / STEP);
    for (let i = 0; i < totalSteps; i++) {
      sim.step(STEP);
      expect(sim.snapshot().messages.length).toBeLessThanOrEqual(4);
    }
    const messages = sim.snapshot().messages;
    expect(messages.length).toBe(4);
    // Newest first: the most recent message's tone/text should reflect the
    // latest schedule activity, not the original boot message.
    expect(messages[messages.length - 1].text).not.toBe("BootNotification.conf  Accepted ×240");
  });

  it("snapshot().readout derives deviation from the latest point", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    for (let i = 0; i < 100; i++) sim.step(STEP);
    const { limit, actual, deviation } = sim.snapshot().readout;
    expect(deviation).toBeCloseTo(actual - limit, 10);
  });

  it("settle(n) advances n steps without a clock loop", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    sim.settle(100);
    const viaSettle = sim.snapshot().readout;

    const sim2 = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    for (let i = 0; i < 100; i++) sim2.step(STEP);
    const viaManualSteps = sim2.snapshot().readout;

    expect(viaSettle).toEqual(viaManualSteps);
  });

  it("snapshot returns fresh arrays each call", () => {
    const sim = createScopeSim({ rng: zeroRng, clock: () => "00:00:00" });
    const a = sim.snapshot();
    const b = sim.snapshot();
    expect(a.history).not.toBe(b.history);
    expect(a.messages).not.toBe(b.messages);
  });
});
