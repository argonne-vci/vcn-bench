// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * Type shim for the JavaScript mock CSMS, following the house pattern for the
 * other `.d.ts` shims that let TypeScript import JS modules. Update this if
 * the module's exports change.
 */

import type { WebSocketServer } from 'ws';

/** One observed HTTP upgrade request, recorded by the Basic-auth gate. */
export interface CapturedUpgrade {
  /** The raw request URL, e.g. `/PARTNER_CSMS-CBID-001`. */
  url: string;
  /** The charge box identity parsed out of the URL path. */
  identity: string;
  /** The raw `Authorization` header, or null when the client sent none. */
  authorization: string | null;
}

export type MockCsmsServer = WebSocketServer & {
  capturedUpgrades: CapturedUpgrade[];
};

export interface MockCsmsServerOptions {
  port?: number;
  /**
   * Charge box identity → expected secret. When supplied the server demands
   * HTTP Basic auth and refuses the upgrade with 401 otherwise. When omitted
   * the server behaves exactly as it always has (unauthenticated).
   */
  expectedCredentials?: Record<string, string> | null;
  /**
   * Path to a JSON expected-credential map — an alternative to passing the map
   * directly. Defaults to `--require-basic-auth`, then
   * `MOCK_CSMS_BASIC_AUTH_FILE`.
   */
  basicAuthFile?: string | null;
}

export function createMockCsmsServer(options?: MockCsmsServerOptions): MockCsmsServer;

/**
 * Read and validate a flat JSON map of charge box identity → expected secret.
 * Throws naming the path and the offending key — never the offending value.
 */
export function loadBasicAuthFile(filePath: string): Record<string, string>;
