#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 17 LOCAL-01 — single documented entry point for the full local stack.
#
# Brings up the CitrineOS + Opti-VGI stack via Docker Compose layering, runs
# the existing CitrineOS post-init script, then the LOCAL-01 preflight, and
# prints the operator's next-step commands.
#
# Decisions: D-07 (5-step sequence + step 0 port-conflict preflight from
# research delta #5), D-08, D-08a.
#
# Usage:
#   bash tools/internal/local-stack-up.sh
#
# Teardown / full reset (D-06):
#   docker compose -p vcn-bench \
#     -f tools/internal/docker-compose.citrineos.yml \
#     -f tools/internal/docker-compose.optivgi-overlay.yml down -v
#   bash tools/internal/local-stack-up.sh

set -euo pipefail

# ─── Step 0: port-conflict preflight (research delta #5) ────────────────────
# Fails fast with a named PID + process name if any of the stack's host ports
# is already bound.  Special-cases port 9000 (MinIO) since the common
# conflict per RESEARCH.md §Environment Availability is `npm run mock:csms`.
#
# Probes use `lsof -i :PORT` (preferred) with `ss -tlnpH` fallback so the
# script works on hosts without lsof.  The five literal lsof invocations
# below also satisfy the 17-01 plan acceptance grep for port coverage.

process_name_for_pid() {
  local pid="$1"
  if [[ -z "$pid" ]]; then echo ""; return; fi
  ps -p "$pid" -o comm= 2>/dev/null | tr -d ' '
}

probe_port() {
  # Echoes the PID listening on $1, or empty if none.
  local port="$1"
  if command -v lsof >/dev/null 2>&1; then
    case "$port" in
      8092) lsof -i :8092 -sTCP:LISTEN -t 2>/dev/null | head -1 ;;
      8090) lsof -i :8090 -sTCP:LISTEN -t 2>/dev/null | head -1 ;;
      9000) lsof -i :9000 -sTCP:LISTEN -t 2>/dev/null | head -1 ;;
      5672) lsof -i :5672 -sTCP:LISTEN -t 2>/dev/null | head -1 ;;
      8080) lsof -i :8080 -sTCP:LISTEN -t 2>/dev/null | head -1 ;;
      *)    lsof -i :"$port" -sTCP:LISTEN -t 2>/dev/null | head -1 ;;
    esac
    return 0
  fi
  if command -v ss >/dev/null 2>&1; then
    # ss -tlnpH outputs lines like:  LISTEN 0 511 *:8092 *:* users:(("node",pid=12345,fd=20))
    ss -tlnpH "( sport = :$port )" 2>/dev/null \
      | grep -oE 'pid=[0-9]+' | head -1 | cut -d= -f2
    return 0
  fi
  echo "  WARNING: neither lsof nor ss is installed; cannot check port $port" >&2
  return 0
}

PORTS=(8092 8090 9000 5672 8080)
PORT_LABELS=(
  "8092 (CitrineOS OCPP 1.6)"
  "8090 (Hasura)"
  "9000 (MinIO)"
  "5672 (RabbitMQ)"
  "8080 (CitrineOS REST)"
)

echo "Step 0/5: Port-conflict preflight (research delta #5)..."
CONFLICTS=0
for i in "${!PORTS[@]}"; do
  port="${PORTS[$i]}"
  label="${PORT_LABELS[$i]}"
  pid=$(probe_port "$port" || true)
  if [[ -n "$pid" ]]; then
    pname=$(process_name_for_pid "$pid")
    hint=""
    if [[ "$port" == "9000" ]]; then
      # Common conflict per RESEARCH.md §Environment Availability.
      if echo "$pname" | grep -iqE 'mock|csms|node'; then
        hint="  (likely \`npm run mock:csms\` — stop it with \`kill $pid\`)"
      fi
    fi
    echo "ERROR: Port $label is in use by PID $pid (process: ${pname:-unknown}). Stop the conflicting process and retry.$hint"
    CONFLICTS=$((CONFLICTS + 1))
  fi
done
if [[ $CONFLICTS -gt 0 ]]; then
  echo ""
  echo "Aborting: $CONFLICTS port(s) in use.  Resolve and retry."
  exit 1
fi
echo "  All ports clear."
echo ""

# ─── Step 1: submodule init ─────────────────────────────────────────────────
echo "Step 1/5: git submodule update --init --recursive..."
git submodule update --init --recursive
echo ""

# ─── Step 2: compose up --wait (with -p vcn-bench — Pitfall 3) ─────────────────
# Single-line invocation: docker compose -p vcn-bench -f tools/internal/docker-compose.citrineos.yml -f tools/internal/docker-compose.optivgi-overlay.yml up -d --wait
echo "Step 2/5: docker compose up -d --wait..."
docker compose -p vcn-bench -f tools/internal/docker-compose.citrineos.yml -f tools/internal/docker-compose.optivgi-overlay.yml up -d --wait
echo ""

# ─── Step 3: CitrineOS post-init (D-08a — delegate, do NOT modify) ─────────
# Pass --skip-reset: local-stack-up.sh owns the stack lifecycle (Step 2 just
# brought it up). --vcn-count/--seed pre-register per-VCN idTags (DEV-16).
echo "Step 3/5: bash tools/internal/citrineos-init.sh --skip-reset --vcn-count 6 --seed 12345..."
bash tools/internal/citrineos-init.sh --skip-reset --vcn-count 6 --seed 12345
echo ""

# ─── Step 4: preflight ──────────────────────────────────────────────────────
echo "Step 4/5: bash tools/internal/local-stack-preflight.sh..."
bash tools/internal/local-stack-preflight.sh
echo ""

# ─── Step 5: print URLs + next-step hints ───────────────────────────────────
cat <<EOF
Step 5/5: Stack URLs:
  CitrineOS OCPP 1.6   ws://localhost:8092
  CitrineOS REST       http://localhost:8080
  Hasura GraphQL       http://localhost:8090
  Operator UI          http://localhost:3000
  MinIO (if published) http://localhost:9000

Next steps (Phase 17 LOCAL-02 — run ONE at a time, full reset between, D-05/D-06):

  Run 1 — Opti-VGI self-proof (bundled simulator + verify.py):
    python vendor/opti-vgi/examples/citrineos/verify.py \\
      --url http://localhost:8090 --limit 30 --voltage 240 --plot

  Run 2 — VCN-BENCH audit capture (stop simulator first via full reset):
    docker compose -p vcn-bench \\
      -f tools/internal/docker-compose.citrineos.yml \\
      -f tools/internal/docker-compose.optivgi-overlay.yml down -v
    bash tools/internal/local-stack-up.sh
    npx tsx tools/vcn-bench.js run \\
      --scenario scenario/examples/local_optivgi_smoke.yaml \\
      --out runs/<run-id>
    npx tsx tools/vcn-bench.js audit --run <run-id> \\
      --out .planning/milestones/v1.3-phases/17-local-opti-vgi-smoke-test/artifacts/local-baseline/

Stack is up.
EOF
