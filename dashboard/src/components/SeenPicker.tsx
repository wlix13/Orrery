import type { SeenWindow } from "../api/types";

const OPTIONS: SeenWindow[] = ["1h", "6h", "24h"];

interface SeenPickerProps {
  value: SeenWindow;
  onChange: (seen: SeenWindow) => void;
  className?: string;
}

/** Lookback for hubs seen recently, independent of traffic RangePicker. */
export function SeenPicker({ value, onChange, className }: SeenPickerProps) {
  return (
    <div
      className={`inline-flex items-center gap-2 ${className ?? ""}`}
      role="group"
      aria-label="Hubs seen within"
    >
      <span className="text-xs text-text-muted">Seen</span>
      <div className="inline-flex items-center gap-1 rounded-lg border border-border bg-surface p-1">
        {OPTIONS.map((opt) => (
          <button
            key={opt}
            type="button"
            onClick={() => onChange(opt)}
            title={`Hubs with activity in the last ${opt}`}
            aria-label={`Hubs seen in last ${opt}`}
            aria-pressed={opt === value}
            className={`inline-flex h-8 items-center justify-center rounded-md border px-2.5 font-mono text-xs font-medium transition-colors [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 ${
              opt === value
                ? "border-accent/50 bg-accent-soft text-accent-hover"
                : "border-transparent text-text-muted hover:bg-surface-hover hover:text-text"
            }`}
          >
            {opt}
          </button>
        ))}
      </div>
    </div>
  );
}
