import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// GY-5676: the rename sweep left the stand-in pre-GY-3891 launcher exporting the old-name SHIM variable while its
// update-shim body read MAINWORKS_SHIM, and left brokenbox's sshd accepting the old-name SIGNERS variable while the
// coordinator sends MAINWORKS_SIGNERS, so every full run failed with KeyError: 'MAINWORKS_SHIM'.
// The stand-ins must speak the variable names the real launcher and sshd config use.

const read = (path: string) => readFile(new URL(path, import.meta.url), 'utf8');

test('unit:lead-adds-and-updates-hosts-without-owner-pinned — every helper variable the stand-in hosts export, read or accept is one the real launcher and sshd config use', async () => {
  const fixture = await read('./lead-adds-and-updates-hosts-without-owner.test.ts');
  const real = (await read('../src/host-shim-script.ts')) + (await read('../src/hosts-scripts.ts')) + (await read('../src/hosts.ts'));
  assert.doesNotMatch(fixture, /legacyPrefix/, 'the stand-ins spell helper variables by their current names');
  const used = new Set([...fixture.matchAll(/\b[A-Z]+_(?:SHIM|SIGNERS)\b/g)].map(m => m[0]));
  assert.deepEqual([...used].sort(), ['MAINWORKS_SHIM', 'MAINWORKS_SIGNERS']);
  for (const name of used) assert.match(real, new RegExp(`\\b${name}\\b`), `${name} is a name the real launcher, sshd config or coordinator uses`);
  assert.match(fixture, /export MAINWORKS_SHIM=/, 'the pre-GY-3891 launcher exports the variable its update-shim body reads');
  assert.match(fixture, /'AcceptEnv MAINWORKS_SIGNERS\\n'/, 'brokenbox accepts the variable the coordinator sends with SetEnv');
});
