import { useCallback, useMemo } from "react";
import { useAuth } from "../lib/auth";
import { useApiData } from "../lib/useApiData";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { useStoredRange } from "../lib/useStoredRange";
import { useFleets } from "../lib/fleets";
import { compareUserIds, dominantNamespace } from "../lib/identity";
import { windowForRange } from "../lib/range";
import { formatBytes, formatDuration, formatRelativeTime } from "../lib/format";
import { COLLECT_HELP, COLLECT_LABEL } from "../lib/glossary";
import type { CollectLevel, NodeStatus, Range } from "../api/types";
import type { OrreryClient } from "../api/client";
import { RangePicker } from "../components/RangePicker";
import { RefreshControls } from "../components/RefreshControls";
import { Breadcrumb } from "../components/Breadcrumb";
import { StatCard } from "../components/StatCard";
import { StatusDot } from "../components/StatusDot";
import { UserName } from "../components/UserName";
import { Chart, type ChartSeries } from "../components/Chart";
import { DataTable, type Column } from "../components/DataTable";
import { Panel } from "../components/Panel";
import { Link, userHref } from "../lib/router";

const ENTITY_COLORS = [
  "--color-series-1", "--color-series-2", "--color-series-3", "--color-series-4",
  "--color-series-5", "--color-series-6", "--color-series-7", "--color-series-8",
];

interface EntityChartData {
  timestamps: number[];
  series: ChartSeries[];
}

function emptyTrafficMessage(
  collect: CollectLevel | undefined,
  status: NodeStatus | undefined,
  fallback: string,
): string {
  if (status === "retired") return "Node retired - no longer polled";
  if (collect === "off") return "Collection disabled for this node";
  return fallback;
}

async function fetchEntityChart(
  client: OrreryClient,
  node: string,
  kind: "inbound" | "outbound",
  range: Range,
  signal?: AbortSignal,
): Promise<EntityChartData> {
  const { from, to, step } = windowForRange(range);
  const res = await client.getSeries({ from, to, step, kind, node, agg: "entity" }, signal);
  const timestamps = Array.from({ length: Math.round((to - from) / step) }, (_, i) => from + i * step);
  const byEntityDir = new Map<string, number[]>();
  const entities: string[] = [];
  const seen = new Set<string>();
  for (const s of res.series) {
    if (!s.entity) continue;
    if (!seen.has(s.entity)) {
      seen.add(s.entity);
      entities.push(s.entity);
    }
    if (s.dir) byEntityDir.set(`${s.entity}\0${s.dir}`, s.points);
  }
  const series: ChartSeries[] = entities.map((entity, i) => {
    const up = byEntityDir.get(`${entity}\0up`) ?? [];
    const down = byEntityDir.get(`${entity}\0down`) ?? [];
    const combined = timestamps.map((_, idx) => (up[idx] ?? 0) + (down[idx] ?? 0));
    return { label: entity, colorVar: ENTITY_COLORS[i % ENTITY_COLORS.length]!, points: combined };
  });
  return { timestamps, series };
}

function EntityChartPanel({
  title,
  data,
  loading,
  error,
  dimmed,
  emptyMessage,
  onRetry,
}: {
  title: string;
  data: EntityChartData | null;
  loading: boolean;
  error: string | null;
  dimmed?: boolean;
  emptyMessage: string;
  onRetry: () => void;
}) {
  return (
    <Panel title={title} className={`transition-opacity duration-150 ${dimmed ? "opacity-70" : "opacity-100"}`}>
      {loading ? (
        <div className="skeleton h-52 w-full" />
      ) : error && !(data && data.series.length > 0) ? (
        <div role="alert" className="flex h-52 flex-col items-center justify-center gap-3 text-sm text-down">
          <span>{error}</span>
          <button
            type="button"
            onClick={onRetry}
            className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
          >
            Retry
          </button>
        </div>
      ) : data && data.series.length > 0 ? (
        <div className="flex flex-col gap-2">
          {error && (
            <div role="alert" className="flex items-center justify-between gap-2 text-xs text-down">
              <span>Showing last loaded data - refresh failed: {error}</span>
              <button
                type="button"
                onClick={onRetry}
                className="shrink-0 rounded-lg border border-down/30 px-2 py-0.5 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
              >
                Retry
              </button>
            </div>
          )}
          <Chart timestamps={data.timestamps} series={data.series} stacked height={208} />
        </div>
      ) : (
        <div className="flex h-52 items-center justify-center text-sm text-text-muted">{emptyMessage}</div>
      )}
    </Panel>
  );
}

export default function NodeDetail({ nodeKey }: { nodeKey: string }) {
  const { client } = useAuth();
  const { nodeLabel } = useFleets();
  const [range, setRange] = useStoredRange("1h");

  const detail = useApiData((signal) => client.getNode(nodeKey, range, signal), [client, nodeKey, range]);
  const inboundChart = useApiData((signal) => fetchEntityChart(client, nodeKey, "inbound", range, signal), [client, nodeKey, range]);
  const outboundChart = useApiData((signal) => fetchEntityChart(client, nodeKey, "outbound", range, signal), [client, nodeKey, range]);

  const refreshAll = useCallback(() => {
    detail.refresh();
    inboundChart.refresh();
    outboundChart.refresh();
  }, [detail.refresh, inboundChart.refresh, outboundChart.refresh]);

  useAutoRefresh(refreshAll, 30_000);

  const refreshing = detail.refreshing || inboundChart.refreshing || outboundChart.refreshing;
  const visibleDetail = detail.error && !detail.isCurrent ? null : detail.data;
  const visibleInbound = inboundChart.error && !inboundChart.isCurrent ? null : inboundChart.data;
  const visibleOutbound = outboundChart.error && !outboundChart.isCurrent ? null : outboundChart.data;
  const collect = visibleDetail?.collect;
  const status = visibleDetail?.status;

  const entityColumns = useMemo<Column<{ entity: string; up_bytes: number; down_bytes: number }>[]>(
    () => [
      { key: "entity", header: "Tag", sort: (a, b) => a.entity.localeCompare(b.entity), render: (r) => r.entity },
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
    [],
  );

  // One node means one fleet, so dominant namespace is unambiguous here.
  const userNamespace = useMemo(
    () => dominantNamespace(visibleDetail?.users.map((u) => u.email) ?? []),
    [visibleDetail],
  );

  const userColumns = useMemo<Column<{ email: string; up_bytes: number; down_bytes: number }>[]>(
    () => [
      {
        key: "email",
        header: "User",
        sort: (a, b) => compareUserIds(a.email, b.email),
        render: (r) => (
          <Link href={userHref(r.email)} className="block max-w-[10rem] truncate text-accent-hover hover:underline sm:max-w-none">
            <UserName email={r.email} mainNamespace={userNamespace} />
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
    [userNamespace],
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div className="min-w-0">
          <Breadcrumb crumbs={[{ label: "Nodes", href: "/nodes" }, { label: nodeLabel(nodeKey) }]} />
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="page-title min-w-0 break-all">{nodeLabel(nodeKey)}</h1>
            {visibleDetail && <StatusDot status={visibleDetail.status} />}
          </div>
          <p className="min-h-4 min-w-0 break-all text-xs text-text-muted">{visibleDetail?.hostname ?? ""}</p>
          <RefreshControls refreshing={refreshing} onRefresh={refreshAll} className="mt-1" />
        </div>
        <RangePicker value={range} onChange={setRange} />
      </div>

      {detail.error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-down/30 bg-down/12 px-4 py-3 text-sm text-down">
          <span>
            {detail.isCurrent
              ? `Showing last loaded data - failed to refresh node: ${detail.error}`
              : `Failed to load node: ${detail.error}`}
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
          label="Type / Region"
          loading={detail.loading}
          value={visibleDetail ? <span className="capitalize">{visibleDetail.type}</span> : undefined}
          sub={visibleDetail?.region}
        />
        <StatCard
          label="Uptime"
          loading={detail.loading}
          value={
            visibleDetail
              ? visibleDetail.status === "down" || visibleDetail.status === "off" || visibleDetail.status === "retired"
                ? "-"
                : formatDuration(visibleDetail.uptime_s)
              : undefined
          }
          sub={
            collect ? (
              <span
                className="rounded-md bg-surface-raised px-1.5 py-0.5 text-[0.6875rem] text-text-muted"
                title={COLLECT_HELP[collect]}
              >
                collect: {COLLECT_LABEL[collect]}
              </span>
            ) : undefined
          }
        />
        <StatCard
          label="Memory"
          loading={detail.loading}
          value={visibleDetail ? formatBytes(visibleDetail.alloc_bytes) : undefined}
          sub={visibleDetail ? `Sys ${formatBytes(visibleDetail.sys_bytes)}` : undefined}
        />
        <StatCard
          label="Last poll"
          loading={detail.loading}
          value={visibleDetail ? formatRelativeTime(visibleDetail.last_ok) : undefined}
          sub={
            visibleDetail?.last_err ? (
              <span className="block truncate" title={visibleDetail.last_err}>
                {visibleDetail.last_err}
              </span>
            ) : undefined
          }
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <EntityChartPanel
          title="Inbound by tag"
          data={visibleInbound}
          loading={inboundChart.loading}
          error={inboundChart.error}
          dimmed={refreshing}
          emptyMessage={emptyTrafficMessage(collect, status, "No traffic for this range")}
          onRetry={inboundChart.refresh}
        />
        <EntityChartPanel
          title="Outbound by tag"
          data={visibleOutbound}
          loading={outboundChart.loading}
          error={outboundChart.error}
          dimmed={refreshing}
          emptyMessage={emptyTrafficMessage(collect, status, "No traffic for this range")}
          onRetry={outboundChart.refresh}
        />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <Panel title="Inbound totals">
          <DataTable
            columns={entityColumns}
            rows={visibleDetail?.inbounds ?? []}
            rowKey={(r) => r.entity}
            loading={detail.loading}
            error={detail.isCurrent ? null : detail.error}
            onRetry={refreshAll}
            emptyMessage={emptyTrafficMessage(collect, status, "No inbound tags")}
            defaultSort={{ key: "down", dir: "desc" }}
          />
        </Panel>
        <Panel title="Outbound totals">
          <DataTable
            columns={entityColumns}
            rows={visibleDetail?.outbounds ?? []}
            rowKey={(r) => r.entity}
            loading={detail.loading}
            error={detail.isCurrent ? null : detail.error}
            onRetry={refreshAll}
            emptyMessage={emptyTrafficMessage(collect, status, "No outbound tags")}
            defaultSort={{ key: "down", dir: "desc" }}
          />
        </Panel>
      </div>

      <Panel title={visibleDetail?.type === "exit" ? "Per-hub attribution" : "Users"}>
        <DataTable
          columns={userColumns}
          rows={visibleDetail?.users ?? []}
          rowKey={(r) => r.email}
          loading={detail.loading}
          error={detail.isCurrent ? null : detail.error}
          onRetry={refreshAll}
          emptyMessage={emptyTrafficMessage(collect, status, "No per-user data collected")}
          defaultSort={{ key: "down", dir: "desc" }}
        />
      </Panel>

      <Panel title="System stats">
        {detail.loading ? (
          <div className="skeleton h-16 w-full" />
        ) : visibleDetail ? (
          <dl className="grid grid-cols-2 gap-4 text-sm sm:grid-cols-4">
            <div>
              <dt className="micro-label">Goroutines</dt>
              <dd className="tabular-nums text-text">{visibleDetail.num_goroutine}</dd>
            </div>
            <div>
              <dt className="micro-label">GC cycles</dt>
              <dd className="tabular-nums text-text">{visibleDetail.num_gc}</dd>
            </div>
            <div>
              <dt className="micro-label">Alloc</dt>
              <dd className="tabular-nums text-text">{formatBytes(visibleDetail.alloc_bytes)}</dd>
            </div>
            <div>
              <dt className="micro-label">Sys</dt>
              <dd className="tabular-nums text-text">{formatBytes(visibleDetail.sys_bytes)}</dd>
            </div>
          </dl>
        ) : (
          <div className="text-sm text-text-muted">Unavailable</div>
        )}
      </Panel>
    </div>
  );
}
