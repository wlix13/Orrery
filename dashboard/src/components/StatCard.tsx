import type { ReactNode } from "react";

interface StatCardProps {
  label: string;
  value?: ReactNode;
  sub?: ReactNode;
  loading?: boolean;
  className?: string;
}

/** Metric tile with mono value and quiet label. */
export function StatCard({ label, value, sub, loading, className }: StatCardProps) {
  return (
    <div
      className={`flex min-h-[5.5rem] min-w-0 flex-col justify-between overflow-hidden rounded-xl border border-border bg-surface px-4 py-3 ${className ?? ""}`}
    >
      <span className="micro-label min-w-0 truncate">{label}</span>
      {loading ? (
        <div className="skeleton h-7 w-20" />
      ) : (
        <span className="truncate font-mono text-2xl font-medium tabular-nums text-text sm:text-[1.75rem]">
          {value}
        </span>
      )}
      {sub !== undefined && <span className="truncate text-xs text-text-muted">{loading ? "" : sub}</span>}
    </div>
  );
}
