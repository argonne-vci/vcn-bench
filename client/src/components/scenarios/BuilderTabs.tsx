// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * BuilderTabs — Phase 51 Plan 06 / D-03, PD-51-07, PD-51-20.
 *
 * Persistent bottom-tab container for the Scenario Builder's four
 * consolidated panels (Fleet / EV models / Identities / YAML). Replaces the
 * old separately-toggled PropertiesPanel/FleetEvModelPicker/FleetCbidPicker/
 * YamlViewerPanel layout with the reference's bottom-tab chrome
 * (`Scenario Builder v4.dc.html` line 132), following the plain-`<button>`
 * tab precedent already established in `ocpp-log.tsx:150-169`.
 *
 * PD-51-20 (review finding 51-06 MEDIUM): rendering only the active tab's
 * body would unmount the EV-model/Identity pickers' local UI state (search
 * text, the random-pool selection, the paste buffer) on every tab switch.
 * Instead every tab gets a `role="tabpanel"` wrapper, and inactive ones are
 * hidden via the `hidden` attribute rather than unmounted. A tab's body
 * stays mounted across switches unless its def sets `keepMounted: false`,
 * which renders the body only while that tab is active — used for the
 * read-only YAML tab, which has no user-entered state to preserve and whose
 * lazy single-mount CodeMirror effect is keyed on `open` (see
 * YamlViewerPanel.tsx).
 */
import React from "react";

export type BuilderTabId = "fleet" | "ev" | "id" | "yaml";

const ALL_TAB_IDS: readonly BuilderTabId[] = ["fleet", "ev", "id", "yaml"];

export interface BuilderTabDef {
  id: BuilderTabId;
  label: string;
  count?: string;
  render: () => React.ReactNode;
  /** Default true (PD-51-20). Set false to mount the body only while active. */
  keepMounted?: boolean;
}

export interface BuilderTabsProps {
  tabs: BuilderTabDef[];
  defaultTab?: BuilderTabId;
  storageKey?: string;
}

/**
 * Reads a persisted active-tab id from localStorage, returning it only if
 * it is one of the four literal tab ids AND currently present in `allowed`.
 * Any localStorage exception (private browsing, quota, etc.), a malformed
 * value, or an id outside `allowed` all resolve to `null` so the caller can
 * fall back to its own default (T-51-12).
 */
export function readStoredTab(key: string, allowed: readonly BuilderTabId[]): BuilderTabId | null {
  let raw: string | null = null;
  try {
    raw = localStorage.getItem(key);
  } catch {
    return null;
  }
  if (!raw) return null;
  if (!(ALL_TAB_IDS as readonly string[]).includes(raw)) return null;
  const id = raw as BuilderTabId;
  return allowed.includes(id) ? id : null;
}

function writeStoredTab(key: string, id: BuilderTabId): void {
  try {
    localStorage.setItem(key, id);
  } catch {
    // Private browsing / quota — the in-memory tab switch still happens.
  }
}

export function BuilderTabs({ tabs, defaultTab, storageKey }: BuilderTabsProps) {
  const tabIds = React.useMemo(() => tabs.map((t) => t.id), [tabs]);

  // One-time read on mount — later tab-availability changes (mode switches)
  // are handled by the activeTab fallback below, not by re-reading storage.
  const [requestedTab, setRequestedTab] = React.useState<BuilderTabId | null>(() =>
    storageKey ? readStoredTab(storageKey, tabIds) : null,
  );

  const activeTab: BuilderTabId | null = React.useMemo(() => {
    if (requestedTab && tabIds.includes(requestedTab)) return requestedTab;
    if (defaultTab && tabIds.includes(defaultTab)) return defaultTab;
    return tabs[0]?.id ?? null;
  }, [requestedTab, tabIds, defaultTab, tabs]);

  const selectTab = React.useCallback(
    (id: BuilderTabId) => {
      setRequestedTab(id);
      if (storageKey) writeStoredTab(storageKey, id);
    },
    [storageKey],
  );

  const buttonRefs = React.useRef<Partial<Record<BuilderTabId, HTMLButtonElement | null>>>({});

  const handleKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return;
    if (tabs.length === 0) return;
    e.preventDefault();
    const idx = tabs.findIndex((t) => t.id === activeTab);
    const delta = e.key === "ArrowRight" ? 1 : -1;
    const nextIdx = idx === -1 ? 0 : (idx + delta + tabs.length) % tabs.length;
    const nextId = tabs[nextIdx].id;
    selectTab(nextId);
    buttonRefs.current[nextId]?.focus();
  };

  return (
    <div className="flex flex-col">
      <div
        role="tablist"
        aria-label="Scenario settings"
        className="flex flex-wrap gap-x-8 gap-y-2 border-b border-line-1 pt-10"
        onKeyDown={handleKeyDown}
      >
        {tabs.map((tab) => {
          const active = tab.id === activeTab;
          return (
            <button
              key={tab.id}
              type="button"
              role="tab"
              id={`builder-tab-${tab.id}`}
              aria-selected={active}
              aria-controls={`builder-tabpanel-${tab.id}`}
              tabIndex={active ? 0 : -1}
              ref={(el) => {
                buttonRefs.current[tab.id] = el;
              }}
              onClick={() => selectTab(tab.id)}
              className={`flex items-baseline gap-2 border-b-2 pb-3.5 text-fs-body cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-chalk ${
                active ? "border-text-1 text-text-1" : "border-transparent text-text-4 hover:text-text-1"
              }`}
            >
              {tab.label}
              {tab.count != null && <span className="text-fs-caption text-text-4">{tab.count}</span>}
            </button>
          );
        })}
      </div>
      {tabs.map((tab) => {
        const active = tab.id === activeTab;
        const keepMounted = tab.keepMounted !== false;
        return (
          <div
            key={tab.id}
            role="tabpanel"
            id={`builder-tabpanel-${tab.id}`}
            aria-labelledby={`builder-tab-${tab.id}`}
            hidden={!active}
            className="min-w-0 pt-7"
          >
            {active || keepMounted ? tab.render() : null}
          </div>
        );
      })}
    </div>
  );
}
