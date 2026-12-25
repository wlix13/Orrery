import { useState, type ReactNode } from "react";
import { Link, useRouter, type Route } from "../lib/router";
import { useTheme } from "../lib/theme";
import { useAuth } from "../lib/auth";
import { preloadRoute } from "../lib/preload";

type IconName = "overview" | "nodes" | "users" | "settings";

interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  isActive: (route: Route) => boolean;
}

const NAV_ITEMS: NavItem[] = [
  { href: "/", label: "Overview", icon: "overview", isActive: (r) => r.name === "overview" },
  { href: "/nodes", label: "Nodes", icon: "nodes", isActive: (r) => r.name === "nodes" || r.name === "nodeDetail" },
  { href: "/users", label: "Users", icon: "users", isActive: (r) => r.name === "users" || r.name === "userDetail" },
  { href: "/settings", label: "Settings", icon: "settings", isActive: (r) => r.name === "settings" },
];

const COLLAPSE_KEY = "orrery.sidebar";

function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) === "collapsed";
  } catch {
    return false;
  }
}

function writeCollapsed(collapsed: boolean): void {
  try {
    localStorage.setItem(COLLAPSE_KEY, collapsed ? "collapsed" : "expanded");
  } catch {
    // storage unavailable, session toggle still works
  }
}

function NavIcon({ name }: { name: IconName }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
      aria-hidden="true"
    >
      {name === "overview" && (
        <>
          <rect x="3" y="3" width="7.5" height="7.5" rx="1.5" />
          <rect x="13.5" y="3" width="7.5" height="7.5" rx="1.5" />
          <rect x="3" y="13.5" width="7.5" height="7.5" rx="1.5" />
          <rect x="13.5" y="13.5" width="7.5" height="7.5" rx="1.5" />
        </>
      )}
      {name === "nodes" && (
        <>
          <rect x="3" y="4" width="18" height="6.5" rx="2" />
          <rect x="3" y="13.5" width="18" height="6.5" rx="2" />
          <path d="M7 7.25h.01M7 16.75h.01" />
        </>
      )}
      {name === "users" && (
        <>
          <circle cx="9.5" cy="8" r="3.2" />
          <path d="M3.8 19c.5-3 2.8-4.8 5.7-4.8s5.2 1.8 5.7 4.8" />
          <path d="M16.4 5.4a3 3 0 0 1 0 5.4M18 14.6c2 .7 3.2 2.2 3.4 4.4" />
        </>
      )}
      {name === "settings" && (
        <>
          <path d="M4 7h8M17 7h3M4 17h3M12 17h8" />
          <circle cx="14.5" cy="7" r="2.2" />
          <circle cx="9.5" cy="17" r="2.2" />
        </>
      )}
    </svg>
  );
}

function ChevronIcon({ pointsRight }: { pointsRight: boolean }) {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="shrink-0"
      aria-hidden="true"
    >
      <path d={pointsRight ? "M9 6l6 6-6 6" : "M15 6l-6 6 6 6"} />
    </svg>
  );
}

/** Static geometric orrery emblem shared by shell and token gate. */
export function BrandMark({ size = 18 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" className="shrink-0 text-accent" aria-hidden="true">
      <circle cx="12" cy="12" r="2.4" fill="currentColor" />
      <circle cx="12" cy="12" r="8" fill="none" stroke="currentColor" strokeOpacity="0.35" strokeWidth="1.25" />
      <circle cx="12" cy="4" r="1.8" fill="currentColor" />
    </svg>
  );
}

function Brand() {
  return (
    <span className="flex min-w-0 items-center gap-2">
      <BrandMark />
      <span className="truncate text-base font-medium text-text">Orrery</span>
    </span>
  );
}

function ThemeToggle({ collapsed = false }: { collapsed?: boolean }) {
  const { theme, toggleTheme } = useTheme();
  const label = theme === "dark" ? "Light" : "Dark";
  return (
    <button
      type="button"
      onClick={toggleTheme}
      title={collapsed ? `Switch to ${label.toLowerCase()} theme` : undefined}
      className={`inline-flex h-8 shrink-0 items-center justify-center rounded-md text-xs whitespace-nowrap text-text-muted transition-colors hover:bg-surface-hover hover:text-text [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11 ${
        collapsed ? "w-8 px-0" : "px-2 [@media(pointer:coarse)]:px-2.5"
      }`}
      aria-label="Toggle theme"
    >
      {collapsed ? (
        theme === "dark" ? (
          <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <circle cx="8" cy="8" r="3" />
            <path d="M8 1.5v1.5M8 13v1.5M1.5 8H3M13 8h1.5M3.4 3.4l1.1 1.1M11.5 11.5l1.1 1.1M12.6 3.4l-1.1 1.1M4.5 11.5l-1.1 1.1" strokeLinecap="round" />
          </svg>
        ) : (
          <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true">
            <path d="M13.2 9.8A5.5 5.5 0 0 1 6.2 2.8a5.5 5.5 0 1 0 7 7Z" strokeLinejoin="round" />
          </svg>
        )
      ) : (
        label
      )}
    </button>
  );
}

function SignOutButton({ collapsed = false }: { collapsed?: boolean }) {
  const { signOut, canSignOut } = useAuth();
  const { navigate } = useRouter();
  if (!canSignOut) return null;
  return (
    <button
      type="button"
      onClick={() => {
        signOut();
        navigate("/");
      }}
      title={collapsed ? "Sign out" : undefined}
      aria-label="Sign out"
      className={`inline-flex h-8 shrink-0 items-center justify-center rounded-md text-xs whitespace-nowrap text-text-muted transition-colors hover:bg-surface-hover hover:text-text [@media(pointer:coarse)]:min-h-11 ${
        collapsed ? "w-8 px-0 [@media(pointer:coarse)]:min-w-11" : "px-2 [@media(pointer:coarse)]:px-2.5"
      }`}
    >
      {collapsed ? (
        <svg className="h-4 w-4" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="M6 2.5H3.5a1 1 0 0 0-1 1v9a1 1 0 0 0 1 1H6M10.5 11l3-3-3-3M13.5 8H6" />
        </svg>
      ) : (
        "Sign out"
      )}
    </button>
  );
}

function PrincipalBadge({ collapsed }: { collapsed?: boolean }) {
  const { me } = useAuth();
  if (!me || me.method === "anonymous") return null;

  const scope = me.fleets === null ? "all fleets" : me.fleets.join(", ");
  const detail = `${me.name} - ${scope} (${me.method.replace("_", " ")})`;

  return (
    <span className="truncate font-mono text-[0.6875rem] text-text-faint" title={detail}>
      {collapsed ? (
        <>
          <span aria-hidden="true">{me.name.slice(0, 2)}</span>
          <span className="sr-only">{detail}</span>
        </>
      ) : (
        me.name
      )}
    </span>
  );
}

function MockBadge() {
  const { isMock } = useAuth();
  if (!isMock) return null;
  return (
    <span className="inline-flex shrink-0 items-center rounded-md border border-border-strong bg-surface-raised px-2 py-0.5 font-mono text-[0.6875rem] font-medium text-text-muted">
      Mock
    </span>
  );
}

function NavLink({
  item,
  route,
  collapsed = false,
  showIcon = false,
}: {
  item: NavItem;
  route: Route;
  collapsed?: boolean;
  showIcon?: boolean;
}) {
  const active = item.isActive(route);
  return (
    <Link
      href={item.href}
      onMouseEnter={() => preloadRoute(item.href)}
      onFocus={() => preloadRoute(item.href)}
      title={collapsed ? item.label : undefined}
      aria-label={collapsed ? item.label : undefined}
      aria-current={active ? "page" : undefined}
      className={`relative flex shrink-0 items-center gap-2 rounded-md py-2 text-sm font-medium whitespace-nowrap transition-colors [@media(pointer:coarse)]:min-h-11 ${
        collapsed ? "justify-center px-0 [@media(pointer:coarse)]:min-w-11" : "px-3"
      } ${active ? "bg-accent-soft text-accent-hover" : "text-text-muted hover:bg-surface-hover hover:text-text"}`}
    >
      {active && !collapsed && (
        <span className="absolute top-1/2 left-0 h-4 w-0.5 -translate-y-1/2 rounded-full bg-accent" aria-hidden="true" />
      )}
      {showIcon && <NavIcon name={item.icon} />}
      {!collapsed && <span>{item.label}</span>}
    </Link>
  );
}

export function Layout({ children }: { children: ReactNode }) {
  const { route } = useRouter();
  const [collapsed, setCollapsed] = useState(readCollapsed);

  const toggleCollapsed = () => {
    setCollapsed((prev) => {
      writeCollapsed(!prev);
      return !prev;
    });
  };

  return (
    <div className="flex min-h-dvh flex-col lg:flex-row">
      <aside
        className={`hidden shrink-0 border-border bg-rail transition-[width] duration-200 lg:sticky lg:top-0 lg:flex lg:h-dvh lg:flex-col lg:self-start lg:overflow-x-hidden lg:overflow-y-auto lg:border-r ${
          collapsed ? "lg:w-16" : "lg:w-60"
        }`}
      >
        <div className={`flex h-14 items-center border-b border-border ${collapsed ? "justify-center px-2" : "px-4"}`}>
          {collapsed ? <BrandMark size={20} /> : <Brand />}
        </div>

        <nav aria-label="Primary" className={`flex flex-1 flex-col gap-1 ${collapsed ? "p-2" : "p-3"}`}>
          {NAV_ITEMS.map((item) => (
            <NavLink key={item.href} item={item} route={route} collapsed={collapsed} showIcon />
          ))}

          <button
            type="button"
            onClick={toggleCollapsed}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
            className={`mt-auto flex items-center gap-2 rounded-md py-2 text-sm font-medium text-text-faint transition-colors hover:bg-surface-hover hover:text-text [@media(pointer:coarse)]:min-h-11 ${
              collapsed ? "justify-center px-0" : "px-3"
            }`}
          >
            <ChevronIcon pointsRight={collapsed} />
            {!collapsed && <span>Collapse</span>}
          </button>
        </nav>

        <div
          className={`flex gap-2 border-t border-border ${
            collapsed ? "flex-col items-center p-2" : "items-center justify-between p-3"
          }`}
        >
          {collapsed ? (
            <PrincipalBadge collapsed />
          ) : (
            <div className="flex min-w-0 flex-col gap-1">
              <MockBadge />
              <PrincipalBadge />
            </div>
          )}
          <div className={`flex gap-1 ${collapsed ? "flex-col items-center" : "items-center"}`}>
            <ThemeToggle collapsed={collapsed} />
            <SignOutButton collapsed={collapsed} />
          </div>
        </div>
      </aside>

      <header className="mobile-header sticky top-0 z-30 flex flex-col gap-2 border-b border-border bg-rail pt-[max(0.75rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-2 pl-[max(1rem,env(safe-area-inset-left))] lg:hidden">
        <div className="flex items-center justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2">
            <Brand />
            <MockBadge />
          </div>
          <div className="flex shrink-0 items-center gap-1">
            <ThemeToggle />
            <SignOutButton />
          </div>
        </div>
        <nav aria-label="Primary" className="-mx-1 -my-1 flex gap-1 overflow-x-auto px-1 py-1">
          {NAV_ITEMS.map((item) => (
            <NavLink key={item.href} item={item} route={route} />
          ))}
        </nav>
      </header>

      <main className="min-w-0 flex-1 overflow-x-clip pt-5 pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1.25rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))] lg:px-8 lg:py-7">
        <div className="mx-auto w-full max-w-[1520px]">{children}</div>
      </main>
    </div>
  );
}
