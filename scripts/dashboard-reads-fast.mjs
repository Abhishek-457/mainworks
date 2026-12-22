// manual:post-deploy/dashboard-reads-fast — run against the serving install with its normal loop active.
// MAINWORKS_URL and MAINWORKS_TOKEN (or their legacy aliases) name the install and a reader credential.
import { installedSetting } from '../bin/legacy-names.mjs';
const base = installedSetting('URL', process.env);
const token = installedSetting('TOKEN', process.env);
if (!base || !token) throw new Error('Set MAINWORKS_URL and MAINWORKS_TOKEN for the serving install');
const headers = { Authorization: `Bearer ${token}` };
const health = async () => (await fetch(`${base}/healthz`, { signal: AbortSignal.timeout(15000) })).json();
const before = await health(), started = Date.now();
const timings = { status: [], snapshot: [], board: [], rejected: [] }, failures = [];
let cursor = '', loopSamples = 0;
for (let sample = 0; sample < 120; sample++) {
  const at = Date.now();
  await Promise.all(Object.keys(timings).map(async name => {
    const path = name === 'snapshot' ? `/api/work-snapshot?since=${encodeURIComponent(cursor)}` : name === 'board' ? '/api/board' : '/api/status';
    const start = performance.now();
    try {
      const response = await fetch(`${base}${path}`, { headers: name === 'rejected' ? { Authorization: 'Bearer diagnostic-invalid-token' } : headers, signal: AbortSignal.timeout(15000) });
      const body = await response.json();
      if (response.status !== (name === 'rejected' ? 401 : 200)) throw Error(`HTTP ${response.status}`);
      if (name === 'snapshot') cursor = body.cursor ?? '';
      if (name === 'status' && body.setup?.loop) loopSamples++;
      timings[name].push(performance.now() - start);
    } catch (error) { failures.push({ sample, name, error: error.message }); }
  }));
  await new Promise(resolve => setTimeout(resolve, Math.max(0, 5000 - (Date.now() - at))));
}
const after = await health();
const summary = Object.fromEntries(Object.entries(timings).map(([name, values]) => {
  values.sort((a, b) => a - b);
  return [name, { n: values.length, p95Ms: values[Math.ceil(values.length * .95) - 1] ?? null, maxMs: values.at(-1) ?? null }];
}));
const passed = failures.length === 0 && loopSamples === 120 && !!before.commit && before.commit === after.commit
  && Object.entries(summary).every(([name, value]) => value.n === 120 && (name === 'rejected' ? value.maxMs < 100 : value.p95Ms < 1000));
console.log(JSON.stringify({ proof: 'manual:post-deploy/dashboard-reads-fast', commit: before.commit, endingCommit: after.commit,
  startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, loopSamples, summary, failures, passed }, null, 2));
process.exitCode = passed ? 0 : 1;
