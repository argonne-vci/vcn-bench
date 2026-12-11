// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * OcppLog — Phase 49 Plan 06 Task 2 (DASH-01).
 *
 * Reskin of the protocol message log: category tabs with live counts, a
 * clearable selection-filter chip, a status line, and wide (>=640px) /
 * narrow (<640px) row layouts. Reference: `Live Dashboard v5.dc.html` lines
 * 193-204, JS 383-386/411. Keeps the existing message key, frozen-snapshot
 * pause model, and per-row payload expand.
 */
import React from "react";
import { classifyMessage, messageCategory, messageValue } from "@/lib/anomalies";
import { MISSING_DASH } from "@/lib/format";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { OcppMessage } from "@/types/dashboard";

type LogTab = "all" | "issues" | "profiles" | "meter";

const LOG_TABS: Array<{ id: LogTab; label: string }> = [
  { id: "all", label: "All" },
  { id: "issues", label: "Issues" },
  { id: "profiles", label: "Profiles" },
  { id: "meter", label: "Meter" },
];

const MAX_RENDERED_ROWS = 200;
/** "following" freezes once the user scrolls more than this many px from the top. */
const FREEZE_THRESHOLD_PX = 50;

interface OcppLogProps {
  messages: OcppMessage[];
  isDone?: boolean;
  filterVcnIds?: ReadonlySet<string> | null;
  filterLabel?: string | null;
  onClearFilter?: () => void;
  /** Resolves a real vcnId to the Scenario Builder's `vcn_<index>` label for display. Identity if omitted. */
  vcnLabel?: (vcnId: string) => string;
}

function classify(msg: OcppMessage): "all" | "issues" | "profiles" | "meter" {
  if (classifyMessage(msg) !== null) return "issues";
  const category = messageCategory(msg);
  return category ?? "all";
}

function matchesTab(msg: OcppMessage, tab: LogTab): boolean {
  if (tab === "all") return true;
  if (tab === "issues") return classifyMessage(msg) !== null;
  return messageCategory(msg) === tab;
}

function formatTime(timestamp: string): string {
  const d = new Date(timestamp);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  const tenths = Math.floor(d.getMilliseconds() / 100);
  return `${hh}:${mm}:${ss}.${tenths}`;
}

function InfoIcon() {
  return (
    <svg
      width="14"
      height="14"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
      className="shrink-0 text-text-4"
    >
      <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.2" />
      <path d="M8 7.25V11.5" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" />
      <circle cx="8" cy="4.9" r="0.9" fill="currentColor" />
    </svg>
  );
}

function ClearChipIcon() {
  return (
    <svg
      width="10"
      height="10"
      viewBox="0 0 10 10"
      fill="none"
      aria-hidden="true"
      className="shrink-0"
    >
      <path d="M1 1L9 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
      <path d="M9 1L1 9" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

const WIDE_GRID = "sm:grid-cols-[88px_44px_76px_minmax(0,1.4fr)_minmax(0,1fr)_72px]";

export function OcppLog({
  messages,
  isDone,
  filterVcnIds,
  filterLabel,
  onClearFilter,
  vcnLabel = (id) => id,
}: OcppLogProps) {
  const [activeTab, setActiveTab] = React.useState<LogTab>("all");
  // null = live; non-null = frozen snapshot captured at pause time
  const [frozenMessages, setFrozenMessages] = React.useState<OcppMessage[] | null>(null);
  const [expandedKey, setExpandedKey] = React.useState<string | null>(null);
  const [vcnQuery, setVcnQuery] = React.useState("");
  const scrollRef = React.useRef<HTMLDivElement>(null);

  const isPaused = frozenMessages !== null;
  const source = frozenMessages ?? messages;

  const vcnFiltered = React.useMemo(() => {
    if (!filterVcnIds || filterVcnIds.size === 0) return source;
    return source.filter((m) => filterVcnIds.has(m.vcnId));
  }, [source, filterVcnIds]);

  // A typed VCN id search, independent of (and combinable with) the
  // click-driven selection filter above — matches the raw id or the
  // Scenario Builder's vcn_<index> display label.
  const queryFiltered = React.useMemo(() => {
    const q = vcnQuery.trim().toLowerCase();
    if (!q) return vcnFiltered;
    return vcnFiltered.filter(
      (m) => m.vcnId.toLowerCase().includes(q) || vcnLabel(m.vcnId).toLowerCase().includes(q),
    );
  }, [vcnFiltered, vcnQuery, vcnLabel]);

  const tabCounts = React.useMemo(() => {
    const counts: Record<LogTab, number> = { all: queryFiltered.length, issues: 0, profiles: 0, meter: 0 };
    for (const msg of queryFiltered) {
      const c = classify(msg);
      if (c !== "all") counts[c]++;
    }
    return counts;
  }, [queryFiltered]);

  const tabFiltered = React.useMemo(
    () => queryFiltered.filter((m) => matchesTab(m, activeTab)),
    [queryFiltered, activeTab],
  );

  const newestFirst = React.useMemo(
    () => tabFiltered.slice().sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime()),
    [tabFiltered],
  );

  const displayed = React.useMemo(() => newestFirst.slice(0, MAX_RENDERED_ROWS), [newestFirst]);

  React.useEffect(() => {
    if (!isPaused && scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [displayed, isPaused]);

  function handleScroll(e: React.UIEvent<HTMLDivElement>) {
    const el = e.currentTarget;
    const nearTop = el.scrollTop <= FREEZE_THRESHOLD_PX;
    if (nearTop && isPaused) {
      setFrozenMessages(null);
      setExpandedKey(null);
    } else if (!nearTop && !isPaused) {
      setFrozenMessages(messages);
    }
  }

  function resume() {
    setFrozenMessages(null);
    setExpandedKey(null);
  }

  const msgPerSec = React.useMemo(() => {
    if (newestFirst.length === 0) return 0;
    const newestTs = new Date(newestFirst[0].timestamp).getTime();
    const recent = newestFirst.filter((m) => newestTs - new Date(m.timestamp).getTime() <= 10_000);
    return Math.round(recent.length / 10);
  }, [newestFirst]);

  const statusText = isDone ? "stopped" : isPaused ? "paused" : `${msgPerSec} msg/s, following`;

  return (
    <div className="flex min-h-0 flex-col gap-2.5 overflow-hidden bg-bg-page px-5 py-4">
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
        <h2 className="m-0 flex items-center gap-1.5 text-fs-section font-normal">
          Protocol log
          <Tooltip>
            <TooltipTrigger asChild>
              <span tabIndex={0} className="cursor-help">
                <InfoIcon />
              </span>
            </TooltipTrigger>
            <TooltipContent side="top">
              Shows only the most recent {MAX_RENDERED_ROWS} messages (per filter/tab) to keep the
              dashboard fast. Older messages are dropped, not stored here.
            </TooltipContent>
          </Tooltip>
        </h2>
        <input
          type="text"
          value={vcnQuery}
          onChange={(e) => setVcnQuery(e.target.value)}
          placeholder="Filter by VCN id…"
          aria-label="Filter by VCN id"
          className="h-8 w-36 rounded-control border border-line-3 bg-transparent px-2.5 text-fs-label text-text-1 placeholder:text-text-4 focus:outline-none focus:ring-1 focus:ring-line-3"
        />
        <div role="tablist" aria-label="Filter messages" className="flex gap-0.5">
          {LOG_TABS.map((tab) => {
            const active = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab.id)}
                className={`flex h-8 items-center gap-1.5 rounded-control px-2.5 text-fs-label ${
                  active ? "bg-surface-3 text-text-1" : "text-text-4 hover:text-text-1"
                }`}
              >
                {tab.label}
                <span className="text-fs-caption text-text-4">{tabCounts[tab.id]}</span>
              </button>
            );
          })}
        </div>
        {filterLabel && (
          <button
            type="button"
            aria-label={`Clear filter ${filterLabel}`}
            onClick={onClearFilter}
            className="flex h-7 items-center gap-1.5 rounded-control bg-text-1 px-2.5 text-fs-caption text-bg-page"
          >
            {filterLabel}
            <ClearChipIcon />
          </button>
        )}
        <span className="ml-auto flex items-center gap-2 text-fs-caption text-text-4">
          {isPaused && !isDone ? (
            <>
              paused
              <button type="button" onClick={resume} className="text-text-1 underline underline-offset-2">
                Resume
              </button>
            </>
          ) : (
            statusText
          )}
        </span>
      </div>
      <div
        ref={scrollRef}
        data-testid="ocpp-log-scroll"
        className="flex h-96 flex-col overflow-y-auto"
        onScroll={handleScroll}
      >
        {displayed.length === 0 ? (
          <div className="text-fs-label text-text-4">
            {vcnFiltered.length === 0 && messages.length === 0 ? "No messages yet." : "No messages match this filter."}
          </div>
        ) : (
          <>
            <div
              className={`hidden ${WIDE_GRID} gap-3 border-b border-line-2 pb-2 text-fs-caption text-text-4 sm:grid`}
            >
              <span>Time</span>
              <span>From</span>
              <span>VCN</span>
              <span>Message</span>
              <span>Value</span>
              <span></span>
            </div>
            {displayed.map((msg) => {
              const key = `${msg.vcnId}:${msg.timestamp}:${msg.messageType}`;
              const isExpanded = expandedKey === key;
              const tone = classifyMessage(msg);
              const value = messageValue(msg);
              const from = msg.direction === "sent" ? "VCN" : "CSMS";
              const time = formatTime(msg.timestamp);
              return (
                <div key={key}>
                  <button
                    type="button"
                    onClick={() => {
                      if (isExpanded) {
                        setExpandedKey(null);
                      } else {
                        setExpandedKey(key);
                        setFrozenMessages((prev) => prev ?? messages);
                      }
                    }}
                    className={`grid w-full min-h-8 grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-0.5 border-b border-line-1 py-2 text-left text-fs-label text-text-3 sm:py-0 ${WIDE_GRID}`}
                  >
                    <span className="hidden font-mono text-fs-caption text-text-4 sm:block">{time}</span>
                    <span className="hidden text-fs-caption text-text-4 sm:block">{from}</span>
                    <span className="hidden font-mono text-fs-caption sm:block">{vcnLabel(msg.vcnId)}</span>
                    <span className="min-w-0 truncate font-mono text-fs-caption text-text-2">{msg.messageType}</span>
                    <span className="hidden min-w-0 truncate sm:block">
                      {value ? value : <span className="text-text-4">{MISSING_DASH}</span>}
                    </span>
                    <span className="justify-self-end">
                      {tone && (
                        <span
                          className={`rounded-control px-2 py-0.5 text-fs-caption font-medium ${
                            tone === "error"
                              ? "bg-status-fail-bg text-status-fail-text"
                              : "bg-surface-3 text-status-warn"
                          }`}
                        >
                          {tone === "error" ? "Error" : "Warning"}
                        </span>
                      )}
                    </span>
                    <span className="col-span-full text-fs-caption text-text-4 sm:hidden">
                      {time}, {vcnLabel(msg.vcnId)}, from {from}
                      {value ? `, ${value}` : ""}
                    </span>
                  </button>
                  {isExpanded && (
                    <pre className="mb-2 mt-1 overflow-x-auto whitespace-pre-wrap break-all rounded-control bg-surface-2 p-2 font-mono text-fs-caption">
                      {JSON.stringify(
                        (msg.payload as Record<string, unknown>)?.payload_full ??
                          (msg.payload as Record<string, unknown>)?.payload_redacted ??
                          msg.payload,
                        null,
                        2,
                      )}
                    </pre>
                  )}
                </div>
              );
            })}
          </>
        )}
      </div>
    </div>
  );
}
