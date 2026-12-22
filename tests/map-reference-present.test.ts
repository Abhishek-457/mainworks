// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// GY-5116: design/map holds the owner-approved Map reference (draft 4) byte-identical to
// commit 7dadc5a3964a, and its README tells product review to compare Map items against it.
const root = fileURLToPath(new URL('..', import.meta.url));
const pathOf = (rel: string) => join(root, rel);

/** Digests of the five paths at 7dadc5a3964a (Add the owner-approved Map reference). */
const approved: Record<string, string> = {
  'design/map/README.md': '6eebba5428c35deb32bf23a60844fed6a325fbc11e4889f3cbf36949d074459a',
  'design/map/reference.html': 'd6f7401028e1f3c4897cf7334451cccf106f173012b867a852249bc415321794',
  'design/map/frontier.png': '86f379051e7699e8ac37597b17ba211b1cdd418e2e351b764313e61781161a7e',
  'design/map/highlands.png': '48374777ebf805e922706a01e4c4a7f0f84550f3de96b1db2297c8dcdd5c44be',
  'design/map/colony.png': '18bbb73fed8cf0aaa8e2ca66fd6f1fa3af2a399f00b05187a7ac9c4f48083548',
};

test('unit:map-reference-present — design/map/reference.html, README.md and the three theme PNGs match commit 7dadc5a3964a byte-for-byte, and the README says product review of Map items compares against them', () => {
  for (const [rel, digest] of Object.entries(approved)) {
    assert.ok(existsSync(pathOf(rel)), `${rel} exists`);
    const got = createHash('sha256').update(readFileSync(pathOf(rel))).digest('hex');
    assert.equal(got, digest, `${rel} is byte-identical to 7dadc5a3964a`);
  }
  const readme = readFileSync(pathOf('design/map/README.md'), 'utf8');
  assert.match(readme, /Product review compares the built Map against these/, 'docs say product review of Map items compares against the reference');
});
