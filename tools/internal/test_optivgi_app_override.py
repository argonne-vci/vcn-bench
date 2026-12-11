# Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
# SPDX-License-Identifier: Apache-2.0
# See the LICENSE file in the repository root for the full license text.

"""
pytest tests for tools/internal/optivgi_app_override.py's Phase 45 VCN config overlay
(fetch_vcn_config_overlay / apply_vcn_config_overlay / LoggingTranslation.get_evs).

WHY THE sys.modules STUBS:
    tools/internal/optivgi_app_override.py's top-level imports (`optivgi.threads`,
    `optivgi.scm.go_algorithm`, `optivgi.scm.constants`, `translation.citrineos`,
    `translation.listener_threads`, plus `dotenv`) resolve only inside the
    opti-vgi container image — they are deliberately NOT installable from this
    project's Python environment. pyproject.toml's dependency-groups comment
    records this explicitly: "requests, python-dotenv — imported only by
    tools/internal/optivgi_app_override.py, which is never run from this project's
    environment ... whose image already provides them (along with the
    `optivgi` package itself, which is not installable from here at all)."

    To import the module under test at all, stand-ins for those five modules
    (plus `requests`, needed by the functions under test) are installed in
    sys.modules BEFORE the module is loaded via
    importlib.util.spec_from_file_location — the "optivgi" package is never
    actually imported.
"""
import importlib.util
import sys
import types
from pathlib import Path

import pytest


REPO_ROOT = Path(__file__).resolve().parent.parent.parent
OVERRIDE_MODULE_PATH = REPO_ROOT / "tools" / "internal" / "optivgi_app_override.py"
SIDECAR_APP_PATH = REPO_ROOT / "tools" / "optivgi-sidecar" / "app.py"


def _install_vendor_stubs() -> None:
    """Install sys.modules stand-ins for every import optivgi_app_override.py
    needs that is unavailable in this environment. Idempotent.
    """
    if "optivgi" in sys.modules:
        return

    optivgi_pkg = types.ModuleType("optivgi")
    optivgi_threads = types.ModuleType("optivgi.threads")
    optivgi_threads.scm_worker = lambda *args, **kwargs: None

    optivgi_scm_pkg = types.ModuleType("optivgi.scm")
    go_algorithm_mod = types.ModuleType("optivgi.scm.go_algorithm")
    go_algorithm_mod.GoAlgorithm = object

    constants_mod = types.ModuleType("optivgi.scm.constants")

    class _AlgorithmConstants:
        TIMESTEPS = 4

    constants_mod.AlgorithmConstants = _AlgorithmConstants

    optivgi_pkg.threads = optivgi_threads
    optivgi_pkg.scm = optivgi_scm_pkg
    optivgi_scm_pkg.go_algorithm = go_algorithm_mod
    optivgi_scm_pkg.constants = constants_mod

    sys.modules["optivgi"] = optivgi_pkg
    sys.modules["optivgi.threads"] = optivgi_threads
    sys.modules["optivgi.scm"] = optivgi_scm_pkg
    sys.modules["optivgi.scm.go_algorithm"] = go_algorithm_mod
    sys.modules["optivgi.scm.constants"] = constants_mod

    translation_pkg = types.ModuleType("translation")
    citrineos_mod = types.ModuleType("translation.citrineos")

    class _CitrineOSTranslation:
        """Stand-in base class — real get_evs()/send_power_to_evs() are never
        invoked by these tests, which call the module-level overlay functions
        and LoggingTranslation.get_evs() is not instantiated here."""

        def get_evs(self, group_name):
            raise NotImplementedError

        def send_power_to_evs(self, powers, unit=None):
            raise NotImplementedError

    citrineos_mod.CitrineOSTranslation = _CitrineOSTranslation

    listener_mod = types.ModuleType("translation.listener_threads")
    listener_mod.rabbitmq_listener_thread = lambda *args, **kwargs: None

    translation_pkg.citrineos = citrineos_mod
    translation_pkg.listener_threads = listener_mod

    sys.modules["translation"] = translation_pkg
    sys.modules["translation.citrineos"] = citrineos_mod
    sys.modules["translation.listener_threads"] = listener_mod

    if "dotenv" not in sys.modules:
        dotenv_mod = types.ModuleType("dotenv")
        dotenv_mod.load_dotenv = lambda *args, **kwargs: None
        sys.modules["dotenv"] = dotenv_mod

    if "requests" not in sys.modules:
        requests_mod = types.ModuleType("requests")

        def _unset_get(*args, **kwargs):
            raise RuntimeError("tests must monkeypatch requests.get before calling it")

        requests_mod.get = _unset_get
        sys.modules["requests"] = requests_mod


def _load_module_from_path(name: str, path: Path):
    spec = importlib.util.spec_from_file_location(name, path)
    module = importlib.util.module_from_spec(spec)
    sys.modules[name] = module
    spec.loader.exec_module(module)
    return module


_install_vendor_stubs()
override_module = _load_module_from_path("vcn_bench_test_optivgi_app_override", OVERRIDE_MODULE_PATH)
sidecar_app_module = _load_module_from_path("vcn_bench_test_optivgi_sidecar_app", SIDECAR_APP_PATH)


class _FakeEv:
    """Minimal stand-in for the vendor EV dataclass — only the attributes
    apply_vcn_config_overlay touches."""

    def __init__(self, ev_id, energy=10.0, max_power=5.0):
        self.ev_id = ev_id
        self.energy = energy
        self.max_power = max_power


@pytest.fixture(autouse=True)
def _isolated_vcn_config_state(tmp_path, monkeypatch):
    """Give each test its own OPTIVGI_VCN_CONFIG_STATE_FILE path, mirroring
    tools/optivgi-sidecar/test_app.py's _isolated_state_file fixture, so no test
    touches a real /tmp path shared with another test."""
    tmp_state = str(tmp_path / "optivgi_vcn_config.json")
    monkeypatch.setenv("OPTIVGI_VCN_CONFIG_STATE_FILE", tmp_state)
    yield tmp_state


@pytest.fixture()
def sidecar_client():
    sidecar_app_module.app.config["TESTING"] = True
    with sidecar_app_module.app.test_client() as c:
        yield c


# ─── (a) overlay applies to a matched EV ────────────────────────────────────

def test_apply_vcn_config_overlay_sets_energy_for_matched_ev():
    evs = [_FakeEv(ev_id=1, energy=10.0)]
    station_id_by_ev_id = {1: "VCN-BENCH_000"}
    overlay = {"VCN-BENCH_000": {"connector_id": 1, "energy_needed_kwh": 42.5}}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)

    assert applied == 1
    assert evs[0].energy == 42.5


# ─── (b) an EV whose mapped station is absent from the overlay is untouched ─

def test_apply_vcn_config_overlay_leaves_unmatched_ev_untouched():
    evs = [_FakeEv(ev_id=2, energy=10.0)]
    station_id_by_ev_id = {2: "VCN-BENCH_999"}
    overlay = {"VCN-BENCH_000": {"connector_id": 1, "energy_needed_kwh": 42.5}}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)

    assert applied == 0
    assert evs[0].energy == 10.0


# ─── (c) energy_needed_kwh of 0 is applied — never gated on truthiness ──────

def test_apply_vcn_config_overlay_applies_zero_energy():
    evs = [_FakeEv(ev_id=3, energy=10.0)]
    station_id_by_ev_id = {3: "VCN-BENCH_003"}
    overlay = {"VCN-BENCH_003": {"connector_id": 1, "energy_needed_kwh": 0}}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)

    assert applied == 1
    assert evs[0].energy == 0


# ─── (d) fetch_vcn_config_overlay returns {} and never raises on failure ───

def test_fetch_vcn_config_overlay_returns_empty_dict_on_exception(monkeypatch):
    def _raising_get(*args, **kwargs):
        raise ConnectionError("sidecar unreachable")

    monkeypatch.setattr(override_module.requests, "get", _raising_get)

    overlay = override_module.fetch_vcn_config_overlay("http://optivgi-sidecar:5000")

    assert overlay == {}


# ─── (e) end-to-end: real Flask app POST/GET feeds apply_vcn_config_overlay ─
#
# This is the tracer's end-to-end proof across the two Opti-VGI layers: a real
# POST through tools/optivgi-sidecar/app.py's test client, a real GET back out,
# and the resulting by_station payload fed straight into apply_vcn_config_overlay.

def test_end_to_end_through_the_real_flask_sidecar(sidecar_client):
    post_body = {
        "run_id": "11111111-1111-1111-1111-111111111111",
        "vcns": [{"station_id": "VCN-BENCH_000", "connector_id": 1, "energy_needed_kwh": 54.667}],
    }
    r = sidecar_client.post("/vcn_config", json=post_body)
    assert r.status_code == 200
    assert r.get_json() == {"ok": True}

    r2 = sidecar_client.get("/vcn_config")
    assert r2.status_code == 200
    payload = r2.get_json()
    assert payload["run_id"] == post_body["run_id"]
    by_station = payload["by_station"]

    evs = [_FakeEv(ev_id=42, energy=10.0)]
    station_id_by_ev_id = {42: "VCN-BENCH_000"}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, by_station)

    assert applied == 1
    assert evs[0].energy == 54.667


# ─── Phase 45 Plan 03: max_power overlay, atomicity, non-ok fetch response ──

# ─── (f) max_power_kw applied to ev.max_power for a matching station ───────

def test_apply_vcn_config_overlay_sets_max_power_for_matched_ev():
    evs = [_FakeEv(ev_id=1, energy=10.0, max_power=5.0)]
    station_id_by_ev_id = {1: "VCN-BENCH_000"}
    overlay = {"VCN-BENCH_000": {"max_power_kw": 11.0}}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)

    assert applied == 1
    assert evs[0].max_power == 11.0


# ─── (g) an entry carrying only energy_needed_kwh leaves max_power untouched,
#     and the mirror case: only max_power_kw leaves energy untouched ────────

def test_apply_vcn_config_overlay_energy_only_leaves_max_power_untouched():
    evs = [_FakeEv(ev_id=1, energy=10.0, max_power=5.0)]
    station_id_by_ev_id = {1: "VCN-BENCH_000"}
    overlay = {"VCN-BENCH_000": {"energy_needed_kwh": 42.5}}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)

    assert applied == 1
    assert evs[0].energy == 42.5
    assert evs[0].max_power == 5.0


def test_apply_vcn_config_overlay_power_only_leaves_energy_untouched():
    evs = [_FakeEv(ev_id=1, energy=10.0, max_power=5.0)]
    station_id_by_ev_id = {1: "VCN-BENCH_000"}
    overlay = {"VCN-BENCH_000": {"max_power_kw": 11.0}}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)

    assert applied == 1
    assert evs[0].max_power == 11.0
    assert evs[0].energy == 10.0


# ─── (h) atomicity: a mid-scan failure leaves every EV untouched, returns 0 ─

class _RaisingStationMap(dict):
    """A station_id_by_ev_id stand-in whose .get() raises for one specific key,
    simulating a lookup failure encountered partway through the planning pass —
    e.g. the third of five EVs."""

    def __init__(self, data, raise_on_key):
        super().__init__(data)
        self._raise_on_key = raise_on_key

    def get(self, key, default=None):
        if key == self._raise_on_key:
            raise RuntimeError(f"simulated lookup failure for ev_id={key}")
        return super().get(key, default)


def test_apply_vcn_config_overlay_atomic_on_mid_scan_failure():
    """A failure planning the third of five EVs must leave all five retaining their
    original energy AND max_power, and the function must return 0 rather than
    raising or half-applying (T-45-15)."""
    evs = [_FakeEv(ev_id=i, energy=float(i), max_power=float(i) * 2) for i in range(1, 6)]
    original = [(ev.energy, ev.max_power) for ev in evs]

    station_id_by_ev_id = _RaisingStationMap(
        {i: f"VCN-BENCH_{i:03d}" for i in range(1, 6)}, raise_on_key=3,
    )
    overlay = {
        f"VCN-BENCH_{i:03d}": {"energy_needed_kwh": 999.0, "max_power_kw": 999.0}
        for i in range(1, 6)
    }

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)

    assert applied == 0
    for ev, (orig_energy, orig_max_power) in zip(evs, original):
        assert ev.energy == orig_energy
        assert ev.max_power == orig_max_power


# ─── (i) fetch_vcn_config_overlay returns {} for a non-ok response too ──────

def test_fetch_vcn_config_overlay_returns_empty_dict_on_non_ok_response(monkeypatch):
    class _FakeResponse:
        ok = False

        def json(self):
            raise AssertionError("must not be called when response.ok is False")

    def _fake_get(*args, **kwargs):
        return _FakeResponse()

    monkeypatch.setattr(override_module.requests, "get", _fake_get)

    overlay = override_module.fetch_vcn_config_overlay("http://optivgi-sidecar:5000")

    assert overlay == {}


# ─── (j) end-to-end: two stations, both fields, through the real Flask app ──

def test_end_to_end_two_stations_both_fields_through_real_flask_sidecar(sidecar_client):
    post_body = {
        "run_id": "33333333-3333-3333-3333-333333333333",
        "vcns": [
            {"station_id": "VCN-BENCH_010", "energy_needed_kwh": 12.3, "max_power_kw": 6.6},
            {"station_id": "VCN-BENCH_011", "energy_needed_kwh": 45.6, "max_power_kw": 9.9},
        ],
    }
    r = sidecar_client.post("/vcn_config", json=post_body)
    assert r.status_code == 200

    by_station = sidecar_client.get("/vcn_config").get_json()["by_station"]

    evs = [
        _FakeEv(ev_id=10, energy=1.0, max_power=1.0),
        _FakeEv(ev_id=11, energy=2.0, max_power=2.0),
    ]
    station_id_by_ev_id = {10: "VCN-BENCH_010", 11: "VCN-BENCH_011"}

    applied = override_module.apply_vcn_config_overlay(evs, station_id_by_ev_id, by_station)

    assert applied == 2
    assert evs[0].energy == 12.3
    assert evs[0].max_power == 6.6
    assert evs[1].energy == 45.6
    assert evs[1].max_power == 9.9
