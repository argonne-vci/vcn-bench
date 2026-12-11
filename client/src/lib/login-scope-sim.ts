// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Deterministic limit/actual/ticker simulation for the Login headline-panel
 * scope (LOGIN-01). Pure module — no DOM, no React, no timers. Ports the
 * dynamics from the design handoff's `Login v3.dc.html` reference script
 * (lines 49-68) exactly, with one deliberate change: the reference schedules
 * its ".conf" follow-up message with a wall-clock timer callback, which is
 * non-deterministic and untestable; here it is a pending event due at sim
 * time `t + 0.6`, flushed by `step()` like everything else.
 */

export const SCOPE_HISTORY_LENGTH = 240;

export const LIMIT_SCHEDULE_KW = [105, 45, 105, 70, 25, 90] as const;

export type MessageTone = "muted" | "primary";

export interface ScopeMessage {
  time: string;
  text: string;
  tone: MessageTone;
}

export interface ScopeHistoryPoint {
  limit: number;
  actual: number;
}

export interface ScopeReadout {
  limit: number;
  actual: number;
  deviation: number;
}

export interface ScopeSnapshot {
  history: ScopeHistoryPoint[];
  readout: ScopeReadout;
  messages: ScopeMessage[];
}

export interface ScopeSim {
  step(dt: number): void;
  settle(steps: number, dt?: number): void;
  snapshot(): ScopeSnapshot;
}

export interface CreateScopeSimOptions {
  rng?: () => number;
  clock: () => string;
}

const MAX_MESSAGES = 4;
/** First schedule advance happens here; every later one is +3.2s after the last. */
const FIRST_SCHEDULE_CHANGE_T = 2.5;
const SCHEDULE_INTERVAL_S = 3.2;
/** Delay between a SetChargingProfile.req message and its .conf follow-up. */
const CONF_DELAY_S = 0.6;
/** Spring damping ratio shared by both the ramp-up and ramp-down constants. */
const DAMPING = 0.78;
const K_UP = 3.4;
const K_DOWN = 2.6;
const NOISE_AMPLITUDE_KW = 0.25;
const INITIAL_ACTUAL_JITTER_KW = 0.4;
const INITIAL_LIMIT_KW = 105;
const INITIAL_ACTUAL_KW = 104;
const FLEET_SIZE = 240;

interface PendingEvent {
  dueT: number;
  text: string;
  tone: MessageTone;
}

export function createScopeSim(options: CreateScopeSimOptions): ScopeSim {
  const rng = options.rng ?? Math.random;
  const clock = options.clock;

  let t = 0;
  let scheduleIndex = 0;
  let nextChangeT = FIRST_SCHEDULE_CHANGE_T;
  let limit = INITIAL_LIMIT_KW;
  // Clean physics accumulator — spring response only, never fed by display noise
  // (noise applied to this value would random-walk `actual` away from the
  // spring's true trajectory, producing spurious Over-strip excursions past
  // OVER_LIMIT_THRESHOLD_KW in client/src/components/login/login-scope.tsx
  // that don't correspond to any real overshoot).
  let actual = INITIAL_ACTUAL_KW;
  let displayActual = INITIAL_ACTUAL_KW;
  let velocity = 0;

  const history: ScopeHistoryPoint[] = [];
  for (let i = 0; i < SCOPE_HISTORY_LENGTH; i++) {
    history.push({
      limit: INITIAL_LIMIT_KW,
      actual: INITIAL_ACTUAL_KW + (rng() - 0.5) * INITIAL_ACTUAL_JITTER_KW,
    });
  }

  const messages: ScopeMessage[] = [];
  let pending: PendingEvent[] = [];

  function pushMessage(text: string, tone: MessageTone): void {
    messages.unshift({ time: clock(), text, tone });
    if (messages.length > MAX_MESSAGES) {
      messages.length = MAX_MESSAGES;
    }
  }

  pushMessage(`BootNotification.conf  Accepted ×${FLEET_SIZE}`, "muted");

  function flushDuePending(): void {
    const stillPending: PendingEvent[] = [];
    for (const event of pending) {
      if (event.dueT <= t + 1e-9) {
        pushMessage(event.text, event.tone);
      } else {
        stillPending.push(event);
      }
    }
    pending = stillPending;
  }

  function step(dt: number): void {
    t += dt;

    flushDuePending();

    if (t >= nextChangeT) {
      scheduleIndex = (scheduleIndex + 1) % LIMIT_SCHEDULE_KW.length;
      const newLimit = LIMIT_SCHEDULE_KW[scheduleIndex];
      pushMessage(
        `SetChargingProfile.req  limit ${newLimit.toFixed(1)} kW → ${FLEET_SIZE} VCNs`,
        "primary",
      );
      pending.push({
        dueT: t + CONF_DELAY_S,
        text: `SetChargingProfile.conf  Accepted ×${FLEET_SIZE}`,
        tone: "muted",
      });
      limit = newLimit;
      nextChangeT = t + SCHEDULE_INTERVAL_S;
    }

    const k = limit > actual ? K_UP : K_DOWN;
    velocity += ((limit - actual) * k * k - 2 * DAMPING * k * velocity) * dt;
    actual += velocity * dt;
    actual = Math.max(0, actual);
    displayActual = Math.max(0, actual + (rng() - 0.5) * NOISE_AMPLITUDE_KW);

    history.push({ limit, actual: displayActual });
    history.shift();
  }

  function settle(steps: number, dt = 1 / 30): void {
    for (let i = 0; i < steps; i++) {
      step(dt);
    }
  }

  function snapshot(): ScopeSnapshot {
    return {
      history: history.map((point) => ({ ...point })),
      readout: { limit, actual: displayActual, deviation: displayActual - limit },
      messages: messages.map((message) => ({ ...message })),
    };
  }

  return { step, settle, snapshot };
}
