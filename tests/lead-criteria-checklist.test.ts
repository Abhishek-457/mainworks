import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { main } from '../src/cli/index.js';
import { reviewStandard } from '../src/review-prompt.js';
import { headlessReviewAnswer, reviewDiff, reviewPrompt } from '../src/reviewer-prompt.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';

// GY-5270: the Lead's criteria guidance for a user-facing item covers the four feature risks the
// shared page guard cannot know and forbids restating guard rules; the reviewer's blocking standard
// blocks weakening the page guard or seed, including adding data-layout-guard-ignore without
// authorizing criteria.

async function printed(argv: string[]) {
  const lines: string[] = [];
  const log = console.log;
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try { await main(argv); } finally { console.log = log; }
  return lines.join('\n');
}

test('e2e:lead-criteria-checklist — lead guide lists the four web/ criteria checks and forbids restating page-guard rules', async () => {
  const guide = await printed(['lead', 'guide']);
  assert.match(guide, /web\/.*user-read CLI output/i, 'names items touching web/ or user-read CLI output');
  assert.match(guide, /bounded or paged.*realistic seed/i, 'check 1: bounded or paged list/query proved against the realistic seed');
  assert.match(guide, /merge or live event arrives mid-view/i, 'check 2: behaviour when a merge or live event arrives mid-view');
  assert.match(guide, /failure and empty state.*action or external call/i, 'check 3: failure and empty state of any new action or external call');
  assert.match(guide, /viewer or maintainer.*permissions/i, 'check 4: what a viewer or maintainer sees if permissions are touched');
  assert.match(guide, /not restate rules the page guard already enforces/i, 'forbids restating rules the page guard already enforces');
});

test('e2e:lead-criteria-checklist — reviewer prompt for a diff adding data-layout-guard-ignore without authorizing criteria lists it as blocking', async () => {
  const root = await temporaryDirectory('lead-criteria-checklist');
  const write = (path: string, content: string) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  };
  write('web/pages/work.tsx', 'export function WorkPage() { return <main><h1>Work</h1></main>; }\n');
  const { head: base } = await gitRepo({ root, files: {} });
  git(root, 'checkout', '-q', '--detach');
  write('web/pages/work.tsx', 'export function WorkPage() { return <main data-layout-guard-ignore="true"><h1>Work</h1></main>; }\n');
  git(root, 'add', '-A');
  git(root, 'commit', '-q', '-m', 'add data-layout-guard-ignore');
  const head = git(root, 'rev-parse', 'HEAD');

  const diff = await reviewDiff(root, base, head);
  assert.match(diff, /\+.*data-layout-guard-ignore/, 'diff adds data-layout-guard-ignore');

  const criteria = [{ id: 'AC-1', text: 'Work page renders its heading', proofs: ['e2e:work-page'] }];
  const binding = { key: 'GY-9999', pr: 1, sha: head, baseSha: base, policyRevision: 1 };
  const prompt = reviewPrompt(
    { repository: 'owner/repo', cliPath: '/bin/mainworks.mjs' },
    binding,
    undefined,
    undefined,
    criteria,
    undefined,
    ['web/pages/work.tsx'],
    null,
    null,
    null,
    { head, baseTip: base, answer: `${diff}\n${headlessReviewAnswer(binding.key, false)}` },
  );
  const standard = reviewStandard({ key: binding.key, head, base }, criteria, ['web/pages/work.tsx']);

  for (const [label, text] of [['reviewPrompt', prompt], ['reviewStandard', standard]] as const) {
    assert.match(text, /A BLOCKING finding/i, `${label} includes the blocking standard`);
    assert.match(
      text,
      /removing a page-guard route,\s*shrinking the seed,\s*raising a guard limit,\s*or adding data-layout-guard-ignore without criteria asking for it weakens requirements and blocks/i,
      `${label} lists guard/seed weakening and unauthorized data-layout-guard-ignore as blocking`,
    );
  }
});
