// Auth/credentials state: token + API base from localStorage and resulting
// OrreryClient (fetch client or in-memory mock when token is "mock" or
// VITE_MOCK=1). Pages consume via useAuth().

import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ApiRequestError, type Me } from "../api/types";
import {
  clearStoredCredentials,
  getStoredApiBase,
  getStoredToken,
  httpClient,
  isMockToken,
  onUnauthorized,
  setStoredCredentials,
  type OrreryClient,
} from "../api/client";

interface AuthState {
  token: string;
  apiBase: string;
  client: OrreryClient;
  isMock: boolean;
  /** Collector rejected credentials, show token gate. */
  needsToken: boolean;
  /** True during initial /api/me probe or retry with no principal. */
  checking: boolean;
  /** True while an explicit retryAuth with no principal is in flight. */
  retrying: boolean;
  /** False while a mock session is selected but its client is still loading. */
  ready: boolean;
  /** Non-null when dynamic import of the mock client fails. */
  mockLoadError: string | null;
  /** Transient network or 5xx error from /api/me, retryable without re-auth. */
  probeError: string | null;
  /** Credentials can be cleared from the UI. */
  canSignOut: boolean;
  /** True while re-probing /api/me after credential submission. */
  submitting: boolean;
  /** Last credential or network error from /api/me. */
  authError: string | null;
  clearAuthError: () => void;
  retryAuth: () => void;
  openTokenGate: () => void;
  /** Authenticated principal from collector, null until probe succeeds. */
  me: Me | null;
  setCredentials: (token: string, apiBase: string) => void;
  signOut: () => void;
}

const AuthContext = createContext<AuthState | null>(null);

const forcedMock = import.meta.env.VITE_MOCK === "1";
const PROBE_TIMEOUT_MS = 15_000;

function isTransientProbeError(err: unknown): boolean {
  return (
    err instanceof ApiRequestError &&
    err.code !== "invalid_api_base" &&
    (err.status === 0 || err.status >= 500)
  );
}

function raceAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMessage: string): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(new DOMException(timeoutMessage, "AbortError"));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new DOMException(timeoutMessage, "AbortError"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
}

function formatAuthError(err: unknown, sessionExpired: boolean): string {
  if (err instanceof ApiRequestError) {
    if (err.code === "invalid_api_base" || err.code === "invalid_response") return err.message;
    if (err.status === 401) {
      return sessionExpired ? "Session expired - sign in again" : "Invalid or expired token";
    }
    if (err.status === 403) return "Access denied for these credentials";
    if (err.status === 0) return "Network error - could not reach the API";
    return err.message;
  }
  return "Unable to verify credentials";
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [token, setToken] = useState(getStoredToken);
  const [apiBase, setApiBase] = useState(getStoredApiBase);
  const [me, setMe] = useState<Me | null>(null);
  const [checking, setChecking] = useState(true);
  const [retrying, setRetrying] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [mockLoadError, setMockLoadError] = useState<string | null>(null);
  const [probeError, setProbeError] = useState<string | null>(null);
  const [forceTokenGate, setForceTokenGate] = useState(false);
  const [probeNonce, setProbeNonce] = useState(0);

  const hasCheckedRef = useRef(false);
  const userSubmitRef = useRef(false);
  const revalidatingRef = useRef(false);
  const probeGenRef = useRef(0);
  const probeControllerRef = useRef<AbortController | null>(null);
  const meRef = useRef<Me | null>(null);
  meRef.current = me;

  const isMock = forcedMock || isMockToken(token);
  const [resolvedMock, setResolvedMock] = useState<OrreryClient | null>(null);
  const client = useMemo<OrreryClient>(
    () => (isMock && resolvedMock ? resolvedMock : httpClient),
    [isMock, resolvedMock],
  );

  const ready = !isMock || resolvedMock !== null;
  const canSignOut = !forcedMock && (me?.method === "token" || isMock);

  const clearAuthError = useCallback(() => {
    setAuthError(null);
  }, []);

  const retryAuth = useCallback(() => {
    if (meRef.current === null) {
      setChecking(true);
      setRetrying(true);
    }
    setForceTokenGate(false);
    setAuthError(null);
    setMockLoadError(null);
    setProbeError(null);
    setProbeNonce((n) => n + 1);
  }, []);

  const openTokenGate = useCallback(() => {
    probeGenRef.current += 1;
    probeControllerRef.current?.abort();
    probeControllerRef.current = null;
    userSubmitRef.current = false;
    revalidatingRef.current = false;
    setForceTokenGate(true);
    setChecking(false);
    setRetrying(false);
    setSubmitting(false);
    setProbeError(null);
    setAuthError(null);
    setMockLoadError(null);
    setMe(null);
  }, []);

  const setCredentials = useCallback((newToken: string, newApiBase: string) => {
    setStoredCredentials(newToken, newApiBase);
    revalidatingRef.current = false;
    setForceTokenGate(false);
    setAuthError(null);
    setMockLoadError(null);
    setProbeError(null);
    userSubmitRef.current = true;
    setToken(newToken);
    setApiBase(newApiBase);
    setProbeNonce((n) => n + 1);
  }, []);

  const signOut = useCallback(() => {
    clearStoredCredentials();
    userSubmitRef.current = false;
    revalidatingRef.current = false;
    setForceTokenGate(false);
    setAuthError(null);
    setMockLoadError(null);
    setProbeError(null);
    setMe(null);
    setToken("");
    setApiBase("");
    setProbeNonce((n) => n + 1);
  }, []);

  // Re-probe /api/me if a mid-session API call returns 401.
  useEffect(() => {
    if (isMock) return;
    return onUnauthorized(() => {
      if (meRef.current === null || revalidatingRef.current) return;
      revalidatingRef.current = true;
      setProbeNonce((n) => n + 1);
    });
  }, [isMock]);

  // Server decides auth state (Cloudflare Access uses a cookie, no stored token).
  useEffect(() => {
    if (forceTokenGate) return;
    let cancelled = false;
    let timedOut = false;
    const gen = ++probeGenRef.current;
    const controller = new AbortController();
    probeControllerRef.current = controller;
    const timer = window.setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, PROBE_TIMEOUT_MS);
    const isInitial = !hasCheckedRef.current;
    const isSubmit = userSubmitRef.current;
    const isRevalidate = revalidatingRef.current;

    if (isInitial) {
      setChecking(true);
    } else if (isSubmit && meRef.current === null) {
      setSubmitting(true);
    }

    let mockFailed = false;
    const resolveClient: Promise<OrreryClient | null> = isMock
      ? resolvedMock
        ? Promise.resolve(resolvedMock)
        : (setMockLoadError(null),
          raceAbort(import("../api/mock"), controller.signal, "Mock client load timed out")
            .then((m) => {
              if (!cancelled && probeGenRef.current === gen) {
                setResolvedMock(m.mockClient);
                setMockLoadError(null);
              }
              return m.mockClient;
            })
            .catch((err: unknown) => {
              mockFailed = true;
              if (!cancelled && probeGenRef.current === gen) {
                if (err instanceof DOMException && err.name === "AbortError" && !timedOut) return null;
                setMockLoadError(timedOut ? "Timed out loading mock client" : "Failed to load mock client");
              }
              return null;
            }))
      : (setMockLoadError(null), Promise.resolve(httpClient));

    resolveClient
      .then((activeClient) => {
        if (!activeClient || cancelled || probeGenRef.current !== gen) return null;
        return activeClient.getMe(controller.signal);
      })
      .then((who) => {
        if (cancelled || mockFailed || who === null || probeGenRef.current !== gen) return;
        if (controller.signal.aborted && !timedOut) return;
        setMe(who);
        setAuthError(null);
        setProbeError(null);
      })
      .catch((err: unknown) => {
        if (cancelled || mockFailed || probeGenRef.current !== gen) return;
        let normalizedErr = err;
        if (err instanceof DOMException && err.name === "AbortError") {
          if (!timedOut) return;
          normalizedErr = new ApiRequestError("timeout", "Request timed out - could not reach the API", 0);
        }
        if (isTransientProbeError(normalizedErr) && !isSubmit) {
          setProbeError(formatAuthError(normalizedErr, false));
          setAuthError(null);
          return;
        }
        setMe(null);
        setProbeError(null);
        const isAuthStatus =
          normalizedErr instanceof ApiRequestError &&
          (normalizedErr.status === 401 || normalizedErr.status === 403);
        const shouldShowError = isSubmit || isRevalidate || Boolean(token) || !isAuthStatus;
        setAuthError(shouldShowError ? formatAuthError(normalizedErr, isRevalidate) : null);
      })
      .finally(() => {
        window.clearTimeout(timer);
        if (probeControllerRef.current === controller) {
          probeControllerRef.current = null;
        }
        if (cancelled || probeGenRef.current !== gen) return;
        hasCheckedRef.current = true;
        userSubmitRef.current = false;
        revalidatingRef.current = false;
        setChecking(false);
        setRetrying(false);
        setSubmitting(false);
      });

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      if (probeControllerRef.current === controller) {
        probeControllerRef.current = null;
      }
      controller.abort();
    };
  }, [isMock, resolvedMock, token, apiBase, probeNonce, forceTokenGate]);

  const needsToken = forceTokenGate || (!checking && me === null && probeError === null && mockLoadError === null);

  const value = useMemo<AuthState>(
    () => ({
      token,
      apiBase,
      client,
      isMock,
      needsToken,
      checking,
      retrying,
      ready,
      mockLoadError,
      probeError,
      canSignOut,
      submitting,
      authError,
      clearAuthError,
      retryAuth,
      openTokenGate,
      me,
      setCredentials,
      signOut,
    }),
    [
      token,
      apiBase,
      client,
      isMock,
      needsToken,
      checking,
      retrying,
      ready,
      mockLoadError,
      probeError,
      canSignOut,
      submitting,
      authError,
      clearAuthError,
      retryAuth,
      openTokenGate,
      me,
      setCredentials,
      signOut,
    ],
  );

  return createElement(AuthContext.Provider, { value }, children);
}

export function useAuth(): AuthState {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within an AuthProvider");
  return ctx;
}
