// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

import { describe, it, expect } from "vitest";
import { stripUrlCredentials, isEc2CsmsUrl } from "./urlSanitize.js";

describe("stripUrlCredentials", () => {
  it("strips username and password from wss://u:p@host:8092/path", () => {
    const result = stripUrlCredentials("wss://u:p@host:8092/path");
    expect(result).toBe("wss://host:8092/path");
    expect(result).not.toContain("@");
  });

  it("strips a username-only credential (no password)", () => {
    const result = stripUrlCredentials("wss://user@host:8092/path");
    expect(result).toBe("wss://host:8092/path");
    expect(result).not.toContain("@");
  });

  it("preserves protocol, host, port and pathname when there is no userinfo", () => {
    const input = "ws://localhost:8092/CBID001";
    const result = stripUrlCredentials(input);
    expect(result).not.toBeNull();
    const parsed = new URL(result as string);
    const inputParsed = new URL(input);
    expect(parsed.protocol).toBe(inputParsed.protocol);
    expect(parsed.host).toBe(inputParsed.host);
    expect(parsed.port).toBe(inputParsed.port);
    expect(parsed.pathname).toBe(inputParsed.pathname);
    expect(parsed.search).toBe(inputParsed.search);
  });

  it("preserves the query string", () => {
    const result = stripUrlCredentials("wss://host:8092/path?x=1");
    expect(result).toBe("wss://host:8092/path?x=1");
  });

  it("returns null for a string that is not a parseable URL", () => {
    expect(stripUrlCredentials("not a url")).toBeNull();
  });

  it("returns null for an empty string", () => {
    expect(stripUrlCredentials("")).toBeNull();
  });

  it("never leaves a residual @ for any credentialed input", () => {
    const inputs = ["wss://u:p@host:8092/path", "wss://user@host:8092/path"];
    for (const input of inputs) {
      const result = stripUrlCredentials(input);
      expect(result).not.toBeNull();
      expect(result as string).not.toContain("@");
    }
  });
});

describe("isEc2CsmsUrl", () => {
  it("is true for a raw IPv4 host (how every EC2 host is referenced in this project)", () => {
    expect(isEc2CsmsUrl("ws://10.0.0.5:8092/CBID001")).toBe(true);
  });

  it("is false for a third-party CSMS on a DNS name", () => {
    expect(isEc2CsmsUrl("wss://ocpp.example-other-csms.test/g7lnuo/CBID001")).toBe(false);
  });

  it("is false for localhost / loopback (mock CSMS, local dev)", () => {
    expect(isEc2CsmsUrl("ws://localhost:9000")).toBe(false);
    expect(isEc2CsmsUrl("ws://127.0.0.1:9000")).toBe(false);
  });

  it("is false for an unparseable URL", () => {
    expect(isEc2CsmsUrl("not a url")).toBe(false);
  });
});
