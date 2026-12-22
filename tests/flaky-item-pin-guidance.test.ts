import { test } from 'node:test';
import assert from 'node:assert/strict';
import { useTestStore } from './helpers/test-store.js';
import { gateFiledItem } from '../src/daemon/control-plane.js';
import type { Principal,Work } from '../src/model.js';
import { repositoryPolicy,setRepositoryPolicy } from '../src/model-boundary/repository-policy.js';
import { apiOk } from './helpers/api.js';

setRepositoryPolicy({ ...repositoryPolicy(), e2e: { pendingOutcomes: 'non-blocking', serve: { command: 'true', url: 'http://127.0.0.1:9', readySeconds: 1 } } });

// GY-3821: a Flaky check on main item the loop files tells its Builder how to pin the race
// through a test seam; Known red and Diagnostic failure items keep the existing AC-1 text.

const repository = 'cryptob1/mainworks';
const operator: Principal = { id: 'human-operator', role: 'admin', sessionKind: 'human' };
const credentials = [{ ...operator, token: `flaky-pin-${operator.id}-${'x'.repeat(32)}` }];
const token = credentials[0]!.token;
const defaultAc1Text = 'The fault is fixed at its cause, not skipped or weakened; a new test pins it and fails without the fix';

let url: string;

const ok = (method: 'GET' | 'POST', path: string, body?: unknown) => apiOk(url, token, path, { method, body });

const assertSeamGuidance = (text: string) => {
  assert.match(text, /reproduces the race/i);
  assert.match(text, /injecting the one condition the test waits on through a test seam/i);
  assert.match(text, /never by loading the host or lengthening a wait, timeout or poll bound/i);
  assert.match(text, /fails on the base tip on every run/i);
};

useTestStore('flaky-item-pin-guidance', { leaseSeconds: 300, repository: repository, credentials: credentials }, ctx => { ({ url } = ctx); });

test('integration:flaky-item-pin-guidance — Flaky check on main items carry test-seam pin guidance while Known red and Diagnostic failure items keep today\'s AC-1 text', async () => {
  const testFile = 'tests/example-race.test.ts';
  const flakyPayload = gateFiledItem({ key: `flake:test:${testFile}`, title: `Flaky check on main: test:${testFile}`, description: 'Flaked on main.' }, 'main', repository);
  const knownRedPayload = gateFiledItem({ key: `known-red:test:${testFile}`, title: `Known red on main: test:${testFile}`, description: 'Red on main.' }, 'main', repository);
  const diagnosticPayload = gateFiledItem({ key: `diagnostic:test:${testFile}`, title: `Diagnostic failure on main: test:${testFile}`, description: 'Diagnostic failed on main.' }, 'main', repository);

  const flaky = await ok('POST', 'work', flakyPayload) as Work;
  const knownRed = await ok('POST', 'work', knownRedPayload) as Work;
  const diagnostic = await ok('POST', 'work', diagnosticPayload) as Work;

  const flakyAc1 = flaky.criteria.find(c => c.id === 'AC-1')?.text ?? '';
  const knownRedAc1 = knownRed.criteria.find(c => c.id === 'AC-1')?.text ?? '';
  const diagnosticAc1 = diagnostic.criteria.find(c => c.id === 'AC-1')?.text ?? '';

  assertSeamGuidance(flakyAc1);
  assert.equal(knownRedAc1, defaultAc1Text, 'Known red item keeps today\'s AC-1 text');
  assert.equal(diagnosticAc1, defaultAc1Text, 'Diagnostic failure item keeps today\'s AC-1 text');
});
