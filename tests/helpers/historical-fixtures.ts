import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, rmSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { cliCheckout, repositoryRoot } from './cli-checkout.js';
import { temporaryDirectory } from './temp-dirs.js';

// Earlier schema revisions the upgrade checks select from main's history each hold one sanitization error: a bare
// `worker-east:` object key, which is not valid TypeScript, so their server never answers /healthz. Scratch CLI
// checkouts repair exactly that key through a git smudge/clean filter keyed on the exact historical blob ids: the
// checkout stays at the real commit with a clean tree, real `git checkout` moves still work, and neither this
// repository's source nor its history changes. The key is quoted with double quotes, and a repaired file whose blob
// already exists in the repository is refused: the clean filter would otherwise map that real file back to history.

export interface HistoricalRepair { commit: string; path: string; line: number }

export const historicalRepairs: readonly HistoricalRepair[] = [
  { commit: 'c2a214388d5458680b77e820bdd28226d04c3997', path: 'src/host-shim-script.ts', line: 47 },
  { commit: '2da8bf5a0f312805a7e09ea71d1c21c0934e8bc4', path: 'src/host-shim.ts', line: 89 },
];

const filterName = 'mainworks-historical-repair';
const bareKey = /(^|[{,])(\s*)worker-east:/;
const blobId = (content: Buffer) => createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
const gitBuffer = (repo: string, ...args: string[]) => execFileSync('git', ['-C', repo, ...args], { maxBuffer: 64_000_000 });
const gitText = (repo: string, ...args: string[]) => gitBuffer(repo, ...args).toString('utf8').trim();

/** Whether `blob` names an object in this repository's object store. */
export function repositoryHasObject(blob: string) {
  try { execFileSync('git', ['-C', repositoryRoot, 'cat-file', '-e', blob], { stdio: 'ignore' }); return true; } catch { return false; }
}

/** The exact historical source and its one-key repair; throws when the expected bare key is not where it is expected. */
export function repairedSource(repair: HistoricalRepair) {
  const original = gitBuffer(repositoryRoot, 'show', `${repair.commit}:${repair.path}`);
  const originalBlob = blobId(original);
  if (originalBlob !== gitText(repositoryRoot, 'rev-parse', `${repair.commit}:${repair.path}`)) throw new Error(`${repair.commit} ${repair.path} was not read exactly`);
  const text = original.toString('utf8');
  if (!Buffer.from(text, 'utf8').equals(original)) throw new Error(`${repair.commit} ${repair.path} is not UTF-8 text`);
  const lines = text.split('\n');
  const at = lines[repair.line - 1];
  const bare = lines.filter(line => bareKey.test(line)).length;
  if (at === undefined || !bareKey.test(at) || bare !== 1) {
    throw new Error(`${repair.commit.slice(0, 12)} ${repair.path}:${repair.line} does not hold the one expected bare worker-east: key (bare keys in file: ${bare}; line: ${JSON.stringify(at)})`);
  }
  lines[repair.line - 1] = at.replace(bareKey, '$1$2"worker-east":');
  const repaired = Buffer.from(lines.join('\n'), 'utf8');
  const repairedBlob = blobId(repaired);
  if (repositoryHasObject(repairedBlob)) {
    throw new Error(`the repair of ${repair.commit.slice(0, 12)} ${repair.path} is blob ${repairedBlob}, which already exists in the repository; the clean filter would turn that real file back into history`);
  }
  return { ...repair, original, repaired, originalBlob, repairedBlob };
}

const filterScript = `import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
const [mode, table] = process.argv.slice(2);
const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const input = Buffer.concat(chunks);
const id = createHash('sha1').update('blob ' + input.length + '\\0').update(input).digest('hex');
const entries = JSON.parse(readFileSync(table, 'utf8'));
const from = mode === 'smudge' ? 'originalBlob' : 'repairedBlob', to = mode === 'smudge' ? 'repaired' : 'original';
const hit = entries.find(entry => entry[from] === id);
process.stdout.write(hit ? Buffer.from(hit[to], 'base64') : input);
`;

let prepared: Promise<{ script: string; table: string; sources: ReturnType<typeof repairedSource>[] }> | null = null;
const filterFiles = () => prepared ??= (async () => {
  const sources = historicalRepairs.map(repairedSource);
  const directory = await temporaryDirectory('historical-repair-filter');
  const script = join(directory, 'filter.mjs'), table = join(directory, 'repairs.json');
  await writeFile(script, filterScript);
  await writeFile(table, JSON.stringify(sources.map(source => ({ path: source.path, originalBlob: source.originalBlob, repairedBlob: source.repairedBlob,
    original: source.original.toString('base64'), repaired: source.repaired.toString('base64') }))));
  return { script, table, sources };
})();

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** `cliCheckout` at `commit`, with the historical fixture repairs applied to its scratch working tree only. */
export async function historicalCliCheckout(commit: string, label: string) {
  const checkout = await cliCheckout(commit, label);
  const { script, table, sources } = await filterFiles();
  const { root } = checkout;
  const command = (mode: string) => `${quote(process.execPath)} ${quote(script)} ${mode} ${quote(table)}`;
  gitText(root, 'config', `filter.${filterName}.smudge`, command('smudge'));
  gitText(root, 'config', `filter.${filterName}.clean`, command('clean'));
  gitText(root, 'config', `filter.${filterName}.required`, 'true');
  await writeFile(join(root, '.git/info/attributes'), [...new Set(sources.map(source => source.path))].map(path => `/${path} filter=${filterName}\n`).join(''));
  for (const source of sources) {
    let blob: string | null = null;
    try { blob = gitText(root, 'rev-parse', `HEAD:${source.path}`); } catch { blob = null; }
    if (blob !== source.originalBlob) continue;
    rmSync(join(root, source.path), { force: true });
    gitText(root, 'checkout', '--', source.path);
    if (!readFileSync(join(root, source.path)).equals(source.repaired)) throw new Error(`${source.path} at ${commit} was not repaired in the scratch checkout`);
    if (gitText(root, 'status', '--porcelain', '--', source.path) !== '') throw new Error(`${source.path} at ${commit} shows as changed after its repair`);
  }
  if (gitText(root, 'rev-parse', 'HEAD') !== gitText(repositoryRoot, 'rev-parse', `${commit}^{commit}`)) throw new Error(`the scratch checkout is not at ${commit}`);
  return checkout;
}
