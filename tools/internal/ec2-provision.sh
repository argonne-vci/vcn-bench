#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 18 EC2-02 + HARDEN-01 — EC2-side Provisioning Script
#
# This script runs ON THE EC2 INSTANCE via:
#   ssh ubuntu@<ip> 'bash -s -- "$REPO_URL"' < tools/internal/ec2-provision.sh
#
# It is NOT meant to be run locally on the operator's machine.
# The REPO_URL is passed as $1 (positional arg) from ec2-deploy.sh.
#
# Steps performed:
#   1/7 — Install Docker CE + Compose plugin via official Docker apt repo
#   2/7 — Clone VCN-BENCH repo (vendor/opti-vgi is tracked as plain files, no submodule)
#   3/7 — Bootstrap Opti-VGI .env (Pitfall 7 mitigation — BEFORE compose up)
#   4/7 — docker compose up -d --wait (3 overlays: base + optivgi + ec2-hardening)
#   5/7 — Wait for healthy stack (citrineos + citrineos-postgresql)
#   6/7 — HARDEN-01: bash tools/internal/citrineos-init.sh --skip-reset --max-conn 2000 --heartbeat-s 180
#   7/7 — Verify containers running (existence guard)
#
# References:
#   RESEARCH.md §"Pattern 5" — Docker CE install on Ubuntu 24.04
#   RESEARCH.md §"Pattern 8" — plain git clone (vendor/ is tracked directly)
#   RESEARCH.md §"Pitfalls 3, 5, 7"
#   18-CONTEXT.md D-07 (Ubuntu 24.04 + apt Docker), D-11 (HARDEN-01 via citrineos-init.sh)

set -euo pipefail

# ── Positional arg: REPO_URL (passed from ec2-deploy.sh) ────────────────────
REPO_URL="${1:-}"
if [[ -z "$REPO_URL" ]]; then
  echo "ERROR: REPO_URL required as first positional arg."
  echo "  This script must be invoked via:"
  echo "  ssh ubuntu@<ip> 'bash -s -- <repo-url>' < tools/internal/ec2-provision.sh"
  exit 1
fi

# ── wait_for_healthy helper (copied verbatim from tools/internal/citrineos-init.sh) ───
wait_for_healthy() {
  local container="$1"
  local max_wait="${2:-120}"
  local elapsed=0
  echo -n "  Waiting for $container to be healthy"
  while [[ $elapsed -lt $max_wait ]]; do
    local status
    status=$(sudo docker inspect --format='{{.State.Health.Status}}' "$container" 2>/dev/null || echo "unknown")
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

# ── Header ───────────────────────────────────────────────────────────────────
echo ""
echo "┌──────────────────────────────────────────────────┐"
echo "│  EC2 Provisioning — Phase 18 EC2-02 + HARDEN-01  │"
echo "└──────────────────────────────────────────────────┘"
echo ""
echo "  REPO_URL: $REPO_URL"
echo ""

# ── Step 1/7: Install Docker CE + Compose plugin (apt) ───────────────────────
echo "Step 1/7: Install Docker CE + Compose plugin (apt)..."
echo "  Source: docs.docker.com/engine/install/ubuntu/ (Pattern 5)"
echo ""

sudo apt-get update -qq

sudo apt-get install -y -qq ca-certificates curl

sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg \
  -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

# ${UBUNTU_CODENAME} auto-detects 'noble' for Ubuntu 24.04 LTS
# shellcheck disable=SC2016
sudo tee /etc/apt/sources.list.d/docker.sources > /dev/null <<REPOEOF
Types: deb
URIs: https://download.docker.com/linux/ubuntu
Suites: $(. /etc/os-release && echo "${UBUNTU_CODENAME:-$VERSION_CODENAME}")
Components: stable
Architectures: $(dpkg --print-architecture)
Signed-By: /etc/apt/keyrings/docker.asc
REPOEOF

sudo apt-get update -qq

sudo apt-get install -y -qq \
  docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin

# Allow ubuntu user to run docker without sudo.
# Note: This takes effect AFTER a re-login. Within this single SSH session we
# use `sudo docker` for compose commands (Step 4) to avoid permission denied.
sudo usermod -aG docker ubuntu

echo "  Docker CE + docker-compose-plugin installed."
echo ""

# ── Step 2/7: Clone VCN-BENCH repo ──────────────────────────────────────────────
# vendor/opti-vgi is tracked as plain files (not a submodule) — plain git clone suffices.
echo "Step 2/7: Clone VCN-BENCH repo..."
echo "  git clone ${REPO_URL} /home/ubuntu/vcn-bench"
echo ""

git clone "${REPO_URL}" /home/ubuntu/vcn-bench
cd /home/ubuntu/vcn-bench

echo "  Clone complete. Working directory: $(pwd)"
echo ""

# ── Step 3/7: Bootstrap Opti-VGI .env (Pitfall 7) ───────────────────────────
echo "Step 3/7: Bootstrap Opti-VGI .env (Pitfall 7 — BEFORE docker compose up)..."
echo "  vendor/opti-vgi/examples/citrineos/.env is gitignored — must copy from example.env"
echo ""

if [[ ! -f "vendor/opti-vgi/examples/citrineos/example.env" ]]; then
  echo "ERROR: vendor/opti-vgi/examples/citrineos/example.env not found in cloned repo."
  exit 1
fi

EXAMPLE_ENV="vendor/opti-vgi/examples/citrineos/example.env"
TARGET_ENV="vendor/opti-vgi/examples/citrineos/.env"
cp "$EXAMPLE_ENV" "$TARGET_ENV"
echo "  Copied: $EXAMPLE_ENV → $TARGET_ENV"
echo ""

# ── Step 4/7: docker compose up -d --wait (3 overlays) ───────────────────────
# Pitfall 3: use 'docker compose' (v2 space syntax), NOT 'docker-compose' (v1 hyphen).
# Ubuntu 24.04 ships docker-compose-plugin; v1 is not installed.
#
# Use sudo because usermod -aG docker ubuntu requires re-login to take effect
# (we are in the same SSH session as the install). sudo grants docker socket access
# without requiring group re-login.
echo "Step 4/7: docker compose up -d --wait (3 overlays — base + optivgi + ec2-hardening)..."
echo ""

sudo docker compose -p vcn-bench \
  -f tools/internal/docker-compose.citrineos.yml \
  -f tools/internal/docker-compose.optivgi-overlay.yml \
  -f tools/internal/docker-compose.ec2-hardening.yml \
  up -d --wait

echo "  compose up --wait returned successfully."
echo ""

# ── Step 5/7: Wait for healthy stack ─────────────────────────────────────────
echo "Step 5/7: Wait for healthy stack (180s timeout per container)..."
echo ""

wait_for_healthy citrineos 180
wait_for_healthy citrineos-postgresql 180

echo ""

# ── Step 6/7: HARDEN-01 — citrineos-init.sh --skip-reset --max-conn 2000 --heartbeat-s 180 ──
# Pitfall 5 mitigation: citrineos-init.sh MUST run after every docker compose up.
# The maxConnectionsPerTenant patch (in the CitrineOS container filesystem) is
# ephemeral — it is lost if the container is recreated. --skip-reset preserves
# the stack lifecycle (compose up already owns it). --max-conn 2000 exceeds the
# HARDEN-01 floor of >= 1100 per 18-CONTEXT.md D-11.
# Phase 20 SCALE-FIX (Plan 03): --heartbeat-s 180 patches heartbeatInterval in docker.js
# to reduce OCPP CALL rate at 1000 VCNs by ~3x while keeping ghost-connection window to
# 3 minutes (per 20-REVIEWS.md HIGH concern — 300s creates a 5-minute window that risks
# correctness; 180s is the conservative midpoint of Gemini's 120s-180s range). Operator
# may pass --heartbeat-s 300 after Plan 04 Task 2 smoke-test confirms session safety.
# See 20-RESEARCH.md §A1 + 20-REVIEWS.md.
echo "Step 6/8: HARDEN-01 — bash tools/internal/citrineos-init.sh --skip-reset --max-conn 2000 --heartbeat-s 180..."
echo "  Pitfall 5: must run AFTER every docker compose up; --skip-reset = caller owns lifecycle."
echo ""

sudo bash tools/internal/citrineos-init.sh --skip-reset --max-conn 2000 --heartbeat-s 180

echo ""

# ── Step 7/8: Phase 20 source patches — C3b + B1-EXTEND ─────────────────────
# These patches are ephemeral (applied to the container layer via docker cp/exec)
# and are lost if the container is recreated. citrineos-patch.sh detects the
# already-patched state and is safe to re-run (idempotent).
# C3b: gates _hasConcurrentTransactions() on concurrentTransaction !== true
#      (eliminates one full-table Transactions scan per VCN per StartTransaction)
# B1-EXTEND: per-station AMQP consumer channel pool (eliminates head-of-line
#            blocking at 1000 VCNs; POOL_SIZE=20 connections)
echo "Step 7/8: Phase 20 source patches (C3b + B1-EXTEND) via citrineos-patch.sh..."
echo ""

sudo bash tools/internal/citrineos-patch.sh

echo ""

# ── Step 8/8: Verify containers running ──────────────────────────────────────
echo "Step 8/8: Verify containers running (existence guard)..."
echo ""

CRITICAL_CONTAINERS=("optivgi-app" "citrineos" "citrineos-postgresql")
ALL_RUNNING=1

for container in "${CRITICAL_CONTAINERS[@]}"; do
  if ! sudo docker inspect "$container" &>/dev/null; then
    echo "  ERROR: Container '$container' not found after provisioning."
    echo "  Check docker compose logs for startup failures:"
    echo "    sudo docker compose -p vcn-bench logs $container"
    ALL_RUNNING=0
  else
    RUNNING_STATE=$(sudo docker inspect --format='{{.State.Running}}' "$container" 2>/dev/null || echo "false")
    if [[ "$RUNNING_STATE" == "true" ]]; then
      echo "  [OK] $container is running"
    else
      echo "  [WARN] $container exists but is not running (state: $RUNNING_STATE)"
      ALL_RUNNING=0
    fi
  fi
done

echo ""

if [[ "$ALL_RUNNING" -eq 0 ]]; then
  echo "ERROR: One or more critical containers are not running."
  echo "  Run: sudo docker compose -p vcn-bench ps"
  echo "       sudo docker compose -p vcn-bench logs --tail=50"
  exit 1
fi

echo "Provisioning complete. Stack is up on EC2 with all Phase 20 patches applied."
echo "ec2-deploy.sh will print the public stack URLs once this SSH session returns."
