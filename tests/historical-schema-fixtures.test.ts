import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { repositoryRoot } from './helpers/cli-checkout.js';
import { historicalCliCheckout, historicalRepairs, repairedSource, repositoryHasObject } from './helpers/historical-fixtures.js';

const show = (repo: string, commit: string, path: string) => execFileSync('git', ['-C', repo, 'show', `${commit}:${path}`], { maxBuffer: 64_000_000 });

test('integration:historical-schema-fixtures — scratch checkouts of the two earlier schema revisions repair only the bare worker-east: key, at the real commit with a clean tree', async () => {
  const head = execFileSync('git', ['-C', repositoryRoot, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  for (const repair of historicalRepairs) {
    const source = repairedSource(repair);
    assert.ok(!repositoryHasObject(source.repairedBlob), 'the repaired file matches no blob in the repository, so the clean filter never maps a real file back to history');
    const { root, git } = await historicalCliCheckout(repair.commit, `historical-${repair.commit.slice(0, 12)}`);
    assert.equal(git('rev-parse', 'HEAD'), repair.commit, 'the checkout keeps the actual commit identity');
    assert.equal(git('status', '--porcelain'), '', 'the repair leaves the tree clean');
    const repaired = readFileSync(join(root, repair.path), 'utf8').split('\n');
    const original = source.original.toString('utf8').split('\n');
    assert.equal(repaired.length, original.length);
    const changed = repaired.flatMap((line, index) => line === original[index] ? [] : [index + 1]);
    assert.deepEqual(changed, [repair.line], 'only the expected line changes');
    assert.match(repaired[repair.line - 1], /"worker-east":/);
    assert.equal(repaired[repair.line - 1], original[repair.line - 1].replace(/(^|[{,])(\s*)worker-east:/, '$1$2"worker-east":'), 'only the bare key gains double quotes');
    assert.ok(show(repositoryRoot, repair.commit, repair.path).equals(source.original), 'history is never patched');

    // A real round trip: the older revision, main, and back again, each with a clean tree; main's file stays byte-exact.
    git('checkout', '--quiet', '--detach', head);
    assert.equal(git('rev-parse', 'HEAD'), head);
    assert.equal(git('status', '--porcelain'), '', 'main checks out clean over the repaired file');
    assert.ok(readFileSync(join(root, repair.path)).equals(show(root, 'HEAD', repair.path)), 'main\'s file holds its exact committed bytes');
    git('checkout', '--quiet', '--detach', repair.commit);
    assert.equal(git('rev-parse', 'HEAD'), repair.commit);
    assert.equal(git('status', '--porcelain'), '', 'the older revision checks out clean again');
    assert.ok(readFileSync(join(root, repair.path)).equals(source.repaired), 'the repair is applied again');
  }
});

test('integration:historical-schema-fixtures — a historical file whose expected key does not match refuses', () => {
  const [first] = historicalRepairs;
  assert.throws(() => repairedSource({ ...first, line: first.line + 1 }), /does not hold the one expected bare worker-east: key/);
});
