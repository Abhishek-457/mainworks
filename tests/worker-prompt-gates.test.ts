import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { workerPrompt } from '../src/master/dispatch.js';
import { guideText } from '../src/guide.js';
import { workerFastGates, workerFastGatesCommand, workerFastGatesSentence } from '../src/master/worker-fast-gates.js';

// GY-3489: the sync, the gates and review self are items of the brief's one pre-submit list.
// GY-1797: the fast mechanical gates — the module and docs budget tests, the docs growth and
// glossary gates, the wall-clock bomb scan, the CI shard map and the docs page checker — each run
// locally in seconds, and each is a check CI fails a whole rework round on when a worker ships
// past it. The worker request now states its before-push discipline in order: the sync
// instruction (run `sync GY-N` before submitting), then the gates as one command line, then the
// request's standing complete instruction, so a budget or page-invariant failure is fixed in the
// session, not in a CI round. The gates exist only in this repository's tree, so the launcher
// names them only when the checkout it runs from carries every one of them, handing that fact to
// the prompt as an input; a request for any other managed repository renders byte-identical to
// the request as it was before GY-1797. The list is one exported constant in its own module
// (src/master/worker-fast-gates.ts) beside the prompt — dispatch.ts sits within a few lines of its
// 800-line budget, and the item's first attempt merged at 801 and was reverted by the very gate it
// names. unit:worker-request-names-fast-gates proves the request renders the gates it is told of;
// whether this checkout still carries them is the launcher's reading, not pinned here.

const root = fileURLToPath(new URL('..', import.meta.url));
const cli = '/bin/mainworks.mjs';
const gates = [...workerFastGates.tests];
const gatesIn = (text: string) => gates.filter(gate => text.includes(gate));
const render = (fastGates?: boolean, dependencies?: Parameters<typeof workerPrompt>[4], maps?: Parameters<typeof workerPrompt>[7]) =>
  workerPrompt({ cliPath: cli, ...(fastGates === undefined ? {} : { fastGates }) }, { key: 'GY-1', title: 'Fast gates' }, { principal: 'mainworks-test-1' }, 1, dependencies ?? null, null, null, maps ?? null);
const sync = `1. Run node ${cli} sync GY-1 and resolve conflicts. `;

test('unit:worker-request-names-fast-gates — the request names the fast mechanical gates and their one command line, after the sync instruction and before the complete instruction, and an input that adds nothing leaves the request byte-identical', () => {
  const request = render(true);
  // The request carries the sync instruction and the gates sentence, and the gates run as one
  // command line: the whole list in a single code span, the test files in one harness run.
  assert.ok(request.includes(sync), 'the request carries the sync instruction');
  assert.ok(request.includes(workerFastGatesSentence), 'the request carries the fast-gates sentence');
  assert.deepEqual(workerFastGatesSentence.match(/`[^`]*`/g), [`\`${workerFastGatesCommand}\``], 'the sentence names exactly one command line, in one code span');
  assert.ok(request.includes(workerFastGatesCommand), 'the request carries the one command line');
  assert.deepEqual(gatesIn(request), gates, 'the request names every gate in the constant');
  // Order, in the pre-submit list: the sync instruction, then the gates sentence, both before the
  // closing line that ends with complete, so the gates run after the sync and before the submission.
  const syncAt = request.indexOf(sync), gatesAt = request.indexOf(workerFastGatesSentence), closing = request.indexOf('end with complete');
  assert.ok(syncAt >= 0 && syncAt < gatesAt, 'the gates sentence sits after the sync instruction');
  assert.ok(gatesAt >= 0 && gatesAt < closing, 'the gates sentence sits before the closing line');
  assert.equal(request.indexOf('sync GY-1'), syncAt + `1. Run node ${cli} `.length, 'the sync instruction is the first mention of sync');
  // GY-2972: the standing sync rule the request's instruction names prints from guide sync; the
  // repository's own AGENTS.md block stays short and names the guide topics.
  assert.match(guideText('sync'), /Run `sync GY-N` before submitting\./, 'the standing sync instruction the request names as a guide topic');
  assert.match(readFileSync(`${root}AGENTS.md`, 'utf8'), /guide TOPIC/, 'the block names guide TOPIC');
  // Purity, as today: the request is a pure function of its inputs, and an input that adds
  // nothing adds nothing to the request.
  assert.equal(render(true), request, 'the same input renders byte-identical');
  assert.equal(render(true, { shared: [] }), request, 'empty dependencies add nothing');
  assert.equal(render(true, null, []), request, 'empty verification maps add nothing');
  // An input that adds sections adds the section once, never a second copy.
  const withSections = workerPrompt(
    { cliPath: cli, repository: 'owner/mainworks', fastGates: true },
    { key: 'GY-1', title: 'Fast gates', description: 'Touches src/master/dispatch.ts.' },
    { principal: 'mainworks-test-1' }, 2,
    { shared: [{ name: 'node_modules', source: '/opt/mainworks/node_modules', how: 'reachable' }] },
  );
  assert.equal(withSections.split(workerFastGatesSentence).length - 1, 1, 'the sentence appears exactly once however much else the input adds');
  assert.equal(withSections.split(sync).length - 1, 1, 'the sync instruction appears exactly once');
  assert.deepEqual(gatesIn(withSections), gates, 'every gate is still named once');
  // A checkout that carries none of these files — any other managed repository — names no gate,
  // and its request is this request minus the gates sentence; it still syncs before complete.
  const other = render(false);
  assert.equal(other, request.replace(workerFastGatesSentence, ''), "another repository's request differs only by the gates sentence");
  assert.ok(!other.includes('fast gates') && gatesIn(other).length === 0 && other.includes(sync), "another repository's request names no gate and still syncs");
  assert.equal(render(), other, 'a request whose launcher said nothing of the gates renders as before');
  assert.equal(workerPrompt({ cliPath: cli, repository: 'owner/mainworks' }, { key: 'GY-1', title: 'Fast gates' }, { principal: 'mainworks-test-1' }, 1), other, 'the repository name alone adds nothing: the gates are an input the launcher reads from its checkout');
});

test('unit:worker-prompt-names-review-self — every worker request names review self with the item key and the configured CLI, before the autonomous-session line (GY-1987)', () => {
  // The instruction is unconditional: any item's request carries it, with the configured CLI path
  // and the item's key, so the worker judges its own diff by the reviewer's standard before it
  // submits, and the sentence sits directly before the autonomous-session line that ends the
  // request, so reading order runs: do the work, self-review it, then decide and act on your own.
  const sentence = (cli: string, key: string) => `3. Run node ${cli} review self ${key} and fix each BLOCKING finding. `;
  for (const fastGates of [true, false]) {
    const request = render(fastGates);
    assert.ok(request.includes(sentence(cli, 'GY-1')), 'the request names review self with the configured CLI and the item key');
    const at = request.indexOf(sentence(cli, 'GY-1')), autonomous = request.indexOf('You decide and act on your own');
    assert.ok(at >= 0 && at < autonomous, 'the self-review instruction sits before the autonomous-session line');
    assert.equal(request.split(sentence(cli, 'GY-1')).length, 2, 'the instruction appears exactly once');
    assert.ok(request.indexOf('review self') === at + `3. Run node ${cli} `.length, 'the self-review instruction is the first mention of review self');
  }
  // An item with everything attached — criteria and a description — carries
  // the same instruction, naming its own key.
  const full = workerPrompt(
    { cliPath: cli, repository: 'owner/mainworks', fastGates: true },
    { key: 'GY-2', title: 'Anything', criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:works'] }], description: 'Anything at all.' },
    { principal: 'mainworks-test-1' }, 3,
  );
  assert.ok(full.includes(sentence(cli, 'GY-2')), 'any item\'s request names review self with its own key');
  // The sentence is a pure function of its inputs: the same item renders byte-identical requests.
  assert.equal(workerPrompt({ cliPath: cli }, { key: 'GY-2', title: 'Anything' }, { principal: 'mainworks-test-1' }, 3), workerPrompt({ cliPath: cli }, { key: 'GY-2', title: 'Anything' }, { principal: 'mainworks-test-1' }, 3), 'the same inputs render byte-identical');
});
