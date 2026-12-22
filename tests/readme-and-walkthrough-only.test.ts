import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

// GY-3109: one short README and one walkthrough video replace the documentation pages.
const root = new URL('..', import.meta.url);
const read = (path: string) => readFileSync(new URL(path, root), 'utf8');
const video = 'docs/diagrams/how-mainworks-works.mp4', gif = 'docs/diagrams/how-mainworks-works.gif';

/** The movie's length in seconds, from the MP4's mvhd box. */
function mp4Seconds(bytes: Buffer) {
  const at = bytes.indexOf('mvhd');
  assert.ok(at > 0, 'the MP4 has a movie header');
  const v1 = bytes[at + 4] === 1;
  const scale = bytes.readUInt32BE(at + (v1 ? 24 : 16));
  const duration = v1 ? Number(bytes.readBigUInt64BE(at + 28)) : bytes.readUInt32BE(at + 20);
  return duration / scale;
}

test('unit:readme-and-walkthrough-only — docs/ holds only the walkthrough media, its re-render steps, the where-things-run diagram, the README media (GY-3926) the UX findings (GY-3962) the Release test-stage guide (GY-4901) the owner Factory UI handoff and Delivery review captures (GY-5052) the goal reference designs (GY-5107) and the how-it-works page (GY-5668), README is one short page embedding them with setup steps, and the video shows the current roles and delivery flow', () => {
  // GY-5107: a goal's reference design (docs/references/<goal>.html) is a picture a work item adds for its goal, not a documentation page; every other file under docs/ is listed here.
  const tracked = execFileSync('git', ['ls-files', '--', 'docs'], { cwd: root, encoding: 'utf8' }).split('\n').filter(path => path && !path.startsWith('docs/references/')).sort();
  const deliveryCaptures = ['cases-admin', 'cases-reader', 'controls-admin', 'controls-reader', 'failed', 'stale',
    'workload-failed-releases', 'workload-failed-scenarios', 'workload-failed-tests',
    'workload-stale-releases', 'workload-stale-scenarios', 'workload-stale-tests']
    .flatMap(scene => [1280, 390].map(width => `docs/media/ui-delivery/delivery-${scene}-${width}.png`));
  // #6007: the V3 landing page's image, docs/media/agent-swarm.png, is listed once tracked; tests/readme-v3-landing.test.ts pins its size and hash.
  const swarm = tracked.includes('docs/media/agent-swarm.png') ? ['docs/media/agent-swarm.png'] : [];
  // The V3 landing page's two dashboard captures (Factory replay and work item 5982) are listed once tracked.
  const factoryCapture = tracked.includes('docs/media/factory-v3.png') ? ['docs/media/factory-v3.png'] : [];
  const validationCapture = tracked.includes('docs/media/validation-v3.png') ? ['docs/media/validation-v3.png'] : [];
  assert.deepEqual(tracked, ['docs/architecture.md', 'docs/design/factory-ui/BUILD.md', 'docs/design/factory-ui/index.html', 'docs/design/factory-ui/parity-delivery.png', 'docs/design/factory-ui/parity-goals.png', 'docs/design/factory-ui/parity-lead.png', 'docs/design/factory-ui/parity-overview.png', 'docs/design/factory-ui/parity-settings.png', 'docs/design/factory-ui/parity-work.png', gif, video, 'docs/diagrams/where-things-run.svg', 'docs/how-mainworks-works.md', ...swarm, 'docs/media/change.png', ...factoryCapture, 'docs/media/feature-coverage.png', 'docs/media/feature-map.png', 'docs/media/hero.gif', 'docs/media/hero.mp4', 'docs/media/lead.png', 'docs/media/map-2d.png', 'docs/media/map-3d.png', 'docs/media/overview.png', 'docs/media/pipeline.svg', 'docs/media/setup-connect.png', 'docs/media/setup-first-goal.png', ...deliveryCaptures, ...validationCapture, 'docs/media/work.png', 'docs/reference.md', 'docs/release-stage.md', 'docs/setup.md', 'docs/shared-server.md', 'docs/ux-findings.md', 'docs/walkthrough.md']);

  // #6007: V2 onboarding lives in README-v2.md, the V2 landing page byte for byte; the root README keeps the same budget.
  const readme = read('README-v2.md');
  assert.ok(readme.split(/\s+/).length <= 850, `README is short: ${readme.split(/\s+/).length} words`);
  const landing = read('README.md');
  assert.ok(landing.split(/\s+/).length <= 850, `README.md is short: ${landing.split(/\s+/).length} words`);
  const setup = readme.split('\n## Try it\n')[1]?.split('\n## ')[0] ?? '';
  assert.match(setup, /mainworks(\.mjs)? up --repo OWNER\/NAME/);
  assert.deepEqual([...new Set([...readme.matchAll(/\]\((docs\/[^)]*\.md)/g)].map(match => match[1]))], ['docs/how-mainworks-works.md', 'docs/setup.md', 'docs/architecture.md', 'docs/shared-server.md'], 'README links the how-it-works page, the setup guide, the architecture page and the shared-server guide');

  const seconds = mp4Seconds(readFileSync(new URL(video, root)));
  assert.ok(seconds >= 60 && seconds <= 100, `the video runs ${seconds} s`);
  assert.equal(readFileSync(new URL(gif, root)).subarray(0, 6).toString(), 'GIF89a');

  const html = read('scripts/walkthrough/how-mainworks-works.html');
  const max = Number(html.match(/id="scrub"[^>]*max="(\d+)"/)?.[1]);
  assert.ok(Math.abs(max - seconds) < 1, `the rendered video is the walkthrough's ${max} s`);
  const chapters = html.match(/const chapters = (\[.*\]);/)?.[1] ?? '';
  for (const scene of ['Roles', 'Decide', 'Loop', 'Ready', 'Build', 'Review', 'Merge trial', 'Deploy', 'Revert', 'Failures', 'Where things run']) assert.ok(chapters.includes(`'${scene}'`), `a scene shows ${scene}`);
  const captions = html.slice(html.indexOf('const captions'), html.indexOf('const capEl')).toLowerCase();
  for (const said of ['the human keeps three decisions', 'the master (ai) decides', 'the loop (plain code)', 'a worker builds', 'independent review', 'trials the head on the latest main', 'deploys main', 'reverts the merge automatically', 'any failure goes to the master']) assert.ok(captions.includes(said), `the captions say: ${said}`);
});
