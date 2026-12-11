#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# tools/internal/collect-tier-metrics.sh — Phase 19 SCALE-02 post-tier metric capture.
#
# Orchestrates the 10-step capture sequence for one scale-ramp tier:
#   1.  Parse run ID from captured run engine stdout
#   2.  Parse handshake success/fail counts and compute success %
#   3.  Parse RSS peak from runtime_metrics.json
#   4.  Compute drift P50/P99 from schedulerDriftMs array in runtime_metrics.json
#   5.  Invoke vcn-bench audit CLI to produce per-action CSV + JSON
#   6.  Count SCP rows from audit CSV; compute SCP arrival rate per minute
#   7.  SSH: RabbitMQ backlog snapshot via rabbitmqctl list_queues
#   8.  SSH: Opti-VGI log excerpt via docker logs --since 2m
#   9.  Compute verdict (PASS / DEGRADED / FAIL) per D-16 thresholds
#  10.  Assemble metrics.json; print final summary
#
# Usage:
#   bash tools/internal/collect-tier-metrics.sh \
#     --host   <ec2-ip>        \
#     --key-name <key.pem>     \
#     --tier-dir <path>        \
#     --run-log  <path>        \
#     --vcn-count <N>
#
# SSH failures (Steps 7, 8) are non-fatal — they write [WARN] into the
# respective .txt file so that metrics.json is always produced.
#
# Script exits 0 on success.
# Script exits 1 on missing input flags or missing runtime_metrics.json.
#
# Decisions: D-11 (drift+RSS), D-12 (SCP arrival rate), D-13 (RabbitMQ),
# D-14 (Opti-VGI logs), D-16 (thresholds as readonly constants),
# D-17 (artifact layout).
#
# Pitfall mitigations:
#   P2: --run <full-path>/events.jsonl (never bare run-id)
#   P5: BELOW_CAP override for vcn_count <= 50
#   P6: grep "✓ Run ID:" | head -1 (avoid double-print)
#
# Security: all user-supplied vars passed in double-quotes; SSH uses array
# form so KEY_PEM is a single argv element (T-19-05 mitigate).
# ConnectTimeout=10 prevents SSH hang (T-19-07 mitigate).

set -euo pipefail

# ─── D-16 Threshold constants (no inline magic numbers) ─────────────────────

readonly DRIFT_P99_PASS_MS=500
readonly DRIFT_P99_DEGRADED_MS=2000
readonly HANDSHAKE_PASS_PCT=100
readonly HANDSHAKE_DEGRADED_PCT=90
readonly SCP_MIN_FOR_PASS=1

# Duration in seconds — matches D-03 session_duration_ms=120000
readonly DURATION_S=120

# ─── Repo root resolution (from local-optivgi-verify.sh lines 36-38) ────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

# ─── Flag defaults ────────────────────────────────────────────────────────────

EC2_IP=""
KEY_PEM=""
TIER_DIR=""
RUN_LOG=""
TIER_VCN_COUNT=""
CONCURRENCY=0

# ─── Flag parser (from ec2-preflight.sh lines 37-43) ─────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)        EC2_IP="$2";          shift 2 ;;
    --key-name)    KEY_PEM="$2";         shift 2 ;;
    --tier-dir)    TIER_DIR="$2";        shift 2 ;;
    --run-log)     RUN_LOG="$2";         shift 2 ;;
    --vcn-count)   TIER_VCN_COUNT="$2";  shift 2 ;;
    --concurrency) CONCURRENCY="$2";     shift 2 ;;
    *) echo "Unknown flag: $1"; exit 1 ;;
  esac
done

# ─── Required-flag guard ──────────────────────────────────────────────────────

if [[ -z "$EC2_IP" || -z "$KEY_PEM" || -z "$TIER_DIR" || -z "$RUN_LOG" || -z "$TIER_VCN_COUNT" ]]; then
  echo ""
  echo "Usage: $0 --host <ec2-ip> --key-name <key.pem> --tier-dir <path> --run-log <path> --vcn-count <N> [--concurrency <N>]"
  echo ""
  echo "Required flags:"
  echo "  --host        EC2 public IP address"
  echo "  --key-name    Path to SSH private key (.pem)"
  echo "  --tier-dir    Tier artifact directory (writable; metrics.json lands here)"
  echo "  --run-log     Path to captured vcn-bench run stdout"
  echo "  --vcn-count   VCN count for this tier (determines BELOW_CAP)"
  echo ""
  echo "Optional flags:"
  echo "  --concurrency Handshake concurrency used for this tier (default: 0 = not recorded)"
  echo ""
  exit 1
fi

# ─── Validate runtime_metrics.json exists (prerequisite) ─────────────────────

RUNTIME_METRICS_FILE="${TIER_DIR}/metrics/runtime_metrics.json"
if [[ ! -f "${RUNTIME_METRICS_FILE}" ]]; then
  echo "ERROR: ${RUNTIME_METRICS_FILE} not found." >&2
  echo "       Run 'npx tsx tools/vcn-bench.js run --scenario ... --out ${TIER_DIR}' first." >&2
  exit 1
fi

# ─── SSH options (array form — ec2-preflight.sh lines 50-62) ─────────────────
# Array form used for all direct ssh calls; KEY_PEM is a single argv element
# (T-19-05: no eval on user-controlled values, no string concatenation).

SSH_OPTS=(
  -i "${KEY_PEM}"
  -o ConnectTimeout=10
  -o BatchMode=yes
  -o StrictHostKeyChecking=no
  -o LogLevel=ERROR
)

# ─── compute_verdict function (19-RESEARCH.md §"Verdict Assignment in Shell") ─

compute_verdict() {
  local drift_p99="$1"
  local handshake_pct="$2"
  local scp_count="$3"
  local below_cap="$4"   # "true" for tiers 6 and 50

  # FAIL conditions (check in order: drift, handshake, SCP)
  if (( $(echo "$drift_p99 > $DRIFT_P99_DEGRADED_MS" | bc -l) )); then
    echo "FAIL"; return
  fi
  if (( $(echo "$handshake_pct < $HANDSHAKE_DEGRADED_PCT" | bc -l) )); then
    echo "FAIL"; return
  fi
  # SCP minimum: skip for below-cap tiers (Pitfall 5 mitigation)
  if [[ "$below_cap" != "true" && "$scp_count" -lt "$SCP_MIN_FOR_PASS" ]]; then
    echo "FAIL"; return
  fi

  # DEGRADED conditions
  if (( $(echo "$drift_p99 >= $DRIFT_P99_PASS_MS" | bc -l) )); then
    echo "DEGRADED"; return
  fi
  if (( $(echo "$handshake_pct < $HANDSHAKE_PASS_PCT" | bc -l) )); then
    echo "DEGRADED"; return
  fi

  echo "PASS"
}

# ─── BELOW_CAP detection (Pitfall 5 mitigation) ──────────────────────────────

BELOW_CAP=false
if [[ "$TIER_VCN_COUNT" -le 50 ]]; then
  BELOW_CAP=true
fi

# ─── Banner ───────────────────────────────────────────────────────────────────

echo ""
echo "┌──────────────────────────────────────────────────────────────┐"
echo "│  collect-tier-metrics.sh — Tier ${TIER_VCN_COUNT} VCN metric capture       │"
echo "└──────────────────────────────────────────────────────────────┘"
echo ""
echo "  Tier dir:  ${TIER_DIR}"
echo "  Run log:   ${RUN_LOG}"
echo "  Below cap: ${BELOW_CAP}"
echo ""

# ─── Step 1: Parse run ID from run log ───────────────────────────────────────
# Use head -1 — vcn-bench prints "✓ Run ID:" twice (Pitfall 6 mitigation).

echo "Step 1: Parse run ID from run log"
RUN_ID=$(grep "✓ Run ID:" "${RUN_LOG}" | head -1 | awk '{print $NF}')
if [[ -z "${RUN_ID}" ]]; then
  echo "  [WARN] Could not parse run ID from ${RUN_LOG}" >&2
  RUN_ID="unknown"
fi
echo "  Run ID: ${RUN_ID}"
echo ""

# ─── Step 2: Parse handshake counts ──────────────────────────────────────────
# Source: tools/vcn-bench.js line 350: "✓ Execution complete: N succeeded, M failed"

echo "Step 2: Parse handshake success/fail counts"
SUCCEEDED=$(grep "Execution complete:" "${RUN_LOG}" | grep -oP '\d+(?= succeeded)' | head -1 || echo "0")
FAILED=$(grep "Execution complete:"   "${RUN_LOG}" | grep -oP '\d+(?= failed)'    | head -1 || echo "0")
TOTAL=$((SUCCEEDED + FAILED))
if [[ "${TOTAL}" -gt 0 ]]; then
  HANDSHAKE_PCT=$(echo "scale=1; ${SUCCEEDED} * 100 / ${TOTAL}" | bc)
else
  HANDSHAKE_PCT=0
fi
echo "  Succeeded: ${SUCCEEDED}, Failed: ${FAILED}, Total: ${TOTAL}, Success: ${HANDSHAKE_PCT}%"
echo ""

# ─── Step 3: Parse RSS peak from runtime_metrics.json ────────────────────────

echo "Step 3: Parse RSS peak from runtime_metrics.json"
RSS_PEAK=$(jq '.summary.rss_mb.max' "${RUNTIME_METRICS_FILE}")
echo "  RSS peak: ${RSS_PEAK} MB"
echo ""

# ─── Step 4: Compute drift P50/P99 ───────────────────────────────────────────
# Source: 19-RESEARCH.md §"Computing Drift P50/P99 from runtime_metrics.json"

echo "Step 4: Compute drift P50/P99 from schedulerDriftMs array"
DRIFT_JSON=$(cat "${RUNTIME_METRICS_FILE}")
DRIFT_COUNT=$(echo "${DRIFT_JSON}" | jq '.summary.schedulerDriftMs | length')

if [[ "${DRIFT_COUNT}" -gt 0 ]]; then
  DRIFT_P50=$(echo "${DRIFT_JSON}" | jq '
    .summary.schedulerDriftMs | sort |
    .[(length * 0.5 | floor)]
  ')
  DRIFT_P99=$(echo "${DRIFT_JSON}" | jq '
    .summary.schedulerDriftMs | sort |
    .[(length * 0.99 | floor)]
  ')
else
  echo "  [WARN] schedulerDriftMs array is empty — setting drift to 0"
  DRIFT_P50=0
  DRIFT_P99=0
fi
echo "  Drift P50: ${DRIFT_P50}ms, P99: ${DRIFT_P99}ms (samples: ${DRIFT_COUNT})"
echo ""

# ─── Step 5: Run audit CLI ───────────────────────────────────────────────────
# Use full path to events.jsonl (Pitfall 2 mitigation — never bare run-id).
# Wrapped in set +e/PIPESTATUS pattern (from local-optivgi-verify.sh lines 61-68)
# because audit may exit non-zero on empty telemetry.

EVENTS_JSONL="${TIER_DIR}/telemetry/events.jsonl"
echo "Step 5: Run audit CLI"
echo "  Input:  ${EVENTS_JSONL}"
echo "  Output: ${TIER_DIR}/"

set +e
npx tsx "${REPO_ROOT}/tools/vcn-bench.js" audit \
  --run "${EVENTS_JSONL}" \
  --out "${TIER_DIR}" 2>&1
AUDIT_EXIT=${PIPESTATUS[0]}
set -e

if [[ ${AUDIT_EXIT} -ne 0 ]]; then
  echo "  [WARN] audit CLI exited ${AUDIT_EXIT} — no CSV produced; SCP_COUNT defaults to 0"
fi
echo ""

# ─── Step 6: Count SCP rows from audit CSV ───────────────────────────────────
# CSV has one row per action; first row is header. Use tail -n +2 to skip it.

echo "Step 6: Count SCP rows from audit CSV"
CSV_PATH=$(ls "${TIER_DIR}"/*.csv 2>/dev/null | head -1 || echo "")
SCP_COUNT=0
if [[ -f "${CSV_PATH}" ]]; then
  SCP_COUNT=$(tail -n +2 "${CSV_PATH}" | wc -l | tr -d ' ')
  echo "  CSV: ${CSV_PATH}"
else
  echo "  [INFO] No CSV found in ${TIER_DIR}/ — SCP count is 0"
fi
SCP_ARRIVAL_RATE=$(echo "scale=2; ${SCP_COUNT} / ${DURATION_S} * 60" | bc 2>/dev/null || echo "0")
echo "  SCP count: ${SCP_COUNT}, arrival rate: ${SCP_ARRIVAL_RATE}/min"
echo ""

# ─── Step 7: SSH RabbitMQ backlog snapshot ───────────────────────────────────
# Source: 19-PATTERNS.md §"SSH RabbitMQ snapshot"
# T-19-05: array form SSH so KEY_PEM is single argv element.
# T-19-07: ConnectTimeout=10 in SSH_OPTS.

echo "Step 7: RabbitMQ backlog snapshot (SSH)"
ssh "${SSH_OPTS[@]}" "ubuntu@${EC2_IP}" \
  "docker exec citrineos-rabbitmq rabbitmqctl list_queues name messages" \
  > "${TIER_DIR}/rabbitmq-snapshot.txt" 2>&1 || \
  echo "[WARN] RabbitMQ snapshot failed — SSH unreachable or container name mismatch" >> "${TIER_DIR}/rabbitmq-snapshot.txt"
echo "  Written: ${TIER_DIR}/rabbitmq-snapshot.txt"
echo ""

# ─── Step 8: SSH Opti-VGI log excerpt ────────────────────────────────────────
# Source: 19-PATTERNS.md §"SSH Opti-VGI log excerpt"
# Use set +e because grep exits 1 on no matching lines — not a failure.
# If the resulting file is empty (no timing lines), write Assumption A4 note.

echo "Step 8: Opti-VGI log excerpt (SSH)"
set +e
ssh "${SSH_OPTS[@]}" "ubuntu@${EC2_IP}" \
  "docker logs optivgi-app --since 2m 2>&1 | grep -i 'optim\|cycle\|dispatch\|elapsed'" \
  > "${TIER_DIR}/optivgi-log-excerpt.txt" 2>&1
OPTIVGI_EXIT=$?
set -e

if [[ ! -s "${TIER_DIR}/optivgi-log-excerpt.txt" ]]; then
  echo "# Opti-VGI cycle time: unobservable via logs at current log level (Assumption A4)" \
    > "${TIER_DIR}/optivgi-log-excerpt.txt"
fi
echo "  Written: ${TIER_DIR}/optivgi-log-excerpt.txt (exit=${OPTIVGI_EXIT})"
echo ""

# ─── Step 9: Compute verdict and reason ──────────────────────────────────────

echo "Step 9: Compute verdict"
VERDICT=$(compute_verdict "${DRIFT_P99}" "${HANDSHAKE_PCT}" "${SCP_COUNT}" "${BELOW_CAP}")

VERDICT_REASON="drift P99 ${DRIFT_P99}ms vs ${DRIFT_P99_PASS_MS}ms PASS / ${DRIFT_P99_DEGRADED_MS}ms DEGRADED; handshake ${HANDSHAKE_PCT}% (pass=${HANDSHAKE_PASS_PCT}% degraded=${HANDSHAKE_DEGRADED_PCT}%); SCPs ${SCP_COUNT} (below_cap=${BELOW_CAP})"

echo "  Verdict: ${VERDICT}"
echo "  Reason:  ${VERDICT_REASON}"
echo ""

# ─── below_cap note field (for metrics.json) ─────────────────────────────────

BELOW_CAP_NOTE=""
if [[ "${BELOW_CAP}" == "true" ]]; then
  # Compute peak demand: TIER_VCN_COUNT * 11.41 kW (Volkswagen_ID4_2023)
  PEAK_KW=$(echo "scale=1; ${TIER_VCN_COUNT} * 11.41" | bc)
  BELOW_CAP_NOTE="demand ${PEAK_KW} kW < 2520 kW cap; 0 SCPs expected"
fi

# ─── Snapshot availability flags ─────────────────────────────────────────────

RABBITMQ_AVAILABLE=false
OPTIVGI_AVAILABLE=false
if [[ -s "${TIER_DIR}/rabbitmq-snapshot.txt" ]] && \
   ! grep -q "\[WARN\]" "${TIER_DIR}/rabbitmq-snapshot.txt" 2>/dev/null; then
  RABBITMQ_AVAILABLE=true
fi
if [[ -s "${TIER_DIR}/optivgi-log-excerpt.txt" ]] && \
   ! grep -q "Assumption A4" "${TIER_DIR}/optivgi-log-excerpt.txt" 2>/dev/null; then
  OPTIVGI_AVAILABLE=true
fi

# ─── Step 10: Assemble metrics.json ──────────────────────────────────────────
# Source: 19-PATTERNS.md §"metrics.json assembly with jq"
# Idempotent: overwrites metrics.json on re-run (never appends).
# T-19-08: numeric fields come from jq/bc — no raw log content in JSON values.

echo "Step 10: Assemble metrics.json"

# Build below_cap_note JSON fragment
if [[ -n "${BELOW_CAP_NOTE}" ]]; then
  BELOW_CAP_NOTE_JSON="\"below_cap_note\": \"${BELOW_CAP_NOTE}\","
else
  BELOW_CAP_NOTE_JSON=""
fi

cat > "${TIER_DIR}/metrics.json" <<EOF
{
  "tier_vcn_count": ${TIER_VCN_COUNT},
  "run_id": "${RUN_ID}",
  "concurrency": ${CONCURRENCY},
  "duration_s": ${DURATION_S},
  "handshake_success_count": ${SUCCEEDED},
  "handshake_fail_count": ${FAILED},
  "handshake_success_pct": ${HANDSHAKE_PCT},
  "drift_p50_ms": ${DRIFT_P50},
  "drift_p99_ms": ${DRIFT_P99},
  "rss_peak_mb": ${RSS_PEAK},
  "scp_count": ${SCP_COUNT},
  "scp_arrival_rate_per_min": ${SCP_ARRIVAL_RATE},
  "rabbitmq_snapshot_available": ${RABBITMQ_AVAILABLE},
  "optivgi_log_available": ${OPTIVGI_AVAILABLE},
  ${BELOW_CAP_NOTE_JSON}
  "verdict": "${VERDICT}",
  "verdict_reason": "${VERDICT_REASON}",
  "thresholds": {
    "drift_p99_pass_ms": ${DRIFT_P99_PASS_MS},
    "drift_p99_degraded_ms": ${DRIFT_P99_DEGRADED_MS},
    "handshake_pass_pct": ${HANDSHAKE_PASS_PCT},
    "handshake_degraded_pct": ${HANDSHAKE_DEGRADED_PCT},
    "scp_min_for_pass": ${SCP_MIN_FOR_PASS}
  },
  "captured_at_iso": "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
}
EOF

echo "  Written: ${TIER_DIR}/metrics.json"
echo ""

# ─── Final summary (from ec2-teardown.sh lines 226-252 pattern) ──────────────

cat <<EOF
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Tier ${TIER_VCN_COUNT} VCN metrics captured.

  Verdict:       ${VERDICT}
  Drift P50/P99: ${DRIFT_P50}ms / ${DRIFT_P99}ms
  Handshake:     ${SUCCEEDED}/${TOTAL} (${HANDSHAKE_PCT}%)
  SCP count:     ${SCP_COUNT} (${SCP_ARRIVAL_RATE}/min)
  RSS peak:      ${RSS_PEAK} MB
  Below cap:     ${BELOW_CAP}

  Artifacts in: ${TIER_DIR}/
    metrics.json
    preflight-output.txt       (operator captures separately)
    rabbitmq-snapshot.txt
    optivgi-log-excerpt.txt
    ${RUN_ID}.csv
    ${RUN_ID}.json
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
EOF
