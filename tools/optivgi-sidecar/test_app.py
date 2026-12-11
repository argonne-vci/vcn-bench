# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

"""
pytest tests for tools/optivgi-sidecar/app.py

Covers all 11 required behaviors:
  1. POST stores schedule; GET reads current step (t=0 → first step)
  2. Elapsed-based lookup (shift run_start_utc 400s back → middle step)
  3. Default fallback when state file missing
  4. Default fallback when state file has empty schedule
  5. Negative offset_s rejected with HTTP 400
  6a. kw == 0 accepted (valid full-curtailment DR scenario) — REVIEWS HIGH #2
  6b. kw < 0 rejected with HTTP 400
  7. Unsorted schedule normalized (sorted ascending by offset_s)
  8. POST is overwrite, not append (second POST fully replaces first)
  9. DELETE clears state; subsequent GET returns default — REVIEWS HIGH #3
  10. DELETE on missing file is idempotent (returns 200, never 404)
  11. Multi-process durability: file written outside HTTP → readable via HTTP
"""
import json
import os
import tempfile
from datetime import datetime, timezone, timedelta

import pytest

# Import app and helpers (module-level names; fixture overrides STATE_FILE path)
import app as sidecar_module
from app import app as flask_app, _write_state_atomic, _write_vcn_config_state_atomic


# ─── Fixtures ──────────────────────────────────────────────────────────────

@pytest.fixture(autouse=True)
def _isolated_state_file(tmp_path, monkeypatch):
    """Give each test its own STATE_FILE path and clean up after."""
    tmp_state = str(tmp_path / "optivgi_schedule.json")
    monkeypatch.setenv("OPTIVGI_STATE_FILE", tmp_state)
    monkeypatch.setattr(sidecar_module, "STATE_FILE", tmp_state)
    yield tmp_state
    if os.path.exists(tmp_state):
        os.remove(tmp_state)


@pytest.fixture(autouse=True)
def _env_defaults(monkeypatch):
    """Fix SITE_POWER_LIMIT_KW to 50 for predictable defaults."""
    monkeypatch.setenv("SITE_POWER_LIMIT_KW", "50")


@pytest.fixture(autouse=True)
def _isolated_vcn_config_state_file(tmp_path, monkeypatch):
    """Give each test its own VCN_CONFIG_STATE_FILE path and clean up after.

    Mirrors _isolated_state_file above, but points at the SEPARATE resource
    /vcn_config uses (OPTIVGI_VCN_CONFIG_STATE_FILE / VCN_CONFIG_STATE_FILE) — a
    write to one endpoint must never be observable through the other (T-45-16).
    Does not reuse or overload the OPTIVGI_STATE_FILE fixture above.
    """
    tmp_vcn_state = str(tmp_path / "optivgi_vcn_config.json")
    monkeypatch.setenv("OPTIVGI_VCN_CONFIG_STATE_FILE", tmp_vcn_state)
    monkeypatch.setattr(sidecar_module, "VCN_CONFIG_STATE_FILE", tmp_vcn_state)
    yield tmp_vcn_state
    if os.path.exists(tmp_vcn_state):
        os.remove(tmp_vcn_state)


@pytest.fixture()
def client():
    flask_app.config["TESTING"] = True
    with flask_app.test_client() as c:
        yield c


# ─── Helper ────────────────────────────────────────────────────────────────

def _make_valid_payload(schedule=None, run_start_utc=None):
    if schedule is None:
        schedule = [
            {"offset_s": 0, "kw": 100},
            {"offset_s": 300, "kw": 30},
            {"offset_s": 600, "kw": 100},
        ]
    if run_start_utc is None:
        run_start_utc = datetime.now(timezone.utc).isoformat()
    return {"run_start_utc": run_start_utc, "schedule": schedule}


# ─── Test 1: POST stores + GET reads current step ─────────────────────────

def test_post_and_get_current_step(client):
    """POST a valid schedule; immediate GET should return first step (offset 0)."""
    payload = _make_valid_payload()
    r = client.post(
        "/site_limit_schedule",
        json=payload,
        content_type="application/json",
    )
    assert r.status_code == 200
    assert r.get_json() == {"ok": True}

    r2 = client.get("/site_limit_schedule")
    assert r2.status_code == 200
    data = r2.get_json()
    assert data["current_kw"] == 100  # first step at offset_s 0
    assert data["elapsed_s"] >= 0
    assert len(data["schedule"]) == 3


# ─── Test 2: Elapsed-based lookup ─────────────────────────────────────────

def test_elapsed_based_lookup(client, _isolated_state_file):
    """Write state file with run_start_utc 400s in past; GET should return step at offset 300."""
    payload = _make_valid_payload()
    r = client.post(
        "/site_limit_schedule",
        json=payload,
        content_type="application/json",
    )
    assert r.status_code == 200

    # Mutate state file: shift run_start_utc 400s into the past
    with open(_isolated_state_file, "r") as f:
        state = json.load(f)
    past_dt = datetime.now(timezone.utc) - timedelta(seconds=400)
    state["run_start_utc"] = past_dt.isoformat()
    with open(_isolated_state_file, "w") as f:
        json.dump(state, f)

    r2 = client.get("/site_limit_schedule")
    data = r2.get_json()
    assert data["current_kw"] == 30  # step at offset_s 300 is active at elapsed ~400s
    assert data["elapsed_s"] >= 390  # at least ~390s elapsed


# ─── Test 3: Default fallback — file missing ──────────────────────────────

def test_default_fallback_file_missing(client, _isolated_state_file):
    """When state file does not exist, GET returns env default."""
    assert not os.path.exists(_isolated_state_file)
    r = client.get("/site_limit_schedule")
    data = r.get_json()
    assert r.status_code == 200
    assert data["current_kw"] == 50.0
    assert data["schedule"] == []
    assert data["elapsed_s"] == 0


# ─── Test 4: Default fallback — empty schedule in file ────────────────────

def test_default_fallback_empty_schedule(client, _isolated_state_file):
    """When state file contains empty schedule, GET returns env default."""
    with open(_isolated_state_file, "w") as f:
        json.dump({"schedule": [], "run_start_utc": None}, f)

    r = client.get("/site_limit_schedule")
    data = r.get_json()
    assert r.status_code == 200
    assert data["current_kw"] == 50.0
    assert data["schedule"] == []
    assert data["elapsed_s"] == 0


# ─── Test 5: Negative offset_s rejected ───────────────────────────────────

def test_negative_offset_rejected(client):
    """POST with negative offset_s should return HTTP 400 mentioning offset_s."""
    payload = {
        "run_start_utc": datetime.now(timezone.utc).isoformat(),
        "schedule": [{"offset_s": -1, "kw": 100}],
    }
    r = client.post(
        "/site_limit_schedule",
        json=payload,
        content_type="application/json",
    )
    assert r.status_code == 400
    data = r.get_json()
    assert "offset_s" in str(data)


# ─── Test 6a: kw == 0 accepted (full-curtailment DR — REVIEWS HIGH #2) ────

def test_kw_zero_accepted(client):
    """kw = 0 is a valid full-curtailment / grid-outage scenario (REVIEWS HIGH #2)."""
    payload = {
        "run_start_utc": datetime.now(timezone.utc).isoformat(),
        "schedule": [{"offset_s": 0, "kw": 0}],
    }
    r = client.post(
        "/site_limit_schedule",
        json=payload,
        content_type="application/json",
    )
    assert r.status_code == 200
    assert r.get_json() == {"ok": True}


# ─── Test 6b: kw < 0 rejected ─────────────────────────────────────────────

def test_negative_kw_rejected(client):
    """POST with kw < 0 should return HTTP 400 mentioning kw."""
    payload = {
        "run_start_utc": datetime.now(timezone.utc).isoformat(),
        "schedule": [{"offset_s": 0, "kw": -50}],
    }
    r = client.post(
        "/site_limit_schedule",
        json=payload,
        content_type="application/json",
    )
    assert r.status_code == 400
    data = r.get_json()
    assert "kw" in str(data)


# ─── Test 7: Unsorted schedule normalized ─────────────────────────────────

def test_unsorted_schedule_normalized(client, _isolated_state_file):
    """POST with unsorted schedule (300 before 0) → file stores sorted; GET correct."""
    payload = {
        "run_start_utc": datetime.now(timezone.utc).isoformat(),
        "schedule": [
            {"offset_s": 300, "kw": 30},
            {"offset_s": 0, "kw": 100},
        ],
    }
    r = client.post(
        "/site_limit_schedule",
        json=payload,
        content_type="application/json",
    )
    assert r.status_code == 200

    with open(_isolated_state_file, "r") as f:
        state = json.load(f)
    offsets = [s["offset_s"] for s in state["schedule"]]
    assert offsets == sorted(offsets), "State file schedule is not sorted ascending"

    r2 = client.get("/site_limit_schedule")
    data = r2.get_json()
    assert data["current_kw"] == 100  # offset 0 step active immediately


# ─── Test 8: POST is overwrite, not append ────────────────────────────────

def test_post_overwrites_prior_schedule(client):
    """Second POST replaces the full schedule; only the new schedule is active."""
    # First POST: 2-step schedule
    payload1 = {
        "run_start_utc": datetime.now(timezone.utc).isoformat(),
        "schedule": [
            {"offset_s": 0, "kw": 100},
            {"offset_s": 300, "kw": 50},
        ],
    }
    r1 = client.post("/site_limit_schedule", json=payload1, content_type="application/json")
    assert r1.status_code == 200

    # Second POST: 1-step schedule
    payload2 = {
        "run_start_utc": datetime.now(timezone.utc).isoformat(),
        "schedule": [{"offset_s": 0, "kw": 75}],
    }
    r2 = client.post("/site_limit_schedule", json=payload2, content_type="application/json")
    assert r2.status_code == 200

    # GET after second POST must reflect ONLY the 1-step schedule
    r3 = client.get("/site_limit_schedule")
    data = r3.get_json()
    assert len(data["schedule"]) == 1
    assert data["current_kw"] == 75
    assert data["schedule"][0]["kw"] == 75


# ─── Test 9: DELETE clears state; GET returns default ─────────────────────

def test_delete_clears_state(client):
    """POST a schedule, DELETE, then GET returns env default (REVIEWS HIGH #3)."""
    payload = _make_valid_payload()
    r = client.post("/site_limit_schedule", json=payload, content_type="application/json")
    assert r.status_code == 200

    rd = client.delete("/site_limit_schedule")
    assert rd.status_code == 200
    assert rd.get_json() == {"ok": True}

    r2 = client.get("/site_limit_schedule")
    data = r2.get_json()
    assert data["current_kw"] == 50.0
    assert data["schedule"] == []
    assert data["elapsed_s"] == 0


# ─── Test 10: DELETE on missing file is idempotent ────────────────────────

def test_delete_idempotent_no_file(client, _isolated_state_file):
    """DELETE when state file does not exist must return 200 (never 404)."""
    assert not os.path.exists(_isolated_state_file)
    r = client.delete("/site_limit_schedule")
    assert r.status_code == 200
    assert r.get_json() == {"ok": True}


# ─── Test 11: Multi-process durability ────────────────────────────────────

def test_multiprocess_durability(client, _isolated_state_file):
    """Write state file directly (simulates worker-1 POST); GET reads it (worker-2)."""
    now_iso = datetime.now(timezone.utc).isoformat()
    state = {
        "schedule": [{"offset_s": 0, "kw": 42}],
        "run_start_utc": now_iso,
    }
    _write_state_atomic(state)

    r = client.get("/site_limit_schedule")
    assert r.status_code == 200
    data = r.get_json()
    assert data["current_kw"] == 42
    assert len(data["schedule"]) == 1
    assert data["schedule"][0]["kw"] == 42


# ─── F139: optional shared-secret access control ───────────────────────────
#
# Anyone who can reach this service can rewrite or clear the fleet's site power
# cap. It is safe today only because port 5100 is not opened in the EC2 security
# group. OPTIVGI_SIDECAR_TOKEN adds defence in depth on top of that.
#
# Opt-in by design: the deployed stack reaches the sidecar over an SSH tunnel
# with no token set, and making it mandatory would break that on upgrade. Every
# test above runs with the variable unset, which is itself the regression guard
# for the unauthenticated path.


def test_no_token_configured_leaves_every_endpoint_open(client):
    """Unset token == previous behaviour exactly. The 11 tests above rely on this."""
    r = client.post("/site_limit_schedule", json=_make_valid_payload())
    assert r.status_code == 200
    assert client.get("/site_limit_schedule").status_code == 200
    assert client.delete("/site_limit_schedule").status_code == 200


def test_token_configured_rejects_missing_header(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    r = client.post("/site_limit_schedule", json=_make_valid_payload())
    assert r.status_code == 401
    assert r.get_json()["error"] == "Unauthorized"


def test_token_configured_rejects_wrong_token(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    r = client.post(
        "/site_limit_schedule",
        json=_make_valid_payload(),
        headers={"Authorization": "Bearer wrong-token"},
    )
    assert r.status_code == 401


def test_token_configured_rejects_bare_token_without_bearer(client, monkeypatch):
    """The scheme is required — a bare value must not authenticate."""
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    r = client.post(
        "/site_limit_schedule",
        json=_make_valid_payload(),
        headers={"Authorization": "s3cret-token"},
    )
    assert r.status_code == 401


def test_token_configured_accepts_correct_token_on_all_verbs(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")
    auth = {"Authorization": "Bearer s3cret-token"}

    assert client.post("/site_limit_schedule", json=_make_valid_payload(), headers=auth).status_code == 200
    assert client.get("/site_limit_schedule", headers=auth).status_code == 200
    assert client.delete("/site_limit_schedule", headers=auth).status_code == 200


def test_reads_are_protected_too_not_just_writes(client, monkeypatch):
    """GET leaks the active cap, so it is behind the token as well."""
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    assert client.get("/site_limit_schedule").status_code == 401
    assert client.delete("/site_limit_schedule").status_code == 401


def test_auth_rejection_does_not_touch_state(client, monkeypatch):
    """A rejected POST must not have already overwritten the schedule."""
    # Seed a known cap with no token required.
    client.post("/site_limit_schedule", json=_make_valid_payload([{"offset_s": 0, "kw": 77}]))

    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")
    assert client.post(
        "/site_limit_schedule",
        json=_make_valid_payload([{"offset_s": 0, "kw": 999}]),
    ).status_code == 401

    monkeypatch.delenv("OPTIVGI_SIDECAR_TOKEN")
    assert client.get("/site_limit_schedule").get_json()["current_kw"] == 77


def test_zero_kw_still_accepted_with_a_token_set(client, monkeypatch):
    """kw: 0 is full curtailment, not an empty value. Auth must not change that."""
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")
    auth = {"Authorization": "Bearer s3cret-token"}

    r = client.post(
        "/site_limit_schedule",
        json=_make_valid_payload([{"offset_s": 0, "kw": 0}]),
        headers=auth,
    )
    assert r.status_code == 200
    assert client.get("/site_limit_schedule", headers=auth).get_json()["current_kw"] == 0


# ─── Phase 45 OPTI-02, Plan 03: /vcn_config validation, zero-is-real, DELETE, ──
# state-file independence and bearer-token inheritance ──────────────────────
#
# T-45-12..T-45-16: a malformed per-VCN payload must be rejected naming the
# offending field (never a truthiness check — zero is a real value), the
# index-shaped station_id must be rejected, a rejected POST must write
# nothing, DELETE must be idempotent, both state files must be independent,
# and the app-wide bearer-token gate must cover all three verbs with no new
# auth code (proved here, not assumed).

def _make_valid_vcn_payload(vcns=None, run_id=None):
    if vcns is None:
        vcns = [
            {"station_id": "VCN-BENCH_000", "connector_id": 1, "energy_needed_kwh": 10.5, "max_power_kw": 7.2},
            {"station_id": "VCN-BENCH_001", "connector_id": 1, "energy_needed_kwh": 20.0, "max_power_kw": 11.0},
        ]
    if run_id is None:
        run_id = "11111111-1111-1111-1111-111111111111"
    return {"run_id": run_id, "vcns": vcns}


def test_vcn_config_round_trip(client):
    """POST a two-station payload; GET returns both, keyed by the station strings,
    with the posted energy_needed_kwh and max_power_kw intact."""
    payload = _make_valid_vcn_payload()
    r = client.post("/vcn_config", json=payload)
    assert r.status_code == 200
    assert r.get_json() == {"ok": True}

    r2 = client.get("/vcn_config")
    assert r2.status_code == 200
    data = r2.get_json()
    assert data["run_id"] == payload["run_id"]
    by_station = data["by_station"]
    assert set(by_station.keys()) == {"VCN-BENCH_000", "VCN-BENCH_001"}
    assert by_station["VCN-BENCH_000"]["energy_needed_kwh"] == 10.5
    assert by_station["VCN-BENCH_000"]["max_power_kw"] == 7.2
    assert by_station["VCN-BENCH_001"]["energy_needed_kwh"] == 20.0
    assert by_station["VCN-BENCH_001"]["max_power_kw"] == 11.0


def test_vcn_config_zero_energy_and_power_accepted(client):
    """energy_needed_kwh: 0 and max_power_kw: 0 are real values — the same
    zero-is-real discipline as test_kw_zero_accepted above."""
    payload = _make_valid_vcn_payload(vcns=[
        {"station_id": "VCN-BENCH_000", "energy_needed_kwh": 0, "max_power_kw": 0},
    ])
    r = client.post("/vcn_config", json=payload)
    assert r.status_code == 200

    data = client.get("/vcn_config").get_json()
    assert data["by_station"]["VCN-BENCH_000"]["energy_needed_kwh"] == 0
    assert data["by_station"]["VCN-BENCH_000"]["max_power_kw"] == 0


def test_vcn_config_negative_energy_rejected(client):
    payload = _make_valid_vcn_payload(vcns=[
        {"station_id": "VCN-BENCH_000", "energy_needed_kwh": -1},
    ])
    r = client.post("/vcn_config", json=payload)
    assert r.status_code == 400
    assert "energy_needed_kwh" in str(r.get_json())


def test_vcn_config_negative_max_power_rejected(client):
    payload = _make_valid_vcn_payload(vcns=[
        {"station_id": "VCN-BENCH_000", "max_power_kw": -1},
    ])
    r = client.post("/vcn_config", json=payload)
    assert r.status_code == 400
    assert "max_power_kw" in str(r.get_json())


def test_vcn_config_boolean_in_numeric_field_rejected(client):
    """True is an int instance in Python — without an explicit bool exclusion it
    would silently be stored as 1."""
    payload = _make_valid_vcn_payload(vcns=[
        {"station_id": "VCN-BENCH_000", "energy_needed_kwh": True},
    ])
    r = client.post("/vcn_config", json=payload)
    assert r.status_code == 400


def test_index_shaped_station_id_rejected(client):
    """The vendor's EV.station_id is a 0-based integer index into an internal
    list — NOT an OCPP charge box identity. Accepting an int here would silently
    store an overlay under a key that can never match a real station (T-45-13)."""
    payload = _make_valid_vcn_payload(vcns=[
        {"station_id": 0, "energy_needed_kwh": 5},
    ])
    r = client.post("/vcn_config", json=payload)
    assert r.status_code == 400
    assert "station_id" in str(r.get_json())


def test_vcn_config_entry_with_neither_field_rejected(client):
    """An entry that overrides nothing is a caller mistake, not a no-op."""
    payload = _make_valid_vcn_payload(vcns=[{"station_id": "VCN-BENCH_000", "connector_id": 1}])
    r = client.post("/vcn_config", json=payload)
    assert r.status_code == 400


def test_vcn_config_rejected_post_leaves_prior_state_untouched(client):
    good = _make_valid_vcn_payload()
    r1 = client.post("/vcn_config", json=good)
    assert r1.status_code == 200

    bad = _make_valid_vcn_payload(vcns=[{"station_id": "VCN-BENCH_999", "energy_needed_kwh": -1}])
    r2 = client.post("/vcn_config", json=bad)
    assert r2.status_code == 400

    data = client.get("/vcn_config").get_json()
    assert set(data["by_station"].keys()) == {"VCN-BENCH_000", "VCN-BENCH_001"}


def test_vcn_config_post_replaces_not_merges(client):
    """A second valid POST fully replaces the first, like set_schedule's overwrite."""
    first = _make_valid_vcn_payload(vcns=[
        {"station_id": "VCN-BENCH_000", "energy_needed_kwh": 10},
        {"station_id": "VCN-BENCH_001", "energy_needed_kwh": 20},
    ])
    client.post("/vcn_config", json=first)

    second = _make_valid_vcn_payload(vcns=[
        {"station_id": "VCN-BENCH_002", "energy_needed_kwh": 30},
    ])
    client.post("/vcn_config", json=second)

    data = client.get("/vcn_config").get_json()
    assert set(data["by_station"].keys()) == {"VCN-BENCH_002"}


def test_vcn_config_delete_clears_state(client):
    client.post("/vcn_config", json=_make_valid_vcn_payload())
    rd = client.delete("/vcn_config")
    assert rd.status_code == 200
    assert rd.get_json() == {"ok": True}

    data = client.get("/vcn_config").get_json()
    assert data["run_id"] is None
    assert data["by_station"] == {}


def test_vcn_config_delete_idempotent_no_file(client, _isolated_vcn_config_state_file):
    assert not os.path.exists(_isolated_vcn_config_state_file)
    r = client.delete("/vcn_config")
    assert r.status_code == 200
    assert r.get_json() == {"ok": True}


def test_vcn_config_multiprocess_durability(client, _isolated_vcn_config_state_file):
    """Write state file directly (simulates worker-1 POST); GET reads it (worker-2),
    mirroring test_multiprocess_durability above."""
    state = {
        "run_id": "22222222-2222-2222-2222-222222222222",
        "by_station": {
            "VCN-BENCH_005": {"connector_id": 1, "energy_needed_kwh": 15.0, "max_power_kw": 6.6},
        },
    }
    _write_vcn_config_state_atomic(state)

    r = client.get("/vcn_config")
    data = r.get_json()
    assert data["run_id"] == state["run_id"]
    assert data["by_station"]["VCN-BENCH_005"]["energy_needed_kwh"] == 15.0
    assert data["by_station"]["VCN-BENCH_005"]["max_power_kw"] == 6.6


def test_vcn_config_and_site_limit_state_files_independent(client):
    """POST both endpoints; GET both must reflect what was posted. DELETE /vcn_config
    must leave the site-limit schedule intact (T-45-16)."""
    client.post("/site_limit_schedule", json=_make_valid_payload())
    client.post("/vcn_config", json=_make_valid_vcn_payload())

    sched = client.get("/site_limit_schedule").get_json()
    vcn = client.get("/vcn_config").get_json()
    assert sched["schedule"]
    assert vcn["by_station"]

    client.delete("/vcn_config")
    sched_after = client.get("/site_limit_schedule").get_json()
    assert sched_after["schedule"]  # unaffected by the /vcn_config DELETE


# ─── /vcn_config token-auth suite — duplicated, not assumed ─────────────────
#
# Proves the app-wide @app.before_request hook covers all three /vcn_config
# verbs with no new auth code (T-45-14).

def test_vcn_config_no_token_configured_leaves_every_endpoint_open(client):
    r = client.post("/vcn_config", json=_make_valid_vcn_payload())
    assert r.status_code == 200
    assert client.get("/vcn_config").status_code == 200
    assert client.delete("/vcn_config").status_code == 200


def test_vcn_config_token_configured_rejects_missing_header(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    r = client.post("/vcn_config", json=_make_valid_vcn_payload())
    assert r.status_code == 401
    assert r.get_json()["error"] == "Unauthorized"


def test_vcn_config_token_configured_rejects_wrong_token(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    r = client.post(
        "/vcn_config",
        json=_make_valid_vcn_payload(),
        headers={"Authorization": "Bearer wrong-token"},
    )
    assert r.status_code == 401


def test_vcn_config_token_configured_rejects_bare_token_without_bearer(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    r = client.post(
        "/vcn_config",
        json=_make_valid_vcn_payload(),
        headers={"Authorization": "s3cret-token"},
    )
    assert r.status_code == 401


def test_vcn_config_token_configured_accepts_correct_token_on_all_verbs(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")
    auth = {"Authorization": "Bearer s3cret-token"}

    assert client.post("/vcn_config", json=_make_valid_vcn_payload(), headers=auth).status_code == 200
    assert client.get("/vcn_config", headers=auth).status_code == 200
    assert client.delete("/vcn_config", headers=auth).status_code == 200


def test_vcn_config_reads_are_protected_too_not_just_writes(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")

    assert client.get("/vcn_config").status_code == 401
    assert client.delete("/vcn_config").status_code == 401


def test_vcn_config_auth_rejection_does_not_touch_state(client, monkeypatch):
    client.post("/vcn_config", json=_make_valid_vcn_payload(vcns=[
        {"station_id": "VCN-BENCH_000", "energy_needed_kwh": 5},
    ]))

    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")
    assert client.post(
        "/vcn_config",
        json=_make_valid_vcn_payload(vcns=[{"station_id": "VCN-BENCH_999", "energy_needed_kwh": 999}]),
    ).status_code == 401

    monkeypatch.delenv("OPTIVGI_SIDECAR_TOKEN")
    data = client.get("/vcn_config").get_json()
    assert set(data["by_station"].keys()) == {"VCN-BENCH_000"}


def test_vcn_config_zero_kw_still_accepted_with_a_token_set(client, monkeypatch):
    monkeypatch.setenv("OPTIVGI_SIDECAR_TOKEN", "s3cret-token")
    auth = {"Authorization": "Bearer s3cret-token"}

    r = client.post(
        "/vcn_config",
        json=_make_valid_vcn_payload(vcns=[{"station_id": "VCN-BENCH_000", "energy_needed_kwh": 0}]),
        headers=auth,
    )
    assert r.status_code == 200
    data = client.get("/vcn_config", headers=auth).get_json()
    assert data["by_station"]["VCN-BENCH_000"]["energy_needed_kwh"] == 0
