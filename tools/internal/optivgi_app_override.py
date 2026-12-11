# Copyright 2025 UChicago Argonne, LLC All right reserved
#
# Licensed under the Apache License, Version 2.0 (the "License");
# you may not use this file except in compliance with the License.
# You may obtain a copy of the License at
#
#     https://github.com/argonne-vci/Opti-VGI/blob/main/LICENSE
#
# Unless required by applicable law or agreed to in writing, software
# distributed under the License is distributed on an "AS IS" BASIS,
# WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
# See the License for the specific language governing permissions and
# limitations under the License.
#
# pylint: disable=missing-module-docstring,wrong-import-order
#
# VCN-BENCH Phase 31 override — volume-mounted over /usr/src/app/app.py inside
# the opti-vgi container. This file lives at tools/internal/optivgi_app_override.py
# in the parent repo (NOT inside vendor/opti-vgi/) per vendor-opti-vgi-PIN.md.
#
# Changes from the upstream app.py:
#   - Added `import requests` (requests is already installed in the opti-vgi image)
#   - Added LoggingTranslation.get_peak_power_demand() that polls the sidecar
#     and falls back to self.site_power_limit on any exception (D-03)
#   - Phase 45 OPTI-02: added fetch_vcn_config_overlay/apply_vcn_config_overlay
#     module-level functions and wired them into LoggingTranslation.get_evs() so
#     each EV's energy target AND power ceiling reflect per-VCN values fetched
#     from the sidecar's /vcn_config endpoint, falling back to the
#     registration-time static defaults on any sidecar error (same fail-open
#     discipline as get_peak_power_demand) or on any overlay-application
#     failure (two-pass, all-or-nothing — see apply_vcn_config_overlay).
#
import time
import threading
import logging
import os
import requests
from queue import Queue

from dotenv import load_dotenv

from optivgi.threads import scm_worker
from optivgi.scm.go_algorithm import GoAlgorithm
from optivgi.scm.constants import AlgorithmConstants

from translation.citrineos import CitrineOSTranslation
from translation.listener_threads import rabbitmq_listener_thread


# Root logger at WARNING to suppress core library per-cycle noise
# (optivgi uses logging.info() on root logger, pika does too)
logging.basicConfig(
    format='%(asctime)s [Opti-VGI] %(levelname)-8s %(message)s',
    level=logging.WARNING,
    datefmt='%Y-%m-%d %H:%M:%S')

# App and translation loggers at INFO — only our meaningful events
for _name in (__name__, 'translation.citrineos', 'translation.listener_threads'):
    logging.getLogger(_name).setLevel(logging.INFO)

logger = logging.getLogger(__name__)

load_dotenv()


# ─── Phase 45 OPTI-02: per-VCN config overlay ───────────────────────────────
#
# Module-level, not methods: this module cannot be imported outside the
# opti-vgi container (its top-level `from optivgi...`/`from translation...`
# imports resolve only inside that image — pyproject.toml's dependency-groups
# comment records why). Keeping the overlay logic in plain functions that take
# everything they need as arguments and touch no vendor types makes it testable
# from tools/internal/test_optivgi_app_override.py without that container.

def fetch_vcn_config_overlay(sidecar_url, timeout=2):
    """Fetch the per-station VCN config overlay from the sidecar's /vcn_config endpoint.

    Mirrors get_peak_power_demand's fail-open shape exactly (one try, logged warning on
    exception, never raises): the SCM worker's dispatch cycle must never block on this call.
    Returns {} on any non-ok response or exception — the caller's fallback is simply "no
    overlay for this EV", which leaves ev.energy at its registration-time default.
    """
    try:
        resp = requests.get(f"{sidecar_url}/vcn_config", timeout=timeout)
        if resp.ok:
            return resp.json().get("by_station", {})
    except Exception as exc:
        logger.warning("VCN config sidecar unreachable, EV list left unmodified: %s", exc)
    return {}


def apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay):
    """Apply a per-station energy/power overlay to a list of EV objects, in place.

    Pure — no I/O, so a failed fetch can never leave `evs` half-overlaid as long as the
    caller fetches first and only then calls this. For each `ev`, looks up its real OCPP
    station identity STRING via station_id_by_ev_id (keyed by ev.ev_id) — NEVER an
    attribute carrying the vendor's internal 0-based index into self.station_ids, which is
    algorithm-internal and not stable across a different VCN count/seed (see
    vendor/opti-vgi/optivgi/scm/ev.py:92 and
    vendor/opti-vgi/examples/citrineos/src/translation/citrineos.py:400-411).

    `energy_needed_kwh` overlays `ev.energy`; `max_power_kw` overlays `ev.max_power`. Both
    are independent — an overlay entry carrying only one of the two fields overrides only
    that field, leaving the other at whatever `_build_ev` derived from the registration-time
    env vars. The EV's power floor, the station identity fields and `ev.ev_id` are never
    touched (D-06 scoped this phase to energy + the power ceiling only).

    A value of 0 is a real target (a VCN with no remaining energy need, or no charging power
    allowed) and must be applied — gated on isinstance(value, (int, float)) and
    not isinstance(value, bool), never on truthiness (the F142 lesson).

    Two-pass, all-or-nothing: pass one walks `evs` and plans every assignment (looking up
    each station id, checking each overlay field) without mutating anything; pass two
    performs only plain attribute assignments on objects already validated in pass one, so
    it has no realistic failure mode. This exists so a malformed overlay entry or a lookup
    failure encountered on, say, the third of five EVs can never leave the first two
    overlaid and the last three on defaults — see
    tools/internal/test_optivgi_app_override.py's atomicity test for the forced-failure proof.

    Returns the number of EVs mutated (an EV with both fields overlaid counts once).
    """
    try:
        planned = []
        for ev in evs:
            station_id = station_id_by_ev_id.get(ev.ev_id)
            if not station_id or station_id not in overlay:
                continue
            entry = overlay[station_id]

            energy_value = entry.get("energy_needed_kwh")
            if isinstance(energy_value, (int, float)) and not isinstance(energy_value, bool):
                planned.append((ev, "energy", energy_value))

            power_value = entry.get("max_power_kw")
            if isinstance(power_value, (int, float)) and not isinstance(power_value, bool):
                planned.append((ev, "max_power", power_value))
    except Exception as exc:
        logger.warning(
            "VCN config overlay planning failed, EV list left unmodified: %s", exc
        )
        return 0

    mutated_ev_ids = set()
    for ev, field_name, value in planned:
        setattr(ev, field_name, value)
        mutated_ev_ids.add(ev.ev_id)

    return len(mutated_ev_ids)


class LoggingTranslation(CitrineOSTranslation):
    """Subclass that adds state-change logging for demo observability.

    Only logs meaningful events: EV arrivals, departures, and curtailment
    transitions — not every SCM cycle.

    Phase 31 addition: overrides get_peak_power_demand to poll the
    optivgi-sidecar REST service each SCM cycle so that Opti-VGI reflects
    a time-varying site power limit schedule pushed by VCN-BENCH at run start.
    Falls back to self.site_power_limit (env-configured flat constant) on
    any sidecar exception (D-03, REVIEWS HIGH #3 mitigated by SC4 gate).
    """

    def __init__(self):
        super().__init__()
        self._previous_ev_ids: set[int] = set()
        self._was_curtailed: bool = False

    def get_evs(self, group_name: str):
        """Apply the Phase 45 VCN config overlay, log EV arrivals/departures, then delegate
        to parent for everything else."""
        evs, voltage = super().get_evs(group_name)

        # Phase 45 OPTI-02: fetch-then-apply ordering is required so a failed fetch can never
        # leave `evs` half-overlaid — fetch_vcn_config_overlay returns {} on any failure, and
        # apply_vcn_config_overlay with an empty overlay is a no-op.
        sidecar = os.getenv("OPTIVGI_SIDECAR_URL", "http://optivgi-sidecar:5000")
        overlay = fetch_vcn_config_overlay(sidecar)
        station_id_by_ev_id = {
            ev.ev_id: self.transaction_map.get(ev.ev_id, {}).get("stationId") for ev in evs
        }
        applied = apply_vcn_config_overlay(evs, station_id_by_ev_id, overlay)
        logger.info("VCN config overlay applied to %d/%d EV(s)", applied, len(evs))

        current_ids = {ev.ev_id for ev in evs}
        new_ids = current_ids - self._previous_ev_ids
        departed_ids = self._previous_ev_ids - current_ids
        if new_ids:
            for ev in evs:
                if ev.ev_id in new_ids:
                    logger.info("EV %d arrived — max %.2f kW", ev.ev_id, ev.max_power)
        if departed_ids:
            for ev_id in departed_ids:
                logger.info("EV %d departed", ev_id)
        self._previous_ev_ids = current_ids

        return evs, voltage

    def send_power_to_evs(self, powers, unit=None):
        """Log only when curtailment state changes."""
        aggregate = sum(ev.power[0] for ev in powers)
        requested_total = sum(ev.max_power for ev in powers)
        is_curtailed = requested_total > self.site_power_limit

        if is_curtailed and not self._was_curtailed:
            logger.info(
                "CURTAILMENT ON — %d EVs requesting %.1f kW, site limit %.1f kW, "
                "allocated %.1f kW",
                len(powers), requested_total, self.site_power_limit, aggregate,
            )
            for ev in powers:
                logger.info("  EV %d: %.2f kW / %.2f kW max", ev.ev_id, ev.power[0], ev.max_power)
        elif not is_curtailed and self._was_curtailed:
            logger.info(
                "CURTAILMENT OFF — %d EVs using %.1f kW (limit %.1f kW)",
                len(powers), aggregate, self.site_power_limit,
            )
        self._was_curtailed = is_curtailed

        super().send_power_to_evs(powers, unit)

    def get_peak_power_demand(self, group_name, _now, _voltage=None):
        """Poll sidecar for current schedule step; fall back to site_power_limit.

        Called by the SCM worker thread each optimization cycle (SCM_CYCLE_S
        interval, default 15s). The 2-second timeout bounds
        the impact on SCM cycle timing even when the sidecar is down.

        OPTIVGI_SIDECAR_URL defaults to http://optivgi-sidecar:5000 (container
        DNS — the sidecar runs on the same citrineos-net Docker network).
        """
        sidecar = os.getenv("OPTIVGI_SIDECAR_URL", "http://optivgi-sidecar:5000")
        try:
            resp = requests.get(f"{sidecar}/site_limit_schedule", timeout=2)
            if resp.ok:
                current_kw = resp.json().get("current_kw", self.site_power_limit)
                logger.debug(
                    "Site limit for '%s': %.1f kW (from sidecar)", group_name, current_kw
                )
                return [current_kw] * AlgorithmConstants.TIMESTEPS
        except Exception as exc:
            logger.warning("Sidecar unreachable, using site_power_limit: %s", exc)
        return [self.site_power_limit] * AlgorithmConstants.TIMESTEPS


SCM_CYCLE_S = int(os.getenv("SCM_CYCLE_S", "15"))


def timer_thread_worker(event_queue: Queue):
    """Fire an SCM cycle every SCM_CYCLE_S seconds (default 15s, vs upstream 60s)."""
    while True:
        time.sleep(SCM_CYCLE_S)
        event_queue.put("Timer Event")


def main():
    """
    Main function to start the threads and run the application.
    Starts Opti-VGI threads (timer, SCM worker) and the RabbitMQ listener
    for CitrineOS OCPP event integration.
    """
    # Event queue for worker threads
    event_queue = Queue()

    event_queue.put('Start')

    # Creating threads
    timer_thread = threading.Thread(
        target=timer_thread_worker, args=(event_queue,), daemon=True)
    scm_worker_thread = threading.Thread(
        target=scm_worker, args=(event_queue, LoggingTranslation, GoAlgorithm))
    listener_thread = threading.Thread(
        target=rabbitmq_listener_thread, args=(event_queue,), daemon=True)

    logging.info('Starting Opti-VGI CitrineOS integration...')
    # Starting threads
    scm_worker_thread.start()
    timer_thread.start()
    listener_thread.start()

    try:
        while True:
            time.sleep(1)
    except KeyboardInterrupt:
        logging.info('Stopping threads...')
        event_queue.put(None)  # Signal the worker to stop
        scm_worker_thread.join()
        logging.info('Threads successfully stopped.')


if __name__ == "__main__":
    main()
