import type { ReactNode } from "react";
import { Link } from "../lib/router";

export interface Crumb {
  label: string;
  href?: string;
}

/** Trail above detail-page titles, e.g. Nodes / main/jpA00. */
export function Breadcrumb({ crumbs }: { crumbs: Crumb[] }) {
  const nodes: ReactNode[] = [];
  crumbs.forEach((crumb, i) => {
    if (i > 0) {
      nodes.push(
        <span key={`sep-${i}`} className="text-text-faint" aria-hidden="true">
          /
        </span>,
      );
    }
    nodes.push(
      crumb.href ? (
        <Link
          key={crumb.label}
          href={crumb.href}
          className="inline-flex items-center rounded transition-colors hover:text-accent [@media(pointer:coarse)]:min-h-11"
        >
          {crumb.label}
        </Link>
      ) : (
        <span key={crumb.label} aria-current={i === crumbs.length - 1 ? "page" : undefined} className="max-w-[14rem] truncate text-text-muted sm:max-w-[20rem]">
          {crumb.label}
        </span>
      ),
    );
  });
  return (
    <nav aria-label="Breadcrumb" className="mb-2 flex flex-wrap items-center gap-2 font-mono text-xs text-text-faint">
      {nodes}
    </nav>
  );
}
