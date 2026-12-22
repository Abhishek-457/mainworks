import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { Work } from '../../src/model.js';

/**
 * Seed `count` work items in one write: the rows engine create writes (work_items, whose trigger
 * fills work_index, and the item's create event), cloned from a document engine create stored.
 * Each clone gets its own id, number, key, title and description; the rest, and its create
 * event's actor and details, are the template's.
 */
export async function bulkSeedWork(pool: pg.Pool, template: Work, count: number, vary: (i: number) => { title: string; description: string }) {
  const { actor, details } = (await pool.query(`SELECT actor, payload->'details' AS details FROM events WHERE work_id = $1 AND kind = 'create'`, [template.id])).rows[0];
  const numbers = (await pool.query(`SELECT nextval(pg_get_serial_sequence('work_items','number')) AS n FROM generate_series(1, $1)`, [count])).rows.map(r => Number(r.n));
  const documents = numbers.map((number, i) => {
    const key = `GY-${number}`;
    const gates = template.gates.map(gate => 'verdict' in gate && gate.verdict ? { ...gate, verdict: { ...gate.verdict, inputs: { ...gate.verdict.inputs, key } } } : gate);
    const varied = vary(i);
    return { number, work: { ...template, ...varied, id: randomUUID(), key, gates }, details: { ...details, ...varied } };
  });
  const inserted = await pool.query(`WITH seeded AS (
      INSERT INTO work_items(id, number, document)
      SELECT (d->'work'->>'id')::uuid, (d->>'number')::bigint, d->'work' FROM jsonb_array_elements($1::jsonb) d
      RETURNING id, document)
    INSERT INTO events(work_id, actor, kind, payload)
    SELECT s.id, $2, 'create', jsonb_build_object('work', s.document, 'details', d->'details')
    FROM seeded s JOIN jsonb_array_elements($1::jsonb) d ON (d->'work'->>'id')::uuid = s.id RETURNING work_id`, [JSON.stringify(documents), actor]);
  return inserted.rowCount;
}
