import { test } from 'node:test';
import assert from 'node:assert/strict';
import { upgradePlan } from '../src/cli/upgrade.js';
import { checkoutRelease, schemaVersion } from '../src/release.js';
import { git } from './helpers/git-repo.js';
import { localRecord, olderGenerationRevision, repositoryRoot } from './helpers/cli-checkout.js';

// GY-5673: the older database the upgrade tests build must be one an install ran: a commit on main's
// first-parent line, the same one the rollback names. GY-5025's rename branch held generation 63 with
// mainworks_schema while main at 63 still wrote the pre-rename schema table, so a backup of the branch's
// database held a table the named release refuses.
test('unit:upgrade-across-schema-generations-pinned — the older generation the upgrade tests start from is on main\'s first-parent line and is the release the rollback names', () => {
  const newer = git(repositoryRoot, 'rev-parse', 'HEAD');
  const older = olderGenerationRevision(repositoryRoot, newer, 4);
  assert.ok(git(repositoryRoot, 'rev-list', '--first-parent', newer).split('\n').includes(older.revision), `${older.revision} is on ${newer}'s first-parent line`);

  const plan = upgradePlan({
    cliRoot: repositoryRoot, repoRoot: repositoryRoot, current: checkoutRelease(repositoryRoot),
    target: { version: `unreleased ${newer.slice(0, 12)}`, revision: newer, schema: schemaVersion },
    databaseSchema: older.schema, install: localRecord, url: 'http://127.0.0.1:4999', backupFile: '/backups/before.json', cliChanges: [], databaseUrl: null,
  });
  const named = /migrated by unreleased ([0-9a-f]{7,40}) before rolling back/.exec(plan.rollforward ?? '')?.[1];
  assert.ok(named, `rollforward names an unreleased commit: ${plan.rollforward}`);
  assert.equal(git(repositoryRoot, 'rev-parse', `${named}^{commit}`), older.revision, 'the rollback restores with the release that built the older database');
});
