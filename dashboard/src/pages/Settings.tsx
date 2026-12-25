import { useEffect, useRef, useState, type FormEvent } from "react";
import { useAuth } from "../lib/auth";
import { useTheme } from "../lib/theme";
import { isMockToken, isValidApiBase } from "../api/client";
import type { Overview } from "../api/types";
import { Panel } from "../components/Panel";

const forcedMock = import.meta.env.VITE_MOCK === "1";

async function probeOverview(apiBase: string, token: string, signal: AbortSignal): Promise<Overview> {
  if (forcedMock || isMockToken(token)) {
    const { mockClient } = await import("../api/mock");
    return mockClient.getOverview("1h");
  }
  if (!isValidApiBase(apiBase)) {
    throw new Error("Invalid API base URL");
  }
  const base = apiBase.replace(/\/+$/, "");
  const res = await fetch(`${base}/api/overview?range=1h`, {
    headers: token ? { Authorization: `Bearer ${token}` } : {},
    credentials: "include",
    signal,
  });
  if (!res.ok) {
    let message = `Request failed with status ${res.status}`;
    try {
      const body = (await res.json()) as { error?: { message?: string } };
      if (body.error?.message) message = body.error.message;
    } catch {
      // keep generic status message
    }
    throw new Error(message);
  }
  return (await res.json()) as Overview;
}

export default function Settings() {
  const { token, apiBase, setCredentials, isMock } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [tokenInput, setTokenInput] = useState(token);
  const [apiBaseInput, setApiBaseInput] = useState(apiBase);
  const [saved, setSaved] = useState(false);
  const [health, setHealth] = useState<string | null>(null);
  const [healthOk, setHealthOk] = useState<boolean | null>(null);
  const [checking, setChecking] = useState(false);
  const savedTimerRef = useRef<number | null>(null);
  const probeAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      probeAbortRef.current?.abort();
    };
  }, []);

  const handleSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const nextToken = tokenInput.trim();
    const nextBase = apiBaseInput.trim();
    if (!isValidApiBase(nextBase)) {
      setSaved(false);
      setHealthOk(false);
      setHealth("Invalid API base URL - use a relative path starting with / or an http(s) URL");
      return;
    }

    probeAbortRef.current?.abort();
    const controller = new AbortController();
    probeAbortRef.current = controller;

    setCredentials(nextToken, nextBase);
    setSaved(true);
    if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    savedTimerRef.current = window.setTimeout(() => setSaved(false), 2000);

    setChecking(true);
    setHealth(null);
    setHealthOk(null);
    try {
      const ov = await probeOverview(nextBase, nextToken, controller.signal);
      if (controller.signal.aborted) return;
      setHealthOk(true);
      setHealth(`Connected - ${ov.nodes.up}/${ov.nodes.total} nodes up, ${ov.online_users} online`);
    } catch (err) {
      if (controller.signal.aborted) return;
      setHealthOk(false);
      setHealth(err instanceof Error ? err.message : "API check failed");
    } finally {
      if (probeAbortRef.current === controller) {
        probeAbortRef.current = null;
        setChecking(false);
      }
    }
  };

  return (
    <div className="flex max-w-xl flex-col gap-6">
      <div>
        <h1 className="page-title">Settings</h1>
        <p className="text-xs text-text-muted">API connection and appearance, stored locally in this browser</p>
      </div>

      <Panel title="API connection">
        <form onSubmit={handleSubmit} noValidate className="flex flex-col gap-4">
          <label className="block">
            <span className="micro-label mb-1 block">API token</span>
            <input
              type="password"
              value={tokenInput}
              onChange={(e) => setTokenInput(e.target.value)}
              placeholder="Bearer token (or 'mock')"
              autoComplete="off"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="w-full rounded-lg border border-border bg-surface-raised px-3 py-2.5 font-mono text-base text-text focus:border-accent lg:text-sm [@media(pointer:coarse)]:min-h-11"
            />
            {isMock && <span className="mt-1 block text-xs text-accent-hover">Mock mode active</span>}
          </label>

          <label className="block">
            <span className="micro-label mb-1 block">API base URL</span>
            <input
              type="url"
              inputMode="url"
              value={apiBaseInput}
              onChange={(e) => setApiBaseInput(e.target.value)}
              placeholder="Same origin if empty"
              autoComplete="url"
              autoCorrect="off"
              autoCapitalize="none"
              spellCheck={false}
              className="w-full rounded-lg border border-border bg-surface-raised px-3 py-2.5 font-mono text-base text-text focus:border-accent lg:text-sm [@media(pointer:coarse)]:min-h-11"
            />
          </label>

          <div className="flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={checking}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-ink transition-opacity hover:opacity-90 disabled:opacity-50 [@media(pointer:coarse)]:min-h-11"
            >
              {checking ? "Checking..." : "Save"}
            </button>
            {saved && <span role="status" className="text-xs text-up">Saved</span>}
          </div>

          {health && <p role="status" className={`text-xs ${healthOk ? "text-up" : "text-down"}`}>{health}</p>}
        </form>
      </Panel>

      <Panel title="Appearance">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <div className="text-sm text-text">Theme</div>
            <div className="text-xs text-text-muted">{theme === "dark" ? "Dark" : "Light"}</div>
          </div>
          <button
            type="button"
            onClick={toggleTheme}
            className="rounded-lg border border-border px-3 py-1.5 text-sm text-text-muted transition-colors hover:bg-surface-hover hover:text-text [@media(pointer:coarse)]:min-h-11"
          >
            Switch to {theme === "dark" ? "light" : "dark"}
          </button>
        </div>
      </Panel>
    </div>
  );
}
