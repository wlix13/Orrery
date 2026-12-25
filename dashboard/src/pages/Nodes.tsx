import { useCallback, useMemo } from "react";
import { useAuth } from "../lib/auth";
import { useApiData } from "../lib/useApiData";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { useFleets } from "../lib/fleets";
import { windowForRange } from "../lib/range";
import { formatBytes, formatDuration } from "../lib/format";
import { STATUS_HELP, STATUS_LABEL } from "../lib/glossary";
import type { NodeRow, NodeStatus, NodeType } from "../api/types";
import { DataTable, type Column } from "../components/DataTable";
import { StatusDot } from "../components/StatusDot";
import { Sparkline } from "../components/Sparkline";
import { RefreshControls } from "../components/RefreshControls";
import { Link, nodeHref, nodesHref, useRouter } from "../lib/router";

interface NodeWithSpark extends NodeRow {
  sparkTimestamps: number[];
  sparkPoints: number[];
  upBytes24h: number;
  downBytes24h: number;
}

const STATUS_FILTERS: Array<NodeStatus | "all"> = ["all", "up", "stale", "down", "off", "retired"];

function typeRank(type: NodeType): number {
  return type === "hub" ? 0 : 1;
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

// Inline chip tint; "up" shows dot only.
const STATUS_CHIP_CLASS: Record<NodeStatus, string> = {
  up: "",
  stale: "bg-stale/12 text-stale",
  down: "bg-down/12 text-down",
  off: "bg-surface-raised text-text-muted",
  retired: "bg-surface-raised text-text-muted",
};

function parseStatus(raw: string | null): NodeStatus | "all" {
  return STATUS_FILTERS.find((s) => s === raw) ?? "all";
}

export default function Nodes() {
  const { client } = useAuth();
  const { nodeLabel } = useFleets();
  const { navigate, search } = useRouter();
  const params = useMemo(() => new URLSearchParams(search), [search]);
  const requestedFleet = params.get("fleet") ?? "all";
  const statusFilter = parseStatus(params.get("status"));

  const nodes = useApiData((signal) => client.getNodes(signal), [client]);

  const traffic = useApiData(async (signal) => {
    const { from, to, step } = windowForRange("24h");
    const res = await client.getSeries({ from, to, step, kind: "inbound", agg: "node" }, signal);
    const timestamps = Array.from({ length: Math.round((to - from) / step) }, (_, i) => from + i * step);
    return { timestamps, series: res.series };
  }, [client]);

  const refreshAll = useCallback(() => {
    nodes.refresh();
    traffic.refresh();
  }, [nodes.refresh, traffic.refresh]);

  useAutoRefresh(refreshAll, 30_000);

  const visibleNodes = nodes.error && !nodes.isCurrent ? null : nodes.data;

  const fleets = useMemo(() => {
    const set = new Set(visibleNodes?.map((n) => n.fleet) ?? []);
    return [...set].sort();
  }, [visibleNodes]);

  // A stale ?fleet= value must not hide nodes when no such fleet filter is offered.
  const fleetFilter = fleets.length > 1 && fleets.includes(requestedFleet) ? requestedFleet : "all";
  const hasFilters = fleetFilter !== "all" || statusFilter !== "all";

  const rows = useMemo<NodeWithSpark[]>(() => {
    if (!visibleNodes) return [];
    const timestamps = traffic.data?.timestamps ?? [];
    const byNodeDir = new Map<string, number[]>();
    for (const s of traffic.data?.series ?? []) {
      if (s.node && s.dir) byNodeDir.set(`${s.node}\0${s.dir}`, s.points);
    }
    return visibleNodes
      .filter((n) => (fleetFilter === "all" ? true : n.fleet === fleetFilter))
      .filter((n) => (statusFilter === "all" ? true : n.status === statusFilter))
      .map((n) => {
        const up = byNodeDir.get(`${n.node}\0up`) ?? [];
        const down = byNodeDir.get(`${n.node}\0down`) ?? [];
        const combined = timestamps.map((_, i) => (up[i] ?? 0) + (down[i] ?? 0));
        return {
          ...n,
          sparkTimestamps: timestamps,
          sparkPoints: combined,
          upBytes24h: up.reduce((a, b) => a + b, 0),
          downBytes24h: down.reduce((a, b) => a + b, 0),
        };
      });
  }, [visibleNodes, traffic.data, fleetFilter, statusFilter]);

  const applyFilters = (fleet: string, status: NodeStatus | "all") => {
    navigate(
      nodesHref({
        fleet: fleet === "all" ? undefined : fleet,
        status: status === "all" ? undefined : status,
      }),
    );
  };

  const columns = useMemo<Column<NodeWithSpark>[]>(
    () => [
      {
        // Status renders inside this cell rather than owning a column.
        key: "node",
        header: "Node",
        sort: (a, b) => a.node.localeCompare(b.node),
        render: (r) => (
          <div className="flex items-start gap-2">
            <StatusDot status={r.status} showLabel={false} className="mt-1.5" />
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <Link href={nodeHref(r.node)} className="font-medium text-accent-hover hover:underline">
                  {nodeLabel(r.node)}
                </Link>
                {r.status !== "up" && (
                  <span
                    className={`rounded-md px-1.5 py-0.5 text-[0.6875rem] font-medium ${STATUS_CHIP_CLASS[r.status]}`}
                    title={STATUS_HELP[r.status]}
                  >
                    {STATUS_LABEL[r.status] ?? r.status}
                  </span>
                )}
              </div>
              <div className="max-w-[11rem] truncate text-xs text-text-muted sm:max-w-none">{r.hostname}</div>
            </div>
          </div>
        ),
      },
      {
        key: "type",
        header: "Type",
        // Hubs first, then exits, node key as tiebreak.
        sort: (a, b) => typeRank(a.type) - typeRank(b.type) || a.node.localeCompare(b.node),
        render: (r) => <span className="capitalize text-text-muted">{r.type}</span>,
      },
      {
        key: "region",
        header: "Region",
        className: "hidden md:table-cell",
        sort: (a, b) => a.region.localeCompare(b.region),
        render: (r) => r.region,
      },
      {
        key: "uptime",
        header: "Uptime",
        align: "right",
        numeric: true,
        className: "hidden sm:table-cell",
        sort: (a, b) => a.uptime_s - b.uptime_s,
        render: (r) => (r.status === "down" || r.status === "off" || r.status === "retired" ? "-" : formatDuration(r.uptime_s)),
      },
      {
        key: "mem",
        header: "Mem",
        align: "right",
        numeric: true,
        className: "hidden md:table-cell",
        sort: (a, b) => a.alloc_bytes - b.alloc_bytes,
        render: (r) => formatBytes(r.alloc_bytes),
      },
      {
        key: "traffic24h",
        header: "24h traffic",
        align: "right",
        numeric: true,
        sort: (a, b) => a.upBytes24h + a.downBytes24h - (b.upBytes24h + b.downBytes24h),
        render: (r) => (
          <div className="inline-flex flex-col items-end leading-tight">
            <span className="inline-flex items-center gap-1 text-text-muted">
              <ArrowUpIcon />
              <span className="sr-only">Up </span>
              <span>{formatBytes(r.upBytes24h)}</span>
            </span>
            <span className="inline-flex items-center gap-1 text-text">
              <ArrowDownIcon />
              <span className="sr-only">Down </span>
              <span>{formatBytes(r.downBytes24h)}</span>
            </span>
          </div>
        ),
      },
      {
        key: "spark",
        header: "24h trend",
        className: "hidden w-24 lg:table-cell",
        render: (r) =>
          r.sparkPoints.some((v) => v > 0) ? (
            <Sparkline timestamps={r.sparkTimestamps} points={r.sparkPoints} colorVar="--color-series-1" height={28} className="w-24" />
          ) : (
            <span className="text-xs text-text-faint">-</span>
          ),
      },
    ],
    [nodeLabel],
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Nodes</h1>
          <p className="min-h-4 text-xs text-text-muted">
            {visibleNodes ? `${rows.length} shown - traffic sparklines are 24h inbound` : ""}
          </p>
          <RefreshControls
            refreshing={nodes.refreshing || traffic.refreshing}
            onRefresh={refreshAll}
            className="mt-1"
          />
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {fleets.length > 1 && (
            <label className="flex items-center gap-2 text-xs text-text-muted">
              Fleet
              <select
                value={fleetFilter}
                onChange={(e) => applyFilters(e.target.value, statusFilter)}
                className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-base text-text focus:border-accent lg:px-2 lg:py-1 lg:text-xs [@media(pointer:coarse)]:min-h-11"
              >
                <option value="all">All</option>
                {fleets.map((f) => (
                  <option key={f} value={f}>
                    {f}
                  </option>
                ))}
              </select>
            </label>
          )}
          <label className="flex items-center gap-2 text-xs text-text-muted">
            Status
            <select
              value={statusFilter}
              onChange={(e) =>
                applyFilters(visibleNodes ? fleetFilter : requestedFleet, e.target.value as NodeStatus | "all")
              }
              className="rounded-lg border border-border bg-surface px-2.5 py-1.5 text-base text-text focus:border-accent lg:px-2 lg:py-1 lg:text-xs [@media(pointer:coarse)]:min-h-11"
            >
              {STATUS_FILTERS.map((s) => (
                <option key={s} value={s}>
                  {s === "all" ? "All" : STATUS_LABEL[s]}
                </option>
              ))}
            </select>
          </label>
        </div>
      </div>

      {nodes.error && nodes.isCurrent && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-down/30 bg-down/12 px-4 py-3 text-sm text-down">
          <span>Showing last loaded data - failed to refresh nodes: {nodes.error}</span>
          <button
            type="button"
            onClick={refreshAll}
            className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
          >
            Retry
          </button>
        </div>
      )}

      <DataTable
        columns={columns}
        rows={rows}
        rowKey={(r) => r.node}
        loading={nodes.loading}
        error={nodes.isCurrent ? null : nodes.error}
        onRetry={refreshAll}
        onRowClick={(r) => navigate(nodeHref(r.node))}
        emptyMessage={hasFilters ? "No nodes match these filters" : "No nodes configured"}
        skeletonRows={6}
        defaultSort={{ key: "type", dir: "asc" }}
      />
    </div>
  );
}
