// Persists last SeenWindow choice across Users and UserDetail pages.

import { useCallback, useState } from "react";
import type { SeenWindow } from "../api/types";
import { STORAGE_KEYS } from "../api/client";

const SEEN_OPTIONS: SeenWindow[] = ["1h", "6h", "24h"];

function readStoredSeen(): SeenWindow {
  try {
    const stored = localStorage.getItem(STORAGE_KEYS.seen);
    if (stored && (SEEN_OPTIONS as string[]).includes(stored)) {
      return stored as SeenWindow;
    }
  } catch {
    // private mode / blocked storage
  }
  return "24h";
}

export function useStoredSeen(): [SeenWindow, (next: SeenWindow) => void] {
  const [seen, setSeenState] = useState<SeenWindow>(readStoredSeen);

  const setSeen = useCallback((next: SeenWindow) => {
    setSeenState(next);
    try {
      localStorage.setItem(STORAGE_KEYS.seen, next);
    } catch {
      // storage unavailable
    }
  }, []);

  return [seen, setSeen];
}
