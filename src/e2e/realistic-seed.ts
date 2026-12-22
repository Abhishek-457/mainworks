// GY-5264: the one realistic seed every reviewer screenshot renders against, so bugs that need real
// volumes show before the owner sees them. Its shape is measured from the live install — counts and
// string lengths only (e2e/realistic-seed-profile.json, by scripts/realistic-seed-profile.mjs) — and
// never falls below what e2e/cases/realistic-seed.json names: 5,000 closed items, 40 open items, 5
// Caretaker faults and titles at the 200-character limit. It is built once into its own template
// cluster beside the migrated one (src/e2e/warm-postgres.ts) and restored with `CREATE DATABASE …
// TEMPLATE`, a file copy that takes well under a second (src/e2e/realistic-seed-server.ts).
//
// One delivered item, one closed item and every open item are written by the engine's own commands —
// create, ready, hold, claim, workspace, submit, blocked, evidence, close and the merge writer's
// ledger — as the routes call them. The other closed items are copies of those two, each with its
// own key, title, goal, type and times over the install's span, written in batches (the commands
// would take minutes for 5,000) and without events, which no board reads: a copy's history starts at
// its first save. The template stays small that way, and its restore under 2 s. No real title, name
// or text is in the seed: its words are a made-up shop's, laid out to the measured lengths.
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Engine } from '../engine.js';
import { closeWork } from '../server/close.js';
import { recordMergeEvent } from '../server/merge-record.js';
import type { Services } from '../server/routes.js';
import { sreFaultItem } from '../daemon/control-plane.js';
import { repositoryPolicy, setRepositoryPolicy } from '../model-boundary/repository-policy.js';
import type { Observation, Principal, Work } from '../model.js';
import { Store } from '../store.js';
import { serveSeed as serve, startSeededPostgres as startPostgres, type SeedTemplate } from './realistic-seed-server.js';

export { serveSeeded } from './realistic-seed-server.js';

type Lengths = { p50: number; p90: number; p99: number };
/** The seed's shape as scripts/realistic-seed-profile.mjs measured it from a live install. */
export interface SeedProfile {
  measuredOn: string;
  done: { delivered: number; obsolete: number; duplicate: number; superseded: number };
  open: { backlog: number; ready: number; build: number; review: number };
  types: { bug: number; chore: number; feature: number };
  faults: { open: number; caretaker: number };
  goals: { all: number; open: number; withGoal: { done: number; open: number } };
  pace: { spanDays: number; lastWeekPerDay: number };
  lengths: { title: Lengths; openTitle: Lengths; why: Lengths; description: Lengths; name: Lengths };
}
const profileText = readFileSync(new URL('../../e2e/realistic-seed-profile.json', import.meta.url), 'utf8');
const profile = JSON.parse(profileText) as SeedProfile;

const sum = (counts: Record<string, number>) => Object.values(counts).reduce((total, n) => total + n, 0);
/**
 * `counts` in the profile's proportions: totalling at least `total`, the shortfall going to the largest, or exactly `total`
 * (`exact`), where rounding's difference goes to or comes from the largest.
 */
function inProportion(counts: Record<string, number>, total: number, exact: boolean): Record<string, number> {
  const factor = exact ? total / sum(counts) : Math.max(1, total / sum(counts));
  const out = Object.fromEntries(Object.entries(counts).map(([kind, n]) => [kind, Math.round(n! * factor)])) as Record<string, number>;
  const largest = Object.keys(counts).sort((a, b) => counts[b]! - counts[a]!)[0]!, difference = total - sum(out);
  out[largest] = out[largest]! + (exact ? difference : Math.max(0, difference));
  return out;
}
/** How many done and open items a seed holds: the case's counts when unnamed, or a smaller store of the same shape (GY-5616: 2,000 and 15). */
export interface SeedSize { done: number; open: number }
/** What a seed holds: the profile's counts, never fewer than the case names; a sized one the same proportions at its counts. Faults are open items in the backlog. */
export function seedCountsOf(size?: SeedSize) {
  // One open item is held blocked beside the stages (the seed's `plan`), so a sized seed's stages total one fewer.
  const open = inProportion(profile.open, size ? size.open - 1 : 40, !!size) as SeedProfile['open'];
  const caretakerFaults = Math.max(size ? 1 : 5, Math.round(profile.faults.caretaker * (size ? sum(open) / sum(profile.open) : 1)));
  const counts = {
    done: inProportion(profile.done, size?.done ?? 5_000, !!size) as SeedProfile['done'],
    open, caretakerFaults,
    otherFaults: Math.max(0, Math.round(profile.faults.open * (size ? sum(open) / sum(profile.open) : 1)) - caretakerFaults),
    /** How much larger the open board is than the profile's: the goals its open items carry scale with it. */
    openFactor: size ? sum(open) / sum(profile.open) : Math.max(1, 40 / sum(profile.open)),
  };
  counts.open.backlog = Math.max(counts.open.backlog!, counts.caretakerFaults + counts.otherFaults);
  return counts;
}
export const seedCounts = seedCountsOf();

// The made-up shop the seed's words come from. No real install's text is here.
const subjects = ['orders', 'search', 'the cart', 'checkout', 'product pages', 'the mobile app', 'email receipts', 'stock counts', 'delivery slots', 'saved cards', 'gift cards', 'reviews', 'the help centre', 'the store finder', 'price labels', 'returns', 'wish lists', 'notifications'];
const verbs = ['Keep', 'Show', 'Name', 'Sort', 'Group', 'Trim', 'Speed up', 'Shorten', 'Explain', 'Count', 'Remember', 'Hide', 'Join', 'Check', 'Refresh', 'Summarise'];
const places = ['on a phone', 'at a glance', 'in plain words', 'without a reload', 'for a first-time shopper', 'when the list is long', 'after a slow evening', 'with one hand', 'on a small screen', 'under load', 'for every store', 'before the weekend', 'when two people edit', 'for night shifts'];
const adjectives = ['Fast', 'Clear', 'Calm', 'Plain', 'Steady', 'Quick', 'Tidy', 'Honest', 'Simple', 'Reliable', 'Light', 'Sorted'];
const one = (seed: number, salt: number, list: readonly string[]) => list[(seed * 31 + salt * 17) % list.length]!;
const phrase = (seed: number, salt: number) => `${one(seed, salt, verbs)} ${one(seed, salt + 1, subjects)} ${one(seed, salt + 2, places)}`;

/** A length at `share` of a measured distribution: spread evenly between its percentiles, up to the form's `limit`. */
function lengthAt(share: number, { p50, p90, p99 }: Lengths, limit: number): number {
  const [low, high, at] = share < 0.5 ? [24, p50, share / 0.5] : share < 0.9 ? [p50, p90, (share - 0.5) / 0.4] : share < 0.99 ? [p90, p99, (share - 0.9) / 0.09] : [p99, limit, (share - 0.99) / 0.01];
  return Math.round(low + (high - low) * at);
}
/** About `length` characters of the shop's phrases; past the length it is cut as the form's limit cuts a longer one, at a word before that. */
function text(seed: number, salt: number, length: number, sentence = false): string {
  const parts: string[] = [];
  while (parts.join(sentence ? ' ' : ', ').length < length && parts.length < 5000) parts.push(sentence ? `${phrase(seed + parts.length, salt)}.` : phrase(seed + parts.length, salt));
  const whole = parts.join(sentence ? ' ' : ', ');
  return whole.length <= length ? whole : length >= 190 ? whole.slice(0, length) : whole.slice(0, length).replace(/[, ]+[^, ]*$/, '');
}
/** Goal names for the seed: the shop's adjectives over its subjects, as many as the install has goals. */
const goalNames = adjectives.flatMap(adjective => subjects.map(subject => `${adjective} ${subject.replace(/^the /, '')}`)).slice(0, profile.goals.all);

/** One item's own words and kind, laid out to the measured lengths at its `share` of its population. */
interface Seeded { title: string; why: string; description: string; goal: string | null; type: 'bug' | 'chore' | 'feature'; priority: number }
function seeded(share: number, n: number, titles: Lengths, goal: string | null): Seeded {
  const typeShare = share * sum(profile.types), types = Object.entries(profile.types) as [Seeded['type'], number][];
  let seen = 0;
  const type = types.find(([, count]) => (seen += count) > typeShare)?.[0] ?? 'bug';
  // Priority as the install's open items carry it: mostly 1, then 2, then 0, rarely 3.
  const priority = [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 0, 0, 3][(n * 7) % 20]!;
  return { title: text(n, 0, lengthAt(share, titles, 200)), why: text(n, 3, lengthAt(share, profile.lengths.why, 300), true), description: text(n, 6, lengthAt(share, profile.lengths.description, 20_000), true), goal, type, priority };
}

/** An agent account on the install, named as long as the install's are. */
const agentName = (role: 'builder' | 'reviewer', n: number) => `shopfloor-${role}-${one(n, 9, ['claude', 'codex', 'opencode', 'pi'])}-${n}`;

const hour = 3_600_000, day = 24 * hour;
const sha = (seed: string) => createHash('sha1').update(seed).digest('hex');
const iso = (at: number) => new Date(at).toISOString();

/** Fill the migrated database at `url` with the seed in the shape `counts` names. */
async function seed(url: string, counts = seedCounts) {
  const store = new Store(url);
  await store.init();
  // Leases outlive the screenshots: a seeded builder is still building whenever the seed is read.
  const engine = new Engine(store, 365 * day / 1000, 'shopfloor/storefront-platform');
  engine.gitRunner = null;
  // Every item carries an e2e proof, which create accepts only from a repository that declares how to serve a head:
  // the seed is the same whichever checkout builds it.
  const policy = repositoryPolicy();
  setRepositoryPolicy({ ...policy, e2e: { ...policy.e2e, serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });
  const operator: Principal = { id: 'seed-operator', role: 'admin', sessionKind: 'human' };
  const step = (actor: Principal, command: Parameters<Engine['execute']>[1], id: string | null, body: unknown = {}) => engine.execute(actor, command, id, body, randomUUID());
  const criteria = (n: number) => [{ id: 'AC-1', text: `Change ${n} works end to end`, proofs: ['e2e:realistic-seed'] }];
  const filed = { why: 'The owner sees the dashboard as it looks with real volumes.', simplest: 'One realistic seed every screenshot uses.' };
  const create = (actor: Principal, words: Seeded, n: number, extra: Record<string, unknown> = {}) =>
    step(actor, 'create', null, { ...filed, ...words, goal: words.goal ?? undefined, criteria: criteria(n), ...extra }) as Promise<Work>;
  const read = async (id: string) => (await store.workItem(id))!;
  try {
    const now = Date.now();
    // ── The two items every closed item is a copy of. ──
    const builder: Principal = { id: agentName('builder', 1), role: 'worker' }, reviewer = agentName('reviewer', 1);
    const producer: Principal = { id: `${agentName('reviewer', 2)}-producer`, role: 'producer', proofs: ['e2e:realistic-seed'] };
    const head = sha('seed-head'), base = sha('seed-base'), merge = sha('seed-merge');
    let delivered = await create(operator, seeded(0.5, 2, profile.lengths.title, null), 1);
    delivered = await step(operator, 'ready', delivered.id);
    delivered = await step(builder, 'claim', delivered.id);
    delivered = await step(builder, 'workspace', delivered.id, { epoch: delivered.epoch, host: 'build-1', path: `/seed/${delivered.id}`, branch: `mainworks/gy-1-${delivered.epoch}` });
    delivered = await step(builder, 'submit', delivered.id, { epoch: delivered.epoch, pr: 1 });
    const observation: Observation = {
      candidate: { sha: head, baseSha: base, pr: 1, branch: `mainworks/gy-1-${delivered.epoch}`, author: builder.id, createdAt: iso(now - 3 * hour) },
      checks: ['test', 'typecheck'].map(name => ({ name, result: 'success', appId: 1 })), reviews: [{ reviewer, sha: head, state: 'APPROVED', submittedAt: iso(now - 2 * hour) }],
      merged: false, mergeSha: null, mergeable: true, protected: true, files: ['src/app.ts'], scopeFiles: [], at: iso(now - 2 * hour), prState: 'open', draft: false,
      baseTip: base, baseTree: sha('seed-tree'), baseTipContained: true, clockOffset: { min: 0, max: 0 },
    } as Observation;
    delivered = await engine.observe(delivered.id, delivered.revision, observation);
    delivered = await step(producer, 'evidence', delivered.id, { proof: 'e2e:realistic-seed', sha: head, baseSha: base, policyRevision: delivered.policyRevision, result: 'pass', executed: 12, skipped: 0, exercise: { behaviour: 'the change under test', result: 'fail', executed: 1 } });
    delivered = await engine.observe(delivered.id, (await read(delivered.id)).revision, { ...observation, at: iso(now - hour) });
    // The merge writer's ledger delivers it, as production does (tests/helpers/ledger-delivery.ts): main holds the merge commit.
    const services = { engine } as unknown as Services, writer: Principal = { id: 'seed-merge-writer', role: 'coordinator' };
    engine.gitRunner = (async () => ({ status: 0, stdout: '', stderr: '' })) as unknown as Engine['gitRunner'];
    try {
      await recordMergeEvent(services, writer, delivered.id, { kind: 'intent', head, baseTip: base, mergeSha: merge, risk: 'normal', at: iso(now - hour) }, randomUUID());
      await recordMergeEvent(services, writer, delivered.id, { kind: 'pushed', mergeSha: merge, pushedAt: iso(now - hour) }, randomUUID());
      await recordMergeEvent(services, writer, delivered.id, { kind: 'reconciled', mergeSha: merge, observedTip: merge }, randomUUID());
    } finally { engine.gitRunner = null; }
    delivered = await read(delivered.id);
    let closed = await create(operator, seeded(0.25, 3, profile.lengths.title, null), 2);
    closed = await step(operator, 'ready', closed.id);
    closed = await closeWork(services, operator, closed.id, { kind: 'obsolete', reason: 'Seeded as closed' }, randomUUID());

    // ── Every other closed item: copies of those two over the install's span, the latest week at its measured pace. ──
    const done = counts.done, total = sum(done);
    const recent = Math.min(total, Math.max(1, Math.round(profile.pace.lastWeekPerDay * 7))), earlier = total - recent;
    const pacePerItem = earlier > 0 ? (profile.pace.spanDays - 7) / earlier : 0;
    const deliveredTemplate = delivered, closedTemplate = closed;
    const template = { head, base, merge, tree: sha('seed-tree') };
    const clone = (words: Seeded, settled: number, number: number, kind: keyof SeedProfile['done']) => {
      const own = { head: sha(`seed-head-${number}`), base: sha(`seed-base-${number}`), merge: sha(`seed-merge-${number}`), tree: sha(`seed-tree-${number}`) };
      const source = kind === 'delivered' ? deliveredTemplate : closedTemplate;
      const work = JSON.parse(JSON.stringify(source).replaceAll(template.head, own.head).replaceAll(template.base, own.base).replaceAll(template.merge, own.merge).replaceAll(template.tree, own.tree)) as Work;
      const createdAt = iso(settled - 3 * hour), submittedAt = iso(settled - hour);
      const { goal, ...words2 } = words;
      const cloneId = randomUUID();
      const clone: Work = {
        ...work, ...words2, ...(goal ? { goal } : {}), id: cloneId, key: `GY-${number}`, createdAt, updatedAt: iso(settled), stageEnteredAt: iso(settled), blocker: null,
        gates: work.gates.map(gate => 'verdict' in gate && gate.verdict ? { ...gate, verdict: { ...gate.verdict, inputs: { ...gate.verdict.inputs, key: `GY-${number}` } } } : gate) as Work['gates'],
        submission: work.submission ? { ...work.submission, pr: number } : work.submission,
        pipeline: work.pipeline ? { ...work.pipeline, submittedAt, resubmittedAt: null, attempts: work.pipeline.attempts.map(attempt => ({ ...attempt, claimedAt: createdAt, endedAt: submittedAt })) } : work.pipeline,
        workspaces: work.workspaces.map(workspace => ({ ...workspace, path: `/seed/${number}`, branch: `mainworks/gy-${number}-${workspace.epoch}` })),
        actionQueue: work.actionQueue ? { actions: work.actionQueue.actions.map(action => ({ ...action, key: `GY-${number}`, work: cloneId })), history: work.actionQueue.history.map(entry => ({ ...entry, key: `GY-${number}`, work: cloneId })) } : work.actionQueue,
        ...(work.candidate ? { candidate: { ...work.candidate, pr: number, sha: own.head, baseSha: own.base, createdAt, branch: `mainworks/gy-${number}-${work.epoch}` } } : {}),
        ...(work.observation ? { observation: { ...work.observation, candidate: { ...work.observation.candidate!, pr: number, sha: own.head, baseSha: own.base, createdAt, branch: `mainworks/gy-${number}-${work.epoch}` }, at: submittedAt } } : {}),
        ...(work.delivery ? { delivery: { ...work.delivery, mergedAt: iso(settled) } } : {}),
        ...(work.evidence?.length ? { evidence: work.evidence.map(entry => ({ ...entry, at: submittedAt })) } : {}),
        ...(work.lastAssignment ? { lastAssignment: { ...work.lastAssignment, claimedAt: createdAt } } : {}),
        ...(kind === 'delivered' ? {} : { closure: { ...(work.closure!), kind, at: iso(settled), ref: kind === 'duplicate' ? `GY-${Math.max(3, number - 1)}` : kind === 'superseded' ? own.head : null } }),
      };
      return { number, work: clone };
    };
    // Number 3 onward, oldest first.
    const numbers = (await store.pool.query(`SELECT nextval(pg_get_serial_sequence('work_items', 'number')) AS n FROM generate_series(1, $1::int)`, [total - 2])).rows.map(row => Number(row.n));
    // Delivered and closed items lie interleaved through the ledger, each kind at its own share of it.
    const kinds = (Object.keys(done) as (keyof SeedProfile['done'])[]).flatMap(kind => Array(done[kind]! - (kind === 'delivered' || kind === 'obsolete' ? 1 : 0)).fill(kind).map((_, at, all) => ({ kind, at: (at + 0.5) / all.length }))).sort((a, b) => a.at - b.at).map(entry => entry.kind);
    const goalEvery = Math.max(1, Math.round(total / Math.max(1, profile.goals.withGoal.done)));
    const clones = kinds.map((kind, index) => {
      const number = numbers[index]!;
      // Settled between spanDays ago and now: the earlier ones pace the whole span, the latest week its own measured pace.
      const ago = index >= kinds.length - recent ? (kinds.length - index) / recent * 7 * day : (kinds.length - index - recent) * pacePerItem * day;
      const goal = index % goalEvery === 0 ? goalNames[Math.floor(index / goalEvery) % goalNames.length]! : null;
      return clone(seeded((number % 997) / 997, number, profile.lengths.title, goal), now - ago, number, kind);
    });
    for (let at = 0; at < clones.length; at += 1000) {
      await store.pool.query(`INSERT INTO work_items(id, number, document)
        SELECT (d->'work'->>'id')::uuid, (d->>'number')::bigint, d->'work' FROM jsonb_array_elements($1::jsonb) d`, [JSON.stringify(clones.slice(at, at + 1000))]);
    }
    // Compact and statisticate what the batches wrote, so the template the seed restores from is as small and as fast as the ledger it holds.
    await store.pool.query('VACUUM (FULL, ANALYZE)');

    // ── Every open item: the faults first, then one per stage of the board; one is held and one is blocked. ──
    const fault = (n: number, caretaker: boolean) => sreFaultItem({
      title: caretaker ? `Caretaker fault ${n}: the loop on build-${n} stopped reading its pane and restarted ${n} times in the last hour` : `Diagnostic ${n}: ${text(n, 5, 96)}`,
      description: caretaker ? `Seen by the caretaker on build-${n}.` : `Seen by the loop's ${one(n, 11, subjects)} check on build-${n}.`,
      faultKey: caretaker ? `caretaker-fault:${createHash('sha256').update(`seed-${n}`).digest('hex').slice(0, 16)}` : undefined,
      reason: caretaker ? 'Filed by the caretaker' : 'Filed by the loop from a failed diagnostic',
    });
    for (let n = 1; n <= counts.caretakerFaults; n++) await step(operator, 'create', null, fault(n, true));
    for (let n = 1; n <= counts.otherFaults; n++) await step(operator, 'create', null, fault(n, false));
    const stages = (['backlog', 'ready', 'build', 'review'] as const).flatMap(stage => Array(Math.max(0, counts.open[stage]! - (stage === 'backlog' ? counts.caretakerFaults + counts.otherFaults : 0))).fill(stage));
    const openGoals = Math.min(stages.length, Math.round(profile.goals.withGoal.open * counts.openFactor));
    // The blocked item waits for its cause back among the ready ones; the held one is kept in the backlog.
    const claimed = stages.filter(stage => stage !== 'backlog' && stage !== 'review');
    const plan = [...claimed, 'blocked', ...stages.filter(stage => stage === 'review'), ...stages.filter(stage => stage === 'backlog')];
    let held = false;
    for (const [index, stage] of plan.entries()) {
      const n = 100 + index, words = seeded((index + 0.5) / plan.length, n, profile.lengths.openTitle, index < openGoals ? goalNames[(n * 5) % profile.goals.open]! : null);
      let item = await create(operator, words, n);
      if (stage === 'backlog') {
        // A held release: released, then held, so it waits in the backlog as the loop keeps it.
        if (!held) { item = await step(operator, 'ready', item.id); item = await step(operator, 'hold', item.id, { reason: 'Waits for the pricing service to be declared' }); held = true; }
        continue;
      }
      item = await step(operator, 'ready', item.id);
      if (stage === 'ready') continue;
      const agent: Principal = { id: agentName('builder', n), role: 'worker' };
      item = await step(agent, 'claim', item.id);
      item = await step(agent, 'workspace', item.id, { epoch: item.epoch, host: `build-${1 + index % 3}`, path: `/seed/${item.key.toLowerCase()}`, branch: `mainworks/${item.key.toLowerCase()}-${item.epoch}` });
      if (stage === 'blocked') {
        // Its builder reported what stops it, which ends the attempt and keeps the blocker.
        item = await step(agent, 'blocked', item.id, { epoch: item.epoch, reason: 'The pricing service answers 503 on the staging host' });
      } else if (stage === 'review') {
        // Submitted and seen by the control plane with its checks passing, waiting for its review.
        item = await step(agent, 'submit', item.id, { epoch: item.epoch, pr: 900_000 + n });
        item = await engine.observe(item.id, item.revision, { ...observation, candidate: { ...observation.candidate, pr: 900_000 + n, branch: `mainworks/${item.key.toLowerCase()}-${item.epoch}` }, reviews: [], at: iso(now) } as Observation);
      } else {
        // Active builders carry a live implementation session, as the live install's activity strip counts.
        await step(agent, 'session', item.id, { id: `${agent.id}:${item.epoch}`, kind: 'implementation', epoch: item.epoch, runtime: 'claude', host: `build-${1 + index % 3}`, transcript: `run:${randomUUID()}`, subject: item.key, state: 'running' });
      }
    }
  } finally {
    setRepositoryPolicy(policy);
    await store.close();
  }
}

/** The seed as its template cluster is built from it (src/e2e/realistic-seed-server.ts): this file, the profile and its size are its sources. */
const templateOf = (size?: SeedSize): SeedTemplate => ({ source: `${readFileSync(fileURLToPath(import.meta.url), 'utf8')}\n${profileText}\n${JSON.stringify(size ?? null)}`, fill: url => seed(url, seedCountsOf(size)) });

/**
 * A disposable cluster holding the seed in the shape `size` names: `restore(name)` copies it into a new database `name`
 * and answers its URL; `stop` stops the cluster and removes it.
 */
export const startSeededPostgres = (size?: SeedSize) => startPostgres(templateOf(size));

/**
 * The real control plane serving the built dashboard in `dist` on a fresh copy of the seed: what a
 * reviewer's screenshots of a dashboard change are taken from.
 */
export const serveSeed = (dist: string, size?: SeedSize) => serve(dist, templateOf(size));
