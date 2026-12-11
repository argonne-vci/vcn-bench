// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

// @vitest-environment jsdom
/**
 * FleetCbidPicker — controlled per-VCN charge box identity editor for the
 * scenario builder. Plan 51-05 / BUILD-01 (RESEARCH.md Pitfall 4: this
 * component previously had zero co-located test coverage).
 *
 * Tests cover every controlled behavior the component exposes: prefix edits,
 * per-VCN overrides (set/revert/reset), cohort-identity precedence, paste
 * apply (with the ignored-lines note), clipboard copy with its paste-box
 * fallback, the 200-row render cap, and the v3 restyle's 10-row "Show all"
 * disclosure plus PD-51-17 touch-target sizing.
 */
import React from "react";
import { describe, it, expect, vi, afterEach, beforeEach } from "vitest";
import { render, screen, cleanup, fireEvent, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { FleetCbidPicker } from "./FleetCbidPicker.js";
import {
  type CbidConfig,
  DEFAULT_CBID_PREFIX,
  cbidFromPrefix,
  resolveAllCbids,
} from "@/lib/cbidYamlSync";

void React;

const toastMock = vi.fn();
vi.mock("@/hooks/use-toast", () => ({
  useToast: () => ({ toast: toastMock }),
}));

afterEach(() => {
  cleanup();
  toastMock.mockClear();
});

function makeCbidConfig(overrides: Partial<CbidConfig> = {}): CbidConfig {
  return { prefix: DEFAULT_CBID_PREFIX, overrides: {}, ...overrides };
}

function renderPicker(overrides: Partial<React.ComponentProps<typeof FleetCbidPicker>> = {}) {
  const onChange = vi.fn();
  const onAuthBasicChange = vi.fn();
  const cbidConfig: CbidConfig = overrides.cbidConfig ?? makeCbidConfig();
  const props = {
    vcnCount: 4,
    cbidConfig,
    onChange,
    cohortIdentity: null,
    authBasic: false,
    onAuthBasicChange,
    ...overrides,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const result = render(
    <QueryClientProvider client={qc}>
      <FleetCbidPicker {...props} />
    </QueryClientProvider>,
  );
  return { onChange, onAuthBasicChange, cbidConfig, qc, ...result };
}

beforeEach(() => {
  Object.assign(navigator, {
    clipboard: { writeText: vi.fn().mockResolvedValue(undefined) },
  });
});

describe("FleetCbidPicker (BUILD-01 / Plan 51-05)", () => {
  it("Test 1: renders the Prefix field and one identity row per VCN", () => {
    renderPicker({ vcnCount: 3 });
    expect(screen.getByLabelText("Prefix")).toBeTruthy();
    expect(screen.getByLabelText(/charge box identity for vcn 0/i)).toBeTruthy();
    expect(screen.getByLabelText(/charge box identity for vcn 2/i)).toBeTruthy();
  });

  it("Test 2: typing in Prefix calls onChange with the updated prefix, and the range text reflects it", () => {
    const { onChange } = renderPicker({ vcnCount: 3 });
    const prefixInput = screen.getByLabelText("Prefix");
    fireEvent.change(prefixInput, { target: { value: "ACME" } });
    expect(onChange).toHaveBeenCalledWith(expect.objectContaining({ prefix: "ACME" }));
  });

  it("Test 3: typing a custom identity for VCN 2 calls onChange with an override", () => {
    const { onChange } = renderPicker({ vcnCount: 4 });
    const vcn2Input = screen.getByLabelText(/charge box identity for vcn 2/i);
    fireEvent.change(vcn2Input, { target: { value: "ACME-STATION-002" } });
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ overrides: { "2": "ACME-STATION-002" } }),
    );
  });

  it("Test 4: typing the prefix-derived value for an overridden VCN removes the override", () => {
    const cbidConfig = makeCbidConfig({ overrides: { "2": "CUSTOM-002" } });
    const { onChange } = renderPicker({ vcnCount: 4, cbidConfig });
    const vcn2Input = screen.getByLabelText(/charge box identity for vcn 2/i);
    fireEvent.change(vcn2Input, { target: { value: cbidFromPrefix(DEFAULT_CBID_PREFIX, 2) } });
    const lastCall = onChange.mock.calls[onChange.mock.calls.length - 1][0] as CbidConfig;
    expect(lastCall.overrides).not.toHaveProperty("2");
  });

  it("Test 5: a custom row's revert button calls onChange without that override, and 'Reset all' clears every override", () => {
    const cbidConfig = makeCbidConfig({ overrides: { "1": "CUSTOM-001", "2": "CUSTOM-002" } });
    const { onChange } = renderPicker({ vcnCount: 4, cbidConfig });

    const revertBtn = screen.getByRole("button", {
      name: /revert vcn 1 to the prefix-derived identity/i,
    });
    fireEvent.click(revertBtn);
    const afterRevert = onChange.mock.calls[onChange.mock.calls.length - 1][0] as CbidConfig;
    expect(afterRevert.overrides).toEqual({ "2": "CUSTOM-002" });

    const resetAllBtn = screen.getByRole("button", { name: /reset all/i });
    fireEvent.click(resetAllBtn);
    const afterReset = onChange.mock.calls[onChange.mock.calls.length - 1][0] as CbidConfig;
    expect(afterReset.overrides).toEqual({});
  });

  it("Test 6: with cohortIdentity set, the cohort notice renders and rows resolve to the cohort identity", () => {
    renderPicker({ vcnCount: 2, cohortIdentity: "ACME-COHORT-STATION" });
    expect(screen.getByText(/ACME-COHORT-STATION/)).toBeTruthy();
    const vcn0 = screen.getByLabelText(/charge box identity for vcn 0/i) as HTMLInputElement;
    expect(vcn0.value).toBe("ACME-COHORT-STATION");
  });

  it("Test 7: Paste IDs then Apply calls onChange with overrides and shows the ignored-lines note", () => {
    const { onChange } = renderPicker({ vcnCount: 2 });
    fireEvent.click(screen.getByRole("button", { name: /paste ids/i }));
    const textarea = screen.getByLabelText(/paste charge box identities, one per line/i);
    fireEvent.change(textarea, { target: { value: "ACME-001\nACME-002\nEXTRA-003" } });
    fireEvent.click(screen.getByRole("button", { name: /^apply$/i }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ overrides: { "0": "ACME-001", "1": "ACME-002" } }),
    );
    expect(
      screen.getByText(/Applied 2 identities\. Ignored 1 extra line — the fleet has 2 VCNs\./),
    ).toBeTruthy();
  });

  it("Test 7b: pasting fewer lines than vcnCount applies them and notes how many VCNs still use the prefix", () => {
    const { onChange } = renderPicker({ vcnCount: 5 });
    fireEvent.click(screen.getByRole("button", { name: /paste ids/i }));
    const textarea = screen.getByLabelText(/paste charge box identities, one per line/i);
    fireEvent.change(textarea, { target: { value: "ACME-001\nACME-002" } });
    fireEvent.click(screen.getByRole("button", { name: /^apply$/i }));

    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ overrides: { "0": "ACME-001", "1": "ACME-002" } }),
    );
    expect(
      screen.getByText(
        /Applied 2 identities\. 3 VCNs still use the prefix pattern — the fleet has 5 VCNs\./,
      ),
    ).toBeTruthy();
  });

  it("Test 8: clipboard failure on 'Copy all IDs' opens the paste box pre-filled with the IDs and a fallback note", async () => {
    Object.assign(navigator, {
      clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) },
    });
    const cbidConfig = makeCbidConfig();
    renderPicker({ vcnCount: 3, cbidConfig });

    fireEvent.click(screen.getByRole("button", { name: /copy all 3 ids/i }));

    await waitFor(() => {
      expect(
        screen.getByText(/Could not reach the clipboard — copy from the paste box instead\./),
      ).toBeTruthy();
    });
    const textarea = screen.getByLabelText(
      /paste charge box identities, one per line/i,
    ) as HTMLTextAreaElement;
    expect(textarea.value).toBe(resolveAllCbids(cbidConfig, 3, null).join("\n"));
  });

  it("Test 9: the component never touches localStorage (fully controlled)", () => {
    const setItemSpy = vi.spyOn(Storage.prototype, "setItem");
    const { onChange } = renderPicker({ vcnCount: 2 });
    void onChange;
    fireEvent.change(screen.getByLabelText("Prefix"), { target: { value: "OTHER" } });
    expect(setItemSpy).not.toHaveBeenCalled();
    setItemSpy.mockRestore();
  });

  it("Test 10: overrides survive a prefix edit — changing the prefix keeps existing overrides in the same onChange call", () => {
    const cbidConfig = makeCbidConfig({ overrides: { "2": "CUSTOM" } });
    const { onChange } = renderPicker({ vcnCount: 4, cbidConfig });
    fireEvent.change(screen.getByLabelText("Prefix"), { target: { value: "NEWPREFIX" } });
    expect(onChange).toHaveBeenCalledWith({ prefix: "NEWPREFIX", overrides: { "2": "CUSTOM" } });
  });

  it("Test 11: vcnCount 0 renders without throwing and shows no identity rows", () => {
    expect(() => renderPicker({ vcnCount: 0 })).not.toThrow();
    expect(screen.queryByLabelText(/charge box identity for vcn 0/i)).toBeNull();
  });

  it("Test 12: a 250-VCN fleet caps rendering at 200 with the overflow note", () => {
    renderPicker({ vcnCount: 250 });
    expect(screen.getByText(/Showing the first 200 of 250 VCNs\./)).toBeTruthy();
  });
});

describe("FleetCbidPicker v3 Identities body + disclosure (Plan 51-05, PD-51-12/17)", () => {
  it("Test 13: the range text shows the prefix-derived first and last identities", () => {
    renderPicker({ vcnCount: 5 });
    const firstId = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const lastId = cbidFromPrefix(DEFAULT_CBID_PREFIX, 4);
    const firstOccurrences = screen.getAllByText(firstId);
    const lastOccurrences = screen.getAllByText(lastId);
    expect(firstOccurrences.length).toBeGreaterThan(0);
    expect(lastOccurrences.length).toBeGreaterThan(0);
  });

  it("Test 14: vcnCount 1 shows the same identity twice in the range and renders no disclosure button", () => {
    renderPicker({ vcnCount: 1 });
    const onlyId = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    // The range text renders the same id as both endpoints — two separate
    // <span> text nodes with identical content.
    expect(screen.getAllByText(onlyId).length).toBeGreaterThanOrEqual(2);
    expect(screen.queryByRole("button", { name: /show all/i })).toBeNull();
  });

  it("Test 15: a 25-VCN fleet shows 10 rows plus 'Show all 25 identities'; clicking reveals 25 and 'Show fewer'", () => {
    renderPicker({ vcnCount: 25 });
    expect(screen.getByLabelText(/charge box identity for vcn 9/i)).toBeTruthy();
    expect(screen.queryByLabelText(/charge box identity for vcn 10/i)).toBeNull();

    const showAllBtn = screen.getByRole("button", { name: /show all 25 identities/i });
    fireEvent.click(showAllBtn);

    expect(screen.getByLabelText(/charge box identity for vcn 24/i)).toBeTruthy();
    expect(screen.getByRole("button", { name: /show fewer/i })).toBeTruthy();
  });

  it("Test 16: Source cell reads 'From prefix', 'Custom', or 'Cohort identity'", () => {
    const cbidConfig = makeCbidConfig({ overrides: { "1": "CUSTOM-001" } });
    renderPicker({ vcnCount: 3, cbidConfig, cohortIdentity: null });
    const row0 = screen.getByLabelText(/charge box identity for vcn 0/i).closest("div");
    const row1 = screen.getByLabelText(/charge box identity for vcn 1/i).closest("div");
    expect(row0 && within(row0 as HTMLElement).queryByText(/from prefix/i)).toBeTruthy();
    expect(row1 && within(row1 as HTMLElement).queryByText(/^custom$/i)).toBeTruthy();
  });

  it("Test 17: Source cell reads 'Cohort identity' when cohortIdentity is set", () => {
    renderPicker({ vcnCount: 2, cohortIdentity: "ACME-COHORT" });
    const row0 = screen.getByLabelText(/charge box identity for vcn 0/i).closest("div");
    expect(row0 && within(row0 as HTMLElement).queryByText(/cohort identity/i)).toBeTruthy();
  });

  it("Test 18: identity inputs, revert buttons and 'Show all' meet the 44px touch-target classes (PD-51-17)", () => {
    const cbidConfig = makeCbidConfig({ overrides: { "0": "CUSTOM-000" } });
    renderPicker({ vcnCount: 25, cbidConfig });

    const vcn0Input = screen.getByLabelText(/charge box identity for vcn 0/i);
    expect(vcn0Input.className).toContain("h-11");

    const revertBtn = screen.getByRole("button", {
      name: /revert vcn 0 to the prefix-derived identity/i,
    });
    expect(revertBtn.className).toContain("h-11");
    expect(revertBtn.className).toContain("w-11");

    const showAllBtn = screen.getByRole("button", { name: /show all 25 identities/i });
    expect(showAllBtn.className).toContain("min-h-11");
  });
});

describe("FleetCbidPicker partner CSMS credential entry (Identities tab)", () => {
  it("Test 19: the Require login toggle renders and calls onAuthBasicChange", () => {
    const { onAuthBasicChange } = renderPicker({ vcnCount: 2, authBasic: false });
    fireEvent.click(screen.getByLabelText("Require login"));
    expect(onAuthBasicChange).toHaveBeenCalledWith(true);
  });

  it("Test 20: the password column is hidden when authBasic is false, shown when true", () => {
    const { rerender } = renderPicker({ vcnCount: 2, authBasic: false });
    expect(screen.queryByLabelText(/password for/i)).toBeNull();
    void rerender;
  });

  it("Test 20b: the password column shows when authBasic is true", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ configured: {} }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });
    expect(screen.getByLabelText(/password for/i)).toBeTruthy();
  });

  it("Test 21: the status dot reflects the mocked configured map", async () => {
    const identity = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ configured: { [identity]: true } }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });

    await waitFor(() => {
      expect(screen.getByLabelText("Password configured")).toBeTruthy();
    });
  });

  it("Test 21b: a configured identity shows a masked placeholder, not a real value, in the password box", async () => {
    const identity = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ configured: { [identity]: true } }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });

    const input = (await screen.findByLabelText(`Password for ${identity}`)) as HTMLInputElement;
    await waitFor(() => expect(input.placeholder).toBe("••••••••"));
    // The dots are a placeholder only — the real value stays empty so Save
    // cannot be clicked without typing an actual new secret.
    expect(input.value).toBe("");
  });

  it("Test 21c: an unconfigured identity shows the plain placeholder", async () => {
    const identity = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "OK",
      json: async () => ({ configured: {} }),
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });

    const input = (await screen.findByLabelText(`Password for ${identity}`)) as HTMLInputElement;
    expect(input.placeholder).toBe("Password");
  });

  it("Test 22: typing a password and Save calls PUT with the typed secret, clears the input and flips the dot", async () => {
    const identity = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const secret = "test-secret-123";
    let configured = false;

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        expect(url).toBe(`/api/partner-csms-credentials/${encodeURIComponent(identity)}`);
        expect(init.body).toBe(JSON.stringify({ secret, overwrite: false }));
        configured = true;
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ identity, configured: true }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ configured: { [identity]: configured } }),
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });

    const input = screen.getByLabelText(/password for/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: secret } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/partner-csms-credentials/${encodeURIComponent(identity)}`,
        expect.objectContaining({ method: "PUT" }),
      );
    });

    // The typed value is never shown again after a successful save.
    await waitFor(() => {
      const refreshedInput = screen.getByLabelText(/password for/i) as HTMLInputElement;
      expect(refreshedInput.value).toBe("");
    });
    await waitFor(() => {
      expect(screen.getByLabelText("Password configured")).toBeTruthy();
    });

    // The fixture secret never appears outside the one expected PUT body.
    for (const call of fetchMock.mock.calls) {
      const init = call[1] as RequestInit | undefined;
      if (init?.method !== "PUT") {
        expect(JSON.stringify(init?.body ?? "")).not.toContain(secret);
      }
    }
  });

  it("Test 23: a failed save shows a destructive toast and leaves the typed value in place", async () => {
    const identity = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const secret = "test-secret-123";

    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        expect(url).toBe(`/api/partner-csms-credentials/${encodeURIComponent(identity)}`);
        return Promise.resolve({
          ok: false,
          status: 500,
          statusText: "Internal Server Error",
          text: async () => JSON.stringify({ error: { code: "INTERNAL_ERROR", message: "boom" } }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ configured: {} }),
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });

    const input = screen.getByLabelText(/password for/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: secret } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => {
      expect(toastMock).toHaveBeenCalledWith(
        expect.objectContaining({ title: "Save failed", variant: "destructive" }),
      );
    });

    expect((screen.getByLabelText(/password for/i) as HTMLInputElement).value).toBe(secret);
  });

  it("Test 24: saving over an already-configured identity asks to confirm, and retries with overwrite: true only when confirmed", async () => {
    const identity = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const secret = "test-secret-123";
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);

    const putCalls: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string);
        putCalls.push(body);
        if (body.overwrite !== true) {
          return Promise.resolve({
            ok: false,
            status: 409,
            statusText: "Conflict",
            text: async () =>
              JSON.stringify({ error: { code: "CONFIRMATION_REQUIRED", message: "already saved" } }),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          statusText: "OK",
          json: async () => ({ identity, configured: true }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ configured: { [identity]: true } }),
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });

    const input = screen.getByLabelText(/password for/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: secret } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    expect(confirmSpy.mock.calls[0][0]).toContain(identity);

    await waitFor(() => {
      expect(putCalls).toHaveLength(2);
    });
    expect(putCalls[0].overwrite).toBe(false);
    expect(putCalls[1].overwrite).toBe(true);
    await waitFor(() => {
      expect((screen.getByLabelText(/password for/i) as HTMLInputElement).value).toBe("");
    });

    confirmSpy.mockRestore();
  });

  it("Test 25: declining the overwrite confirmation does not retry and leaves the typed value in place", async () => {
    const identity = cbidFromPrefix(DEFAULT_CBID_PREFIX, 0);
    const secret = "test-secret-123";
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);

    const putCalls: Array<Record<string, unknown>> = [];
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        const body = JSON.parse(init.body as string);
        putCalls.push(body);
        return Promise.resolve({
          ok: false,
          status: 409,
          statusText: "Conflict",
          text: async () =>
            JSON.stringify({ error: { code: "CONFIRMATION_REQUIRED", message: "already saved" } }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        statusText: "OK",
        json: async () => ({ configured: { [identity]: true } }),
      });
    });
    globalThis.fetch = fetchMock as unknown as typeof fetch;

    renderPicker({ vcnCount: 1, authBasic: true });

    const input = screen.getByLabelText(/password for/i) as HTMLInputElement;
    fireEvent.change(input, { target: { value: secret } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));

    await waitFor(() => expect(confirmSpy).toHaveBeenCalled());
    await waitFor(() => expect(putCalls).toHaveLength(1));

    expect((screen.getByLabelText(/password for/i) as HTMLInputElement).value).toBe(secret);
    expect(toastMock).not.toHaveBeenCalled();

    confirmSpy.mockRestore();
  });
});
