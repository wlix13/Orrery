// Fires `onTick` on interval while tab is visible and once on return after
// cooldown so rapid tab switches do not burst requests.

import { useEffect, useRef } from "react";

const VISIBILITY_COOLDOWN_MS = 5000;

export function useAutoRefresh(onTick: () => void, intervalMs: number, enabled = true): void {
  const onTickRef = useRef(onTick);
  onTickRef.current = onTick;
  const lastTickAtRef = useRef(Date.now());

  useEffect(() => {
    if (!enabled) return;

    const id = window.setInterval(() => {
      if (document.hidden) return;
      lastTickAtRef.current = Date.now();
      onTickRef.current();
    }, intervalMs);

    const onVisibility = () => {
      if (document.hidden) return;
      const now = Date.now();
      if (now - lastTickAtRef.current < VISIBILITY_COOLDOWN_MS) return;
      lastTickAtRef.current = now;
      onTickRef.current();
    };
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.clearInterval(id);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [intervalMs, enabled]);
}
