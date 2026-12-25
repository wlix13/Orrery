import { useCallback, useMemo } from "react";
import { useAuth } from "../lib/auth";
import { useApiData } from "../lib/useApiData";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { RANGE_KEY_USERS, useStoredRange } from "../lib/useStoredRange";
import { useStoredSeen } from "../lib/useStoredSeen";
import { useFleets } from "../lib/fleets";
import { splitUserId } from "../lib/identity";
import { ipScope } from "../lib/ip";
import { IP_SCOPE_HELP, IP_SCOPE_LABEL } from "../lib/glossary";
import { windowForRange } from "../lib/range";
import { formatBytes, formatRelativeTime } from "../lib/format";
import type { OnlineIp, Range } from "../api/types";
import type { OrreryClient } from "../api/client";
import { RangePicker } from "../components/RangePicker";
import { SeenPicker } from "../components/SeenPicker";
import { RefreshControls } from "../components/RefreshControls";
import { Breadcrumb } from "../components/Breadcrumb";
import { StatCard } from "../components/StatCard";
import { Chart, type ChartSeries } from "../components/Chart";
import { DataTable, type Column } from "../components/DataTable";
import { Panel } from "../components/Panel";
import { Link, nodeHref } from "../lib/router";

const NODE_COLORS = [
  "--color-series-1", "--color-series-2", "--color-series-3", "--color-series-4",
  "--color-series-5", "--color-series-6", "--color-series-7", "--color-series-8",
];

interface UserChartData {
  timestamps: number[];
  series: ChartSeries[];
}

// One row per hub: traffic over range, union'd with presence in seen window.
interface HubRow {
  node: string;
  up_bytes: number;
  down_bytes: number;
  last_seen: number | null;
}

async function fetchUserChart(
  client: OrreryClient,
  email: string,
  range: Range,
  signal?: AbortSignal,
): Promise<UserChartData> {
  const { from, to, step } = windowForRange(range);
  const res = await client.getSeries({ from, to, step, kind: "user", entity: email, agg: "node" }, signal);
  const timestamps = Array.from({ length: Math.round((to - from) / step) }, (_, i) => from + i * step);
  const byNodeDir = new Map<string, number[]>();
  const nodes: string[] = [];
  const seen = new Set<string>();
  for (const s of res.series) {
    if (!s.node) continue;
    if (!seen.has(s.node)) {
      seen.add(s.node);
      nodes.push(s.node);
    }
    if (s.dir) byNodeDir.set(`${s.node}\0${s.dir}`, s.points);
  }
  const series: ChartSeries[] = nodes.map((node, i) => {
    const up = byNodeDir.get(`${node}\0up`) ?? [];
    const down = byNodeDir.get(`${node}\0down`) ?? [];
    const combined = timestamps.map((_, idx) => (up[idx] ?? 0) + (down[idx] ?? 0));
    return { label: node, colorVar: NODE_COLORS[i % NODE_COLORS.length]!, points: combined };
  });
  return { timestamps, series };
}

export default function UserDetail({ email }: { email: string }) {
  const { client } = useAuth();
  const { nodeLabel } = useFleets();
  const identity = splitUserId(email);
  const [range, setRange] = useStoredRange("30d", RANGE_KEY_USERS);
  const [seen, setSeen] = useStoredSeen();

  const detail = useApiData((signal) => client.getUser(email, range, seen, signal), [client, email, range, seen]);
  const chart = useApiData((signal) => fetchUserChart(client, email, range, signal), [client, email, range]);

  const refreshAll = useCallback(() => {
    detail.refresh();
    chart.refresh();
  }, [detail.refresh, chart.refresh]);

  useAutoRefresh(refreshAll, 30_000);

  const refreshing = detail.refreshing || chart.refreshing;
  const visibleDetail = detail.error && !detail.isCurrent ? null : detail.data;
  const visibleChart = chart.error && !chart.isCurrent ? null : chart.data;

  // Relabeled here so late fleet list does not refetch chart data.
  const chartSeries = useMemo(
    () => visibleChart?.series.map((s) => ({ ...s, label: nodeLabel(s.label) })) ?? [],
    [visibleChart, nodeLabel],
  );

  const hubRows = useMemo<HubRow[]>(() => {
    const data = visibleDetail;
    if (!data) return [];

    const lastSeen = new Map(data.seen_hubs.map((h) => [h.node, h.last_seen]));
    const rows = new Map<string, HubRow>(
      data.nodes.map((n) => [n.node, { ...n, last_seen: lastSeen.get(n.node) ?? null }]),
    );

    for (const hub of data.seen_hubs) {
      if (!rows.has(hub.node)) {
        rows.set(hub.node, { node: hub.node, up_bytes: 0, down_bytes: 0, last_seen: hub.last_seen });
      }
    }

    return [...rows.values()];
  }, [visibleDetail]);

  // One row per (hub, IP), so same address on two hubs counts once here.
  const distinctIPs = useMemo(
    () => new Set(visibleDetail?.ips.map((r) => r.ip) ?? []).size,
    [visibleDetail],
  );

  const hubColumns = useMemo<Column<HubRow>[]>(
    () => [
      {
        key: "node",
        header: "Hub",
        sort: (a, b) => a.node.localeCompare(b.node),
        render: (r) => (
          <div className="flex items-center gap-2">
            <span
              className={`inline-block h-2 w-2 shrink-0 rounded-full ${r.last_seen === null ? "bg-border-strong" : "bg-up"}`}
              aria-hidden="true"
            />
            <Link href={nodeHref(r.node)} className="text-accent-hover hover:underline">
              {nodeLabel(r.node)}
            </Link>
          </div>
        ),
      },
      {
        key: "last_seen",
        header: <span title={`Traffic or online presence within the last ${seen}`}>Last seen</span>,
        align: "right",
        sort: (a, b) => (a.last_seen ?? -1) - (b.last_seen ?? -1),
        render: (r) =>
          r.last_seen === null ? (
            <span className="text-text-faint" title={`Nothing in the last ${seen}`}>
              -
            </span>
          ) : (
            <span className="text-text-muted">{formatRelativeTime(r.last_seen)}</span>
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
    [nodeLabel, seen],
  );

  const ipColumns = useMemo<Column<OnlineIp>[]>(
    () => [
      {
        key: "node",
        header: "Hub",
        sort: (a, b) => nodeLabel(a.node).localeCompare(nodeLabel(b.node)),
        render: (r) => (
          <Link href={nodeHref(r.node)} className="text-accent-hover hover:underline">
            {nodeLabel(r.node)}
          </Link>
        ),
      },
      {
        key: "ip",
        header: "IP",
        sort: (a, b) => a.ip.localeCompare(b.ip),
        render: (r) => {
          const scope = ipScope(r.ip);
          return (
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="max-w-[12rem] truncate tabular-nums sm:max-w-none" title={r.ip}>
                {r.ip}
              </span>
              {scope !== null && (
                <span
                  className="shrink-0 rounded-md bg-surface-raised px-1.5 py-0.5 font-mono text-[0.6875rem] text-text-faint"
                  title={IP_SCOPE_HELP[scope]}
                >
                  {IP_SCOPE_LABEL[scope]}
                </span>
              )}
            </span>
          );
        },
      },
      {
        key: "last_seen",
        // Xray stamps this when connection opens and never refreshes it.
        header: <span title="When the most recent connection from this IP opened">Connected</span>,
        align: "right",
        sort: (a, b) => a.last_seen - b.last_seen,
        render: (r) => formatRelativeTime(r.last_seen),
      },
    ],
    [nodeLabel],
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <Breadcrumb crumbs={[{ label: "Users", href: "/users" }, { label: email }]} />
          {/* Namespace stays separate so long identities wrap at "@". */}
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <h1 className="page-title break-all font-mono text-xl sm:text-2xl">{identity.local}</h1>
            {identity.namespace !== null && (
              <span className="rounded-md bg-surface-raised px-1.5 py-0.5 font-mono text-[0.6875rem] text-text-faint">
                @{identity.namespace}
              </span>
            )}
            {visibleDetail && (
              <span
                className={`rounded-md px-2 py-0.5 text-[0.6875rem] font-medium ${
                  visibleDetail.online_now ? "bg-up/12 text-up" : "bg-surface-raised text-text-faint"
                }`}
              >
                {visibleDetail.online_now ? "Online" : "Offline"}
              </span>
            )}
          </div>
          <RefreshControls refreshing={refreshing} onRefresh={refreshAll} className="mt-1" />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <SeenPicker value={seen} onChange={setSeen} />
          <RangePicker value={range} onChange={setRange} />
        </div>
      </div>

      {detail.error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-down/30 bg-down/12 px-4 py-3 text-sm text-down">
          <span>
            {detail.isCurrent
              ? `Showing last loaded data - failed to refresh user: ${detail.error}`
              : `Failed to load user: ${detail.error}`}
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
          label="Uplink"
          loading={detail.loading}
          value={visibleDetail ? formatBytes(visibleDetail.up_bytes) : undefined}
          sub={`Over ${range}`}
        />
        <StatCard
          label="Downlink"
          loading={detail.loading}
          value={visibleDetail ? formatBytes(visibleDetail.down_bytes) : undefined}
          sub={`Over ${range}`}
        />
        <StatCard
          label={`Hubs (${seen})`}
          loading={detail.loading}
          value={visibleDetail ? visibleDetail.seen_hubs.length : undefined}
          sub="Recent traffic or online"
        />
        <StatCard
          label="Active IPs"
          loading={detail.loading}
          value={visibleDetail ? distinctIPs : undefined}
          sub={visibleDetail && visibleDetail.ips.length > distinctIPs ? `${visibleDetail.ips.length} hub sessions` : undefined}
        />
      </div>

      <Panel
        title="Traffic by hub"
        className={`transition-opacity duration-150 ${refreshing ? "opacity-70" : "opacity-100"}`}
      >
        {chart.loading ? (
          <div className="skeleton h-52 w-full" />
        ) : chart.error && !(visibleChart && chartSeries.length > 0) ? (
          <div role="alert" className="flex h-52 flex-col items-center justify-center gap-3 text-sm text-down">
            <span>{chart.error}</span>
            <button
              type="button"
              onClick={chart.refresh}
              className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
            >
              Retry
            </button>
          </div>
        ) : visibleChart && chartSeries.length > 0 ? (
          <div className="flex flex-col gap-2">
            {chart.error && chart.isCurrent && (
              <div role="alert" className="flex items-center justify-between gap-2 text-xs text-down">
                <span>Showing last loaded data - refresh failed: {chart.error}</span>
                <button
                  type="button"
                  onClick={chart.refresh}
                  className="shrink-0 rounded-lg border border-down/30 px-2 py-0.5 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
                >
                  Retry
                </button>
              </div>
            )}
            <Chart timestamps={visibleChart.timestamps} series={chartSeries} stacked height={208} />
          </div>
        ) : (
          <div className="flex h-52 items-center justify-center text-sm text-text-muted">No traffic for this range</div>
        )}
      </Panel>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel
          title="Hubs"
          action={
            <span className="whitespace-nowrap text-xs text-text-faint">
              seen {seen} - traffic {range}
            </span>
          }
        >
          <DataTable
            columns={hubColumns}
            rows={hubRows}
            rowKey={(r) => r.node}
            loading={detail.loading}
            error={detail.isCurrent ? null : detail.error}
            onRetry={refreshAll}
            emptyMessage="No hub activity in this range"
            defaultSort={{ key: "down", dir: "desc" }}
          />
        </Panel>
        <Panel
          title="Online IPs"
          action={
            <span
              className="whitespace-nowrap text-xs text-text-faint"
              title="Xray reports an IP only while it holds at least one open connection, so this list is not a history"
            >
              Live sessions
            </span>
          }
        >
          <DataTable
            columns={ipColumns}
            rows={visibleDetail?.ips ?? []}
            rowKey={(r) => `${r.node}|${r.ip}`}
            loading={detail.loading}
            error={detail.isCurrent ? null : detail.error}
            onRetry={refreshAll}
            emptyMessage="No open connections right now"
            defaultSort={{ key: "node", dir: "asc" }}
          />
        </Panel>
      </div>
    </div>
  );
}
