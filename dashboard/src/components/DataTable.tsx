import { useMemo, useState, type MouseEvent, type ReactNode } from "react";

export type SortDir = "asc" | "desc";

export interface Column<T> {
  key: string;
  header: ReactNode;
  render: (row: T) => ReactNode;
  align?: "left" | "right";
  /** Applies tabular-nums for consistent digit alignment. */
  numeric?: boolean;
  className?: string;
  /** When set, header is sortable using this comparator. */
  sort?: (a: T, b: T) => number;
}

interface DataTableProps<T> {
  columns: Column<T>[];
  rows: T[];
  rowKey: (row: T) => string;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  emptyMessage?: string;
  onRowClick?: (row: T) => void;
  skeletonRows?: number;
  /** Initial sort column key + direction. */
  defaultSort?: { key: string; dir: SortDir };
}

function SortChevron({ active, dir }: { active: boolean; dir: SortDir }) {
  return (
    <svg
      width="12"
      height="12"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={`shrink-0 transition-transform ${active ? "text-accent opacity-100" : "text-text-faint opacity-40"} ${
        active && dir === "asc" ? "rotate-180" : ""
      }`}
      aria-hidden="true"
    >
      <path d="M4 6l4 4 4-4" />
    </svg>
  );
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return (
    target instanceof Element &&
    target.closest("a, button, input, select, textarea, [role='button'], [role='link']") !== null
  );
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  loading,
  error,
  onRetry,
  emptyMessage = "No data yet",
  onRowClick,
  skeletonRows = 5,
  defaultSort,
}: DataTableProps<T>) {
  const [sortKey, setSortKey] = useState<string | null>(defaultSort?.key ?? null);
  const [sortDir, setSortDir] = useState<SortDir>(defaultSort?.dir ?? "desc");

  const sortedRows = useMemo(() => {
    if (!sortKey) return rows;
    const col = columns.find((c) => c.key === sortKey);
    if (!col?.sort) return rows;
    const copy = rows.slice();
    copy.sort((a, b) => {
      const cmp = col.sort!(a, b);
      return sortDir === "asc" ? cmp : -cmp;
    });
    return copy;
  }, [rows, columns, sortKey, sortDir]);

  const toggleSort = (key: string) => {
    if (sortKey === key) {
      setSortDir((d) => (d === "asc" ? "desc" : "asc"));
    } else {
      setSortKey(key);
      setSortDir("desc");
    }
  };

  const handleRowClick = (e: MouseEvent<HTMLTableRowElement>, row: T) => {
    if (!onRowClick || isInteractiveTarget(e.target)) return;
    onRowClick(row);
  };

  return (
    <div className="overflow-x-auto overscroll-x-contain rounded-lg border border-border">
      <table className="w-full min-w-max border-collapse text-sm">
        <thead>
          <tr className="border-b border-border bg-surface-raised">
            {columns.map((col) => {
              const sortable = !!col.sort;
              const active = sortKey === col.key;
              const alignRight = col.align === "right";
              return (
                <th
                  key={col.key}
                  scope="col"
                  className={`micro-label whitespace-nowrap ${alignRight ? "text-right" : "text-left"} ${
                    sortable ? "p-0" : "px-3 py-2"
                  } ${col.className ?? ""}`}
                  aria-sort={sortable ? (active ? (sortDir === "asc" ? "ascending" : "descending") : "none") : undefined}
                >
                  {sortable ? (
                    <button
                      type="button"
                      onClick={() => toggleSort(col.key)}
                      className={`inline-flex w-full items-center gap-1 px-3 py-2 transition-colors hover:text-text focus-visible:outline-offset-[-2px] [@media(pointer:coarse)]:min-h-11 ${
                        alignRight ? "justify-end" : "justify-start"
                      }`}
                    >
                      <span>{col.header}</span>
                      <SortChevron active={active} dir={sortDir} />
                    </button>
                  ) : (
                    <span className={`inline-flex items-center gap-1 ${alignRight ? "justify-end" : "justify-start"}`}>
                      {col.header}
                    </span>
                  )}
                </th>
              );
            })}
          </tr>
        </thead>
        <tbody>
          {loading &&
            Array.from({ length: skeletonRows }).map((_, i) => (
              <tr key={`skeleton-${i}`} className="border-b border-border bg-surface last:border-b-0">
                {columns.map((col) => (
                  <td key={col.key} className={`px-3 py-2 ${col.className ?? ""}`}>
                    <div className="skeleton h-4 w-full max-w-24" />
                  </td>
                ))}
              </tr>
            ))}

          {!loading && error && (
            <tr className="bg-surface">
              <td colSpan={columns.length} className="px-3 py-6 text-center text-sm text-down">
                <div className="flex flex-col items-center justify-center gap-2 sm:flex-row">
                  <span role="alert">{error}</span>
                  {onRetry && (
                    <button
                      type="button"
                      onClick={onRetry}
                      className="inline-flex h-8 items-center justify-center rounded-lg border border-border-strong bg-surface-raised px-3 text-xs font-medium text-text transition-colors hover:bg-surface-hover [@media(pointer:coarse)]:min-h-11"
                    >
                      Retry
                    </button>
                  )}
                </div>
              </td>
            </tr>
          )}

          {!loading && !error && sortedRows.length === 0 && (
            <tr className="bg-surface">
              <td colSpan={columns.length} className="px-3 py-6 text-center text-sm text-text-muted">
                {emptyMessage}
              </td>
            </tr>
          )}

          {!loading &&
            !error &&
            sortedRows.map((row) => (
              <tr
                key={rowKey(row)}
                onClick={onRowClick ? (e) => handleRowClick(e, row) : undefined}
                className={`border-b border-border bg-surface last:border-b-0 ${
                  onRowClick
                    ? "cursor-pointer transition-colors hover:bg-surface-hover active:bg-surface-raised focus-within:bg-surface-hover"
                    : ""
                }`}
              >
                {columns.map((col) => (
                  <td
                    key={col.key}
                    className={`px-3 py-2 text-text ${col.align === "right" ? "text-right" : "text-left"} ${
                      col.numeric ? "tabular-nums" : ""
                    } ${col.className ?? ""}`}
                  >
                    {col.render(row)}
                  </td>
                ))}
              </tr>
            ))}
        </tbody>
      </table>
    </div>
  );
}
