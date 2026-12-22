import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// #6007: the owner-approved V3 landing page replaces the V2 README at the root. V2 users keep README-v2.md, the V2 page
// byte for byte (8c0d70d83:README.md), which every V2 README test reads and docs/setup.md links. Until the V3 page lands the
// root README is that same page; once it lands it links the V2 guide, runs only demo commands v3/README.md documents, keeps
// the README word budget, every link and anchor in it resolves, and it shows docs/media/agent-swarm.png, a 2172x724 PNG of
// one fixed hash.
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const tracked = new Set(execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean));
const swarm = 'docs/media/agent-swarm.png';
const swarmSha256 = 'd05c7d811a0ace59a77adc4a3acd56af656879c7bdc80d84f2d2fdddee804178';
const landing = read('README.md'), v2 = read('README-v2.md');
const v3Landed = landing !== v2;

/** GitHub's heading anchors: lower case, punctuation dropped, spaces to hyphens. */
const anchors = (markdown: string) => [...markdown.matchAll(/^#{1,6} (.+)$/gm)].map(match => match[1]!.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-'));
/** Every command in a page's shell blocks, one per `&&` step, without trailing comments. */
const commands = (markdown: string) => [...markdown.matchAll(/```(?:sh|bash|shell)\n([^`]+)```/g)]
  .flatMap(match => match[1]!.split('\n'))
  .flatMap(line => line.replace(/\s+#\s.*$/, '').split(' && '))
  .map(command => command.trim())
  .filter(Boolean);
/** The relative links of a page, with any anchor. */
const relativeLinks = (markdown: string) => [...markdown.matchAll(/\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)].map(match => match[1]!).filter(target => !/^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(target));

test('unit:readme-v3-landing — README-v2.md keeps the V2 landing page for V2 users, the setup guide links it, and the root README stays that page until the V3 redesign lands', () => {
  assert.ok(tracked.has('README-v2.md'), 'README-v2.md is tracked');
  assert.equal(v2.split('\n')[0], '# Mainworks', 'README-v2.md opens with the V2 title');
  assert.ok(v2.includes('\n## Try it\n') && v2.includes('node bin/mainworks.mjs up --repo OWNER/NAME'), 'README-v2.md carries the V2 Try it steps');
  assert.match(read('docs/setup.md'), /\]\(\.\.\/README-v2\.md#what-to-run-it-on\)/, 'the setup guide sends V2 users to README-v2.md');
  if (!v3Landed) assert.equal(landing, v2, 'until the V3 page lands, the root README is the V2 page byte for byte');
  else assert.ok(relativeLinks(landing).some(link => link.split('#')[0] === 'README-v2.md'), 'the V3 page links README-v2.md for V2 users');
});

test('unit:readme-v3-landing — every relative link and anchor in the root README resolves, and the V3 page keeps the word budget and runs only documented V3 demo commands', () => {
  const links = relativeLinks(landing);
  assert.ok(links.length >= 3, `root README links checked: ${links.length}`);
  for (const link of links) {
    const [file, anchor] = link.split('#');
    const target = file || 'README.md';
    assert.ok(tracked.has(target), `README.md links ${link}, which is a tracked file`);
    if (anchor) assert.ok(anchors(read(target)).includes(anchor), `README.md link ${link} resolves to a heading of ${target}`);
  }
  const words = landing.trim().split(/\s+/).length;
  assert.ok(words <= 850, `README.md is at most 850 words: ${words}`);
  if (!v3Landed) return;

  assert.match(landing.split('\n')[0]!, /^# Mainworks\b/, 'the V3 page opens with the Mainworks title');
  assert.match(landing, /!\[[^\]]+\]\(docs\/media\/agent-swarm\.png\)/, 'the V3 page shows the agent-swarm image');
  const documented = new Set(commands(read('v3/README.md')));
  const demo = commands(landing);
  assert.ok(demo.includes('go build -o bin/mw ./cmd/mw'), `the V3 demo builds the mw CLI: ${demo.join(' | ')}`);
  for (const command of demo) {
    if (command === 'cd mainworks' || command === 'cd v3') continue;
    if (command.startsWith('git clone ')) assert.equal(command, 'git clone https://github.com/cryptob1/mainworks.git', command);
    else assert.ok(documented.has(command), `the V3 demo command is one v3/README.md documents: ${command}`);
  }
});

test('unit:readme-v3-landing — docs/media/agent-swarm.png, once tracked, is the approved 2172x724 PNG, and the V3 page ships with it', () => {
  assert.ok(!v3Landed || tracked.has(swarm), 'the V3 page ships with docs/media/agent-swarm.png tracked');
  if (!tracked.has(swarm)) { assert.doesNotMatch(landing, /agent-swarm\.png/, 'the root README shows no untracked image'); return; }
  const bytes = readFileSync(join(root, swarm));
  assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${swarm} is a PNG`);
  assert.equal(bytes.subarray(12, 16).toString('ascii'), 'IHDR', `${swarm} starts with IHDR`);
  assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [2172, 724], `${swarm} is 2172x724`);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), swarmSha256, `${swarm} is the approved image`);
});
