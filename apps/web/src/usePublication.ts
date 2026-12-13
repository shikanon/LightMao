import { useState, useEffect } from 'react';
import { api } from './api';

// Older servers have no publications feature. Do not request unsupported routes.
export function usePublication<T extends { revision: number; items: unknown[] }>(
  path: string,
  enabled: boolean,
  interval: number,
) {
  const [data, setData] = useState<T>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    let revision = -1,
      loading = false;
    const refresh = async () => {
      if (loading || controller.signal.aborted) return;
      loading = true;
      try {
        const next = await api<T>(path + '?since=' + revision, { signal: controller.signal });
        if (controller.signal.aborted) return;
        if (Array.isArray(next.items) && revision !== next.revision) {
          setData(next);
          revision = next.revision;
        }
        setFailed(false);
      } catch {
        if (!controller.signal.aborted) setFailed(true);
      } finally {
        loading = false;
      }
    };
    void refresh();
    const timer = setInterval(refresh, interval);
    window.addEventListener('focus', refresh);
    return () => {
      clearInterval(timer);
      window.removeEventListener('focus', refresh);
      controller.abort();
    };
  }, [path, enabled, interval, attempt]);
  return { data: enabled ? data : undefined, failed, retry: () => retry((n) => n + 1) };
}
