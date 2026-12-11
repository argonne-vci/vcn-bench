// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * FleetCbidPicker — controlled per-VCN charge box identity editor for the
 * scenario builder. CBID-04 / CBID-05. Restyled to the v3 Identities tab
 * body in Plan 51-05 (BUILD-01, reference `Scenario Builder v4.dc.html`
 * lines 157-163) — the tab label "Identities" names this panel, so there is
 * no longer an in-body heading.
 *
 * The CBID is the station name a VCN presents to the CSMS: it is the WebSocket
 * URL path and the BootNotification identity. A CSMS that pre-registers stations
 * will refuse a charge box whose identity it does not already hold, so being
 * able to set these to real values is the difference between a scenario that
 * connects and one that does not.
 *
 * Fully controlled: no internal persistence. The parent owns `cbidConfig` and
 * writes it into the raw YAML via `syncCbidConfigToYaml` — NOT through
 * BuilderState, which would drop it on save.
 *
 * PD-51-12: the identity table shows the first 10 rows, then a "Show all {N}
 * identities" disclosure button that reveals up to the existing 200-row cap
 * (`MAX_RENDERED_ROWS`); fleets beyond 200 keep the paste-box note.
 */
import React, { useMemo, useState } from "react";
import { Undo2 } from "lucide-react";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";
import {
  type CbidConfig,
  type CbidOrigin,
  DEFAULT_CBID_PREFIX,
  cbidFromPrefix,
  parsePastedCbids,
  resolveAllCbids,
  resolveCbid,
} from "@/lib/cbidYamlSync";
import {
  isConfirmationRequiredError,
  useSetPartnerCsmsCredential,
  usePartnerCsmsCredentialStatus,
} from "./usePartnerCsmsCredentials";

export interface FleetCbidPickerProps {
  vcnCount: number;
  cbidConfig: CbidConfig;
  onChange: (next: CbidConfig) => void;
  /**
   * adapter.options.charge_box_identity. When set it overrides the prefix for
   * EVERY VCN, so the editor must say so rather than showing prefix-derived
   * values the run will not use.
   */
  cohortIdentity?: string | null;
  /** Whether the scenario sends HTTP Basic auth. Owned by BuilderState. */
  authBasic: boolean;
  onAuthBasicChange: (next: boolean) => void;
}

/** Rows rendered without virtualization. Beyond this, use the paste box. */
const MAX_RENDERED_ROWS = 200;

/** Rows shown before the "Show all" disclosure is clicked (PD-51-12). */
const COLLAPSED_ROWS = 10;

const SOURCE_LABEL: Record<CbidOrigin, string> = {
  prefix: "From prefix",
  custom: "Custom",
  cohort: "Cohort identity",
};

export function FleetCbidPicker({
  vcnCount,
  cbidConfig,
  onChange,
  cohortIdentity = null,
  authBasic,
  onAuthBasicChange,
}: FleetCbidPickerProps) {
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [copied, setCopied] = useState(false);
  const [pasteNote, setPasteNote] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(false);
  // Keyed by the resolved identity string, not VCN index — two rows can
  // resolve to different identities as prefix/overrides change.
  const [passwordDrafts, setPasswordDrafts] = useState<Record<string, string>>({});

  const prefix = cbidConfig.prefix || DEFAULT_CBID_PREFIX;
  const overrideCount = useMemo(
    () =>
      Object.keys(cbidConfig.overrides).filter((k) => {
        const i = Number(k);
        return Number.isInteger(i) && i >= 0 && i < vcnCount;
      }).length,
    [cbidConfig.overrides, vcnCount],
  );

  const renderedCount = Math.min(vcnCount, MAX_RENDERED_ROWS);
  const hiddenCount = vcnCount - renderedCount;
  const visibleCount = showAll ? renderedCount : Math.min(COLLAPSED_ROWS, renderedCount);

  const visibleIdentities = useMemo(
    () =>
      Array.from({ length: visibleCount }, (_, i) => resolveCbid(cbidConfig, i, cohortIdentity).value),
    [cbidConfig, cohortIdentity, visibleCount],
  );
  const credentialStatus = usePartnerCsmsCredentialStatus(visibleIdentities, authBasic);
  const setCredential = useSetPartnerCsmsCredential();

  function savePassword(identity: string, overwrite = false) {
    const secret = passwordDrafts[identity];
    if (!secret || secret.trim().length === 0) return;
    setCredential.mutate(
      { identity, secret, overwrite },
      {
        onSuccess: () => {
          setPasswordDrafts((prev) => {
            const next = { ...prev };
            delete next[identity];
            return next;
          });
        },
        onError: (err: Error) => {
          // Someone else already stored a secret for this identity — likely a
          // different scenario or CSMS sharing the same station name. Ask
          // before clobbering it rather than failing silently either way.
          if (!isConfirmationRequiredError(err.message)) return;
          const confirmed = window.confirm(
            `A password is already saved for ${identity} — it may belong to a different ` +
              "scenario or CSMS. Overwrite it?",
          );
          if (confirmed) savePassword(identity, true);
        },
      },
    );
  }

  function setPrefix(next: string) {
    onChange({ ...cbidConfig, prefix: next });
  }

  function setOverride(index: number, value: string) {
    const next = { ...cbidConfig.overrides };
    const trimmed = value.trim();
    // An empty box, or a value identical to what the prefix already yields,
    // means "no override" — do not persist noise.
    if (trimmed.length === 0 || trimmed === cbidFromPrefix(prefix, index)) {
      delete next[String(index)];
    } else {
      next[String(index)] = trimmed;
    }
    onChange({ ...cbidConfig, overrides: next });
  }

  function revert(index: number) {
    const next = { ...cbidConfig.overrides };
    delete next[String(index)];
    onChange({ ...cbidConfig, overrides: next });
  }

  function resetAll() {
    onChange({ ...cbidConfig, overrides: {} });
  }

  async function copyAll() {
    const text = resolveAllCbids(cbidConfig, vcnCount, cohortIdentity).join("\n");
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setPasteNote("Could not reach the clipboard — copy from the paste box instead.");
      setPasteText(text);
      setPasteOpen(true);
    }
  }

  function applyPaste() {
    const { overrides, used, ignored } = parsePastedCbids(pasteText, vcnCount);
    onChange({ ...cbidConfig, overrides });
    const short = vcnCount - used;
    setPasteNote(
      ignored > 0
        ? `Applied ${used} identities. Ignored ${ignored} extra line${ignored !== 1 ? "s" : ""} — the fleet has ${vcnCount} VCN${vcnCount !== 1 ? "s" : ""}.`
        : short > 0
          ? `Applied ${used} identit${used !== 1 ? "ies" : "y"}. ${short} VCN${short !== 1 ? "s" : ""} still use${short === 1 ? "s" : ""} the prefix pattern — the fleet has ${vcnCount} VCN${vcnCount !== 1 ? "s" : ""}.`
          : `Applied ${used} identit${used !== 1 ? "ies" : "y"}.`,
    );
    setPasteText("");
    setPasteOpen(false);
  }

  return (
    <div className="flex max-w-[900px] flex-col gap-5" data-testid="fleet-cbid-picker">
      <span className="text-fs-label text-text-3">
        The station name each VCN presents to the CSMS, used as the WebSocket path and the
        BootNotification identity. If your CSMS pre-registers stations, these must match what it
        already holds.
      </span>

      <div className="flex items-center gap-2.5">
        <Switch
          id="cbid-require-login"
          checked={authBasic}
          onCheckedChange={onAuthBasicChange}
        />
        <Label htmlFor="cbid-require-login" className="text-fs-label text-text-3">
          Require login
        </Label>
        <span className="text-fs-label text-text-4">{authBasic ? "On" : "Off"}</span>
      </div>
      <p className="text-fs-caption text-text-4">
        Send a username and password when connecting. Some CSMS servers require this.
      </p>

      {cohortIdentity && (
        <p className="rounded-control border border-line-3 bg-surface-2 px-3 py-2 text-fs-label text-status-warn">
          This scenario sets <code className="font-mono">charge_box_identity</code> to{" "}
          <span className="font-mono font-medium">{cohortIdentity}</span>, which applies to
          every VCN. The prefix below is ignored unless you remove it. Per-VCN
          overrides still win.
        </p>
      )}

      <div className="flex flex-wrap items-end gap-3">
        <div className="flex w-[280px] max-w-full flex-col gap-1.5">
          <Label htmlFor="cbid-prefix" className="text-fs-label text-text-3">
            Prefix
          </Label>
          <Input
            id="cbid-prefix"
            value={prefix}
            onChange={(e) => setPrefix(e.target.value)}
            className="h-10 rounded-control border-line-2 bg-surface-1 font-mono text-fs-label"
            placeholder={DEFAULT_CBID_PREFIX}
          />
        </div>
        <span className="pb-[9px] text-fs-label text-text-4">
          → <span className="font-mono text-text-2">{cbidFromPrefix(prefix, 0)}</span>
          {" … "}
          <span className="font-mono text-text-2">
            {cbidFromPrefix(prefix, Math.max(0, vcnCount - 1))}
          </span>
        </span>
        <div className="ml-auto flex flex-wrap gap-2">
          <button
            type="button"
            className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
            onClick={copyAll}
          >
            {copied ? "Copied" : `Copy all ${vcnCount} IDs`}
          </button>
          <button
            type="button"
            className="h-10 rounded-control bg-surface-3 px-3.5 text-fs-label text-text-1 hover:bg-line-2"
            onClick={() => setPasteOpen((v) => !v)}
          >
            {pasteOpen ? "Cancel paste" : "Paste IDs…"}
          </button>
        </div>
      </div>

      {pasteOpen && (
        <div className="flex flex-col gap-1.5">
          <Textarea
            aria-label="Paste charge box identities, one per line"
            value={pasteText}
            onChange={(e) => setPasteText(e.target.value)}
            placeholder={"One identity per line, in VCN order:\nACME-CHARGER-001\nACME-CHARGER-002"}
            className="h-24 rounded-control border-line-2 bg-chart-well font-mono text-fs-label"
          />
          <button
            type="button"
            className="h-10 w-fit rounded-control bg-chalk px-3.5 text-fs-label text-bg-page hover:bg-[#e6e6e6] disabled:opacity-50"
            onClick={applyPaste}
            disabled={pasteText.trim().length === 0}
          >
            Apply
          </button>
        </div>
      )}

      {pasteNote && <p className="text-fs-caption text-text-4">{pasteNote}</p>}

      <div className="flex flex-col gap-1.5">
        <div className="flex items-center justify-between">
          <h3 className="text-fs-caption text-text-4">
            VCN identities ({overrideCount} override{overrideCount !== 1 ? "s" : ""})
          </h3>
          {overrideCount > 0 && (
            <button
              type="button"
              className="text-fs-caption text-text-4 underline hover:text-text-1"
              onClick={resetAll}
            >
              Reset all
            </button>
          )}
        </div>

        <div className="overflow-hidden rounded-panel border border-line-2">
          <div
            className={`grid ${authBasic ? "grid-cols-[72px_minmax(0,1fr)_120px_220px]" : "grid-cols-[72px_minmax(0,1fr)_120px]"} gap-x-4 bg-surface-2 px-4 py-2.5 text-fs-caption text-text-4`}
          >
            <span>VCN</span>
            <span>Identity</span>
            <span className="text-right">Source</span>
            {authBasic && <span>Password</span>}
          </div>
          <div className={visibleCount > 10 ? "max-h-[480px] overflow-y-auto" : undefined}>
            {Array.from({ length: visibleCount }, (_, i) => {
              const { value, origin } = resolveCbid(cbidConfig, i, cohortIdentity);
              const configured = credentialStatus[value] ?? false;
              const draft = passwordDrafts[value] ?? "";
              return (
                <div
                  key={i}
                  className={`grid ${authBasic ? "grid-cols-[72px_minmax(0,1fr)_120px_220px]" : "grid-cols-[72px_minmax(0,1fr)_120px]"} gap-x-4 items-center border-t border-line-1 px-4 py-0`}
                >
                  <span className="font-mono text-fs-caption text-text-4">VCN {i}</span>
                  <Input
                    aria-label={`Charge box identity for VCN ${i}`}
                    value={value}
                    onChange={(e) => setOverride(i, e.target.value)}
                    className="h-11 border-transparent bg-transparent font-mono text-fs-label hover:border-line-2 focus:border-line-3"
                  />
                  <div className="flex items-center justify-end gap-1 text-fs-caption text-text-4">
                    {SOURCE_LABEL[origin]}
                    {origin === "custom" && (
                      <button
                        type="button"
                        className="inline-flex h-11 w-11 items-center justify-center text-text-3 hover:bg-status-fail-bg hover:text-status-fail-text"
                        onClick={() => revert(i)}
                        title={`Revert VCN ${i} to ${cbidFromPrefix(prefix, i)}`}
                        aria-label={`Revert VCN ${i} to the prefix-derived identity`}
                      >
                        <Undo2 className="h-3.5 w-3.5" aria-hidden="true" />
                      </button>
                    )}
                  </div>
                  {authBasic && (
                    <div className="flex items-center gap-1.5 py-1.5">
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${configured ? "bg-status-pass" : "bg-line-2"}`}
                        aria-label={configured ? "Password configured" : "No password configured"}
                        title={configured ? "Password configured" : "No password configured"}
                      />
                      <Input
                        aria-label={`Password for ${value}`}
                        type="password"
                        value={draft}
                        onChange={(e) =>
                          setPasswordDrafts((prev) => ({ ...prev, [value]: e.target.value }))
                        }
                        className="h-9 border-line-2 bg-surface-1 font-mono text-fs-caption"
                        placeholder={configured ? "••••••••" : "Password"}
                      />
                      <button
                        type="button"
                        className="h-9 shrink-0 rounded-control bg-surface-3 px-2.5 text-fs-caption text-text-1 hover:bg-line-2 disabled:opacity-50"
                        onClick={() => savePassword(value)}
                        disabled={draft.trim().length === 0 || setCredential.isPending}
                      >
                        Save
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {renderedCount > COLLAPSED_ROWS && (
            <button
              type="button"
              className="min-h-11 w-full border-t border-line-1 px-4 py-2.5 text-left text-fs-label text-text-3"
              onClick={() => setShowAll((v) => !v)}
            >
              {showAll ? "Show fewer" : `Show all ${vcnCount} identities`}
            </button>
          )}
        </div>

        {hiddenCount > 0 && (
          <p className="text-fs-caption text-text-4">
            Showing the first {renderedCount} of {vcnCount} VCNs. Use "Copy all
            IDs" and "Paste IDs…" to edit the whole fleet at once.
          </p>
        )}
      </div>
    </div>
  );
}
