// Route module loaders shared by React.lazy and nav hover prefetching.

export const loadOverview = () => import("../pages/Overview");
export const loadNodes = () => import("../pages/Nodes");
export const loadNodeDetail = () => import("../pages/NodeDetail");
export const loadUsers = () => import("../pages/Users");
export const loadUserDetail = () => import("../pages/UserDetail");
export const loadSettings = () => import("../pages/Settings");

const ROUTE_LOADERS: Record<string, () => Promise<unknown>> = {
  "/": loadOverview,
  "/nodes": loadNodes,
  "/users": loadUsers,
  "/settings": loadSettings,
};

export function preloadRoute(href: string): void {
  const normalized = href.replace(/\/+$/, "") || "/";
  const loader =
    ROUTE_LOADERS[normalized] ??
    (normalized.startsWith("/nodes/")
      ? loadNodeDetail
      : normalized.startsWith("/users/")
        ? loadUserDetail
        : undefined);
  loader?.().catch(() => {});
}
