// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Virtual Control Node (VCN) for VCN-BENCH
 * Implements flexible load control patterns
 */

import { generateVcnId } from '../core/utils/ids.js';
import { CanonicalActions } from '../scenario/actions.js';
import { EventTypes } from '../core/contracts/telemetry_events.js';

export const VcnState = {
  IDLE: 'idle',
  ENROLLED: 'enrolled',
  ACTIVE: 'active',
  FINISHING: 'finishing',
  OFFLINE: 'offline',
  ERROR: 'error'
};

export class VCN {
  constructor(id, config = {}) {
    this.id = id;
    this.state = VcnState.IDLE;
    this.config = config;
    this.stateHistory = [];
    this.adapter = null;
    this.telemetryWriter = null;
    this.runId = null;
    this.currentSessionId = null;
    // Handle for enrollThenSession's session-stop timer. Held so unenroll()/
    // stopSession() can clear it — 1000 uncleared 600s timers keep the Node
    // process alive well past the end of the run (F018).
    this.sessionStopTimer = null;

    this.currentSetpointKw = 0;
    this.setpointAssigned = false;
    this.currentPowerKw = 0;
    this.currentEnvelope = null;
    // The adapter's own periodically-recomputed real OCPP limit (e.g. the
    // composite charging-profile ceiling), set via setEnvelope({ natural: true, ... }).
    // Kept separate from currentEnvelope so a scenario's demand-response cap
    // (currentEnvelope) can never be substituted for this VCN's own natural
    // target — see getEffectiveTarget.
    this.adapterLimitKw = null;
    this.rampRateKwPerSecond = config.rampRateKwPerSecond || 50;
    this.measurementNoiseKw = config.measurementNoiseKw || 0;
    this.lastUpdateLogicalS = null;
    this.lastMeterPowerKw = null;
    this.lastMeterEnergyKwh = null;

    // Cumulative delivered energy, integrated at the scheduler's own cadence
    // (50 ms by default) inside updatePowerModel. This is the ground-truth
    // integral: it follows the real power curve instead of being reconstructed
    // from one spot reading every meterValuesIntervalSeconds.
    //
    // Before F135 the ONLY integral lived in the MeterValues loop, which
    // multiplied a single instantaneous reading by the CONFIGURED interval. When
    // that loop fell behind, its catch-up ticks priced a blind window at the
    // post-stall power — measured 1.75x one way and 0.25x the other. The
    // scheduler already computes a real elapsed deltaS (scheduler.js:101), so
    // integrating here is both more accurate and immune to that failure.
    //
    // Reset on every startSession so it measures the SESSION, not the VCN's life.
    this.cumulativeEnergyWh = 0;

    // Injected physics updater — when set, updatePowerModel() delegates to this
    // instead of the built-in simple ramp. The OCPP adapter injects an
    // EvPhysicsSimulator-backed updater during session start.
    // Signature: (logicalS, deltaS, targetKw) => powerKw
    this.physicsUpdater = null;

    // Logical time (seconds) at which physicsUpdater became active. The
    // scheduler's event-boundary catch-up loop (scheduler.js) ticks every VCN
    // across one shared real-time gap after a batch of concurrent
    // session-start handlers resolves; when VCNs in that batch take different
    // real CSMS round-trip times, this stops a fast VCN's power samples from
    // being backdated to before it actually connected (see updatePowerModel).
    this.physicsReadyAtLogicalS = null;
    // This VCN's own last physics tick time, used to self-correct deltaS on
    // the first tick after physicsReadyAtLogicalS instead of trusting the
    // caller's fixed grid step.
    this._lastPhysicsLogicalS = null;
  }

  setAdapter(adapter) {
    this.adapter = adapter;
  }

  setTelemetryWriter(writer) {
    this.telemetryWriter = writer;
  }

  setRunId(runId) {
    this.runId = runId;
  }

  setState(newState, reason = '') {
    const previousState = this.state;
    this.state = newState;

    const stateChange = {
      from: previousState,
      to: newState,
      timestamp: new Date().toISOString(),
      reason: reason
    };

    this.stateHistory.push(stateChange);

    if (this.telemetryWriter) {
      this.telemetryWriter.writeStateTransition(
        this.id,
        previousState,
        newState,
        reason,
        { runId: this.runId, vcnId: this.id }
      );
    }

    return stateChange;
  }

  async executeAction(action, params = {}) {
    switch (action) {
      case CanonicalActions.PROGRAM_ENROLL:
      case 'connect':
        return this.enroll();

      case CanonicalActions.PROGRAM_ENROLL_THEN_SESSION:
        return this.enrollThenSession(params);
      
      case CanonicalActions.PROGRAM_UNENROLL:
      case 'disconnect':
        return this.unenroll();
      
      case CanonicalActions.CONTROL_SESSION_START:
      case 'start_charging': {
        return this.startSession(params.session_id || params.transaction_id, params);
      }
      
      case CanonicalActions.CONTROL_SESSION_STOP:
      case 'stop_charging':
        return this.stopSession();
      
      case CanonicalActions.DEVICE_OFFLINE:
        return this.goOffline();
      
      case CanonicalActions.DEVICE_ONLINE:
        return this.goOnline();
      
      case CanonicalActions.CONTROL_SETPOINT:
        return this.setSetpoint(params);
      
      case CanonicalActions.CONTROL_ENVELOPE:
        return this.setEnvelope(params);
      
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  async enroll() {
    this.setState(VcnState.ENROLLED, 'enrolled in program');

    if (this.adapter) {
      let result;
      try {
        result = await this.adapter.sendBootNotification(this);
      } catch (err) {
        // A thrown error (e.g. a WebSocket connect timeout, no CALL frame ever sent)
        // must not leave the VCN stuck looking ENROLLED for the rest of the run with
        // no signal anywhere that it never actually connected — same failure class as
        // startSession's sendStartTransaction catch below (F156, sibling of the
        // StartTransaction-hang fix).
        this.setState(VcnState.ERROR, err?.message ?? 'BootNotification failed');
        return { success: false, error: err?.message ?? 'BootNotification failed' };
      }
      // A CSMS-level rejection (CALLERROR, e.g. "Unknown charge box") or a
      // connection failure during boot means this VCN can never join the
      // fleet this run — move it to ERROR rather than leaving it stuck in
      // ENROLLED with no signal anywhere that it never actually connected.
      if (result && result.ok === false) {
        this.setState(VcnState.ERROR, result.error ?? 'BootNotification failed');
        return { success: false, error: result.error ?? 'BootNotification failed' };
      }
    }

    return true;
  }

  // Boot, then immediately start a charging session once the CSMS acknowledges the boot.
  // Chains stop after session_duration_ms using a real-time setTimeout — no scheduler
  // involvement — so each VCN's session lifecycle is entirely event-driven, not clock-driven.
  async enrollThenSession(params = {}) {
    const { session_id, session_duration_ms = 600000, ...sessionConfig } = params;

    this.setState(VcnState.ENROLLED, 'enrolled in program');
    if (this.adapter) {
      let result;
      try {
        result = await this.adapter.sendBootNotification(this);
      } catch (err) {
        this.setState(VcnState.ERROR, err?.message ?? 'BootNotification failed');
        return { success: false, error: err?.message ?? 'BootNotification failed' };
      }
      if (result && result.ok === false) {
        this.setState(VcnState.ERROR, result.error ?? 'BootNotification failed');
        return { success: false, error: result.error ?? 'BootNotification failed' };
      }
    }

    // Boot complete — start session immediately
    await this.startSession(session_id, sessionConfig);

    // Schedule stop after session_duration_ms wall-clock ms from now
    this.sessionStopTimer = setTimeout(async () => {
      this.sessionStopTimer = null;
      try {
        if (this.state === VcnState.ACTIVE) {
          await this.stopSession();
        }
      } catch (_) {
        // VCN may have already been stopped by unenroll or cleanup
      }
    }, session_duration_ms);

    return true;
  }

  async unenroll() {
    this.clearSessionStopTimer();
    // If a session is active, stop it properly (send StopTransaction) before going idle.
    // Without this, program_unenroll_all races with enrollThenSession's setTimeout and
    // leaves VCNs with open transactions on the CSMS (no StopTransaction sent).
    if (this.state === VcnState.ACTIVE) {
      try {
        await this.stopSession();
      } catch (_) {
        // Ignore — e.g. adapter already torn down
      }
    }
    this.setState(VcnState.IDLE, 'unenrolled from program');
    this.currentSessionId = null;
    return true;
  }

  async startSession(sessionId = null, sessionConfig = {}) {
    if (this.state !== VcnState.ENROLLED && this.state !== VcnState.IDLE) {
      throw new Error(`Cannot start session from state: ${this.state}`);
    }

    this.currentSessionId = sessionId;

    // Reset BEFORE the adapter call: the adapter's own energy maps are zeroed at
    // session start too, and a VCN that charges twice must not carry the first
    // session's Wh into the second (F135).
    this.cumulativeEnergyWh = 0;

    if (this.adapter) {
      let result;
      try {
        result = await this.adapter.sendStartTransaction(this, sessionId, sessionConfig);
      } catch (err) {
        // A thrown error (e.g. CALL timeout with no CALLRESULT ever arriving) must not
        // leave the VCN stuck looking ENROLLED/"still starting" for the rest of the run
        // with no signal anywhere that StartTransaction never actually completed.
        this.currentSessionId = null;
        this.setState(VcnState.ERROR, err?.message ?? 'StartTransaction failed');
        return { success: false, error: err?.message ?? 'StartTransaction failed' };
      }
      // Only transition to ACTIVE if the adapter confirms the session started.
      // If auth is rejected (e.g. Invalid idTag), stay ENROLLED so the VCN
      // is not counted as active in telemetry or the live chart.
      if (result && result.ok === false) {
        this.currentSessionId = null;
        return { success: false, error: result.error ?? 'StartTransaction rejected' };
      }
    }

    // Initialize to 0 so broadcaster includes this VCN in fleet meter sum
    // immediately on session start — before the first MeterValues fires.
    this.lastMeterPowerKw = 0;
    this.setState(VcnState.ACTIVE, 'control session started');
    return { success: true, sessionId };
  }

  /** Cancel the pending enrollThenSession stop timer, if one is armed (F018). */
  clearSessionStopTimer() {
    if (this.sessionStopTimer) {
      clearTimeout(this.sessionStopTimer);
      this.sessionStopTimer = null;
    }
  }

  async stopSession() {
    this.clearSessionStopTimer();
    if (this.state !== VcnState.ACTIVE) {
      // Idempotent, not an error: every other internal caller already
      // guards on ACTIVE before calling (enrollThenSession's timer, unenroll)
      // or swallows this exact throw. The one caller that didn't was the
      // scenario-driven `control.session.stop` action dispatched by the
      // scheduler — a session's own session_duration_ms auto-stop commonly
      // finishes a VCN before a scenario's later blanket "stop all" sweep
      // reaches it, and that sweep throwing here was scored as a fatal
      // per-VCN failure, driving a fully healthy run's vcn_success_rate to 0%.
      return { success: true, alreadyStopped: true };
    }

    this.setState(VcnState.FINISHING, 'stopping session');

    const cleanup = () => {
      this.setState(VcnState.ENROLLED, 'session complete');
      this.currentSessionId = null;
      this.currentSetpointKw = 0;
      this.setpointAssigned = false;
      this.currentEnvelope = null;
      this.adapterLimitKw = null;
      this.currentPowerKw = 0;
      this.physicsUpdater = null;
      this.physicsReadyAtLogicalS = null;
      this._lastPhysicsLogicalS = null;
      this.lastMeterPowerKw = null;
      this.lastMeterEnergyKwh = null;
    };

    if (this.adapter) {
      // Fire OCPP handshake detached — full sequence (drain + StatusNotification +
      // StopTransaction) still runs but doesn't block the scheduler batch. Physics
      // continues computing in FINISHING state until cleanup() fires.
      this.adapter.sendStopTransaction(this)
        .then(cleanup)
        .catch((err) => {
          console.warn(`stopSession adapter error: ${err?.message ?? err}`);
          cleanup();
        });
    } else {
      cleanup();
    }

    return { success: true };
  }

  async goOffline() {
    this.setState(VcnState.OFFLINE, 'device went offline');
    return true;
  }

  async goOnline() {
    this.setState(VcnState.ENROLLED, 'device came online');
    return true;
  }

  async setSetpoint(params) {
    const setpointKw = params.setpoint_kw !== undefined ? params.setpoint_kw : 0;
    const sessionId = params.session_id || this.currentSessionId;

    this.currentSetpointKw = setpointKw;
    this.setpointAssigned = params.setpoint_kw !== undefined;
    
    if (this.telemetryWriter) {
      this.telemetryWriter.writeEvent(EventTypes.CONTROL_SETPOINT_RECEIVED, {
        vcn_id: this.id,
        setpoint_kw: setpointKw,
        session_id: sessionId
      }, { runId: this.runId, vcnId: this.id });
    }
    
    return { success: true, setpoint_kw: setpointKw, session_id: sessionId };
  }

  async setEnvelope(params) {
    const sessionId = params.session_id || this.currentSessionId;

    // A scenario's control.envelope duration_ms had no effect on its own — nothing
    // cleared currentEnvelope when it elapsed, so a scenario-set cap outlived its
    // intended window indefinitely. The adapter's own per-tick smart-charging
    // recompute (adapters/ocpp16j/profile_manager.ts applyEffectiveEnvelope)
    // normally overwrites this within one MeterValues interval anyway, which
    // masked the bug — until that per-tick recompute missed a cycle for a VCN,
    // at which point getEffectiveTarget() fell through to the stale envelope's
    // max_kw (never re-clamped against anything current) and reported it as the
    // VCN's live setpoint, spiking the fleet aggregate for one broadcast tick.
    // Scheduling an explicit `clear` a duration_ms later (see server/bridge.ts
    // and tools/vcn-bench.js, mirroring the existing session_duration_ms ->
    // control.session.stop pattern) closes that window.
    if (params.clear === true) {
      this.currentEnvelope = null;
      return { success: true, cleared: true, session_id: sessionId };
    }

    const minKw = params.min_kw !== undefined ? params.min_kw : 0;
    const maxKw = params.max_kw !== undefined ? params.max_kw : Infinity;

    // The adapter's own recompute of this VCN's real OCPP limit (params.natural)
    // and a scenario's demand-response cap used to write the same field, so
    // whichever wrote last won and got used as the TARGET by getEffectiveTarget
    // (not just a ceiling) — a fleet-wide cap could briefly replace every VCN's
    // real charge rate instead of clamping it. Routing the adapter's recompute to
    // its own field keeps the two independent: the scenario cap can only clamp.
    if (params.natural === true) {
      this.adapterLimitKw = maxKw;
    } else {
      this.currentEnvelope = { min_kw: minKw, max_kw: maxKw };
    }

    if (this.telemetryWriter) {
      this.telemetryWriter.writeEvent('control.envelope_received', {
        vcn_id: this.id,
        min_kw: minKw,
        max_kw: maxKw,
        session_id: sessionId
      }, { runId: this.runId, vcnId: this.id });
    }

    return { success: true, min_kw: minKw, max_kw: maxKw, session_id: sessionId };
  }

  setPhysicsUpdater(updater, readyAtLogicalS = null) {
    this.physicsUpdater = updater;
    this.physicsReadyAtLogicalS = updater ? readyAtLogicalS : null;
    this._lastPhysicsLogicalS = null;
  }

  getEffectiveTarget() {
    let targetKw = this.currentSetpointKw;

    // Once a setpoint has been explicitly assigned — including setpoint=0 from
    // a DR event — honor it directly (still subject to the envelope clamp
    // below). Otherwise the VCN's natural target is the adapter's own real
    // OCPP limit (adapterLimitKw) when one has been established; only when
    // there is no adapter-derived limit at all (e.g. the stub adapter) does a
    // scenario-only envelope's max stand in as "charge as fast as allowed".
    if (!this.setpointAssigned) {
      if (this.adapterLimitKw !== null) {
        targetKw = this.adapterLimitKw;
      } else if (this.currentEnvelope && (this.state === VcnState.ACTIVE || this.state === VcnState.FINISHING)) {
        targetKw = this.currentEnvelope.max_kw;
      }
    }

    // currentEnvelope is a CEILING, never a target substitute — it only clamps
    // whatever target was resolved above. A scenario's fleet-wide
    // demand-response cap used to be substituted in directly here, racing the
    // adapter's own recompute and briefly doubling fleet power.
    if (this.currentEnvelope) {
      targetKw = Math.max(this.currentEnvelope.min_kw, Math.min(this.currentEnvelope.max_kw, targetKw));
    }

    return targetKw;
  }

  updatePowerModel(logicalS, deltaS) {
    if (this.state !== VcnState.ACTIVE && this.state !== VcnState.FINISHING) {
      this.currentPowerKw = 0;
      return;
    }

    // Ignore ticks timestamped before our own physics simulator actually went
    // live — see physicsReadyAtLogicalS above for why this can happen.
    if (this.physicsUpdater && this.physicsReadyAtLogicalS != null && logicalS < this.physicsReadyAtLogicalS) {
      return;
    }

    const targetKw = this.getEffectiveTarget();
    const powerBeforeKw = this.currentPowerKw;

    // Once ready, advance by the time actually elapsed since OUR last tick
    // rather than blindly trusting the caller's grid-width deltaS — the first
    // tick after becoming ready may only cover a fraction of a grid step.
    const effectiveDeltaS = this.physicsUpdater && this._lastPhysicsLogicalS != null
      ? Math.max(0, logicalS - this._lastPhysicsLogicalS)
      : deltaS;

    if (this.physicsUpdater) {
      // Delegate to injected EvPhysicsSimulator (full 6-stage pipeline)
      this.currentPowerKw = this.physicsUpdater(logicalS, effectiveDeltaS, targetKw);
      this._lastPhysicsLogicalS = logicalS;
    } else {
      // Fallback: simple symmetric ramp (used by stub adapter or when no
      // EvPhysicsSimulator is available)
      const maxChange = this.rampRateKwPerSecond * deltaS;
      if (Math.abs(targetKw - this.currentPowerKw) <= maxChange) {
        this.currentPowerKw = targetKw;
      } else if (targetKw > this.currentPowerKw) {
        this.currentPowerKw += maxChange;
      } else {
        this.currentPowerKw -= maxChange;
      }
    }

    // Trapezoidal integration: average the power at both ends of the step rather
    // than assuming the new value held for the whole step. During a ramp the
    // rectangle rule is biased by half a step of ramp every tick, and a ramp is
    // exactly where this integral has to be right. Two extra ops per VCN-tick.
    if (effectiveDeltaS > 0) {
      this.cumulativeEnergyWh += ((powerBeforeKw + this.currentPowerKw) / 2) * effectiveDeltaS / 3.6;
    }

    this.lastUpdateLogicalS = logicalS;
  }

  getPowerOutput() {
    const output = {
      power_kw: this.currentPowerKw,
      target_kw: this.getEffectiveTarget(),
      setpoint_kw: this.currentSetpointKw,
      vcn_state: this.state
    };
    
    if (this.currentEnvelope) {
      output.envelope = { ...this.currentEnvelope };
    }
    
    return output;
  }

  async connect() {
    return this.enroll();
  }

  async startCharging(transactionId = null, sessionConfig = {}) {
    return this.startSession(transactionId, sessionConfig);
  }

  async stopCharging() {
    return this.stopSession();
  }

  async disconnect() {
    return this.unenroll();
  }

  getState() {
    return this.state;
  }

  getStateHistory() {
    return this.stateHistory;
  }
}

export function createVcnCohort(count, seed = undefined, cohortConfig = {}) {
  const vcns = [];

  for (let i = 0; i < count; i++) {
    const id = generateVcnId(i, seed);
    const vcn = new VCN(id, { ...cohortConfig, index: i, seed: seed });
    vcns.push(vcn);
  }

  return vcns;
}
