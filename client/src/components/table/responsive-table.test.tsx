// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * Tests for the shared ResponsiveTable (Phase 50 Plan 01 Task 2, D-01 /
 * RESP-02): visibleColumns' minViewport filtering, stack vs drop-columns
 * collapse modes, leading/trailing controls outside the row Link, loading/
 * error/empty states, footer, and renderExpanded rows.
 */
import { describe, it, expect } from "vitest";
import React from "react";
import { render, screen } from "@testing-library/react";

import {
  ResponsiveTable,
  visibleColumns,
  type ResponsiveColumn,
} from "./responsive-table";

interface Row {
  id: string;
  name: string;
}

const ROWS: Row[] = [
  { id: "r1", name: "Row One" },
  { id: "r2", name: "Row Two" },
];

function setInnerWidth(value: number) {
  Object.defineProperty(window, "innerWidth", { writable: true, configurable: true, value });
}

const basicColumns: ResponsiveColumn<Row>[] = [
  { key: "name", header: "Name", cell: (r) => r.name, isRowLink: true },
];

describe("visibleColumns", () => {
  const columns: ResponsiveColumn<Row>[] = [
    { key: "name", header: "Name", cell: (r) => r.name },
    { key: "wide", header: "Wide", cell: () => "w", minViewport: 1180 },
    { key: "mid", header: "Mid", cell: () => "m", minViewport: 1024 },
  ];

  it("omits a column whose minViewport exceeds the width", () => {
    const result = visibleColumns(columns, 1100);
    expect(result.map((c) => c.key)).not.toContain("wide");
  });

  it("keeps a column whose minViewport is at or below the width", () => {
    const result = visibleColumns(columns, 1100);
    expect(result.map((c) => c.key)).toContain("mid");
  });

  it("always keeps columns without a minViewport", () => {
    const result = visibleColumns(columns, 0);
    expect(result.map((c) => c.key)).toContain("name");
  });
});

describe("ResponsiveTable — stack mode", () => {
  it("renders a real table with one columnheader per visible column at or above stackBelow", () => {
    setInnerWidth(1024);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        rowHref={(r) => `/items/${r.id}`}
      />,
    );
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.getAllByRole("columnheader")).toHaveLength(1);
  });

  it("renders no table below stackBelow, one listitem per row with renderStacked content", () => {
    setInnerWidth(700);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        rowHref={(r) => `/items/${r.id}`}
        renderStacked={(r) => <span>Stacked {r.name}</span>}
      />,
    );
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    const items = screen.getAllByRole("listitem");
    expect(items).toHaveLength(2);
    expect(screen.getByText("Stacked Row One")).toBeInTheDocument();
  });
});

describe("ResponsiveTable — collapseMode drop-columns", () => {
  const dropColumns: ResponsiveColumn<Row>[] = [
    { key: "name", header: "Name", cell: (r) => r.name },
    { key: "sha", header: "SHA", cell: () => "abc123", minViewport: 640 },
  ];

  it("still renders a table at a narrow width, omitting the column whose minViewport exceeds it", () => {
    setInnerWidth(500);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Files"
        columns={dropColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        collapseMode="drop-columns"
      />,
    );
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryByText("SHA")).not.toBeInTheDocument();
  });
});

describe("ResponsiveTable — leading control outside the row Link", () => {
  it("wide mode: the leading checkbox is not a descendant of the row's Link", () => {
    setInnerWidth(1024);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        rowHref={(r) => `/items/${r.id}`}
        leading={{
          header: "Select",
          width: "40px",
          cell: (r) => <input type="checkbox" aria-label={`select ${r.name}`} />,
        }}
      />,
    );
    const checkbox = screen.getByLabelText("select Row One");
    const link = screen.getAllByRole("link")[0];
    expect(link.contains(checkbox)).toBe(false);
  });

  it("stacked mode: the leading checkbox is not a descendant of the row's Link", () => {
    setInnerWidth(700);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        rowHref={(r) => `/items/${r.id}`}
        renderStacked={(r) => <span>{r.name}</span>}
        leading={{
          header: "Select",
          width: "40px",
          cell: (r) => <input type="checkbox" aria-label={`select ${r.name}`} />,
        }}
      />,
    );
    const checkbox = screen.getByLabelText("select Row One");
    const link = screen.getAllByRole("link")[0];
    expect(link.contains(checkbox)).toBe(false);
  });
});

describe("ResponsiveTable — loading / error / empty / footer", () => {
  it("renders skeletonRows skeleton rows by default (5) while isLoading", () => {
    setInnerWidth(1024);
    const { container } = render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={undefined}
        getRowKey={(r) => r.id}
        isLoading
      />,
    );
    expect(container.querySelectorAll(".animate-pulse")).toHaveLength(5);
  });

  it("renders errorContent in a single full-width cell when isError", () => {
    setInnerWidth(1024);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={undefined}
        getRowKey={(r) => r.id}
        isError
        errorContent="Failed to load."
      />,
    );
    expect(screen.getByText("Failed to load.")).toBeInTheDocument();
  });

  it("renders emptyContent when rows is an empty array", () => {
    setInnerWidth(1024);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={[]}
        getRowKey={(r) => r.id}
        emptyContent="Nothing here."
      />,
    );
    expect(screen.getByText("Nothing here.")).toBeInTheDocument();
  });

  it("renders the footer beneath the rows in wide mode", () => {
    setInnerWidth(1024);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        footer="2 of 2 shown"
      />,
    );
    expect(screen.getByText("2 of 2 shown")).toBeInTheDocument();
  });

  it("renders the footer beneath the rows in stacked mode", () => {
    setInnerWidth(700);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        renderStacked={(r) => <span>{r.name}</span>}
        footer="2 of 2 shown"
      />,
    );
    expect(screen.getByText("2 of 2 shown")).toBeInTheDocument();
  });
});

describe("ResponsiveTable — renderExpanded", () => {
  it("renders one extra full-width row directly after the row it expands", () => {
    setInnerWidth(1024);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        rowHref={(r) => `/items/${r.id}`}
        renderExpanded={(r) => (r.id === "r1" ? <span>Expanded for r1</span> : null)}
      />,
    );
    const rows = screen.getAllByRole("row");
    // header + r1 + expanded(r1) + r2 = 4
    expect(rows).toHaveLength(4);
    expect(rows[2]).toHaveTextContent("Expanded for r1");
  });

  it("renders no extra row when renderExpanded returns null", () => {
    setInnerWidth(1024);
    render(
      <ResponsiveTable<Row>
        ariaLabel="Test table"
        columns={basicColumns}
        rows={ROWS}
        getRowKey={(r) => r.id}
        rowHref={(r) => `/items/${r.id}`}
        renderExpanded={() => null}
      />,
    );
    const rows = screen.getAllByRole("row");
    // header + r1 + r2 = 3
    expect(rows).toHaveLength(3);
  });
});
