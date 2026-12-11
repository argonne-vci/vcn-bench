#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 18 EC2-02 — EC2 Deploy Orchestrator
#
# Decisions implemented: D-02 (operator IP /32 security group), D-03 (ports 8080/8090/15672),
# D-04 (port 22 SSH), D-05 (existing key pair + --key-name flag), D-06 (full lifecycle owner),
# D-07 (Ubuntu 24.04 LTS AMI dynamic lookup), D-08 (--i-have-budget-approval human gate),
# D-09 (default m6i.2xlarge), D-11 (HARDEN-01 via ec2-provision.sh Step 6).
# Phase 20 (Plan 03) D-11 + D-09: ec2-provision.sh now passes --heartbeat-s 180 to
# citrineos-init.sh (conservative default per 20-REVIEWS.md HIGH concern; tunable to 300
# after Plan 04 Task 2 smoke test); this script's Step 10 summary lists the Phase 20 fix items.
#
# Sizing: m6i.2xlarge, ~$0.384/hr us-east-1 on-demand
# Teardown: tools/internal/ec2-teardown.sh
# Human gate flag: --i-have-budget-approval
#
# IMPORTANT: This script will NOT auto-terminate on errors after run-instances.
# If provisioning fails after the EC2 instance is launched, the instance remains
# running. Use tools/internal/ec2-teardown.sh --instance-id <i-xxx> to terminate manually.
# The operator decides when to tear down — this script does not destroy work.
#
# Usage:
#   bash tools/internal/ec2-deploy.sh \
#     --key-name <aws-key-pair-name> \
#     --region <aws-region> \
#     --key-pem <path/to/key.pem> \
#     --i-have-budget-approval
#
# Optional:
#   --instance-type <type>   (default: m6i.2xlarge)
#   --repo-url <url>         (default: git remote get-url origin)
#
# Security note: security group rules are scoped to caller's /32 IP
# (auto-detected via curl https://ifconfig.me). If your IP changes,
# re-run or manually update the security group.
# StrictHostKeyChecking=no is used (TOFU risk — acceptable for single-operator
# ephemeral EC2 use; document in script header for future maintainers).

set -euo pipefail

# ── Defaults ────────────────────────────────────────────────────────────────
INSTANCE_TYPE="m6i.2xlarge"
KEY_NAME=""
KEY_PEM=""
REGION=""
REPO_URL=""
OPERATOR_IP="${OPERATOR_IP:-}"
BUDGET_APPROVAL=0
TIMESTAMP=$(date +%Y%m%dT%H%M%S)

# ── Pre-scan for --i-have-budget-approval (must fire early for human gate) ───
for arg in "$@"; do
  [[ "$arg" == "--i-have-budget-approval" ]] && BUDGET_APPROVAL=1
done

# ── Flag parser ──────────────────────────────────────────────────────────────
while [[ $# -gt 0 ]]; do
  case "$1" in
    --key-name)        KEY_NAME="$2";      shift 2 ;;
    --key-pem)         KEY_PEM="$2";       shift 2 ;;
    --region)          REGION="$2";        shift 2 ;;
    --instance-type)   INSTANCE_TYPE="$2"; shift 2 ;;
    --repo-url)        REPO_URL="$2";      shift 2 ;;
    --i-have-budget-approval) shift ;;  # already captured above
    *) echo "Unknown option: $1"; exit 1 ;;
  esac
done

# ── Step 0/10: Human gate — MUST run before any AWS resource creation ────────
echo "Step 0/10: Budget approval gate..."
echo ""

if [[ "$BUDGET_APPROVAL" -eq 0 ]]; then
  ACCOUNT_ID=$(aws sts get-caller-identity --query Account --output text 2>/dev/null || echo "UNKNOWN")
  echo "ERROR: Missing --i-have-budget-approval flag."
  echo ""
  echo "  Instance type:   ${INSTANCE_TYPE} (8 vCPU / 32 GB RAM)"
  echo "  Estimated cost:  ~\$0.384/hr (us-east-1 on-demand)"
  echo "  AWS account:     ${ACCOUNT_ID}"
  echo "  Region:          ${REGION:-<not set — pass --region>}"
  echo ""
  echo "Re-run with --i-have-budget-approval to launch."
  echo "Example:"
  echo "  bash tools/internal/ec2-deploy.sh \\"
  echo "    --key-name <aws-key-pair-name> \\"
  echo "    --region <region> \\"
  echo "    --key-pem <path/to/key.pem> \\"
  echo "    --i-have-budget-approval"
  exit 1
fi

echo "  Budget approval confirmed."
echo ""

# ── Step 1/10: Required flag validation ─────────────────────────────────────
echo "Step 1/10: Validating required flags..."

if [[ -z "$KEY_NAME" || -z "$KEY_PEM" || -z "$REGION" ]]; then
  echo ""
  echo "ERROR: Missing required flags."
  echo ""
  echo "Usage: bash tools/internal/ec2-deploy.sh \\"
  echo "  --key-name <aws-key-pair-name> \\"
  echo "  --region <aws-region> \\"
  echo "  --key-pem <path/to/key.pem> \\"
  echo "  [--instance-type <type>] \\"
  echo "  [--repo-url <url>] \\"
  echo "  --i-have-budget-approval"
  exit 1
fi

if [[ ! -f "$KEY_PEM" ]]; then
  echo "ERROR: key file $KEY_PEM not found. Check --key-pem path."
  exit 1
fi

# Default REPO_URL from git remote if not specified
if [[ -z "$REPO_URL" ]]; then
  REPO_URL=$(git remote get-url origin 2>/dev/null | sed 's|^.*@||' | sed 's|^//||' | sed 's|:.*@|@|' || echo "")
  # For public repos: strip embedded credentials from URL
  REPO_URL_CLEAN=$(git remote get-url origin 2>/dev/null | sed 's|://[^@]*@|://|' || echo "")
  if [[ -n "$REPO_URL_CLEAN" ]]; then
    REPO_URL="$REPO_URL_CLEAN"
  fi
  if [[ -z "$REPO_URL" ]]; then
    echo "ERROR: --repo-url not provided and could not auto-detect from git remote."
    echo "  Pass --repo-url <url> explicitly."
    exit 1
  fi
  echo "  Repo URL (auto-detected): $REPO_URL"
fi

echo "  key-name:      $KEY_NAME"
echo "  key-pem:       $KEY_PEM"
echo "  region:        $REGION"
echo "  instance-type: $INSTANCE_TYPE"
echo "  repo-url:      $REPO_URL"
echo ""

# ── SSH options array ────────────────────────────────────────────────────────
SSH_OPTS=(
  -i "${KEY_PEM}"
  -o ConnectTimeout=10
  -o BatchMode=yes
  -o StrictHostKeyChecking=no
  -o ServerAliveInterval=30
  -o LogLevel=ERROR
)

# ── Step 2/10: Discover operator public IP ───────────────────────────────────
echo "Step 2/10: Detecting operator public IP..."

if [[ -z "$OPERATOR_IP" ]]; then
  OPERATOR_IP=$(curl -sf https://ifconfig.me 2>/dev/null || curl -sf https://api.ipify.org 2>/dev/null || echo "")
fi
if [[ -z "$OPERATOR_IP" ]]; then
  echo "ERROR: Could not detect operator public IP via https://ifconfig.me or https://api.ipify.org"
  echo "  Check internet connectivity. If behind a proxy, set OPERATOR_IP manually:"
  echo "    export OPERATOR_IP=<your-public-ip>"
  exit 1
fi

echo "  Operator IP: ${OPERATOR_IP}/32 (will be used for all security group rules)"
echo ""

# ── Step 3/10: Resolve Ubuntu 24.04 LTS AMI dynamically ─────────────────────
echo "Step 3/10: Resolving latest Ubuntu 24.04 LTS AMI (owner: 099720109477)..."

# GovCloud regions use a different Canonical owner ID and image path
if [[ "${REGION}" == us-gov-* ]]; then
  AMI_OWNER="513442679011"
  AMI_NAME_PATTERN="ubuntu-pro-server/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-pro-server-*"
else
  AMI_OWNER="099720109477"
  AMI_NAME_PATTERN="ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"
fi

AMI_ID=$(aws ec2 describe-images \
  --owners "${AMI_OWNER}" \
  --filters \
    "Name=name,Values=${AMI_NAME_PATTERN}" \
    "Name=root-device-type,Values=ebs" \
    "Name=virtualization-type,Values=hvm" \
  --query 'sort_by(Images, &CreationDate)[-1].ImageId' \
  --output text \
  --region "${REGION}" 2>/dev/null || echo "")

if [[ -z "$AMI_ID" || "$AMI_ID" == "None" ]]; then
  echo "ERROR: No Ubuntu 24.04 AMI found in region ${REGION}."
  echo "  Check that the region is valid and that you have aws ec2 describe-images access."
  exit 1
fi

echo "  AMI: $AMI_ID"
echo ""

# ── Step 4/10: Create per-deploy security group ──────────────────────────────
echo "Step 4/10: Creating security group (5 ports, /32 ingress)..."

SG_NAME="vcn-bench-csms-${TIMESTAMP}"
SG_DESC="VCN-BENCH CSMS access - Phase 18 EC2-02 - ${OPERATOR_IP}/32"

SG_ID=$(aws ec2 create-security-group \
  --group-name "${SG_NAME}" \
  --description "${SG_DESC}" \
  --query 'GroupId' \
  --output text \
  --region "${REGION}")

echo "  Security group: $SG_ID ($SG_NAME)"

# Register ERR trap now that we have an SG_ID to reference.
# If any subsequent step fails (instance launch, provisioning, SSH timeout, etc.),
# print targeted cleanup commands so the operator can remove the orphaned resources
# without having to remember what was created (WR-03 mitigation).
# Note: the instance variable may not be set yet when the trap fires — the 'If
# only SG was created' branch handles that case.
trap 'echo ""; echo "DEPLOY FAILED. Cleanup guidance:"; echo "  If instance was launched:"; echo "    bash tools/internal/ec2-teardown.sh --host <EC2_IP> --key-name ${KEY_PEM} --instance-id <INSTANCE_ID> --region ${REGION} --security-group-id ${SG_ID}"; echo "  If only the security group was created (no instance launched):"; echo "    aws ec2 delete-security-group --group-id ${SG_ID} --region ${REGION}"' ERR

# Authorize all 5 ports in one call (RESEARCH.md §"Pattern 3")
# Ports: 22 (SSH), 8080 (CitrineOS REST), 8090 (Hasura), 8092 (OCPP 1.6), 15672 (RabbitMQ mgmt)
aws ec2 authorize-security-group-ingress \
  --group-id "${SG_ID}" \
  --ip-permissions \
    "IpProtocol=tcp,FromPort=22,ToPort=22,IpRanges=[{CidrIp=${OPERATOR_IP}/32,Description=SSH}]" \
    "IpProtocol=tcp,FromPort=8080,ToPort=8080,IpRanges=[{CidrIp=${OPERATOR_IP}/32,Description=CitrineOS-REST}]" \
    "IpProtocol=tcp,FromPort=8090,ToPort=8090,IpRanges=[{CidrIp=${OPERATOR_IP}/32,Description=Hasura}]" \
    "IpProtocol=tcp,FromPort=8092,ToPort=8092,IpRanges=[{CidrIp=${OPERATOR_IP}/32,Description=OCPP-1.6}]" \
    "IpProtocol=tcp,FromPort=15672,ToPort=15672,IpRanges=[{CidrIp=${OPERATOR_IP}/32,Description=RabbitMQ-mgmt}]" \
  --region "${REGION}"

echo "  Ingress rules: 22, 8080, 8090, 8092, 15672 → ${OPERATOR_IP}/32"
echo ""

# ── Step 5/10: Launch EC2 instance ──────────────────────────────────────────
echo "Step 5/10: Launching ${INSTANCE_TYPE} instance..."

INSTANCE_ID=$(aws ec2 run-instances \
  --image-id "${AMI_ID}" \
  --instance-type "${INSTANCE_TYPE}" \
  --key-name "${KEY_NAME}" \
  --security-group-ids "${SG_ID}" \
  --block-device-mappings "DeviceName=/dev/sda1,Ebs={VolumeSize=30,VolumeType=gp3,DeleteOnTermination=true}" \
  --tag-specifications "ResourceType=instance,Tags=[{Key=Name,Value=vcn-bench-csms-$(date +%Y%m%d)},{Key=Phase,Value=18},{Key=Project,Value=vcn-bench}]" \
  --query 'Instances[0].InstanceId' \
  --output text \
  --region "${REGION}")

echo "  Instance: $INSTANCE_ID"
echo "  AMI: $AMI_ID"
echo "  Type: $INSTANCE_TYPE"
echo ""

# ── Step 6/10: Wait for instance-status-ok (Pitfall 1 — NOT instance-running)
echo "Step 6/10: Waiting for instance-status-ok (this takes 2-5 minutes)..."
echo "  Note: 'instance-status-ok' verifies EC2 reachability checks, not just OS boot."
echo "  This avoids Pitfall 1 where SSH is attempted before sshd is ready."

aws ec2 wait instance-status-ok \
  --instance-ids "${INSTANCE_ID}" \
  --region "${REGION}"

echo "  Instance status: OK"
echo ""

# ── Step 7/10: Extract public IP ─────────────────────────────────────────────
echo "Step 7/10: Extracting public IP..."

EC2_IP=$(aws ec2 describe-instances \
  --instance-ids "${INSTANCE_ID}" \
  --query 'Reservations[0].Instances[0].PublicIpAddress' \
  --output text \
  --region "${REGION}")

echo "  EC2 public IP: $EC2_IP"
echo ""

# ── Step 8/10: Poll SSH until ready ─────────────────────────────────────────
echo "Step 8/10: Polling SSH readiness (status-ok does not guarantee sshd ready)..."

until ssh "${SSH_OPTS[@]}" "ubuntu@${EC2_IP}" 'true' 2>/dev/null; do
  echo "  Waiting for SSH..."
  sleep 5
done

echo "  SSH ready."
echo ""

# ── Step 9/10: Provision EC2 via ec2-provision.sh ────────────────────────────
# HARDEN-01 (maxConnectionsPerTenant >= 2000) happens inside ec2-provision.sh
# Step 6, which calls:  bash tools/internal/citrineos-init.sh --skip-reset --max-conn 2000 --heartbeat-s 180
# This is the Pitfall 5 mitigation — init must run AFTER every compose up.
echo "Step 9/10: Provisioning EC2 via ec2-provision.sh (Docker install + compose up + HARDEN-01 + Phase 20 patches)..."
echo "  Piping tools/internal/ec2-provision.sh to ubuntu@${EC2_IP} via ssh 'bash -s'"
echo "  This will take 5-10 minutes (apt install, git clone, docker compose up --wait)..."
echo "  Phase 20 SCALE-FIX: citrineos-init.sh will be invoked with --heartbeat-s 180 (heartbeatInterval patch; conservative default per 20-REVIEWS.md HIGH concern) so the EC2 stack matches the post-fix Phase 20 baseline before any scale run. Operator may pass --heartbeat-s 300 after a single-VCN smoke test confirms session-completion safety."
echo ""

# REPO_URL is passed as positional $1 inside the remote bash invocation.
# printf '%q' shell-escapes the URL so single quotes or other metacharacters
# in the value cannot break the remote command string (WR-01 mitigation).
REPO_URL_ESCAPED=$(printf '%q' "${REPO_URL}")
ssh "${SSH_OPTS[@]}" "ubuntu@${EC2_IP}" "bash -s -- ${REPO_URL_ESCAPED}" < tools/internal/ec2-provision.sh

echo ""
echo "  Provisioning complete."
echo ""

# ── Step 10/10: Final summary ────────────────────────────────────────────────
cat <<EOF
Step 10/10: Stack is live. Summary:

  EC2 instance:    ${INSTANCE_ID}
  EC2 public IP:   ${EC2_IP}
  Operator IP:     ${OPERATOR_IP}/32 (security group scoped to this IP)
  Security group:  ${SG_ID}

  OCPP 1.6 endpoint:    ws://${EC2_IP}:8092
  CitrineOS REST API:   http://${EC2_IP}:8080
  Hasura GraphQL:       http://${EC2_IP}:8090
  RabbitMQ mgmt:        http://${EC2_IP}:15672

Phase 20 SCALE-FIX applied automatically (see PHASE-20-FINDINGS.md):
  - CitrineOS heartbeatInterval:      180s (patched via citrineos-init.sh --heartbeat-s 180)
  - RabbitMQ consumer_prefetch:       commented out (not valid in RabbitMQ 3.12; flow control via B1 channel.prefetch(1))
  - C3b — TransactionService.js:      concurrentTransaction gate (eliminates 1 DB scan/VCN/StartTx)
  - B1-EXTEND — RabbitMqReceiver.js:  per-station AMQP channel pool (POOL_SIZE=20, eliminates head-of-line blocking)
  - EVSE figures:                     7.68 kW/VCN, 7,680 kW peak, 3.05x oversubscription

Next steps:

  1. Preflight (verify all services before Phase 19):
     bash tools/internal/ec2-preflight.sh --host ${EC2_IP} --key-name ${KEY_PEM}

  2. Scale test (Phase 19):
     npx tsx tools/vcn-bench.js scale-test --csms ws://${EC2_IP}:8092 --vcns 50 --duration 60

  3. Teardown (when done — run this to snapshot logs + terminate instance):
     bash tools/internal/ec2-teardown.sh \\
       --host ${EC2_IP} \\
       --key-name ${KEY_PEM} \\
       --instance-id ${INSTANCE_ID} \\
       --region ${REGION} \\
       --security-group-id ${SG_ID}

  4. Phase 20 validation: time npx tsx tools/vcn-bench.js run --scenario scenarios/v1.3-demo/aggressive-curtailment-1000vcn.yaml --csms ws://${EC2_IP}:8092 --out runs/phase20-\$(date +%s) (target: wall-clock <= 5 min, 100% handshake; precede with a single-VCN smoke test to confirm 180s heartbeat is safe before the 1000-VCN run)

Note: Security group ${SG_ID} will be deleted by ec2-teardown.sh when --security-group-id is passed.
If your public IP changes, update the security group manually or re-run teardown + deploy.
EOF
