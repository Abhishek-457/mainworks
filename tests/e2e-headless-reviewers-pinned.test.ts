import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { piLaunchKeyEnvironment } from '../src/runner/roles.js';

// GY-5782: GY-5738 read a bare Pi model id (`fixture-model`, no `provider/`) as its own provider and
// demanded FIXTURE_MODEL_API_KEY, so every Pi reviewer on such a model was skipped as keyless and
// e2e:headless-reviewers' pi case found no account. A bare id names no provider; Pi picks its own key.
test('unit:e2e-headless-reviewers-pinned — a Pi account on a bare model id is not refused as keyless; a provider model with no key still is', async () => {
  const home = await temporaryDirectory('e2e-headless-reviewers-pinned');
  await writeFile(join(home, 'auth.json'), JSON.stringify({ anthropic: { type: 'api', key: 'fixture-key' } }));
  const account = { name: 'pi', home, key: null };
  assert.deepEqual(await piLaunchKeyEnvironment(account, 'fixture-model', {}), {});
  assert.deepEqual(await piLaunchKeyEnvironment(account, 'anthropic/claude', {}), { ANTHROPIC_API_KEY: 'fixture-key' });
  await assert.rejects(piLaunchKeyEnvironment(account, 'zai/glm-4.6', {}), /pi has no zai key for zai\/glm-4\.6/);
});
