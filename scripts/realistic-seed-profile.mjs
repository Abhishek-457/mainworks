// GY-5264: measure the realistic seed's shape (e2e/realistic-seed-profile.json) from a live install, so the
// seed grows with it. Counts and string lengths only: no title, name or other text leaves the install.
// MAINWORKS_URL and MAINWORKS_TOKEN (or their legacy aliases) name the install and a credential that may
// read every document; the token is never printed.
//
//   MAINWORKS_URL=http://127.0.0.1:4311 MAINWORKS_TOKEN=... node scripts/realistic-seed-profile.mjs > e2e/realistic-seed-profile.json

import { legacyPrefix } from '../bin/legacy-names.mjs';
// An owner's shell may still export the former variables: read them beside the current ones.
const base = process.env.MAINWORKS_URL ?? process.env[`${legacyPrefix}_URL`];
const token = process.env.MAINWORKS_TOKEN ?? process.env[`${legacyPrefix}_TOKEN`];
if (!base || !token) {
  console.error('Set MAINWORKS_URL and MAINWORKS_TOKEN to the install the seed should be shaped from');
  process.exit(2);
}

// Each length is a character count at the median, the 90th and the 99th percentile, measured over the items that have the string.
const percentile = (values, share) => values.length ? values[Math.min(values.length - 1, Math.floor(values.length * share))] : 0;
const lengths = (strings) => {
  const sorted = strings.filter(text => typeof text === 'string' && text.length > 0).map(text => text.length).sort((a, b) => a - b);
  return { p50: percentile(sorted, 0.5), p90: percentile(sorted, 0.9), p99: percentile(sorted, 0.99) };
};
const count = (items, by) => items.reduce((totals, item) => { const name = by(item); totals[name] = (totals[name] ?? 0) + 1; return totals; }, {});
const day = 86_400_000, now = Date.now();
const settledAt = item => Date.parse(item.delivery?.mergedAt ?? item.closure?.at ?? item.stageEnteredAt ?? item.updatedAt);

const work = [];
for (let cursor = 0; ; ) {
  const response = await fetch(`${base.replace(/\/+$/, '')}/api/work-snapshot?view=full&cursor=${cursor}&pageSize=1000`, { headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`GET /api/work-snapshot view=full answered ${response.status}: ${(await response.text()).slice(0, 300)}`);
  const page = (await response.json()).work;
  work.push(...page);
  if (page.length < 1000) break;
  // The cursor is the number in an item's key (GY-864); a page that moves it no further would be read forever.
  const next = Math.max(...page.map(item => Number(String(item.key).replace(/^\D+/, '')) || 0));
  if (!(next > cursor)) throw new Error(`The install's keys carry no numbers past ${cursor}, so its work cannot be paged through: ${page.slice(0, 3).map(item => item.key).join(', ')}`);
  cursor = next;
}

if (!work.length) throw new Error('The install holds no work yet, so there is no shape to measure the seed from');
const done = work.filter(item => item.stage === 'done'), open = work.filter(item => item.stage !== 'done');
const closed = done.filter(item => item.closure), settled = done.map(settledAt).filter(Number.isFinite).sort((a, b) => a - b);
const faults = open.filter(item => item.faultKey);
const goals = items => new Set(items.map(item => item.goal).filter(Boolean)).size;
const principals = new Set();
for (const item of work) for (const entry of [...(item.sessions ?? []), ...(item.pipeline?.attempts ?? [])]) {
  if (entry.owner) principals.add(entry.owner);
  if (entry.agentName) principals.add(entry.agentName);
  if (entry.displayName) principals.add(entry.displayName);
}

const profile = {
  measuredOn: new Date().toISOString().slice(0, 10),
  done: {
    delivered: done.length - closed.length,
    ...Object.fromEntries(['obsolete', 'duplicate', 'superseded'].map(kind => [kind, closed.filter(item => item.closure.kind === kind).length])),
  },
  open: Object.fromEntries(['backlog', 'ready', 'build', 'review'].map(stage => [stage, open.filter(item => item.stage === stage).length])),
  types: count(work, item => item.type),
  faults: { open: faults.length, caretaker: faults.filter(item => String(item.faultKey).startsWith('caretaker-fault:')).length },
  goals: { all: goals(work), open: goals(open), withGoal: { done: done.filter(item => item.goal).length, open: open.filter(item => item.goal).length } },
  // How fast the install settles work: the days its ledger spans, and the items a day over the last week.
  pace: { spanDays: Math.round((settled.at(-1) - settled[0]) / day), lastWeekPerDay: Math.round(settled.filter(at => now - at < 7 * day).length / 7) },
  lengths: {
    title: lengths(work.map(item => item.title)),
    openTitle: lengths(open.map(item => item.title)),
    why: lengths(work.map(item => item.why)),
    description: lengths(work.map(item => item.description)),
    name: lengths([...principals]),
  },
};
// An object of numbers reads on one line.
console.log(JSON.stringify(profile, null, 2).replace(/\{\n((?:\s+"[a-z\d]+": \d+,?\n)+)\s+\}/g, (block, body) => `{ ${body.trim().split(/\s*,\n\s*/).join(', ')} }`));
