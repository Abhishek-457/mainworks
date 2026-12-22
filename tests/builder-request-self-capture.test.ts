import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workerPrompt } from '../src/master/dispatch.js';
import { guideText } from '../src/guide.js';
import { selfCaptureCommand } from '../src/guide/complete.js';

// GY-5598: a Builder on a web/ change captures its own pages at 1280 and 390 px with the product
// review's capture tool and looks at them before complete; the worker guide names the same command
// and says a capture that will not start never blocks the submission.

const brief = (work: { plannedFiles?: string[]; observation?: { files: string[] } } = {}) =>
  workerPrompt({ cliPath: '/cli.mjs' }, { key: 'GY-5598', title: 'Self capture', type: 'feature', ...work } as Parameters<typeof workerPrompt>[1], { principal: 'worker-1' }, 1);

test('unit:builder-request-self-capture — a web/ plan or change carries the capture line for its pages; any other request does not; the guide names the command and the failure rule', () => {
  const work = brief({ plannedFiles: ['web/pages/work.tsx', 'src/api.ts'] });
  assert.ok(work.includes(selfCaptureCommand(['work'])), `the planned web/ page is captured:\n${work}`);
  assert.match(work, /scripts\/product-review-pages\.mjs/);
  assert.match(work, /after-work-1280\.png and after-work-390\.png/);
  assert.match(work, /Before complete, look at your own pages/);
  const shell = brief({ plannedFiles: ['web/app.css'] });
  assert.ok(shell.includes('--pages home,'), 'a shell change captures every page');
  const changed = brief({ plannedFiles: ['src/api.ts'], observation: { files: ['src/api.ts', 'web/pages/settings.tsx'] } });
  assert.ok(changed.includes(selfCaptureCommand(['settings'])), 'a web/ file the last head changed counts like a planned one');
  for (const files of [undefined, [], ['src/master/dispatch.ts', 'tests/web.test.ts', 'browser-tests/work.spec.ts', 'docs/web/guide.md']]) {
    assert.equal(brief(files ? { plannedFiles: files } : {}).includes('product-review-pages.mjs'), false, `${JSON.stringify(files)}: no capture line`);
  }
  const guide = guideText('complete');
  assert.ok(guide.includes(selfCaptureCommand(['PAGES'])), 'the guide names the same command');
  assert.match(guide, /fails to start, submit anyway and say so in the completion note/);
  assert.match(guide, /never block on it/);
});
