import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { oldExecutorUnit } from '../bin/legacy-names.mjs';
import { LegacyUnitRefusal, legacyExecutorUnit, readInstallUnits } from '../src/install/units.js';
import { gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5683: the rename rewrote the fail-closed fixture's legacy executor unit to mainworks-executor@.service,
// a name no install writes and units.ts never reads, so tests/multi-install-isolation.test.ts failed on main.
// The legacy executor unit is the pre-rename name, spelled only in bin/legacy-names.mjs.

test('unit:multi-install-isolation-pinned — a legacy executor unit that runs another checkout is refused by name, and the fail-closed suite writes that legacy name', async () => {
  assert.equal(legacyExecutorUnit, oldExecutorUnit);
  const home = await temporaryDirectory('pinned-executor-home');
  const unitDirectory = join(home, '.config/systemd/user');
  await mkdir(unitDirectory, { recursive: true });
  const { root: production } = await gitRepo({ label: 'pinned-executor-production' });
  const { root: pilot } = await gitRepo({ label: 'pinned-executor-pilot' });
  await writeFile(join(unitDirectory, oldExecutorUnit), `[Service]\nExecStart=${process.execPath} ${production}/scripts/mainworks-executor.mjs --slot %i\n`);
  assert.throws(() => readInstallUnits(pilot, unitDirectory, home), (error: unknown) =>
    error instanceof LegacyUnitRefusal && error.unitPath === join(unitDirectory, oldExecutorUnit) && error.checkout === production);

  const suite = await readFile(new URL('./multi-install-isolation.test.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(suite, /'mainworks-executor@\.service'/, 'the suite writes the legacy executor unit by its legacy name');
  assert.match(suite, /join\(executorOnly, legacyExecutorUnit\)/);
});
