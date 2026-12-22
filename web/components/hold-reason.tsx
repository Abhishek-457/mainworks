import type { ReactNode } from 'react';
import { relandHoldText } from '../../src/model/merge-queue';

/**
 * GY-5459: why an item is held behind a reverted delivery, in one sentence with that item linked once:
 * 'Held: GY-M was reverted; merges after GY-M lands again'. The link is the item's address (#GY-M), which
 * opens it; `lead` wraps the leading 'Held:' where a page sets it apart as a label.
 */
export default function HoldReason({ itemKey, lead = text => text }: { itemKey: string; lead?: (text: string) => ReactNode }) {
  const [, ...rest] = relandHoldText(itemKey).split(itemKey);
  return <span data-hold-reason data-waits-for={itemKey}>{lead('Held:')} <a href={`#${itemKey}`} onClick={event => event.stopPropagation()}>{itemKey}</a>{rest.join(itemKey)}</span>;
}
