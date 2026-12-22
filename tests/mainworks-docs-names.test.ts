import { legacyName, legacyPrefix } from "../bin/legacy-names.mjs";
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// GY-3712: the docs follow the code — README and the CLI guide name the Mainworks settings and
// paths. The old command notice is retired; the installed-command migration has its own proof.
const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
// README embeds the "Where things run" diagram, so its paths count as README text.
const diagram = readFileSync(new URL('../docs/diagrams/where-things-run.svg', import.meta.url), 'utf8');
const cli = new URL('../src/cli.ts', import.meta.url);
const guide = (...args: string[]) => execFileSync(process.execPath, ['--import', 'tsx', cli.pathname, 'guide', ...args], { encoding: 'utf8' });
const topics = ['claim', 'sync', 'complete', 'park', 'blocked', 'review', 'proof', 'upgrade', 'master', 'setup', 'infra', 'publishing', 'runtimes'];
function checkOne(name: string, text: string) {
  assert.doesNotMatch(text, new RegExp(legacyPrefix + '_'), `${name} uses only current settings`);
  assert.doesNotMatch(text, new RegExp(legacyName, 'i'), `${name} uses only the current product name and paths`);
}

test('e2e:mainworks-docs-names — guide master and README name only the current command and settings', () => {
  const master = guide('master');
  assert.ok(master.includes('MAINWORKS_URL'), 'guide master names MAINWORKS_URL');
  checkOne('guide master', master);
  checkOne('README.md', readme);
});

test('e2e:mainworks-docs-names — every guide topic and the index name only MAINWORKS_* settings and Mainworks paths', () => {
  checkOne('docs/diagrams/where-things-run.svg (embedded in README.md)', diagram);
  checkOne('guide', guide());
  for (const topic of topics) checkOne(`guide ${topic}`, guide(topic));
  checkOne('master guide', execFileSync(process.execPath, ['--import', 'tsx', cli.pathname, 'master', 'guide'], { encoding: 'utf8' }));
});
