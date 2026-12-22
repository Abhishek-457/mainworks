import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// GY-5705: the post-verify sweep failed test:browser-tests/home-is-map.spec.ts on the verified commit. A sign-in
// link's page verifies with its own /api/status read, under the same 30 s it gives reaching the server
// (web/pages/login.tsx, VERIFY_TIMEOUT_MS). The plane answers a status read from its last computation unless that is
// over 10 s old (statusRefreshMs/statusMaxAgeMs in src/server/status-refresh.ts), and the first compute after this
// checkout was mapped and served took 30-36 s on the trial host (status.ts: servingReport and liveRelease read git).
// The link's own read therefore ran past the deadline and the page stayed on "Verifying connection…", never reaching
// the Map: the spec raced the computation its own fixture had to finish. servingCheckout() builds the git runner on
// the plane's first status read and keeps it, so 'default' rooted every later read at this process's full checkout;
// the spec now roots it at the clone the spec prepared, which answers rev-parse/show/rev-list at once, and reads
// status itself until an answer comes at once before each sign-in. The landing assertions are unchanged.
const spec = () => readFileSync(join(process.cwd(), 'browser-tests/home-is-map.spec.ts'), 'utf8');

test('unit:test-browser-tests-home-is-map-spec-ts-pinned — the spec warms the plane\'s status read before each sign-in, so a sign-in link is never verified against a cold computation', () => {
  const source = spec();
  // The warm read is the spec's own: read status until one answer comes at once, bounded, else it says so.
  assert.match(source, /const warmStatus = async \(\) => \{\n\s+for \(let attempt = 0; attempt < 40; attempt\+\+\) \{/, 'the spec reads the plane status until one answer comes at once');
  assert.match(source, /await call\(adminToken, 'status'\);\n\s+if \(Date\.now\(\) - at < 1_000\) return;/, 'warm only when one answer comes at once, so the page\'s own read is answered from the computed answer');
  assert.match(source, /throw new Error\('the plane never answered a status read at once'\)/, 'a plane that never answers at once fails the spec instead of verifying a cold read');
});

test('unit:test-browser-tests-home-is-map-spec-ts-pinned — the plane reads git in the clone the spec prepared, never in the full checkout the spec runs from', () => {
  const source = spec();
  assert.match(source, /import \{ gitRunnerFor \} from '\.\.\/src\/merge-writer\/local-observation';/, 'the spec builds a runner rooted where it means');
  assert.match(source, /gitRunner: gitRunnerFor\(clone\)/, 'the plane status reads run git in the prepared clone');
  assert.doesNotMatch(source, /gitRunner: 'default'/, "the plane never reads git through servingCheckout()'s working-directory default");
});

test('unit:test-browser-tests-home-is-map-spec-ts-pinned — every sign-in in the spec (two links with no page named, and the token after signing out) warms first and still lands on the Map', () => {
  const source = spec();
  const lines = source.split('\n');
  // The three sign-ins of this spec, each preceded (within the same block) by the warm read and followed by the Map assertion.
  const signIns = lines.map((line, index) => ({ line: line.trim(), index })).filter(entry => /await signInWithLink\(page, plane\.url, ''\);|await signIn\(page, null, adminToken\);/.test(entry.line));
  assert.equal(signIns.length, 3, 'the spec signs in three times: two links naming no page and the token after signing out');
  for (const { index } of signIns) {
    const before = lines.slice(Math.max(0, index - 6), index).join('\n');
    assert.match(before, /await warmStatus\(\);/, `the sign-in at line ${index + 1} warms the plane's status read first`);
    const after = lines.slice(index + 1, index + 4).join('\n');
    assert.match(after, /getByRole\('heading', \{ name: 'Map', exact: true, level: 1 \}\)\)\.toBeVisible/, `the sign-in at line ${index + 1} still lands on the Map`);
  }
});
