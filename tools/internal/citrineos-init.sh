#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# CitrineOS Post-Startup Initialization
#
# Automates the required configuration for a fresh CitrineOS run:
#   0. Wipe volumes (down -v) + restart — eliminates residual Transactions rows
#      that cause ConcurrentTx rejections in subsequent VCN-BENCH runs (DEV-17)
#   1. Patch docker.js inside container to raise maxConnectionsPerTenant
#   1.5 Patch docker.js inside container to increase heartbeatInterval (Phase 20 SCALE-FIX A1)
#   1.6 Deploy B1 patch — per-station AMQP consumer channels (Phase 20 SCALE-FIX B1)
#   2. Restart CitrineOS so the WS server picks up BOTH patched config values + B1
#   3. Register idTag VCN-BENCH_TAG_001 with concurrent transactions enabled
#   4. Verify OCPP 1.6 connectivity
#
# Usage:
#   bash tools/internal/citrineos-init.sh              # default: 2000 max connections, 180s heartbeat
#   bash tools/internal/citrineos-init.sh --max-conn 500
#   bash tools/internal/citrineos-init.sh --heartbeat-s 300
#
# Why maxConnectionsPerTenant patching is needed:
#   CitrineOS v1.8.3 hard-codes maxConnectionsPerTenant=1 in the compiled
#   docker.js config for both WS servers (OCPP 2.0.1 on 8081, OCPP 1.6 on
#   8092). There is no env var override mechanism — the config is read
#   directly from the JS file on every boot. The DB table
#   (ServerNetworkProfiles) is NOT consulted by the WS server constructor.
#
#   Fix: sed-patch the compiled docker.js to replace the hardcoded value,
#   then restart so the WS server constructor sees the new limit.
#
# Why heartbeatInterval patching is needed (Phase 20 SCALE-FIX A1):
#   CitrineOS v1.8.3 defaults heartbeatInterval to 60s in docker.js. At
#   1000 VCNs this generates ~16.7 Heartbeat OCPP CALLs/second through a
#   single shared RabbitMQ channel — the primary serialization bottleneck
#   identified in Phase 19 (2h16m wall-clock for 1000 VCNs). Raising to
#   180s reduces the steady-state OCPP CALL rate by 3x (~5.6/s) while
#   keeping the ghost-connection detection window to 3 minutes.
#
#   The env var override path (BOOTSTRAP_CITRINEOS_HEARTBEAT_INTERVAL) is
#   [ASSUMED] per 20-RESEARCH.md Open Question #1 and Pitfall 4 — the key
#   has not been empirically verified to take effect in CitrineOS v1.8.3.
#   An unverified env var could silently fail, leaving the operator believing
#   the fix was applied when CitrineOS still uses 60s. The sed-patch approach
#   is used here for the same reason as maxConnectionsPerTenant: same file,
#   same proven pattern, directly verifiable via post-patch grep.
#
# --heartbeat-s default 180s balances ghost-connection safety against OCPP
#   CALL-rate reduction (3x at 1000 VCNs). Pass --heartbeat-s 300 for
#   additional rate reduction (5x) after confirming session-completion safety
#   via single-VCN smoke test (Plan 04 Task 2). Per Gemini/GPT review
#   (20-REVIEWS.md, HIGH), 300s creates a 5-minute ghost-connection window
#   which trades performance for correctness; 180s is the conservative midpoint
#   of Gemini's recommended 120s-180s range. The flag remains operator-tunable.

set -euo pipefail

COMPOSE_FILE="tools/internal/docker-compose.citrineos.yml"
PG_CONTAINER="citrineos-postgresql"
CITRINEOS_CONTAINER="citrineos"
DB_USER="citrine"
DB_NAME="citrine"
MAX_CONN=2000
HEARTBEAT_S=180
IDTAG="VCN-BENCH_TAG_001"
DOCKER_JS="/usr/local/apps/citrineos/Server/dist/config/envs/docker.js"
VCN_COUNT_FLAG=0
VCN_SEED_FLAG=""
SKIP_RESET=0

# ── Parse arguments ──────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --max-conn) MAX_CONN="$2"; shift 2 ;;
    --heartbeat-s) HEARTBEAT_S="$2"; shift 2 ;;
    --vcn-count) VCN_COUNT_FLAG="$2"; shift 2 ;;
    --seed) VCN_SEED_FLAG="$2"; shift 2 ;;
    --skip-reset) SKIP_RESET=1; shift ;;
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

if [[ "$VCN_COUNT_FLAG" -gt 0 && -z "$VCN_SEED_FLAG" ]]; then
  echo "ERROR: --vcn-count requires --seed (must match scenario builder's seed)"
  exit 1
fi

# ── Helpers ──────────────────────────────────────────────────────────────────

psql_exec() {
  docker exec "$PG_CONTAINER" psql -U "$DB_USER" -d "$DB_NAME" -tAc "$1"
}

wait_for_healthy() {
  local container="$1"
  local max_wait="${2:-120}"
  local elapsed=0
  echo -n "  Waiting for $container to be healthy"
  while [[ $elapsed -lt $max_wait ]]; do
    local status
    status=$(docker inspect --format='{{.State.Health.Status}}' "$container" 2>/dev/null || echo "unknown")
    if [[ "$status" == "healthy" ]]; then
      echo " OK (${elapsed}s)"
      return 0
    fi
    echo -n "."
    sleep 2
    elapsed=$((elapsed + 2))
  done
  echo " TIMEOUT after ${max_wait}s"
  return 1
}

# ── Preflight ────────────────────────────────────────────────────────────────

echo ""
echo "┌──────────────────────────────────────────────────┐"
echo "│  CitrineOS Post-Startup Init                      │"
echo "└──────────────────────────────────────────────────┘"
echo ""

# ── Step 0: Wipe volumes + fresh stack ──────────────────────────────────────
#
# DEV-17 root cause: residual Transactions rows with isActive=true in the
# CitrineOS DB block subsequent VCN-BENCH StartTransaction calls with ConcurrentTx.
# This fires at the station-level check BEFORE idTag lookup — no code patch
# to VCN-BENCH or idTag handling can work around a tainted DB.
# Fix: wipe the postgres volume unconditionally before each smoke-test run.

if [[ "$SKIP_RESET" -eq 1 ]]; then
  echo "Step 0: Skipping volume wipe (--skip-reset passed; caller owns stack lifecycle)"
else
echo "Step 0: Wipe volumes + restart fresh stack (DEV-17 isolation fix)"
# Must cd to tools/ so compose resolves relative build contexts correctly,
# and must pass -p vcn-bench to match the project name used when the stack was
# originally brought up (labels confirm com.docker.compose.project=vcn-bench).
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
(cd "$SCRIPT_DIR" && docker compose -p vcn-bench -f docker-compose.citrineos.yml down -v --remove-orphans 2>&1 | tail -5)
echo "  Volumes wiped. Starting stack..."
# Start only the OCPP-required services; operator-ui requires a local image
# build and is not needed for protocol smoke tests.
(cd "$SCRIPT_DIR" && docker compose -p vcn-bench -f docker-compose.citrineos.yml up -d --no-build postgresql rabbitmq citrineos graphql-engine 2>&1 | tail -5)
echo "  Waiting for stack to become healthy..."
wait_for_healthy "$PG_CONTAINER" 120
wait_for_healthy "$CITRINEOS_CONTAINER" 120
echo ""
fi  # end of skip-reset else block

# Check containers are running
if ! docker inspect "$PG_CONTAINER" &>/dev/null; then
  echo "ERROR: PostgreSQL container '$PG_CONTAINER' not found."
  echo "  Run: docker compose -f $COMPOSE_FILE up -d --wait"
  exit 1
fi

if ! docker inspect "$CITRINEOS_CONTAINER" &>/dev/null; then
  echo "ERROR: CitrineOS container '$CITRINEOS_CONTAINER' not found."
  echo "  Run: docker compose -f $COMPOSE_FILE up -d --wait"
  exit 1
fi

wait_for_healthy "$CITRINEOS_CONTAINER" 120

# ── Step 1: Patch docker.js inside container ─────────────────────────────────

echo "Step 1: Patch maxConnectionsPerTenant → $MAX_CONN in docker.js"

# Check current value
CURRENT=$(docker exec "$CITRINEOS_CONTAINER" grep -c "maxConnectionsPerTenant: 1," "$DOCKER_JS" 2>/dev/null || echo "0")

if [[ "$CURRENT" == "0" ]]; then
  # Check if already patched
  PATCHED=$(docker exec "$CITRINEOS_CONTAINER" grep -o "maxConnectionsPerTenant: [0-9]*" "$DOCKER_JS" 2>/dev/null | head -1 || echo "NOT_FOUND")
  echo "  Current: $PATCHED"
  if echo "$PATCHED" | grep -q "$MAX_CONN"; then
    echo "  Already patched to $MAX_CONN — skipping"
  else
    echo "  WARNING: Unexpected value. Attempting patch anyway..."
    docker exec "$CITRINEOS_CONTAINER" sed -i "s/maxConnectionsPerTenant: [0-9]*/maxConnectionsPerTenant: $MAX_CONN/g" "$DOCKER_JS"
    echo "  Patched"
  fi
else
  echo "  Found $CURRENT occurrence(s) of maxConnectionsPerTenant: 1"
  docker exec "$CITRINEOS_CONTAINER" sed -i "s/maxConnectionsPerTenant: 1,/maxConnectionsPerTenant: $MAX_CONN,/g" "$DOCKER_JS"
  # Verify
  VERIFY=$(docker exec "$CITRINEOS_CONTAINER" grep -o "maxConnectionsPerTenant: [0-9]*" "$DOCKER_JS" 2>/dev/null | head -1)
  echo "  Patched → $VERIFY"
fi

# ── Step 1.5: Patch heartbeatInterval → $HEARTBEAT_S in docker.js ────────────
#
# Phase 20 SCALE-FIX A1 — reduces steady-state OCPP CALL rate at 1000 VCNs
# by 3x (60s → 180s: ~16.7/s → ~5.6/s) while keeping ghost-connection window
# to 3 minutes. See script header for env-var-override rationale (ASSUMED,
# unverified) and why the sed-patch approach is used instead.
#
# Idempotent: grep-then-skip mirrors the Step 1 pattern. Safe to re-run.

echo ""
echo "Step 1.5: Patch heartbeatInterval → $HEARTBEAT_S in docker.js (Phase 20 SCALE-FIX A1)"

CURRENT_HB=$(docker exec "$CITRINEOS_CONTAINER" grep -cE "heartbeatInterval: [0-9]+" "$DOCKER_JS" 2>/dev/null || echo "0")

if [[ "$CURRENT_HB" == "0" ]]; then
  echo "  WARNING: heartbeatInterval pattern not found in $DOCKER_JS — CitrineOS version may have changed file structure."
  echo "  Attempting patch anyway..."
fi

ALREADY_HB=$(docker exec "$CITRINEOS_CONTAINER" grep -oE "heartbeatInterval: [0-9]+" "$DOCKER_JS" 2>/dev/null | head -1 | awk '{print $2}' || echo "")

if [[ "$ALREADY_HB" == "$HEARTBEAT_S" ]]; then
  echo "  Already patched to $HEARTBEAT_S — skipping"
else
  echo "  Current: heartbeatInterval: ${ALREADY_HB:-<not found>} → patching to $HEARTBEAT_S"
  docker exec "$CITRINEOS_CONTAINER" sed -i "s/heartbeatInterval: [0-9]*/heartbeatInterval: $HEARTBEAT_S/g" "$DOCKER_JS"

  # Mandatory post-patch verification (addresses MEDIUM review concern from 20-REVIEWS.md:
  # sed against a compiled JS file can silently fail if CitrineOS version restructures
  # the file path or syntax. Non-zero exit on mismatch prevents proceeding to the restart
  # step with the fix un-applied — operator would otherwise believe 180s is active when
  # CitrineOS still uses the 60s default).
  OBSERVED=$(docker exec "$CITRINEOS_CONTAINER" grep -oE "heartbeatInterval: [0-9]+" "$DOCKER_JS" 2>/dev/null | head -1 | awk '{print $2}' || echo "")

  if [[ "$OBSERVED" != "$HEARTBEAT_S" ]]; then
    echo "" >&2
    echo "ERROR: heartbeatInterval patch failed to take effect in docker.js — CitrineOS version may have changed file structure." >&2
    echo "  Expected: heartbeatInterval: $HEARTBEAT_S" >&2
    echo "  Observed: ${OBSERVED:-no match}" >&2
    echo "  File:     $DOCKER_JS (inside container '$CITRINEOS_CONTAINER')" >&2
    echo "  Next:     Verify CitrineOS image tag; re-check 20-PATTERNS.md §docker-compose.ec2-hardening.yml;" >&2
    echo "            consider env-var override route (Open Question #1 in 20-RESEARCH.md)." >&2
    exit 1
  fi

  echo "  heartbeatInterval patch verified: $HEARTBEAT_S"
fi

# ── Step 1.6: Deploy B1 patch — per-station AMQP consumer channels ───────────
#
# Phase 20 SCALE-FIX B1 — patches CitrineOS v1.8.3 RabbitMqReceiver to create
# a dedicated amqplib.Channel per station for consume(), each with prefetch(1).
# This eliminates head-of-line blocking: a nack on one station's message no
# longer stalls all 1000 VCNs sharing the original single channel.
# Admin ops (assertExchange, assertQueue, bindQueue) keep using the shared
# _channel — only consume() uses the per-station channel.
#
# The patch file (tools/internal/citrineos-receiver-b1.js) must be present in the repo
# root. It is docker cp'd into the container at the compiled receiver path and
# verified by grep before the restart step.

echo ""
echo "Step 1.6: Deploy B1 patch (per-station AMQP consumer channels)"

RECEIVER_PATCH="tools/internal/citrineos-receiver-b1.js"
RECEIVER_DEST="/usr/local/apps/citrineos/02_Util/dist/queue/rabbit-mq/receiver.js"

# Resolve patch path relative to script location (works from repo root or tools/)
SCRIPT_DIR_B1="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
PATCH_ABS="$SCRIPT_DIR_B1/citrineos-receiver-b1.js"

if [[ ! -f "$PATCH_ABS" ]]; then
  echo "ERROR: B1 patch file not found at $PATCH_ABS" >&2
  echo "  Ensure tools/internal/citrineos-receiver-b1.js exists in the repository." >&2
  exit 1
fi

docker cp "$PATCH_ABS" "$CITRINEOS_CONTAINER":"$RECEIVER_DEST"

# Mandatory post-copy verification — confirms _stationChannels field is present
if ! docker exec "$CITRINEOS_CONTAINER" grep -q '_stationChannels' "$RECEIVER_DEST"; then
  echo "ERROR: B1 patch verification failed — _stationChannels not found in $RECEIVER_DEST" >&2
  echo "  The docker cp may have overwritten the wrong path or patch file is corrupt." >&2
  exit 1
fi

echo "  B1 patch deployed and verified (per-station AMQP channels active after restart)"

# ── Step 2: Update DB (belt-and-suspenders) ──────────────────────────────────

echo ""
echo "Step 2: Update ServerNetworkProfiles DB → $MAX_CONN"

DB_CURRENT=$(psql_exec "SELECT \"maxConnectionsPerTenant\" FROM \"ServerNetworkProfiles\" WHERE id = '4';" 2>/dev/null || echo "N/A")

if [[ "$DB_CURRENT" == "$MAX_CONN" ]]; then
  echo "  Already $MAX_CONN — skipping"
else
  psql_exec "UPDATE \"ServerNetworkProfiles\" SET \"maxConnectionsPerTenant\" = $MAX_CONN WHERE id = '4';" 2>/dev/null || true
  echo "  Updated: $DB_CURRENT → $MAX_CONN"
fi

# ── Step 3: Restart CitrineOS ────────────────────────────────────────────────

echo ""
echo "Step 3: Restart CitrineOS (WS server reads config at construction)"
docker restart "$CITRINEOS_CONTAINER"
echo "  Container restarted"
wait_for_healthy "$CITRINEOS_CONTAINER" 120

# ── Step 4: Verify the patch survived restart ────────────────────────────────
#
# Docker restart preserves the container filesystem (no re-create).
# Only `docker compose up --force-recreate` or `down + up` resets it.

echo ""
echo "Step 4: Verify patch survived restart"
POST_RESTART=$(docker exec "$CITRINEOS_CONTAINER" grep -o "maxConnectionsPerTenant: [0-9]*" "$DOCKER_JS" 2>/dev/null | head -1)
echo "  docker.js value: $POST_RESTART"

if echo "$POST_RESTART" | grep -q "$MAX_CONN"; then
  echo "  Patch intact"
else
  echo "  WARNING: Patch was lost! Container may have been recreated."
  echo "  Consider using a volume mount or custom image instead."
fi

# ── Step 5: Register idTag ───────────────────────────────────────────────────

echo ""
echo "Step 5: Register idTags"

# Register the shared idTag
EXISTING=$(psql_exec "SELECT COUNT(*) FROM \"Authorizations\" WHERE \"idToken\" = '$IDTAG';" 2>/dev/null || echo "0")

if [[ "$EXISTING" -gt 0 ]]; then
  echo "  $IDTAG: already registered"
else
  psql_exec "INSERT INTO \"Authorizations\" (\"idToken\", \"idTokenType\", \"cacheExpiryDateTime\", \"concurrentTransaction\", \"createdAt\", \"updatedAt\")
    VALUES ('$IDTAG', 'Central', NOW() + INTERVAL '10 years', true, NOW(), NOW())
    ON CONFLICT (\"idToken\", \"idTokenType\") DO NOTHING;"
  echo "  $IDTAG: registered"
fi

# Register per-VCN idTags — each VCN uses its own ID as idTag to avoid
# CitrineOS ConcurrentTx rejection (shared idTag only allows 1 active txn).
#
# NOTE: This ChargingStations-driven block is UNREACHABLE on cold-start
# (ChargingStations is empty until first BootNotification, which happens
# AFTER Authorize). Kept for warm/restart scenarios. For cold-start, use
# the --vcn-count/--seed derivation block below (Step 5b).
echo "  Registering per-VCN idTags from ChargingStations table..."
VCN_COUNT=$(psql_exec "SELECT COUNT(*) FROM \"ChargingStations\" WHERE id LIKE 'vcn_%';" 2>/dev/null || echo "0")
ALREADY=$(psql_exec "SELECT COUNT(*) FROM \"Authorizations\" WHERE \"idToken\" LIKE 'vcn_%';" 2>/dev/null || echo "0")

if [[ "$ALREADY" -ge "$VCN_COUNT" && "$VCN_COUNT" -gt 0 ]]; then
  echo "  $ALREADY VCN idTags already registered (${VCN_COUNT} stations) — skipping"
else
  psql_exec "INSERT INTO \"Authorizations\" (\"idToken\", \"idTokenType\", \"cacheExpiryDateTime\", \"concurrentTransaction\", \"createdAt\", \"updatedAt\")
    SELECT cs.id, 'Central', NOW() + INTERVAL '10 years', true, NOW(), NOW()
    FROM \"ChargingStations\" cs
    WHERE cs.id LIKE 'vcn_%'
      AND NOT EXISTS (SELECT 1 FROM \"Authorizations\" a WHERE a.\"idToken\" = cs.id);"
  NEW_COUNT=$(psql_exec "SELECT COUNT(*) FROM \"Authorizations\" WHERE \"idToken\" LIKE 'vcn_%';" 2>/dev/null || echo "?")
  echo "  Registered $NEW_COUNT VCN idTags"
fi

# ── Step 5b: Pre-register derivation-driven per-VCN idTags (DEV-16) ──────────
#
# Mirrors core/utils/ids.js generateVcnId(): vcn_<sha256('vcn_<seed>_<index>')[0:8]>
# Required for cold-start runs because the ChargingStations-driven block above
# is unreachable before first BootNotification, and Authorize is rejected for
# unregistered idTags. Validated against forensic evidence at seed=12345, N=6.

if [[ "$VCN_COUNT_FLAG" -gt 0 ]]; then
  echo ""
  echo "Step 5b: Pre-register $VCN_COUNT_FLAG derivation-driven per-VCN idTags (seed=$VCN_SEED_FLAG)"
  REGISTERED=0
  for ((i=0; i<VCN_COUNT_FLAG; i++)); do
    hash=$(printf 'vcn_%s_%d' "$VCN_SEED_FLAG" "$i" | sha256sum | cut -c1-8)
    vcn_id="vcn_$hash"
    psql_exec "INSERT INTO \"Authorizations\" (\"idToken\", \"idTokenType\", \"cacheExpiryDateTime\", \"concurrentTransaction\", \"createdAt\", \"updatedAt\")
      VALUES ('$vcn_id', 'Central', NOW() + INTERVAL '10 years', true, NOW(), NOW())
      ON CONFLICT (\"idToken\", \"idTokenType\") DO NOTHING;" >/dev/null
    REGISTERED=$((REGISTERED + 1))
  done
  TOTAL_VCN=$(psql_exec "SELECT COUNT(*) FROM \"Authorizations\" WHERE \"idToken\" LIKE 'vcn_%';")
  echo "  Pre-registered $REGISTERED derivation-driven VCN idTags (table now: $TOTAL_VCN total vcn_* rows)"
fi

# ── Step 5c: Register VCNs with Opti-VGI (Phase 21) ─────────────────────────
#
# Calls optivgi-register-vcns.sh to:
#   1. Compute VCN IDs (same SHA-256 derivation as Step 5b / core/utils/ids.js)
#   2. Write STATION_IDS + CONN_XXXXX_* + SITE_POWER_LIMIT_KW to vendor/.env
#      (idempotent bracketed section + atomic mv)
#   3. Restart optivgi-app container to pick up new env vars
#   4. Seed Hasura Evses table for all VCNs
#
# Decisions: D-06 (this Step 5c addition), D-07 (CONN_XX_* required — verified
#   from citrineos.py::_build_connector_configs() and get_evs() source).
#
# Phase 20 failure mode this fixes: example.env had only 6 CONN_XX_* entries
#   (CONN_01..CONN_06). Even though STATION_IDS was updated to 1000 VCN IDs,
#   citrineos.py::get_evs() skips every station not in connector_configs, which
#   is built solely from CONN_XX_ENERGY_NEEDED_KWH env vars. Result: 994/1000
#   VCNs ran uncurtailed. This step ensures all VCN_COUNT stations are registered.

if [[ "$VCN_COUNT_FLAG" -gt 0 ]]; then
  echo ""
  echo "Step 5c: Register $VCN_COUNT_FLAG VCNs with Opti-VGI (optivgi-register-vcns.sh)"

  SCRIPT_DIR_OPT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

  bash "$SCRIPT_DIR_OPT/optivgi-register-vcns.sh" \
    --vcn-count "$VCN_COUNT_FLAG" \
    --seed "$VCN_SEED_FLAG" \
    --site-cap-kw 2520
fi

# ── Step 6: Verify OCPP 1.6 connectivity ────────────────────────────────────

echo ""
echo "Step 6: Verify OCPP 1.6 connectivity"
echo ""

if command -v npx &>/dev/null; then
  npx tsx tools/internal/citrineos-verify.ts --url ws://localhost:8092 --timeout 15
else
  echo "  npx not found — skipping verification"
  echo "  Run manually: npx tsx tools/internal/citrineos-verify.ts"
fi

# ── Summary ──────────────────────────────────────────────────────────────────

echo ""
echo "┌──────────────────────────────────────────────────┐"
echo "│  Init Complete                                    │"
echo "├──────────────────────────────────────────────────┤"
echo "│  docker.js patched: maxConnectionsPerTenant=$MAX_CONN"
echo "│  docker.js patched: heartbeatInterval=$HEARTBEAT_S (verified post-patch)"
echo "│  B1 patch: per-station AMQP channels (verified in container)"
echo "│  idTag: $IDTAG (concurrent=true)"
echo "│  OCPP 1.6: ws://localhost:8092"
echo "├──────────────────────────────────────────────────┤"
echo "│  NOTE: Patch survives docker restart but NOT     │"
echo "│  docker compose down/up. Re-run this script      │"
echo "│  after recreating containers.                    │"
echo "├──────────────────────────────────────────────────┤"
echo "│  Scale test:                                      │"
echo "│  npx tsx tools/vcn-bench.js scale-test \\            │"
echo "│    --vcns 1000 --duration 30 \\                   │"
echo "│    --csms ws://localhost:8092                     │"
echo "└──────────────────────────────────────────────────┘"
echo ""
