/**
 * Type shim for `adapters/stub/index.js`.
 *
 * Keep this in sync with the JS module — it is the type system's ONLY view of
 * it. The previous version declared 3 of the 10 public methods and gave
 * `createAdapter` one parameter instead of two, which is exactly what let the
 * F014 call-site bug compile clean for months.
 *
 * Note what is deliberately absent: `cleanup`, `configure`, `handleAction`,
 * `shouldDeferStop`, and `setOnCommandRegistered`. StubAdapter genuinely does
 * not implement them, which is why callers duck-type before calling
 * (`server/bridge.ts`, `tools/vcn-bench.js`). Do not add them here unless the JS
 * grows them.
 */

/** Shape the adapter needs from a VCN. Structural, to avoid importing the JS VCN class. */
export interface StubVcnLike {
  id: string;
  config: { idTag?: string; [key: string]: unknown };
  currentTransactionId?: string | number | null;
}

export interface StubAdapterOptions {
  /** Simulated per-message round-trip delay in ms. Defaults to 5. */
  latencyMs?: number;
}

export class StubAdapter {
  constructor(options?: StubAdapterOptions);

  name: string;
  telemetryWriter: unknown;
  runId: string | null;
  clock: unknown;
  messageCounter: number;
  latencyMs: number;

  setTelemetryWriter(writer: unknown): void;
  setRunId(runId: string): void;
  setClock(clock: unknown): void;

  simulateLatency(): Promise<void>;
  sendMessage(messageType: string, payload: object, vcnId: string): Promise<Record<string, unknown>>;
  generateResponse(messageType: string, payload: object): Record<string, unknown>;

  sendBootNotification(vcn: StubVcnLike): Promise<Record<string, unknown>>;
  sendStartTransaction(
    vcn: StubVcnLike,
    transactionId?: string | number,
  ): Promise<Record<string, unknown>>;
  sendStopTransaction(vcn: StubVcnLike): Promise<Record<string, unknown>>;
  sendHeartbeat(vcn: StubVcnLike): Promise<Record<string, unknown>>;
  sendStatusNotification(vcn: StubVcnLike, status: string): Promise<Record<string, unknown>>;

  getStats(): { adapterName: string; messagesSent: number };
}

/**
 * `type` is the FIRST parameter — omitting it binds your options object to it
 * and silently discards the options (F014).
 */
export function createAdapter(type?: string, options?: StubAdapterOptions): StubAdapter;
