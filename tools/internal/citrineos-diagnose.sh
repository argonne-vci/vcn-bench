#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# tools/internal/citrineos-diagnose.sh — Phase 20 SCALE-FIX diagnostic snapshot.
#
# Single-command operator tool that captures the four CitrineOS RabbitMQ/AMQP
# bottleneck observables identified in 20-RESEARCH.md §Investigation
# Instrumentation, without manually crafting SSH+docker commands.
#
# Decisions: D-05 (investigation-first), D-09 (preflight gate awareness)
# Reference: .planning/phases/20-citrineos-scale-investigation-fix/20-RESEARCH.md
#            §Investigation Instrumentation
#
# Usage:
#   bash tools/internal/citrineos-diagnose.sh --host <ec2-ip> --key-name <path-to-key.pem> [--window <seconds>] [--dry-run]
#
# Per-observable failure reporting: if any SSH call fails, prints
#   [FAIL] Observable N: <name>  to stderr, continues collecting the
# remaining observables, and exits with the failure count (0 on full success).
#
# Script mirrors SSH_OPTS / SSH_CMD pattern from ec2-preflight.sh
# (20-PATTERNS.md §"Shared Patterns / SSH+docker command pattern").

set -euo pipefail

# ── Defaults ──────────────────────────────────────────────────────────────────

EC2_IP=""
KEY_PEM=""
WINDOW=30
DRY_RUN=0

# ── Flag parser ───────────────────────────────────────────────────────────────
# Mirrors ec2-preflight.sh lines 37-43.

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)      EC2_IP="$2";  shift 2 ;;
    --key-name)  KEY_PEM="$2"; shift 2 ;;
    --window)    WINDOW="$2";  shift 2 ;;
    --dry-run)   DRY_RUN=1;    shift ;;
    *)           echo "Unknown flag: $1"; exit 1 ;;
  esac
done

# ── Required-flag guard ───────────────────────────────────────────────────────
# Mirrors ec2-preflight.sh lines 45-48.

[[ -z "$EC2_IP" || -z "$KEY_PEM" ]] && {
  echo "Usage: $0 --host <ec2-ip> --key-name <path-to-key.pem> [--window <seconds>] [--dry-run]"
  echo ""
  echo "Required flags:"
  echo "  --host        EC2 public IP address"
  echo "  --key-name    Path to SSH private key (.pem)"
  echo ""
  echo "Optional flags:"
  echo "  --window      Docker logs window in seconds (default: 30)"
  echo "  --dry-run     Print SSH commands that would be issued; exit 0"
  exit 1
}

# ── Key-file existence check ──────────────────────────────────────────────────
# Mirrors ec2-deploy.sh pattern; checked BEFORE dry-run to surface path errors
# even in test mode (plan spec: "key-file check may fire first; either outcome
# is acceptable provided no live SSH attempt occurs").

[[ ! -f "$KEY_PEM" ]] && {
  echo "ERROR: key file $KEY_PEM not found"
  exit 1
}

# ── SSH options ───────────────────────────────────────────────────────────────
# Array form + pre-quoted SSH_CMD string EXACTLY as ec2-preflight.sh lines 50-62.

SSH_OPTS=(
  -i "${KEY_PEM}"
  -o ConnectTimeout=10
  -o BatchMode=yes
  -o StrictHostKeyChecking=no
  -o LogLevel=ERROR
)

# SSH_CMD is a pre-quoted string for use inside eval-based run_or_show() calls.
# printf '%q' quotes the KEY_PEM path so eval re-splits it correctly even when
# the path contains spaces (WR-02 mitigation).
SSH_CMD="ssh -i $(printf '%q' "${KEY_PEM}") -o ConnectTimeout=10 -o BatchMode=yes -o StrictHostKeyChecking=no -o LogLevel=ERROR"

# ── Per-observable tracking ───────────────────────────────────────────────────

OBS_OK=0
OBS_FAIL=0
FAILED_OBSERVABLES=()

# ── Helper: run_or_show ───────────────────────────────────────────────────────
# Wraps every SSH invocation.
# In dry-run mode: echoes the command to stdout and returns 0.
# In live mode: evals the command and returns its exit code.

run_or_show() {
  local cmd="$1"
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "$cmd"
    return 0
  fi
  eval "$cmd"
}

# ── Observable functions ──────────────────────────────────────────────────────
# Each function prints [OK] (stdout) or [FAIL] (stderr), updates counters,
# and CONTINUES to the next observable on failure (no early exit).
# Addresses MEDIUM review concern: per-observable failure visibility, no silent
# partial output (20-REVIEWS.md §Plan 02).

# Observable 1: RabbitMQ queue depth + consumer counts
# Source: 20-RESEARCH.md §Investigation Instrumentation item 1
observe_rabbitmq_queues() {
  local cmd="${SSH_CMD} ubuntu@${EC2_IP} \"docker exec citrineos-rabbitmq rabbitmqctl list_queues name messages consumers 2>/dev/null\""
  local output
  if output=$(run_or_show "$cmd" 2>&1); then
    echo "[OK] Observable 1: rabbitmq_queues"
    echo "$output"
    OBS_OK=$((OBS_OK + 1))
  else
    echo "[FAIL] Observable 1: rabbitmq_queues (exit $?)" >&2
    FAILED_OBSERVABLES+=("rabbitmq_queues")
    OBS_FAIL=$((OBS_FAIL + 1))
  fi
}

# Observable 2: CitrineOS "Call already in progress" error rate
# Counts occurrences of RetryMessageError or 'Call already in progress' in logs
# over the --window period, then reports count and per-second rate.
# Source: 20-RESEARCH.md §Investigation Instrumentation item 3
observe_call_in_progress_errors() {
  local cmd="${SSH_CMD} ubuntu@${EC2_IP} \"docker logs citrineos --since ${WINDOW}s 2>&1 | grep -cE 'Call already in progress|RetryMessageError' || true\""
  local output
  if output=$(run_or_show "$cmd" 2>&1); then
    echo "[OK] Observable 2: call_in_progress_errors"
    local count
    count=$(echo "$output" | tr -d '[:space:]')
    local rate
    rate=$(echo "scale=2; ${count:-0} / $WINDOW" | bc 2>/dev/null || echo "0")
    echo "  Count in last ${WINDOW}s: ${count:-0}"
    echo "  Rate: ${rate}/sec"
    OBS_OK=$((OBS_OK + 1))
  else
    echo "[FAIL] Observable 2: call_in_progress_errors (exit $?)" >&2
    FAILED_OBSERVABLES+=("call_in_progress_errors")
    OBS_FAIL=$((OBS_FAIL + 1))
  fi
}

# Observable 3: CitrineOS + RabbitMQ container CPU%
# Source: 20-RESEARCH.md §Investigation Instrumentation item 4
observe_container_cpu() {
  local cmd="${SSH_CMD} ubuntu@${EC2_IP} \"docker stats citrineos citrineos-rabbitmq --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}'\""
  local output
  if output=$(run_or_show "$cmd" 2>&1); then
    echo "[OK] Observable 3: container_cpu"
    echo "$output"
    OBS_OK=$((OBS_OK + 1))
  else
    echo "[FAIL] Observable 3: container_cpu (exit $?)" >&2
    FAILED_OBSERVABLES+=("container_cpu")
    OBS_FAIL=$((OBS_FAIL + 1))
  fi
}

# Observable 4: RabbitMQ heartbeat config in-effect (heartbeatInterval)
# Reads the current in-effect heartbeat interval from the CitrineOS container's
# compiled config file — same approach citrineos-init.sh uses to read
# maxConnectionsPerTenant from the same docker.js file.
# Baseline: 60s; after Plan 03 sed-patch: 180s (Plan 03 default).
# Source: 20-RESEARCH.md §Investigation Instrumentation item 4; 20-RESEARCH.md §A1
observe_heartbeat_config() {
  local cmd="${SSH_CMD} ubuntu@${EC2_IP} \"docker exec citrineos grep -oE 'heartbeatInterval: [0-9]+' /usr/local/apps/citrineos/Server/dist/config/envs/docker.js | head -1\""
  local output
  if output=$(run_or_show "$cmd" 2>&1); then
    echo "[OK] Observable 4: heartbeat_config"
    echo "  In-effect config: ${output:-'(not found — container may be rebuilding)'}"
    OBS_OK=$((OBS_OK + 1))
  else
    echo "[FAIL] Observable 4: heartbeat_config (exit $?)" >&2
    FAILED_OBSERVABLES+=("heartbeat_config")
    OBS_FAIL=$((OBS_FAIL + 1))
  fi
}

# ── Main flow ─────────────────────────────────────────────────────────────────

# Timestamped opening header — addresses Gemini review suggestion.
# Uses date -u to emit UTC in ISO-8601 with Z suffix so operator output can be
# correlated with run logs (which use the same UTC ISO format per project telemetry
# convention, see metrics.json "captured_at_iso" in collect-tier-metrics.sh).
echo "Phase 20 diagnostic — EC2 ${EC2_IP} (window=${WINDOW}s) @ $(date -u '+%Y-%m-%dT%H:%M:%SZ')"

# ── Dry-run mode ──────────────────────────────────────────────────────────────

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY-RUN] commands that would be issued:"
  echo ""
  echo "Observable 1 (rabbitmq_queues):"
  echo "  ${SSH_CMD} ubuntu@${EC2_IP} \"docker exec citrineos-rabbitmq rabbitmqctl list_queues name messages consumers 2>/dev/null\""
  echo ""
  echo "Observable 2 (call_in_progress_errors):"
  echo "  ${SSH_CMD} ubuntu@${EC2_IP} \"docker logs citrineos --since ${WINDOW}s 2>&1 | grep -cE 'Call already in progress|RetryMessageError' || true\""
  echo ""
  echo "Observable 3 (container_cpu):"
  echo "  ${SSH_CMD} ubuntu@${EC2_IP} \"docker stats citrineos citrineos-rabbitmq --no-stream --format 'table {{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}'\""
  echo ""
  echo "Observable 4 (heartbeat_config):"
  echo "  ${SSH_CMD} ubuntu@${EC2_IP} \"docker exec citrineos grep -oE 'heartbeatInterval: [0-9]+' /usr/local/apps/citrineos/Server/dist/config/envs/docker.js | head -1\""
  exit 0
fi

# ── Live mode: collect all 4 observables ─────────────────────────────────────
# Each observable continues on failure — collect the full picture in one run.

echo ""
observe_rabbitmq_queues
echo ""
observe_call_in_progress_errors
echo ""
observe_container_cpu
echo ""
observe_heartbeat_config
echo ""

# ── Summary block ─────────────────────────────────────────────────────────────
# Addresses MEDIUM review concern: per-observable failure visibility, summary
# block lists failed observable names so operator knows exactly which probes
# to investigate.

echo "Diagnostic snapshot complete: ${OBS_OK}/4 observables captured."

if [[ "$OBS_FAIL" -gt 0 ]]; then
  echo "Failed observables: ${FAILED_OBSERVABLES[*]}" >&2
  echo "Re-run with --dry-run to see the exact SSH commands; check SSH key, EC2 SG rules, and container state via 'docker ps' on the host." >&2
fi

exit "$OBS_FAIL"
