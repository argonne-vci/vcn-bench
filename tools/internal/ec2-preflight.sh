#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 18 HARDEN-03 — EC2 stack liveness preflight (D-13).
#
# Runs 5 checks against a running EC2 CitrineOS + Opti-VGI stack and exits 0
# only when every check is green.  Total runtime target: < 30s.
#
# Usage:
#   bash tools/internal/ec2-preflight.sh --host <ec2-ip> --key-name <path-to-key.pem>
#
# Decisions: D-13 (5-check breakdown, < 30s, gate for Phase 19 SCALE-01),
# D-08 amendment LOCKED 2026-06-18 (Check 4 is SSH+docker inspect, NOT HTTP),
# re-locked in Phase 18 D-13.
#
# ─── Critical maintenance note (LOCKED — Phase 17 D-08, Phase 18 D-13) ───────
# Check 4 (opti-vgi liveness) probes Docker container state via SSH, NOT an
# HTTP healthz-style endpoint.  vendor/opti-vgi/examples/citrineos/src/app.py
# runs a threading-based CLI process with NO Flask/FastAPI/HTTP server —
# there is no port to probe.  A previous version of D-08 in CONTEXT.md
# called for an HTTP healthz probe; that was amended 2026-06-18 based on a
# direct read of the upstream app.py source (Phase 17 D-08 amendment).
#
# Do NOT "fix" Check 4 back to any HTTP healthcheck path.  Such a fix would
# silently break the HARDEN-03 preflight — the HTTP probe would always fail
# because there is no HTTP server in app.py, so the preflight would never
# return PASS.  This constraint is LOCKED from Phase 17 D-08 and re-locked
# in Phase 18 D-13.
#
# See 18-RESEARCH.md §"Pattern 7: Opti-VGI Liveness Check via SSH (LOCKED)"
# for the source reference.
# ─────────────────────────────────────────────────────────────────────────────

set -euo pipefail

EC2_IP=""
KEY_PEM=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)      EC2_IP="$2"; shift 2 ;;
    --key-name)  KEY_PEM="$2"; shift 2 ;;
    *)           echo "Unknown flag: $1"; exit 1 ;;
  esac
done

[[ -z "$EC2_IP" || -z "$KEY_PEM" ]] && {
  echo "Usage: $0 --host <ec2-ip> --key-name <path-to-key.pem>"
  exit 1
}

SSH_OPTS=(
  -i "${KEY_PEM}"
  -o ConnectTimeout=10
  -o BatchMode=yes
  -o StrictHostKeyChecking=no
  -o LogLevel=ERROR
)

# SSH_CMD is a pre-quoted string for use inside eval-based check() calls.
# printf '%q' quotes the KEY_PEM path so eval re-splits it correctly even
# when the path contains spaces (WR-02 mitigation — plain ${SSH_OPTS[@]}
# expansion inside a double-quoted string loses quoting around the path).
SSH_CMD="ssh -i $(printf '%q' "${KEY_PEM}") -o ConnectTimeout=10 -o BatchMode=yes -o StrictHostKeyChecking=no -o LogLevel=ERROR"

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

echo "HARDEN-03 preflight — EC2 ${EC2_IP}..."

# Check 1: Hasura /healthz — graphql-engine publishes 8080 -> host 8090
# Called from operator laptop; no SSH needed.
check "Hasura /healthz (EC2:8090)" \
  "curl -sf --max-time 5 http://${EC2_IP}:8090/healthz"

# Check 2: CitrineOS REST API TCP port 8080
# Called from operator laptop; no SSH needed.
check "CitrineOS REST (EC2:8080)" \
  "nc -z -w 2 ${EC2_IP} 8080"

# Check 3: CitrineOS OCPP WebSocket TCP port 8092
# Called from operator laptop; no SSH needed.
check "CitrineOS OCPP (EC2:8092)" \
  "nc -z -w 2 ${EC2_IP} 8092"

# Check 4: opti-vgi container Running state via SSH+docker inspect (NOT HTTP).
# See header comment for why this MUST use docker inspect over SSH — app.py
# has no Flask/FastAPI server so there is no HTTP endpoint to probe.
# LOCKED constraint: Phase 17 D-08 amendment (2026-06-18), re-locked Phase 18 D-13.
check "opti-vgi container running (SSH docker inspect)" \
  "${SSH_CMD} ubuntu@${EC2_IP} \"docker inspect --format='{{.State.Running}}' optivgi-app 2>/dev/null\" | grep -q '^true\$'"

# Check 5: idTag VCN-BENCH_TAG_001 registered with concurrentTransaction=true.
# Mirrors tools/internal/local-stack-preflight.sh Check 5, but wrapped in SSH+docker exec.
check "idTag VCN-BENCH_TAG_001 (concurrentTransaction=true)" \
  "${SSH_CMD} ubuntu@${EC2_IP} \
     \"docker exec citrineos-postgresql psql -U citrine -d citrine -tAc \
       \\\"SELECT \\\\\\\"concurrentTransaction\\\\\\\" FROM \\\\\\\"Authorizations\\\\\\\" \
         WHERE \\\\\\\"idToken\\\\\\\"='VCN-BENCH_TAG_001';\\\" 2>/dev/null\" \
     | grep -q '^t\$'"

echo ""
if [[ $FAIL -eq 0 ]]; then
  echo "Preflight PASS ($PASS/5 checks green) — EC2 stack ready for Phase 19 scale run."
  exit 0
else
  echo "Preflight FAIL ($FAIL check(s) failed):"
  for name in "${FAILED_CHECKS[@]}"; do
    echo "  - $name"
  done
  exit 1
fi
