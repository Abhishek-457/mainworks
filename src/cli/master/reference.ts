// Concern: `mainworks lead reference` — GY-5107: a goal's reference design. The Goals page shows
// the file with Approve and Request changes; when the owner decides in chat, the Lead records the
// same history entry from here.
import { parseArgs } from 'node:util';
import { unhandled, type MasterSession } from './session.js';

export const referenceUsage = 'Use lead reference list | approve GOAL --note TEXT | changes GOAL --note TEXT';

export async function referenceCommand(session: MasterSession): Promise<unknown> {
  const { id, args, print, masterApi, masterMutation } = session;
  if (id !== 'reference') return unhandled;
  const { values, positionals } = parseArgs({ args, options: { note: { type: 'string' } }, allowPositionals: true });
  const [action, goal] = positionals;
  if (action === undefined || action === 'list') return print(await masterApi(`goal-references${goal ? `?goal=${encodeURIComponent(goal)}` : ''}`));
  if ((action !== 'approve' && action !== 'changes') || !goal) throw new Error(referenceUsage);
  const decision = action === 'approve' ? 'approved' : 'changes-requested';
  if (decision === 'changes-requested' && !values.note) throw new Error('Say what should change: lead reference changes GOAL --note TEXT');
  return print(await masterMutation('goal-references', { goal, decision, note: values.note ?? '' }));
}
