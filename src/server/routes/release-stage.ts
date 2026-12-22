// Concern: Settings › Release (GY-4901). With the test stage on, the loop deploys each verified commit to the
// test stage and the live stage moves only to the commit on test once a named approver approved it. The
// two pointers live here, on commits of main, moved forward only by the control plane's own identity;
// every move and approval is appended with who, when and why.
import type pg from 'pg';
import { z } from 'zod';
import { demand, type Principal } from '../../model.js';
import { gitRunner } from '../merge-record.js';
import { defineRoutes, parseJson, type Services } from '../routes.js';

export type ReleaseStageName = 'test' | 'live';
export interface ReleaseStageSettings { enabled: boolean; testUrl: string; liveUrl: string; approvers: string[] }
export interface ReleaseStageMove { kind: ReleaseStageName | 'approve'; commit: string; by: string; why: string; at: string }
interface Check { commit: string; running: string | null; error: string | null; at: string }
export interface ReleaseStageView {
  settings: ReleaseStageSettings;
  test: ReleaseStageMove | null; live: ReleaseStageMove | null;
  /** The commit on test that live does not run yet, and its approval once one is recorded. */
  waiting: { commit: string; approval: ReleaseStageMove | null } | null;
  /** Whether the person asking may press Approve on the waiting commit. */
  canApprove: boolean;
  /** One line per stage whose running version differs from its pointer, or could not be read. */
  faults: string[];
  /** Newest first: each move and approval. */
  history: ReleaseStageMove[];
}

const off: ReleaseStageSettings = { enabled: false, testUrl: '', liveUrl: '', approvers: [] };
const sha = z.string().regex(/^[0-9a-f]{40}$/);
const address = z.string().trim().max(500).refine(value => value === '' || /^https?:\/\/[^\s]+$/.test(value), 'An address starts with http:// or https://');
const settingsSchema = z.object({ enabled: z.boolean(), testUrl: address, liveUrl: address,
  approvers: z.array(z.string().trim().min(1).max(100)).max(50) }).strict();
const short = (commit: string) => commit.slice(0, 12);
const nameOf = (actor: Principal) => actor.displayName ?? actor.id;
const isApprover = (settings: ReleaseStageSettings, actor: Principal) => actor.sessionKind === 'human'
  && settings.approvers.some(name => [actor.id, nameOf(actor)].some(own => own.toLowerCase() === name.toLowerCase()));
const control = (actor: Principal) => demand(actor.role === 'coordinator', 'Only the control plane moves the test and live stages', 403);

async function read(db: pg.Pool | pg.PoolClient) {
  const row = (await db.query('SELECT settings, checks FROM release_stage WHERE id = 1')).rows[0];
  const moves: ReleaseStageMove[] = (await db.query(`SELECT kind, commit, by, why, at FROM release_stage_log ORDER BY position DESC`)).rows
    .map(move => ({ ...move, at: move.at.toISOString() }));
  const last = (kind: ReleaseStageMove['kind']) => moves.find(move => move.kind === kind) ?? null;
  return { settings: (row?.settings ?? off) as ReleaseStageSettings, checks: (row?.checks ?? {}) as Partial<Record<ReleaseStageName, Check>>, moves, test: last('test'), live: last('live') };
}

function view(state: Awaited<ReturnType<typeof read>>, actor: Principal): ReleaseStageView {
  const { settings, checks, moves, test, live } = state;
  const pending = settings.enabled && test && test.commit !== live?.commit ? test.commit : null;
  const approval = pending ? moves.find(move => move.kind === 'approve' && move.commit === pending) ?? null : null;
  const faults = !settings.enabled ? [] : (['test', 'live'] as const).flatMap(stage => {
    const pointer = stage === 'test' ? test : live, check = checks[stage], label = stage === 'test' ? 'The test stage' : 'The live stage';
    if (!pointer || check?.commit !== pointer.commit) return [];
    if (check.error) return [`${label} did not say what it runs (${check.error}); it should run ${short(pointer.commit)}.`];
    return check.running && pointer.commit.startsWith(check.running) ? [] : [`${label} runs ${short(check.running ?? 'nothing')}, not ${short(pointer.commit)}.`];
  });
  return { settings, test, live, waiting: pending ? { commit: pending, approval } : null, canApprove: !!pending && !approval && isApprover(settings, actor), faults, history: moves.slice(0, 20) };
}

/** Whether `ancestor` is `commit` or one of its ancestors in the control plane's checkout. */
const contains = async (services: Services, ancestor: string, commit: string) =>
  (await gitRunner(services.engine)(['merge-base', '--is-ancestor', ancestor, commit])).status === 0;

/** Moves one pointer forward to a commit on main; a move to where it already is records nothing. */
async function move(services: Services, actor: Principal, input: { stage: ReleaseStageName; commit: string; why: string }) {
  control(actor);
  const pool = services.engine.store.pool, before = await read(pool);
  demand(before.settings.enabled, 'Turn the test stage on in Settings › Release first', 409);
  const main = `refs/remotes/origin/${services.engine.baseBranch}`;
  demand(await contains(services, input.commit, main), `${short(input.commit)} is not on ${services.engine.baseBranch}; the stages only run commits on ${services.engine.baseBranch}`, 409);
  const current = before[input.stage];
  if (current?.commit === input.commit) return view(before, actor);
  demand(!current || await contains(services, current.commit, input.commit), `The ${input.stage} stage moves forward only: ${short(input.commit)} does not come after ${short(current?.commit ?? '')}`, 409);
  if (input.stage === 'live') {
    demand(before.test?.commit === input.commit, `The live stage only takes the commit on the test stage, ${short(before.test?.commit ?? 'none')}`, 409);
    demand(before.moves.some(entry => entry.kind === 'approve' && entry.commit === input.commit), `${short(input.commit)} has no approval yet`, 409);
  }
  return services.engine.store.transaction(async db => {
    await db.query('SELECT 1 FROM release_stage WHERE id = 1 FOR UPDATE');
    const now = await read(db);
    demand(now[input.stage]?.commit === current?.commit, `The ${input.stage} stage moved meanwhile; read it again`, 409);
    await db.query('INSERT INTO release_stage_log(kind, commit, by, why) VALUES ($1, $2, $3, $4)', [input.stage, input.commit, actor.id, input.why]);
    return view(await read(db), actor);
  });
}

export const releaseStageRoutes = defineRoutes('release-stage', [
  { method: 'GET', path: '/api/release-stage', async handle({ actor, services }) { return view(await read(services.engine.store.pool), actor); } },
  { method: 'POST', path: '/api/release-stage/settings', async handle(context) {
    demand(context.actor.role === 'admin' && context.actor.sessionKind === 'human', 'Only the owner changes the Release settings, signed in on the dashboard', 403);
    const settings = settingsSchema.parse(await parseJson(context, 20_000));
    if (settings.enabled) {
      demand(settings.testUrl && settings.liveUrl, 'Enter the test and the live address to turn the test stage on', 422);
      demand(settings.approvers.length, 'Name at least one person who may approve', 422);
    }
    const pool = context.services.engine.store.pool;
    await pool.query(`INSERT INTO release_stage(id, settings, updated_at) VALUES (1, $1, now())
      ON CONFLICT (id) DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`, [JSON.stringify(settings)]);
    return view(await read(pool), context.actor);
  } },
  { method: 'POST', path: '/api/release-stage/approve', async handle(context) {
    const { commit } = z.object({ commit: sha }).strict().parse(await parseJson(context, 2_000));
    const pool = context.services.engine.store.pool, state = await read(pool), waiting = view(state, context.actor).waiting;
    demand(isApprover(state.settings, context.actor), 'Only a person named under Who may approve can approve', 403);
    demand(waiting?.commit === commit, `Nothing on the test stage waits at ${short(commit)}`, 409);
    if (!waiting!.approval) await pool.query('INSERT INTO release_stage_log(kind, commit, by, why) VALUES ($1, $2, $3, $4)', ['approve', commit, nameOf(context.actor), 'Approved for the live stage']);
    return view(await read(pool), context.actor);
  } },
  { method: 'POST', path: '/api/release-stage/move', async handle(context) {
    const input = z.object({ stage: z.enum(['test', 'live']), commit: sha, why: z.string().trim().min(1).max(300) }).strict().parse(await parseJson(context, 2_000));
    return move(context.services, context.actor, input);
  } },
  // The loop's read, and after each deploy its reading of what the stage runs.
  { method: 'POST', path: '/api/release-stage/loop', async handle(context) {
    control(context.actor);
    const input = z.object({ check: z.object({ stage: z.enum(['test', 'live']), commit: sha, running: z.string().max(64).nullable(), error: z.string().max(300).nullable() }).strict().optional() }).strict()
      .parse(await parseJson(context, 4_000));
    const pool = context.services.engine.store.pool;
    if (input.check) {
      const { stage, ...check } = input.check;
      await pool.query(`INSERT INTO release_stage(id, settings, checks) VALUES (1, $1, jsonb_build_object($2::text, $3::jsonb))
        ON CONFLICT (id) DO UPDATE SET checks = release_stage.checks || jsonb_build_object($2::text, $3::jsonb)`, [JSON.stringify(off), stage, JSON.stringify({ ...check, at: new Date().toISOString() })]);
    }
    return view(await read(pool), context.actor);
  } },
]);
