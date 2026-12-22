import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MainTopBar } from '../web/components/top-bar.js';

const root = fileURLToPath(new URL('..', import.meta.url));
const filings = fileURLToPath(new URL('./caretaker-filings.test.ts', import.meta.url));

// GY-5802: GY-5657 made a page that has never read say it is checking, not Reconnecting, so only a page that read once and then lost
// the connection says Reconnecting. unit:caretaker-filings-list rendered its offline case with no first read and so expected the old
// wording, which turned the batch gate red. It now renders a page that has read once, and passes.
test('unit:caretaker-filings-pinned — offline before the first read the Caretaker count says checking; offline after a read it says Reconnecting; unit:caretaker-filings-list passes', { timeout: 60_000 }, () => {
  const bar = (lastUpdated: string | null) => renderToStaticMarkup(createElement(MainTopBar, { view: 'work', setView: () => {}, status: undefined, selected: null, features: {}, work: [], observedAt: 0, connected: false, lastUpdated } as unknown as Parameters<typeof MainTopBar>[0]));
  assert.match(bar(null), /<summary class="caretaker-count"><span class="caretaker-label">Caretaker: <\/span>checking…<\/summary>/);
  assert.doesNotMatch(bar(null), /Reconnecting/);
  assert.match(bar('2026-12-08T20:00:00.000Z'), /<summary class="caretaker-count">Reconnecting…<\/summary>/);

  const { NODE_TEST_CONTEXT: _ignored, ...env } = process.env;
  const run = spawnSync(process.execPath, ['--import', import.meta.resolve('tsx'), '--import', import.meta.resolve('./helpers/ignore-css.mjs'), '--test', '--test-reporter=tap', '--test-name-pattern=unit:caretaker-filings-list', filings], { cwd: root, env, encoding: 'utf8', timeout: 50_000 });
  assert.equal(run.status, 0, `unit:caretaker-filings-list fails:\n${run.stdout}${run.stderr}`);
  assert.match(run.stdout, /^# pass 1$/m, `unit:caretaker-filings-list did not run:\n${run.stdout}${run.stderr}`);
});
