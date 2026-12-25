import type { ReactNode } from "react";

interface PanelProps {
  title: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}

/** Section chrome for charts and tables. */
export function Panel({ title, action, children, className }: PanelProps) {
  return (
    <section className={`rounded-xl border border-border bg-surface p-4 sm:p-5 ${className ?? ""}`}>
      <div className="mb-3 flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h2 className="text-sm font-medium text-text">{title}</h2>
        {action}
      </div>
      {children}
    </section>
  );
}
