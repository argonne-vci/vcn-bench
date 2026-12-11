// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * OcppMessaging
 *
 * Owns the WebSocket lifecycle, OCPP CALL/CALLRESULT framing, pending call
 * tracking, heartbeat timers, and per-VCN call queue serialization.
 *
 * Previously these concerns lived as four Maps and ~300 lines of private
 * methods on Ocpp16jAdapter. Extracting them here gives a clear ownership
 * boundary and a reliable FOUND-06 cleanup path:
 *   - vcnWsMap          — vcnId → WebSocket
 *   - vcnPendingCalls   — vcnId → Map<uniqueId, PendingCallEntry>
 *   - vcnCallQueues     — vcnId → serialization Promise chain
 *   - vcnHeartbeatTimers — vcnId → timer handle
 *   - vcnLastSentAt     — vcnId → timestamp of last outbound OCPP frame (ms)
 *
 * FOUND-06 fix: cleanup(vcnId) closes the WebSocket, rejects all pending
 * calls, clears the call queue, and stops the heartbeat — no orphaned entries
 * remain after a disconnect.
 *
 * OCPP 1.6J §3.6 spec-compliant heartbeat: a Heartbeat SHALL NOT be sent if
 * any other OCPP message was sent within the configured interval. vcnLastSentAt
 * tracks the last outbound frame send time; startHeartbeat defers (rather than
 * sends) when the elapsed time is less than heartbeatIntervalSeconds.
 */

import WebSocket from 'ws';
import { randomUUID } from 'crypto';
import { EventTypes } from '../../core/contracts/telemetry_events.js';
// F050: was a local copy; core/utils/time.js already exported this.
import { isoNow } from "../../core/utils/time.js";
import { basicAuthHeaderValue } from './partner_csms_credentials.js';

// ─── Utility Helpers ─────────────────────────────────────────────────────────


function generateUniqueId(): string {
  return randomUUID().slice(0, 8);
}

// ─── Type Definitions ─────────────────────────────────────────────────────────

/**
 * Authentication mode for the WebSocket upgrade. Extend by adding a variant —
 * an unrecognized value throws at adapter construction rather than silently
 * degrading to unauthenticated.
 */
export type AuthMode = 'none' | 'basic';

export const AUTH_MODES: readonly AuthMode[] = ['none', 'basic'];

export interface PendingCallEntry {
  resolve: (value: object) => void;
  reject: (err: Error) => void;
  action: string;
  timer: ReturnType<typeof setTimeout>;
}

export interface OcppMessagingConfig {
  csmsUrl: string | null;
  subprotocol?: string;
  callTimeoutMs?: number;
  connectTimeoutMs?: number;
  heartbeatIntervalSeconds?: number;
  chargeBoxIdentity?: string | null;
  cbidPrefix?: string | null;
  /**
   * Per-VCN charge box identity overrides, keyed by the ordinal target string
   * `vcn_<index>` — the same key shape `ev_model_overrides` uses. Sparse: only
   * the VCNs whose identity was changed appear. Highest-precedence branch of
   * getChargeBoxIdentity.
   */
  cbidOverrides?: Record<string, string> | null;
  /**
   * Authentication mode presented on the WebSocket upgrade.
   *   'none'  — today's behavior: no credentials of any kind (default)
   *   'basic' — HTTP Basic auth in an `Authorization` request header (D-02)
   * The mode is deliberately not vendor-named: a second CSMS requiring auth
   * adds a variant here, not a parallel flag.
   */
  auth?: AuthMode;
  /**
   * Charge box identity → secret, loaded ONCE by the adapter constructor and
   * held in memory for the run. Never re-read per connection: a 1000-VCN
   * enrollment burst would otherwise do a thousand synchronous file reads
   * (43-RESEARCH.md Pitfall 3).
   */
  credentials?: Readonly<Record<string, string>> | null;
  telemetryWriter?: TelemetryWriter | null;
  runId?: string | null;
  voltageV?: number;
  phases?: number;
  connectorId?: number;
  chargePointVendor?: string;
  chargePointModel?: string;
  firmwareVersion?: string;
  /** Injectable clock for testing. Defaults to Date.now. */
  getNow?: () => number;
  /**
   * Fired at the end of `cleanup(vcnId)` — i.e. on every WS 'close'/'error'
   * AND on an explicit `closeConnection()` (DEVICE_OFFLINE). This module only
   * owns messaging state (socket, pending calls, heartbeat); physics_integration
   * owns a separate, un-stoppable-from-here MeterValues retry loop that keeps
   * re-arming itself every tick regardless of send failures. Without this hook,
   * a CSMS-side disconnect that was never routed through the orchestrator's
   * `_cleanupConnection` (only PROGRAM_UNENROLL/disconnect calls that) left
   * that loop hammering a dead socket forever, logging "No open WebSocket"
   * on every tick for the rest of the process's life.
   */
  onConnectionClosed?: (vcnId: string) => void;
}

export interface TelemetryWriter {
  writeEvent(type: string, payload: unknown, meta: unknown): unknown;
  onMessage: ((event: unknown) => void) | null;
}

export interface VcnLike {
  id: string;
  config?: { index?: number };
}

/** WebSocket send buffer threshold above which backpressure telemetry is emitted (64 KB). */
export const BACKPRESSURE_THRESHOLD_BYTES = 64 * 1024;

// ─── OcppMessaging ────────────────────────────────────────────────────────────

export class OcppMessaging {
  private readonly config: Required<OcppMessagingConfig>;

  // Four Maps previously on Ocpp16jAdapter:
  private readonly vcnWsMap: Map<string, WebSocket> = new Map();
  private readonly vcnPendingCalls: Map<string, Map<string, PendingCallEntry>> = new Map();
  private readonly vcnCallQueues: Map<string, Promise<void>> = new Map();
  private readonly vcnHeartbeatTimers: Map<string, ReturnType<typeof setTimeout>> = new Map();

  // OCPP 1.6J §3.6: track last outbound frame time per VCN to suppress
  // unnecessary Heartbeats when other traffic keeps the line active.
  private readonly vcnLastSentAt: Map<string, number> = new Map();

  // F008: in-flight handshakes. vcnWsMap is only populated in the `open`
  // handler, so it cannot answer "is a connection being established right
  // now?" — this Map can. Entries live from the moment a WebSocket is
  // constructed until the attempt settles either way.
  private readonly vcnConnecting: Map<string, Promise<void>> = new Map();

  // Inbound CALL handler registered by the orchestrator
  private inboundHandler: ((vcnId: string, uniqueId: string, action: string, payload: object) => void) | null = null;

  constructor(config: OcppMessagingConfig) {
    this.config = {
      csmsUrl: config.csmsUrl,
      subprotocol: config.subprotocol ?? 'ocpp1.6',
      callTimeoutMs: config.callTimeoutMs ?? 30000,
      connectTimeoutMs: config.connectTimeoutMs ?? 10000,
      heartbeatIntervalSeconds: config.heartbeatIntervalSeconds ?? 0,
      chargeBoxIdentity: config.chargeBoxIdentity ?? null,
      cbidPrefix: config.cbidPrefix ?? null,
      cbidOverrides: config.cbidOverrides ?? null,
      auth: config.auth ?? 'none',
      credentials: config.credentials ?? null,
      telemetryWriter: config.telemetryWriter ?? null,
      runId: config.runId ?? null,
      voltageV: config.voltageV ?? 240, // CLI direct-use fallback (NA L2 split-phase); scenario path always supplies voltage_v via bridge
      phases: config.phases ?? 1,
      connectorId: config.connectorId ?? 1,
      chargePointVendor: config.chargePointVendor ?? 'VCN-BENCH',
      chargePointModel: config.chargePointModel ?? 'VCN-Sim',
      firmwareVersion: config.firmwareVersion ?? '1.0.0',
      getNow: config.getNow ?? (() => Date.now()),
      onConnectionClosed: config.onConnectionClosed ?? (() => {}),
    };
  }

  // ─── Configuration Accessors ───────────────────────────────────────────────

  /** Update heartbeat interval (from BootNotification response). */
  setHeartbeatInterval(seconds: number): void {
    this.config.heartbeatIntervalSeconds = seconds;
  }

  setTelemetryWriter(writer: TelemetryWriter | null): void {
    this.config.telemetryWriter = writer;
  }

  setRunId(runId: string | null): void {
    this.config.runId = runId;
  }

  /** Check if a WebSocket connection exists for a vcnId. */
  hasConnection(vcnId: string): boolean {
    return this.vcnWsMap.has(vcnId);
  }

  /** Count of active connections. */
  get connectionCount(): number {
    return this.vcnWsMap.size;
  }

  // ─── Identity Helper ───────────────────────────────────────────────────────

  /**
   * Resolve the charge box identity a VCN presents to the CSMS.
   *
   * This is the ONE resolver. The WebSocket URL path and all three
   * BootNotification call sites go through it, so the precedence below is the
   * whole story:
   *
   *   1. `cbid_overrides[vcn_<index>]`  — per-VCN, set by the scenario builder
   *   2. `charge_box_identity`          — one exact string for the WHOLE cohort
   *   3. `cbid_prefix` + `_%03d`        — derived from the VCN index
   *   4. `vcn.id`                       — the generated `vcn_<sha8>` fallback
   *
   * Note that (2) is a cohort-wide constant, so it is only sane at count 1;
   * an override at (1) is how you give individual nodes real identities.
   *
   * The override guard mirrors `scenario/generator.js` for `ev_model_overrides`:
   * only a non-empty string counts, anything else falls through rather than
   * producing an empty URL path.
   */
  getChargeBoxIdentity(vcn: VcnLike): string {
    const idx = vcn.config?.index ?? 0;

    const override = this.config.cbidOverrides?.[`vcn_${idx}`];
    if (typeof override === 'string' && override.length > 0) return override;

    if (this.config.chargeBoxIdentity) return this.config.chargeBoxIdentity;
    if (this.config.cbidPrefix) {
      return `${this.config.cbidPrefix}_${String(idx).padStart(3, '0')}`;
    }
    return vcn.id;
  }

  // ─── Inbound Handler Registration ─────────────────────────────────────────

  /**
   * Register a handler for inbound CALLS from the CSMS.
   * The orchestrator uses this to dispatch CSMS-initiated commands.
   */
  setInboundHandler(
    handler: (vcnId: string, uniqueId: string, action: string, payload: object) => void
  ): void {
    this.inboundHandler = handler;
  }

  // ─── Connection Management ─────────────────────────────────────────────────

  /**
   * Ensure a WebSocket connection exists for the given VCN.
   * If no csmsUrl is configured, operates in offline/telemetry-only mode.
   */
  async ensureConnection(vcn: VcnLike): Promise<void> {
    if (!this.config.csmsUrl) return; // Offline mode
    if (this.vcnWsMap.has(vcn.id)) return; // Already connected

    // F008: the check above is blind to a handshake that has not reached its
    // `open` handler yet, so two concurrent callers — e.g. the scheduler's
    // _handleSessionStart and the NOT-awaited RemoteStartTransaction IIFE at
    // index.ts:902 — each used to construct a WebSocket. The second `open`
    // overwrote the first in vcnWsMap, and when the orphan later closed, its
    // `close` handler called cleanup(vcn.id), which reads whatever socket is
    // in the Map *now* — tearing down the live connection. Joining the
    // in-flight promise means one handshake per VCN, always.
    const inFlight = this.vcnConnecting.get(vcn.id);
    if (inFlight) return inFlight;

    const attempt = this._openConnection(vcn);
    this.vcnConnecting.set(vcn.id, attempt);
    try {
      await attempt;
    } finally {
      this.vcnConnecting.delete(vcn.id);
    }
  }

  /** Construct the WebSocket and resolve once it is open (or reject). */
  private _openConnection(vcn: VcnLike): Promise<void> {
    const chargeBoxIdentity = this.getChargeBoxIdentity(vcn);
    const url = `${this.config.csmsUrl}/${chargeBoxIdentity}`;

    // D-02: credentials travel as a request header on the upgrade, NEVER as
    // `user:pass@host` in the URL. `csms_url` is persisted into
    // resolved_scenario.json, run_manifest.json, telemetry and the run-list
    // UI, so a secret placed there leaks into every recorded artifact.
    //
    // The Basic-auth username is `chargeBoxIdentity` above — the output of the
    // ONE CBID resolver, the same value that forms the URL path. There is no
    // second identity lookup, so the username cannot diverge from the path.
    const wsOptions: WebSocket.ClientOptions = {};
    if (this.config.auth === 'basic') {
      const secret = this.config.credentials?.[chargeBoxIdentity];
      if (typeof secret !== 'string' || secret.length === 0) {
        // Fail closed and name the identity, never the store's contents. The
        // run-start preflight should have caught this; this is defence in depth.
        throw new Error(
          `auth: basic is set but no credential exists for charge box identity "${chargeBoxIdentity}"`,
        );
      }
      wsOptions.headers = { Authorization: basicAuthHeaderValue(chargeBoxIdentity, secret) };
    }

    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, [this.config.subprotocol], wsOptions);

      // Armed below; cleared as soon as the connection settles either way, so a
      // burst enrollment does not hold 1000 live timers (each pinning its
      // WebSocket) for the full connectTimeoutMs (F106).
      let connectTimer: ReturnType<typeof setTimeout> | null = null;
      const clearConnectTimer = () => {
        if (connectTimer) {
          clearTimeout(connectTimer);
          connectTimer = null;
        }
      };

      ws.on('open', () => {
        clearConnectTimer();
        this.vcnWsMap.set(vcn.id, ws);
        this.vcnPendingCalls.set(vcn.id, new Map());
        this.vcnCallQueues.set(vcn.id, Promise.resolve());
        resolve();
      });

      ws.on('message', (data: Buffer | string) => {
        this._handleIncomingMessage(vcn, data);
      });

      ws.on('close', () => {
        // Identity, not presence (F009). closeConnection() detaches this socket
        // from vcnWsMap synchronously and tears the VCN down itself, and a
        // replacement connection may already be in the Map by the time this
        // late `close` fires. A socket that no longer owns the VCN must not
        // clean up the one that does.
        if (this.vcnWsMap.get(vcn.id) !== ws) return;
        this.cleanup(vcn.id);
      });

      ws.on('error', (err: Error) => {
        clearConnectTimer();
        const live = this.vcnWsMap.get(vcn.id);
        // Superseded or detached socket — owns nothing, tears down nothing.
        if (live !== undefined && live !== ws) return;
        if (live === undefined) {
          reject(err);
        }
        this.cleanup(vcn.id);
      });

      // Connection timeout
      connectTimer = setTimeout(() => {
        connectTimer = null;
        // Identity again: if some other socket holds the VCN, this one is an
        // orphan that must still be terminated and its waiter rejected —
        // the old presence check silently leaked the socket and hung the
        // promise forever.
        if (this.vcnWsMap.get(vcn.id) !== ws) {
          ws.terminate();
          reject(new Error(`WebSocket connection timeout after ${this.config.connectTimeoutMs}ms for ${vcn.id}`));
        }
      }, this.config.connectTimeoutMs);
    });
  }

  /**
   * Tear down the messaging layer for a vcnId, leaving session, profile and
   * physics state intact (that is what "without full cleanup" means here —
   * contrast index.ts `_cleanupConnection`, which clears all four modules).
   * Sole caller is DEVICE_OFFLINE.
   *
   * F009: this used to call `ws.close()` and stop, leaving the vcnWsMap entry
   * in place until the async `close` handler fired. `ws.close()` only starts
   * the closing handshake, so a fast DEVICE_OFFLINE → DEVICE_ONLINE took
   * ensureConnection's "already connected" early return and then threw
   * `No open WebSocket` from _sendCallDirect, because readyState was CLOSING.
   * cleanup() detaches the socket from the Map synchronously, so DEVICE_ONLINE
   * builds a fresh connection instead.
   */
  closeConnection(vcnId: string): void {
    this.cleanup(vcnId);
  }

  // ─── Telemetry emit ────────────────────────────────────────────────────────

  /**
   * Write one telemetry event and hand it to the broadcaster's tap (F048).
   *
   * This pair — `writeEvent(...)` then `if (onMessage) onMessage(written)` —
   * used to be inlined at seven call sites, and two of them (the backpressure
   * emits) forgot the second half, which is what made the dashboard's
   * backpressure banner unreachable (F129).
   *
   * NOT routed through `TelemetryWriter.writeAdapterSent` /
   * `writeAdapterReceived`, despite those existing and doing the same pairing.
   * They build a two-field payload (`{ action, payload_redacted }`) via
   * `createAdapterSentEvent`, while this adapter writes nine fields, and
   * `unique_id`, `payload_full`, `message_type` and `charge_box_identity` are
   * all load-bearing downstream: `metrics/reliability.ts:94,101` correlates
   * auth on `unique_id`/`payload_full`, `server/broadcaster.ts:434` derives the
   * .req/.conf suffix from `message_type`, and `tools/audit_exporter.ts:77-79`
   * exports `charge_box_identity`. Those two writer methods are the stub
   * adapter's path and are not interchangeable with this one.
   */
  private _emit(eventType: string, payload: object, vcnId: string): void {
    const writer = this.config.telemetryWriter;
    if (!writer) return;
    const written = writer.writeEvent(eventType, payload, {
      runId: this.config.runId,
      vcnId,
      sourceModule: 'adapter',
    });
    if (writer.onMessage) writer.onMessage(written);
  }

  // ─── CALL Framing ──────────────────────────────────────────────────────────

  /**
   * Send an OCPP CALL and wait for CALLRESULT/CALLERROR.
   * Serializes per-VCN to prevent overlapping CALLs.
   * In offline mode, emits telemetry and returns a synthetic response.
   */
  async sendCall(vcn: VcnLike, action: string, payload: object): Promise<object> {
    // Offline mode is a CONFIGURED state, not the absence of a socket (F007).
    //
    // This used to read `if (!this.vcnWsMap.has(vcn.id))`. But cleanup() deletes
    // the map entry when the ws closes (:771), so map-absence also means
    // "disconnected mid-run" — and _generateOfflineResponse answers every CALL
    // with a synthetic {status:'Accepted'} / {transactionId: Date.now()}. A VCN
    // that lost its socket therefore recorded a full, successful session that
    // never reached the CSMS, into telemetry and the audit pack.
    //
    // sendCallImmediate (:331) has always thrown in this situation. The two
    // methods disagreeing is what let this look intentional.
    if (!this.config.csmsUrl) {
      return this._emitOfflineCall(vcn, action, payload);
    }
    if (!this.vcnWsMap.has(vcn.id)) {
      throw new Error(
        `OCPP send after disconnect: ${action} for ${vcn.id} (no open WebSocket)`
      );
    }

    // Serialize calls per VCN
    const prev = this.vcnCallQueues.get(vcn.id) ?? Promise.resolve();
    const callPromise = prev.then(() => this._sendCallDirect(vcn, action, payload));
    // Don't let rejections cascade through the queue
    this.vcnCallQueues.set(vcn.id, callPromise.then(() => {}, () => {}));
    return callPromise;
  }

  /**
   * Send a CALL directly (within the serialization queue).
   */
  private async _sendCallDirect(vcn: VcnLike, action: string, payload: object): Promise<object> {
    const ws = this.vcnWsMap.get(vcn.id);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(`No open WebSocket for ${vcn.id}`);
    }

    const uniqueId = generateUniqueId();
    const frame = JSON.stringify([2, uniqueId, action, payload]);

    // Emit telemetry: outbound CALL
    this._emitCallTelemetry(vcn, action, payload, uniqueId);

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const pending = this.vcnPendingCalls.get(vcn.id);
        if (pending) pending.delete(uniqueId);
        reject(new Error(`CALL timeout for ${action} (${uniqueId})`));
      }, this.config.callTimeoutMs);

      const pending = this.vcnPendingCalls.get(vcn.id);
      if (pending) {
        pending.set(uniqueId, { resolve: resolve as (value: object) => void, reject, action, timer });
      }

      ws.send(frame);
      this.vcnLastSentAt.set(vcn.id, this.config.getNow());
    });
  }

  /**
   * Send an OCPP CALL immediately without queuing.
   * Used for periodic messages like MeterValues that should not be delayed
   * by pending calls. Fire-and-forget: frame is sent and caller is NOT blocked.
   * A pending-call entry is registered so CALLRESULT is handled if it arrives.
   */
  async sendCallImmediate(vcn: VcnLike, action: string, payload: object): Promise<void> {
    const ws = this.vcnWsMap.get(vcn.id);
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new Error(`No open WebSocket for ${vcn.id}`);
    }

    const uniqueId = generateUniqueId();
    const frame = JSON.stringify([2, uniqueId, action, payload]);

    // Telemetry: outbound CALL
    this._emitCallTelemetry(vcn, action, payload, uniqueId);

    // Capture send timestamp for MeterValues timing analysis
    if (this.config.telemetryWriter && action === 'MeterValues') {
      const sendTimestampMs = Date.now();
      const timestampPayload = {
        message_type: 'CALL',
        unique_id: uniqueId,
        action: action,
        send_timestamp_ms: sendTimestampMs,
        charge_box_identity: this.getChargeBoxIdentity(vcn),
      };
      this._emit(EventTypes.ADAPTER_MSG_SEND_TIMESTAMP, timestampPayload, vcn.id);
    }

    // Register pending call so CALLRESULT is handled if/when it arrives,
    // but use a generous cleanup timeout instead of blocking the caller.
    const pending = this.vcnPendingCalls.get(vcn.id);
    if (pending) {
      const timer = setTimeout(() => {
        pending.delete(uniqueId);
      }, this.config.callTimeoutMs);

      pending.set(uniqueId, {
        resolve: () => { clearTimeout(timer); },
        reject: () => {},
        action,
        timer,
      });
    }

    ws.send(frame);
    this.vcnLastSentAt.set(vcn.id, this.config.getNow());

    // Backpressure monitoring: emit telemetry if send buffer exceeds threshold
    const buffered = ws.bufferedAmount;
    if (buffered > BACKPRESSURE_THRESHOLD_BYTES && this.config.telemetryWriter) {
      this._emit(EventTypes.ADAPTER_BACKPRESSURE, {
        vcn_id: vcn.id,
        buffered_bytes: buffered,
        threshold_bytes: BACKPRESSURE_THRESHOLD_BYTES,
        action,
      }, vcn.id);
    }
  }

  /**
   * Send a CALL with retry logic for transient failures.
   */
  async sendCallWithRetry(
    vcn: VcnLike,
    action: string,
    payload: object,
    retryMaxAttempts: number,
    retryableActions: string[],
    retryBackoffMs: number
  ): Promise<object> {
    const maxAttempts = retryableActions.includes(action) ? retryMaxAttempts : 1;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.sendCall(vcn, action, payload);
      } catch (err) {
        if (attempt >= maxAttempts) throw err;
        const delay = retryBackoffMs * Math.pow(2, attempt - 1);
        await new Promise(resolve => setTimeout(resolve, delay));
      }
    }
    throw new Error(`sendCallWithRetry: exhausted ${maxAttempts} attempts for ${action}`);
  }

  // ─── Heartbeat ─────────────────────────────────────────────────────────────

  /**
   * Start spec-compliant Heartbeat scheduling for a VCN.
   *
   * OCPP 1.6J §3.6: a Heartbeat SHALL NOT be sent when any other OCPP message
   * was sent within the configured interval. When the timer fires, we check
   * vcnLastSentAt — if another message went out recently, we defer the heartbeat
   * until the remaining interval elapses instead of sending an unnecessary CALL.
   */
  startHeartbeat(vcn: VcnLike): void {
    if (this.config.heartbeatIntervalSeconds <= 0) return;
    if (!this.vcnWsMap.has(vcn.id)) return;

    const existing = this.vcnHeartbeatTimers.get(vcn.id);
    if (existing) clearTimeout(existing);

    const intervalMs = this.config.heartbeatIntervalSeconds * 1000;

    const scheduleNext = (delayMs: number) => {
      const timer = setTimeout(onFire, delayMs);
      this.vcnHeartbeatTimers.set(vcn.id, timer);
    };

    const onFire = async () => {
      if (!this.vcnWsMap.has(vcn.id)) return;

      const elapsed = this.config.getNow() - (this.vcnLastSentAt.get(vcn.id) ?? 0);
      if (elapsed < intervalMs) {
        // Another message was sent recently — defer until the remaining window expires.
        scheduleNext(intervalMs - elapsed);
        return;
      }

      try {
        await this.sendCall(vcn, 'Heartbeat', {});
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(`Heartbeat error for ${vcn.id}: ${msg}`);
      }
      if (this.vcnWsMap.has(vcn.id)) scheduleNext(intervalMs);
    };

    scheduleNext(intervalMs);
  }

  /** Stop periodic Heartbeat messages for a VCN. */
  stopHeartbeat(vcnId: string): void {
    const hb = this.vcnHeartbeatTimers.get(vcnId);
    if (hb) {
      clearTimeout(hb);
      this.vcnHeartbeatTimers.delete(vcnId);
    }
  }

  // ─── Inbound Response Handlers (CALLRESULT / CALLERROR) ───────────────────

  /**
   * F096 — this is the primary external trust boundary, and until now the only
   * runtime check past `JSON.parse` was `Array.isArray`. Every member was taken
   * on a bare cast, so a CSMS sending `[2, null, 42, "str"]` propagated
   * `action = 42` into the dispatch switch and `payload = "str"` into
   * `_handleInboundCall`. Nothing crashed — the `default` branch absorbed it —
   * which is exactly why it went unnoticed.
   *
   * Returns the reason a frame is unusable, or null when it is well-formed.
   * Arity per OCPP 1.6J: CALL [2,id,action,payload], CALLRESULT [3,id,payload],
   * CALLERROR [4,id,code,description,details].
   */
  private static _frameViolation(msg: unknown[]): string | null {
    const type = msg[0];
    if (type !== 2 && type !== 3 && type !== 4) return `unknown message type ${JSON.stringify(type)}`;
    // uniqueId is required on all three and must be a string — it is the key the
    // pending-call map is looked up by, and a non-string silently misses.
    if (typeof msg[1] !== 'string') return `uniqueId must be a string, got ${typeof msg[1]}`;

    if (type === 2) {
      if (msg.length < 4) return `CALL needs 4 elements, got ${msg.length}`;
      if (typeof msg[2] !== 'string') return `CALL action must be a string, got ${typeof msg[2]}`;
      // payload must be a JSON object — an array or scalar would be read with
      // property access downstream and yield undefined for every field.
      if (typeof msg[3] !== 'object' || msg[3] === null || Array.isArray(msg[3])) {
        return 'CALL payload must be a JSON object';
      }
    } else if (type === 3) {
      if (msg.length < 3) return `CALLRESULT needs 3 elements, got ${msg.length}`;
      // A null payload is tolerated and normalised to {} below: real CSMS
      // implementations send it for empty responses.
      if (msg[2] !== null && msg[2] !== undefined &&
          (typeof msg[2] !== 'object' || Array.isArray(msg[2]))) {
        return 'CALLRESULT payload must be a JSON object';
      }
    } else {
      if (msg.length < 4) return `CALLERROR needs at least 4 elements, got ${msg.length}`;
      if (typeof msg[2] !== 'string') return `CALLERROR errorCode must be a string, got ${typeof msg[2]}`;
      if (typeof msg[3] !== 'string') return `CALLERROR description must be a string, got ${typeof msg[3]}`;
    }
    return null;
  }

  private _handleIncomingMessage(vcn: VcnLike, data: Buffer | string): void {
    let msg: unknown;
    try {
      msg = JSON.parse(typeof data === 'string' ? data : data.toString());
    } catch {
      return; // Malformed frame
    }
    if (!Array.isArray(msg)) return;

    const violation = OcppMessaging._frameViolation(msg);
    if (violation) {
      console.warn(`[ocpp] ${vcn.id}: rejecting malformed frame — ${violation}`);
      // Answer with a CALLERROR only when this was a CALL we could identify.
      // Replying to a malformed CALLRESULT/CALLERROR would be protocol noise,
      // and without a string uniqueId there is nothing to address it to.
      if (msg[0] === 2 && typeof msg[1] === 'string') {
        this._sendCallError(vcn, msg[1], 'FormationViolation', violation);
      }
      return;
    }

    const type = msg[0];
    if (type === 3) {
      // CALLRESULT: [3, uniqueId, payload]
      const uniqueId = msg[1] as string;
      const payload = (msg[2] as object) ?? {};
      this._handleCallResult(vcn, uniqueId, payload);
    } else if (type === 4) {
      // CALLERROR: [4, uniqueId, errorCode, errorDescription, details]
      const uniqueId = msg[1] as string;
      const errorCode = msg[2] as string;
      const errorDescription = msg[3] as string;
      this._handleCallError(vcn, uniqueId, errorCode, errorDescription);
    } else if (type === 2) {
      // Inbound CALL from CSMS: [2, uniqueId, action, payload]
      const uniqueId = msg[1] as string;
      const action = msg[2] as string;
      const payload = (msg[3] as object) ?? {};

      // Telemetry: inbound CALL from CSMS (SetChargingProfile, RemoteStart, etc.)
      if (this.config.telemetryWriter) {
        const cbid = this.getChargeBoxIdentity(vcn);
        const payloadOut = {
          message_type: 'CALL',
          unique_id: uniqueId,
          action,
          charge_box_identity: cbid,
          redaction: { mode: 'none' },
          payload_full: payload,
          payload_redacted: { ocpp: { message_type: 'CALL', unique_id: uniqueId, action, payload } },
          payload_size_bytes: 0,
        };
        this._emit(EventTypes.ADAPTER_MSG_RECEIVED, payloadOut, vcn.id);
      }

      if (this.inboundHandler) {
        this.inboundHandler(vcn.id, uniqueId, action, payload);
      }
    }
  }

  private _handleCallResult(vcn: VcnLike, uniqueId: string, payload: object): void {
    const pending = this.vcnPendingCalls.get(vcn.id);
    if (!pending) return;
    const entry = pending.get(uniqueId);
    if (!entry) return;

    pending.delete(uniqueId);
    if (entry.timer) clearTimeout(entry.timer);

    // Telemetry: inbound CALLRESULT
    if (this.config.telemetryWriter) {
      const action = entry.action;
      const cbid = this.getChargeBoxIdentity(vcn);
      const respRedacted: Record<string, unknown> = {
        message_type: 'CALLRESULT',
        unique_id: uniqueId,
        action,
      };
      const payloadAsRecord = payload as Record<string, unknown>;
      if (action === 'StatusNotification' && payloadAsRecord.status !== undefined) {
        respRedacted.status = payloadAsRecord.status;
      }
      respRedacted.payload = payload;
      const payloadOut = {
        message_type: 'CALLRESULT',
        unique_id: uniqueId,
        action,
        charge_box_identity: cbid,
        redaction: { mode: 'none' },
        payload_full: payload,
        payload_redacted: { ocpp: respRedacted },
        payload_size_bytes: 0,
      };
      this._emit(EventTypes.ADAPTER_MSG_RECEIVED, payloadOut, vcn.id);
    }

    entry.resolve(payload);
  }

  private _handleCallError(vcn: VcnLike, uniqueId: string, errorCode: string, errorDescription: string): void {
    const pending = this.vcnPendingCalls.get(vcn.id);
    if (!pending) return;
    const entry = pending.get(uniqueId);
    if (!entry) return;

    pending.delete(uniqueId);
    if (entry.timer) clearTimeout(entry.timer);

    // Telemetry: inbound CALLERROR
    if (this.config.telemetryWriter) {
      const action = entry.action;
      const payloadOut = {
        message_type: 'CALLERROR',
        unique_id: uniqueId,
        action,
        charge_box_identity: this.getChargeBoxIdentity(vcn),
        error_code: errorCode,
        error_description: errorDescription,
        redaction: { mode: 'none' },
        payload_full: { errorCode, errorDescription },
        payload_redacted: { ocpp: { message_type: 'CALLERROR', unique_id: uniqueId, action, error_code: errorCode, error_description: errorDescription } },
        payload_size_bytes: 0,
      };
      this._emit(EventTypes.ADAPTER_MSG_RECEIVED, payloadOut, vcn.id);
    }

    entry.reject(new Error(`OCPP error ${errorCode}: ${errorDescription}`));
  }

  // ─── Inbound CALL response helper (called by orchestrator's inbound handler) ─

  /**
   * Send a CALLERROR to the CSMS: `[4, uniqueId, errorCode, description, details]`.
   *
   * Separate from `sendResponse` because the two frames are NOT the same shape.
   * `sendResponse` builds a 3-element `[type, uniqueId, payload]`, which is
   * correct for a CALLRESULT and malformed for a CALLERROR — its `4` branch was
   * dead (all 15 call sites pass `3`) and has been removed rather than left as a
   * trap for whoever needed it first (F096).
   */
  private _sendCallError(vcn: VcnLike, uniqueId: string, errorCode: string, description: string): void {
    const ws = this.vcnWsMap.get(vcn.id);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    ws.send(JSON.stringify([4, uniqueId, errorCode, description, {}]));
    this.vcnLastSentAt.set(vcn.id, this.config.getNow());

    if (this.config.telemetryWriter) {
      this._emit(EventTypes.ADAPTER_MSG_SENT, {
        message_type: 'CALLERROR',
        unique_id: uniqueId,
        action: 'Unknown',
        charge_box_identity: this.getChargeBoxIdentity(vcn),
        redaction: { mode: 'none' },
        payload_full: { errorCode, description },
        payload_redacted: {
          ocpp: { message_type: 'CALLERROR', unique_id: uniqueId, error_code: errorCode },
        },
        payload_size_bytes: 0,
      }, vcn.id);
    }
  }

  /**
   * Send a CALLRESULT to the CSMS.
   * Called by the orchestrator's inbound handler after processing a CSMS CALL.
   * For a CALLERROR use `_sendCallError` — see the note there on frame shape.
   */
  sendResponse(vcn: VcnLike, uniqueId: string, action: string, type: 3, responsePayload: object): void {
    const ws = this.vcnWsMap.get(vcn.id);
    if (!ws || ws.readyState !== WebSocket.OPEN) return;

    const frame = JSON.stringify([type, uniqueId, responsePayload]);
    ws.send(frame);
    this.vcnLastSentAt.set(vcn.id, this.config.getNow());

    // Backpressure monitoring: emit telemetry if send buffer exceeds threshold
    const bufferedResp = ws.bufferedAmount;
    if (bufferedResp > BACKPRESSURE_THRESHOLD_BYTES && this.config.telemetryWriter) {
      this._emit(EventTypes.ADAPTER_BACKPRESSURE, {
        vcn_id: vcn.id,
        buffered_bytes: bufferedResp,
        threshold_bytes: BACKPRESSURE_THRESHOLD_BYTES,
        action,
      }, vcn.id);
    }

    // Telemetry: outbound response
    if (this.config.telemetryWriter) {
      const msgType = 'CALLRESULT';
      const cbid = this.getChargeBoxIdentity(vcn);
      const payloadOut = {
        message_type: msgType,
        unique_id: uniqueId,
        action,
        charge_box_identity: cbid,
        redaction: { mode: 'none' },
        payload_full: responsePayload,
        payload_redacted: { ocpp: { message_type: msgType, unique_id: uniqueId, action, payload: responsePayload } },
        payload_size_bytes: 0,
      };
      this._emit(EventTypes.ADAPTER_MSG_SENT, payloadOut, vcn.id);
    }
  }

  // ─── Offline Mode ──────────────────────────────────────────────────────────

  private _emitOfflineCall(vcn: VcnLike, action: string, payload: object): object {
    if (this.config.telemetryWriter) {
      const payloadRedacted: Record<string, unknown> = { ocpp: { offline: true, subprotocol: 'ocpp1.6' } };
      const payloadRecord = payload as Record<string, unknown>;
      if (action === 'StatusNotification' && payloadRecord.status) {
        payloadRedacted.status = payloadRecord.status;
        (payloadRedacted.ocpp as Record<string, unknown>).payload = { status: payloadRecord.status };
      }
      const telemetryPayload = {
        message_type: 'CALL',
        unique_id: generateUniqueId(),
        action,
        charge_box_identity: this.getChargeBoxIdentity(vcn),
        redaction: { mode: 'none' },
        payload_full: payload,
        payload_redacted: payloadRedacted,
        payload_size_bytes: 0,
      };
      this._emit(EventTypes.ADAPTER_MSG_SENT, telemetryPayload, vcn.id);
    }
    return this._generateOfflineResponse(action);
  }

  private _generateOfflineResponse(action: string): object {
    switch (action) {
      case 'BootNotification':
        return { status: 'Accepted', currentTime: isoNow(), interval: 300 };
      case 'Authorize':
        return { idTagInfo: { status: 'Accepted' } };
      case 'StartTransaction':
        return { transactionId: Date.now(), idTagInfo: { status: 'Accepted' } };
      case 'StopTransaction':
        return { idTagInfo: { status: 'Accepted' } };
      case 'MeterValues':
        return {};
      case 'StatusNotification':
        return {};
      case 'Heartbeat':
        return { currentTime: isoNow() };
      default:
        return {};
    }
  }

  // ─── Telemetry ────────────────────────────────────────────────────────────

  private _emitCallTelemetry(vcn: VcnLike, action: string, payload: object, uniqueId: string): void {
    if (!this.config.telemetryWriter) return;

    const cbid = this.getChargeBoxIdentity(vcn);
    const payloadRecord = payload as Record<string, unknown>;
    const payloadRedacted: Record<string, unknown> = { ocpp: { offline: false, subprotocol: 'ocpp1.6' } };

    if (action === 'StatusNotification' && payloadRecord) {
      (payloadRedacted.ocpp as Record<string, unknown>).payload = {
        status: payloadRecord.status,
        connectorId: payloadRecord.connectorId,
      };
      payloadRedacted.status = payloadRecord.status;
    }
    if (action === 'BootNotification' && payloadRecord) {
      (payloadRedacted.ocpp as Record<string, unknown>).payload = {
        chargePointVendor: payloadRecord.chargePointVendor,
        chargePointModel: payloadRecord.chargePointModel,
      };
    }
    if (action === 'StartTransaction' && payloadRecord) {
      payloadRedacted.connectorId = payloadRecord.connectorId;
      if (payloadRecord.meterStart !== undefined) payloadRedacted.meterStart = payloadRecord.meterStart;
    }
    if (action === 'StopTransaction' && payloadRecord) {
      if (payloadRecord.transactionId !== undefined) payloadRedacted.transactionId = payloadRecord.transactionId;
      if (payloadRecord.meterStop !== undefined) payloadRedacted.meterStop = payloadRecord.meterStop;
    }
    if (action === 'MeterValues' && payloadRecord) {
      const mv0 = (payloadRecord.meterValue as Array<{ sampledValue?: Array<{ measurand?: string; value?: string }> }>)?.[0];
      const svs = mv0?.sampledValue;
      if (svs) {
        const measurands: Record<string, string | undefined> = {};
        for (const sv of svs) {
          if (sv.measurand && sv.value !== undefined) {
            measurands[sv.measurand] = sv.value;
          }
        }
        payloadRedacted.measurands = measurands;
      }
    }

    const telemetryPayload = {
      message_type: 'CALL',
      unique_id: uniqueId,
      action,
      charge_box_identity: cbid,
      redaction: { mode: 'none' },
      payload_full: payload,
      payload_redacted: payloadRedacted,
      payload_size_bytes: 0,
    };

    this._emit(EventTypes.ADAPTER_MSG_SENT, telemetryPayload, vcn.id);
  }

  // ─── Cleanup (FOUND-06 Fix) ───────────────────────────────────────────────

  /**
   * Clean up ALL messaging state for a vcnId.
   *
   * FOUND-06 fix: closes WebSocket, rejects all pending calls (with error),
   * clears the call queue, and stops the heartbeat. Also deletes vcnCallQueues
   * entry (identified as LEAK in research — old code omitted this).
   *
   * Idempotent: safe to call twice or on an unknown vcnId.
   */
  hasPendingCall(vcnId: string): boolean {
    const pending = this.vcnPendingCalls.get(vcnId);
    return pending ? pending.size > 0 : false;
  }

  cleanup(vcnId: string): void {
    // Stop heartbeat
    this.stopHeartbeat(vcnId);

    // Clear last-sent timestamp
    this.vcnLastSentAt.delete(vcnId);

    // Reject all pending calls
    const pending = this.vcnPendingCalls.get(vcnId);
    if (pending) {
      for (const [, entry] of pending) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.reject(new Error('WebSocket connection closed'));
      }
      pending.clear();
      this.vcnPendingCalls.delete(vcnId);
    }

    // FOUND-06 fix: also clear call queue (prevents queue chain from carrying over)
    this.vcnCallQueues.delete(vcnId);

    // Close WebSocket
    const ws = this.vcnWsMap.get(vcnId);
    if (ws) {
      try { ws.close(); } catch { /* ignore */ }
      this.vcnWsMap.delete(vcnId);
    }

    this.config.onConnectionClosed(vcnId);
  }

  /** Close all connections and stop all timers. */
  cleanupAll(): void {
    for (const vcnId of [...this.vcnWsMap.keys()]) {
      this.cleanup(vcnId);
    }
    // Clean up heartbeat timers for any vcns not in wsMap
    for (const vcnId of [...this.vcnHeartbeatTimers.keys()]) {
      this.stopHeartbeat(vcnId);
    }
  }

  // ─── Test-only introspection helpers ──────────────────────────────────────

  /** Returns true if vcnWsMap has an entry for vcnId. */
  _wsMapHas(vcnId: string): boolean {
    return this.vcnWsMap.has(vcnId);
  }

  /** Returns true if a handshake is in flight for vcnId (F008). */
  _isConnecting(vcnId: string): boolean {
    return this.vcnConnecting.has(vcnId);
  }

  /** Returns the raw WebSocket for vcnId (for test-only introspection). */
  _getWs(vcnId: string): WebSocket | undefined {
    return this.vcnWsMap.get(vcnId);
  }

  /** Returns the pending call count for vcnId. */
  _pendingCallCount(vcnId: string): number {
    return this.vcnPendingCalls.get(vcnId)?.size ?? 0;
  }

  /** Returns true if vcnCallQueues has an entry for vcnId. */
  _callQueueHas(vcnId: string): boolean {
    return this.vcnCallQueues.has(vcnId);
  }

  /** Returns true if vcnHeartbeatTimers has an entry for vcnId. */
  _heartbeatTimerHas(vcnId: string): boolean {
    return this.vcnHeartbeatTimers.has(vcnId);
  }

  /** Returns the last-sent timestamp for vcnId (for test-only introspection). */
  _lastSentAt(vcnId: string): number | undefined {
    return this.vcnLastSentAt.get(vcnId);
  }
}
