// Copyright (c) 2026 UChicago Argonne, LLC. All rights reserved.
// SPDX-License-Identifier: Apache-2.0
// See the LICENSE file in the repository root for the full license text.

/**
 * useDisaggregation - React hook managing the full load profile disaggregation workflow.
 * Wires papaparse CSV parsing, disaggregate algorithm, and conversion to ScenarioBlocks.
 */
import { useState, useEffect, useCallback } from "react";
import Papa from "papaparse";
import {
  disaggregate,
  computeFitQuality,
  disaggregationToBlocks,
  parseTimestamp,
} from "../../../lib/disaggregate.js";
import type { DisaggregationResult, AggregatePoint } from "../../../lib/disaggregate.js";
import type { ScenarioBlock } from "../../../lib/scenarioBuilder.js";

export interface UseDisaggregationProps {
  vcnCount: number;
  maxPowerKwPerVcn: number[];
}

export interface UseDisaggregationReturn {
  rawCsv: AggregatePoint[] | null;
  result: DisaggregationResult[] | null;
  fitQuality: number | null;
  error: string | null;
  isProcessing: boolean;
  handleFileUpload: (file: File) => void;
  getBlocks: () => Omit<ScenarioBlock, "id">[];
  reset: () => void;
}

// ─── Column detection helpers ─────────────────────────────────────────────────

const TIMESTAMP_COLS = ["timestamp", "time", "t"];
const KW_COLS = ["kw", "power", "load"];

function findColumn(headers: string[], candidates: string[]): string | null {
  for (const candidate of candidates) {
    const match = headers.find((h) => h.toLowerCase() === candidate);
    if (match) return match;
  }
  return null;
}

// ─── Hook ─────────────────────────────────────────────────────────────────────

export function useDisaggregation({
  vcnCount,
  maxPowerKwPerVcn,
}: UseDisaggregationProps): UseDisaggregationReturn {
  const [rawCsv, setRawCsv] = useState<AggregatePoint[] | null>(null);
  const [result, setResult] = useState<DisaggregationResult[] | null>(null);
  const [fitQuality, setFitQuality] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [isProcessing, setIsProcessing] = useState(false);

  // ── handleFileUpload ────────────────────────────────────────────────────────

  const handleFileUpload = useCallback((file: File) => {
    setError(null);
    setRawCsv(null);
    setResult(null);
    setFitQuality(null);
    setIsProcessing(true);

    Papa.parse<Record<string, unknown>>(file, {
      header: true,
      dynamicTyping: true,
      skipEmptyLines: true,
      complete: (parsed) => {
        const headers = parsed.meta.fields ?? [];

        const timestampCol = findColumn(headers, TIMESTAMP_COLS);
        const kwCol = findColumn(headers, KW_COLS);

        if (!timestampCol || !kwCol) {
          setError("CSV must have timestamp and kW columns");
          setIsProcessing(false);
          return;
        }

        let skippedCount = 0;
        const points: AggregatePoint[] = [];

        for (const row of parsed.data) {
          const rawT = row[timestampCol];
          const rawKw = row[kwCol];

          if (rawT == null || rawKw == null) {
            skippedCount++;
            continue;
          }

          const t = parseTimestamp(rawT as string | number);
          const kw = Number(rawKw);

          if (isNaN(t) || isNaN(kw)) {
            skippedCount++;
            continue;
          }

          points.push({ t, kw });
        }

        if (points.length === 0) {
          setError("No valid rows found in CSV - check timestamp and kW columns");
          setIsProcessing(false);
          return;
        }

        // Sort ascending by t
        points.sort((a, b) => a.t - b.t);

        if (skippedCount > 0) {
          console.warn(
            `[useDisaggregation] Skipped ${skippedCount} rows with NaN values`
          );
        }

        setRawCsv(points);
        setIsProcessing(false);
      },
      error: (err) => {
        setError(`CSV parse error: ${err.message}`);
        setIsProcessing(false);
      },
    });
  }, []);

  // ── runDisaggregation ───────────────────────────────────────────────────────

  const runDisaggregation = useCallback(
    (csv: AggregatePoint[]) => {
      if (csv.length === 0 || vcnCount === 0) {
        setResult(null);
        setFitQuality(null);
        return;
      }

      setIsProcessing(true);

      // Build maxPowerKwPerVcn array - fill any missing entries with Infinity
      const caps: number[] = Array.from({ length: vcnCount }, (_, i) =>
        maxPowerKwPerVcn[i] ?? Infinity
      );

      const disaggResult = disaggregate(csv, vcnCount, caps);

      // Compute generated sum per timestep
      const originalKw = csv.map((p) => p.kw);
      const generatedSumKw = csv.map((_, tIdx) =>
        disaggResult.reduce(
          (sum, vcn) => sum + (vcn.setpoints[tIdx]?.kw ?? 0),
          0
        )
      );

      const quality = computeFitQuality(originalKw, generatedSumKw);

      setResult(disaggResult);
      setFitQuality(quality);
      setIsProcessing(false);
    },
    [vcnCount, maxPowerKwPerVcn]
  );

  // ── Auto-run when rawCsv changes ────────────────────────────────────────────

  useEffect(() => {
    if (rawCsv !== null) {
      runDisaggregation(rawCsv);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rawCsv]);

  // Re-run when VCN config changes (with existing CSV)
  useEffect(() => {
    if (rawCsv !== null) {
      runDisaggregation(rawCsv);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [vcnCount, maxPowerKwPerVcn]);

  // ── getBlocks ───────────────────────────────────────────────────────────────

  const getBlocks = useCallback((): Omit<ScenarioBlock, "id">[] => {
    if (!result) return [];
    return disaggregationToBlocks(result, 0);
  }, [result]);

  // ── reset ───────────────────────────────────────────────────────────────────

  const reset = useCallback(() => {
    setRawCsv(null);
    setResult(null);
    setFitQuality(null);
    setError(null);
    setIsProcessing(false);
  }, []);

  return {
    rawCsv,
    result,
    fitQuality,
    error,
    isProcessing,
    handleFileUpload,
    getBlocks,
    reset,
  };
}
