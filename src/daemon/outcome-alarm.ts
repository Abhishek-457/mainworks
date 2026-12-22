// Concern: GY-5661 — once a day, each outcome number past its master-config limit wakes the Lead once, with the number,
// the limit and up to three worst items. The comparison runs on the first flow read of each UTC day and stands all day.
import type { OutcomeReading } from '../outcome-limits.js';
import type { MasterSessionState } from './state.js';
import type { MasterCause } from './master-stalled-delivery.js';

const outcomeAlarmPrefix = 'outcome-limit:';
const advice: Record<OutcomeReading['name'], string> = {
  mergeToLive: 'Find what holds merges back from going live and fix it.',
  redMain: 'Find what keeps main red and file its root fix ahead of new features.',
  reverts: 'Find why merged changes are reverted and tighten the check that let them through.',
  reactive: 'Find what keeps breaking and file its root fix ahead of new features.',
};
const alarmText = (reading: OutcomeReading) =>
  `${reading.label}: ${reading.value}${reading.unit} over the last 24 hours, past its limit of ${reading.limit}${reading.unit}.${reading.worst.length ? ` Worst: ${reading.worst.slice(0, 3).join('; ')}.` : ''} ${advice[reading.name]}`;

/** The day's outcome alarms: compared on the first `readings` of each UTC day, kept on `master.outcomeAlarm`, each one cause that day. */
export function outcomeAlarmCauses(master: MasterSessionState, readings: readonly OutcomeReading[] | null | undefined, now: number): MasterCause[] {
  const day = new Date(now).toISOString().slice(0, 10);
  if (readings && master.outcomeAlarm?.day !== day)
    master.outcomeAlarm = { day, alarms: readings.filter(reading => reading.past).map(reading => ({ name: reading.name, detail: alarmText(reading) })) };
  if (master.outcomeAlarm?.day !== day) return [];
  return master.outcomeAlarm.alarms.map(alarm => ({ key: `${outcomeAlarmPrefix}${alarm.name}`, digest: day, detail: alarm.detail }));
}

/**
 * The loop's flow read (src/cli/master/loop.ts): the not-moving items, GY-5123: the Overview's bottleneck as /api/status serves it,
 * so the Lead is woken for what the owner sees, and GY-5661: the outcome readings /api/flow serves (none while it is not measured).
 */
export const leadFlowRead = (read: (path: string) => Promise<any>) => async () => {
  const [moving, status, flow] = await Promise.all(['not-moving', 'status', 'flow'].map(path => read(path).catch(() => null)));
  return moving || status ? { ...moving, bottleneck: status?.bottleneck ?? null, outcomes: flow?.outcomes ?? null } : null;
};
