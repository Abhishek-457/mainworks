import { useEffect, useRef } from 'react';
import type { Dashboard } from './pages/dashboard';

/**
 * GY-5576: reads `path` when it changes and again on each new `merges`, but never beside a read of it still in flight: a merge
 * during one reads once more after it lands, since it may have been answered before that merge (as `poll`'s `now()` does).
 * A null path reads nothing. Only answers for the path last rendered reach `onRead`/`onFail`.
 */
export function useReadOnMerge<T>(api: Dashboard['api'], path: string | null, merges: string, onRead: (value: T) => void, onFail: (error: Error) => void) {
  const latest = useRef({ path, onRead, onFail });
  latest.current = { path, onRead, onFail };
  const flight = useRef<{ path: string; again: boolean } | null>(null);
  useEffect(() => () => { latest.current.path = null; }, []);
  useEffect(() => {
    if (path === null) return;
    if (flight.current?.path === path) { flight.current.again = true; return; }
    const run = () => {
      const mine = flight.current = { path, again: false };
      const current = () => latest.current.path === path ? latest.current : null;
      void api(path).then((value: T) => current()?.onRead(value), (error: Error) => current()?.onFail(error)).finally(() => {
        if (flight.current !== mine) return;
        flight.current = null;
        if (mine.again && current()) run();
      });
    };
    run();
  }, [api, path, merges]);
}
