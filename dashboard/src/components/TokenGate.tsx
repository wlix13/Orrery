import { useState, type FormEvent } from "react";
import { useAuth } from "../lib/auth";
import { useTheme } from "../lib/theme";
import { BrandMark } from "./Layout";

/** Centered gate when no token is configured. "mock" enables in-memory backend. */
export function TokenGate() {
  const { setCredentials, authError, clearAuthError, submitting } = useAuth();
  const { theme, toggleTheme } = useTheme();
  const [token, setToken] = useState("");
  const [apiBase, setApiBase] = useState("");

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!token.trim() || submitting) return;
    setCredentials(token.trim(), apiBase.trim());
  };

  const handleTokenChange = (value: string) => {
    setToken(value);
    if (authError) clearAuthError();
  };

  const handleApiBaseChange = (value: string) => {
    setApiBase(value);
    if (authError) clearAuthError();
  };

  return (
    <div className="relative flex min-h-dvh items-center justify-center bg-bg pt-[max(3.5rem,env(safe-area-inset-top))] pr-[max(1rem,env(safe-area-inset-right))] pb-[max(1rem,env(safe-area-inset-bottom))] pl-[max(1rem,env(safe-area-inset-left))]">
      <button
        type="button"
        onClick={toggleTheme}
        className="absolute top-[max(1rem,env(safe-area-inset-top))] right-[max(1rem,env(safe-area-inset-right))] inline-flex h-8 items-center justify-center rounded-lg border border-border bg-surface px-2.5 text-xs text-text-muted transition-colors hover:border-border-strong hover:text-text [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:min-w-11"
        aria-label="Toggle theme"
      >
        {theme === "dark" ? "Light" : "Dark"}
      </button>

      <form
        noValidate
        onSubmit={handleSubmit}
        className="w-full max-w-sm rounded-xl border border-border bg-surface p-5 sm:p-7"
      >
        <div className="mb-5 flex items-start gap-3">
          <BrandMark size={24} />
          <div>
            <h1 className="text-xl font-medium text-text">Orrery</h1>
            <p className="mt-1 text-sm text-text-muted">
              Fleet metrics for the Conglomerate proxy mesh. Enter a collector token, or{" "}
              <code className="rounded bg-surface-raised px-1 py-0.5 font-mono text-xs text-accent-hover">mock</code> to
              explore.
            </p>
          </div>
        </div>

        <label className="mb-3 block">
          <span className="micro-label mb-1.5 block">API token</span>
          <input
            type="password"
            autoFocus
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={token}
            onChange={(e) => handleTokenChange(e.target.value)}
            placeholder="Bearer token"
            className="w-full rounded-lg border border-border bg-bg px-3 py-2.5 font-mono text-sm text-text transition-colors focus:border-border-strong [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:text-base"
          />
        </label>

        <label className="mb-5 block">
          <span className="micro-label mb-1.5 block">API base URL</span>
          <input
            type="url"
            inputMode="url"
            autoComplete="url"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            value={apiBase}
            onChange={(e) => handleApiBaseChange(e.target.value)}
            placeholder="Same origin if empty"
            className="w-full rounded-lg border border-border bg-bg px-3 py-2.5 font-mono text-sm text-text transition-colors focus:border-border-strong [@media(pointer:coarse)]:min-h-11 [@media(pointer:coarse)]:text-base"
          />
        </label>

        {authError && (
          <div
            role="alert"
            className="mb-4 rounded-lg border border-down/30 bg-down/10 px-3 py-2 text-xs text-down"
          >
            {authError}
          </div>
        )}

        <button
          type="submit"
          disabled={!token.trim() || submitting}
          className="flex h-10 w-full items-center justify-center rounded-lg bg-primary px-3 text-sm font-medium text-primary-ink transition-opacity hover:opacity-90 disabled:cursor-not-allowed disabled:opacity-40 [@media(pointer:coarse)]:min-h-11"
        >
          {submitting ? "Checking..." : "Continue"}
        </button>
      </form>
    </div>
  );
}
