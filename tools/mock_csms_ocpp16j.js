#!/usr/bin/env node
// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Mock CSMS (Charging Station Management System) for OCPP 1.6J testing.
 *
 * Implements a WebSocket server that speaks OCPP 1.6J to simulated charge points.
 * Supports smart charging injection, remote start/stop, drop-once responses for
 * retry testing, and dynamics test profiles.
 *
 * Usage:
 *   node tools/mock_csms_ocpp16j.js --port 9000
 *   node tools/mock_csms_ocpp16j.js --port 9000 --verbose
 *   node tools/mock_csms_ocpp16j.js --port 9000 --multi-period --cp-max-profile --verbose
 *   node tools/mock_csms_ocpp16j.js --port 9000 --send-remote-start --send-get-composite-schedule --send-clear-charging-profile
 *   node tools/mock_csms_ocpp16j.js --port 9000 --dynamics-test --verbose
 *   node tools/mock_csms_ocpp16j.js --port 9000 --drop-meter-values-once --drop-stop-transaction-once
 *   node tools/mock_csms_ocpp16j.js --port 9000 --send-remote-stop --remote-stop-delay-ms 3000
 *   node tools/mock_csms_ocpp16j.js --port 9000 --csv-profile data/ev_charging/latency/Chevy_Bolt_2017.csv --verbose
 *   node tools/mock_csms_ocpp16j.js --port 9000 --require-basic-auth ./expected-credentials.json
 *
 * --require-basic-auth <path> (or MOCK_CSMS_BASIC_AUTH_FILE) turns on an
 * auth-requiring mode: the upgrade is refused with HTTP 401 unless the request
 * carries an Authorization: Basic header matching the charge box identity in
 * the URL path. Absent, the server is unauthenticated exactly as before — this
 * file is shared by every non-partner-CSMS protocol test and its default must not move.
 */

import { WebSocketServer } from "ws";
import { readFileSync } from "fs";
import { pathToFileURL } from "url";
import { timingSafeEqual } from "crypto";

// ─── CLI Argument Parsing ────────────────────────────────────────────────────

const args = process.argv.slice(2);

function getFlag(name) {
  return args.includes(name);
}

function getFlagValue(name, defaultValue) {
  const idx = args.indexOf(name);
  if (idx === -1 || idx + 1 >= args.length) return defaultValue;
  return args[idx + 1];
}

const port = parseInt(getFlagValue("--port", "9000"), 10);
const verbose = getFlag("--verbose");

// Smart charging injection flags
const multiPeriod = getFlag("--multi-period");
const cpMaxProfile = getFlag("--cp-max-profile");
const dynamicsTest = getFlag("--dynamics-test");

// Remote start/stop injection flags
const sendRemoteStart = getFlag("--send-remote-start");
const sendRemoteStop = getFlag("--send-remote-stop");
const remoteStopDelayMs = parseInt(getFlagValue("--remote-stop-delay-ms", "3000"), 10);

// Inbound CALL injection flags (sent after StartTransaction)
const sendGetCompositeSchedule = getFlag("--send-get-composite-schedule");
const sendClearChargingProfile = getFlag("--send-clear-charging-profile");

// Delayed injection flags (seconds after StartTransaction)
const getCompositeAfterSeconds = parseInt(getFlagValue("--get-composite-after-seconds", "0"), 10);
const clearAfterSeconds = parseInt(getFlagValue("--clear-after-seconds", "0"), 10);

// Drop-once flags for retry testing
const dropMeterValuesOnce = getFlag("--drop-meter-values-once");
const dropStopTransactionOnce = getFlag("--drop-stop-transaction-once");
const dropStartTransactionOnce = getFlag("--drop-starttransaction-once");

// CSV-based charging profile from real EV data
const csvProfilePath = getFlagValue("--csv-profile", null);

// Opt-in HTTP Basic auth on the WebSocket upgrade (D-05). Path to a flat JSON
// map of charge box identity → expected secret. Absent = today's behavior:
// no auth of any kind. Never a credential on the command line itself.
const requireBasicAuthPath =
  getFlagValue("--require-basic-auth", null) ?? process.env.MOCK_CSMS_BASIC_AUTH_FILE ?? null;

// ─── Helper Functions ────────────────────────────────────────────────────────

function isoNow() {
  return new Date().toISOString();
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function toText(data) {
  if (typeof data === "string") return data;
  if (Buffer.isBuffer(data)) return data.toString("utf-8");
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString("utf-8");
  return String(data);
}

let nextUniqueCounter = 1;
function nextUniqueId(prefix) {
  return `${prefix}-${nextUniqueCounter++}`;
}

// ─── CSV Profile Loader ───────────────────────────────────────────────────

function loadCsvProfile(csvPath) {
  const raw = readFileSync(csvPath, "utf-8");
  const lines = raw.split("\n").filter((l) => l.trim());
  if (lines.length < 2) throw new Error(`CSV too short: ${csvPath}`);

  // Parse header
  const header = lines[0].split(",").map((h) => h.trim());
  const epochIdx = header.indexOf("Epoch Time");
  const setpointIdx = header.indexOf("Current Setpoint");
  if (epochIdx === -1 || setpointIdx === -1) {
    throw new Error(`CSV missing required columns (Epoch Time, Current Setpoint): ${csvPath}`);
  }

  // Parse rows
  const rows = [];
  for (let i = 1; i < lines.length; i++) {
    const cols = lines[i].split(",");
    if (cols.length <= Math.max(epochIdx, setpointIdx)) continue;
    const epochMs = parseFloat(cols[epochIdx]);
    const setpoint = parseFloat(cols[setpointIdx]);
    if (isNaN(epochMs) || isNaN(setpoint)) continue;
    rows.push({ epochMs, setpoint });
  }

  if (rows.length === 0) throw new Error(`No valid data rows in CSV: ${csvPath}`);

  // Extract setpoint transitions (changes > 0.5A)
  const baseEpochMs = rows[0].epochMs;
  const periods = [{ startPeriod: 0, limit: rows[0].setpoint, numberPhases: 1 }];
  let lastSetpoint = rows[0].setpoint;

  for (const row of rows) {
    if (Math.abs(row.setpoint - lastSetpoint) > 0.5) {
      const elapsedS = Math.round((row.epochMs - baseEpochMs) / 1000);
      periods.push({ startPeriod: elapsedS, limit: row.setpoint, numberPhases: 1 });
      lastSetpoint = row.setpoint;
    }
  }

  const totalDurationS = Math.round((rows[rows.length - 1].epochMs - baseEpochMs) / 1000);
  console.log(`Loaded CSV profile: ${csvPath}`);
  console.log(`  ${rows.length} data rows, ${periods.length} periods, ${totalDurationS}s duration`);

  return periods;
}

let csvPeriods = null;
if (csvProfilePath) {
  csvPeriods = loadCsvProfile(csvProfilePath);
}

// ─── Charge box identity from the upgrade URL ────────────────────────────────

/**
 * Derive the charge box identity from an OCPP upgrade URL path.
 * Supports both `/ocpp16j/<id>` and `/<id>`.
 *
 * Shared by the connection handler and the Basic-auth gate so the two cannot
 * drift — the gate compares the Basic-auth username against this identity, and
 * a second parser would mean a connection could authenticate as one charge box
 * and be handled as another.
 */
function chargeBoxIdentityFromUrl(urlPath) {
  const pathParts = (urlPath || "/").split("/").filter(Boolean);
  if (pathParts.length >= 2 && pathParts[0] === "ocpp16j") {
    return decodeURIComponent(pathParts[1]);
  }
  if (pathParts.length >= 1) {
    return decodeURIComponent(pathParts[pathParts.length - 1]);
  }
  return "unknown";
}

// ─── Basic-auth gate (opt-in; D-05) ──────────────────────────────────────────

/**
 * Load the expected-credential map: a flat JSON object of charge box identity
 * to expected secret.
 *
 * Fail-closed in the `validateSiteLimitSchedule` house style — throw on the
 * first malformed field, naming the path and the offending KEY, never the
 * offending VALUE. An error string is the most likely place a secret escapes
 * into a log.
 */
export function loadBasicAuthFile(filePath) {
  let raw;
  try {
    raw = readFileSync(filePath, "utf-8");
  } catch (err) {
    throw new Error(`Cannot read basic-auth file ${filePath}: ${err.code ?? err.message}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Basic-auth file ${filePath} is not valid JSON.`);
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Basic-auth file ${filePath} must be a flat JSON object of charge box identity to secret ` +
        `(got ${Array.isArray(parsed) ? "an array" : parsed === null ? "null" : typeof parsed}).`,
    );
  }

  for (const [identity, secret] of Object.entries(parsed)) {
    if (typeof secret !== "string" || secret.length === 0) {
      throw new Error(
        `Basic-auth file ${filePath} has a non-string or empty secret for identity "${identity}".`,
      );
    }
  }
  return parsed;
}

/**
 * Constant-time string comparison. Length is compared first and leaks, which
 * is unavoidable and acceptable; the bytes themselves do not.
 */
function secretsMatch(a, b) {
  const bufA = Buffer.from(a, "utf-8");
  const bufB = Buffer.from(b, "utf-8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Build a `ws` `verifyClient` hook that refuses the upgrade with HTTP 401
 * unless the request carries an `Authorization: Basic` header whose decoded
 * `user:pass` matches the expected secret for the charge box identity in the
 * URL path.
 *
 * Only installed when an expected-credential map is supplied, so the mock's
 * default behavior — shared by every non-partner-CSMS protocol test — is untouched.
 *
 * `capturedUpgrades` records what arrived so an in-process test can decode it.
 * That is test-double behavior; it deliberately never reaches a log line. A
 * refusal logs the identity and a reason CATEGORY only — never the header
 * value, never the decoded secret.
 */
function makeBasicAuthVerifyClient(expectedCredentials, capturedUpgrades) {
  return (info, cb) => {
    const identity = chargeBoxIdentityFromUrl(info.req.url);
    const header = info.req.headers.authorization;
    capturedUpgrades.push({
      url: info.req.url || "/",
      identity,
      authorization: typeof header === "string" ? header : null,
    });

    const refuse = (reason) => {
      console.log(`Basic auth refused: ${identity} (reason=${reason})`);
      return cb(false, 401, "Unauthorized");
    };

    if (typeof header !== "string" || header.length === 0) return refuse("absent");
    if (!header.startsWith("Basic ")) return refuse("malformed");

    let decoded;
    try {
      decoded = Buffer.from(header.slice("Basic ".length), "base64").toString("utf-8");
    } catch {
      return refuse("malformed");
    }

    const sep = decoded.indexOf(":");
    if (sep === -1) return refuse("malformed");

    const user = decoded.slice(0, sep);
    const secret = decoded.slice(sep + 1);
    const expected = expectedCredentials[identity];
    // An unknown identity and a wrong secret are the same category on purpose:
    // distinguishing them tells a caller which charge box IDs are registered.
    if (typeof expected !== "string") return refuse("mismatch");
    if (user !== identity) return refuse("mismatch");
    if (!secretsMatch(secret, expected)) return refuse("mismatch");
    return cb(true);
  };
}

// ─── WebSocket Server ────────────────────────────────────────────────────────

/**
 * Start the mock CSMS.
 *
 * Exported as a factory so Vitest can start it in-process on a port-per-test
 * basis. The module boots a server on import ONLY when run directly as a
 * script.
 *
 * @param {object} [options]
 * @param {number} [options.port] listen port; defaults to the `--port` flag.
 * @param {Record<string,string>|null} [options.expectedCredentials] when
 *   supplied, the server demands HTTP Basic auth and returns 401 otherwise.
 *   When omitted the server behaves exactly as it always has.
 * @param {string|null} [options.basicAuthFile] path to a JSON expected-credential
 *   map; an alternative to passing the map directly. Defaults to the
 *   `--require-basic-auth` flag, then `MOCK_CSMS_BASIC_AUTH_FILE`.
 */
export function createMockCsmsServer(options = {}) {
  const listenPort = options.port ?? port;
  const basicAuthFile = options.basicAuthFile ?? requireBasicAuthPath;
  const expectedCredentials =
    options.expectedCredentials ?? (basicAuthFile ? loadBasicAuthFile(basicAuthFile) : null);
  const capturedUpgrades = [];

  const serverOptions = {
    port: listenPort,
    handleProtocols(protocols) {
      // Accept 'ocpp1.6' subprotocol if offered
      if (protocols.has("ocpp1.6")) return "ocpp1.6";
      return false;
    },
  };
  if (expectedCredentials) {
    serverOptions.verifyClient = makeBasicAuthVerifyClient(expectedCredentials, capturedUpgrades);
  }

  const wss = new WebSocketServer(serverOptions);
  wss.capturedUpgrades = capturedUpgrades;

  wss.on("listening", () => {
    console.log(`Mock CSMS listening on ws://0.0.0.0:${listenPort}`);
  });

  wss.on("connection", (ws, req) => {
  // Extract chargeBoxIdentity from URL path
  // Supports /ocpp16j/<id> or /<id>
  const chargeBoxIdentity = chargeBoxIdentityFromUrl(req.url);

  console.log(`Connection opened: ${chargeBoxIdentity} (from ${req.socket.remoteAddress})`);

  // ─── Per-connection state ────────────────────────────────────────────

  // Pending CALL tracking (CSMS → CP)
  const pendingSetCharging = new Set();
  const pendingClearCharging = new Set();
  const pendingComposite = new Set();
  const pendingRemoteStart = new Set();
  const pendingRemoteStop = new Set();
  const pendingTriggerMessage = new Set();

  // Session state
  let currentTransactionId = null;
  let sentRemoteStop = false;
  let bootAccepted = false;

  // Drop-once state per connection
  let droppedMeter = false;
  let droppedStop = false;
  let droppedStartTransaction = false;

  // Timer references for cleanup
  let clearTimer = null;
  let compositeTimer = null;
  let remoteStopTimer = null;

  // ─── Send frame helper ─────────────────────────────────────────────

  function sendFrame(frame) {
    const text = JSON.stringify(frame);
    if (verbose) console.log(`OUT [${Date.now()}]: ${text}`);
    try {
      ws.send(text);
    } catch (err) {
      console.error(`Error sending frame to ${chargeBoxIdentity}:`, err.message);
    }
  }

  // ─── Injection helpers ─────────────────────────────────────────────

  function maybeSendClear() {
    if (!sendClearChargingProfile && clearAfterSeconds <= 0) return;
    const uid = nextUniqueId(`csms-${chargeBoxIdentity}-clear`);
    pendingClearCharging.add(uid);
    sendFrame([2, uid, "ClearChargingProfile", { id: 1 }]);
    setTimeout(() => {
      if (pendingClearCharging.has(uid)) {
        pendingClearCharging.delete(uid);
      }
    }, 5000);
  }

  function maybeSendComposite() {
    if (!sendGetCompositeSchedule && getCompositeAfterSeconds <= 0) return;
    const uid = nextUniqueId(`csms-${chargeBoxIdentity}-composite`);
    pendingComposite.add(uid);
    sendFrame([2, uid, "GetCompositeSchedule", {
      connectorId: 1,
      duration: 300,
      chargingRateUnit: "A",
    }]);
    setTimeout(() => {
      if (pendingComposite.has(uid)) {
        pendingComposite.delete(uid);
      }
    }, 5000);
  }

  function maybeSendRemoteStop() {
    if (sentRemoteStop) return;
    if (currentTransactionId === null) return;
    sentRemoteStop = true;
    const uid = nextUniqueId(`csms-${chargeBoxIdentity}-remotestop`);
    pendingRemoteStop.add(uid);
    sendFrame([2, uid, "RemoteStopTransaction", {
      transactionId: currentTransactionId,
    }]);
    setTimeout(() => {
      if (pendingRemoteStop.has(uid)) {
        pendingRemoteStop.delete(uid);
      }
    }, 5000);
  }

  function maybeSendRemoteStart() {
    const uid = nextUniqueId(`csms-${chargeBoxIdentity}-remotestart`);
    pendingRemoteStart.add(uid);
    const payload = {
      connectorId: 1,
      idTag: "VCN-BENCH_TAG_001",
    };
    sendFrame([2, uid, "RemoteStartTransaction", payload]);
    setTimeout(() => {
      if (pendingRemoteStart.has(uid)) {
        pendingRemoteStart.delete(uid);
      }
    }, 5000);
  }

  // ─── Build charging profiles ───────────────────────────────────────

  function buildTxProfile() {
    if (csvPeriods) {
      console.log(`Sending CSV-based profile (${csvPeriods.length} periods) to ${chargeBoxIdentity}`);
      return {
        connectorId: 1,
        csChargingProfiles: {
          chargingProfileId: 1,
          transactionId: currentTransactionId,
          stackLevel: 0,
          chargingProfilePurpose: "TxProfile",
          chargingProfileKind: "Relative",
          chargingSchedule: {
            chargingRateUnit: "A",
            chargingSchedulePeriod: csvPeriods,
          },
        },
      };
    }

    if (dynamicsTest) {
      // 5-period dynamics test profile: varying current levels, ~15s transitions
      console.log(`Sending dynamics test profile to ${chargeBoxIdentity}`);
      return {
        connectorId: 1,
        csChargingProfiles: {
          chargingProfileId: 1,
          transactionId: currentTransactionId,
          stackLevel: 0,
          chargingProfilePurpose: "TxProfile",
          chargingProfileKind: "Relative",
          chargingSchedule: {
            chargingRateUnit: "A",
            chargingSchedulePeriod: [
              { startPeriod: 0, limit: 32, numberPhases: 1 },
              { startPeriod: 15, limit: 16, numberPhases: 1 },
              { startPeriod: 35, limit: 32, numberPhases: 1 },
              { startPeriod: 55, limit: 16, numberPhases: 1 },
              { startPeriod: 75, limit: 32, numberPhases: 1 },
            ],
          },
        },
      };
    }

    if (multiPeriod) {
      // Multi-period profile: 16A first period, 8A second period, transition at 15s
      return {
        connectorId: 1,
        csChargingProfiles: {
          chargingProfileId: 1,
          transactionId: currentTransactionId,
          stackLevel: 0,
          chargingProfilePurpose: "TxProfile",
          chargingProfileKind: "Relative",
          chargingSchedule: {
            chargingRateUnit: "A",
            chargingSchedulePeriod: [
              { startPeriod: 0, limit: 16, numberPhases: 1 },
              { startPeriod: 15, limit: 8, numberPhases: 1 },
            ],
          },
        },
      };
    }

    // Default single-period 16A profile
    return {
      connectorId: 1,
      csChargingProfiles: {
        chargingProfileId: 1,
        transactionId: currentTransactionId,
        stackLevel: 0,
        chargingProfilePurpose: "TxProfile",
        chargingProfileKind: "Relative",
        chargingSchedule: {
          chargingRateUnit: "A",
          chargingSchedulePeriod: [
            { startPeriod: 0, limit: 16, numberPhases: 1 },
          ],
        },
      },
    };
  }

  // ─── CALL handler (CP → CSMS) ─────────────────────────────────────

  function handleCall(uniqueId, action, payload) {
    switch (action) {
      case "BootNotification": {
        bootAccepted = true;
        sendFrame([3, uniqueId, {
          status: "Accepted",
          currentTime: isoNow(),
          interval: 300,
        }]);

        // If --send-remote-start, inject RemoteStartTransaction after BootNotification
        if (sendRemoteStart) {
          setTimeout(() => {
            maybeSendRemoteStart();
          }, 500);
        }

        break;
      }
      case "Authorize": {
        sendFrame([3, uniqueId, {
          idTagInfo: { status: "Accepted" },
        }]);
        break;
      }
      case "Heartbeat": {
        sendFrame([3, uniqueId, {
          currentTime: isoNow(),
        }]);
        break;
      }
      case "StatusNotification": {
        sendFrame([3, uniqueId, {}]);
        break;
      }
      case "StartTransaction": {
        // Drop the first StartTransaction response if enabled (for retry testing)
        if (dropStartTransactionOnce && !droppedStartTransaction) {
          droppedStartTransaction = true;
          console.log("Dropping first StartTransaction response for retry test");
          return;
        }

        const txId = Math.floor(Math.random() * 1000000) + 1;
        sendFrame([3, uniqueId, {
          transactionId: txId,
          idTagInfo: { status: "Accepted" },
        }]);

        // Send TxProfile via SetChargingProfile
        {
          const scpUniqueId = nextUniqueId(`csms-${chargeBoxIdentity}-scp`);
          currentTransactionId = txId;
          const scpPayload = buildTxProfile();
          // Update transactionId in the profile in case it was built before assignment
          if (scpPayload.csChargingProfiles) {
            scpPayload.csChargingProfiles.transactionId = txId;
          }
          pendingSetCharging.add(scpUniqueId);
          sendFrame([2, scpUniqueId, "SetChargingProfile", scpPayload]);
          setTimeout(() => {
            if (pendingSetCharging.has(scpUniqueId)) {
              pendingSetCharging.delete(scpUniqueId);
            }
          }, 5000);

          // If multi-period + cpMaxProfile, also send second SetChargingProfile
          if (cpMaxProfile && (multiPeriod || dynamicsTest)) {
            const scp2UniqueId = nextUniqueId(`csms-${chargeBoxIdentity}-scp2`);
            const scp2Payload = {
              connectorId: 1,
              csChargingProfiles: {
                chargingProfileId: 2,
                transactionId: txId,
                stackLevel: 1,
                chargingProfilePurpose: "TxProfile",
                chargingProfileKind: "Relative",
                chargingSchedule: {
                  chargingRateUnit: "A",
                  chargingSchedulePeriod: [
                    { startPeriod: 0, limit: 16, numberPhases: 1 },
                    { startPeriod: 15, limit: 8, numberPhases: 1 },
                  ],
                },
              },
            };
            pendingSetCharging.add(scp2UniqueId);
            sendFrame([2, scp2UniqueId, "SetChargingProfile", scp2Payload]);
            setTimeout(() => {
              if (pendingSetCharging.has(scp2UniqueId)) {
                pendingSetCharging.delete(scp2UniqueId);
              }
            }, 5000);
          }

          // If cp-max-profile, send a ChargePointMaxProfile with 20A
          if (cpMaxProfile) {
            const cpMaxUniqueId = nextUniqueId(`csms-${chargeBoxIdentity}-cpmax`);
            const cpMaxPayload = {
              connectorId: 0,
              csChargingProfiles: {
                chargingProfileId: 100,
                stackLevel: 0,
                chargingProfilePurpose: "ChargePointMaxProfile",
                chargingProfileKind: "Absolute",
                chargingSchedule: {
                  chargingRateUnit: "A",
                  chargingSchedulePeriod: [
                    { startPeriod: 0, limit: 20, numberPhases: 1 },
                  ],
                },
              },
            };
            pendingSetCharging.add(cpMaxUniqueId);
            sendFrame([2, cpMaxUniqueId, "SetChargingProfile", cpMaxPayload]);
            setTimeout(() => {
              if (pendingSetCharging.has(cpMaxUniqueId)) {
                pendingSetCharging.delete(cpMaxUniqueId);
              }
            }, 5000);
          }
        }

        // Schedule ClearChargingProfile and GetCompositeSchedule injections
        if (sendClearChargingProfile) {
          clearTimer = setTimeout(() => {
            maybeSendClear();
          }, 2000);
        }
        if (sendGetCompositeSchedule) {
          compositeTimer = setTimeout(() => {
            maybeSendComposite();
          }, 3000);
        }
        // New: delayed clear and composite schedule from CLI flags
        if (clearAfterSeconds > 0) {
          setTimeout(() => {
            maybeSendClear();
          }, clearAfterSeconds * 1000);
        }
        if (getCompositeAfterSeconds > 0) {
          setTimeout(() => {
            maybeSendComposite();
          }, getCompositeAfterSeconds * 1000);
        }

        // Store transactionId and schedule RemoteStopTransaction if enabled
        currentTransactionId = txId;
        if (sendRemoteStop && !sentRemoteStop) {
          remoteStopTimer = setTimeout(() => {
            maybeSendRemoteStop();
          }, remoteStopDelayMs);
        }

        break;
      }
      case "MeterValues": {
        // Drop the first MeterValues response if enabled
        if (dropMeterValuesOnce && !droppedMeter) {
          droppedMeter = true;
          console.log("Dropping first MeterValues response for retry test");
          return;
        }
        sendFrame([3, uniqueId, {}]);
        break;
      }
      case "StopTransaction": {
        // Drop the first StopTransaction response if enabled
        if (dropStopTransactionOnce && !droppedStop) {
          droppedStop = true;
          console.log("Dropping first StopTransaction response for retry test");
          return;
        }
        sendFrame([3, uniqueId, { idTagInfo: { status: "Accepted" } }]);
        break;
      }
      default: {
        sendFrame([4, uniqueId, "NotSupported", `Unsupported action: ${action}`, {}]);
        break;
      }
    }
  }

  // ─── WebSocket message handler ─────────────────────────────────────

  ws.on("message", (data) => {
    const receiveMs = Date.now();
    const text = toText(data);
    if (verbose) console.log(`IN [${receiveMs}]: ${text}`);

    const msg = safeJsonParse(text);
    if (!Array.isArray(msg)) {
      // Malformed / non-array frame
      return;
    }

    const type = msg[0];
    if (type === 2) {
      // CALL: [2, uniqueId, action, payload]
      const uniqueId = msg[1];
      const action = msg[2];
      const payload = msg[3];
      if (typeof uniqueId !== "string" || typeof action !== "string") return;
      handleCall(uniqueId, action, payload);
    } else if (type === 3) {
      // CALLRESULT: [3, uniqueId, payload]
      const uniqueId = msg[1];
      if (typeof uniqueId !== "string") return;
      // Handle CALLRESULT for SetChargingProfile
      if (pendingSetCharging.has(uniqueId)) {
        pendingSetCharging.delete(uniqueId);
        console.log(`Received CALLRESULT for SetChargingProfile: ${uniqueId}`);
        // Cancel timers and trigger injections early
        if (clearTimer) {
          clearTimeout(clearTimer);
          clearTimer = null;
        }
        if (compositeTimer) {
          clearTimeout(compositeTimer);
          compositeTimer = null;
        }
        maybeSendClear();
        maybeSendComposite();
      }
      // Handle CALLRESULT for ClearChargingProfile
      if (pendingClearCharging.has(uniqueId)) {
        pendingClearCharging.delete(uniqueId);
        console.log(`Received CALLRESULT for ClearChargingProfile: ${uniqueId}`);
      }
      // Handle CALLRESULT for GetCompositeSchedule
      if (pendingComposite.has(uniqueId)) {
        pendingComposite.delete(uniqueId);
        console.log(`Received CALLRESULT for GetCompositeSchedule: ${uniqueId}`);
      }
      // Handle CALLRESULT for RemoteStartTransaction
      if (pendingRemoteStart.has(uniqueId)) {
        pendingRemoteStart.delete(uniqueId);
        console.log(`Received CALLRESULT for RemoteStartTransaction: ${uniqueId}`);
      }
      // Handle CALLRESULT for TriggerMessage
      if (pendingTriggerMessage.has(uniqueId)) {
        pendingTriggerMessage.delete(uniqueId);
        console.log(`Received CALLRESULT for TriggerMessage: ${uniqueId}`);
      }
      // Handle CALLRESULT for RemoteStopTransaction
      if (pendingRemoteStop.has(uniqueId)) {
        pendingRemoteStop.delete(uniqueId);
        console.log(`Received CALLRESULT for RemoteStopTransaction: ${uniqueId}`);
      }
    } else if (type === 4) {
      // CALLERROR: [4, uniqueId, errorCode, description, details]
      const uniqueId = msg[1];
      const errorCode = msg[2];
      const description = msg[3];
      console.warn(`Received CALLERROR for ${uniqueId}: ${errorCode} - ${description}`);
      // Clean up any pending calls
      pendingSetCharging.delete(uniqueId);
      pendingClearCharging.delete(uniqueId);
      pendingComposite.delete(uniqueId);
      pendingRemoteStart.delete(uniqueId);
      pendingRemoteStop.delete(uniqueId);
      pendingTriggerMessage.delete(uniqueId);
    }
  });

  ws.on("close", (code, reason) => {
    console.log(`Connection closed: ${chargeBoxIdentity} (code=${code}, reason=${reason || "none"})`);
    // Clean up timers
    if (clearTimer) clearTimeout(clearTimer);
    if (compositeTimer) clearTimeout(compositeTimer);
    if (remoteStopTimer) clearTimeout(remoteStopTimer);
  });

  ws.on("error", (err) => {
    console.error(`WebSocket error for ${chargeBoxIdentity}:`, err.message);
  });
  });

  wss.on("error", (err) => {
    console.error("WebSocketServer error:", err.message);
    // Only fatal for the CLI. An in-process test owns its own lifecycle and
    // must not have the whole Vitest worker torn down under it.
    if (isMainModule) process.exit(1);
  });

  return wss;
}

// ─── Script entry point ──────────────────────────────────────────────────────

const isMainModule =
  typeof process.argv[1] === "string" &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (isMainModule) {
  createMockCsmsServer({ port });
}
