import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/** The spec this pin reads; `reads` below is its counter of the page's reads of one /api path. */
const spec = () => readFileSync(join(process.cwd(), 'browser-tests/ui-architecture.spec.ts'), 'utf8');

// GY-5741: browser-tests/ui-architecture.spec.ts failed on the post-verify sweep of a verified commit at load 73.5 on
// 24 cores, and again at load 65.6. Its slow-read case counts the page's reads of /api/architecture across a reload: the
// count began before the reload, so the read the page being left asked on its 5 s poll counted as one asked behind the
// slow one (2 where the case allows 1), and `arrived()` resolved on that vanished read, starting the wait for the header
// before the reloaded page had asked anything — the wait for the page's 10 s line then gave out before the line showed.
// A counter now starts again at the document the reload serves, so it holds the reads of the page now shown.
test('unit:test-browser-tests-ui-architecture-spec-ts-pinned — a read counter starts again at the document a reload serves, so the page being left\'s last read is not counted', () => {
  const reads = spec().split('const reads = (path: string) => {')[1]?.split('\n  };')[0] ?? '';
  assert.ok(reads.length > 0, 'the counter is found');
  assert.match(reads, /page\.on\('response', served\);/, 'the counter follows the document a reload serves');
  assert.match(reads, /const served = \(response: Response\) => \{ if \(response\.request\(\)\.isNavigationRequest\(\) && response\.frame\(\) === page\.mainFrame\(\)\) \{ count = 0; firstAt = 0; \} \}/, "a main frame's own document starts the count and its first read again");
  assert.match(reads, /off: .*page\.off\('response', served\)/, 'off() stops following documents too');
});

// GY-5741: the same case waits for the page's 'The control plane has not answered in 10 seconds' line. The page says it
// 10 s after its own read began, and the wait after the reload allowed 2 s of test budget for that timer on a host at
// load 65-73; the same line's wait at 390 px already allowed 20 s. Every wait now allows 20 s, and the answer that draws
// still arrives first: a page that never showed the line fails the wait.
test('unit:test-browser-tests-ui-architecture-spec-ts-pinned — every wait for the slow-read header allows the page\'s 10 s and a loaded host\'s lag', () => {
  const text = spec();
  assert.match(text, /const slowWait = \{ timeout: 20_000 \};/, 'one allowance for the line');
  const waits = [...text.matchAll(/toHaveText\(slowLabel, (slowWait|\{ timeout: [\d_]+ \})\)/g)].map(match => match[1]);
  assert.equal(waits.length, 3, 'the line is waited for in each slow-read case: slow answer, none, and 390 px');
  assert.deepEqual([...new Set(waits)], ['slowWait'], 'each wait allows the page its 10 s and a loaded host its lag');
});
