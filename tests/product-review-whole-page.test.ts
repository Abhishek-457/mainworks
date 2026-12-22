import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Work } from '../src/model.js';
import { launchReview, readReviewLedger } from '../src/reviewer.js';
import type { HeadlessExec } from '../src/headless-session.js';
import { seedCounts } from '../src/e2e/realistic-seed.js';
import { now, useProductReviewFixture } from './helpers/product-review-fixture.js';

// GY-4790: a change to the dashboard (web/) is product-reviewed on the whole page at real volume.
// The review launcher builds the base tip's dashboard and the head's from their own checkouts with
// the repository's own build command, captures every page the diff touches full page at 1280x800,
// 1140 and 390 px from a real control plane on the realistic seed (GY-5264: 5,000 closed items, 40
// open, 5 Caretaker faults, 200-character titles) in a real browser, and the request the reviewer session receives names both screenshot pairs.
// The fixture repository's build is this repository's own dashboard bundle (Vite builds web/), so
// the screenshots are of the real pages; its head stamps the built page, as a real change would,
// so before and after can be told apart.

const repo = fileURLToPath(new URL('../', import.meta.url));
const vite = join(repo, 'node_modules/vite/bin/vite.js');
/** The fixture repository's build: the real dashboard's bundle, built into the checkout's own dist/. */
const viteConfig = `import { fileURLToPath } from 'node:url';
export default { root: ${JSON.stringify(join(repo, 'web'))}, cacheDir: fileURLToPath(new URL('.vite', import.meta.url)), build: { outDir: fileURLToPath(new URL('dist', import.meta.url)), emptyOutDir: true } };
`;
const build = (stamp: string) => `import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
execFileSync(process.execPath, [${JSON.stringify(vite)}, 'build', '--config', fileURLToPath(new URL('./vite.config.mjs', import.meta.url))], { stdio: 'inherit' });
${stamp}
`;

const fx = useProductReviewFixture('product-review-whole-page', {
  files: {
    'README.md': 'Named spec file.\n',
    'package.json': JSON.stringify({ name: 'fixture-dashboard', private: true, type: 'module', scripts: { build: 'node build.mjs' } }, null, 2),
    'vite.config.mjs': viteConfig,
    'build.mjs': build(''),
    'feature-a.ts': 'export const a = 1;\n',
  },
  runtimes: ['claude'],
  proof: 'e2e:product-review-whole-page',
  file: 'web/pages/home.tsx',
  fileStatus: 'added',
  worktreeRoot: 'mainworks',
  async setup({ root, commit }) {
    // The head changes one dashboard page's own file and the build, which stamps the built page.
    await mkdir(join(root, 'web/pages'), { recursive: true });
    await writeFile(join(root, 'web/pages/home.tsx'), 'export const home = true;\n');
    await writeFile(join(root, 'build.mjs'), build(`const index = fileURLToPath(new URL('dist/index.html', import.meta.url));
writeFileSync(index, readFileSync(index, 'utf8').replace('</body>', '<p id="fixture-after">after the change</p></body>'));
// A slow first read must finish before the capture, even though the empty page already renders. A script file, as the control plane's content policy allows.
writeFileSync(fileURLToPath(new URL('dist/slow-read.js', import.meta.url)), 'const originalFetch = window.fetch.bind(window); window.fetch = (input, init) => String(input).includes("/api/work-snapshot") ? new Promise(resolve => setTimeout(resolve, 1500)).then(() => originalFetch(input, init)) : originalFetch(input, init);');
writeFileSync(index, readFileSync(index, 'utf8').replace('<head>', '<head><script src="/slow-read.js"></script>'));
`));
    const head = commit('head: the home page');
    return { head };
  },
});

/** A stub runtime: it records what it was started with and answers the given JSON. */
function runtime(answer: string | ((run: { args: string[] }) => Promise<string>)) {
  const runs: { command: string; args: string[] }[] = [];
  const exec: HeadlessExec = async (command, args) => {
    runs.push({ command, args });
    return typeof answer === 'function' ? answer(runs.at(-1)!) : answer;
  };
  return { exec, runs };
}
/** Run git, node and npm (the build) in `cwd`; refuse any other command. */
const runBuild = (command: string, args: string[], options?: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number }) => {
  if (command !== 'git' && command !== 'node' && command !== process.execPath && command !== 'npm') throw new Error(`no ${command} here`);
  const npm = join(dirname(process.execPath), 'npm');
  return execFileSync(command === 'npm' && existsSync(npm) ? npm : command, args, { encoding: 'utf8', cwd: options?.cwd, env: options?.env ?? process.env, timeout: options?.timeoutMs, maxBuffer: 64 * 1024 * 1024 });
};
const pngSize = (bytes: Buffer) => ({ width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) });

test('integration:product-review-whole-page — the product review request of a web/ change carries whole-page before and after screenshots of every page it touches, captured in a real browser on the realistic seed', { timeout: 300_000 }, async () => {
  const shaped = fx.item('GY-9601', fx.commits.head);
  const files = ['build.mjs', 'web/pages/home.tsx'];
  const work = await fx.insert({ ...shaped, observation: { ...shaped.observation!, files, scopeFiles: files.map(path => ({ path, status: 'added', sha: fx.commits.head, additions: 1, deletions: 0, binary: false })) } } as Work);
  let prompt = '';
  const fake = runtime(async child => { prompt = child.args.at(-1)!; return `Judged it.\n{"verdict": "APPROVE", "body": "Product reviewed head ${fx.commits.head} against base ${fx.base}.", "findings": []}`; });
  const launched = await launchReview(fx.root, work, 'product-claude', [], now(), { run: runBuild, headless: fake.exec, product: true });
  const record = await (async () => {
    for (const until = Date.now() + 30_000; Date.now() < until; await new Promise(done => setTimeout(done, 50))) {
      const found = (await readReviewLedger(fx.root)).reviews.find(entry => entry.id === launched.review);
      if (found && (found.verdict || found.state !== 'pending')) return found;
    }
    assert.fail('the review run never ended');
  })();
  assert.equal(record.verdict?.state, 'APPROVED', JSON.stringify(record));

  // The request names the capture: both pairs, every width, of every page the diff touches, on the realistic seed.
  assert.match(prompt, /Whole-page screenshots of every dashboard page this change touches \(home\)/);
  assert.match(prompt, /5,000 closed items, 40 open, 5 Caretaker faults, 200-character titles/);
  assert.match(prompt, /full page at 1280x800, 1140 px and 390 px: before is the base tip [0-9a-f]{40} and after is the head [0-9a-f]{40}/);
  assert.ok(prompt.includes(`before is the base tip ${fx.base} and after is the head ${fx.commits.head}`), 'before is the base tip and after is the head');
  assert.match(prompt, /A change that breaks one is changes-requested/);
  const directory = /Open and read every pair in (.*?) before judging: /.exec(prompt)?.[1];
  assert.ok(directory, 'the request names where the screenshots are');
  for (const name of ['before-home-1280.png', 'after-home-1280.png', 'before-home-1140.png', 'after-home-1140.png', 'before-home-390.png', 'after-home-390.png']) {
    assert.ok(prompt.includes(name), `the request names ${name}`);
    const bytes: Buffer = await readFile(join(directory!, name));
    assert.equal(bytes.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', `${name} is a PNG`);
    const { width, height } = pngSize(bytes);
    assert.equal(width, Number(/(\d+)\.png$/.exec(name)![1]), `${name} is captured at its width`);
    assert.ok(height >= 800, `${name} is a whole page (taller than the 800 px viewport when the page is)`);
    assert.ok(bytes.length > 10_000, `${name} shows a page`);
  }
  // Before is the base tip's build and after the head's: the head's stamp shows only after.
  const text = async (name: string) => readFile(join(directory!, name), 'utf8');
  assert.ok(!(await text('before-home-1280.txt')).includes('after the change') && (await text('after-home-1280.txt')).includes('after the change'));
  assert.ok(!(await text('before-home-390.txt')).includes('after the change') && (await text('after-home-390.txt')).includes('after the change'));
  assert.notDeepEqual(await readFile(join(directory!, 'before-home-1280.png')), await readFile(join(directory!, 'after-home-1280.png')), 'the pair differs');
  // The real Overview reads the seed: its open items wait at their stations, and its delivered items wait for release.
  const overview = await text('after-home-1280.txt');
  for (const station of ['Building', 'In review', 'Queued', 'Held']) assert.match(overview, new RegExp(`\\d+\\s+${station}`), `the Overview counts the seed's items at ${station}`);
  assert.match(overview, new RegExp(`${seedCounts.done.delivered}\\s+Awaiting release`), 'the Overview counts the seed\'s delivered items');
  assert.match(overview, /\d+ of \d+ merged · 0 live-verified/, 'a delivery counts as live only once a release verified it, and none did');
  // A head that changes only src/ is given no capture, as it is given no product review.
  const elsewhere = await fx.insert('GY-9602', fx.commits.head, { type: 'bug', observation: { ...shaped.observation!, files: ['feature-a.ts'], scopeFiles: [] } } as never);
  let plain = '';
  const none = runtime(async child => { plain = child.args.at(-1)!; return `{"verdict": "APPROVE", "body": "No dashboard change.", "findings": []}`; });
  await launchReview(fx.root, elsewhere, 'product-claude', [], now(), { run: runBuild, headless: none.exec, product: true });
  assert.ok(plain.includes('You are the independent Mainworks product reviewer'), `the second launch ran: ${plain.slice(0, 200)}`);
  assert.ok(!plain.includes('Whole-page screenshots'), 'a change outside web/ is captured nowhere');
});
