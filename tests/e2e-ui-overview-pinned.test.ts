import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

// GY-5135: the scheduled full run of e2e:ui-overview failed "onboarding and configured accounts remain
// reachable as admin" at "Machine setup" after "Refresh status": not found within the 5 s an expect
// allows. That test pauses the page clock, so the click's recheck is the one read that brings the loop's
// hosts to the page: refresh() reads the snapshot, status and board together, and the page changes only
// once all three have answered, which on the loaded host outlasted the expect. Each recheck now waits for
// every read refresh() awaits (answered, whatever its status), and the expect after it covers only the
// render (GY-4922).

const read = (path: string) => readFileSync(join(process.cwd(), path), 'utf8');
const spec = read('browser-tests/ui-overview.spec.ts');
const start = spec.indexOf("test(`e2e:ui-overview — onboarding and configured accounts remain reachable as ${role}`");
const end = start < 0 ? -1 : spec.indexOf("\nimport { temporaryDirectory }", start);
const body = start < 0 || end < 0 ? '' : spec.slice(start, end);
// The paths refresh() reads together before it updates the page: the reads a recheck must wait for.
const gating = /async function refresh\(epoch: number\) \{[^\n]*Promise\.all\(\[([^\]]*)\]/.exec(read('web/main.tsx'))?.[1].match(/api\('[^']+'/g)?.map(call => call.slice(5, -1)) ?? [];

test("unit:e2e-ui-overview-pinned — each recheck of the onboarding test waits, from before its click, for every read refresh() awaits before the page changes, and every Check connection and Refresh status click goes through it", () => {
  assert.ok(body, 'the onboarding test is in browser-tests/ui-overview.spec.ts');
  assert.deepEqual(gating, ['work-snapshot', 'status', 'board'], 'refresh() in web/main.tsx reads the snapshot, status and board together before the page changes');
  const helper = /const recheck = async \(button: 'Check connection' \| 'Refresh status'\) => \{([\s\S]*?)\n\s*\};/.exec(body)?.[1] ?? '';
  assert.ok(helper, 'the test has one recheck helper for its two recheck buttons');
  const [before, after] = helper.split('.click();').map(part => part.trim());
  assert.ok(before && after, 'the helper clicks its button');
  for (const path of gating) assert.ok(before.includes(`answered(page, '${path}'`), `${path}: its read is awaited from before the click`);
  assert.equal(after, 'await reads;', 'the reads are waited for after the click');
  assert.equal(body.match(/await recheck\('Check connection'\);/g)?.length, 2, 'both Check connection clicks wait for their reads');
  assert.equal(body.match(/await recheck\('Refresh status'\);/g)?.length, 3, 'all three Refresh status clicks wait for their reads');
  assert.doesNotMatch(body, /name: '(?:Check connection|Refresh status)', exact: true \}\)\.click\(\)/, 'no recheck button is clicked without waiting for its reads');
});

// GY-5277: the post-verify sweep failed e2e:ui-overview's human-decision test on main twice, on two hosts
// under load. After the operator's click it read the store for the answer inside the 5 s an expect allows;
// the suite is fullyParallel, so that click's write shares the host (and the run's Postgres cluster) with
// the 4,000-item workload test, and the answer is one transaction (answerHumanDecision in
// src/server/waits.ts) with no 5 s contract: on the loaded host it outlasted the poll. The test now waits,
// from before its click, for the response of the write the page sends, and then reads the store once: the
// same signal the rechecks above wait for.
const decisionStart = spec.indexOf("test('e2e:ui-overview — a real human decision");
const decision = decisionStart < 0 ? '' : spec.slice(decisionStart, spec.indexOf('\nimport { loopPresenceHeader', decisionStart));
// The page posts the operator's answer to work/<item id>/<the open request row's command> (openHumanRequests in src/model/human-request.ts).
const answerCommand = /rule: parkRule\.kind, work: item\.key, id: item\.id,[\s\S]*?post: \{ command: '([^']+)'/.exec(read('src/model/human-request.ts'))?.[1];

test('unit:e2e-ui-overview-pinned — the operator answer waits, from before its click, for the response of the write the page sends, and never reads the store inside the 5 s an expect allows', () => {
  assert.ok(decision && answerCommand, 'the human-decision test is in browser-tests/ui-overview.spec.ts, and the open request row names the command the page posts');
  const waited = new RegExp(`const written = answered\\(page, \`work\\/\\$\\{item\\.id\\}\\/${answerCommand}\`\\);\\s*await page\\.getByRole\\('button', \\{ name: \\/Approve the paid plan\\$\\/ \\}\\)\\.click\\(\\);\\s*await written;`);
  assert.match(decision, waited, `the operator answer waits, from before its click, for the response of the page's work/<item id>/${answerCommand} write`);
  assert.doesNotMatch(decision, /expect\.poll\(/, 'the human-decision test has no expect.poll: each is bounded by the 5 s an expect allows, which a loaded host outlasts');
  assert.match(decision, /\?\.humanRequest \?\? null\)\.toBeNull\(\);\s*expect\(\(await plane\.store\.workItem\(item\.id\)\)\?\.humanRequests\?\.at\(-1\)\?\.answer\?\.outcome\)\.toBe\('provided'\);/, 'once the write has answered, the request is cleared and the answer is recorded as provided');
});

// GY-5445: the batch gate failed e2e:ui-overview's mid-desktop test at the Caretaker count: 6, not 7. The 7th fault
// is the page's own report of its failed /api/flow read (web/beacon.ts), which the pill shows only after a status
// read sent after that report has answered. The dashboard reads status every 5 s (web/main.tsx), and on the loaded
// host the next read did not answer within the 5 s an expect allows. The test now waits, from before sign-in, for the
// report's response and then for the next status read, so the expect covers only the render.
const midStart = spec.indexOf("test('e2e:ui-overview — mid-desktop widths fit without clipping");
const mid = midStart < 0 ? '' : spec.slice(midStart);

test('unit:e2e-ui-overview-pinned — the mid-desktop test reads the Caretaker count only after the flow fault report and a status read sent after it have answered', () => {
  assert.ok(mid, 'the mid-desktop test is in browser-tests/ui-overview.spec.ts');
  assert.match(read('web/main.tsx'), /poll\(load, 5000\)/, 'the dashboard reads status every 5 s, as long as an expect allows');
  assert.match(read('web/beacon.ts'), /const endpoint = '\/api\/caretaker\/faults';/, 'the page reports its failed reads to /api/caretaker/faults');
  const count = mid.indexOf("toHaveAttribute('data-caretaker-faults', '7')");
  const signIn = mid.indexOf("await signIn(page, '#overview', 'test-human-operator');");
  const report = /const reported = page\.waitForResponse\(response => new URL\(response\.url\(\)\)\.pathname === '\/api\/caretaker\/faults' && [^\n]*'\/api\/flow answered 503'/.exec(mid);
  assert.ok(count > 0 && signIn > 0, 'the test signs in and checks the Caretaker count');
  assert.ok(report && report.index < signIn, 'the flow fault report is awaited from before sign-in');
  const between = mid.slice(signIn, count);
  const awaited = between.indexOf('await reported;');
  const status = between.indexOf("await (await page.waitForRequest(request => new URL(request.url()).pathname === '/api/status')).response()");
  assert.ok(awaited > 0, 'the report has answered before the count is read');
  assert.ok(status > awaited, 'a status read sent after the report has answered before the count is read');
});
