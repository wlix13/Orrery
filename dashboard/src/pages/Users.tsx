import { useMemo } from "react";
import { useAuth } from "../lib/auth";
import { useApiData } from "../lib/useApiData";
import { useAutoRefresh } from "../lib/useAutoRefresh";
import { RANGE_KEY_USERS, useStoredRange } from "../lib/useStoredRange";
import { useStoredSeen } from "../lib/useStoredSeen";
import { useFleets } from "../lib/fleets";
import { compareUserIds, dominantNamespace } from "../lib/identity";
import { formatBytes, formatRelativeTime } from "../lib/format";
import type { UserRow } from "../api/types";
import { RangePicker } from "../components/RangePicker";
import { SeenPicker } from "../components/SeenPicker";
import { RefreshControls } from "../components/RefreshControls";
import { UserName } from "../components/UserName";
import { DataTable, type Column } from "../components/DataTable";
import { Link, nodeHref, userHref, useRouter } from "../lib/router";

export default function Users() {
  const { client } = useAuth();
  const { nodeLabel, soleFleet } = useFleets();
  const { navigate } = useRouter();
  const [range, setRange] = useStoredRange("30d", RANGE_KEY_USERS);
  const [seen, setSeen] = useStoredSeen();

  const users = useApiData((signal) => client.getUsers(range, seen, undefined, signal), [client, range, seen]);

  useAutoRefresh(() => users.refresh(), 30_000);

  const visibleUsers = users.error && !users.isCurrent ? null : users.data;

  // One namespace convention only holds within a single fleet.
  const mainNamespace = useMemo(
    () => (soleFleet === null ? null : dominantNamespace((visibleUsers ?? []).map((u) => u.email))),
    [visibleUsers, soleFleet],
  );

  const columns = useMemo<Column<UserRow>[]>(
    () => [
      {
        key: "email",
        header: "User",
        sort: (a, b) => compareUserIds(a.email, b.email),
        render: (r) => (
          <div className="flex min-w-0 items-center gap-2">
            <span
              className={`inline-block h-2 w-2 shrink-0 rounded-full ${r.online_now ? "bg-up" : "bg-border-strong"}`}
              aria-hidden="true"
            />
            <span className="sr-only sm:hidden">{r.online_now ? "Online" : "Offline"}</span>
            <Link href={userHref(r.email)} className="block max-w-[10rem] truncate font-medium text-accent-hover hover:underline sm:max-w-none">
              <UserName email={r.email} mainNamespace={mainNamespace} />
            </Link>
          </div>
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
      {
        key: "online",
        header: "Online",
        className: "hidden sm:table-cell",
        sort: (a, b) => Number(a.online_now) - Number(b.online_now),
        render: (r) =>
          r.online_now ? (
            <span className="rounded-md bg-up/12 px-2 py-0.5 text-[0.6875rem] font-medium text-up">Online</span>
          ) : (
            <span className="rounded-md bg-surface-raised px-2 py-0.5 text-[0.6875rem] font-medium text-text-faint">
              Offline
            </span>
          ),
      },
      {
        key: "hubs",
        className: "hidden md:table-cell",
        header: (
          <span title={`Hubs with traffic or online presence in the last ${seen}, sorted by most recent`}>
            Hubs ({seen})
          </span>
        ),
        sort: (a, b) => a.hubs.length - b.hubs.length,
        render: (r) =>
          r.hubs.length === 0 ? (
            <span className="text-xs text-text-faint">-</span>
          ) : (
            <div className="flex flex-wrap items-center gap-1">
              {r.hubs.map((h) => (
                <Link
                  key={h.node}
                  href={nodeHref(h.node)}
                  onClick={(e) => e.stopPropagation()}
                  title={`Last seen ${formatRelativeTime(h.last_seen)}`}
                  className="inline-flex items-center gap-1 rounded-md bg-surface-raised px-1.5 py-0.5 text-xs text-text-muted hover:text-accent-hover [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:px-2.5"
                >
                  <span>{nodeLabel(h.node)}</span>
                  <span className="font-mono text-[0.6875rem] text-text-faint">{formatRelativeTime(h.last_seen)}</span>
                </Link>
              ))}
            </div>
          ),
      },
    ],
    [mainNamespace, nodeLabel, seen],
  );

  return (
    <div className="flex flex-col gap-6">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h1 className="page-title">Users</h1>
          <p className="min-h-4 text-xs text-text-muted">
            {visibleUsers
              ? `${visibleUsers.length} users - traffic over ${range} - hubs active in last ${seen}` +
                (mainNamespace ? ` - @${mainNamespace} implied` : "")
              : ""}
          </p>
          <RefreshControls refreshing={users.refreshing} onRefresh={() => users.refresh()} className="mt-1" />
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <SeenPicker value={seen} onChange={setSeen} />
          <RangePicker value={range} onChange={setRange} />
        </div>
      </div>

      {users.error && users.isCurrent && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-down/30 bg-down/12 px-4 py-3 text-sm text-down">
          <span>Showing last loaded data - failed to refresh users: {users.error}</span>
          <button
            type="button"
            onClick={() => users.refresh()}
            className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
          >
            Retry
          </button>
        </div>
      )}

      <DataTable
        columns={columns}
        rows={visibleUsers ?? []}
        rowKey={(r) => r.email}
        loading={users.loading}
        error={users.isCurrent ? null : users.error}
        onRetry={() => users.refresh()}
        onRowClick={(r) => navigate(userHref(r.email))}
        emptyMessage="No user activity in this range"
        skeletonRows={8}
        defaultSort={{ key: "down", dir: "desc" }}
      />
    </div>
  );
}
