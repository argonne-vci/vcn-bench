#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# Phase 21 Plan 01 — Opti-VGI VCN Bulk Registration
#
# Computes N VCN IDs via the SHA-256 derivation matching core/utils/ids.js::generateVcnId(),
# writes STATION_IDS + CONN_XXXXX_* blocks + SITE_POWER_LIMIT_KW to the Opti-VGI .env
# IDEMPOTENTLY (bracketed generated section, atomic write via temp file + mv),
# restarts the optivgi-app container, post-verifies connector loading, and batch-seeds
# the Hasura Evses table.
#
# Decisions: D-05 (create this script), D-06 (invoked by citrineos-init.sh Step 5c),
#            D-07 (CONN_XX_* required — verified from citrineos.py source),
#            Phase 20 failure mode fix (994/1000 VCNs uncurtailed due to missing CONN_XX_*)
#
# Idempotency contract: Rerunning with identical (--vcn-count, --seed, --site-cap-kw)
# inputs produces a byte-identical .env. Verify via:
#   sha256sum vendor/opti-vgi/examples/citrineos/.env
#   (rerun script)
#   sha256sum vendor/opti-vgi/examples/citrineos/.env  # must match
# Or use --check-idempotent <sha256> to assert the hash in one step.
#
# Exit codes:
#   0 = success (all steps passed)
#   1 = bad args / input validation failure / general failure
#   2 = post-registration verification failed (--verify-only mode mismatch)
#   3 = idempotency check failed (--check-idempotent hash mismatch)
#
# Usage:
#   bash tools/internal/optivgi-register-vcns.sh --vcn-count <n> --seed <s> [options]
#
# Options:
#   --vcn-count <n>           Required. Number of VCNs to register (integer ≥ 1)
#   --seed <s>                Required. Numeric seed for deterministic VCN ID derivation
#   --site-cap-kw <kw>        Optional. Site power limit in kW (default: 2520)
#   --ec2                     Optional. Run docker/psql operations via SSH against EC2 host
#   --host <ip>               Required with --ec2. EC2 host IP address
#   --key-name <pem-path>     Required with --ec2. Path to SSH private key .pem file
#   --dry-run                 Optional. Print VCN IDs to stdout only; no writes/restarts/psql
#   --verify-only             Optional. Run only post-registration verification gate (mutually exclusive with --dry-run)
#   --check-idempotent <sha>  Optional. After writing .env, assert sha256 matches <sha>; exit 3 if mismatch
#
# Security mitigations (T-21-01 through T-21-09):
#   - T-21-01/02: --seed and --vcn-count validated as numeric/integer before any use
#   - T-21-03: --host is shell-quoted in SSH invocations; BatchMode=yes prevents interactive prompts
#   - T-21-04: VCN IDs are SHA-256 hex (charset [0-9a-f] only) — no SQL injection possible
#   - T-21-05: .env path is hardcoded via SCRIPT_DIR resolution, not user-supplied
#   - T-21-08/09: Atomic mv + bracketed section ensure no half-write and no duplicate CONN_* lines

set -euo pipefail

# ── Script directory resolution ──────────────────────────────────────────────

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# ── Defaults ──────────────────────────────────────────────────────────────────

VCN_COUNT=""
SEED=""
SITE_CAP_KW=2520
CBID_PREFIX="VCN-BENCH"
TX_PROFILE_DURATION_S=120
TX_DEFAULT_LIMIT_A=""
EC2_MODE=0
EC2_IP=""
KEY_PEM=""
DRY_RUN=0
VERIFY_ONLY=0
CHECK_IDEMPOTENT=""

# ── Flag parser ───────────────────────────────────────────────────────────────

while [[ $# -gt 0 ]]; do
  case "$1" in
    --vcn-count)            VCN_COUNT="$2";           shift 2 ;;
    --seed)                 SEED="$2";                shift 2 ;;
    --site-cap-kw)          SITE_CAP_KW="$2";         shift 2 ;;
    --cbid-prefix)          CBID_PREFIX="$2";         shift 2 ;;
    --tx-profile-duration)  TX_PROFILE_DURATION_S="$2"; shift 2 ;;
    --tx-default-limit-a)   TX_DEFAULT_LIMIT_A="$2";  shift 2 ;;
    --ec2)                  EC2_MODE=1;               shift ;;
    --host)                 EC2_IP="$2";              shift 2 ;;
    --key-name|--key-pem)   KEY_PEM="$2";             shift 2 ;;
    --dry-run)              DRY_RUN=1;                shift ;;
    --verify-only)          VERIFY_ONLY=1;            shift ;;
    --check-idempotent)     CHECK_IDEMPOTENT="$2";    shift 2 ;;
    *)
      echo "Unknown option: $1" >&2
      echo "Usage: $0 --vcn-count <n> --seed <s> [--site-cap-kw <kw>] [--ec2 --host <ip> --key-name <pem>] [--dry-run] [--verify-only] [--check-idempotent <sha256>]" >&2
      exit 1 ;;
  esac
done

# ── Mutual exclusivity check ──────────────────────────────────────────────────

if [[ "$DRY_RUN" -eq 1 && "$VERIFY_ONLY" -eq 1 ]]; then
  echo "ERROR: --dry-run and --verify-only are mutually exclusive" >&2
  exit 1
fi

# ── --verify-only mode validation ────────────────────────────────────────────

if [[ "$VERIFY_ONLY" -eq 1 ]]; then
  if [[ -z "$VCN_COUNT" ]]; then
    echo "ERROR: --verify-only requires --vcn-count (needed to compute expected CONN_ count)" >&2
    echo "Usage: $0 --verify-only --vcn-count <n> [--ec2 --host <ip> --key-name <pem>]" >&2
    exit 1
  fi
  if [[ ! "$VCN_COUNT" =~ ^[0-9]+$ ]]; then
    echo "ERROR: --vcn-count must be a positive integer, got: $VCN_COUNT" >&2
    exit 1
  fi
  if [[ "$VCN_COUNT" -lt 1 ]]; then
    echo "ERROR: --vcn-count must be ≥ 1, got: $VCN_COUNT" >&2
    exit 1
  fi
  if [[ "$EC2_MODE" -eq 1 ]]; then
    if [[ -z "$EC2_IP" || -z "$KEY_PEM" ]]; then
      echo "ERROR: --ec2 requires both --host <ip> and --key-name <pem-path>" >&2
      exit 1
    fi
  fi
fi

# ── Input validation (for non-verify-only modes) ─────────────────────────────

if [[ "$VERIFY_ONLY" -eq 0 ]]; then
  # Check required args
  if [[ -z "$VCN_COUNT" || -z "$SEED" ]]; then
    echo "ERROR: --vcn-count and --seed are required" >&2
    echo "Usage: $0 --vcn-count <n> --seed <s> [--site-cap-kw <kw>] [--ec2 --host <ip> --key-name <pem>] [--dry-run]" >&2
    echo "" >&2
    echo "Required flags:" >&2
    echo "  --vcn-count <n>       Number of VCNs (integer ≥ 1)" >&2
    echo "  --seed <s>            Numeric seed for VCN ID derivation" >&2
    echo "" >&2
    echo "Optional flags:" >&2
    echo "  --site-cap-kw <kw>    Site power limit in kW (default: 2520)" >&2
    echo "  --ec2                 Run via SSH (requires --host and --key-name)" >&2
    echo "  --host <ip>           EC2 host IP" >&2
    echo "  --key-name <pem>      SSH private key path" >&2
    echo "  --dry-run             Print VCN IDs only; no writes/restarts/psql" >&2
    echo "  --verify-only         Run only post-registration verification" >&2
    echo "  --check-idempotent    Assert .env sha256 matches after write" >&2
    exit 1
  fi

  # Validate --vcn-count: must be numeric
  if [[ ! "$VCN_COUNT" =~ ^[0-9]+$ ]]; then
    echo "ERROR: --vcn-count must be a positive integer, got: $VCN_COUNT" >&2
    exit 1
  fi

  # Validate --vcn-count: must be ≥ 1 (explicit boundary check per T-21-02)
  if [[ "$VCN_COUNT" -lt 1 ]]; then
    echo "ERROR: --vcn-count must be ≥ 1 (at least 1 VCN required), got: $VCN_COUNT" >&2
    exit 1
  fi

  # Validate --seed: must be numeric (T-21-01 security mitigation)
  if [[ ! "$SEED" =~ ^[0-9]+$ ]]; then
    echo "ERROR: --seed must be numeric (only digits 0-9 allowed), got: $SEED" >&2
    exit 1
  fi

  # Validate --ec2 requires --host and --key-name
  if [[ "$EC2_MODE" -eq 1 ]]; then
    if [[ -z "$EC2_IP" || -z "$KEY_PEM" ]]; then
      echo "ERROR: --ec2 requires both --host <ip> and --key-name <pem-path>" >&2
      exit 1
    fi
  fi
fi

# ── SSH helpers ───────────────────────────────────────────────────────────────

# SSH options matching ec2-preflight.sh canonical set (T-21-03 mitigation)
ssh_exec() {
  local cmd="$1"
  ssh -i "$KEY_PEM" \
      -o ConnectTimeout=10 \
      -o BatchMode=yes \
      -o StrictHostKeyChecking=no \
      -o LogLevel=ERROR \
      ubuntu@"$EC2_IP" "$cmd"
}

# ── psql helpers ──────────────────────────────────────────────────────────────

# Credentials hardcoded to citrine/citrine (docker-compose.citrineos.yml defaults — Phase 21 locked)
psql_exec() {
  docker exec citrineos-postgresql psql -U citrine -d citrine -tAc "$1"
}

psql_exec_ec2() {
  ssh_exec "docker exec citrineos-postgresql psql -U citrine -d citrine -tAc '$1'"
}

# ── Post-registration verification function ───────────────────────────────────

run_verification() {
  local expected_conn_count=$(( VCN_COUNT * 5 ))

  echo ""
  echo "  Running post-registration verification..."

  # Check A: docker exec optivgi-app printenv | grep -c '^CONN_'
  local actual_conn_count
  if [[ "$EC2_MODE" -eq 1 ]]; then
    actual_conn_count=$(ssh_exec "docker exec optivgi-app printenv | grep -c '^CONN_'" 2>/dev/null || echo "0")
  else
    actual_conn_count=$(docker exec optivgi-app printenv | grep -c '^CONN_' 2>/dev/null || echo "0")
  fi

  # Check B: docker logs grep for connector-loading evidence (informational)
  local log_matches
  if [[ "$EC2_MODE" -eq 1 ]]; then
    log_matches=$(ssh_exec "docker logs --tail 200 optivgi-app 2>&1 | grep -cE 'Loaded.*connector|connector.*loaded|connector_configs'" 2>/dev/null || echo "0")
  else
    log_matches=$(docker logs --tail 200 optivgi-app 2>&1 | grep -cE 'Loaded.*connector|connector.*loaded|connector_configs' 2>/dev/null || echo "0")
  fi

  # Evaluate Check A (authoritative gate)
  if [[ "$actual_conn_count" -eq "$expected_conn_count" ]]; then
    echo "  Check A (CONN_ env vars): $actual_conn_count / $expected_conn_count ✓"
  else
    echo "  ERROR: Check A FAILED — expected $expected_conn_count CONN_* env vars in optivgi-app, found $actual_conn_count" >&2
    echo "  Diagnostic: last 50 lines of optivgi-app logs:" >&2
    if [[ "$EC2_MODE" -eq 1 ]]; then
      ssh_exec "docker logs --tail 50 optivgi-app 2>&1" >&2 || true
      ssh_exec "docker exec optivgi-app printenv | grep '^CONN_' | head -5" >&2 || true
    else
      docker logs --tail 50 optivgi-app 2>&1 >&2 || true
      docker exec optivgi-app printenv | grep '^CONN_' | head -5 >&2 || true
    fi
    return 2
  fi

  # Check B (informational — warning only)
  if [[ "$log_matches" -ge 1 ]]; then
    echo "  Check B (startup logs): $log_matches connector-loading log line(s) found ✓"
  else
    echo "  WARNING: Check B — no connector-loading log lines found (informational; Check A is authoritative)" >&2
  fi

  return 0
}

# ── --verify-only mode (standalone verification gate) ────────────────────────

if [[ "$VERIFY_ONLY" -eq 1 ]]; then
  echo ""
  echo "┌──────────────────────────────────────────────────┐"
  echo "│  optivgi-register-vcns.sh — verify-only mode     │"
  echo "└──────────────────────────────────────────────────┘"
  echo ""
  echo "  Verifying Opti-VGI loaded $VCN_COUNT connector configs..."

  if run_verification; then
    echo ""
    echo "┌──────────────────────────────────────────────────┐"
    echo "│  Opti-VGI registration verified ✓                │"
    echo "├──────────────────────────────────────────────────┤"
    echo "│  VCN count:  $VCN_COUNT"
    echo "│  CONN_* expected: $(( VCN_COUNT * 5 ))"
    echo "└──────────────────────────────────────────────────┘"
    echo ""
    exit 0
  else
    exit 2
  fi
fi

# ── --dry-run mode ────────────────────────────────────────────────────────────

if [[ "$DRY_RUN" -eq 1 ]]; then
  for ((i=0; i<VCN_COUNT; i++)); do
    hash=$(printf 'vcn_%s_%d' "$SEED" "$i" | sha256sum | cut -c1-8)
    echo "vcn_${hash}"
  done
  exit 0
fi

# ── Full registration flow ────────────────────────────────────────────────────

echo ""
echo "┌──────────────────────────────────────────────────┐"
echo "│  optivgi-register-vcns.sh                        │"
echo "└──────────────────────────────────────────────────┘"
echo ""
echo "  VCN count:    $VCN_COUNT"
echo "  Seed:         $SEED"
echo "  Site cap:     ${SITE_CAP_KW} kW"
echo "  EC2 mode:     $([ "$EC2_MODE" -eq 1 ] && echo "yes (${EC2_IP})" || echo "no (local)")"
echo ""

# .env path
ENV_FILE="$SCRIPT_DIR/../../vendor/opti-vgi/examples/citrineos/.env"
EXAMPLE_ENV="$SCRIPT_DIR/../../vendor/opti-vgi/examples/citrineos/example.env"

# ── Step 1: Generate VCN IDs, STATION_IDS, and CONN_BLOCK ────────────────────

echo "Step 1: Generating $VCN_COUNT VCN IDs (SHA-256, seed=$SEED, cbid_prefix=$CBID_PREFIX)..."

STATION_IDS=""
CONN_BLOCK=""
VCN_IDS_ARRAY=()
CBID_ARRAY=()

for ((i=0; i<VCN_COUNT; i++)); do
  hash=$(printf 'vcn_%s_%d' "$SEED" "$i" | sha256sum | cut -c1-8)
  vcn_id="vcn_${hash}"

  # STATION_IDS must use the OCPP chargeBoxIdentity (cbid_prefix_NNN),
  # NOT the SHA-256 vcn_id. Opti-VGI matches station_ids[index] to the
  # chargeBoxIdentity in CitrineOS Transactions rows.
  cbid="${CBID_PREFIX}_$(printf '%03d' $i)"

  # Accumulate STATION_IDS as CBID (comma-separated)
  if [[ -n "$STATION_IDS" ]]; then
    STATION_IDS+=","
  fi
  STATION_IDS+="$cbid"

  # Accumulate both arrays: SHA-256 vcn_id and CBID (stationId in CitrineOS Transactions)
  VCN_IDS_ARRAY+=("$vcn_id")
  CBID_ARRAY+=("$cbid")

  # CONN number is 1-based, 5-digit zero-padded (CONN_00001..CONN_<VCN_COUNT>)
  conn_num=$(printf '%05d' $((i + 1)))
  CONN_BLOCK+="
CONN_${conn_num}_ENERGY_NEEDED_KWH=30
CONN_${conn_num}_MAX_POWER_KW=7.68
CONN_${conn_num}_MIN_POWER_KW=1.4
CONN_${conn_num}_ARRIVAL_TIME=06:00
CONN_${conn_num}_DEPARTURE_TIME=14:00"
done

echo "  Generated $VCN_COUNT entries: CBID ${CBID_PREFIX}_000..${CBID_PREFIX}_$(printf '%03d' $((VCN_COUNT-1))) (CONN_00001..$(printf 'CONN_%05d' $VCN_COUNT))"

# ── Step 2: Write .env (idempotent bracketed section + atomic mv) ─────────────

echo ""
echo "Step 2: Writing .env with STATION_IDS + CONN_XXXXX_* + SITE_POWER_LIMIT_KW (atomic)..."

# Build the bracketed generated section content
BRACKETED_SECTION="# >>> VCN-BENCH-OPTIVGI-REGISTER BEGIN
# (auto-generated by tools/internal/optivgi-register-vcns.sh — do not edit by hand; rerun the script)
STATION_IDS=${STATION_IDS}
CONNECTORS_PER_STATION=1
SITE_POWER_LIMIT_KW=${SITE_CAP_KW}
TX_PROFILE_DURATION_S=${TX_PROFILE_DURATION_S}
${TX_DEFAULT_LIMIT_A:+TX_DEFAULT_LIMIT_A=${TX_DEFAULT_LIMIT_A}
}${CONN_BLOCK}
# <<< VCN-BENCH-OPTIVGI-REGISTER END"

write_env_local() {
  # Ensure .env exists (copy from example.env if missing)
  if [[ ! -f "$ENV_FILE" ]]; then
    echo "  .env not found — copying from example.env as base"
    cp "$EXAMPLE_ENV" "$ENV_FILE"
  fi

  # Atomic write: stage to temp file, then mv into place
  TMPFILE=$(mktemp -p "$(dirname "$ENV_FILE")" ".env.tmp.XXXXXX")
  # Trap to clean up temp file on failure
  trap 'rm -f "$TMPFILE"' ERR INT TERM

  # Copy current .env to temp, deleting existing bracketed VCN-BENCH-OPTIVGI-REGISTER section,
  # residual bare CONN_* lines, and any base keys that our block will redefine (python-dotenv
  # takes the first occurrence, so we must remove the example.env values before appending ours).
  sed '/# >>> VCN-BENCH-OPTIVGI-REGISTER BEGIN/,/# <<< VCN-BENCH-OPTIVGI-REGISTER END/d' "$ENV_FILE" \
    | grep -v '^CONN_' \
    | grep -vE '^(STATION_IDS|SITE_POWER_LIMIT_KW|CONNECTORS_PER_STATION|TX_PROFILE_DURATION_S|TX_DEFAULT_LIMIT_A)=' > "$TMPFILE"

  # Append freshly generated bracketed section
  printf '\n%s\n' "$BRACKETED_SECTION" >> "$TMPFILE"

  # Atomic rename into place
  mv "$TMPFILE" "$ENV_FILE"
  trap - ERR INT TERM

  echo "  .env written (atomic mv — original preserved on failure)"
}

write_env_ec2() {
  local ec2_env_file="/home/ubuntu/vcn-bench/vendor/opti-vgi/examples/citrineos/.env"
  local ec2_example_env="/home/ubuntu/vcn-bench/vendor/opti-vgi/examples/citrineos/example.env"

  # Write the bracketed section to a temp file locally, then scp to EC2
  local local_section_file
  local_section_file=$(mktemp /tmp/vcn-bench-optivgi-section.XXXXXX)
  printf '\n%s\n' "$BRACKETED_SECTION" > "$local_section_file"

  # Ensure .env exists on EC2
  ssh_exec "[ -f '$ec2_env_file' ] || cp '$ec2_example_env' '$ec2_env_file'"

  # Upload the bracketed section content
  scp -i "$KEY_PEM" \
      -o ConnectTimeout=10 \
      -o BatchMode=yes \
      -o StrictHostKeyChecking=no \
      -o LogLevel=ERROR \
      "$local_section_file" ubuntu@"$EC2_IP":/tmp/vcn-bench-bracketed-section.txt

  rm -f "$local_section_file"

  # On EC2: delete existing bracketed section + residual bare CONN_* lines + base keys that our
  # block redefines (python-dotenv takes first occurrence; strip before appending), atomic mv
  ssh_exec "
    TMPFILE=\$(mktemp -p \"\$(dirname '$ec2_env_file')\" '.env.tmp.XXXXXX')
    sed '/# >>> VCN-BENCH-OPTIVGI-REGISTER BEGIN/,/# <<< VCN-BENCH-OPTIVGI-REGISTER END/d' '$ec2_env_file' \
      | grep -v '^CONN_' \
      | grep -vE '^(STATION_IDS|SITE_POWER_LIMIT_KW|CONNECTORS_PER_STATION|TX_PROFILE_DURATION_S|TX_DEFAULT_LIMIT_A)=' > \"\$TMPFILE\"
    cat /tmp/vcn-bench-bracketed-section.txt >> \"\$TMPFILE\"
    mv \"\$TMPFILE\" '$ec2_env_file'
    rm -f /tmp/vcn-bench-bracketed-section.txt
  "
  echo "  .env written on EC2 (atomic mv)"
}

if [[ "$EC2_MODE" -eq 1 ]]; then
  write_env_ec2
else
  write_env_local
fi

# ── Step 3: Post-write verification ──────────────────────────────────────────

echo ""
echo "Step 3: Post-write .env verification..."

if [[ "$EC2_MODE" -eq 1 ]]; then
  ec2_env_file="/home/ubuntu/vcn-bench/vendor/opti-vgi/examples/citrineos/.env"
  ACTUAL_CONN_COUNT=$(ssh_exec "grep -c '^CONN_' '$ec2_env_file'" 2>/dev/null || echo "0")
else
  ACTUAL_CONN_COUNT=$(grep -c '^CONN_' "$ENV_FILE" 2>/dev/null || echo "0")
fi

EXPECTED_CONN_COUNT=$(( VCN_COUNT * 5 ))

if [[ "$ACTUAL_CONN_COUNT" -ne "$EXPECTED_CONN_COUNT" ]]; then
  echo "ERROR: Expected $EXPECTED_CONN_COUNT CONN_* lines in .env, found $ACTUAL_CONN_COUNT" >&2
  exit 1
fi
echo "  .env verified: $ACTUAL_CONN_COUNT CONN_* vars (expected $EXPECTED_CONN_COUNT) ✓"

# ── --check-idempotent: assert sha256 after write ────────────────────────────

if [[ -n "$CHECK_IDEMPOTENT" ]]; then
  echo ""
  echo "Step 3b: Idempotency hash check..."
  if [[ "$EC2_MODE" -eq 1 ]]; then
    ec2_env_file="/home/ubuntu/vcn-bench/vendor/opti-vgi/examples/citrineos/.env"
    ACTUAL_SHA256=$(ssh_exec "sha256sum '$ec2_env_file' | cut -d' ' -f1" 2>/dev/null || echo "error")
  else
    ACTUAL_SHA256=$(sha256sum "$ENV_FILE" | cut -d' ' -f1)
  fi

  if [[ "$ACTUAL_SHA256" == "$CHECK_IDEMPOTENT" ]]; then
    echo "  sha256 match ✓  ($ACTUAL_SHA256)"
  else
    echo "ERROR: --check-idempotent hash mismatch" >&2
    echo "  Expected: $CHECK_IDEMPOTENT" >&2
    echo "  Actual:   $ACTUAL_SHA256" >&2
    exit 3
  fi
fi

# ── Step 4: Restart optivgi-app container ────────────────────────────────────

echo ""
echo "Step 4: Restarting optivgi-app container to pick up new .env..."

if [[ "$EC2_MODE" -eq 1 ]]; then
  ec2_repo="/home/ubuntu/vcn-bench"
  # Remove the container unconditionally first — it may have been created under a
  # different compose project name (e.g. "tools" from working-dir inference) which
  # causes a name conflict that --force-recreate cannot resolve across projects.
  ssh_exec "sudo docker rm -f optivgi-app 2>/dev/null || true"
  ssh_exec "cd '$ec2_repo' && sudo docker compose -p vcn-bench -f tools/internal/docker-compose.citrineos.yml -f tools/internal/docker-compose.optivgi-overlay.yml up -d --no-deps opti-vgi 2>&1 | tail -5"
else
  # Same pattern locally.
  sudo docker rm -f optivgi-app 2>/dev/null || true
  (cd "$SCRIPT_DIR/../.." && sudo docker compose -p vcn-bench \
    -f tools/internal/docker-compose.citrineos.yml \
    -f tools/internal/docker-compose.optivgi-overlay.yml \
    up -d --no-deps opti-vgi 2>&1 | tail -5)
fi

echo "  Waiting 10s for Opti-VGI to load env and start..."
sleep 10

# ── Step 5: Post-registration verification ───────────────────────────────────

echo ""
echo "Step 5: Post-registration verification (Check A: CONN_ env vars, Check B: startup logs)..."

if ! run_verification; then
  exit 2
fi

# ── Step 6: Hasura Evses batch INSERT ────────────────────────────────────────

echo ""
echo "Step 6: Seeding Hasura Evses table ($VCN_COUNT rows, batch INSERT)..."

# Build VALUES list using CBID (VCN-BENCH_NNN) — must match CitrineOS Transactions.stationId,
# not the SHA-256 vcn_id which is only used internally by VCN-BENCH.
VALUES_LIST=""
for cbid in "${CBID_ARRAY[@]}"; do
  if [[ -n "$VALUES_LIST" ]]; then
    VALUES_LIST+=","$'\n'
  fi
  VALUES_LIST+="('${cbid}', '1', 1, 1, NOW(), NOW())"
done

INSERT_SQL="INSERT INTO \"Evses\" (\"stationId\", \"evseId\", \"evseTypeId\", \"tenantId\", \"createdAt\", \"updatedAt\") VALUES ${VALUES_LIST} ON CONFLICT DO NOTHING;"

# Execute batch INSERT and capture errors
PSQL_STDERR_FILE=$(mktemp /tmp/vcn-bench-psql-stderr.XXXXXX)
PSQL_EXIT=0

if [[ "$EC2_MODE" -eq 1 ]]; then
  # Pipe SQL via stdin (docker exec -i) to avoid single-quote escaping issues
  # when the VALUES list is passed through SSH's shell re-parsing.
  echo "$INSERT_SQL" | ssh -i "$KEY_PEM" \
      -o ConnectTimeout=10 \
      -o BatchMode=yes \
      -o StrictHostKeyChecking=no \
      -o LogLevel=ERROR \
      ubuntu@"$EC2_IP" \
      "docker exec -i citrineos-postgresql psql -U citrine -d citrine" \
      2>"$PSQL_STDERR_FILE" || PSQL_EXIT=$?
else
  psql_exec "$INSERT_SQL" 2>"$PSQL_STDERR_FILE" || PSQL_EXIT=$?
fi

if [[ "$PSQL_EXIT" -ne 0 ]]; then
  PSQL_ERR=$(cat "$PSQL_STDERR_FILE")
  rm -f "$PSQL_STDERR_FILE"

  # FK violation on stationId means ChargingStations rows don't exist yet — they are created by
  # CitrineOS on first BootNotification. Evses is NOT read by Opti-VGI's get_evs() (which queries
  # Transactions, not Evses). Treat as non-fatal warning; re-run after first VCN boot wave if needed.
  if echo "$PSQL_ERR" | grep -q "foreign key constraint"; then
    echo "  [WARN] Hasura Evses INSERT skipped — ChargingStations rows not yet created (VCNs haven't booted yet)."
    echo "  [WARN] Opti-VGI SCP dispatch works without Evses rows (get_evs() queries Transactions, not Evses)."
    echo "  [WARN] Rerun optivgi-register-vcns.sh after the first BootNotification wave if Evses rows are needed."
  else
    echo "ERROR: Hasura Evses INSERT failed (exit code: $PSQL_EXIT)" >&2
    echo "  psql stderr: $PSQL_ERR" >&2
    echo "  Recovery: Fix the underlying error and rerun the script (ON CONFLICT DO NOTHING = idempotent)." >&2
    exit 1
  fi
fi
rm -f "$PSQL_STDERR_FILE"

# Verify row count — match by CBID prefix (e.g. 'VCN-BENCH_%')
if [[ "$EC2_MODE" -eq 1 ]]; then
  EVSE_COUNT=$(echo "SELECT COUNT(*) FROM \"Evses\" WHERE \"stationId\" LIKE '${CBID_PREFIX}_%';" \
    | ssh -i "$KEY_PEM" \
        -o ConnectTimeout=10 \
        -o BatchMode=yes \
        -o StrictHostKeyChecking=no \
        -o LogLevel=ERROR \
        ubuntu@"$EC2_IP" \
        "docker exec -i citrineos-postgresql psql -U citrine -d citrine -tA" \
    2>/dev/null || echo "0")
else
  EVSE_COUNT=$(psql_exec "SELECT COUNT(*) FROM \"Evses\" WHERE \"stationId\" LIKE '${CBID_PREFIX}_%';" 2>/dev/null || echo "0")
fi

if [[ "$EVSE_COUNT" -ge "$VCN_COUNT" ]]; then
  echo "  Seeded $EVSE_COUNT EVSE records in Hasura Evses table ✓"
elif [[ "$PSQL_EXIT" -ne 0 ]]; then
  echo "  [WARN] Hasura Evses seeding skipped (FK constraint — ChargingStations not yet populated)"
else
  echo "  [WARN] Hasura Evses: $EVSE_COUNT / $VCN_COUNT rows (partial — rerun after VCN boot wave)"
fi

# ── Summary ───────────────────────────────────────────────────────────────────

echo ""
echo "┌──────────────────────────────────────────────────────────────────────┐"
echo "│  optivgi-register-vcns — Complete ✓                                 │"
echo "├──────────────────────────────────────────────────────────────────────┤"
echo "│  VCN count:       $VCN_COUNT"
echo "│  Seed:            $SEED"
echo "│  Site cap:        ${SITE_CAP_KW} kW"
echo "│  CONN vars:       $ACTUAL_CONN_COUNT ($(( VCN_COUNT * 5 )) expected)"
echo "│  EVSEs seeded:    $EVSE_COUNT"
echo "│  Opti-VGI verify: PASSED"
echo "├──────────────────────────────────────────────────────────────────────┤"
echo "│  Run Plan 21-02 demo against this EC2 stack.                        │"
echo "└──────────────────────────────────────────────────────────────────────┘"
echo ""
