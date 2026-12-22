import { oldRepositoryConfigName } from '../bin/legacy-names.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkoutRepositoryPolicy, repositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { loadProjectDelivery } from '../src/model-boundary/project-applications.js';
import { declaredServe } from '../src/merge-writer/e2e-trial.js';
import { trialTestGateStatus } from '../src/merge-writer/trial-environment.js';
import { readAppOnboarding } from '../src/app-feature-check.js';
import { declaredBuildArgv, packageManager } from '../src/package-manager.js';
import { environmentRows } from '../src/app-environments.js';
import { gitRunnerFor, observeHead } from '../src/merge-writer/local-observation.js';
import { checkIntegrityReasons } from '../src/model/risk-class.js';
import { gitRepo } from './helpers/git-repo.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const declaration = (port: number, check: string) => JSON.stringify({
  risk: { sensitive: [{ rule: `rule-${port}`, glob: 'secret/**' }] },
  e2e: {
    serve: { command: `node serve.js ${port}`, url: `http://127.0.0.1:${port}/`, readySeconds: 5 },
    environments: { [`env-${port}`]: { up: `up-${port}`, down: `down-${port}`, maxConcurrent: 1 } },
  },
  featureMap: [{ name: `feature-${port}`, url: `/${port}`, traps: [] }],
  delivery: {
    mode: 'local',
    candidateMaxChanges: port - 4100,
    mergeGate: { preMerge: [{ check, command: `npm run ${check}` }, { check: 'build', command: `npm run build-${port}` }] },
  },
});

async function fixture(files: Record<string, string>) {
  const root = await temporaryDirectory('policy-mainworks');
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text);
  return root;
}

function reads(root: string) {
  const restore = pointRepositoryRoot(root);
  try {
    const manager = packageManager(root);
    return {
      serve: declaredServe(root).serve?.url ?? null,
      checkout: checkoutRepositoryPolicy(root).risk.sensitive.map(entry => entry.rule),
      inForce: repositoryPolicy().e2e.serve?.url ?? null,
      delivery: loadProjectDelivery({}, root).candidateMaxChanges,
      checks: trialTestGateStatus(root),
      features: readAppOnboarding(root).features.map(feature => feature.name),
      build: declaredBuildArgv(root, manager),
      environments: environmentRows(root, null).filter(row => row.name !== 'local').map(row => row.name),
    };
  } finally { restore(); }
}

test('unit:policy-reads-mainworks-json — trial serve resolution and the merge writer policy read take mainworks.json, else the earlier declaration name, identically', async () => {
  const onlyMainworks = reads(await fixture({ 'mainworks.json': declaration(4101, 'lint') }));
  const onlyLegacyName = reads(await fixture({ [oldRepositoryConfigName]: declaration(4101, 'lint') }));
  assert.equal(onlyMainworks.serve, 'http://127.0.0.1:4101/');
  assert.deepEqual(onlyMainworks.checkout, ['rule-4101']);
  assert.equal(onlyMainworks.inForce, 'http://127.0.0.1:4101/');
  assert.equal(onlyMainworks.delivery, 1);
  assert.deepEqual(onlyMainworks.checks, { configured: true, via: 'checks', checks: ['lint'] });
  assert.deepEqual(onlyMainworks.features, ['feature-4101']);
  assert.deepEqual(onlyMainworks.build, ['npm', 'run', 'build-4101']);
  assert.deepEqual(onlyMainworks.environments, ['env-4101']);
  assert.deepEqual(onlyMainworks, onlyLegacyName, 'identical content reads identically from either file');

  const both = reads(await fixture({ 'mainworks.json': declaration(4102, 'lint'), [oldRepositoryConfigName]: declaration(4103, 'typecheck') }));
  assert.equal(both.serve, 'http://127.0.0.1:4102/');
  assert.deepEqual(both.checkout, ['rule-4102']);
  assert.equal(both.inForce, 'http://127.0.0.1:4102/');
  assert.equal(both.delivery, 2);
  assert.deepEqual(both.checks, { configured: true, via: 'checks', checks: ['lint'] });
  assert.deepEqual(both.features, ['feature-4102']);
  assert.deepEqual(both.build, ['npm', 'run', 'build-4102']);
  assert.deepEqual(both.environments, ['env-4102']);
});

test('unit:policy-reads-mainworks-json — the merge writer compares the declaration in force at each end, so mainworks.json is judged against the earlier-named declaration it overrides', async () => {
  const legacy = declaration(4104, 'lint');
  const judged = async (change: (repo: Awaited<ReturnType<typeof gitRepo>>) => void) => {
    const repo = await gitRepo({ label: 'policy-mainworks-observe', files: { [oldRepositoryConfigName]: legacy }, origin: true });
    repo.git('checkout', '-q', '-b', 'mainworks/gy-5075-1');
    change(repo);
    repo.git('add', '-A'); repo.git('commit', '-q', '-m', 'head');
    const observation = await observeHead(gitRunnerFor(repo.root), { head: repo.git('rev-parse', 'HEAD'), base: 'main', branch: 'mainworks/gy-5075-1', author: 'worker-1' });
    return checkIntegrityReasons(observation.scopeFiles!);
  };
  const add = (text: string) => (repo: { root: string }) => writeFileSync(join(repo.root, 'mainworks.json'), text);
  assert.deepEqual(await judged(add(JSON.stringify({ featureMap: [] }))), ['mainworks.json: trial checks'],
    'a mainworks.json without the checks sections drops the earlier-named declaration\'s preMerge checks and sensitive rules');
  assert.deepEqual(await judged(add(legacy)), [], 'the same declaration under the new name changes no checks');
  assert.deepEqual(await judged(repo => repo.git('mv', oldRepositoryConfigName, 'mainworks.json')), [], 'the rename changes no checks');
});
