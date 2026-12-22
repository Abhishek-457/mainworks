import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { ensureDashboardBuilt } from './helpers/run-tests.js';
import { useTestStore } from './helpers/test-store.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import type { Engine } from '../src/engine.js';
import type { Principal } from '../src/model.js';
import { parseCase } from '../src/e2e/case.js';
import { runCases } from '../src/e2e/runner.js';

// GY-3378, GY-3978: the tests-page E2E case follows the Tests page as it renders. GY-5094: a render of
// TestsView alone let the case go stale unseen — the seven-destination shell moved the Tests tab under
// Delivery and folded its runs — and the post-verify sweep failed the case at `click button "Tests"`
// while that render still passed. So the pin runs the shipped case for real: the built dashboard this
// server serves, Chromium, the runner the merge trial uses and its 30 s step timeout.

const operator: Principal = { id: 'operator', role: 'admin' };
const token = `operator-${'t'.repeat(32)}`;
let url = '', engine: Engine;
useTestStore('e2e_tests_page_pinned', { repository: 'owner/project', credentials: [{ ...operator, token }] }, ctx => { ({ url, engine } = ctx); });

test('unit:e2e-tests-page-pinned — the shipped tests-page case passes in a real browser against the served dashboard, each click landing on a control the open page has', { timeout: 180_000 }, async () => {
  // The trial serves a scratch repository whose main holds no case file, so the tests-page row sits in the fold of items not built yet.
  engine.gitRunner = null;
  await ensureDashboardBuilt(process.cwd());
  const file = 'e2e/cases/tests-page.json';
  const report = await runCases([{ file, definition: parseCase(file, await readFile(file, 'utf8')) }],
    { url, token, withholdSecrets: true, artifactsDirectory: await temporaryDirectory('e2e-tests-page-pinned') });
  const outcome = report.cases[0]!;
  assert.equal(outcome.outcome, 'pass', outcome.failingStep ? `step ${outcome.failingStep.index + 1} ${outcome.failingStep.name}: ${outcome.failingStep.reason}` : JSON.stringify(outcome));
});
