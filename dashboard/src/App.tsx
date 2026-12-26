import { lazy, Suspense, useEffect } from "react";
import { RouterProvider, useRouter, Link, type Route } from "./lib/router";
import { ThemeProvider } from "./lib/theme";
import { AuthProvider, useAuth } from "./lib/auth";
import { FleetsProvider } from "./lib/fleets";
import {
  loadNodeDetail,
  loadNodes,
  loadOverview,
  loadSettings,
  loadUserDetail,
  loadUsers,
} from "./lib/preload";
import { useFleets } from "./lib/fleets";
import { BrandMark, Layout } from "./components/Layout";
import { TokenGate } from "./components/TokenGate";
import { ErrorBoundary } from "./components/ErrorBoundary";

const Overview = lazy(loadOverview);
const Nodes = lazy(loadNodes);
const NodeDetail = lazy(loadNodeDetail);
const Users = lazy(loadUsers);
const UserDetail = lazy(loadUserDetail);
const Settings = lazy(loadSettings);

function NotFound({ path }: { path: string }) {
  return (
    <div className="flex h-[60vh] flex-col items-center justify-center gap-2 text-center">
      <h1 className="page-title">Page not found</h1>
      <p className="text-sm text-text-muted">No route matches {path}</p>
      <Link href="/" className="text-sm text-accent-hover hover:underline">
        Back to Overview
      </Link>
    </div>
  );
}

function Routes() {
  const { route } = useRouter();
  switch (route.name) {
    case "overview":
      return <Overview />;
    case "nodes":
      return <Nodes />;
    case "nodeDetail":
      return <NodeDetail key={route.node} nodeKey={route.node} />;
    case "users":
      return <Users />;
    case "userDetail":
      return <UserDetail key={route.email} email={route.email} />;
    case "settings":
      return <Settings />;
    case "notFound":
      return <NotFound path={route.path} />;
  }
}

function routeTitle(route: Route, nodeLabel: (node: string) => string): string {
  switch (route.name) {
    case "overview":
      return "Overview";
    case "nodes":
      return "Nodes";
    case "nodeDetail":
      return nodeLabel(route.node);
    case "users":
      return "Users";
    case "userDetail":
      return route.email;
    case "settings":
      return "Settings";
    case "notFound":
      return "Not found";
  }
}

function DocumentTitle() {
  const { route } = useRouter();
  const { nodeLabel } = useFleets();
  const title = `${routeTitle(route, nodeLabel)} - Orrery`;
  useEffect(() => {
    document.title = title;
  }, [title]);
  return null;
}

function InitialLoading({ onCancel }: { onCancel?: () => void }) {
  return (
    <div
      className="flex min-h-dvh flex-col items-center justify-center gap-3 bg-bg text-text-muted"
      role="status"
      aria-live="polite"
    >
      <BrandMark size={24} />
      <span className="text-xs">Loading...</span>
      {onCancel && (
        <button
          type="button"
          onClick={onCancel}
          className="mt-1 rounded-lg border border-border bg-surface px-3 py-1.5 text-xs font-medium text-text-muted hover:text-text [@media(pointer:coarse)]:min-h-11"
        >
          Enter credentials
        </button>
      )}
    </div>
  );
}

function RouteFallback() {
  return (
    <div className="flex flex-col gap-4" role="status" aria-live="polite" aria-label="Loading page">
      <div className="skeleton h-8 w-44" />
      <div className="skeleton h-32 w-full" />
      <div className="skeleton h-64 w-full" />
    </div>
  );
}

function AuthRecovery({
  message,
  onRetry,
  secondaryLabel,
  onSecondary,
}: {
  message: string;
  onRetry: () => void;
  secondaryLabel?: string;
  onSecondary?: () => void;
}) {
  return (
    <div className="flex min-h-dvh items-center justify-center bg-bg px-4 py-8">
      <div className="flex w-full max-w-sm flex-col items-center gap-4 rounded-2xl border border-border bg-surface p-6 text-center">
        <BrandMark size={24} />
        <p role="alert" className="text-sm text-down">
          {message}
        </p>
        <div className="flex flex-wrap items-center justify-center gap-2">
          <button
            type="button"
            onClick={onRetry}
            className="h-9 rounded-lg bg-primary px-4 text-sm font-medium text-primary-ink hover:opacity-90 [@media(pointer:coarse)]:min-h-11"
          >
            Retry
          </button>
          {secondaryLabel && onSecondary && (
            <button
              type="button"
              onClick={onSecondary}
              className="h-9 rounded-lg border border-border bg-surface-raised px-4 text-sm font-medium text-text-muted hover:text-text [@media(pointer:coarse)]:min-h-11"
            >
              {secondaryLabel}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function Gate() {
  const {
    needsToken,
    checking,
    retrying,
    ready,
    isMock,
    mockLoadError,
    probeError,
    retryAuth,
    openTokenGate,
    canSignOut,
    signOut,
    me,
  } = useAuth();
  const { pathname } = useRouter();
  if (checking) return <InitialLoading onCancel={retrying ? openTokenGate : undefined} />;
  if (needsToken) return <TokenGate />;
  if (isMock && mockLoadError) {
    return (
      <AuthRecovery
        message={mockLoadError}
        onRetry={retryAuth}
        secondaryLabel={canSignOut ? "Sign out" : undefined}
        onSecondary={canSignOut ? signOut : undefined}
      />
    );
  }
  if (!ready) return <InitialLoading />;
  if (probeError && me === null) {
    return (
      <AuthRecovery
        message={probeError}
        onRetry={retryAuth}
        secondaryLabel="Enter credentials"
        onSecondary={openTokenGate}
      />
    );
  }

  return (
    <FleetsProvider>
      <DocumentTitle />
      <Layout>
        {probeError && (
          <div
            role="alert"
            className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-lg border border-down/30 bg-down/12 px-4 py-3 text-sm text-down"
          >
            <span>Session check failed - {probeError}</span>
            <button
              type="button"
              onClick={retryAuth}
              className="rounded-lg border border-down/30 px-2.5 py-1 text-xs font-medium hover:bg-down/15 [@media(pointer:coarse)]:min-h-11"
            >
              Retry
            </button>
          </div>
        )}
        <ErrorBoundary key={pathname}>
          <Suspense fallback={<RouteFallback />}>
            <Routes />
          </Suspense>
        </ErrorBoundary>
      </Layout>
    </FleetsProvider>
  );
}

export default function App() {
  return (
    <ThemeProvider>
      <RouterProvider>
        <AuthProvider>
          <Gate />
        </AuthProvider>
      </RouterProvider>
    </ThemeProvider>
  );
}
