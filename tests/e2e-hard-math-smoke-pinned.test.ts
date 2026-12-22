import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pinnedPython } from '../benchmarks/hard-math/python.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { runFixture } from './helpers/hard-math-fixture.js';

// GY-5781: the e2e case's controlled fixture submitted heads without the Builder trial check GY-5609
// requires, so the build gate refused every merge: `e2e:hard-math-smoke` died at work/*/merge-record.
// The fixture now runs `check trial` before each complete and answers it as a host does; this pins it.
const python=await pinnedPython(await temporaryDirectory('hard-math-pinned-python',process.cwd()));

test('unit:e2e-hard-math-smoke-pinned — every head the controlled fixture submits carries the Builder trial check that lets its merge land', {timeout:210_000}, async()=>{
  const receipt=await runFixture(python,'pinned',{haltAfterFirstLanding:true},1000,'team');
  const landed=receipt.work.filter(work=>work.merge);
  assert.equal(landed.length,3,`the first wave lands on the check each head records: ${receipt.reason}`);
  for(const work of landed) {
    const record=work.record as {passedTrialCheck?:{head:string}|null;delivery?:{mergeSha?:string}|null};
    assert.equal(record.passedTrialCheck?.head,work.candidate,`${work.component} landed on the Builder trial check of its own head`);
    assert.equal(record.delivery?.mergeSha,work.merge,`${work.component} landed as the merge writer delivered it`);
  }
  assert.ok(!receipt.failures.some(failure=>/No passing Builder trial check/.test(failure.reason)),receipt.reason);
});
