import { useCallback, useMemo } from "react";
import { useAuth } from "../lib/auth";
import { useApiData } from "../lib/useApiData";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { useStoredRange } from "../lib/useStoredRange";
import { useFleets } from "../lib/fleets";
import { dominantNamespace } from "../lib/identity";
import { windowForRange } from "../lib/range";
import { formatBytes, formatCount } from "../lib/format";
import { RangePicker } from "../components/RangePicker";
import { RefreshControls } from "../components/RefreshControls";
import { StatCard } from "../components/StatCard";
import { UserName } from "../components/UserName";
import { Chart, type ChartSeries } from "../components/Chart";
import { DataTable, type Column } from "../components/DataTable";
import { Panel } from "../components/Panel";
import { Link, nodeHref, nodesHref, userHref } from "../lib/router";

const FLEET_SERIES_COLORS = ["--color-series-1", "--color-series-2", "--color-series-3", "--color-series-4"];

interface TrafficChart {
  timestamps: number[];
  series: ChartSeries[];
}

function ArrowUpIcon() {
  return (
    <svg
      className="h-3 w-3 shrink-0 text-text-faint"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 9.5V2.5M3.25 5.25 6 2.5l2.75 2.75" />
    </svg>
  );
}

function ArrowDownIcon() {
  return (
    <svg
      className="h-3 w-3 shrink-0 text-text-faint"
      viewBox="0 0 12 12"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M6 2.5v7M3.25 6.75 6 9.5l2.75-2.75" />
    </svg>
  );
}

function nodesBreakdown(n: { stale: number; down: number; off: number; retired: number }): string {
  const parts: string[] = [];
  if (n.stale > 0) parts.push(`${n.stale} stale`);
  if (n.down > 0) parts.push(`${n.down} down`);
  if (n.off > 0) parts.push(`${n.off} off`);
  if (n.retired > 0) parts.push(`${n.retired} retired`);
  return parts.length > 0 ? parts.join(" - ") : "All reporting";
}

export default function Overview() {
  const { client } = useAuth();
  const { nodeLabel, soleFleet } = useFleets();
  const [range, setRange] = useStoredRange("1h");

  const overview = useApiData((signal) => client.getOverview(range, signal), [client, range]);

  // Sorted so each series keeps its color across refreshes.
  const fleetNames = useMemo(
    () => (overview.data?.fleets.map((f) => f.fleet) ?? []).sort(),
    [overview.data],
  );
  const fleetKey = fleetNames.join(",");
  const perFleet = fleetNames.length > 1;

  const traffic = useApiData(async (signal): Promise<TrafficChart> => {
    if (fleetNames.length === 0) return { timestamps: [], series: [] };
    const { from, to, step } = windowForRange(range);
    const timestamps = Array.from({ length: Math.round((to - from) / step) }, (_, i) => from + i * step);

    // One fleet stacks into a single band, so split by direction instead.
    if (!perFleet) {
      const res = await client.getSeries({ from, to, step, kind: "inbound", type: "hub", agg: "total" }, signal);
      const up = res.series.find((s) => s.dir === "up")?.points ?? [];
      const down = res.series.find((s) => s.dir === "down")?.points ?? [];
      return {
        timestamps,
        series: [
          { label: "Uplink", colorVar: "--color-uplink", points: timestamps.map((_, i) => up[i] ?? 0) },
          { label: "Downlink", colorVar: "--color-downlink", points: timestamps.map((_, i) => down[i] ?? 0) },
        ],
      };
    }

    const results = await Promise.all(
      fleetNames.map((fleet) =>
        client.getSeries({ from, to, step, kind: "inbound", type: "hub", fleet, agg: "total" }, signal),
      ),
    );
    const series: ChartSeries[] = results.map((res, i) => {
      const up = res.series.find((s) => s.dir === "up")?.points ?? [];
      const down = res.series.find((s) => s.dir === "down")?.points ?? [];
      const total = timestamps.map((_, idx) => (up[idx] ?? 0) + (down[idx] ?? 0));
      return { label: fleetNames[i]!, colorVar: FLEET_SERIES_COLORS[i % FLEET_SERIES_COLORS.length]!, points: total };
    });
    return { timestamps, series };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, range, fleetKey]);

  const online = useApiData(async (signal) => {
    const { from, to, step } = windowForRange(range);
    const res = await client.getSeries({ from, to, step, kind: "online", type: "hub", agg: "total" }, signal);
    const timestamps = Array.from({ length: Math.round((to - from) / step) }, (_, i) => from + i * step);
    const points = res.series[0]?.points ?? [];
    const series: ChartSeries[] = [{ label: "Online users", colorVar: "--color-series-5", points, fill: true }];
    return { timestamps, series, points, peak: points.reduce((max, v) => Math.max(max, v ?? 0), 0) };
  }, [client, range]);

  const refreshAll = useCallback(() => {
    overview.refresh();
    traffic.refresh();
    online.refresh();
  }, [overview.refresh, traffic.refresh, online.refresh]);

  useAutoRefresh(refreshAll, 30_000);

  const refreshing = overview.refreshing || traffic.refreshing || online.refreshing;
  const visibleOverview = overview.error && !overview.isCurrent ? null : overview.data;
  const visibleTraffic = traffic.error && !traffic.isCurrent ? null : traffic.data;
  const visibleOnline = online.error && !online.isCurrent ? null : online.data;
  const trafficLoading =
    overview.loading ||
    traffic.loading ||
    (!overview.data && !overview.error) ||
    (fleetKey !== "" && traffic.refreshing && (visibleTraffic?.series.length ?? 0) === 0);

  const topUserNamespace = useMemo(
    () => (soleFleet === null ? null : dominantNamespace(visibleOverview?.top_users.map((u) => u.email) ?? [])),
    [visibleOverview, soleFleet],
  );

  const topUserColumns = useMemo<Column<{ email: string; up_bytes: number; down_bytes: number }>[]>(
    () => [
      {
        key: "email",
        header: "User",
        render: (r) => (
          <Link href={userHref(r.email)} className="block max-w-[10rem] truncate text-accent-hover hover:underline sm:max-w-none">
            <UserName email={r.email} mainNamespace={topUserNamespace} />
          </Link>
        ),
      },
      {
        key: "up",
        header: "Uplink",
        align: "right",
        numeric: true,
        sort: (a, b) => a.up_bytes - b.up_bytes,
        render: (r) => <span className="text-text-muted">{formatBytes(r.up_bytes)}</span>,
      },
      {
        key: "down",
        header: "Downlink",
        align: "right",
        numeric: true,
        sort: (a, b) => a.down_bytes - b.down_bytes,
        render: (r) => <span className="text-text">{formatBytes(r.down_bytes)}</span>,
      },
    ],
    [topUserNamespace],
  );

  const topNodeColumns = useMemo<Column<{ node: string; up_bytes: number; down_bytes: number }>[]>(
    () => [
      {
        key: "node",
        header: "Node",
        render: (r) => (
          <Link href={nodeHref(r.node)} className="text-accent-hover hover:underline">
            {nodeLabel(r.node)}
          </Link>
        ),
      },
      {
        key: "up",
        header: "Uplink",
        align: "right",
        numeric: true,
        sort: (a, b) => a.up_bytes - b.up_bytes,
        render: (r) => <span className="text-text-muted">{formatBytes(r.up_bytes)}</span>,
      },
      {
        key: "down",
        header: "Downlink",
        align: "right",
        numeric: true,
        sort: (a, b) => a.down_bytes - b.down_bytes,
        render: (r) => <span className="text-text">{formatBytes(r.down_bytes)}</span>,
      },
    ],
    [nodeLabel],
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Overview</h1>
          <RefreshControls
            updatedAt={visibleOverview?.generated_at}
            refreshing={refreshing}
            onRefresh={refreshAll}
            className="mt-1"
          />
        </div>
        <RangePicker value={range} onChange={setRange} />
      </div>

      {overview.error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-down/30 bg-down/12 px-4 py-3 text-sm text-down">
          <span>
            {overview.isCurrent
              ? `Showing last loaded data - failed to refresh overview: ${overview.error}`
              : `Failed to load overview: ${overview.error}`}
          </span>
          <button
            type="button"
            onClick={refreshAll}
            className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
          >
            Retry
          </button>
        </div>
      )}

      <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
        <StatCard
          label="Nodes"
          loading={overview.loading}
          value={visibleOverview ? `${visibleOverview.nodes.up}/${visibleOverview.nodes.total}` : undefined}
          sub={visibleOverview ? nodesBreakdown(visibleOverview.nodes) : undefined}
        />
        <StatCard
          label="Online users"
          loading={overview.loading}
          value={visibleOverview ? formatCount(visibleOverview.online_users) : undefined}
          sub="Active on hubs"
        />
        <StatCard
          label="Uplink"
          loading={overview.loading}
          value={visibleOverview ? formatBytes(visibleOverview.totals.up_bytes) : undefined}
          sub={`Over ${range}`}
        />
        <StatCard
          label="Downlink"
          loading={overview.loading}
          value={visibleOverview ? formatBytes(visibleOverview.totals.down_bytes) : undefined}
          sub={`Over ${range}`}
        />
      </div>

      {visibleOverview && visibleOverview.fleets.length > 1 && (
        <div
          className={`grid grid-cols-1 gap-3 sm:grid-cols-2 ${
            visibleOverview.fleets.length >= 3 ? "lg:grid-cols-3" : ""
          }`}
        >
          {visibleOverview.fleets.map((f) => (
            <Link
              key={f.fleet}
              href={nodesHref({ fleet: f.fleet })}
              className="flex h-16 min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-surface px-4 transition-colors hover:border-border-strong hover:bg-surface-raised"
            >
              <div className="min-w-0">
                <div className="truncate text-sm font-medium text-text">{f.fleet}</div>
                <div className="text-xs text-text-muted">
                  {f.nodes_up}/{f.nodes_total} nodes up
                </div>
              </div>
              <div className="shrink-0 text-right text-xs tabular-nums">
                <div className="inline-flex items-center justify-end gap-1 text-text-muted">
                  <ArrowUpIcon />
                  <span className="sr-only">Up </span>
                  <span>{formatBytes(f.up_bytes)}</span>
                </div>
                <br />
                <div className="inline-flex items-center justify-end gap-1 text-text">
                  <ArrowDownIcon />
                  <span className="sr-only">Down </span>
                  <span>{formatBytes(f.down_bytes)}</span>
                </div>
              </div>
            </Link>
          ))}
        </div>
      )}

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-3">
        <Panel
          title={perFleet ? "Hub inbound traffic by fleet" : "Hub inbound traffic"}
          className={`transition-opacity duration-150 lg:col-span-2 ${refreshing ? "opacity-70" : "opacity-100"}`}
        >
          {trafficLoading ? (
            <div className="skeleton h-[280px] w-full" />
          ) : traffic.error && !(visibleTraffic && visibleTraffic.series.length > 0) ? (
            <div role="alert" className="flex h-[280px] flex-col items-center justify-center gap-3 text-sm text-down">
              <span>{traffic.error}</span>
              <button
                type="button"
                onClick={traffic.refresh}
                className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
              >
                Retry
              </button>
            </div>
          ) : overview.error && !visibleOverview ? (
            <div className="flex h-[280px] items-center justify-center text-sm text-text-muted">Unavailable</div>
          ) : visibleTraffic && visibleTraffic.series.length > 0 ? (
            <div className="flex flex-col gap-2">
              {traffic.error && traffic.isCurrent && (
                <div role="alert" className="flex items-center justify-between gap-2 text-xs text-down">
                  <span>Showing last loaded data - refresh failed: {traffic.error}</span>
                  <button
                    type="button"
                    onClick={traffic.refresh}
                    className="shrink-0 rounded-lg border border-down/30 px-2 py-0.5 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
                  >
                    Retry
                  </button>
                </div>
              )}
              <Chart timestamps={visibleTraffic.timestamps} series={visibleTraffic.series} stacked height={280} />
            </div>
          ) : (
            <div className="flex h-[280px] items-center justify-center text-sm text-text-muted">No traffic data</div>
          )}
        </Panel>

        <Panel
          title="Online users over time"
          action={
            visibleOnline && visibleOnline.points.length > 0 ? (
              <span className="text-xs tabular-nums text-text-faint">peak {formatCount(visibleOnline.peak)}</span>
            ) : undefined
          }
          className={`transition-opacity duration-150 ${refreshing ? "opacity-70" : "opacity-100"}`}
        >
          <div className="flex min-h-[280px] flex-col justify-end">
            {online.loading ? (
              <div className="skeleton h-[280px] w-full" />
            ) : online.error && !(visibleOnline && visibleOnline.points.length > 0) ? (
              <div role="alert" className="flex min-h-[280px] flex-col items-center justify-center gap-3 text-sm text-down">
                <span>{online.error}</span>
                <button
                  type="button"
                  onClick={online.refresh}
                  className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
                >
                  Retry
                </button>
              </div>
            ) : visibleOnline && visibleOnline.points.length > 0 ? (
              <div className="flex flex-col justify-end gap-2">
                {online.error && online.isCurrent && (
                  <div role="alert" className="flex items-center justify-between gap-2 text-xs text-down">
                    <span>Showing last loaded data - refresh failed: {online.error}</span>
                    <button
                      type="button"
                      onClick={online.refresh}
                      className="shrink-0 rounded-lg border border-down/30 px-2 py-0.5 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
                    >
                      Retry
                    </button>
                  </div>
                )}
                <Chart
                  timestamps={visibleOnline.timestamps}
                  series={visibleOnline.series}
                  height={online.error && online.isCurrent ? 250 : 280}
                  valueFormatter={formatCount}
                  summary="peak"
                  showLegend={false}
                  integerAxis
                />
              </div>
            ) : (
              <div className="flex min-h-[280px] items-center justify-center text-xs text-text-muted">No data</div>
            )}
          </div>
        </Panel>
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Top users">
          <DataTable
            columns={topUserColumns}
            rows={visibleOverview?.top_users ?? []}
            rowKey={(r) => r.email}
            loading={overview.loading}
            error={overview.isCurrent ? null : overview.error}
            onRetry={refreshAll}
            emptyMessage="No user traffic in this range"
            defaultSort={{ key: "down", dir: "desc" }}
          />
        </Panel>
        <Panel title="Top nodes">
          <DataTable
            columns={topNodeColumns}
            rows={visibleOverview?.top_nodes ?? []}
            rowKey={(r) => r.node}
            loading={overview.loading}
            error={overview.isCurrent ? null : overview.error}
            onRetry={refreshAll}
            emptyMessage="No node traffic in this range"
            defaultSort={{ key: "down", dir: "desc" }}
          />
        </Panel>
      </div>
    </div>
  );
}
