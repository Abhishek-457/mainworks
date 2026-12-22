import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { Work } from '../src/model.js';
import { deliveryStages } from '../src/model/delivery-stages.js';
import { guideStages, stripStages } from '../web/stages.js';
import { PipelineRow } from '../web/components/task-evidence.js';
import GuidePage from '../web/pages/guide.js';

// GY-5169: a change that removes or renames a delivery stage updates every web/ label and timing
// for it too. 193de141b6e6 dropped the per-head trial and the item page kept "Test merge". The
// stage strip and the Guide now read the loop's one stage list through web/stages.ts, whose two
// records name every stage of that list and nothing else: a stage the loop removes, renames or adds
// fails the web build's type check until both follow. This file runs that type check — the real
// compiler under the repository's own tsconfig — on the real records, against the list as such a
// change leaves it, and renders the two views as the dashboard serves them.

const root = fileURLToPath(new URL('..', import.meta.url));
const listFile = join(root, 'src/model/delivery-stages.ts'), wordsFile = join(root, 'web/stages.ts');
const lines = readFileSync(wordsFile, 'utf8').split('\n');
/** The lines (first and last, 1-based) a record's object literal spans: from its declaration to the line that closes it. */
const spanOf = (name: 'stripStages' | 'guideStages') => {
  const first = lines.findIndex(line => line.startsWith(`export const ${name}`)) + 1;
  return [first, first + lines.slice(first - 1).findIndex(line => line.startsWith('};'))];
};
const stripSpan = spanOf('stripStages'), guideSpan = spanOf('guideStages');
/** Which record each refusal is in: the strip's, the Guide's, or neither. */
const recordOf = (line: number) => line >= stripSpan[0] && line <= stripSpan[1] ? 'strip' : line >= guideSpan[0] && line <= guideSpan[1] ? 'guide' : 'outside both';

const config = ts.getParsedCommandLineOfConfigFile(join(root, 'tsconfig.json'), {}, { ...ts.sys, onUnRecoverableConfigFileDiagnostic: diagnostic => { throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n')); } })!;
const options = { ...config.options, noEmit: true };

/** The loop's list as a change leaves it: the same module, with these stage ids. */
const listOf = (ids: readonly string[]) => `export const deliveryStages = ${JSON.stringify(ids)} as const;\nexport type DeliveryStage = typeof deliveryStages[number];\n`;

/**
 * What the web build's type check says about the dashboard's stage words once the loop's list reads
 * `list`: each refusal's record and message. Without `list` the real file is read.
 */
function webBuild(list?: string): { record: string; message: string }[] {
  const host = ts.createCompilerHost(options);
  if (list) { const read = host.readFile.bind(host); host.readFile = path => path === listFile ? list : read(path); }
  const program = ts.createProgram([wordsFile], options, host);
  const file = program.getSourceFile(wordsFile)!;
  return [...program.getSyntacticDiagnostics(file), ...program.getSemanticDiagnostics(file)].map(diagnostic => ({
    record: recordOf(file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line + 1), message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
  }));
}

/** The `data-stage` of each list item, in order. */
const stagesIn = (html: string) => [...html.slice(0, html.indexOf('</ol>')).matchAll(/<li[^>]*\bdata-stage="([^"]+)"/g)].map(match => match[1]!);

/** A change handed in and approved, waiting for the merge writer. */
const queued = {
  id: 'w-1', key: 'GY-1', candidate: { sha: 'a'.repeat(40) }, submission: { epoch: 1, pr: 0 }, policy: { review: true }, delivery: undefined,
  pipeline: { attempts: [{ epoch: 1, owner: 'builder', claimedAt: '2026-12-07T08:00:00.000Z', endedAt: '2026-12-07T08:10:00.000Z', end: 'submitted' }], submittedAt: '2026-12-07T08:10:00.000Z', resubmittedAt: '2026-12-07T08:10:00.000Z', reworkRounds: 0, interventions: { blocked: 0, requirements: 0 } },
  observation: { reviews: [{ reviewer: 'reviewer', sha: 'a'.repeat(40), state: 'APPROVED', submittedAt: '2026-12-07T08:14:00.000Z' }] }, mergeLedger: null,
} as unknown as Work;

test('unit:lesson-4fcc4191-enforced — the stage strip and the Guide read the loop\'s one stage list, and the web build\'s type check passes on their words for it', () => {
  // `npm run build` type-checks first, with tsc over this tsconfig, and that program compiles web/stages.ts: that is what makes a stale word a failed web build.
  assert.ok(config.fileNames.includes(wordsFile), 'web/stages.ts is in the type check\'s program');
  assert.ok(deliveryStages.length >= 2, 'the loop lists its stages');
  assert.deepEqual(webBuild(), [], 'the dashboard\'s words name every stage of the loop\'s list and nothing else');
  for (const [name, record] of [['stripStages', stripStages], ['guideStages', guideStages]] as const) assert.deepEqual(Object.keys(record), [...deliveryStages], `${name} is keyed by the loop's list, in its order`);
  // As rendered: the strip shows each stage it times and the Guide one card per stage, both in the loop's order.
  const strip = renderToStaticMarkup(createElement(PipelineRow, { item: queued, timings: null, gate: { verified: false, reverted: false }, servedAt: null, median: null, now: Date.parse('2026-12-07T08:20:00.000Z') }));
  assert.deepEqual(stagesIn(strip.slice(strip.indexOf('<ol>'))), deliveryStages.filter(stage => stripStages[stage] !== null), 'the strip reads its stages from the list');
  const guide = renderToStaticMarkup(createElement(GuidePage, { setView: () => {} }));
  const flow = guide.slice(guide.indexOf('<ol class="guide-flow">'));
  assert.deepEqual(stagesIn(flow), [...deliveryStages], 'the Guide reads its cards from the list');
  // The words of the stage the loop removed in 193de141b6e6 are gone from both pages.
  assert.doesNotMatch(`${strip}${guide}`, /test merge/i);
});

test('unit:lesson-4fcc4191-enforced — a stage the loop removes breaks the web build until the strip\'s timing and the Guide\'s card drop it', () => {
  for (const removed of deliveryStages) {
    const refused = webBuild(listOf(deliveryStages.filter(stage => stage !== removed)));
    assert.deepEqual(refused.map(entry => entry.record), ['strip', 'guide'], `removing ${removed}: both records are refused`);
    for (const entry of refused) assert.match(entry.message, new RegExp(`'${removed}' does not exist`), `removing ${removed}: the web build names the stale word`);
  }
});

test('unit:lesson-4fcc4191-enforced — a stage the loop renames or adds breaks the web build the same way', () => {
  const renamed = webBuild(listOf(deliveryStages.map(stage => stage === 'merge' ? 'land' : stage)));
  assert.deepEqual(renamed.map(entry => entry.record), ['strip', 'guide'], 'a renamed stage is refused in both records');
  for (const entry of renamed) {
    assert.match(entry.message, /'merge' does not exist/, 'the old name is a stale word');
    assert.match(entry.message, /"land"/, 'the type the build names carries the new one');
  }
  const added = webBuild(listOf([...deliveryStages, 'canary']));
  assert.deepEqual(added.map(entry => entry.record), ['strip', 'guide'], 'an added stage is owed a word in both records');
  for (const entry of added) assert.match(entry.message, /Property 'canary' is missing/);
});
