"use client";

import { useCallback, useEffect, useRef } from "react";

const POLL_MS = 5_000;

/**
 * Runs `load` now, then `ms` after each run finishes while the page is visible, and again when it
 * becomes visible. Returns `refresh`, which runs it at once (or right after a run in progress).
 * `load` handles its own errors; one that throws anyway is ignored until the next run.
 */
export function usePolling(
  load: () => Promise<void>,
  ms = POLL_MS,
): () => void {
  const latest = useRef(load);
  useEffect(() => {
    latest.current = load;
  });
  const refreshRef = useRef(() => {});

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let running = false;
    let again = false;
    let stopped = false;
    const run = async (): Promise<void> => {
      if (stopped) return;
      if (running) {
        again = true;
        return;
      }
      running = true;
      clearTimeout(timer);
      try {
        await latest.current();
      } catch {
        // load reports its own errors.
      } finally {
        running = false;
      }
      if (again) {
        again = false;
        return run();
      }
      if (!stopped && document.visibilityState === "visible")
        timer = setTimeout(() => void run(), ms);
    };
    const onVisible = () => {
      if (document.visibilityState === "visible") void run();
    };
    refreshRef.current = () => void run();
    void run();
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      stopped = true;
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ms]);

  return useCallback(() => refreshRef.current(), []);
}
