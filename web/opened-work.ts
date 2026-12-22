import { useEffect, useState, type RefObject } from 'react';
import type { Work } from '../src/model';
import { isSummary } from '../src/model/work-summary';

/**
 * A compact or absent item is read in full when opened, then refreshed when its revision changes.
 * Keep the last successful details while a refresh is in flight; a failed refresh shows its error.
 */
export function useOpenedWork(work: Work[], selected: string | null, token: string, api: (path: string) => Promise<any>, sessionEpoch: RefObject<number>, setError: (message: string) => void, observedAt: number): Work | undefined {
  const [opened, setOpened] = useState<Work | null>(null);
  const listed = work.find(w => w.id === selected);
  const summarized = !listed || isSummary(listed);
  useEffect(() => {
    let active = true; const epoch = sessionEpoch.current;
    setOpened(previous => previous?.id === selected ? previous : null);
    if (selected && summarized) void api(`work/${selected}`).then(document => { if (active && epoch === sessionEpoch.current) setOpened(document); }, e => { if (active && epoch === sessionEpoch.current) setError(e.message); });
    return () => { active = false; };
  }, [selected, summarized, listed?.revision, listed ? null : observedAt, token]);
  return summarized ? (opened?.id === selected ? opened : undefined) : listed;
}
