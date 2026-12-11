#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 20 CitrineOS Source Patches
#
# Applies two patches to a running CitrineOS v1.8.3 container that are lost
# whenever the container is recreated (docker cp writes to the container layer,
# not the image). Run this after every `docker compose up` + citrineos-init.sh.
#
# Patches applied:
#
#   C3b — TransactionService.js (concurrentTransaction gate)
#     Gates _hasConcurrentTransactions() on authorization.concurrentTransaction !== true
#     in the OCPP 1.6 authorizeOcpp16IdToken() path.  With all per-VCN idTags having
#     concurrentTransaction=true this skips one full-table Transactions scan per VCN per
#     StartTransaction — critical for 1000-VCN scale (Phase 20 FINDINGS.md §C3b).
#     Container path: /usr/local/apps/citrineos/03_Modules/Transactions/dist/module/TransactionService.js
#
#   B1-EXTEND — RabbitMqReceiver.js (per-station AMQP consumer channels + connection pool)
#     Replaces the CitrineOS default shared-channel AMQP consumer with per-station channels
#     (pool of POOL_SIZE=20 connections) to eliminate head-of-line blocking at 1000 VCNs.
#     Deployed by copying tools/internal/citrineos-receiver-b1.js into the container.
#     Container path: /usr/local/apps/citrineos/02_Util/dist/queue/rabbit-mq/receiver.js
#
# Usage (local, stack already up):
#   bash tools/internal/citrineos-patch.sh
#
# Usage (remote EC2):
#   ssh -i <key.pem> ubuntu@<ip> 'sudo bash -s' < tools/internal/citrineos-patch.sh
#
# Prerequisites: citrineos container must be running.
# Idempotent: safe to run multiple times; node script detects already-patched state.

set -euo pipefail

CITRINEOS_CONTAINER="citrineos"
TRANSACTION_SVC_PATH="/usr/local/apps/citrineos/03_Modules/Transactions/dist/module/TransactionService.js"
RECEIVER_PATH="/usr/local/apps/citrineos/02_Util/dist/queue/rabbit-mq/receiver.js"

# ── Preflight ────────────────────────────────────────────────────────────────
echo "citrineos-patch.sh: applying Phase 20 source patches to CitrineOS container..."
echo ""

if ! docker inspect "$CITRINEOS_CONTAINER" &>/dev/null; then
  echo "ERROR: container '$CITRINEOS_CONTAINER' not found. Is the stack up?"
  exit 1
fi

RUNNING=$(docker inspect --format='{{.State.Running}}' "$CITRINEOS_CONTAINER" 2>/dev/null || echo "false")
if [[ "$RUNNING" != "true" ]]; then
  echo "ERROR: container '$CITRINEOS_CONTAINER' exists but is not running."
  exit 1
fi

# ── C3b patch — TransactionService.js ───────────────────────────────────────
echo "Patch C3b: gating _hasConcurrentTransactions() on concurrentTransaction !== true..."

# Apply via node inside the container so we're not dependent on line numbers.
# The script detects whether the patch is already present (idempotent).
docker exec "$CITRINEOS_CONTAINER" node -e "
const fs = require('fs');
const path = '$TRANSACTION_SVC_PATH';
const src = fs.readFileSync(path, 'utf8');

// Already patched — the C3b guard is in place
if (src.includes('concurrentTransaction !== true')) {
  console.log('  [SKIP] C3b already applied');
  process.exit(0);
}

// The unpatched block unconditionally calls _hasConcurrentTransactions().
// We wrap it in the guard that matches the OCPP 2.0.1 pattern (line 68).
const before = 'const hasConcurrent = await this._hasConcurrentTransactions(tenantId, authorization.id);\n' +
               '            if (hasConcurrent) {\n' +
               '                response.idTagInfo.status = OCPP1_6.StartTransactionResponseStatus.ConcurrentTx;\n' +
               '                return response;\n' +
               '            }';

const after = '// C3b patch: skip DB scan when concurrentTransaction===true (Phase 20)\n' +
              '            if (authorization.concurrentTransaction !== true) {\n' +
              '                const hasConcurrent = await this._hasConcurrentTransactions(tenantId, authorization.id);\n' +
              '                if (hasConcurrent) {\n' +
              '                    response.idTagInfo.status = OCPP1_6.StartTransactionResponseStatus.ConcurrentTx;\n' +
              '                    return response;\n' +
              '                }\n' +
              '            }';

if (!src.includes(before)) {
  console.error('  [ERROR] C3b: target block not found — TransactionService.js may have changed.');
  console.error('  Inspect manually: docker exec citrineos grep -n hasConcurrentTransactions $TRANSACTION_SVC_PATH');
  process.exit(1);
}

fs.writeFileSync(path, src.replace(before, after));
console.log('  [OK] C3b applied');
"

echo ""

# ── B1-EXTEND patch — RabbitMqReceiver.js ────────────────────────────────────
echo "Patch B1-EXTEND: deploying per-station AMQP consumer channel pool..."

# Determine whether we're running locally (file accessible) or remotely
# (file piped via stdin). When run as `ssh ... < citrineos-patch.sh`, the
# script file is NOT on disk at the remote — we embed the B1 content inline.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
B1_SRC="${SCRIPT_DIR}/citrineos-receiver-b1.js"

if [[ -f "$B1_SRC" ]]; then
  # Local execution: copy from repo
  docker cp "$B1_SRC" "${CITRINEOS_CONTAINER}:${RECEIVER_PATH}"
  echo "  [OK] B1-EXTEND deployed from ${B1_SRC}"
else
  echo "  [SKIP] B1-EXTEND: citrineos-receiver-b1.js not found at ${B1_SRC}."
  echo "         Run locally (not via ssh pipe) or copy the file to the remote first:"
  echo "           scp tools/internal/citrineos-receiver-b1.js ubuntu@<ip>:/tmp/"
  echo "           ssh ubuntu@<ip> 'sudo docker cp /tmp/citrineos-receiver-b1.js ${CITRINEOS_CONTAINER}:${RECEIVER_PATH}'"
fi

echo ""

# ── Restart to pick up patches ────────────────────────────────────────────────
echo "Restarting citrineos container to load patched files..."
docker restart "$CITRINEOS_CONTAINER"

# Wait for CitrineOS to be healthy again (polls /health on port 8080)
echo "Waiting for CitrineOS to be healthy after restart (up to 60s)..."
for i in $(seq 1 30); do
  if curl -sf "http://localhost:8080/health" -o /dev/null 2>/dev/null || \
     curl -sf "http://localhost:8080/" -o /dev/null 2>/dev/null; then
    echo "  [OK] CitrineOS healthy after ${i}×2s"
    break
  fi
  if [[ $i -eq 30 ]]; then
    echo "  [WARN] CitrineOS did not respond on :8080 within 60s — check logs:"
    echo "         docker logs --tail=30 citrineos"
  fi
  sleep 2
done

echo ""
echo "citrineos-patch.sh: done."
echo ""
echo "  C3b  — TransactionService.js: concurrentTransaction gate applied"
echo "  B1   — RabbitMqReceiver.js:   per-station channel pool deployed (if file present)"
echo ""
echo "NOTE: These patches are ephemeral — reapply after every 'docker compose up'."
echo "      citrineos-init.sh must also re-run after every 'docker compose up'."
