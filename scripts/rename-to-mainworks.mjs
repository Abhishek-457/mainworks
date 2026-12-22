#!/usr/bin/env node
// Renames the former product name to Mainworks in every tracked path and file, on any commit.
//
//   node scripts/rename-to-mainworks.mjs              rename the checkout in place (a no-op once renamed)
//   node scripts/rename-to-mainworks.mjs --onto REF   merge REF: rename it and its merge base, then carry this
//                                                     branch's own edits onto the renamed REF, so only those
//                                                     edits can conflict, never the renamed files
//
// bin/legacy-names.mjs is the one module that keeps the old name, to migrate existing installs; it is never rewritten.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { legacyName } from '../bin/legacy-names.mjs';

export const migrationModule = 'bin/legacy-names.mjs';
const oldName = new RegExp(legacyName, 'gi');

/** Keep the case of each match: all caps, capitalised or lower case. */
export function renameText(text) {
  return text.replace(oldName, match => match === match.toUpperCase() ? 'MAINWORKS' : match[0] === match[0].toUpperCase() ? 'Mainworks' : 'mainworks');
}

function git(cwd, args, options = {}) {
  return execFileSync('git', args, { cwd, maxBuffer: 1 << 30, ...options });
}

function readBlobs(cwd, shas) {
  const out = git(cwd, ['cat-file', '--batch'], { input: shas.join('\n') + '\n' });
  const blobs = new Map();
  let at = 0;
  for (const sha of shas) {
    const header = out.indexOf(0x0a, at);
    const size = Number(out.subarray(at, header).toString().split(' ')[2]);
    blobs.set(sha, out.subarray(header + 1, header + 1 + size));
    at = header + 1 + size + 1;
  }
  return blobs;
}

/** The tree of REV with every path and text file renamed; writes only new blobs and trees to the object store. */
export function renameTree(cwd, rev) {
  const entries = git(cwd, ['ls-tree', '-r', '-z', '--full-tree', rev]).toString().split('\0').filter(Boolean).map(line => {
    const [info, path] = line.split('\t');
    const [mode, type, sha] = info.split(' ');
    return { mode, type, sha, path };
  });
  const blobs = readBlobs(cwd, [...new Set(entries.filter(entry => entry.type === 'blob' && entry.path !== migrationModule).map(entry => entry.sha))]);
  const scratch = mkdtempSync(join(tmpdir(), 'rename-to-mainworks-'));
  try {
    const rewritten = [];
    for (const entry of entries) {
      entry.path = entry.path === migrationModule ? entry.path : renameText(entry.path);
      const content = blobs.get(entry.sha);
      if (!content || content.includes(0)) continue;
      const text = content.toString('utf8');
      const renamed = renameText(text);
      if (renamed === text) continue;
      const file = join(scratch, String(rewritten.length));
      writeFileSync(file, renamed);
      rewritten.push({ entry, file });
    }
    if (rewritten.length) {
      const shas = git(cwd, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { input: rewritten.map(item => item.file).join('\n') + '\n' }).toString().trim().split('\n');
      rewritten.forEach((item, index) => { item.entry.sha = shas[index]; });
    }
    const index = join(scratch, 'index');
    const env = { ...process.env, GIT_INDEX_FILE: index };
    git(cwd, ['update-index', '-z', '--index-info'], { env, input: entries.map(entry => `${entry.mode} ${entry.sha}\t${entry.path}\0`).join('') });
    return git(cwd, ['write-tree'], { env }).toString().trim();
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function commitTree(cwd, tree, parents, message) {
  return git(cwd, ['commit-tree', tree, ...parents.flatMap(parent => ['-p', parent]), '-m', message]).toString().trim();
}

/** Replace the checkout's index and files with TREE, from HEAD; refuses to overwrite uncommitted edits. */
function checkoutTree(cwd, tree) {
  git(cwd, ['read-tree', '-u', '-m', 'HEAD', tree]);
}

export function renameCheckout(cwd) {
  const tree = renameTree(cwd, 'HEAD');
  if (tree === git(cwd, ['rev-parse', 'HEAD^{tree}']).toString().trim()) return false;
  checkoutTree(cwd, tree);
  return true;
}

/** Merge REF into HEAD as if REF had been renamed too. Returns the conflicted paths; none means it committed. */
export function mergeRenamed(cwd, ref) {
  const head = git(cwd, ['rev-parse', 'HEAD']).toString().trim();
  const theirs = git(cwd, ['rev-parse', `${ref}^{commit}`]).toString().trim();
  const base = git(cwd, ['merge-base', head, theirs]).toString().trim();
  const renamedBase = commitTree(cwd, renameTree(cwd, base), [base], 'renamed merge base');
  const renamedTheirs = commitTree(cwd, renameTree(cwd, theirs), [theirs], `renamed ${ref}`);
  let output;
  let conflicted = [];
  try {
    output = git(cwd, ['merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${renamedBase}`, head, renamedTheirs]).toString();
  } catch (error) {
    if (error.status !== 1) throw error;
    output = error.stdout.toString();
    conflicted = [...new Set(output.trim().split('\n').slice(1).filter(Boolean))];
  }
  const tree = output.split('\n')[0].trim();
  checkoutTree(cwd, tree);
  writeFileSync(git(cwd, ['rev-parse', '--path-format=absolute', '--git-path', 'MERGE_HEAD']).toString().trim(), `${theirs}\n`);
  if (!conflicted.length) git(cwd, ['commit', '--no-verify', '-m', `Merge ${ref} renamed by scripts/rename-to-mainworks.mjs`]);
  return conflicted;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cwd = git(process.cwd(), ['rev-parse', '--show-toplevel']).toString().trim();
  const onto = process.argv.indexOf('--onto');
  if (onto >= 0) {
    const conflicted = mergeRenamed(cwd, process.argv[onto + 1]);
    if (conflicted.length) {
      console.log(`Resolve the conflict markers in these files, then git add them and git commit:\n${conflicted.join('\n')}`);
      process.exitCode = 1;
    } else console.log(`Merged ${process.argv[onto + 1]}, renamed.`);
  } else console.log(renameCheckout(cwd) ? 'Renamed. Review with git status, then commit.' : 'Nothing to rename.');
}
