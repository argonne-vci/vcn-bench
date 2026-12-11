#!/usr/bin/env bash
# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

# tools/internal/local-optivgi-verify.sh — Run 1 wrapper for Phase 17 LOCAL-02.
#
# Per D-05 Run 1: invokes the Opti-VGI bundled verify.py against the live
# CitrineOS+Opti-VGI stack and lands the captured stdout (plus the optional
# matplotlib plot) into the LOCAL-02 artifact bundle directory (D-09).
#
# Verified CLI per research delta #4 (single-line literal for greppability):
#   python3 vendor/opti-vgi/examples/citrineos/verify.py --url http://localhost:8090 --limit 30 --voltage 240 --plot
#
# CLI knobs:
#   --url http://localhost:8090  Hasura GraphQL endpoint (CitrineOS state read)
#   --limit 30                   D-04 site cap (must match overlay's
#                                  SITE_POWER_LIMIT_KW=30 for apples-to-apples
#                                  comparability with Run 2's audit artifact).
#   --voltage 240                VCN-BENCH voltage convention
#                                  (feedback_voltage_default_na.md). 230 V is a
#                                  regression in this codebase.
#   --plot                       Writes curtailment_plot.png to CWD; the
#                                  wrapper renames it to verify-py-plot.png.
#                                  Pitfall 5: matplotlib may be missing; the
#                                  script does NOT hard-fail in that case.
#
# This script does NOT reset the stack. Per D-06 the operator runs the full
# reset cycle (`docker compose -p vcn-bench -f tools/internal/docker-compose.citrineos.yml
# -f tools/internal/docker-compose.optivgi-overlay.yml down -v && bash
# tools/internal/local-stack-up.sh`) between Run 1 and Run 2 of LOCAL-02.
#
# Prerequisite: `bash tools/internal/local-stack-up.sh` (from 17-01) — see preflight gate
# at Step 1 below. If the preflight fails, this script exits 1 with the named
# failing check before any verify.py invocation.

set -euo pipefail

# Resolve repo root from this script's location so `cd $BUNDLE_DIR` works
# regardless of caller cwd.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/../.." && pwd)"

BUNDLE_DIR="artifacts/local-optivgi-baseline"
ABS_BUNDLE_DIR="${REPO_ROOT}/${BUNDLE_DIR}"
VERIFY_PY="${REPO_ROOT}/vendor/opti-vgi/examples/citrineos/verify.py"

# Step 0: ensure the artifact bundle directory exists. First Run 1 creates it.
mkdir -p "${ABS_BUNDLE_DIR}"

# Step 1: preflight (D-05 / D-08 chain) — fail fast with a named check before
# spending verify.py time on a broken stack.
echo "==> Preflight: bash tools/internal/local-stack-preflight.sh"
if ! bash "${REPO_ROOT}/tools/internal/local-stack-preflight.sh"; then
  echo "ERROR: Preflight failed. Run \`bash tools/internal/local-stack-up.sh\` first." >&2
  exit 1
fi

# Step 2: invoke verify.py from the bundle dir so --plot lands the PNG there.
echo "==> Running verify.py (cwd=${ABS_BUNDLE_DIR})"
cd "${ABS_BUNDLE_DIR}"

# tee stdout+stderr to verify-py.txt; capture verify.py's exit code via
# PIPESTATUS[0] so the pipe through `tee` does not mask the failure.
set +e
python3 "${VERIFY_PY}" \
  --url http://localhost:8090 \
  --limit 30 \
  --voltage 240 \
  --plot 2>&1 | tee verify-py.txt
VERIFY_EXIT=${PIPESTATUS[0]}
set -e

# Step 3: relocate the plot artifact (D-09 naming convention).
if [[ -s curtailment_plot.png ]]; then
  mv curtailment_plot.png verify-py-plot.png
  echo "==> Plot captured: ${BUNDLE_DIR}/verify-py-plot.png"
else
  # Pitfall 5: matplotlib was unavailable or --plot did not produce output.
  # D-09 marks the plot OPTIONAL; do NOT hard-fail. Record the absence so
  # Task 5's README can document it.
  echo "NOTE: matplotlib not available — plot artifact skipped (D-09 marks it optional). Recorded in README."
fi

# Step 4: summary for the operator.
echo "==> verify.py exit=${VERIFY_EXIT} — bundle: ${BUNDLE_DIR}/verify-py.txt"
echo "    grep -E '(PASS|FAIL)' ${BUNDLE_DIR}/verify-py.txt"

exit ${VERIFY_EXIT}
