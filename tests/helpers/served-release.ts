import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { deployRecordPath } from '../../src/deploy-watch.js';
import { gitRepo } from './git-repo.js';
import { listen } from './http-server.js';

/**
 * GY-5428: an install whose repository declares app.healthUrl, with a health endpoint the test answers from and a
 * deploy record naming main's tip. Main holds three merges with the release serving the first between it and the
 * other two, so users have one merge and two wait for release while the deploy record says all three are deployed.
 */
export async function servedReleaseWorld(label: string) {
  let healthy = true, serving = '';
  const health = await listen((_request, response) => { response.writeHead(healthy ? 200 : 503, { 'Content-Type': 'application/json' }); response.end(JSON.stringify({ commit: serving })); });
  const repo = await gitRepo({ label, files: {
    'README.md': 'base\n',
    'mainworks.json': JSON.stringify({ app: { healthUrl: health.url }, e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } }),
  } });
  const commit = (message: string) => { repo.git('commit', '-q', '--allow-empty', '-m', message); return repo.git('rev-parse', 'HEAD'); };
  const first = commit('Merge GY-1: the first change of the goal');
  const served = commit('Merge the release serving GY-1');
  const second = commit('Merge GY-2: merged after the release');
  const third = commit('Merge GY-3: merged after the release');
  serving = served;
  const writeDeploy = (tip: string) => {
    const file = deployRecordPath(repo.root);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ tip, failed: null, reason: null, at: new Date().toISOString(), repository: 'owner/project' }));
  };
  writeDeploy(third);
  return { repo, first, served, second, third, writeDeploy, stopAnswering: () => { healthy = false; }, answer: (commit: string) => { healthy = true; serving = commit; }, close: () => health.close() };
}
