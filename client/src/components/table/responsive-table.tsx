// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * ResponsiveTable — Phase 50 Plan 01 (D-01 / RESP-02).
 *
 * Shared responsive table: a real `<table>` with column headers at or above
 * its stack threshold, and one stacked card per record (label/value lines,
 * no table header) below it. Consumed by Runs, Scenarios "My scenarios",
 * Audit Packs' Files table, and Scenario Detail's "Runs of this scenario"
 * table.
 *
 * Row navigation (PD-50-02): a real wouter `<Link>` per row — a stretched
 * anchor in wide mode (the row is `relative`, the link column's `<Link>`
 * carries `after:absolute after:inset-0` so its pseudo-element covers the
 * whole row), the record's main content wrapped in the `<Link>` in stacked
 * mode. Leading/trailing controls (checkbox, kebab, Run button) sit outside
 * the `<Link>` entirely, not merely visually above it, so clicking them never
 * triggers row navigation. This keeps real `<table>` semantics plus a real
 * anchor per row, without invalid `<a>`-around-`<tr>` markup (A11Y-01). No
 * `tr`/`li`/`div` in this component carries a click handler — navigation is
 * only the Link, toggles are only real buttons/inputs supplied by the caller.
 *
 * `collapseMode="drop-columns"` (Audit Packs' Files table carve-out, per the
 * UI-SPEC) never stacks into cards — it only hides columns whose
 * `minViewport` exceeds the current width, keeping a real `<table>` at every
 * width.
 */
import React from "react";
import { Link } from "wouter";
import { cn } from "@/lib/utils";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Skeleton } from "@/components/ui/skeleton";
import { useViewportWidth, NARROW_BELOW } from "@/hooks/useViewportWidth";

export interface ResponsiveColumn<T> {
  key: string;
  header: React.ReactNode;
  cell: (row: T) => React.ReactNode;
  width?: string;
  align?: "left" | "right";
  /** This column's cell wraps its content in the row's navigation `<Link>`. */
  isRowLink?: boolean;
  /** Render only when the viewport is at or above this width, in px. */
  minViewport?: number;
  ariaSort?: "ascending" | "descending" | "none";
  className?: string;
}

/** Columns whose `minViewport` is undefined or at/below `width` — order preserved. */
export function visibleColumns<T>(
  columns: ResponsiveColumn<T>[],
  width: number,
): ResponsiveColumn<T>[] {
  return columns.filter((col) => col.minViewport === undefined || width >= col.minViewport);
}

export interface ResponsiveLeading<T> {
  header: React.ReactNode;
  cell: (row: T) => React.ReactNode;
  width: string;
}

export interface ResponsiveTableProps<T> {
  ariaLabel: string;
  columns: ResponsiveColumn<T>[];
  rows: T[] | undefined;
  getRowKey: (row: T) => string;
  rowHref?: (row: T) => string;
  /** Width, in px, below which the table stacks into label/value cards. Default `NARROW_BELOW`. */
  stackBelow?: number;
  /** "drop-columns" never stacks — it only hides columns per their `minViewport`. Default "stack". */
  collapseMode?: "stack" | "drop-columns";
  renderStacked?: (row: T) => React.ReactNode;
  /** Wide: first column, cell gets `relative z-10`. Stacked: left grid track, outside the Link. */
  leading?: ResponsiveLeading<T>;
  /** Stacked only: right grid track, outside the Link (e.g. a result/score column). */
  trailing?: (row: T) => React.ReactNode;
  rowClassName?: (row: T) => string;
  /** A full-width row rendered directly after the given row, or nothing when it returns null. */
  renderExpanded?: (row: T) => React.ReactNode | null;
  isLoading?: boolean;
  skeletonRows?: number;
  isError?: boolean;
  errorContent?: React.ReactNode;
  emptyContent?: React.ReactNode;
  footer?: React.ReactNode;
}

const STACKED_GRID = "grid grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1";
const STATE_CELL = "px-5 py-6 text-fs-label text-text-3";
const FOOTER_CLASS = "border-t border-line-1 px-5 py-3.5 text-fs-label text-text-4";

export function ResponsiveTable<T>({
  ariaLabel,
  columns,
  rows,
  getRowKey,
  rowHref,
  stackBelow = NARROW_BELOW,
  collapseMode = "stack",
  renderStacked,
  leading,
  trailing,
  rowClassName,
  renderExpanded,
  isLoading = false,
  skeletonRows = 5,
  isError = false,
  errorContent,
  emptyContent,
  footer,
}: ResponsiveTableProps<T>) {
  const width = useViewportWidth();
  const isStacked = collapseMode === "stack" && width < stackBelow;
  const cols = visibleColumns(columns, width);
  const data = rows ?? [];
  const showRows = !isLoading && !isError;
  const colSpan = cols.length + (leading ? 1 : 0);

  if (isStacked) {
    return (
      <div className="overflow-hidden rounded-panel border border-line-2">
        <ul aria-label={ariaLabel}>
          {isLoading &&
            Array.from({ length: skeletonRows }).map((_, i) => (
              <li key={`skeleton-${i}`} className="border-t border-line-1 first:border-t-0 px-4 py-3.5">
                <Skeleton className="h-4 w-full" />
              </li>
            ))}
          {!isLoading && isError && <li className={STATE_CELL}>{errorContent}</li>}
          {showRows && data.length === 0 && <li className={STATE_CELL}>{emptyContent}</li>}
          {showRows &&
            data.map((row) => {
              const href = rowHref?.(row);
              const content = renderStacked ? renderStacked(row) : null;
              const main = href ? (
                <Link href={href} className="block min-w-0">
                  {content}
                </Link>
              ) : (
                <div className="min-w-0">{content}</div>
              );
              const hasLeadTrail = Boolean(leading || trailing);
              const expanded = renderExpanded ? renderExpanded(row) : null;
              return (
                <React.Fragment key={getRowKey(row)}>
                  <li className={cn("border-t border-line-1 first:border-t-0 px-4 py-3.5", rowClassName?.(row))}>
                    {hasLeadTrail ? (
                      <div className={STACKED_GRID}>
                        <div>{leading ? leading.cell(row) : null}</div>
                        {main}
                        <div>{trailing ? trailing(row) : null}</div>
                      </div>
                    ) : (
                      main
                    )}
                  </li>
                  {expanded != null && (
                    <li className="border-t border-line-1 px-4 py-3.5">{expanded}</li>
                  )}
                </React.Fragment>
              );
            })}
        </ul>
        {footer && <div className={FOOTER_CLASS}>{footer}</div>}
      </div>
    );
  }

  return (
    <div className="overflow-hidden rounded-panel border border-line-2">
      <Table aria-label={ariaLabel} className="w-full table-fixed">
        <colgroup>
          {leading && <col style={{ width: leading.width }} />}
          {cols.map((col) => (
            <col key={col.key} style={col.width ? { width: col.width } : undefined} />
          ))}
        </colgroup>
        <TableHeader className="bg-surface-2">
          <TableRow>
            {leading && (
              <TableHead className="px-5 py-3 text-fs-caption font-normal text-text-4">
                {leading.header}
              </TableHead>
            )}
            {cols.map((col) => (
              <TableHead
                key={col.key}
                aria-sort={col.ariaSort}
                className={cn(
                  "px-5 py-3 text-fs-caption font-normal text-text-4",
                  col.align === "right" && "text-right",
                  col.className,
                )}
              >
                {col.header}
              </TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {isLoading &&
            Array.from({ length: skeletonRows }).map((_, i) => (
              <TableRow key={`skeleton-${i}`}>
                <TableCell colSpan={colSpan} className="px-5 py-3.5">
                  <Skeleton className="h-4 w-full" />
                </TableCell>
              </TableRow>
            ))}
          {!isLoading && isError && (
            <TableRow>
              <TableCell colSpan={colSpan} className={STATE_CELL}>
                {errorContent}
              </TableCell>
            </TableRow>
          )}
          {showRows && data.length === 0 && (
            <TableRow>
              <TableCell colSpan={colSpan} className={STATE_CELL}>
                {emptyContent}
              </TableCell>
            </TableRow>
          )}
          {showRows &&
            data.map((row) => {
              const href = rowHref?.(row);
              const expanded = renderExpanded ? renderExpanded(row) : null;
              return (
                <React.Fragment key={getRowKey(row)}>
                  <TableRow className={cn("relative border-t border-line-1 hover:bg-surface-1", rowClassName?.(row))}>
                    {leading && (
                      <TableCell className="relative z-10 px-5 py-3.5 text-fs-body text-text-1">
                        {leading.cell(row)}
                      </TableCell>
                    )}
                    {cols.map((col) => {
                      const content = col.cell(row);
                      const cellClassName = cn(
                        "px-5 py-3.5 text-fs-body text-text-1",
                        col.align === "right" && "text-right",
                        col.className,
                      );
                      if (col.isRowLink && href) {
                        return (
                          <TableCell key={col.key} className={cellClassName}>
                            <Link href={href} className="after:absolute after:inset-0 after:content-['']">
                              {content}
                            </Link>
                          </TableCell>
                        );
                      }
                      return (
                        <TableCell key={col.key} className={cellClassName}>
                          {content}
                        </TableCell>
                      );
                    })}
                  </TableRow>
                  {expanded != null && (
                    <TableRow>
                      <TableCell colSpan={colSpan} className="px-5 py-3.5 text-fs-body text-text-1">
                        {expanded}
                      </TableCell>
                    </TableRow>
                  )}
                </React.Fragment>
              );
            })}
        </TableBody>
      </Table>
      {footer && <div className={FOOTER_CLASS}>{footer}</div>}
    </div>
  );
}
