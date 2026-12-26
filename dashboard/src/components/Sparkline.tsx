// Thin preset over Chart for compact inline trend lines (tables, stat cards).

import { useMemo } from "react";
import { Chart, type ChartSeries } from "./Chart";

interface SparklineProps {
  timestamps: number[];
  points: number[];
  colorVar?: string;
  height?: number;
  className?: string;
  valueFormatter?: (v: number) => string;
}

export function Sparkline({
  timestamps,
  points,
  colorVar = "--color-accent",
  height = 32,
  className,
  valueFormatter,
}: SparklineProps) {
  const series = useMemo<ChartSeries[]>(
    () => [{ label: "value", colorVar, points, fill: true }],
    [colorVar, points],
  );

  return (
    <div aria-hidden="true" className={className}>
      <Chart
        timestamps={timestamps}
        series={series}
        height={height}
        compact
        valueFormatter={valueFormatter}
      />
    </div>
  );
}
