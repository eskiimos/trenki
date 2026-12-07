'use client';

import { useEffect, useState } from 'react';

/** Revalidate when the app returns to the foreground or the athlete's day changes. */
export function useDailyWorkout<T>(scope: 'quick' | 'today') {
  const [workout, setWorkout] = useState<T | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let controller: AbortController | null = null;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiresAt = 0;

    const refresh = async () => {
      if (expiresAt && Date.now() >= expiresAt) setWorkout(null);
      controller?.abort();
      const request = new AbortController();
      controller = request;
      try {
        const response = await fetch(`/api/training/current?scope=${scope}`, {
          cache: 'no-store',
          signal: request.signal,
        });
        if (response.status === 401) {
          if (!request.signal.aborted) setWorkout(null);
          return;
        }
        if (!response.ok) return;
        const data = await response.json();
        if (request.signal.aborted) return;
        expiresAt = Date.parse(data.refreshAt) || 0;
        setWorkout(expiresAt > Date.now() ? data.workout ?? null : null);
        clearTimeout(timer);
        if (expiresAt) timer = setTimeout(() => void refresh(), Math.max(1000, expiresAt - Date.now()));
      } catch {
        // Keep the latest valid result while the connection recovers.
      } finally {
        if (!request.signal.aborted) setLoading(false);
      }
    };
    const whenVisible = () => { if (!document.hidden) void refresh(); };
    const onPageShow = (event: PageTransitionEvent) => { if (event.persisted) void refresh(); };
    void refresh();
    window.addEventListener('pageshow', onPageShow);
    document.addEventListener('visibilitychange', whenVisible);
    return () => {
      controller?.abort();
      clearTimeout(timer);
      window.removeEventListener('pageshow', onPageShow);
      document.removeEventListener('visibilitychange', whenVisible);
    };
  }, [scope]);

  return { workout, loading };
}
