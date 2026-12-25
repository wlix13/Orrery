// Single uPlot wrapper for the app; Sparkline.tsx is a preset on top of it.
//
// Canvas cannot resolve CSS vars, so colors resolve via getComputedStyle on
// build/theme change. Stacked mode plots cumulative sums with top-down bands.
// Hover readout snaps to bucket index and follows uPlot's synced cursor.

import { Fragment, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import uPlot from "uplot";
import "uplot/dist/uPlot.min.css";
import { useTheme } from "../lib/theme";
import { formatBucketLabel, formatBucketSize, formatBytes } from "../lib/format";

export interface ChartSeries {
  label: string;
  /** CSS custom property name, e.g. "--color-uplink". */
  colorVar: string;
  points: number[];
  /** Area fill under line. Ignored (implied) when stacked. */
  fill?: boolean;
}

interface ChartProps {
  timestamps: number[];
  series: ChartSeries[];
  height?: number;
  stacked?: boolean;
  valueFormatter?: (v: number) => string;
  /** Sparkline mode: no axes, no legend, no cursor. */
  compact?: boolean;
  /** Legend summary mode: "sum" for deltas, "peak" for gauges. */
  summary?: "sum" | "peak";
  showLegend?: boolean;
  /** Constrains y ticks to whole numbers. */
  integerAxis?: boolean;
  className?: string;
}

// Drag-to-zoom is off; spelled out because uPlot merges cursor shallowly.
const NO_DRAG: uPlot.Cursor.Drag = {
  x: false,
  y: false,
  setScale: false,
  dist: 0,
  uni: undefined,
  click: (_self, e) => {
    e.stopPropagation();
  },
};

const AXIS_FONT = '11px "IBM Plex Mono", ui-monospace, monospace';
const FILL_ALPHA = "1f";

/** 1/2/5 x 10^n increments when integerAxis is set. */
const INTEGER_INCRS: number[] = Array.from({ length: 7 }, (_, exp) => [1, 2, 5].map((m) => m * 10 ** exp))
  .flat()
  .sort((a, b) => a - b);

interface Hover {
  idx: number;
  left: number;
  top: number;
  flip: boolean;
}

function resolveColor(varName: string): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  return value || "#888888";
}

function withAlpha(color: string, alphaHex: string): string {
  if (/^#[0-9a-fA-F]{6}$/.test(color)) return `${color}${alphaHex}`;
  if (/^#[0-9a-fA-F]{3}$/.test(color)) {
    const r = color[1]!;
    const g = color[2]!;
    const b = color[3]!;
    return `#${r}${r}${g}${g}${b}${b}${alphaHex}`;
  }
  const pct = Math.round((parseInt(alphaHex, 16) / 255) * 1000) / 10;
  return `color-mix(in srgb, ${color} ${pct}%, transparent)`;
}

function cumulativeLayers(series: ChartSeries[], length: number): number[][] {
  const cum: number[][] = [];
  let running = new Array<number>(length).fill(0);
  for (const s of series) {
    running = running.map((v, i) => v + (s.points[i] ?? 0));
    cum.push(running.slice());
  }
  return cum;
}

function summarize(points: number[], mode: "sum" | "peak"): number {
  if (mode === "peak") {
    let peak = 0;
    for (const v of points) peak = Math.max(peak, v ?? 0);
    return peak;
  }
  let sum = 0;
  for (const v of points) sum += v ?? 0;
  return sum;
}

function axisSizeFor(values: string[] | null): number {
  const longest = (values ?? []).reduce<number>((max, v) => Math.max(max, String(v).length), 0);
  return Math.max(40, Math.min(88, longest * 7 + 16));
}

function buildAlignedData(timestamps: number[], series: ChartSeries[], stacked: boolean): uPlot.AlignedData {
  const dataSeries = stacked ? cumulativeLayers(series, timestamps.length) : series.map((s) => s.points);
  return [timestamps, ...dataSeries] as uPlot.AlignedData;
}

export function Chart({
  timestamps,
  series,
  height = 220,
  stacked = false,
  valueFormatter = formatBytes,
  compact = false,
  summary = "sum",
  showLegend = true,
  integerAxis = false,
  className,
}: ChartProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const plotRef = useRef<HTMLDivElement | null>(null);
  const plotInstanceRef = useRef<uPlot | null>(null);
  const mountedDataRef = useRef<{ timestamps: number[]; series: ChartSeries[]; stacked: boolean } | null>(null);
  const tooltipRef = useRef<HTMLDivElement | null>(null);
  const hoverRef = useRef<Hover | null>(null);
  const valueFormatterRef = useRef(valueFormatter);
  const timestampsRef = useRef(timestamps);
  const seriesRef = useRef(series);

  valueFormatterRef.current = valueFormatter;
  timestampsRef.current = timestamps;
  seriesRef.current = series;

  const { theme } = useTheme();
  const [hover, setHover] = useState<Hover | null>(null);
  const [hostWidth, setHostWidth] = useState(0);
  const [tooltipWidth, setTooltipWidth] = useState(0);

  const step = timestamps.length > 1 ? (timestamps[1] ?? 0) - (timestamps[0] ?? 0) : 0;
  const singlePoint = timestamps.length === 1;
  const structureKey = useMemo(
    () => series.map((s) => `${s.label}\0${s.colorVar}\0${s.fill ? 1 : 0}`).join("\x1e"),
    [series],
  );

  // Legend metadata derived directly without extra setState effect.
  const meta = useMemo(() => {
    if (compact || !showLegend) return [];
    return series.map((s) => {
      const value = valueFormatter(summarize(s.points, summary));
      return {
        label: s.label,
        colorVar: s.colorVar,
        summary: summary === "peak" ? `peak ${value}` : value,
      };
    });
  }, [series, summary, valueFormatter, compact, showLegend]);

  // Build uPlot instance on structural, layout, or theme changes.
  useEffect(() => {
    const host = hostRef.current;
    const el = plotRef.current;
    if (!host || !el) return;

    let plot: uPlot | null = null;
    let resizeObserver: ResizeObserver | null = null;
    let initRaf: number | null = null;
    let resizeRaf: number | null = null;
    let lastWidth = Math.floor(el.clientWidth || 0);
    let disposed = false;

    const clearHover = () => {
      if (hoverRef.current === null) return;
      hoverRef.current = null;
      setHover(null);
    };

    const dismissHover = () => {
      clearHover();
      plot?.setCursor({ left: -10, top: -10 });
    };

    const mount = () => {
      if (disposed) return;
      const borderColor = compact ? "" : resolveColor("--color-border");
      const axisColor = compact ? "" : resolveColor("--color-text-faint");
      const currentSeries = seriesRef.current;
      const currentTimestamps = timestampsRef.current;

      const bands: uPlot.Band[] = [];
      if (stacked) {
        for (let k = currentSeries.length - 1; k >= 1; k--) {
          bands.push({ series: [k + 1, k], fill: withAlpha(resolveColor(currentSeries[k]!.colorVar), FILL_ALPHA) });
        }
      }

      const seriesOpts: uPlot.Series[] = [
        { label: "time" },
        ...currentSeries.map((s, i): uPlot.Series => {
          const color = resolveColor(s.colorVar);
          const isBottomStackedLayer = stacked && i === 0;
          return {
            label: s.label,
            stroke: color,
            width: 1.5,
            fill: stacked
              ? isBottomStackedLayer
                ? withAlpha(color, FILL_ALPHA)
                : undefined
              : s.fill
                ? withAlpha(color, FILL_ALPHA)
                : undefined,
            points: { show: singlePoint },
          };
        }),
      ];

      const initialWidth = Math.floor(el.clientWidth || 300);
      lastWidth = initialWidth;
      setHostWidth(Math.floor(host.clientWidth || initialWidth));

      const opts: uPlot.Options = {
        width: initialWidth,
        height,
        padding: compact ? [2, 2, 2, 2] : [12, 8, 0, 0],
        cursor: compact
          ? { show: false }
          : { y: false, drag: NO_DRAG, sync: { key: "orrery-dashboard", scales: ["x", null] } },
        legend: { show: false },
        scales: { x: { time: true } },
        bands: stacked ? bands : undefined,
        axes: compact
          ? [{ show: false }, { show: false }]
          : [
              {
                font: AXIS_FONT,
                gap: 8,
                stroke: axisColor,
                grid: { stroke: borderColor, width: 1 },
                ticks: { stroke: borderColor, width: 1 },
              },
              {
                font: AXIS_FONT,
                gap: 8,
                stroke: axisColor,
                grid: { stroke: borderColor, width: 1 },
                ticks: { show: false },
                size: (_u, values) => axisSizeFor(values),
                incrs: integerAxis ? INTEGER_INCRS : undefined,
                values: (_u, vals) => vals.map((v) => valueFormatterRef.current(v)),
              },
            ],
        series: seriesOpts,
        hooks: compact
          ? undefined
          : {
              setCursor: [
                (u) => {
                  const idx = u.cursor.idx;
                  if (idx == null) {
                    clearHover();
                    return;
                  }

                  const xVal = u.data[0]?.[idx];
                  if (xVal == null) {
                    clearHover();
                    return;
                  }
                  const x = u.valToPos(xVal, "x");
                  const overRect = u.over.getBoundingClientRect();
                  const hostRect = host.getBoundingClientRect();
                  setHostWidth(Math.floor(hostRect.width));
                  const next: Hover = {
                    idx,
                    left: overRect.left - hostRect.left + x,
                    top: overRect.top - hostRect.top + 8,
                    flip: x > u.over.clientWidth / 2,
                  };
                  const prev = hoverRef.current;
                  if (
                    prev &&
                    prev.idx === next.idx &&
                    prev.left === next.left &&
                    prev.top === next.top &&
                    prev.flip === next.flip
                  ) {
                    return;
                  }
                  hoverRef.current = next;
                  setHover(next);
                },
              ],
            },
      };

      const data = buildAlignedData(currentTimestamps, currentSeries, stacked);
      plot = new uPlot(opts, data, el);
      plotInstanceRef.current = plot;
      mountedDataRef.current = { timestamps: currentTimestamps, series: currentSeries, stacked };

      resizeObserver = new ResizeObserver((entries) => {
        const rawWidth = entries[0]?.contentRect.width;
        if (!rawWidth || rawWidth <= 0) return;
        const nextWidth = Math.floor(rawWidth);
        if (resizeRaf !== null) {
          cancelAnimationFrame(resizeRaf);
          resizeRaf = null;
        }
        if (nextWidth === lastWidth) return;
        resizeRaf = requestAnimationFrame(() => {
          resizeRaf = null;
          if (!plot || disposed) return;
          lastWidth = nextWidth;
          plot.setSize({ width: nextWidth, height });
          setHostWidth(Math.floor(host.clientWidth || nextWidth));
          // setSize emits no setCursor, clear stale hover coords
          clearHover();
        });
      });
      resizeObserver.observe(el);
    };

    // Wait one frame if parent theme effect has not toggled html class yet.
    const domLight = document.documentElement.classList.contains("light");
    if (domLight !== (theme === "light")) {
      initRaf = requestAnimationFrame(mount);
    } else {
      mount();
    }

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismissHover();
    };

    if (!compact) {
      el.addEventListener("touchend", dismissHover, { passive: true });
      el.addEventListener("touchcancel", dismissHover, { passive: true });
      el.addEventListener("pointercancel", dismissHover, { passive: true });
      window.addEventListener("keydown", onKeyDown);
    }

    return () => {
      disposed = true;
      if (initRaf !== null) cancelAnimationFrame(initRaf);
      if (resizeRaf !== null) cancelAnimationFrame(resizeRaf);
      if (!compact) {
        el.removeEventListener("touchend", dismissHover);
        el.removeEventListener("touchcancel", dismissHover);
        el.removeEventListener("pointercancel", dismissHover);
        window.removeEventListener("keydown", onKeyDown);
      }
      resizeObserver?.disconnect();
      plot?.destroy();
      plotInstanceRef.current = null;
      mountedDataRef.current = null;
      clearHover();
    };
  }, [structureKey, stacked, height, compact, integerAxis, singlePoint, theme]);

  // Remeasure axes once the webfont is available to canvas.
  useEffect(() => {
    let cancelled = false;
    void document.fonts?.ready.then(() => {
      if (!cancelled) plotInstanceRef.current?.redraw(false, true);
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Update plot data in place without tearing down uPlot on refreshes.
  useEffect(() => {
    const plot = plotInstanceRef.current;
    if (!plot) return;
    const mounted = mountedDataRef.current;
    if (
      mounted &&
      mounted.timestamps === timestamps &&
      mounted.series === series &&
      mounted.stacked === stacked
    ) {
      return;
    }
    mountedDataRef.current = { timestamps, series, stacked };
    plot.setData(buildAlignedData(timestamps, series, stacked));
    if (hoverRef.current !== null && hoverRef.current.idx >= timestamps.length) {
      hoverRef.current = null;
      setHover(null);
    }
  }, [timestamps, series, stacked]);

  const hoveredTs = hover ? timestamps[hover.idx] : undefined;
  const tooltip =
    !compact && hover && hoveredTs !== undefined
      ? (() => {
          const idx = hover.idx;
          const rows = series.map((s) => ({
            label: s.label,
            colorVar: s.colorVar,
            value: s.points[idx] ?? 0,
          }));
          // Stacked layers paint bottom-up; list top-down to match bands.
          return { ts: hoveredTs, left: hover.left, top: hover.top, flip: hover.flip, rows: stacked ? rows.reverse() : rows };
        })()
      : null;

  useLayoutEffect(() => {
    if (!tooltip || !tooltipRef.current) return;
    const measured = tooltipRef.current.offsetWidth;
    if (measured > 0 && Math.abs(measured - tooltipWidth) > 1) {
      setTooltipWidth(measured);
    }
  }, [tooltip, tooltipWidth]);

  const tooltipTotal = tooltip ? tooltip.rows.reduce((sum, r) => sum + r.value, 0) : 0;
  const effectiveHostWidth = hostWidth || (hostRef.current?.clientWidth ?? 0);
  const estimatedTooltipWidth = tooltipWidth || Math.min(240, effectiveHostWidth);
  const tooltipLeft = tooltip
    ? Math.max(
        0,
        Math.min(
          tooltip.flip ? tooltip.left - 10 - estimatedTooltipWidth : tooltip.left + 10,
          Math.max(0, effectiveHostWidth - estimatedTooltipWidth),
        ),
      )
    : 0;

  return (
    <div className={`relative w-full ${className ?? ""}`} ref={hostRef}>
      <div
        ref={plotRef}
        className={compact ? undefined : "touch-pan-y"}
        style={{ height, width: "100%" }}
      />

      {tooltip && (
        <div
          ref={tooltipRef}
          className="pointer-events-none absolute z-20"
          style={{ left: tooltipLeft, top: tooltip.top }}
        >
          <div
            className="min-w-36 max-w-[min(15rem,calc(100vw-2.5rem))] rounded-lg border border-border-strong bg-surface-raised p-3 text-xs"
            style={{ boxShadow: "var(--shadow-floating)" }}
          >
            <div className="mb-2 flex items-baseline gap-2 whitespace-nowrap">
              <span className="font-medium text-text">{formatBucketLabel(tooltip.ts, step)}</span>
              {step > 0 && <span className="text-text-faint">{formatBucketSize(step)}</span>}
            </div>
            <div className="grid grid-cols-[auto_1fr_auto] items-center gap-x-2 gap-y-1">
              {tooltip.rows.map((r, idx) => (
                <Fragment key={`${r.label}-${idx}`}>
                  <span
                    className="h-2 w-2 shrink-0 rounded-sm"
                    style={{ backgroundColor: `var(${r.colorVar})` }}
                    aria-hidden="true"
                  />
                  <span className="truncate text-text-muted">{r.label}</span>
                  <span className="tabular-nums text-text">{valueFormatter(r.value)}</span>
                </Fragment>
              ))}
            </div>
            {tooltip.rows.length > 1 && (
              <div className="mt-2 flex items-baseline justify-between gap-4 border-t border-border pt-2">
                <span className="text-text-muted">Total</span>
                <span className="tabular-nums text-text">{valueFormatter(tooltipTotal)}</span>
              </div>
            )}
          </div>
        </div>
      )}

      {!compact && showLegend && meta.length > 0 && (
        <ul className="mt-2 flex flex-wrap gap-x-4 gap-y-2 text-xs">
          {meta.map((item, idx) => (
            <li key={`${item.label}-${idx}`} className="inline-flex min-w-0 items-center gap-2">
              <span
                className="inline-block h-2 w-2 shrink-0 rounded-sm"
                style={{ backgroundColor: `var(${item.colorVar})` }}
                aria-hidden="true"
              />
              <span className="truncate text-text-faint">{item.label}</span>
              <span className="shrink-0 tabular-nums text-text">{item.summary}</span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
