# Run Manifest Contract

Version: **1.3.0** (see `core/contracts/run_manifest.js`: `createRunManifest`, `validateRunManifest`).

- **1.3.0** (Phase 45, OPTI-02) added the top-level `vcn_config_injection` block. Additive
  only: no existing field changed meaning, and `config_hash` is unaffected.
- **1.2.0** (Phase 42, RDECL-08) added the top-level `measured` and `operator_declared`
  blocks. Additive only: no existing field changed meaning, and `config_hash` is unaffected.
- **1.1.0** (F141) rewrote `hashConfig`; see the `config_hash` section below before comparing
  hashes across the 1.0.0 boundary.

A person types `operator_declared`, and nothing checks it against the run; `measured` records
what the run did. No consumer may promote a declared value into a measurement, a verdict, or a
compliance claim, so the two live as separate top-level keys instead of fields in one block.

The server writes the manifest to `runs/<run_id>/run_manifest.json` and copies it verbatim into
the audit pack. Two call sites produce it: `server/bridge.ts` (the HTTP/dashboard path) and
`tools/vcn-bench.js` (the CLI). They populate different optional fields; see
`site_limit_injection` below.

A manifest is not guaranteed to exist. The bridge writes it near the end of `startRun`, so a run
that throws partway through leaves a `failed` row in the database and no manifest on disk. A
missing manifest tells you nothing about how the run went; it only means the write never
happened.

## Schema

```json
{
  "schema_version": "1.3.0",
  "contracts": {
    "run_manifest": "1.3.0",
    "telemetry_events": "1.0.0",
    "scorecard": "1.0.0"
  },
  "run_id": "run_<timestamp>_<seed>",
  "scenario": {
    "path": "path/to/scenario.yaml",
    "name": "scenario_name",
    "config_hash": "a1b2c3d4e5f60718"
  },
  "adapter": {
    "type": "ocpp16j",
    "config_hash": "0f1e2d3c4b5a6978"
  },
  "time": {
    "mode": "real_time",
    "speed": 1
  },
  "execution": {
    "seed": 12345,
    "ev_model_seed": null,
    "start_time": "2024-01-01T00:00:00.000Z",
    "end_time": "2024-01-01T00:00:01.000Z",
    "duration_ms": 1000,
    "status": "completed"
  },
  "cohort": {
    "vcn_count": 3
  },
  "telemetry": {
    "event_count": 50
  },
  "site_limit_injection": {
    "status": "applied",
    "steps": 3,
    "sidecar_url": "http://10.0.0.1:5100",
    "error": null
  },
  "vcn_config_injection": {
    "status": "applied",
    "vcns": 6,
    "sidecar_url": "http://10.0.0.1:5100",
    "error": null
  },
  "measured": {
    "csms_url": "ws://10.0.0.1:8092/ocpp",
    "seed": 12345,
    "concurrency": 4,
    "sample_interval_ms": 1000,
    "site_cap_kw": 25,
    "app_version": "1.6.0"
  },
  "operator_declared": {
    "label": "Opti-VGI 500 VCN soak",
    "csms_product": "CitrineOS",
    "csms_version": "v1.8.3",
    "environment": "EC2 m6i.2xlarge",
    "tags": ["scale", "citrineos"],
    "algorithm": "opti-vgi-scm",
    "ticket": "VCN-BENCH-214",
    "operator": "j.harper",
    "notes": "Re-run after clearing zombie transactions."
  },
  "artifacts": {
    "run_manifest": "run_manifest.json",
    "resolved_scenario": "resolved_scenario.json",
    "telemetry_events": "telemetry/events.jsonl",
    "logs_dir": "logs/",
    "metrics_dir": "metrics/",
    "audit_pack": "audit_pack/"
  }
}
```

## Fields

| Field | Type | Description |
|-------|------|-------------|
| `schema_version` | string | Contract version |
| `contracts.*` | string | Version of each sibling contract this run was produced against |
| `run_id` | string | Unique run identifier |
| `scenario.path` | string | Original scenario file path |
| `scenario.name` | string | Scenario name from YAML |
| `scenario.config_hash` | string | First 16 hex chars of SHA-256 over the key-canonicalized resolved scenario (see the section below); **not comparable to a 1.0.0 value** |
| `adapter.type` | string | `ocpp16j` or `stub`; defaults to `stub` |
| `adapter.config_hash` | string | Same `hashConfig()` function, over the adapter config |
| `time.mode` | string | `real_time` (default) or an accelerated mode |
| `time.speed` | number | Clock speed multiplier; 1 = real time |
| `execution.seed` | number | Random seed used |
| `execution.ev_model_seed` | number \| null | Separate seed for EV-model sampling; null when unset |
| `execution.start_time` | string | ISO 8601 start timestamp |
| `execution.end_time` | string | ISO 8601 end timestamp |
| `execution.duration_ms` | number | Total execution time in ms; 0 when `end_time` is absent |
| `execution.status` | string | `completed` on a clean run. On failure the bridge writes `failed`; the CLI and loadtest engine write `completed_with_errors` |
| `cohort.vcn_count` | number | Number of VCNs created |
| `telemetry.event_count` | number | Total telemetry events |
| `site_limit_injection` | object \| null | Whether the site-limit schedule reached Opti-VGI (see below) |
| `vcn_config_injection` | object \| null | Whether the per-VCN config (energy target + power ceiling) reached Opti-VGI (see below) |
| `measured` | object | The six Phase 41 measured values (see below) |
| `operator_declared` | object \| null | The nine operator-typed claims, or `null` (see below) |
| `artifacts.*` | string | Relative paths to artifacts |

## `measured` (Phase 41, RMETA-01): evidence

This records what the run did, resolved at run time by `server/bridge.ts` and stored on the
run row. Every field is nullable: **`null` means unknown or not applicable, never a positive
result.** `site_cap_kw: 0` is a real value (full curtailment), so check presence, not
truthiness.

| Field | Type | Description |
|-------|------|-------------|
| `csms_url` | string \| null | Effective CSMS URL the adapter was given, credentials stripped. `null` on the stub adapter |
| `seed` | number \| null | Resolved run seed (the same value as `execution.seed`) |
| `concurrency` | number \| null | Handshake concurrency actually requested |
| `sample_interval_ms` | number \| null | MeterValues sample interval |
| `site_cap_kw` | number \| null | Resolved site cap: min of a validated schedule, else the requested cap, else the scenario's static `model.site_cap_kw` |
| `app_version` | string \| null | VCN-BENCH version that produced the run |

Populated only by the bridge. The CLI and loadtest paths leave every field `null`.

## `operator_declared` (Phase 42, RDECL-08): claims, not evidence

The server copies these nine fields verbatim from the run row, as typed by a person.
**Nothing here is checked against the run.** They let a reviewer see which CSMS build or
ticket the operator believed they were testing. None of it proves anything.

| Field | Type | Description |
|-------|------|-------------|
| `label` | string \| null | Short human name for the run |
| `csms_product` | string \| null | CSMS product the operator says was under test |
| `csms_version` | string \| null | CSMS version the operator says was under test |
| `environment` | string \| null | Where the operator says it ran |
| `tags` | string[] \| null | Normalised tags (trimmed, lowercased, deduped) |
| `algorithm` | string \| null | Control algorithm the operator says was in play |
| `ticket` | string \| null | Tracking ticket |
| `operator` | string \| null | Who ran it |
| `notes` | string \| null | Free text |

- **`null` for the whole block**: nothing was declared. Like `site_limit_injection`, this is
  unknown and must never be read as a positive. `{}` is never written.
- **`null` for one field**: that field was left blank. Blank values are dropped on write, so
  `""` never reaches the manifest.
- **The block is a sibling of `execution`, `scenario` and `measured`, and never nests inside
  any of them.** A test in `core/contracts/run_manifest.test.js` asserts no declared value
  appears in any of those blocks.
- **A declared value must never reach an AI compliance verdict.** `computeAiSummary` receives
  an explicit allow-list of scenario fields and no declared field, and
  `server/aiAnalysis.operatorMetadataExclusion.test.ts` locks that by asserting the serialised
  summary and the built system prompt contain none of them. This is the same reasoning as
  `cap_provenance`: a cap the scenario merely declared is never `verified`.
- **The manifest is written once, at run end.** A later `PATCH /api/runs/:id/metadata` does
  not rewrite it, so an archived audit pack records the claim as it stood when the run
  finished.
- In the audit pack, these render in their own `## Operator-Declared (Unverified)` table,
  below the Run Information table and never merged into it.

## `site_limit_injection` (F138)

Records whether the bridge pushed the scenario's `site_limit_schedule` to the Opti-VGI
sidecar. This is a deliberate silent-skip: if the sidecar is unreachable, the bridge logs a
warning and the run proceeds, and Opti-VGI falls back to its own `SITE_POWER_LIMIT_KW`
(default 50). Without this record, you could not tell a *dispatched* cap from one that was
merely *requested*, and `ai-summary.json` certified compliance against caps that were never
applied.

| Field | Type | Description |
|-------|------|-------------|
| `status` | string | `applied` \| `failed` \| `not_attempted` |
| `steps` | number | Schedule steps pushed; 0 when nothing was requested |
| `sidecar_url` | string | Resolved `OPTIVGI_SIDECAR_URL` at run start |
| `error` | string \| null | Failure reason; null on success and on `not_attempted` |

- **`applied`**: the sidecar returned 2xx. This is the only value that licenses a compliance
  claim against the requested cap.
- **`failed`**: a schedule was present but the push did not succeed (non-2xx, timeout,
  connection refused). The fleet ran on Opti-VGI's fallback cap.
- **`not_attempted`**: the scenario carried no schedule, so nothing was pushed. (The bridge
  still fires a `DELETE` in this case, so a previous run's schedule cannot leak in.)
- **`null`** (the whole object): **unknown, and must never be read as `applied`.** Produced by
  the CLI and loadtest paths, which do not perform injection, and by every run recorded before
  this field existed.

The bridge computes this **fail-closed**: when a schedule is present, the value starts at
`failed` and flips to `applied` only on a 2xx response, so no crash path can be mistaken for
success.

Caveat: the block is only written when a manifest is written at all (see above).

A **malformed** `site_limit_schedule` no longer reaches this field (F142). `validateSiteLimitSchedule()`
in `server/bridge.ts` runs before the push and throws, failing the run with an operator-facing
message, rather than treating the malformed value as "no schedule" and clearing the cap. Absent,
`null` and `[]` still mean "no schedule" and still fire the clearing `DELETE`; `kw: 0` remains
valid (full curtailment), so the check is on shape, never truthiness.

Consumer: `server/routes.ts` reads `site_limit_injection.status` and passes it to
`computeAiSummary`, which publishes it as `cap_provenance` in `ai-summary.json`.

## `vcn_config_injection` (Phase 45, OPTI-02)

Records whether the per-VCN config (each VCN's energy target and power ceiling) reached the
Opti-VGI sidecar's `/vcn_config` endpoint, keyed by the OCPP charge-box identity string. Like
site-limit injection, this is a deliberate silent-skip: if the sidecar is unreachable, the
bridge logs a warning and the run proceeds, and Opti-VGI falls back to its registration-time
`CONN_XX_*` defaults for every station. Without this record, you could not tell a *dispatched*
per-VCN overlay from one that was merely *requested*, for the same reason `site_limit_injection`
matters for the site cap.

| Field | Type | Description |
|-------|------|-------------|
| `status` | string | `applied` \| `failed` \| `not_attempted` |
| `vcns` | number | Per-VCN entries pushed; 0 when nothing was requested |
| `sidecar_url` | string | Resolved `OPTIVGI_SIDECAR_URL` at run start |
| `error` | string \| null | Failure reason; null on success and on `not_attempted` |

- **`applied`**: the sidecar returned 2xx. This is the only value that licenses treating the
  per-VCN overlay as in effect.
- **`failed`**: entries existed but the push did not succeed (non-2xx, timeout, connection
  refused). Every station in the run is on its registration-time default.
- **`not_attempted`**: there was nothing to push: no resolvable charge box identities (the
  stub adapter), or no VCN yielded a usable energy target. (The bridge still fires a `DELETE`
  in this case, so a previous run's per-VCN overlay cannot leak in.)
- **`null`** (the whole object): **unknown, and must never be read as `applied`.** Produced by
  the CLI and loadtest paths, which do not perform this injection, and by every run recorded
  before this field existed.

The bridge computes this **fail-closed**, identically to `site_limit_injection`: once there is
at least one entry to push, the value starts at `failed` and is flipped to `applied` only on a
2xx response.

Caveat: the block is only written when a manifest is written at all (see above).

## `config_hash`: why 1.0.0 values cannot be compared to later ones

`hashConfig()` (`core/contracts/run_manifest.js`) canonicalizes before hashing: it sorts object
keys recursively at every depth, preserves array order, then runs SHA-256 over the resulting
JSON and truncates to 16 hex chars.

- **Key order does not matter.** Two YAML files that differ only in the order they list keys
  produce the same hash.
- **Content does matter, at any depth.** A change to `adapter.options.url` or
  `vcn_cohort.count` moves the hash.
- **Array order does matter.** `timeline` and `site_limit_schedule` steps are ordered data;
  reordering them is a real difference and the hash reflects it.

### The 1.0.0 hashes are broken: do not compare across the version boundary (F141)

Manifests carrying `contracts.run_manifest: "1.0.0"` used this code to hash:

```js
JSON.stringify(config, Object.keys(config).sort())
```

The second argument of `JSON.stringify` is a **replacer allow-list, not a sort order.** It kept
only property names drawn from the *top-level* key set and applied that same filter at every
depth, so nested objects collapsed to `{}`. On a real scenario
(`.planning/milestones/v1.3-phases/19-scale-ramp/artifacts/tier-6vcn/resolved_scenario.json`)
only **1710 of 9782 bytes** reached the hash, erasing `adapter`, `assertions` and `_resolved`.
These two hashed identically:

```js
hashConfig({ name:'s', version:'1.0', adapter:{type:'ocpp16j', options:{url:'ws://prod:8092'}}, vcn_cohort:{count:1000} })
hashConfig({ name:'s', version:'1.0', adapter:{type:'stub',    options:{url:'ws://localhost:1'}}, vcn_cohort:{count:1000} })
// both 964b751d36369ed8 under 1.0.0
```

A 1000-VCN production run and a 1-VCN stub run shared a fingerprint. **Archived 1.0.0 manifests
cannot be re-hashed:** the input is gone. Treat any `config_hash` on a 1.0.0 manifest as
meaningless, and never compare one across the 1.0.0 boundary. Hashes from 1.1.0 and 1.2.0 are
comparable with each other, since 1.2.0 is additive and did not touch `hashConfig`.

For byte-level integrity of the scenario itself, use `checksums.txt` in the audit pack: a real
SHA-256 over the full `resolved_scenario.json`, unaffected by any of this.

## Validation

`validateRunManifest()` requires:

- `schema_version`
- `contracts`
- `run_id`
- `scenario.path`
- `scenario.config_hash`
- `adapter.type`
- `adapter.config_hash`
- `execution.start_time`
- `execution.status`
- `cohort.vcn_count`

`site_limit_injection` and `vcn_config_injection` are **not** required: both are legitimately
`null` on the CLI and loadtest paths. Neither is `measured` nor `operator_declared`, for the
same reason: most runs declare nothing, and a validator that rejected them would be worse than
no validator.
