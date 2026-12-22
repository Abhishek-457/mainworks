// Concern: GY-3399 — lessons become code. A master lesson the master marked mechanically
// enforceable (`master lesson add TEXT --enforceable`, also how it records a repeated rework reason
// a reviewer keeps judging) gets one item that turns it into a lint rule, type or test; once that
// item is delivered the lesson leaves every prompt, and the removal counts toward "gates removed
// this week" beside the batch gate's reverts this week.
import type { Work } from './work.js';
import type { z } from 'zod';
import type { removedGateSchema } from '../model-boundary/project-memory.js';
import { masterLessons, type MemoryNit, type MemoryNote, type ProjectMemory } from './project-memory.js';

export type RemovedGate = z.infer<typeof removedGateSchema>;
const weekMs = 7 * 24 * 3_600_000;
const retainedRemovedGates = 100;
/** GY-5235: distinct items on which the same nit must appear before filing one automatic-check item. */
export const repeatedNitThreshold = 3;

/** The enforceable lessons that have no item yet. */
export const lessonsToFile = (memory: ProjectMemory) => masterLessons(memory).filter(lesson => lesson.enforceable && !lesson.filedAs);

/** GY-5235: repeated nits that have reached the threshold and have no check item yet. */
export const nitsToFile = (memory: ProjectMemory) =>
  (memory.nits ?? []).filter(nit => !nit.filedAs && !nit.enforcedAt && nit.items.length >= repeatedNitThreshold);

/** GY-5235: the item that turns one repeated nit into an automatic check in npm test. */
export const nitCheckItem = (nit: MemoryNit) => {
  const where = nit.area ? ` in ${nit.area}` : '';
  const trigger = nit.items.slice(0, repeatedNitThreshold);
  return {
    title: `Nit to check${where}: ${nit.text}`.slice(0, 200),
    type: 'chore' as const,
    priority: 2,
    dependencies: [],
    description: `The same review nit${where} was recorded on ${trigger.length} items (${trigger.join(', ')}): "${nit.text}". Encode it as a fast deterministic check that runs in npm test (a lint rule, import or layer rule, or structural test) so builders catch it in their own loop. Once this item is delivered the loop stops recording this nit (id ${nit.id}).`,
    why: 'Recurring review nits become automatic checks so the same design problem stops recurring across merges.',
    simplest: 'The smallest deterministic lint rule, type or structural test in npm test that catches this nit; nothing else changes.',
    criteria: [
      { id: 'AC-1', text: `An automatic check in npm test enforces this nit${where} and fails when it is broken: ${nit.text}`.slice(0, 500), proofs: [`unit:nit-${nit.id.slice(0, 8).toLowerCase()}-enforced`] },
      { id: 'AC-2', text: 'The app still serves its smoke case', proofs: ['e2e:smoke'] },
    ],
    reason: 'Filed by the master loop: a review nit recorded three times becomes an automatic check (GY-5235)',
  };
};

/** GY-5235: marks each filed nit whose check item the snapshot shows delivered as enforced; returns those nits. */
export function markDeliveredNitChecks(memory: ProjectMemory, work: readonly Work[], now: number): MemoryNit[] {
  const delivered = new Set(work.filter(item => item.stage === 'done' && !item.closure && (item.delivery?.mergedAt || item.observation?.merged)).map(item => item.key));
  const enforced = (memory.nits ?? []).filter(nit => nit.filedAs && !nit.enforcedAt && delivered.has(nit.filedAs));
  for (const nit of enforced) nit.enforcedAt = new Date(now).toISOString();
  return enforced;
}

/** The item that turns one lesson into code. */
export const lessonCodeItem = (lesson: MemoryNote) => ({
  title: `Lesson to code: ${lesson.text}`.slice(0, 200), type: 'chore' as const, priority: 2, dependencies: [],
  description: `The master marked this lesson mechanically enforceable: "${lesson.text}". Today an agent reads it in every prompt and a reviewer judges it by hand. Enforce it in code instead — a lint rule, a type or a test that fails when it is broken — so it no longer needs to be said. Once this item is delivered the loop removes the lesson (id ${lesson.id}).`,
  why: 'One less rule for agents to remember and reviewers to judge by hand: the code enforces it.',
  simplest: 'The smallest lint rule, type or test that fails when the lesson is broken; nothing else changes.',
  criteria: [{ id: 'AC-1', text: `A lint rule, type or test enforces the lesson and fails when it is broken: ${lesson.text}`.slice(0, 500), proofs: [`unit:lesson-${lesson.id.slice(0, 8).toLowerCase()}-enforced`] },
    { id: 'AC-2', text: 'The app still serves its smoke case', proofs: ['e2e:smoke'] }],
  reason: 'Filed by the master loop: a lesson marked mechanically enforceable becomes code (GY-3399)',
});

/** Removes each filed lesson whose item the snapshot shows delivered, recording the removal; returns the removals. */
export function removeDeliveredLessons(memory: ProjectMemory, work: readonly Work[], now: number): RemovedGate[] {
  const delivered = new Set(work.filter(item => item.stage === 'done' && !item.closure && (item.delivery?.mergedAt || item.observation?.merged)).map(item => item.key));
  const removed = masterLessons(memory).filter(lesson => lesson.filedAs && delivered.has(lesson.filedAs))
    .map(lesson => ({ id: lesson.id, text: lesson.text, key: lesson.filedAs!, at: new Date(now).toISOString() }));
  if (!removed.length) return [];
  const gone = new Set(removed.map(entry => entry.id));
  memory.notes = memory.notes.filter(note => !gone.has(note.id));
  const recorded = new Set((memory.removedGates ?? []).map(entry => entry.id));
  memory.removedGates = [...memory.removedGates ?? [], ...removed.filter(entry => !recorded.has(entry.id))].slice(-retainedRemovedGates);
  return removed;
}

/** The gates removed in the seven days before `now`, newest first. */
const gatesRemovedThisWeek = (memory: Pick<ProjectMemory, 'removedGates'> | null | undefined, now: number) =>
  (memory?.removedGates ?? []).filter(entry => now - Date.parse(entry.at) < weekMs).reverse();

/** The batch gate's reverts in the seven days before `now`, newest first. */
const revertsThisWeek = (record: { reverts?: { item: string; at: string }[] } | null | undefined, now: number) =>
  (record?.reverts ?? []).filter(entry => now - Date.parse(entry.at) < weekMs).reverse();

/** What master status and the dashboard header show: the week's reverts beside the week's removed gates, each naming its items. */
export const thisWeek = (memory: Pick<ProjectMemory, 'removedGates'> | null | undefined, record: { reverts?: { item: string; at: string }[] } | null | undefined, now: number) => {
  const reverts = revertsThisWeek(record, now), gates = gatesRemovedThisWeek(memory, now);
  return { reverts: reverts.length, revertedItems: [...new Set(reverts.map(entry => entry.item))], gatesRemoved: gates.length, gatesRemovedItems: [...new Set(gates.map(entry => entry.key))] };
};
export type ThisWeek = ReturnType<typeof thisWeek>;
