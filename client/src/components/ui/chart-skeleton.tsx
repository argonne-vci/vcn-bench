import React from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { cn } from "@/lib/utils";

void React; // classic-JSX runtime in tests: React must be in scope for createElement

interface ChartSkeletonProps {
  /** Total height of the skeleton in px (matches the chart container height). */
  height?: number;
  /** Reserve space on the left for the Y-axis labels (matches recharts width). */
  yAxisWidth?: number;
  /** Reserve space on the left of the Y-axis (matches the chart's leftMargin). */
  leftPadding?: number;
  className?: string;
}

/**
 * Skeleton placeholder shaped like a line chart: faint grid lines, axis
 * ticks, and a couple of horizontal "trend" bars. Used while telemetry or
 * preview data is being computed/streamed.
 */
export function ChartSkeleton({
  height = 200,
  yAxisWidth = 50,
  leftPadding = 0,
  className,
}: ChartSkeletonProps) {
  return (
    <div
      className={cn("relative w-full overflow-hidden", className)}
      style={{ height }}
      role="status"
      aria-label="Loading chart"
    >
      {/* Y-axis ticks */}
      <div
        className="absolute top-0 bottom-4 flex flex-col justify-between"
        style={{ left: leftPadding, width: yAxisWidth }}
      >
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-2 w-8 self-end" />
        ))}
      </div>

      {/* Plot area */}
      <div
        className="absolute top-0 bottom-4 right-4 border-l border-b border-muted/60"
        style={{ left: leftPadding + yAxisWidth }}
      >
        {/* Faint horizontal grid lines */}
        {Array.from({ length: 4 }).map((_, i) => (
          <div
            key={i}
            className="absolute left-0 right-0 border-t border-dashed border-muted/40"
            style={{ top: `${(i + 1) * 20}%` }}
          />
        ))}

        {/* Stacked "trend" bars to suggest a line */}
        <div className="absolute inset-0 flex flex-col justify-center gap-3 px-3">
          <Skeleton className="h-1.5 w-5/6" />
          <Skeleton className="h-1.5 w-2/3" />
          <Skeleton className="h-1.5 w-3/4" />
        </div>
      </div>

      {/* X-axis ticks */}
      <div
        className="absolute bottom-0 right-4 flex justify-between"
        style={{ left: leftPadding + yAxisWidth }}
      >
        {Array.from({ length: 5 }).map((_, i) => (
          <Skeleton key={i} className="h-2 w-8" />
        ))}
      </div>
    </div>
  );
}
