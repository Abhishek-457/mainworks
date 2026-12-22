import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import ts from 'typescript';
import * as policy from '../src/model/repository-policy.js';
import '../src/model-boundary/repository-policy.js';
import { oldRepositoryConfigName } from '../bin/legacy-names.mjs';
import { temporaryDirectory } from './helpers/temp-dirs.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const owningModule = 'src/model/repository-policy.ts';
const declarationPattern = new RegExp([oldRepositoryConfigName, 'mainworks.json'].map(name => name.replace('.', '\\.')).join('|'));

/**
 * Explicit allow-list of literal declaration file name occurrences (either name) outside the
 * owning module (`src/model/repository-policy.ts`). Every entry carries its reason so a reviewer
 * can audit completeness here instead of grepping `src/`.
 */
const allowedLiterals: readonly { file: string; match: string; reason: string }[] = [];

function sources(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap(entry => {
    const path = resolve(directory, entry.name);
    return entry.isDirectory() ? sources(path) : entry.name.endsWith('.ts') ? [path] : [];
  });
}

test('unit:declaration-name-single-source — only src/model/repository-policy.ts names the declaration files, and it reports the declaration in force', async () => {
  const configName = (policy as Record<string, unknown>).configName as
    | ((fs: { existsSync: (p: string) => boolean }, path: { join: (...parts: string[]) => string }, root: string) => string)
    | undefined;
  assert.equal(typeof configName, 'function', `${owningModule} must export configName(fs, path, root)`);

  const empty = await temporaryDirectory('decl-name-empty');
  const onlyLegacy = await temporaryDirectory('decl-name-legacy');
  const onlyMainworks = await temporaryDirectory('decl-name-mainworks');
  const both = await temporaryDirectory('decl-name-both');
  writeFileSync(join(onlyLegacy, oldRepositoryConfigName), '{}');
  writeFileSync(join(onlyMainworks, 'mainworks.json'), '{}');
  writeFileSync(join(both, oldRepositoryConfigName), '{}');
  writeFileSync(join(both, 'mainworks.json'), '{}');

  assert.equal(configName!({ existsSync }, { join }, empty), 'mainworks.json');
  assert.equal(configName!({ existsSync }, { join }, onlyLegacy), oldRepositoryConfigName);
  assert.equal(configName!({ existsSync }, { join }, onlyMainworks), 'mainworks.json');
  assert.equal(configName!({ existsSync }, { join }, both), 'mainworks.json');

  const violations: string[] = [];
  const usedAllow = new Set<number>();

  for (const file of sources(resolve(root, 'src'))) {
    const rel = relative(root, file).replace(/\\/g, '/');
    if (rel === owningModule) continue;
    const text = readFileSync(file, 'utf8');
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true);
    const visit = (node: ts.Node) => {
      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node)
      ) {
        if (declarationPattern.test(node.text)) {
          const allowIndex = allowedLiterals.findIndex(entry => entry.file === rel && node.text.includes(entry.match));
          if (allowIndex >= 0) {
            usedAllow.add(allowIndex);
          } else {
            const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
            violations.push(`${rel}:${line + 1}: ${JSON.stringify(node.text)}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
  }

  assert.deepEqual(violations, [], `Unexpected declaration filename literals outside ${owningModule}:\n${violations.join('\n')}`);
  const unused = allowedLiterals.filter((_, index) => !usedAllow.has(index));
  assert.deepEqual(unused, [], 'Every allow-listed declaration filename literal must still exist in src/');
});
