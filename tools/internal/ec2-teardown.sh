#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 18 EC2-03 — single-command teardown.
#
# Snapshots docker logs + pg_dump to local disk per D-14, then terminates the
# EC2 instance per D-15. Cost rate ($0.384/hr m6i.2xlarge us-east-1) — update
# the RATE variable below if it changes.
#
# Snapshot payload (D-16): docker service logs + postgres dump only.
# No journald, no syslog. Covers the failure modes most likely in 1000-VCN
# scale tests (RabbitMQ saturation, CitrineOS OOM, Postgres deadlock).
#
# Snapshot directory lands on local disk at ./ec2-snapshots/<timestamp>/ (D-14).
# No S3 — simpler, no AWS permissions setup required.
#
# Security note: postgres-dump.sql may contain CitrineOS auth data (idTokens).
# Treat the snapshot directory as sensitive. Operator owns local-disk hygiene.
#
# Usage:
#   bash tools/internal/ec2-teardown.sh \
#     --host <ec2-public-ip> \
#     --key-name <path-to-key.pem> \
#     --instance-id <i-xxx> \
#     --region <region> \
#     [--security-group-id <sg-xxx>]
#
# ─── Anti-patterns to avoid ─────────────────────────────────────────────────
# - Do NOT delete the security group BEFORE aws ec2 wait instance-terminated.
#   Terminating first, then waiting, then deleting SG is the correct order.
# - Do NOT use 'aws ec2 wait instance-running' — that only checks OS state.
#   instance-terminated is the correct wait command after terminate-instances.
# ────────────────────────────────────────────────────────────────────────────

set -euo pipefail

# ─── Flag defaults ───────────────────────────────────────────────────────────

EC2_IP=""
KEY_PEM=""
INSTANCE_ID=""
REGION=""
SG_ID=""

# ─── Flag parser ─────────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --host)               EC2_IP="$2";       shift 2 ;;
    --key-name)           KEY_PEM="$2";      shift 2 ;;
    --instance-id)        INSTANCE_ID="$2";  shift 2 ;;
    --region)             REGION="$2";       shift 2 ;;
    --security-group-id)  SG_ID="$2";        shift 2 ;;
    *) echo "Unknown flag: $1"; exit 1 ;;
  esac
done

# ─── Validate required flags ─────────────────────────────────────────────────

if [[ -z "$EC2_IP" || -z "$KEY_PEM" || -z "$INSTANCE_ID" || -z "$REGION" ]]; then
  echo ""
  echo "Usage: $0 --host <ip> --key-name <key.pem> --instance-id <i-xxx> --region <region> [--security-group-id <sg-xxx>]"
  echo ""
  echo "Required flags:"
  echo "  --host              EC2 public IP address"
  echo "  --key-name          Path to SSH private key (.pem)"
  echo "  --instance-id       EC2 instance ID (i-xxxxxxxxxxxxxxxx)"
  echo "  --region            AWS region (e.g., us-east-1)"
  echo ""
  echo "Optional flags:"
  echo "  --security-group-id Per-deploy security group ID to delete after termination"
  echo ""
  exit 1
fi

# ─── Constants ───────────────────────────────────────────────────────────────

RATE=0.384  # m6i.2xlarge us-east-1 on-demand rate
TIMESTAMP=$(date +%Y%m%dT%H%M%S)
SNAPSHOT_DIR="./ec2-snapshots/${TIMESTAMP}"

# SSH option array for safe quoting across all SSH calls
SSH_OPTS=(-i "${KEY_PEM}" -o ConnectTimeout=10 -o BatchMode=yes -o StrictHostKeyChecking=no -o LogLevel=ERROR)

# Container names to snapshot (D-16: docker service logs only)
# Names derived from docker-compose.citrineos.yml + docker-compose.optivgi-overlay.yml
CONTAINERS=(
  "citrineos"              # CitrineOS Node OCPP server
  "optivgi-app"            # Opti-VGI Python optimization engine
  "citrineos-rabbitmq"     # RabbitMQ AMQP broker
  "citrineos-postgresql"   # PostgreSQL database
  "citrineos-hasura"       # Hasura GraphQL engine
)

# ─── Banner ──────────────────────────────────────────────────────────────────

echo ""
echo "┌────────────────────────────────────────────────────┐"
echo "│  Phase 18 EC2-03 — Teardown + Snapshot              │"
echo "└────────────────────────────────────────────────────┘"
echo ""
echo "  Instance:  ${INSTANCE_ID}"
echo "  Host:      ${EC2_IP}"
echo "  Region:    ${REGION}"
echo "  Snapshot:  ${SNAPSHOT_DIR}"
echo ""

# ─── Create snapshot directory ───────────────────────────────────────────────

mkdir -p "${SNAPSHOT_DIR}/logs"
echo "Created snapshot directory: ${SNAPSHOT_DIR}/logs/"
echo ""

# ─── Step 1/4: Snapshot docker service logs ──────────────────────────────────
#
# Captures last 100000 log lines per container via SSH into individual .log
# files. Per-container failures (missing container, stopped service) are
# non-fatal — log a warning and continue so subsequent containers and the
# termination step are not blocked.

echo "Step 1/4: Snapshot docker service logs to ${SNAPSHOT_DIR}/logs/"
for container in "${CONTAINERS[@]}"; do
  if ssh "${SSH_OPTS[@]}" "ubuntu@${EC2_IP}" \
       "docker logs --tail 100000 ${container} 2>&1" \
       > "${SNAPSHOT_DIR}/logs/${container}.log" 2>/dev/null; then
    echo "  [OK]   ${container}.log"
  else
    echo "  [WARN] ${container} not running or no logs — skipped"
  fi
done
echo ""

# ─── Step 2/4: PostgreSQL dump ───────────────────────────────────────────────
#
# Streams pg_dump stdout over SSH to local disk. Non-fatal on failure —
# the dump failure is logged and teardown continues. A partial or missing dump
# is less important than ensuring the EC2 instance is terminated.

echo "Step 2/4: pg_dump citrine database → ${SNAPSHOT_DIR}/postgres-dump.sql"
set +e
ssh "${SSH_OPTS[@]}" "ubuntu@${EC2_IP}" \
  "docker exec citrineos-postgresql pg_dump -U citrine citrine" \
  > "${SNAPSHOT_DIR}/postgres-dump.sql"
PG_RC=$?
set -e
if [[ $PG_RC -eq 0 ]]; then
  echo "  [OK]   postgres-dump.sql"
else
  echo "  [WARN] pg_dump exited ${PG_RC} — dump may be incomplete; proceeding with teardown"
fi
echo ""

# ─── Step 3/4: Terminate instance ───────────────────────────────────────────
#
# Terminates the instance BEFORE the cost estimate so that a cost-estimate
# failure (e.g. aws describe-instances error, non-portable date -d on macOS)
# does not abort the script under set -e with the instance still running.
#
# 'aws ec2 wait instance-terminated' polls until the instance reaches the
# terminated state (up to 10 min / 40 × 15s polls).
#
# NOTE: Do not skip the wait — the optional security group deletion (Step 5)
# MUST happen after termination to avoid "DependencyViolation" errors.

echo "Step 3/4: Terminate instance ${INSTANCE_ID}"
aws ec2 terminate-instances --instance-ids "${INSTANCE_ID}" --region "${REGION}" >/dev/null
echo "  Terminate request sent. Waiting for instance-terminated state..."
aws ec2 wait instance-terminated --instance-ids "${INSTANCE_ID}" --region "${REGION}"
echo "  Instance terminated."
echo ""

# ─── Step 4/4: Cost estimate (informational — instance already terminated) ───
#
# Derives elapsed hours from the AWS-reported LaunchTime and the current
# wall clock. Multiplies by the m6i.2xlarge on-demand rate from the RATE
# constant above.
#
# Wrapped in set +e so that AWS CLI failures or non-portable date -d (macOS)
# do not abort the script. The instance is already terminated at this point,
# so a cost-estimate failure is purely informational.

echo "Step 4/4: Cost estimate (informational — instance already terminated)"
INSTANCE_HOURS="unknown"
COST="unknown"
set +e
LAUNCH_EPOCH=$(aws ec2 describe-instances \
  --instance-ids "${INSTANCE_ID}" \
  --region "${REGION}" \
  --query 'Reservations[0].Instances[0].LaunchTime' \
  --output text 2>/dev/null | xargs -I{} date -d {} +%s 2>/dev/null)
if [[ -n "$LAUNCH_EPOCH" && "$LAUNCH_EPOCH" =~ ^[0-9]+$ ]]; then
  NOW_EPOCH=$(date +%s)
  ELAPSED_SECS=$(( NOW_EPOCH - LAUNCH_EPOCH ))
  INSTANCE_HOURS=$(echo "scale=2; ${ELAPSED_SECS} / 3600" | bc)
  COST=$(echo "scale=2; ${INSTANCE_HOURS} * ${RATE}" | bc)
  echo "  Elapsed: ${INSTANCE_HOURS} hours. Estimated cost this cycle: \$${COST}"
else
  echo "  [WARN] Could not compute cost estimate (LaunchTime unavailable or date -d not supported on this platform)."
fi
set -e
echo ""

# ─── Step 5 (optional): Security group cleanup ───────────────────────────────
#
# If --security-group-id was provided (per-deploy SG created by ec2-deploy.sh),
# delete it now that the instance is confirmed terminated.
# DependencyViolation is avoided because instance-terminated wait completed above.
#
# If omitted, print a reminder to delete manually.

if [[ -n "${SG_ID}" ]]; then
  echo "Step 5/4: Delete security group ${SG_ID}"
  aws ec2 delete-security-group --group-id "${SG_ID}" --region "${REGION}"
  echo "  Security group deleted."
else
  echo "Note: --security-group-id not provided."
  echo "  If ec2-deploy.sh created a per-deploy security group, delete it manually:"
  echo "  aws ec2 delete-security-group --group-id <sg-xxx> --region ${REGION}"
fi
echo ""

# ─── Final summary ───────────────────────────────────────────────────────────

cat <<EOF
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
Teardown complete.

  Instance:      ${INSTANCE_ID} — TERMINATED
  Elapsed:       ${INSTANCE_HOURS} hours
  Estimated $:   \$${COST}

  Snapshot directory:
    ${SNAPSHOT_DIR}/
      logs/citrineos.log
      logs/optivgi-app.log
      logs/citrineos-rabbitmq.log
      logs/citrineos-postgresql.log
      logs/citrineos-hasura.log
      postgres-dump.sql

Next steps:
  1. Keep the snapshot directory as your evidence record for this run, if needed.
  2. Delete the snapshot directory when no longer needed (may contain sensitive
     CitrineOS auth data — see postgres-dump.sql idTokens).
━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━
EOF
