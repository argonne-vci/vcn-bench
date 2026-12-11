#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 17 LOCAL-01 — full stack liveness preflight.
#
# Runs 5 checks against the local CitrineOS + Opti-VGI stack and exits 0
# only when every check is green.  Total runtime: < 10s.
#
# Decisions: D-08 (5-check shape), D-08a (citrineos-init.sh stays
# CitrineOS-specific — this script does NOT modify it, only verifies).
#
# ─── Critical maintenance note (research delta #1) ──────────────────────────
# Check 4 (opti-vgi liveness) probes Docker container state, NOT an HTTP
# healthz-style endpoint.  vendor/opti-vgi/examples/citrineos/src/app.py
# runs a threading-based CLI process with NO Flask/FastAPI/HTTP server —
# there is no port to probe.  A previous version of D-08 in CONTEXT.md
# called for an HTTP healthz probe; that was amended 2026-06-18 based on a
# direct read of the upstream app.py source.  Do NOT "fix" Check 4 back to
# any HTTP healthcheck path;
# such a fix would silently invalidate the LOCAL-01 success criterion (the
# probe would always fail, so a passing preflight would be impossible).
# See 17-RESEARCH.md §"Pattern 3: Preflight Check Shape" -> "Critical
# finding" for the source reference.
# ────────────────────────────────────────────────────────────────────────────

set -euo pipefail

PASS=0
FAIL=0
FAILED_CHECKS=()

check() {
  local name="$1"
  local cmd="$2"
  if eval "$cmd" >/dev/null 2>&1; then
    echo "  [PASS] $name"
    PASS=$((PASS + 1))
  else
    echo "  [FAIL] $name"
    FAIL=$((FAIL + 1))
    FAILED_CHECKS+=("$name")
  fi
}

echo "Phase 17 LOCAL-01 preflight — checking local stack health..."

# Check 1: Hasura /healthz — graphql-engine publishes 8080 -> host 8090
check "Hasura /healthz (localhost:8090)" \
  "curl -sf --max-time 3 http://localhost:8090/healthz"

# Check 2: CitrineOS REST API TCP port 8080
check "CitrineOS REST (localhost:8080)" \
  "nc -z -w 2 localhost 8080"

# Check 3: CitrineOS OCPP WebSocket TCP port 8092
check "CitrineOS OCPP (localhost:8092)" \
  "nc -z -w 2 localhost 8092"

# Check 4: opti-vgi container Running state (docker liveness — NOT HTTP).
# See header comment for why this is a docker-state probe.
check "opti-vgi container running (docker inspect)" \
  "docker inspect --format='{{.State.Running}}' optivgi-app 2>/dev/null | grep -q '^true$'"

# Check 5: idTag VCN-BENCH_TAG_001 registered with concurrentTransaction=true.
# Pattern lifted from tools/internal/citrineos-init.sh (psql_exec helper).
check "idTag VCN-BENCH_TAG_001 (concurrentTransaction=true)" \
  "docker exec citrineos-postgresql psql -U citrine -d citrine -tAc \
     \"SELECT \\\"concurrentTransaction\\\" FROM \\\"Authorizations\\\" \
       WHERE \\\"idToken\\\"='VCN-BENCH_TAG_001';\" 2>/dev/null | grep -q '^t$'"

echo ""
if [[ $FAIL -eq 0 ]]; then
  echo "Preflight PASS ($PASS/$((PASS + FAIL)) checks green)"
  exit 0
else
  echo "Preflight FAIL ($FAIL check(s) failed):"
  for name in "${FAILED_CHECKS[@]}"; do
    echo "  - $name"
  done
  exit 1
fi
