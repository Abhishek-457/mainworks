import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { masterHarness } from '../src/master/harness.js';
import { writeHarnessPermissions } from '../src/harness.js';
import { gitRepo } from './helpers/git-repo.js';
import { loopConfig } from './helpers/loop-fixture.js';

// GY-5809: the Lead could not read a brief `mainworks brief` saved, because the only inbox its
// harness allowed was absent and the install directory it wrote was denied. The inbox the brief
// now lands in (the repository's .mainworks/master-inbox) is in the Lead's owned allow rules, and
// an install upgraded from a harness without that rule gains it.

const inboxRule = 'Read(./.mainworks/master-inbox/**)';

async function repository() {
  const { root } = await gitRepo({ files: { '.gitignore': '.mainworks/\n' } });
  return { root, master: loopConfig({ credentialFile: join(root, '.mainworks-credentials/master/token') }) };
}

test('unit:tests/lead-reads-its-inbox.test.ts — a Claude Lead\'s generated harness allows Read of the repository master inbox, and an install upgraded from a harness without the rule gains it', async () => {
  const { root, master } = await repository();
  const plan = masterHarness(root, master, 'claude');
  assert.equal(plan.harness, 'claude');
  assert.ok(plan.allow.some(entry => entry.rule === inboxRule), `the Lead's allow rules include ${inboxRule}: ${plan.allow.map(entry => entry.rule).filter(rule => rule.startsWith('Read(')).join(', ')}`);
  assert.ok(!plan.deny.some(entry => entry.rule === inboxRule), 'the inbox is not denied');

  // An install written by an older release: every generated rule except the inbox one.
  const settingsFile = join(root, '.claude/settings.local.json');
  await mkdir(join(root, '.claude'), { recursive: true });
  await writeFile(settingsFile, JSON.stringify({ permissions: {
    allow: plan.allow.map(entry => entry.rule).filter(rule => rule !== inboxRule),
    deny: plan.deny.map(entry => entry.rule),
  } }));
  const before = JSON.parse(await readFile(settingsFile, 'utf8'));
  assert.ok(!before.permissions.allow.includes(inboxRule), 'the fixture harness predates the rule');

  const written = await writeHarnessPermissions(root, masterHarness(root, master, 'claude'), true);
  assert.equal(written.applied, true);
  assert.ok(written.added.some(entry => entry.list === 'allow' && entry.rule === inboxRule), 'the upgrade reports the rule as added');
  const after = JSON.parse(await readFile(settingsFile, 'utf8'));
  assert.ok(after.permissions.allow.includes(inboxRule), 'the upgraded harness gains the inbox rule');
  assert.ok(after.permissions.allow.includes(before.permissions.allow[0]), 'the upgrade keeps the rules it already held');
});
