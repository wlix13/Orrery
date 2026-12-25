// Shared data-fetching hook: tracks loading/error state and re-fetches on
// dependency changes or `refresh()`. Only initial fetch sets `loading`.

import { useCallback, useEffect, useRef, useState } from "react";

export interface AsyncState<T> {
  data: T | null;
  loading: boolean;
  /** True while non-initial fetch is in flight. */
  refreshing: boolean;
  /** True when `data` matches the current `deps` snapshot. */
  isCurrent: boolean;
  error: string | null;
  refresh: () => void;
}

export function useApiData<T>(
  fetcher: (signal: AbortSignal) => Promise<T>,
  deps: unknown[],
): AsyncState<T> {
  const [data, setData] = useState<T | null>(null);
  const [dataDeps, setDataDeps] = useState<unknown[] | null>(null);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [errorDeps, setErrorDeps] = useState<unknown[] | null>(null);
  const [nonce, setNonce] = useState(0);
  const hasLoadedRef = useRef(false);
  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  useEffect(() => {
    const controller = new AbortController();
    const depsSnapshot = deps.slice();
    if (!hasLoadedRef.current) {
      setLoading(true);
    } else {
      setRefreshing(true);
    }

    fetcherRef
      .current(controller.signal)
      .then((result) => {
        if (controller.signal.aborted) return;
        hasLoadedRef.current = true;
        setData(result);
        setDataDeps(depsSnapshot);
        setError(null);
        setErrorDeps(null);
        setLoading(false);
        setRefreshing(false);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        setError(err instanceof Error ? err.message : "Request failed");
        setErrorDeps(depsSnapshot);
        setLoading(false);
        setRefreshing(false);
      });

    return () => {
      controller.abort();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [...deps, nonce]);

  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  const depsMatch = (snapshot: unknown[] | null) =>
    snapshot !== null &&
    snapshot.length === deps.length &&
    snapshot.every((d, i) => Object.is(d, deps[i]));
  const isCurrent = data !== null && depsMatch(dataDeps);
  const currentError = error !== null && depsMatch(errorDeps) ? error : null;

  return { data, loading, refreshing, isCurrent, error: currentError, refresh };
}
