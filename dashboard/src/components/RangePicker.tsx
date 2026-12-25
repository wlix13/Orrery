import type { Range } from "../api/types";
import { RANGE_OPTIONS, rangeLabel } from "../lib/range";

interface RangePickerProps {
  value: Range;
  onChange: (range: Range) => void;
  className?: string;
}

export function RangePicker({ value, onChange, className }: RangePickerProps) {
  return (
    <div
      className={`inline-flex items-center gap-1 rounded-lg border border-border bg-surface p-1 ${className ?? ""}`}
      role="group"
      aria-label="Time range"
    >
      {RANGE_OPTIONS.map((range) => (
        <button
          key={range}
          type="button"
          onClick={() => onChange(range)}
          title={rangeLabel(range)}
          aria-label={rangeLabel(range)}
          aria-pressed={range === value}
          className={`inline-flex h-8 items-center justify-center rounded-md border px-2.5 font-mono text-xs font-medium transition-colors [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 ${
            range === value
              ? "border-accent/50 bg-accent-soft text-accent-hover"
              : "border-transparent text-text-muted hover:bg-surface-hover hover:text-text"
          }`}
        >
          {range}
        </button>
      ))}
    </div>
  );
}
