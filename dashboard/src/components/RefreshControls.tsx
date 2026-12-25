import { formatRelativeTime } from "../lib/format";

interface RefreshControlsProps {
  /** Unix seconds of last successful payload, if known. */
  updatedAt?: number | null;
  refreshing?: boolean;
  onRefresh: () => void;
  className?: string;
}

/** Last-updated caption and manual refresh control. */
export function RefreshControls({ updatedAt, refreshing, onRefresh, className }: RefreshControlsProps) {
  const caption = refreshing ? "Updating..." : updatedAt != null ? `Updated ${formatRelativeTime(updatedAt)}` : null;

  return (
    <div className={`flex flex-wrap items-center gap-2 ${className ?? ""}`}>
      {caption !== null && (
        <span role={refreshing ? "status" : undefined} className="font-mono text-xs text-text-muted">
          {caption}
        </span>
      )}
      <button
        type="button"
        onClick={onRefresh}
        disabled={refreshing}
        className="inline-flex h-8 items-center justify-center rounded-lg border border-border bg-surface px-2.5 text-xs font-medium text-text-muted transition-colors hover:border-border-strong hover:text-text disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
      >
        Refresh
      </button>
    </div>
  );
}
