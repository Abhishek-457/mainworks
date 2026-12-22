import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
import { legacyName as legacy } from "../bin/legacy-names.mjs";
// GY-5674: honour tests/old-names.txt as tests/no-old-name.test.ts does: it, its `path P` files and its allowed names are exempt.
const allowlist = 'tests/old-names.txt';
const entries = readFileSync(new URL('old-names.txt', import.meta.url), 'utf8').split('\n').filter(line => line.trim() && !line.startsWith('#'));
const exempt = new Set([allowlist, ...entries.filter(line => line.startsWith('path ')).map(line => line.slice(5).trim())]);
const allowed = entries.filter(line => !line.startsWith('path ')).map(line => new RegExp(line, 'g'));

/** Tracked paths whose name or content spells the former product name outside the exempt files. */
export function legacyReferences(paths: string[]): string[] {
  const pattern = new RegExp(legacy, 'i');
  return paths.filter(path => !exempt.has(path) && (pattern.test(path) || pattern.test(allowed.reduce((rest, name) => rest.replace(name, ''), readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')))));
}

export const tracked = () => execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0').filter(Boolean);

test(`unit:no-legacy-references — tracked paths and content use Mainworks outside the sole migration module`, () => {
  assert.deepEqual(legacyReferences(tracked()), [], 'only the named migration module may contain the former product name');
});
