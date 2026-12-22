import { useEffect, useRef, useState } from 'react';

export interface CopyClickEvent {
  preventDefault(): void;
  stopPropagation(): void;
}

/** Write `text` to the system clipboard; returns false when unavailable or denied. */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator === 'undefined' || !navigator.clipboard?.writeText) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/** Click handler for a task key badge: stops parent navigation/dismissal, copies the key, and briefly shows 'Copied'. */
export async function handleTaskKeyClick(
  event: CopyClickEvent,
  itemKey: string,
  setCopied: (copied: boolean) => void,
  timer: { current: ReturnType<typeof setTimeout> | null },
  resetMs = 1500,
): Promise<boolean> {
  event.preventDefault();
  event.stopPropagation();
  const ok = await copyText(itemKey);
  if (!ok) return false;
  setCopied(true);
  if (timer.current) clearTimeout(timer.current);
  timer.current = setTimeout(() => setCopied(false), resetMs);
  return true;
}

/** A task's key (GY-N) rendered as a compact one-click copy button beside its title. */
export default function TaskKey({ itemKey }: { itemKey: string }) {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  return <button
    type="button"
    className={`task-key mono${copied ? ' copied' : ''}`}
    data-task-key={itemKey}
    data-copied={copied ? 'true' : undefined}
    aria-label={copied ? `Copied ${itemKey}` : `Copy ${itemKey}`}
    title={copied ? 'Copied' : `Copy ${itemKey}`}
    onClick={event => { void handleTaskKeyClick(event, itemKey, setCopied, timer); }}
  >{copied ? 'Copied' : itemKey}</button>;
}
