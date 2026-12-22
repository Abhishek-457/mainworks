import { legacyName } from '../bin/legacy-names.mjs';
// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderHelp } from '../src/cli/index.js';
import { guideList, guideText, guideTopicList } from '../src/guide.js';
import { masterGuide } from '../src/master/guide.js';
import { authorLine, ownerAttentionLine, workerCommitterEnvironment } from '../src/check-in-author.js';
import { trialAuthor } from '../src/merge-writer/trial.js';
import { deployKeyTitle } from '../src/install/deploy-key.js';
import { mainworksGitIdentity } from '../src/up.js';
import { managedInstructions } from '../src/repository-setup.js';

// GY-3872, GY-5025: the strings Mainworks shows a person say Mainworks. The former name appears
// in none of them; installs created under it keep working through bin/legacy-names.mjs alone.

const root = fileURLToPath(new URL('..', import.meta.url));
const source = (path: string) => readFileSync(join(root, path), 'utf8');
const sources = (directory: string) => readdirSync(join(root, directory)).filter(name => /\.tsx?$/.test(name)).map(name => source(join(directory, name)));

/** Every string a person reads, by where they read it. */
const shown: Record<string, string[]> = {
  'CLI output': [renderHelp(), guideList(), ...guideTopicList.map(topic => guideText(topic)), masterGuide, ownerAttentionLine],
  'status text': [source('src/model/next-action.ts'), source('src/model-boundary/liveness.ts')],
  'page text': [...sources('web/pages'), ...sources('web/components'), source('web/glossary.ts')],
  'commit identities': [trialAuthor, `${trialAuthor}@users.noreply.invalid`, ...Object.values(workerCommitterEnvironment('mainworks-codex-2')), authorLine(null), ...Object.values(mainworksGitIdentity)],
  'key titles': [deployKeyTitle('host')],
  'AGENTS.md': [source('AGENTS.md'), managedInstructions('')],
  'README.md': [source('README.md')],
};

test('unit:no-old-name-where-a-person-reads — CLI output, status text, page text, commit identities, key titles, AGENTS.md and README.md say Mainworks, and the former name appears in none of them', () => {
  const found: string[] = [];
  for (const [where, texts] of Object.entries(shown)) {
    for (const text of texts) for (const word of text.match(new RegExp('[\\w.@~/$*…-]*' + legacyName + '[\\w.@~/$*…-]*', 'gi')) ?? []) {
      const token = word.replace(/^[^\w.@~/]+|[.…*]+$/g, '').replace(/[.…*]+$/g, '');
      found.push(`${where}: ${token}`);
    }
  }
  assert.deepEqual([...new Set(found)], [], 'the old name where a person reads it');
  assert.match(trialAuthor, /^mainworks-/); assert.match(deployKeyTitle('host'), /^mainworks-/);
  assert.match(source('AGENTS.md'), /^# Working on Mainworks/);
  assert.doesNotMatch(source('AGENTS.md'), new RegExp(legacyName, 'i'));
});
