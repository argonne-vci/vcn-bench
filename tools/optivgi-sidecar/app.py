# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

"""
Opti-VGI Site Limit Sidecar — Flask REST API

Serves a time-varying site power limit schedule for Opti-VGI's
get_peak_power_demand override to poll each SCM cycle.

State is stored durably in a JSON file at STATE_FILE (default
/tmp/optivgi_schedule.json) using atomic os.replace() writes.
This is safe across multi-process WSGI workers — all processes
read from the same file regardless of which worker received the POST
(REVIEWS HIGH #1 — file-based state is worker-process-safe).

Endpoints:
  POST /site_limit_schedule  — write new schedule (fully overwrites)
  GET  /site_limit_schedule  — read current step (elapsed-based lookup)
  DELETE /site_limit_schedule — clear state file (idempotent)
  POST /vcn_config           — write per-station VCN config overlay (fully overwrites,
                                Phase 45 OPTI-02 — see set_vcn_config's docstring for the
                                wire contract)
  GET  /vcn_config           — read current per-station VCN config overlay
  DELETE /vcn_config         — clear per-station VCN config overlay (idempotent)

Access control (F139):
  Anyone who can reach this port can rewrite or clear the fleet's site power
  cap. It is safe today ONLY because port 5100 is not opened in the EC2
  security group — reach it over an SSH tunnel, see docs/optivgi-sidecar.md.
  Set OPTIVGI_SIDECAR_TOKEN to additionally require an
  `Authorization: Bearer <token>` header. That is defence in depth, NOT a
  licence to publish the port.
"""
from flask import Flask, request, jsonify
from datetime import datetime, timezone
import hmac
import json
import math
import os
import tempfile
import errno
import logging

app = Flask(__name__)
logger = logging.getLogger(__name__)

# State file path — overridable via env var (used by tests for isolation)
STATE_FILE = os.getenv("OPTIVGI_STATE_FILE", "/tmp/optivgi_schedule.json")

# Phase 45 OPTI-02 — a SEPARATE state file for /vcn_config (T-45-06): a write to one
# endpoint must never be able to clobber the other's state.
VCN_CONFIG_STATE_FILE = os.getenv("OPTIVGI_VCN_CONFIG_STATE_FILE", "/tmp/optivgi_vcn_config.json")

# Default site power limit when no schedule has been posted
DEFAULT_SITE_POWER_LIMIT_KW = float(os.getenv("SITE_POWER_LIMIT_KW", "50"))


# ─── Access control (F139) ──────────────────────────────────────────────────

def _expected_token() -> str:
    """Read the token per-request so tests and restarts pick up changes."""
    return os.getenv("OPTIVGI_SIDECAR_TOKEN", "")


@app.before_request
def _require_token():
    """Reject unauthenticated writes when a token is configured.

    Opt-in on purpose. The deployed stack reaches this sidecar over an SSH
    tunnel with no token set, and making the token mandatory would break that
    working deployment on upgrade. When OPTIVGI_SIDECAR_TOKEN is unset the
    sidecar behaves exactly as before and warns once, so the open state is at
    least visible in the logs rather than silent.

    Note this is NOT a substitute for keeping port 5100 closed: a shared secret
    passed in a header over plain HTTP is only as private as the network path.
    """
    token = _expected_token()
    if not token:
        if not getattr(app, "_warned_no_token", False):
            app._warned_no_token = True
            logger.warning(
                "OPTIVGI_SIDECAR_TOKEN is not set — every caller who can reach this "
                "port can rewrite or clear the site power cap. This is safe only while "
                "port 5100 stays closed in the security group (F139)."
            )
        return None

    supplied = request.headers.get("Authorization", "")
    prefix = "Bearer "
    supplied = supplied[len(prefix):] if supplied.startswith(prefix) else ""
    # compare_digest: constant-time, so a wrong token cannot be recovered by
    # timing how long the comparison takes.
    if not hmac.compare_digest(supplied, token):
        logger.warning("Rejected %s %s — bad or missing token", request.method, request.path)
        return jsonify({"error": "Unauthorized"}), 401
    return None


# ─── State helpers ──────────────────────────────────────────────────────────

def _read_state() -> dict:
    """Read state from STATE_FILE. Returns empty default on any read error."""
    state_file = os.getenv("OPTIVGI_STATE_FILE", STATE_FILE)
    try:
        with open(state_file, "r") as f:
            return json.load(f)
    except (FileNotFoundError, OSError) as exc:
        if isinstance(exc, OSError) and exc.errno != errno.ENOENT:
            logger.warning("State file read error (OSError %d): %s", exc.errno, exc)
        return {"schedule": [], "run_start_utc": None}
    except Exception as exc:
        logger.warning("State file corrupted or unreadable: %s", exc)
        return {"schedule": [], "run_start_utc": None}


def _write_state_atomic(state: dict) -> None:
    """Write state to STATE_FILE atomically via tempfile + os.replace.

    Atomic on POSIX: prevents partial writes if the process is killed mid-write.
    All workers/processes that subsequently read STATE_FILE see a consistent view.
    """
    state_file = os.getenv("OPTIVGI_STATE_FILE", STATE_FILE)
    state_dir = os.path.dirname(state_file) or "/tmp"
    fd, tmp_path = tempfile.mkstemp(dir=state_dir, suffix=".json.tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(state, f)
        os.replace(tmp_path, state_file)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _delete_state() -> None:
    """Remove STATE_FILE. Silently ignores FileNotFoundError (idempotent)."""
    state_file = os.getenv("OPTIVGI_STATE_FILE", STATE_FILE)
    try:
        os.remove(state_file)
    except FileNotFoundError:
        pass  # idempotent — no error if already absent


# ─── VCN config state helpers (Phase 45 OPTI-02) ────────────────────────────
#
# Mirror _read_state/_write_state_atomic/_delete_state exactly, but against
# VCN_CONFIG_STATE_FILE — a separate file so /vcn_config and /site_limit_schedule
# can never clobber each other's state (T-45-06).

def _read_vcn_config_state() -> dict:
    """Read state from VCN_CONFIG_STATE_FILE. Returns empty default on any read error."""
    state_file = os.getenv("OPTIVGI_VCN_CONFIG_STATE_FILE", VCN_CONFIG_STATE_FILE)
    try:
        with open(state_file, "r") as f:
            return json.load(f)
    except (FileNotFoundError, OSError) as exc:
        if isinstance(exc, OSError) and exc.errno != errno.ENOENT:
            logger.warning("VCN config state file read error (OSError %d): %s", exc.errno, exc)
        return {"run_id": None, "by_station": {}}
    except Exception as exc:
        logger.warning("VCN config state file corrupted or unreadable: %s", exc)
        return {"run_id": None, "by_station": {}}


def _write_vcn_config_state_atomic(state: dict) -> None:
    """Write state to VCN_CONFIG_STATE_FILE atomically via tempfile + os.replace."""
    state_file = os.getenv("OPTIVGI_VCN_CONFIG_STATE_FILE", VCN_CONFIG_STATE_FILE)
    state_dir = os.path.dirname(state_file) or "/tmp"
    fd, tmp_path = tempfile.mkstemp(dir=state_dir, suffix=".json.tmp")
    try:
        with os.fdopen(fd, "w") as f:
            json.dump(state, f)
        os.replace(tmp_path, state_file)
    except Exception:
        try:
            os.unlink(tmp_path)
        except OSError:
            pass
        raise


def _delete_vcn_config_state() -> None:
    """Remove VCN_CONFIG_STATE_FILE. Silently ignores FileNotFoundError (idempotent)."""
    state_file = os.getenv("OPTIVGI_VCN_CONFIG_STATE_FILE", VCN_CONFIG_STATE_FILE)
    try:
        os.remove(state_file)
    except FileNotFoundError:
        pass  # idempotent — no error if already absent


# ─── Routes ─────────────────────────────────────────────────────────────────

@app.post("/site_limit_schedule")
def set_schedule():
    """POST {run_start_utc, schedule: [{offset_s, kw}]} — fully overwrites state.

    Validation:
      - offset_s must be a number and >= 0
      - kw must be a number and >= 0 (zero kW is valid full-curtailment; REVIEWS HIGH #2)
    Schedule is sorted ascending by offset_s before writing.
    """
    body = request.get_json(silent=True)
    if body is None:
        return jsonify({"error": "Request body must be JSON"}), 400

    schedule = body.get("schedule", [])
    if not isinstance(schedule, list):
        return jsonify({"error": "schedule must be an array"}), 400

    # Validate each step
    for i, step in enumerate(schedule):
        offset_s = step.get("offset_s")
        kw = step.get("kw")

        if not isinstance(offset_s, (int, float)):
            return jsonify({"error": f"Step {i}: offset_s must be a number"}), 400
        if offset_s < 0:
            return jsonify({"error": f"Step {i}: offset_s must be >= 0 (got {offset_s})"}), 400

        if not isinstance(kw, (int, float)):
            return jsonify({"error": f"Step {i}: kw must be a number"}), 400
        if kw < 0:
            return jsonify({"error": f"Step {i}: kw must be >= 0 (got {kw}); negative kw is not valid"}), 400

    # Sort ascending by offset_s (normalize unsorted input)
    sorted_schedule = sorted(schedule, key=lambda s: s["offset_s"])

    new_state = {
        "schedule": sorted_schedule,
        "run_start_utc": body.get("run_start_utc"),
    }
    _write_state_atomic(new_state)

    logger.info(
        "Schedule updated: %d steps, run_start_utc=%s",
        len(sorted_schedule), new_state["run_start_utc"],
    )
    return jsonify({"ok": True}), 200


@app.get("/site_limit_schedule")
def get_schedule():
    """GET current site limit step based on elapsed time since run_start_utc.

    Returns:
      {current_kw, schedule, elapsed_s}

    Falls back to SITE_POWER_LIMIT_KW env default when:
      - state file is missing
      - schedule is empty
      - run_start_utc is None
    """
    state = _read_state()
    # Read env fresh each request (allow env changes without restart)
    default_kw = float(os.getenv("SITE_POWER_LIMIT_KW", "50"))

    sched = state.get("schedule", [])
    run_start_utc = state.get("run_start_utc")

    if not sched or run_start_utc is None:
        return jsonify({"current_kw": default_kw, "schedule": [], "elapsed_s": 0}), 200

    # Parse run_start_utc — ensure timezone-aware datetime
    try:
        run_start_dt = datetime.fromisoformat(run_start_utc.replace("Z", "+00:00"))
    except (ValueError, AttributeError):
        return jsonify({"current_kw": default_kw, "schedule": [], "elapsed_s": 0}), 200
    elapsed_s = max(0.0, (datetime.now(timezone.utc) - run_start_dt).total_seconds())

    # Walk schedule picking highest offset_s <= elapsed_s
    # Start with default_kw in case first step offset > 0
    current_kw = default_kw
    for step in sched:
        if step["offset_s"] <= elapsed_s:
            current_kw = step["kw"]
        else:
            break  # schedule is sorted — no need to continue

    return jsonify({
        "current_kw": current_kw,
        "schedule": sched,
        "elapsed_s": elapsed_s,
    }), 200


@app.delete("/site_limit_schedule")
def delete_schedule():
    """DELETE — clear state file. Idempotent (200 even if file was absent).

    bridge.ts calls this unconditionally for no-schedule runs to guarantee
    no stale state leaks into run N+1 (REVIEWS HIGH #3, SC4 protection).
    """
    _delete_state()
    logger.info("State file cleared via DELETE")
    return jsonify({"ok": True}), 200


# ─── /vcn_config routes (Phase 45 OPTI-02) ──────────────────────────────────
#
# Registered on the same `app` object as the routes above, so the app-wide
# `@app.before_request` `_require_token()` hook (lines ~56-88) protects these
# routes automatically — no new auth code, and no secondary routing object
# that would bypass before_request.

@app.post("/vcn_config")
def set_vcn_config():
    """POST {run_id, vcns: [{station_id, connector_id, energy_needed_kwh, max_power_kw}]} —
    fully overwrites state (not a merge).

    This docstring is the single source of truth for the /vcn_config wire shape —
    both the Python and TypeScript test suites assert against it.

    Request body:

        {
          "run_id": "<uuid string or null>",
          "vcns": [
            {"station_id": "VCN-BENCH_000", "connector_id": 1, "energy_needed_kwh": 54.667,
             "max_power_kw": 7.2}
          ]
        }

    GET /vcn_config response:

        {
          "run_id": "<uuid string or null>",
          "by_station": {
            "VCN-BENCH_000": {"connector_id": 1, "energy_needed_kwh": 54.667, "max_power_kw": 7.2}
          }
        }

    `by_station` is keyed by the OCPP charge box identity STRING — never the vendor's
    integer EV.station_id index (see tools/internal/optivgi_app_override.py's apply_vcn_config_overlay
    for the consuming side of this join).

    Validation (ASVS V5, mirrors set_schedule()'s shape — T-45-12):
      - each entry must be an object.
      - `station_id` must be a non-empty string. An `int` is rejected explicitly: the
        vendor's `EV.station_id` is a 0-based index, not a charge box identity, and
        accepting one here would store an overlay under a key that can never match a
        real station (T-45-13).
      - `connector_id`, when present, must be an int (not a bool) that is >= 1.
      - `energy_needed_kwh`, when present, must be a finite int/float (not a bool) that
        is >= 0. Zero is a real value — a VCN with no remaining energy need — and must
        be accepted, never rejected on truthiness (the F142 lesson).
      - `max_power_kw`, when present, follows the identical numeric/`>= 0` rule. Zero
        means no charging power allowed, which is also a real, acceptable value.
      - at least one of `energy_needed_kwh` or `max_power_kw` must be present — an
        entry that overrides nothing is a caller mistake, not a no-op.

    The first invalid entry rejects the WHOLE request with HTTP 400 and writes nothing
    (T-45-12) — a partially-applied POST would leave the fleet in a mix of new and stale
    overrides, which is worse than rejecting outright.
    """
    body = request.get_json(silent=True)
    if body is None:
        return jsonify({"error": "Request body must be JSON"}), 400

    vcns = body.get("vcns", [])
    if not isinstance(vcns, list):
        return jsonify({"error": "vcns must be an array"}), 400

    by_station = {}
    for i, entry in enumerate(vcns):
        if not isinstance(entry, dict):
            return jsonify({
                "error": f"vcns[{i}] must be an object with station_id and energy_needed_kwh"
            }), 400

        station_id = entry.get("station_id")
        if isinstance(station_id, bool) or not isinstance(station_id, str) or not station_id:
            return jsonify({
                "error": (
                    f"vcns[{i}]: station_id must be a non-empty string identifying the OCPP "
                    "charge box (e.g. 'VCN-BENCH_000') — an integer is the vendor's internal "
                    "EV.station_id index, not a charge box identity, and is rejected here"
                )
            }), 400

        connector_id = entry.get("connector_id")
        if connector_id is not None and (
            isinstance(connector_id, bool) or not isinstance(connector_id, int) or connector_id < 1
        ):
            return jsonify({"error": f"vcns[{i}]: connector_id must be an integer >= 1"}), 400

        energy_needed_kwh = entry.get("energy_needed_kwh")
        if energy_needed_kwh is not None and (
            isinstance(energy_needed_kwh, bool)
            or not isinstance(energy_needed_kwh, (int, float))
            or not math.isfinite(energy_needed_kwh)
            or energy_needed_kwh < 0
        ):
            return jsonify({
                "error": (
                    f"vcns[{i}]: energy_needed_kwh must be a finite number >= 0 "
                    "(0 is valid — it means no remaining energy need)"
                )
            }), 400

        max_power_kw = entry.get("max_power_kw")
        if max_power_kw is not None and (
            isinstance(max_power_kw, bool)
            or not isinstance(max_power_kw, (int, float))
            or not math.isfinite(max_power_kw)
            or max_power_kw < 0
        ):
            return jsonify({
                "error": (
                    f"vcns[{i}]: max_power_kw must be a finite number >= 0 "
                    "(0 is valid — it means no charging power allowed)"
                )
            }), 400

        if energy_needed_kwh is None and max_power_kw is None:
            return jsonify({
                "error": (
                    f"vcns[{i}]: at least one of energy_needed_kwh or max_power_kw must be "
                    "present"
                )
            }), 400

        by_station[station_id] = {
            "connector_id": connector_id if connector_id is not None else 1,
            "energy_needed_kwh": energy_needed_kwh,
            "max_power_kw": max_power_kw,
        }

    new_state = {"run_id": body.get("run_id"), "by_station": by_station}
    _write_vcn_config_state_atomic(new_state)

    logger.info("VCN config updated: %d station(s), run_id=%s", len(by_station), new_state["run_id"])
    return jsonify({"ok": True}), 200


@app.get("/vcn_config")
def get_vcn_config():
    """GET the stored per-station VCN config overlay.

    Returns {"run_id": null, "by_station": {}} with HTTP 200 when no state file exists —
    an empty overlay is a valid answer, not an error.
    """
    state = _read_vcn_config_state()
    return jsonify({
        "run_id": state.get("run_id"),
        "by_station": state.get("by_station", {}),
    }), 200


@app.delete("/vcn_config")
def delete_vcn_config():
    """DELETE — clear the per-station VCN config overlay. Idempotent (200 even if no
    state file exists), mirroring delete_schedule()'s shape exactly.

    The bridge calls this on every run that has nothing to inject (so a previous run's
    per-VCN overrides can never leak into run N+1), which means this runs far more often
    than the POST and must never error.
    """
    _delete_vcn_config_state()
    logger.info("VCN config state file cleared via DELETE")
    return jsonify({"ok": True}), 200


# ─── Entry point ────────────────────────────────────────────────────────────

if __name__ == "__main__":
    app.run(host="0.0.0.0", port=5000)
