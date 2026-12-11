# VCN-BENCH CLI Reference

## Commands

### validate-scenario

Validate a scenario YAML file for structural correctness.

```bash
node tools/vcn-bench.js validate-scenario --scenario <path>
```

**Options:**
- `--scenario <path>` (required): Path to the scenario YAML file

**Exit Codes:**
- `0`: Scenario is valid
- `1`: Scenario validation failed

### run

Execute a scenario and produce run artifacts.

```bash
node tools/vcn-bench.js run --scenario <path> --out <path> [--seed <number>] [--no-zip]
```

**Options:**
- `--scenario <path>` (required): Path to the scenario YAML file
- `--out <path>` (required): Output directory for run artifacts
- `--seed <number>`: Random seed for deterministic execution (default: 12345)
- `--no-zip`: Skip creating the audit pack zip file

**Artifacts Produced:**
- `run_manifest.json`
- `resolved_scenario.json`
- `telemetry/events.jsonl`
- `logs/` (directory)
- `metrics/` (directory, populated by scoring)
- `audit_pack/` (directory)
- `audit_pack.zip` (unless --no-zip)

### score

Run Python metrics scoring on a completed run.

```bash
node tools/vcn-bench.js score --run <path>
```

Or directly with Python:

```bash
python metrics/score.py --run <path> [--p95-threshold <ms>] [--max-threshold <ms>]
```

**Options:**
- `--run <path>` (required): Path to run directory
- `--p95-threshold <ms>`: P95 timing threshold (default: 50)
- `--max-threshold <ms>`: Max threshold for violations (default: 100)
- `--quiet`: Suppress verbose output

### audit

Export per-control-action audit records from a completed VCN-BENCH run. Reads `runs/<run-id>/telemetry/events.jsonl` and produces a CSV and JSON file containing one row per OCPP control action, with request/response payloads, timestamps, latency, and a forward-window MeterValues power summary. See [docs/audit-exporter.md](audit-exporter.md) for full field reference and worked example.

```bash
node tools/vcn-bench.js audit --run <run-id-or-path> [--actions <list>] [--window-seconds <n>] [--out <dir>] [--allow-incomplete]
```

**Options:**
- `--run <run-id-or-path>` (required): Run ID (e.g. `b844062f-c37f-4933-b513-a03833eafa91`) or direct path to an `events.jsonl` file
- `--actions <list>`: Comma-separated OCPP action names or `all` (default: control-action set, e.g. SetChargingProfile, RemoteStartTransaction)
- `--window-seconds <n>`: Forward-window duration in seconds for the MeterValues summary (default: 30)
- `--out <dir>`: Override output directory (default: `runs/<run-id>/audit/`)
- `--allow-incomplete`: Proceed even if `runtime.run_completed` event is missing

**Exit Codes:**
- `0`: Export completed successfully
- `1`: Error (telemetry file not found, run incomplete without `--allow-incomplete`, etc.)

**Artifacts Produced:**
- `runs/<run-id>/audit/<run-id>.csv`: one row per control action (default location)
- `runs/<run-id>/audit/<run-id>.json`: self-describing JSON envelope with the same records
