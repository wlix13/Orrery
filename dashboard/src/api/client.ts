// Fetch wrapper for the Orrery HTTP API. Base URL + Bearer token come from
// localStorage (set via Settings / token gate). Errors follow the API
// contract: {"error":{"code":"...","message":"..."}}.

import type {
  Me,
  NodeDetail,
  NodeKey,
  NodeRow,
  OnlineNodeUsers,
  Overview,
  Range,
  SeriesQuery,
  SeenWindow,
  SeriesResponse,
  UserDetail,
  UserRow,
} from "./types";
import { ApiRequestError } from "./types";

export const STORAGE_KEYS = {
  token: "orrery.token",
  apiBase: "orrery.apiBase",
  theme: "orrery.theme",
  fleets: "orrery.fleets",
  seen: "orrery.seen",
} as const;

type UnauthorizedListener = () => void;

const unauthorizedListeners = new Set<UnauthorizedListener>();

export function onUnauthorized(listener: UnauthorizedListener): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

const memoryStore = new Map<string, string | null>();

export function safeGetItem(key: string): string | null {
  if (memoryStore.has(key)) return memoryStore.get(key) ?? null;
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

export function safeSetItem(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
    memoryStore.delete(key);
  } catch {
    memoryStore.set(key, value);
  }
}

export function safeRemoveItem(key: string): void {
  try {
    localStorage.removeItem(key);
    memoryStore.delete(key);
  } catch {
    memoryStore.set(key, null);
  }
}

export function isValidApiBase(apiBase: string): boolean {
  const trimmed = apiBase.trim();
  if (trimmed === "") return true;
  if (trimmed.includes("?") || trimmed.includes("#")) return false;
  if (trimmed.startsWith("/")) {
    if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return false;
    try {
      return new URL(trimmed, "http://localhost").origin === "http://localhost";
    } catch {
      return false;
    }
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.hash &&
      !parsed.search &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function getStoredToken(): string {
  return safeGetItem(STORAGE_KEYS.token) ?? "";
}

export function getStoredApiBase(): string {
  return safeGetItem(STORAGE_KEYS.apiBase) ?? "";
}

export function setStoredCredentials(token: string, apiBase: string): void {
  safeSetItem(STORAGE_KEYS.token, token);
  safeSetItem(STORAGE_KEYS.apiBase, apiBase);
}

export function clearStoredCredentials(): void {
  safeRemoveItem(STORAGE_KEYS.token);
  safeRemoveItem(STORAGE_KEYS.apiBase);
  safeRemoveItem(STORAGE_KEYS.fleets);
}

export function isMockToken(token: string): boolean {
  return token === "mock";
}

/** True when app runs entirely against in-memory mock backend. */
export function mockModeEnabled(): boolean {
  return import.meta.env.VITE_MOCK === "1" || isMockToken(getStoredToken());
}

/** Interface implemented by both fetch-based client and api/mock.ts. */
export interface OrreryClient {
  getMe(signal?: AbortSignal): Promise<Me>;
  getOverview(range: Range, signal?: AbortSignal): Promise<Overview>;
  getNodes(signal?: AbortSignal): Promise<NodeRow[]>;
  getNode(node: NodeKey, range: Range, signal?: AbortSignal): Promise<NodeDetail>;
  getSeries(query: SeriesQuery, signal?: AbortSignal): Promise<SeriesResponse>;
  getUsers(range: Range, seen: SeenWindow, fleet?: string, signal?: AbortSignal): Promise<UserRow[]>;
  getUser(email: string, range: Range, seen: SeenWindow, signal?: AbortSignal): Promise<UserDetail>;
  getOnline(signal?: AbortSignal): Promise<OnlineNodeUsers[]>;
}

function buildQuery(params: Record<string, string | number | boolean | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === "") continue;
    search.set(key, String(value));
  }
  const qs = search.toString();
  return qs ? `?${qs}` : "";
}

async function request<T>(path: string, signal?: AbortSignal): Promise<T> {
  const rawBase = getStoredApiBase().trim();
  if (!isValidApiBase(rawBase)) {
    throw new ApiRequestError(
      "invalid_api_base",
      "API base URL must be empty, a relative path, http://, or https://",
      0,
    );
  }
  const base = rawBase.replace(/\/+$/, "");
  const token = getStoredToken();
  const url = `${base}${path}`;

  let res: Response;
  try {
    res = await fetch(url, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      // Carries Cloudflare Access cookie when Access fronts origin.
      credentials: "include",
      signal,
    });
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiRequestError(
      "network_error",
      err instanceof Error ? err.message : "network request failed",
      0,
    );
  }

  if (!res.ok) {
    let code = "unknown_error";
    let message = `request failed with status ${res.status}`;
    try {
      const body = (await res.json()) as { error?: { code?: string; message?: string } };
      if (body.error) {
        code = body.error.code ?? code;
        message = body.error.message ?? message;
      }
    } catch {
      // response body wasn't JSON; keep generic message
    }
    if (res.status === 401 && path !== "/api/me") {
      for (const listener of unauthorizedListeners) {
        listener();
      }
    }
    throw new ApiRequestError(code, message, res.status);
  }

  try {
    return (await res.json()) as T;
  } catch (err) {
    if (err instanceof DOMException && err.name === "AbortError") throw err;
    throw new ApiRequestError("invalid_response", "Invalid response from API", 0);
  }
}

/** Real HTTP implementation of {@link OrreryClient}. */
export const httpClient: OrreryClient = {
  getMe(signal) {
    return request(`/api/me`, signal);
  },
  getOverview(range, signal) {
    return request(`/api/overview${buildQuery({ range })}`, signal);
  },
  getNodes(signal) {
    return request(`/api/nodes`, signal);
  },
  getNode(node, range, signal) {
    // Node keys are "<fleet>/<id>" routed as two path segments; keep slash literal.
    const path = node.split("/").map(encodeURIComponent).join("/");
    return request(`/api/nodes/${path}${buildQuery({ range })}`, signal);
  },
  getSeries(query, signal) {
    const { from, to, step, kind, node, fleet, type, entity, dir, agg } = query;
    return request(
      `/api/series${buildQuery({ from, to, step, kind, node, fleet, type, entity, dir, agg })}`,
      signal,
    );
  },
  getUsers(range, seen, fleet, signal) {
    return request(`/api/users${buildQuery({ range, seen, fleet })}`, signal);
  },
  getUser(email, range, seen, signal) {
    return request(`/api/users/${encodeURIComponent(email)}${buildQuery({ range, seen })}`, signal);
  },
  getOnline(signal) {
    return request(`/api/online`, signal);
  },
};
