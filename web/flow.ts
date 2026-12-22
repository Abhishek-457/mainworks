import type { Dashboard } from './pages/dashboard';
import type { FlowAnswer, FlowReport } from '../src/server/flow';

let reading: { api: Dashboard['api']; answer: Promise<FlowAnswer | null | undefined> } | null = null;

/**
 * GY-5576: GET /api/flow, one read at a time for the whole page. The top bar and the page read it on their own clocks, and a read
 * asked while one is in flight shares its answer, so a merge never starts a second beside it. A read gives up after 15 s.
 */
export function readFlow(api: Dashboard['api']): Promise<FlowAnswer | null | undefined> {
  if (reading?.api !== api) {
    const mine: NonNullable<typeof reading> = reading = { api, answer: api('flow', undefined, AbortSignal.timeout(15_000)).finally(() => { if (reading === mine) reading = null; }) };
  }
  return reading.answer;
}

/**
 * GY-5456: GET /api/flow as a page reads it. The server answers its stored report with its age and never
 * computes in the read; until it has stored one it answers `measured: false`, which reads here as a failed
 * read, so the page keeps its last report and reads again.
 */
export function flowReport(api: Dashboard['api']): Promise<FlowReport> {
  return readFlow(api).then((body): FlowReport => {
    if (!body || 'measured' in body) throw new Error('Goal merges are not measured yet');
    return body;
  });
}
