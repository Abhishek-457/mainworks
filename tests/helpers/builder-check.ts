import type { Engine } from '../../src/engine.js';
import type { Work } from '../../src/model/work.js';

/**
 * GY-5609: a head merges only after a Builder trial check passed on it, which a Builder runs before complete. A test
 * that is not about that check submits its heads as checked ones: before a head's submission, the pass the loop's
 * host would have returned is kept on the item, as the worker-verification route keeps it.
 */
export function checkedSubmissions(engine: Engine) {
  const execute = engine.execute.bind(engine);
  engine.execute = (async (actor, command, id, input, key, context) => {
    const head = (input as { head?: unknown } | null)?.head;
    if ((command === 'submit' || command === 'resubmit') && id && typeof head === 'string') await passTrialCheck(engine, id, head);
    return execute(actor, command, id, input, key, context);
  }) as Engine['execute'];
  // A fixture handing the control plane its own observation of a head stands for that head's submission.
  const observe = engine.observe.bind(engine);
  engine.observe = (async (id: string, ...rest: unknown[]) => {
    const observation = rest[1] as { source?: string; candidate?: { sha?: string } } | undefined;
    if (observation?.source === 'control-plane' && observation.candidate?.sha) await passTrialCheck(engine, id, observation.candidate.sha);
    return (observe as (...args: unknown[]) => unknown)(id, ...rest);
  }) as Engine['observe'];
}

/** Keep a passing Builder trial check of `head` on item `id`. */
export async function passTrialCheck(engine: Engine, id: string, head: string) {
  await engine.store.pool.query(`UPDATE work_items SET document = jsonb_set(document, '{passedTrialCheck}', $2::jsonb) WHERE id::text = $1 OR document->>'key' = $1`,
    [id, JSON.stringify({ head, host: 'test', at: new Date().toISOString() } satisfies NonNullable<Work['passedTrialCheck']>)]);
}
