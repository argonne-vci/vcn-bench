# Audit Pack Structure

An audit pack collects the artifacts needed for compliance verification and debugging.

**It is not built at run end.** The bridge writes nothing to `audit_pack/`; the only build path
is `POST /api/runs/:id/build-audit-pack` (`server/routes.ts`), an explicit operator action. The
CLI (`tools/vcn-bench.js`) builds one as part of its own run. That difference changes what ends up
inside the pack; see the `metrics/` note below.

## Directory Layout

`audit/builder.js` copies four named files plus the whole `runs/<run_id>/metrics/` directory, so
the exact contents follow whatever the run produced by build time. A bridge run built after the
run detail page has been browsed looks like this:

```
audit_pack/
├── index.md                    # Human-readable summary with links
├── checksums.txt               # SHA-256 checksums for all artifacts
├── run_manifest.json           # Run metadata (incl. site_limit_injection)
├── resolved_scenario.json      # Resolved scenario with runtime values
├── scenario.yaml               # Pre-run scenario YAML, as authored
├── telemetry/
│   └── events.jsonl            # Complete telemetry log
└── metrics/
    ├── scorecard.json
    ├── chart_fleet_p720.json   # written by server/chartCache.ts on first chart view
    ├── chart_pervcn_p3000.json
    └── ai-summary.json         # written by server/aiAnalysis.ts on first AI Analysis view
```

**`metrics/` varies by path and by timing:**

- `chart_*.json` and `ai-summary.json` are generated **lazily**, the first time the run's charts
  or AI Analysis tab are opened. A pack built before that happens will not contain them.
  4 of the 10 packs currently on disk carry `ai-summary.json`, and they are the 3 most recent,
  because browsing usually precedes clicking "build audit pack".
- `runtime_metrics.json` is written **only** by `tools/vcn-bench.js`, never by the bridge. A CLI
  pack has it; a bridge pack does not.

## Files

### index.md

A human-readable markdown file containing:
- Run identification and timestamp
- Scenario name and configuration
- Overall status
- Table of all artifacts with sizes and checksums
- Verification instructions
- Scorecard summary

### checksums.txt

SHA-256 checksums for all artifacts in the format:

```
<sha256>  <relative-path>
```

Example:
```
a1b2c3...  run_manifest.json
d4e5f6...  resolved_scenario.json
g7h8i9...  telemetry/events.jsonl
```

### run_manifest.json

Run metadata: scenario and adapter config hashes, seeds, timing, VCN count, event count. Full
schema in [`contracts/run_manifest.md`](contracts/run_manifest.md).

**Before citing any site-cap figure from this pack, read `site_limit_injection.status`.** Only
`"applied"` means the cap was dispatched to Opti-VGI. `"failed"` means the fleet ran on
Opti-VGI's fallback cap; `null` means the outcome was not recorded (CLI/loadtest runs, and runs
predating the field) and must not be read as `"applied"`.

`metrics/ai-summary.json` restates the same fact as `cap_provenance.verified` when the file is
present, but the build generates it lazily, so a given pack may not have it (see the `metrics/`
note above). **The manifest is the copy of record; `ai-summary.json` is a convenience.**
`site_limit_injection` is absent entirely when no manifest exists at all: the bridge writes the
manifest at the end of `startRun`, so a run that throws partway through leaves a `failed` row in
the database and no manifest on disk.

### Verification

To verify artifact integrity:

```bash
cd audit_pack
sha256sum -c checksums.txt
```

## Zip Archive

By default, the audit pack is also compressed to `audit_pack.zip` for easy distribution. Use `--no-zip` to skip this step.
