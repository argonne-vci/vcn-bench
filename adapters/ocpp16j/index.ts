// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * OCPP 1.6J Adapter — Thin Orchestrator
 *
 * Wires four focused modules into the complete OCPP 1.6J adapter:
 *   - OcppMessaging    — WebSocket lifecycle, CALL framing, heartbeat
 *   - PhysicsIntegration — MeterValues loop, physics simulators, energy
 *   - ProfileManager   — Smart charging profile storage and envelope computation
 *   - SessionManager   — Session lifecycle, SCP waiters, energy targets
 *
 * This orchestrator owns only three concerns:
 *   1. Boot sequence (sendBootNotification)
 *   2. Session coordination (_handleSessionStart, _handleSessionStop)
 *   3. Action dispatch (handleAction, _handleInboundCall)
 *
 * Replaces the 1964-line monolith (index.js) — FOUND-01 complete.
 */

import { randomUUID } from 'crypto';
import { CanonicalActions } from '../../scenario/actions.js';
import { EvPhysicsSimulator } from './ev_physics_simulator.js';
import type { EvModelParams } from './ev_physics_simulator.js';
import { EventTypes } from '../../core/contracts/telemetry_events.js';
import { ProfileManager } from './profile_manager.js';
import { SessionManager } from './session_manager.js';
import { OcppMessaging, AUTH_MODES } from './ocpp_messaging.js';
import type { AuthMode } from './ocpp_messaging.js';
import {
  loadCredentialStore,
  resolveCredentialsPath,
  preflightPartnerCsmsCredentials,
  assertSecureTransport,
} from './partner_csms_credentials.js';
import { PhysicsIntegration, physicsSeedFor } from './physics_integration.js';
import type { MeterValuesOptions } from './physics_integration.js';
// F050: was a local copy; core/utils/time.js already exported this.
import { isoNow } from "../../core/utils/time.js";

// ─── Utility Helpers ──────────────────────────────────────────────────────────


// ─── Public Types ──────────────────────────────────────────────────────────────

export interface AdapterOptions {
  csms_url?: string;
  csmsUrl?: string;
  subprotocol?: string;
  concurrency?: number;

  charge_point_vendor?: string;
  chargePointVendor?: string;
  charge_point_model?: string;
  chargePointModel?: string;
  firmware_version?: string;
  firmwareVersion?: string;
  id_tag?: string;
  idTag?: string;
  meter_start_wh?: number;
  meterStart?: number;
  connector_id?: number;
  connectorId?: number;

  charge_box_identity?: string;
  chargeBoxIdentity?: string;
  cbid_prefix?: string;
  cbidPrefix?: string;
  /** Per-VCN charge box identity overrides, keyed `vcn_<index>`. Sparse. */
  cbid_overrides?: Record<string, string>;
  cbidOverrides?: Record<string, string>;

  smart_charging_connector_id?: number;
  smartChargingConnectorId?: number;
  apply_smart_charging?: boolean;
  applySmartCharging?: boolean;

  voltage_v?: number;
  voltageV?: number;
  phases?: number;

  heartbeat_interval_s?: number;
  heartbeatIntervalS?: number;

  reason_on_stop?: string;
  reasonOnStop?: string;

  meter_values_interval_s?: number;
  meterValuesIntervalS?: number;
  meter_value_wh_increment?: number;
  meterValueWhIncrement?: number;

  call_timeout_ms?: number;
  callTimeoutMs?: number;
  connect_timeout_ms?: number;
  connectTimeoutMs?: number;

  retry_max_attempts?: number;
  retryMaxAttempts?: number;
  retry_backoff_ms?: number;
  retryBackoffMs?: number;
  retryable_actions?: string[];
  retryableActions?: string[];
  per_vcn_id_tag?: boolean;
  perVcnIdTag?: boolean;
  skip_scp_wait?: boolean;
  skipScpWait?: boolean;
  /** PRNG seed from the run — used to seed VoltageProcess for correlated OU noise. */
  run_seed?: number;
  runSeed?: number;

  /**
   * Authentication presented on the WebSocket upgrade: `'none'` (default,
   * today's behavior) or `'basic'` (HTTP Basic auth in an `Authorization`
   * header — D-02/D-03). Any other value throws at construction.
   *
   * This is a non-secret opt-in flag, safe in a tracked scenario YAML. The
   * secret itself comes from the credential store, never from the scenario.
   */
  auth?: AuthMode;
  /**
   * Charge box identity → secret. Injected by the caller (tests, and the
   * bridge once the store loader exists). Read ONCE here and handed to
   * OcppMessaging; never re-read per connection.
   */
  credentials?: Readonly<Record<string, string>>;
}

export interface VcnLike {
  id: string;
  config?: {
    index?: number;
    max_power_kw?: number;
  };
  currentSessionId?: string | number;
  getEffectiveTarget?: () => number;
  setEnvelope?: (params: unknown) => void | Promise<void>;
  executeAction?: (action: string, params: unknown) => void | Promise<void>;
  updatePowerModel?: (logicalS: number, deltaS: number) => void;
  getPhysicsLimitedPower?: () => number;
  currentPowerKw?: number;
}

export interface TelemetryWriter {
  writeEvent(type: string, payload: unknown, meta: unknown): unknown;
  writePowerOutput(vcnId: string, powerOutput: { power_kw: number; target_kw: number; setpoint_kw: number; vcn_state: string; envelope?: object }, options?: Record<string, unknown>): unknown;
  writeSessionEnergyAccumulator(vcnId: string, deliveredKwh: number, meteredKwh: number, sessionDurationS: number, requestedKwh: number): unknown;
  writeMeterSample(vcnId: string, powerKw: number, energyKwh: number, setpointKw: number): unknown;
  writeDispatchCommandSent(vcnId: string, commandId: string, commandType: string, targetKw: number, isCurtailment: boolean | null): unknown;
  onMessage: ((event: unknown) => void) | null;
}

export interface Clock {
  logicalNow(): number;
  speed: number;
}

// ─── Ocpp16jAdapter ───────────────────────────────────────────────────────────

export class Ocpp16jAdapter {
  readonly name = 'ocpp16j';

  private telemetryWriter: TelemetryWriter | null = null;
  private runId: string | null = null;
  private clock: Clock | null = null;

  // Config fields retained for orchestration logic
  private readonly csmsUrl: string | null;
  private readonly chargePointVendor: string;
  private readonly chargePointModel: string;
  private readonly firmwareVersion: string;
  private idTag: string;  // F095: NOT readonly — configure() reassigns it.
  private meterStart: number;  // F095: NOT readonly — configure() reassigns it.
  private readonly connectorId: number;
  private readonly chargeBoxIdentity: string | null;
  private readonly cbidPrefix: string | null;
  private readonly cbidOverrides: Record<string, string> | null;
  private readonly auth: AuthMode;
  private readonly credentials: Readonly<Record<string, string>> | null;
  private readonly smartChargingConnectorId: number;
  private readonly applySmartCharging: boolean;
  private readonly voltageV: number;
  private readonly phases: number;
  private heartbeatIntervalSeconds: number;
  private reasonOnStop: string;  // F095: NOT readonly — configure() reassigns it.
  private meterValuesIntervalSeconds: number;
  private meterValueWhIncrement: number;
  private readonly callTimeoutMs: number;
  private readonly connectTimeoutMs: number;
  private readonly retryMaxAttempts: number;
  private readonly retryBackoffMs: number;
  private readonly retryableActions: string[];
  private readonly perVcnIdTag: boolean;
  private readonly skipScpWait: boolean;
  private readonly concurrency: number;
  private readonly runSeed: number;
  private activeHandshakes = 0;
  private readonly handshakeQueue: Array<() => void> = [];

  // ─── Four Modules ──────────────────────────────────────────────────────────
  private readonly ocppMessaging: OcppMessaging;
  private readonly physicsIntegration: PhysicsIntegration;
  private readonly profileManager: ProfileManager;
  private readonly sessionManager: SessionManager;

  // Registry of real VCN objects keyed by vcnId — populated in _handleSessionStart
  // so the inbound CALL handler can read currentPowerKw from the live VCN object
  // rather than a stub { id, config: {} } constructed in the ocppMessaging callback.
  private readonly vcnRegistry = new Map<string, VcnLike>();

  // Callback fired when a CSMS-initiated command is registered — lets bridge.ts
  // add the command to pendingCommands so onPowerSample can emit power_confirmed.
  private onCommandRegistered: ((commandId: string, vcnId: string, targetKw: number, powerAtDispatch: number, sentLogicalSec: number, isCurtailment: boolean) => void) | null = null;

  constructor(options: AdapterOptions = {}) {
    this.csmsUrl = options.csms_url ?? options.csmsUrl ?? null;
    this.chargePointVendor = options.charge_point_vendor ?? options.chargePointVendor ?? 'VCN-BENCH';
    this.chargePointModel = options.charge_point_model ?? options.chargePointModel ?? 'VCN-Sim';
    this.firmwareVersion = options.firmware_version ?? options.firmwareVersion ?? '1.0.0';
    this.idTag = options.id_tag ?? options.idTag ?? 'VCN-BENCH_TAG_001';
    this.meterStart = options.meter_start_wh ?? options.meterStart ?? 0;
    this.connectorId = options.connector_id ?? options.connectorId ?? 1;
    this.chargeBoxIdentity = options.charge_box_identity ?? options.chargeBoxIdentity ?? null;
    this.cbidPrefix = options.cbid_prefix ?? options.cbidPrefix ?? null;
    this.cbidOverrides = options.cbid_overrides ?? options.cbidOverrides ?? null;
    this.smartChargingConnectorId = options.smart_charging_connector_id ?? options.smartChargingConnectorId ?? 0;
    this.applySmartCharging = options.apply_smart_charging ?? options.applySmartCharging ?? true;
    this.voltageV = options.voltage_v ?? options.voltageV ?? 240; // CLI direct-use fallback (NA L2 split-phase). Scenario path always supplies voltage_v via bridge, which rejects anything outside VALID_NOMINAL_VOLTAGES {120,208,240,277,480}
    this.phases = options.phases ?? 1;
    this.heartbeatIntervalSeconds = options.heartbeat_interval_s ?? options.heartbeatIntervalS ?? 0;
    this.reasonOnStop = options.reason_on_stop ?? options.reasonOnStop ?? 'Local';
    this.meterValuesIntervalSeconds = options.meter_values_interval_s ?? options.meterValuesIntervalS ?? 10;
    this.meterValueWhIncrement = options.meter_value_wh_increment ?? options.meterValueWhIncrement ?? 250;
    this.callTimeoutMs = options.call_timeout_ms ?? options.callTimeoutMs ?? 30000;
    this.connectTimeoutMs = options.connect_timeout_ms ?? options.connectTimeoutMs ?? 10000;
    this.retryMaxAttempts = options.retry_max_attempts ?? options.retryMaxAttempts ?? 1;
    this.retryBackoffMs = options.retry_backoff_ms ?? options.retryBackoffMs ?? 200;
    this.retryableActions = options.retryable_actions ?? options.retryableActions ?? [
      'StartTransaction', 'MeterValues', 'StopTransaction',
    ];
    this.perVcnIdTag = options.per_vcn_id_tag ?? options.perVcnIdTag ?? false;
    this.skipScpWait = options.skip_scp_wait ?? options.skipScpWait ?? false;
    this.concurrency = options.concurrency ?? 1;
    this.runSeed = options.run_seed ?? options.runSeed ?? 0;

    // Fail closed on an unknown mode. Silently degrading to unauthenticated
    // would send a credential-free upgrade to whatever endpoint the scenario
    // names — the wrong failure for a typo in a YAML file.
    this.auth = options.auth ?? 'none';
    if (!AUTH_MODES.includes(this.auth)) {
      throw new Error(
        `Unknown adapter option auth: "${String(this.auth)}". Expected one of: ${AUTH_MODES.join(', ')}.`,
      );
    }
    // Loaded ONCE, here, and held for the run — never re-read per connection
    // (43-RESEARCH.md Pitfall 3). A caller-injected map wins, so tests and the
    // bridge can supply one without a real file existing anywhere. The store is
    // only touched when auth is actually on: a `none` run must not fail because
    // a gitignored file is absent, which is its normal state.
    this.credentials =
      options.credentials ??
      (this.auth === 'basic' ? loadCredentialStore(resolveCredentialsPath()) : null);

    // ── OcppMessaging: WebSocket lifecycle, CALL framing, heartbeat ──────────
    this.ocppMessaging = new OcppMessaging({
      csmsUrl: this.csmsUrl,
      subprotocol: options.subprotocol ?? 'ocpp1.6',
      callTimeoutMs: this.callTimeoutMs,
      connectTimeoutMs: this.connectTimeoutMs,
      heartbeatIntervalSeconds: this.heartbeatIntervalSeconds,
      chargeBoxIdentity: this.chargeBoxIdentity,
      cbidPrefix: this.cbidPrefix,
      cbidOverrides: this.cbidOverrides,
      auth: this.auth,
      credentials: this.credentials,
      voltageV: this.voltageV,
      phases: this.phases,
      connectorId: this.connectorId,
      chargePointVendor: this.chargePointVendor,
      chargePointModel: this.chargePointModel,
      firmwareVersion: this.firmwareVersion,
      // A CSMS-side disconnect never routed through PROGRAM_UNENROLL's full
      // `_cleanupConnection` still needs its MeterValues loop stopped —
      // physics_integration keeps re-arming it every tick regardless of send
      // failures, otherwise logging "No open WebSocket" forever.
      onConnectionClosed: (vcnId) => this.physicsIntegration.stopMeterValues(vcnId),
    });

    // Register inbound CALL dispatch
    this.ocppMessaging.setInboundHandler((vcnId, uniqueId, action, payload) => {
      const vcn = this.vcnRegistry.get(vcnId) ?? { id: vcnId, config: {} };
      this._handleInboundCall(vcn, uniqueId, action, payload as Record<string, unknown>);
    });

    // ── SessionManager: session state, SCP waiters, energy targets ───────────
    this.sessionManager = new SessionManager();

    // ── PhysicsIntegration: MeterValues loop, simulators, energy ─────────────
    this.physicsIntegration = new PhysicsIntegration({
      meterValuesIntervalSeconds: this.meterValuesIntervalSeconds,
      meterValueWhIncrement: this.meterValueWhIncrement,
      voltageV: this.voltageV,
      connectorId: this.connectorId,
      runSeed: this.runSeed,
    });

    // Wire PhysicsIntegration collaborators
    this.physicsIntegration.setSender(async (vcn, action, payload) => {
      await this.ocppMessaging.sendCallImmediate(vcn, action, payload);
    });
    this.physicsIntegration.setTransactionIdGetter((vcnId) =>
      this.sessionManager.getTransactionId(vcnId)
    );
    this.physicsIntegration.setEnvelopeApplier((vcn) =>
      this._applyEffectiveEnvelope(vcn as VcnLike)
    );
    this.physicsIntegration.setEnergyTargetAccessors(
      (vcnId) => this.sessionManager.getEnergyTargetResolver(vcnId),
      (vcnId) => this.sessionManager.getTargetEnergyKwh(vcnId),
      (vcnId) => this.sessionManager.deleteEnergyTargetResolver(vcnId)
    );
    this.physicsIntegration.setOnMeterSample((vcnId, powerKw, energyKwh, setpointKw) => {
      // Write telemetry event for post-run chart
      if (this.telemetryWriter) {
        this.telemetryWriter.writeMeterSample(vcnId, powerKw, energyKwh, setpointKw);
      }
    });

    // ── ProfileManager: smart charging profiles, envelope computation ─────────
    this.profileManager = new ProfileManager({
      voltageV: this.voltageV,
      phases: this.phases,
      applySmartCharging: this.applySmartCharging,
      controlEnvelopeAction: CanonicalActions.CONTROL_ENVELOPE,
      getNow: () => this._logicalNow(),
    });
  }

  // ─── Public Interface ────────────────────────────────────────────────────

  setTelemetryWriter(writer: TelemetryWriter): void {
    this.telemetryWriter = writer;
    this.ocppMessaging.setTelemetryWriter(writer);
    this.profileManager.setTelemetryWriter(writer);
  }

  setOnCommandRegistered(cb: ((commandId: string, vcnId: string, targetKw: number, powerAtDispatch: number, sentLogicalSec: number, isCurtailment: boolean) => void) | null): void {
    this.onCommandRegistered = cb;
  }

  setRunId(runId: string | null): void {
    this.runId = runId;
    this.ocppMessaging.setRunId(runId);
    this.profileManager.setRunId(runId);
  }

  setClock(clock: Clock): void {
    this.clock = clock;
  }

  /** Resolve idTag for a VCN — per-VCN ID when perVcnIdTag is enabled, else shared idTag */
  private _getIdTag(vcn: VcnLike): string {
    return this.perVcnIdTag ? vcn.id : this.idTag;
  }

  configure(config: Partial<{
    idTag: string; id_tag: string;
    meter_start_wh: number; meter_start: number;
    meter_values_interval_s: number; meterValuesIntervalS: number;
    meter_value_wh_increment: number; meterValueWhIncrement: number;
    reason_on_stop: string; reasonOnStop: string;
  }>): void {
    if (!config) return;

    const idTag = config.idTag ?? config.id_tag;
    if (idTag) this.idTag = idTag;

    const ms = config.meter_start_wh !== undefined
      ? config.meter_start_wh
      : config.meter_start;
    if (ms !== undefined) this.meterStart = ms;

    const mvi = config.meter_values_interval_s ?? config.meterValuesIntervalS;
    if (mvi !== undefined) {
      this.meterValuesIntervalSeconds = mvi;
      this.physicsIntegration.setMeterValuesInterval(mvi);
    }

    const mvInc = config.meter_value_wh_increment ?? config.meterValueWhIncrement;
    if (mvInc !== undefined) {
      this.meterValueWhIncrement = mvInc;
      this.physicsIntegration.setMeterValueWhIncrement(mvInc);
    }

    const reason = config.reason_on_stop ?? config.reasonOnStop;
    if (reason !== undefined) this.reasonOnStop = reason;
  }

  shouldDeferStop(vcnId: string): boolean {
    return this.sessionManager.hasEnergyTargetResolver(vcnId);
  }

  getStats(): { adapterName: string; connectedVcns: number; activeTransactions: number } {
    return {
      adapterName: this.name,
      connectedVcns: this.ocppMessaging.connectionCount,
      activeTransactions: this.ocppMessaging.connectionCount,
    };
  }

  // ─── Clock Helpers ────────────────────────────────────────────────────────

  private _logicalNow(): number {
    return this.clock ? this.clock.logicalNow() : Date.now();
  }

  // ─── Connection + Call Delegation ─────────────────────────────────────────

  private async _ensureConnection(vcn: VcnLike): Promise<void> {
    return this.ocppMessaging.ensureConnection(vcn);
  }

  private async _sendCall(vcn: VcnLike, action: string, payload: object): Promise<object> {
    return this.ocppMessaging.sendCall(vcn, action, payload);
  }

  private async _sendCallWithRetry(vcn: VcnLike, action: string, payload: object): Promise<object> {
    return this.ocppMessaging.sendCallWithRetry(
      vcn, action, payload,
      this.retryMaxAttempts,
      this.retryableActions,
      this.retryBackoffMs
    );
  }

  private _startHeartbeat(vcn: VcnLike): void {
    this.ocppMessaging.startHeartbeat(vcn);
  }

  /**
   * CBID-06: resolve the identity every VCN in a cohort will present, for the
   * run artifact.
   *
   * `resolved_scenario.json` previously recorded `vcn_cohort.count` and the seed
   * but no identities, so nothing in the evidence said which names actually
   * connected — they were only re-derivable by replaying generateVcnId and the
   * precedence chain by hand. That matters most in exactly the case this feature
   * exists for: a CSMS that pre-registers stations, where "which ID did it use"
   * is the first question when a connection is refused.
   */
  getChargeBoxIdentities(
    vcns: VcnLike[],
  ): Array<{ index: number; vcn_id: string; charge_box_identity: string }> {
    return vcns.map((vcn) => ({
      index: vcn.config?.index ?? 0,
      vcn_id: vcn.id,
      charge_box_identity: this.ocppMessaging.getChargeBoxIdentity(vcn),
    }));
  }

  private _getChargeBoxIdentity(vcn: VcnLike): string {
    return this.ocppMessaging.getChargeBoxIdentity(vcn);
  }

  // ─── Auth Preflight (D-04) ────────────────────────────────────────────────

  /**
   * Abort the run BEFORE the first WebSocket when an `auth: basic` cohort is
   * not fully credentialed, or when the endpoint would carry the credential in
   * the clear.
   *
   * D-04 — proposed by a Chief of Staff agent, ratified by the human operator
   * on 2026-09-23 — rejects the alternative of connecting an uncredentialed VCN
   * and recording the partner's rejection as a partial result. That would mean
   * deliberately sending requests a partner's production system must refuse.
   * `validateSiteLimitSchedule` (`server/bridge.ts`) already sets this
   * precedent: fail the run before a single request is sent.
   *
   * This is the COHORT-WIDE check, and it is the one that gives an operator
   * every missing identity in a single round trip. It is a no-op unless
   * `auth === 'basic'` — the credential path stays entirely dormant for every
   * existing scenario that doesn't use basic auth, which has no credential
   * store on disk.
   *
   * Identities come from `OcppMessaging.getChargeBoxIdentity` — the ONE
   * resolver — never from `vcn.id` and never from a second copy of the
   * precedence chain. A second implementation would diverge on the
   * `cbid_prefix` and `cbid_overrides` branches, and the preflight would then
   * vouch for a different identity than the one presented (T-43-INTEG-02).
   *
   * Transport is asserted BEFORE coverage: if the endpoint is unsafe, the
   * credential must not travel there regardless of how complete the store is.
   *
   * @throws before any socket is opened. The message names identities only.
   */
  preflightAuth(vcns: VcnLike[]): void {
    if (this.auth !== 'basic') return;
    if (this.csmsUrl) assertSecureTransport(this.csmsUrl);

    const identities = vcns.map((vcn) => this._getChargeBoxIdentity(vcn));
    preflightPartnerCsmsCredentials(identities, this.credentials);
  }

  /**
   * The same guard for a single VCN, run on the boot path.
   *
   * `preflightAuth` above is cohort-wide and gives the better operator message,
   * but the adapter's boot API is per-VCN (`sendBootNotification(vcn)`) and a
   * caller is free not to call it. This per-VCN guard is what actually
   * GUARANTEES the security property in T-43-V5-01 — no uncredentialed or
   * plaintext upgrade ever reaches a partner — because it cannot be bypassed:
   * every path to `ensureConnection` / `_openConnection` runs through
   * `sendBootNotification` first.
   *
   * Defence in depth, not redundancy: the cohort call is about ergonomics (fix
   * a 50-station credential file once), this one is about the invariant.
   */
  private _preflightAuthForVcn(vcn: VcnLike): void {
    if (this.auth !== 'basic') return;
    if (this.csmsUrl) assertSecureTransport(this.csmsUrl);
    preflightPartnerCsmsCredentials([this._getChargeBoxIdentity(vcn)], this.credentials);
  }

  // ─── MeterValues Delegation ───────────────────────────────────────────────

  private _startMeterValues(vcn: VcnLike, options: MeterValuesOptions = {}): void {
    this.physicsIntegration.startMeterValues(vcn, options);
  }

  private _stopMeterValues(vcn: VcnLike): void {
    this.physicsIntegration.stopMeterValues(vcn.id);
  }

  // ─── Profile Delegation ───────────────────────────────────────────────────

  private _storeProfile(vcnId: string, csChargingProfile: object): void {
    this.profileManager.storeProfile(vcnId, csChargingProfile as Parameters<typeof this.profileManager.storeProfile>[1]);
  }

  private _removeProfile(vcnId: string, filters: object = {}): number {
    return this.profileManager.removeProfile(vcnId, filters as Parameters<typeof this.profileManager.removeProfile>[1]);
  }

  /** @param atOffsetS Seconds ahead of now (F020). 0 = the live limit. */
  private _computeEffectiveLimitKw(vcnId: string, atOffsetS = 0): number | null {
    return this.profileManager.computeEffectiveLimitKw(vcnId, atOffsetS);
  }

  private _applyEffectiveEnvelope(vcn: VcnLike): void {
    if (!this.applySmartCharging) return;
    this.profileManager.applyEffectiveEnvelope(vcn.id, vcn as Parameters<typeof this.profileManager.applyEffectiveEnvelope>[1]);

    // Immediately advance physics simulator so it sees the new target now
    const maxKw = this.profileManager.computeEffectiveLimitKw(vcn.id)
      ?? vcn.config?.max_power_kw
      ?? (this.voltageV * 32 / 1000);
    const sim = this.physicsIntegration.getPhysicsSimulator(vcn.id);
    if (sim) {
      const logicalS = this._logicalNow() / 1000;
      const rawTargetKw = typeof vcn.getEffectiveTarget === 'function' ? vcn.getEffectiveTarget() : maxKw;
      sim.update(logicalS, 0, rawTargetKw);
    }
  }

  private _scheduleNextPeriodTransition(vcn: VcnLike): void {
    this.profileManager.scheduleNextPeriodTransition(
      vcn.id,
      vcn as Parameters<typeof this.profileManager.scheduleNextPeriodTransition>[1],
      (v) => {
        this._applyEffectiveEnvelope(v as VcnLike);
        this._scheduleNextPeriodTransition(v as VcnLike);
      }
    );
  }

  private _clearProfileState(vcnId: string): void {
    this.profileManager.clearAll(vcnId);
  }

  // ─── Cleanup ──────────────────────────────────────────────────────────────

  private _cleanupConnection(vcn: VcnLike): void {
    this.vcnRegistry.delete(vcn.id);
    this.physicsIntegration.cleanup(vcn.id);
    this.ocppMessaging.cleanup(vcn.id);
    this.profileManager.clearAll(vcn.id);
    this.sessionManager.cleanup(vcn.id);
  }

  async cleanup(): Promise<void> {
    this.ocppMessaging.cleanupAll();
  }

  // ─── Handshake Semaphore ─────────────────────────────────────────────────

  private _acquireHandshakeSlot(): Promise<void> {
    if (this.concurrency <= 1 || this.activeHandshakes < this.concurrency) {
      this.activeHandshakes++;
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      this.handshakeQueue.push(resolve);
    });
  }

  private _releaseHandshakeSlot(): void {
    const next = this.handshakeQueue.shift();
    if (next) {
      next();
    } else {
      this.activeHandshakes--;
    }
  }

  // ─── Boot Sequence ────────────────────────────────────────────────────────

  /**
   * BootNotification → StatusNotification(Available) → start heartbeat.
   * Called on program.enroll / connect.
   * Respects the concurrency semaphore so at most N handshakes proceed simultaneously.
   */
  async sendBootNotification(vcn: VcnLike): Promise<object> {
    // D-04: before the handshake slot, before `_ensureConnection`, before any
    // socket. An uncredentialed VCN is never connected and its refusal never
    // recorded as a partial result. Pinned (VOLT-01/VOLT-02) to REJECT, not
    // resolve {ok:false} — a credential/transport fail-closed check must stay
    // a hard stop, not something a caller could accidentally treat as a normal
    // per-VCN rejection. Do not wrap this call in try/catch.
    this._preflightAuthForVcn(vcn);

    await this._acquireHandshakeSlot();
    try {
      return await this._doBootNotification(vcn);
    } finally {
      this._releaseHandshakeSlot();
    }
  }

  private async _doBootNotification(vcn: VcnLike): Promise<object> {
    // Connection establishment (auth/transport/network) is NOT caught here —
    // it must keep rejecting so a hard connection failure (e.g. a live 401 on
    // the WS upgrade) stays a hard stop, matching sendBootNotification's own
    // preflight contract above.
    await this._ensureConnection(vcn);

    let bootRes: { status?: string; interval?: number };
    try {
      bootRes = await this._sendCall(vcn, 'BootNotification', {
        chargePointVendor: this.chargePointVendor,
        chargePointModel: this.chargePointModel,
        chargePointSerialNumber: this._getChargeBoxIdentity(vcn),
        firmwareVersion: this.firmwareVersion,
      }) as { status?: string; interval?: number };

      await this._sendCall(vcn, 'StatusNotification', {
        connectorId: this.connectorId,
        errorCode: 'NoError',
        status: 'Available',
        timestamp: isoNow(),
      });
    } catch (err) {
      // A CALLERROR from the CSMS itself (e.g. "Unknown charge box") during the
      // boot handshake used to propagate as an uncaught rejection all the way up
      // through VCN.enroll() — the scheduler (vcn_runtime/scheduler.js) swallowed
      // it into its own results array, but vcn.state never moved off ENROLLED, so
      // there was no signal anywhere that this VCN could never join the fleet.
      // Report it as a normal failure instead, matching the Authorize/
      // StartTransaction rejection pattern used elsewhere in this adapter.
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }

    if (bootRes?.interval) {
      this.heartbeatIntervalSeconds = bootRes.interval;
      this.ocppMessaging.setHeartbeatInterval(bootRes.interval);
    }
    this._startHeartbeat(vcn);

    return { ok: true, bootResult: bootRes };
  }

  // ─── Session Lifecycle ────────────────────────────────────────────────────

  /**
   * StatusNotification(Preparing) → Authorize → StartTransaction →
   * SCP waiter → StatusNotification(Charging) → start MeterValues.
   */
  private async _handleSessionStart(vcn: VcnLike, params: Record<string, unknown> = {}): Promise<object> {
    this.vcnRegistry.set(vcn.id, vcn);
    if (this.sessionManager.isActive(vcn.id)) {
      return { ok: true, alreadyActive: true };
    }

    await this._ensureConnection(vcn);

    await this._sendCall(vcn, 'StatusNotification', {
      connectorId: this.connectorId,
      errorCode: 'NoError',
      status: 'Preparing',
      timestamp: isoNow(),
    });

    const vcnIdTag = this._getIdTag(vcn);
    const authRes = await this._sendCall(vcn, 'Authorize', { idTag: vcnIdTag }) as {
      idTagInfo?: { status?: string };
    };
    const authorizeStatus = authRes?.idTagInfo?.status;
    this.sessionManager.setLastAuthorizeStatus(vcn.id, authorizeStatus ?? '');
    if (authorizeStatus !== 'Accepted') {
      return { ok: false, error: `Authorize rejected: ${authorizeStatus}` };
    }

    const stRes = await this._sendCallWithRetry(vcn, 'StartTransaction', {
      connectorId: this.connectorId,
      idTag: vcnIdTag,
      meterStart: this.meterStart,
      timestamp: isoNow(),
    }) as { transactionId?: number };
    const transactionId = stRes?.transactionId;
    if (transactionId !== undefined) {
      this.sessionManager.startSession(vcn.id, transactionId);
      this.profileManager.setTransactionStartTime(vcn.id, this._logicalNow());
    }

    // Wait for CSMS to send SetChargingProfile (FOUND-05 fix: waiter set BEFORE response)
    // Skip when the CSMS is known not to send SCP automatically
    if (!this.skipScpWait) {
      await new Promise<void>((resolve) => {
        const timeoutMs = Math.min(this.callTimeoutMs, 5000);
        const timer = setTimeout(() => {
          this.sessionManager.deleteScpWaiter(vcn.id);
          resolve();
        }, timeoutMs);
        this.sessionManager.setScpWaiter(vcn.id, { resolve: () => resolve(), timer });
      });
    }

    // Create physics simulator — always use EvPhysicsSimulator for all physics.
    // When ev_model_params is provided (ev_charge_profile generator), use those.
    // Otherwise use defaults that give reasonable behavior.
    const evModelParams = (params.ev_model_params as EvModelParams | undefined) ?? {
      // Fallback is 50 kW/s at the 240 V NA L2 default (50000/240 ≈ 208 A/s).
      // Unreachable in practice — server/bridge.ts rejects voltageV === 0.
      ramp_rate_up_a_per_s: this.voltageV > 0 ? (50 * 1000 / this.voltageV) : 208,
      ramp_rate_down_a_per_s: this.voltageV > 0 ? (50 * 1000 / this.voltageV) : 208,
      response_latency_s: 0,
      resolution: {
        dead_band_a: { up: 0, down: 0 },
        quantization_step_a: 0,
        noise_std_a: 0,
      },
    };
    // Per-VCN seed, not the constructor's 42 default — see F016.
    const sim = new EvPhysicsSimulator(
      evModelParams,
      this.voltageV,
      physicsSeedFor(this.runSeed, vcn.id),
    );
    this.physicsIntegration.setPhysicsSimulator(vcn.id, sim);

    // Inject simulator into VCN so the scheduler's 50ms loop uses the same
    // physics model as MeterValues — single source of truth for power output.
    if (typeof (vcn as any).setPhysicsUpdater === 'function') {
      // Pass the logical time this VCN's physics actually went live. The
      // scheduler's event-boundary catch-up loop (vcn_runtime/scheduler.js)
      // ticks every VCN across one shared real-time gap after a batch of
      // concurrent session-start handlers resolves; when CSMS round-trip time
      // differs across VCNs in that batch, this stops a fast VCN from being
      // backdated with ramp samples timestamped before it actually connected.
      (vcn as any).setPhysicsUpdater(
        (logicalS: number, deltaS: number, targetKw: number) => {
          sim.update(logicalS, deltaS, targetKw);
          return sim.getCurrentPowerKw();
        },
        this._logicalNow() / 1000
      );
    }

    // Emit ev_model_config so post-hoc replay and debugging can reconstruct
    // exact per-VCN physics without DB access.
    if (this.telemetryWriter) {
      const res = evModelParams.resolution || {};
      const db = (res as any).dead_band_a || {};
      this.telemetryWriter.writeEvent(
        EventTypes.SESSION_EV_MODEL_CONFIG,
        {
          model_name: (params.ev_model_params as any)?.model_name ?? null,
          // Report the voltage the simulator ACTUALLY used, not the site nominal.
          // These three carried the same F015 bug as the simulator: on a
          // generator scenario with an L2-208-32 EVSE under a 240 V site they
          // published ramp rates ~15% high, so post-hoc debugging from this
          // event disagreed with the physics that ran.
          ramp_rate_up_kw_per_s: evModelParams.ramp_rate_up_a_per_s * sim.voltageV / 1000,
          ramp_rate_down_kw_per_s: evModelParams.ramp_rate_down_a_per_s * sim.voltageV / 1000,
          response_latency_s: evModelParams.response_latency_s,
          dead_band_a: { up: db.up ?? 0.5, down: db.down ?? 0.5 },
          quantization_step_a: (res as any).quantization_step_a ?? 0,
          noise_std_a: (res as any).noise_std_a ?? 0,
          voltage_v: sim.voltageV,
        },
        { vcnId: vcn.id }
      );
    }

    this._applyEffectiveEnvelope(vcn);
    this._scheduleNextPeriodTransition(vcn);

    try {
      await this._sendCall(vcn, 'StatusNotification', {
        connectorId: this.connectorId,
        errorCode: 'NoError',
        status: 'Charging',
        timestamp: isoNow(),
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, error: `StatusNotification (Charging) failed: ${msg}` };
    }

    // Emit initial power_output so the physics telemetry stream starts at the same
    // time as MeterValues (both begin at StatusNotification(Charging) per VCN).
    if (this.telemetryWriter) {
      const powerKw = vcn.currentPowerKw ?? 0;
      const targetKw = typeof vcn.getEffectiveTarget === 'function' ? vcn.getEffectiveTarget() : 0;
      this.telemetryWriter.writePowerOutput(vcn.id, {
        power_kw: powerKw,
        target_kw: targetKw,
        setpoint_kw: (vcn as any).currentSetpointKw ?? 0,
        vcn_state: (vcn as any).state ?? 'active',
      }, { runId: this.runId });
    }

    this._startMeterValues(vcn, params);
    return { ok: true, transactionId };
  }

  /**
   * StatusNotification(SuspendedEV) → StopTransaction → StatusNotification(Available).
   */
  private async _handleSessionStop(vcn: VcnLike, _params: Record<string, unknown> = {}): Promise<object> {
    const transactionId = this.sessionManager.getTransactionId(vcn.id);
    if (transactionId === undefined) {
      return { ok: false, error: 'No active transaction' };
    }

    const energy = this.physicsIntegration.getEnergyWh(vcn.id);
    const groundTruthEnergyWh = this.physicsIntegration.getGroundTruthEnergyWh(vcn.id);

    // Emit session energy accumulator BEFORE stopping meter values (energy is still available)
    const meteredKwh = (energy || 0) / 1000;
    const deliveredKwh = (groundTruthEnergyWh || 0) / 1000;
    const requestedKwh = this.sessionManager.getTargetEnergyKwh(vcn.id) ?? 0;
    const startTimeMs = this.sessionManager.getSessionStartTimeMs(vcn.id);
    const durationSec = startTimeMs ? (Date.now() - startTimeMs) / 1000 : 0;
    this.telemetryWriter?.writeSessionEnergyAccumulator(
      vcn.id, deliveredKwh, meteredKwh, durationSec, requestedKwh
    );

    this._stopMeterValues(vcn);

    // Drain any in-flight MeterValues CALLRESULT before sending stop sequence.
    // Some CSMS implementations enforce one outstanding call per connection;
    // sending StatusNotification while a MeterValues response is pending
    // causes RpcFrameworkError: Call already in progress.
    const drainDeadlineMs = Date.now() + 5000;
    while (this.ocppMessaging.hasPendingCall(vcn.id) && Date.now() < drainDeadlineMs) {
      await new Promise(r => setTimeout(r, 50));
    }

    try {
      await this._sendCall(vcn, 'StatusNotification', {
        connectorId: this.connectorId,
        errorCode: 'NoError',
        status: 'SuspendedEV',
        timestamp: isoNow(),
      });
    } catch (err: unknown) {
      console.warn(`StatusNotification (SuspendedEV) failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    try {
      await this._sendCallWithRetry(vcn, 'StopTransaction', {
        transactionId,
        meterStop: Math.round(energy),
        timestamp: isoNow(),
        reason: this.reasonOnStop,
      });
    } catch (err: unknown) {
      console.warn(`StopTransaction failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    this.sessionManager.stopSession(vcn.id);
    this.physicsIntegration.cleanup(vcn.id);
    this._clearProfileState(vcn.id);

    // Clear injected physics updater on VCN
    if (typeof (vcn as any).setPhysicsUpdater === 'function') {
      (vcn as any).setPhysicsUpdater(null);
    }

    // A CSMS-initiated RemoteStopTransaction calls this function directly,
    // bypassing vcn.stopSession() (the local-stop path, which flips state to
    // 'finishing' before it ever gets here and zeroes these fields in its own
    // cleanup() afterward). Without this, vcn.state and the cached meter
    // reading stay frozen at 'active' and the last power value forever, so
    // the live dashboard and telemetry keep showing a charging session that
    // OCPP has already closed.
    if ((vcn as any).state === 'active' && typeof (vcn as any).setState === 'function') {
      (vcn as any).setState('enrolled', 'session complete (CSMS-initiated stop)');
      (vcn as any).currentPowerKw = 0;
      (vcn as any).lastMeterPowerKw = null;
      (vcn as any).lastMeterEnergyKwh = null;
    }

    try {
      await this._sendCall(vcn, 'StatusNotification', {
        connectorId: this.connectorId,
        errorCode: 'NoError',
        status: 'Available',
        timestamp: isoNow(),
      });
    } catch (err: unknown) {
      console.warn(`StatusNotification (Available) failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    return { ok: true };
  }

  // ─── Inbound CALL Dispatch (CSMS → Charger) ───────────────────────────────

  private _handleInboundCall(vcn: VcnLike, uniqueId: string, action: string, payload: Record<string, unknown>): void {
    // F096: CALLRESULT only. Every one of the 14 call sites below passes 3; the
    // `4` this used to accept built a 3-element frame, which is a malformed
    // CALLERROR. For a real CALLERROR the messaging module has `_sendCallError`,
    // which emits the required 5 elements.
    const sendResponse = (type: 3, responsePayload: object) => {
      this.ocppMessaging.sendResponse(vcn, uniqueId, action, type, responsePayload);
    };

    switch (action) {
      case 'SetChargingProfile': {
        const cp = payload?.csChargingProfiles as object | undefined;
        if (cp) {
          this._storeProfile(vcn.id, cp);
          const sched = (cp as Record<string, unknown>).chargingSchedule as Record<string, unknown> ?? {};
          const periods = Array.isArray(sched.chargingSchedulePeriod) ? sched.chargingSchedulePeriod : [];
          this._applyEffectiveEnvelope(vcn);
          this._scheduleNextPeriodTransition(vcn);

          // Emit dispatch.command_sent + control.setpoint_received at the adapter
          // (wire) layer — captures the moment the CSMS-initiated SetChargingProfile
          // arrives. Both events must be paired so event_reliability_pct = confirmed/sent = 100%.
          if (this.telemetryWriter) {
            const firstPeriod = Array.isArray(periods) && periods.length > 0
              ? (periods[0] as Record<string, unknown>)
              : null;
            const rateUnit = (sched.chargingRateUnit as string | undefined) ?? 'A';
            const rawLimit = firstPeriod ? (firstPeriod.limit as number ?? 0) : 0;
            const targetKw = rateUnit === 'W'
              ? rawLimit / 1000
              : (rawLimit * this.voltageV * this.phases) / 1000;
            const currentPowerKw = vcn.currentPowerKw ?? 0;
            const isCurtailment = targetKw < currentPowerKw;
            const commandId = randomUUID();
            const sentLogicalSec = this._logicalNow() / 1000;
            this.telemetryWriter.writeDispatchCommandSent(vcn.id, commandId, 'SetChargingProfile', targetKw, isCurtailment);
            this.onCommandRegistered?.(commandId, vcn.id, targetKw, currentPowerKw, sentLogicalSec, isCurtailment);
            this.telemetryWriter.writeEvent(
              EventTypes.CONTROL_SETPOINT_RECEIVED,
              {
                vcn_id: vcn.id,
                setpoint_kw: targetKw,
                session_id: this.sessionManager.getTransactionId(vcn.id) ?? null,
                source_layer: 'adapter',
              },
              { vcnId: vcn.id }
            );
          }
        }
        sendResponse(3, { status: 'Accepted' });
        this.sessionManager.resolveScpWaiter(vcn.id, true);
        break;
      }

      case 'ClearChargingProfile': {
        const filters: Record<string, unknown> = {};
        if (payload) {
          if (payload.id !== undefined) filters.id = payload.id;
          if (filters.id === undefined && payload.chargingProfileId !== undefined) filters.id = payload.chargingProfileId;
          if (payload.connectorId !== undefined) filters.connectorId = payload.connectorId;
          if (payload.chargingProfilePurpose) filters.chargingProfilePurpose = payload.chargingProfilePurpose;
          if (payload.stackLevel !== undefined) filters.stackLevel = payload.stackLevel;
        }
        const removed = this._removeProfile(vcn.id, filters);
        this._applyEffectiveEnvelope(vcn);
        this._scheduleNextPeriodTransition(vcn);

        // Mirror the SetChargingProfile setpoint_received emission (lines above) so
        // chart-side sticky-setpoint tracking sees the limit lift on a clear too —
        // otherwise it keeps clamping the plotted limit to the last curtailed value.
        if (removed > 0 && this.telemetryWriter) {
          const maxKw = this.profileManager.computeEffectiveLimitKw(vcn.id)
            ?? vcn.config?.max_power_kw
            ?? (this.voltageV * 32 / 1000);
          this.telemetryWriter.writeEvent(
            EventTypes.CONTROL_SETPOINT_RECEIVED,
            {
              vcn_id: vcn.id,
              setpoint_kw: maxKw,
              session_id: this.sessionManager.getTransactionId(vcn.id) ?? null,
              source_layer: 'adapter',
            },
            { vcnId: vcn.id }
          );
        }
        sendResponse(3, { status: removed > 0 ? 'Accepted' : 'Unknown' });
        break;
      }

      case 'GetCompositeSchedule': {
        const purposeMap = this.profileManager.getPurposeMap(vcn.id);
        const reqConnectorId = payload?.connectorId !== undefined
          ? payload.connectorId as number
          : this.smartChargingConnectorId;
        const reqDuration = payload?.duration !== undefined ? payload.duration as number : 86400;
        const reqRateUnit = payload?.chargingRateUnit as string | undefined;
        let resp: object;

        if (purposeMap && purposeMap.size > 0) {
          const compositePeriods: Array<{ startPeriod: number; limit: number }> = [];
          let prevLimit: number | null = null;
          const step = reqDuration <= 300 ? 1 : 5;
          for (let t = 0; t <= reqDuration; t += step) {
            // F020: evaluate at now + t. This used to pass no time, so all
            // 17,281 iterations at the default 86400 duration returned the
            // live limit and only ONE composite period was ever emitted.
            const effectiveKw = this._computeEffectiveLimitKw(vcn.id, t);
            const limitVal = effectiveKw !== null ? effectiveKw : 0;
            if (limitVal !== prevLimit) {
              compositePeriods.push({ startPeriod: t, limit: limitVal });
              prevLimit = limitVal;
            }
          }
          const outputRateUnit = reqRateUnit ?? 'W';
          const convertedPeriods = compositePeriods.map(p => {
            let limit = p.limit;
            if (outputRateUnit === 'A') {
              limit = (limit * 1000) / (this.voltageV * this.phases);
            } else {
              limit = limit * 1000;
            }
            return { startPeriod: p.startPeriod, limit: Math.round(limit * 100) / 100 };
          });
          resp = {
            status: 'Accepted',
            connectorId: reqConnectorId,
            scheduleStart: isoNow(),
            chargingSchedule: {
              duration: reqDuration,
              chargingRateUnit: outputRateUnit,
              chargingSchedulePeriod: convertedPeriods,
            },
          };
        } else {
          resp = { status: 'Rejected' };
        }
        sendResponse(3, resp);
        break;
      }

      case 'RemoteStartTransaction': {
        if (this.sessionManager.isActive(vcn.id) || this.sessionManager.getTransactionId(vcn.id) !== undefined) {
          sendResponse(3, { status: 'Accepted' });
          if (payload?.chargingProfile) {
            this._storeProfile(vcn.id, payload.chargingProfile as object);
            this._applyEffectiveEnvelope(vcn);
            this._scheduleNextPeriodTransition(vcn);
          }
          this.sessionManager.resolveScpWaiter(vcn.id, true);
          break;
        }
        sendResponse(3, { status: 'Accepted' });
        (async () => {
          try {
            await this._ensureConnection(vcn);
            const remoteIdTag = (payload?.idTag as string | undefined) ?? this._getIdTag(vcn);
            await this._sendCall(vcn, 'StatusNotification', {
              connectorId: this.connectorId,
              errorCode: 'NoError',
              status: 'Preparing',
              timestamp: isoNow(),
            });
            const authRes = await this._sendCall(vcn, 'Authorize', { idTag: remoteIdTag }) as {
              idTagInfo?: { status?: string };
            };
            const authorizeStatus = authRes?.idTagInfo?.status;
            this.sessionManager.setLastAuthorizeStatus(vcn.id, authorizeStatus ?? '');
            if (authorizeStatus !== 'Accepted') {
              console.warn(`RemoteStartTransaction: Authorize rejected: ${authorizeStatus}`);
              return;
            }
            const stRes = await this._sendCallWithRetry(vcn, 'StartTransaction', {
              connectorId: this.connectorId,
              idTag: remoteIdTag,
              meterStart: this.meterStart,
              timestamp: isoNow(),
            }) as { transactionId?: number };
            const txId = stRes?.transactionId;
            if (txId !== undefined) {
              this.sessionManager.startSession(vcn.id, txId);
              this.profileManager.setTransactionStartTime(vcn.id, this._logicalNow());
            }
            if (payload?.chargingProfile) {
              this._storeProfile(vcn.id, payload.chargingProfile as object);
            }
            this._applyEffectiveEnvelope(vcn);
            this._scheduleNextPeriodTransition(vcn);
            await this._sendCall(vcn, 'StatusNotification', {
              connectorId: this.connectorId,
              errorCode: 'NoError',
              status: 'Charging',
              timestamp: isoNow(),
            });
            this._startMeterValues(vcn, {});
          } catch (err: unknown) {
            console.warn(`RemoteStartTransaction error: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
        break;
      }

      case 'RemoteStopTransaction': {
        const requestedTxId = payload?.transactionId as number | undefined;
        const activeTxId = this.sessionManager.getTransactionId(vcn.id);
        if (activeTxId === undefined || (requestedTxId !== undefined && activeTxId !== requestedTxId)) {
          sendResponse(3, { status: 'Rejected' });
          break;
        }
        sendResponse(3, { status: 'Accepted' });
        (async () => {
          try {
            // F049: reconnect first — a CSMS-initiated stop can arrive on a
            // connection the VCN has since dropped. `_handleSessionStop` does
            // not do this; the local-stop path is already connected.
            await this._ensureConnection(vcn);
            // Delegate the whole teardown. This used to be a copy of
            // `_handleSessionStop` that omitted its pending-call drain loop, so
            // a remote stop raced an in-flight MeterValues CALLRESULT and the
            // CSMS answered "Call already in progress".
            await this._handleSessionStop(vcn);
          } catch (err: unknown) {
            console.warn(`RemoteStopTransaction error: ${err instanceof Error ? err.message : String(err)}`);
          }
        })();
        break;
      }

      case 'TriggerMessage': {
        const requested = payload?.requestedMessage as string | undefined;
        switch (requested) {
          case 'StatusNotification':
            sendResponse(3, { status: 'Accepted' });
            this._sendTriggeredStatusNotification(vcn).catch(() => {});
            break;
          case 'MeterValues': {
            const txId = this.sessionManager.getTransactionId(vcn.id);
            if (txId !== undefined) {
              sendResponse(3, { status: 'Accepted' });
              this._sendTriggeredMeterValues(vcn).catch(() => {});
            } else {
              sendResponse(3, { status: 'Rejected' });
            }
            break;
          }
          case 'Heartbeat':
            sendResponse(3, { status: 'Accepted' });
            this._sendCall(vcn, 'Heartbeat', {}).catch(() => {});
            break;
          case 'BootNotification':
            sendResponse(3, { status: 'Accepted' });
            this._sendCall(vcn, 'BootNotification', {
              chargePointVendor: this.chargePointVendor,
              chargePointModel: this.chargePointModel,
              chargePointSerialNumber: this._getChargeBoxIdentity(vcn),
              firmwareVersion: this.firmwareVersion,
            }).catch(() => {});
            break;
          default:
            sendResponse(3, { status: 'NotImplemented' });
        }
        break;
      }

      default:
        sendResponse(3, {});
    }
  }

  // ─── TriggerMessage Helpers ───────────────────────────────────────────────

  private async _sendTriggeredStatusNotification(vcn: VcnLike): Promise<void> {
    const isActive = this.sessionManager.isActive(vcn.id);
    const status = isActive ? 'Charging' : 'Available';
    try {
      await this._sendCall(vcn, 'StatusNotification', {
        connectorId: this.connectorId,
        errorCode: 'NoError',
        status,
        timestamp: isoNow(),
      });
    } catch { /* ignore */ }
  }

  private async _sendTriggeredMeterValues(vcn: VcnLike): Promise<void> {
    const transactionId = this.sessionManager.getTransactionId(vcn.id);
    if (transactionId === undefined) return;

    this._applyEffectiveEnvelope(vcn);

    // Read power from VCN's authoritative physics model (single source of truth)
    const energy = this.physicsIntegration.getEnergyWh(vcn.id);
    const powerKw = vcn.currentPowerKw ?? 0;

    let effectivePowerW: number;
    if (powerKw > 0) {
      effectivePowerW = powerKw * 1000;
    } else {
      effectivePowerW = this.meterValueWhIncrement * 3600 / this.meterValuesIntervalSeconds;
    }
    const currentA = effectivePowerW / this.voltageV;
    const energyKwh = energy / 1000;

    const mvPayload = {
      connectorId: this.connectorId,
      transactionId,
      meterValue: [{
        timestamp: isoNow(),
        sampledValue: [
          { value: String(Math.round(energyKwh * 100000) / 100000), context: 'Sample.Periodic', format: 'Raw', measurand: 'Energy.Active.Import.Register', location: 'Outlet', unit: 'kWh' },
          { value: String(Math.round(effectivePowerW * 100) / 100), context: 'Sample.Periodic', format: 'Raw', measurand: 'Power.Active.Import', location: 'Outlet', unit: 'W' },
          { value: String(Math.round(currentA * 100) / 100), context: 'Sample.Periodic', format: 'Raw', measurand: 'Current.Import', location: 'Outlet', unit: 'A' },
          { value: String(this.voltageV), context: 'Sample.Periodic', format: 'Raw', measurand: 'Voltage', location: 'Outlet', unit: 'V' },
        ],
      }],
    };

    try {
      await this.ocppMessaging.sendCallImmediate(vcn, 'MeterValues', mvPayload);
    } catch { /* ignore */ }
  }

  // ─── Canonical Action Handler (VCN → Adapter) ────────────────────────────

  async handleAction(vcn: VcnLike, action: string, params: Record<string, unknown> = {}): Promise<object> {
    switch (action) {
      case CanonicalActions.PROGRAM_ENROLL:
      case 'connect':
        return this.sendBootNotification(vcn);

      case CanonicalActions.CONTROL_SESSION_START:
      case 'start_charging':
        return this._handleSessionStart(vcn, params);

      case CanonicalActions.CONTROL_SESSION_STOP:
      case 'stop_charging':
        return this._handleSessionStop(vcn, params);

      case CanonicalActions.DEVICE_OFFLINE:
        this.ocppMessaging.closeConnection(vcn.id);
        this._stopMeterValues(vcn);
        return { ok: true };

      case CanonicalActions.DEVICE_ONLINE:
        await this._ensureConnection(vcn);
        await this._sendCall(vcn, 'BootNotification', {
          chargePointVendor: this.chargePointVendor,
          chargePointModel: this.chargePointModel,
          chargePointSerialNumber: this._getChargeBoxIdentity(vcn),
          firmwareVersion: this.firmwareVersion,
        });
        this._startHeartbeat(vcn);
        return { ok: true };

      case CanonicalActions.PROGRAM_UNENROLL:
      case 'disconnect':
        this._cleanupConnection(vcn);
        return { ok: true };

      // Deliberate no-ops: the CSMS drives setpoints and envelopes, so there is
      // nothing for the adapter to send. Do NOT fold these into `default`.
      case CanonicalActions.CONTROL_SETPOINT:
      case CanonicalActions.CONTROL_ENVELOPE:
        return { ok: true };

      // F092: an unrecognised action used to report `{ ok: true }`, so a typo'd
      // action in a scenario YAML ran as a silent no-op and the run still scored
      // as a pass. `vcn_runtime/vcn.js:138` throws for the same situation; this
      // matches that policy rather than leaving two dispatchers disagreeing.
      default:
        throw new Error(`Unknown action: ${action}`);
    }
  }

  // ─── VCN Bridge Methods ───────────────────────────────────────────────────

  async sendStartTransaction(vcn: VcnLike, sessionId: string | number, sessionConfig: Record<string, unknown> = {}): Promise<object> {
    return this._handleSessionStart(vcn, { session_id: sessionId, transaction_id: sessionId, ...sessionConfig });
  }

  async sendStopTransaction(vcn: VcnLike): Promise<object> {
    return this._handleSessionStop(vcn, {});
  }

  async sendHeartbeat(vcn: VcnLike): Promise<object> {
    return this._sendCall(vcn, 'Heartbeat', {});
  }

  async sendStatusNotification(vcn: VcnLike, status: string): Promise<object> {
    return this._sendCall(vcn, 'StatusNotification', {
      connectorId: this.connectorId,
      errorCode: 'NoError',
      status,
    });
  }
}

// ─── Factory ──────────────────────────────────────────────────────────────────

export function createAdapter(_type = 'ocpp16j', options: AdapterOptions = {}): Ocpp16jAdapter {
  return new Ocpp16jAdapter(options);
}
