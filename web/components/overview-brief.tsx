import type { Work } from '../../src/model';
import { openHumanOnly, type HumanRequestRow } from '../../src/model/human-request';
import type { Bottleneck } from '../../src/model/overview-bottleneck';
import { friendlyName } from '../fun';

/** The open decisions only a person can make, longest waiting first: the server's list, or the work's own when status has none. */
export const humanOnlyRows = (work: readonly Work[], status: any, now: number): HumanRequestRow[] =>
  [...(status?.humanOnly ?? openHumanOnly(work.map(item => ({ work: item })), now))].sort((a, b) => b.waitedMs - a.waitedMs);

/** Who recovers the bottleneck, as the page names them. */
export const bottleneckOwner = (bottleneck: Bottleneck) => bottleneck.worker ? friendlyName(bottleneck.worker) ?? bottleneck.worker : bottleneck.owner;
