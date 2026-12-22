// GY-5715: e2e:served-app-link failed at "with nothing declared the serve fields are null" in the batch gate's
// catalog. Its record steps (scripts/e2e-serve-record.mjs) name no test file, TARGET_URL or saved value, so the
// runner relayed them to a ready build machine (GY-4951), whose checkout holds no .mainworks/e2e-serve-PORT.json:
// the clear removed nothing in the serving root this host's control plane reads, and the record an earlier case
// left (served-app-verified's) still answered. A step that runs one of the head's scripts keeps its order here.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { loadCase } from '../src/e2e/case.js';
import { answerLaneRequest, laneRequest, relayLane, runCases, type StepLane } from '../src/e2e/runner.js';
import { runProcess } from '../src/e2e/steps.js';
import { servingReport } from '../src/deploy-serving.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { listen } from './helpers/http-server.js';

const repository = new URL('..', import.meta.url).pathname;

test('unit:e2e-served-app-link-pinned — served-app-link\'s record steps write the serving root this host serves, even with a build machine ready', async () => {
  const servingRoot = await temporaryDirectory('served-link-root'), checkout = await temporaryDirectory('served-link-checkout'), buildCheckout = await temporaryDirectory('served-link-build');
  const git = (...args: string[]) => execFileSync('git', ['-C', servingRoot, ...args], { encoding: 'utf8' });
  git('init', '-q', '-b', 'main'); git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'main');
  // The record served-app-verified, earlier in the catalog, leaves behind.
  await mkdir(join(servingRoot, '.mainworks'));
  await writeFile(join(servingRoot, '.mainworks', 'served.json'), JSON.stringify({ commit: '1234567890abcdef1234567890abcdef12345678', url: 'http://127.0.0.1:4399', failed: null, reason: null, pid: null, at: '2026-01-01T00:00:00.000Z' }));
  for (const directory of [checkout, buildCheckout]) await symlink(join(repository, 'scripts'), join(directory, 'scripts'));

  const target = await listen(async (request, response) => {
    response.setHeader('Content-Type', 'application/json');
    response.end(JSON.stringify(request.url === '/api/status' ? { serving: await servingReport(servingRoot, 'scratch/delivery', 'main', async args => git(...args)) } : { ok: true }));
  });
  // The serve's seed file, as scripts/e2e-serve.mjs writes it in the checkout it serves from.
  await mkdir(join(checkout, '.mainworks'));
  await writeFile(join(checkout, '.mainworks', `e2e-serve-${new URL(target.url).port}.json`), JSON.stringify({ delivery: { root: servingRoot } }));

  const relayDirectory = await temporaryDirectory('served-link-relay'), relayed: string[] = [];
  const build = relayLane(relayDirectory, 'build', 4, line => {
    const request = laneRequest.exec(line)!;
    void answerLaneRequest(relayDirectory, request[2]!, (command, timeoutMs) => { relayed.push(command); return runProcess(command, [], { cwd: buildCheckout, env: { PATH: process.env.PATH ?? '', TARGET_URL: target.url }, timeoutMs, shell: true }); });
  }, 20);
  const here: StepLane = { name: 'here', slots: 1, run: runProcess };
  const real = await loadCase(repository, 'e2e/cases/served-app-link.json');
  // Its serve-record and API steps; the dashboard steps need a browser and the control plane's pages.
  const caseFile = { ...real, definition: { ...real.definition, steps: real.definition.steps.filter(step => step.kind !== 'browser') } };
  try {
    const report = await runCases([caseFile], { url: target.url, token: 't', root: checkout, artifactsDirectory: join(checkout, 'artifacts'), hostEnvironment: { PATH: process.env.PATH ?? '' }, lanes: [here, build] });
    assert.equal(report.cases[0]!.failingStep, null, JSON.stringify(report.cases[0]!.failingStep));
    assert.equal(report.cases[0]!.executed, 4);
    assert.deepEqual(relayed, [], 'no record step runs on the build machine');
  } finally { await target.close(); }
});
