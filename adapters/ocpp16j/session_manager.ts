// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * SessionManager
 *
 * Owns all session lifecycle state for every VCN connected to the OCPP 1.6J
 * adapter.  Previously this state lived as six separate Maps on Ocpp16jAdapter;
 * extracting it here gives a clear ownership boundary, an atomic start/stop
 * contract (FOUND-05 fix), and a reliable cleanup path (FOUND-06 fix).
 *
 * Maps owned:
 *   state                 — vcnId → SessionState (primary session record)
 *   scpWaiters            — vcnId → ScpWaiter    (SetChargingProfile waiters)
 *   energyTargetResolvers — vcnId → () => void   (energy-gated stop callbacks)
 *
 * FOUND-05 fix: startSession / stopSession set isActive BEFORE the caller
 * sends the OCPP response.  The old code set it AFTER, creating a window where
 * an inbound RemoteStop could read stale state.
 *
 * FOUND-06 fix: cleanup(vcnId) deletes ALL session state for a vcnId, including
 * scpWaiters and energyTargetResolvers that the old _cleanupConnection missed.
 */

// ─── Type Definitions ────────────────────────────────────────────────────────

export interface SessionState {
  transactionId?: number;
  isActive: boolean;
  lastAuthorizeStatus?: string;
  energyWh: number;
  targetEnergyKwh?: number;
  startTimeMs?: number;
}

export interface ScpWaiter {
  resolve: (value: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

// ─── SessionManager ──────────────────────────────────────────────────────────

export class SessionManager {
  // Three Maps that were previously on Ocpp16jAdapter:
  private readonly state: Map<string, SessionState> = new Map();
  private readonly scpWaiters: Map<string, ScpWaiter> = new Map();
  private readonly energyTargetResolvers: Map<string, () => void> = new Map();

  // ─── Session Lifecycle (FOUND-05 fix) ────────────────────────────────────

  /**
   * Record that a session has started for vcnId with the given transactionId.
   *
   * FOUND-05 FIX: isActive is set to true atomically here — the caller MUST
   * invoke this method BEFORE sending the Accepted response to the CSMS.
   * Previously Ocpp16jAdapter set vcnSessionActive AFTER sending the response,
   * opening a race window where a concurrent RemoteStop could read isActive=false
   * even though a start was already in flight.
   */
  startSession(vcnId: string, transactionId: number): void {
    this.state.set(vcnId, {
      ...(this.state.get(vcnId) ?? { isActive: false, energyWh: 0 }),
      transactionId,
      isActive: true,
      startTimeMs: Date.now(),
    });
  }

  /**
   * Record that a session has stopped for vcnId.
   *
   * FOUND-05 FIX: isActive is set to false atomically here — the caller MUST
   * invoke this method BEFORE sending the Accepted response.
   */
  stopSession(vcnId: string): void {
    const current = this.state.get(vcnId);
    this.state.set(vcnId, {
      ...(current ?? { isActive: true, energyWh: 0 }),
      isActive: false,
      transactionId: undefined,
    });
  }

  /** Returns true if the session for vcnId is currently active. */
  isActive(vcnId: string): boolean {
    return this.state.get(vcnId)?.isActive ?? false;
  }

  /** Returns the current transactionId, or undefined if no active session. */
  getTransactionId(vcnId: string): number | undefined {
    return this.state.get(vcnId)?.transactionId;
  }

  /** Returns the wall-clock timestamp (ms) when the session started, or undefined. */
  getSessionStartTimeMs(vcnId: string): number | undefined {
    return this.state.get(vcnId)?.startTimeMs;
  }

  // ─── Authorize Status ────────────────────────────────────────────────────

  getLastAuthorizeStatus(vcnId: string): string | undefined {
    return this.state.get(vcnId)?.lastAuthorizeStatus;
  }

  setLastAuthorizeStatus(vcnId: string, status: string): void {
    const current = this.state.get(vcnId) ?? { isActive: false, energyWh: 0 };
    this.state.set(vcnId, { ...current, lastAuthorizeStatus: status });
  }

  // ─── SCP Waiters ─────────────────────────────────────────────────────────

  setScpWaiter(vcnId: string, waiter: ScpWaiter): void {
    this.scpWaiters.set(vcnId, waiter);
  }

  getScpWaiter(vcnId: string): ScpWaiter | undefined {
    return this.scpWaiters.get(vcnId);
  }

  hasScpWaiter(vcnId: string): boolean {
    return this.scpWaiters.has(vcnId);
  }

  /**
   * Resolve the SCP waiter for vcnId (if one exists) with the given value,
   * clear its timer, and remove it from the Map.
   */
  resolveScpWaiter(vcnId: string, value: boolean): void {
    const waiter = this.scpWaiters.get(vcnId);
    if (!waiter) return;
    if (waiter.timer) clearTimeout(waiter.timer);
    this.scpWaiters.delete(vcnId);
    waiter.resolve(value);
  }

  deleteScpWaiter(vcnId: string): void {
    this.scpWaiters.delete(vcnId);
  }

  // ─── Energy Target ───────────────────────────────────────────────────────
  //
  // INTENTIONAL FORWARD PLUMBING — DO NOT DELETE AS DEAD CODE.
  //
  // `setTargetEnergyKwh` currently has zero callers. That is deliberate and
  // reviewed (F125, accepted 2026-08-24): the storage and the
  // read path are in place ahead of the scenario-side input that will drive them.
  //
  // Consequences to know while it stays unwired:
  //   - `getTargetEnergyKwh` always returns undefined, so `index.ts:681` emits
  //     `requested_kwh: 0` on every session.energy_accumulator event.
  //   - `metrics/reliability.ts` guards on `requested === 0`, so
  //     `energy_delivery_reliability_pct` is never produced. That absence is
  //     correct and is asserted by a test in metrics/reliability.test.ts.
  //
  // To finish the wiring: add an energy target to the scenario schema, thread it
  // through scenario/generator.js, and call this setter at session start. Do NOT
  // invent a default value — a fabricated denominator publishes a confident wrong
  // ratio, which is worse than the honest absence.

  setTargetEnergyKwh(vcnId: string, target: number): void {
    const current = this.state.get(vcnId) ?? { isActive: false, energyWh: 0 };
    this.state.set(vcnId, { ...current, targetEnergyKwh: target });
  }

  getTargetEnergyKwh(vcnId: string): number | undefined {
    return this.state.get(vcnId)?.targetEnergyKwh;
  }

  setEnergyTargetResolver(vcnId: string, resolver: () => void): void {
    this.energyTargetResolvers.set(vcnId, resolver);
  }

  getEnergyTargetResolver(vcnId: string): (() => void) | undefined {
    return this.energyTargetResolvers.get(vcnId);
  }

  hasEnergyTargetResolver(vcnId: string): boolean {
    return this.energyTargetResolvers.has(vcnId);
  }

  deleteEnergyTargetResolver(vcnId: string): void {
    this.energyTargetResolvers.delete(vcnId);
  }

  // ─── Cleanup (FOUND-06 Fix) ─────────────────────────────────────────────

  /**
   * Clear ALL session state for a vcnId — called on disconnect / stop.
   *
   * FOUND-06 fix: previously _cleanupConnection did NOT clear scpWaiters or
   * energyTargetResolvers, so those leaked indefinitely after each disconnect.
   * This method clears all three Maps and is idempotent.
   */
  cleanup(vcnId: string): void {
    this.state.delete(vcnId);
    const waiter = this.scpWaiters.get(vcnId);
    if (waiter) {
      clearTimeout(waiter.timer);
      this.scpWaiters.delete(vcnId);
    }
    this.energyTargetResolvers.delete(vcnId);
  }

  // ─── Test-only introspection helpers ────────────────────────────────────

  /** Returns true if state Map has an entry for vcnId. */
  _stateHas(vcnId: string): boolean {
    return this.state.has(vcnId);
  }

  /** Returns true if scpWaiters Map has an entry for vcnId. */
  _scpWaitersHas(vcnId: string): boolean {
    return this.scpWaiters.has(vcnId);
  }

  /** Returns true if energyTargetResolvers Map has an entry for vcnId. */
  _energyTargetResolversHas(vcnId: string): boolean {
    return this.energyTargetResolvers.has(vcnId);
  }
}
