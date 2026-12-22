import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { join, posix } from 'node:path';
import type { Git } from './extract.js';
import type { Extractor, SourceExtract } from './units.js';

export interface SourceFacts {
  imports: { specifier: string; line: number; text: string }[];
  exports: string[];
  routes: { method: string; path: string; line: number; text: string }[];
  calls: { path: string; inferred: boolean; line: number; text: string }[];
  lines: number;
  bytes: number;
  generated: boolean;
  comment: string | null;
  /** The specifiers a pure re-export barrel forwards to, else null. */
  reexports: string[] | null;
  /** Calls of `…Loop(` and `setInterval(` a job's entry makes. */
  loops: { name: string; line: number; text: string }[];
  /** Routes whose path holds `*`: the routes behind them cannot be listed statically. */
  catchAll: { path: string; line: number; text: string }[];
  /** Each extractor's facts, by extractor name. */
  extracted: Record<string, SourceExtract>;
}
type Facts = SourceFacts | { text: string };

export const pythonPattern = /\.py$/;
const jsxPattern = /\.[jt]sx$/i;
export const sourcePattern = /\.[cm]?[jt]sx?$|\.py$/;
const factsVersion = 4;

/** git output read as latin1 keeps one character per byte; this turns a slice of it back into UTF-8 text. */
export const utf8 = (latin1: string) => Buffer.from(latin1, 'latin1').toString('utf8');

export const lineOf = (source: string, offset: number) => source.slice(0, offset).split('\n').length;

/** The facts one source module contributes, whatever component it lands in. */
async function sourceFacts(source: string, extractors: Extractor[], jsx = false): Promise<SourceFacts> {
  const ts = await import('typescript');
  const lines = source.split('\n');
  const imports = ts.preProcessFile(source, true, true).importedFiles.map(entry => {
    const line = lineOf(source, entry.pos);
    return { specifier: entry.fileName, line, text: (lines[line - 1] ?? '').trim() };
  });
  const exported = new Set<string>();
  const collectBinding = (name: import('typescript').BindingName) => {
    if (ts.isIdentifier(name)) exported.add(name.text);
    else for (const el of name.elements) if (ts.isBindingElement(el)) collectBinding(el.name);
  };
  const sf = ts.createSourceFile(jsx ? 'file.tsx' : 'file.ts', source, ts.ScriptTarget.Latest, false, jsx ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  for (const stmt of sf.statements) {
    if (ts.isExportDeclaration(stmt)) {
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) for (const el of stmt.exportClause.elements) exported.add(el.name.text);
      else if (stmt.exportClause && ts.isNamespaceExport(stmt.exportClause)) exported.add(stmt.exportClause.name.text);
      continue;
    }
    if (ts.isExportAssignment(stmt)) { exported.add('default'); continue; }
    const modifiers = ts.canHaveModifiers(stmt) ? ts.getModifiers(stmt) : undefined;
    if (!modifiers?.some(m => m.kind === ts.SyntaxKind.ExportKeyword)) continue;
    if (modifiers.some(m => m.kind === ts.SyntaxKind.DefaultKeyword)) { exported.add('default'); continue; }
    if (ts.isVariableStatement(stmt)) { for (const decl of stmt.declarationList.declarations) collectBinding(decl.name); continue; }
    if ((ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt) || ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt) || ts.isEnumDeclaration(stmt) || ts.isModuleDeclaration(stmt)) && stmt.name && ts.isIdentifier(stmt.name)) {
      exported.add(stmt.name.text);
    }
  }
  const exports = [...exported].sort();
  const routes = [...source.matchAll(/\.(get|post|put|patch|delete|all)\(\s*(['"`])(\/[^'"`$]*)\2/g)].map(match => {
    const line = lineOf(source, match.index);
    return { method: match[1]!.toUpperCase(), path: match[3]!, line, text: (lines[line - 1] ?? '').trim() };
  });
  const calls: SourceFacts['calls'] = [];
  for (const match of source.matchAll(/\bfetch\(\s*(?:(['"])(\/[^'"]*)\1|`([^`]*)`|((?:process\.env|import\.meta\.env)\.\w+|[A-Za-z_$][\w$.]*)\s*\+\s*(['"`])(\/[^'"`]*)\5)/g)) {
    const line = lineOf(source, match.index), text = (lines[line - 1] ?? '').trim();
    if (match[2] !== undefined) calls.push({ path: match[2], inferred: false, line, text });
    else if (match[3] !== undefined) {
      const path = match[3].replace(/^\$\{[^}]*\}/, '');
      if (path.startsWith('/')) calls.push({ path: path.replace(/\$\{[^}]*\}/g, ':param'), inferred: match[3].includes('${'), line, text });
    } else calls.push({ path: match[6]!, inferred: true, line, text });
  }
  const loops = [...source.matchAll(/(?<![\w$.]|function\s+)\b([A-Za-z_$][\w$]*Loop)\s*\(|\bsetInterval\(\s*([\w$.]+)/g)].map(match => {
    const line = lineOf(source, match.index);
    return { name: match[1] ?? match[2]!, line, text: (lines[line - 1] ?? '').trim() };
  });
  const catchAll = [...source.matchAll(/\.(?:get|post|put|patch|delete|all|use)\(\s*(['"`])([^'"`$]*\*[^'"`$]*)\1/g)].map(match => {
    const line = lineOf(source, match.index);
    return { path: match[2]!, line, text: (lines[line - 1] ?? '').trim() };
  });
  const head = lines.slice(0, 5).join('\n');
  const generated = /@generated|DO NOT EDIT|auto-generated|autogenerated/i.test(head) || (source.length > 2000 && source.length / lines.length > 500);
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const reexport = /export\s+(?:type\s+)?(?:\*(?:\s+as\s+[\w$]+)?|\{[^}]*\})\s+from\s+(['"])([^'"]+)\1\s*;?/g;
  const reexports = [...withoutComments.matchAll(reexport)].map(match => match[2]!);
  return {
    imports, exports, routes, calls, loops, catchAll, extracted: Object.fromEntries(extractors.filter(entry => entry.source).map(entry => [entry.name, entry.source!(source)])), lines: lines.length, bytes: Buffer.byteLength(source), generated, comment: leadingComment(source),
    reexports: reexports.length && !withoutComments.replace(reexport, '').trim() ? reexports : null,
  };
}

/** The first sentence of a module's leading comment (line comments or a block), or null. */
function leadingComment(source: string): string | null {
  const body = source.replace(/^#!.*\n/, '').replace(/^\s*(['"])use \w+\1;?\s*/, '');
  const block = /^\s*\/\*\*?([\s\S]*?)\*\//.exec(body)?.[1]?.split('\n').map(line => line.replace(/^\s*\*\s?/, '')).join(' ');
  const lines = /^(\s*\/\/.*\n?)+/.exec(body)?.[0].split('\n').map(line => line.replace(/^\s*\/\/\s?/, '')).join(' ');
  return firstSentence(block ?? lines ?? '');
}
export function firstSentence(text: string): string | null {
  // Ticket ids are bookkeeping, not responsibility: `GY-12: `, `Concern: ` and `(GY-12, GY-13)` go.
  const clean = text.replace(/\s+/g, ' ').replace(/\s*\((?:[A-Z][A-Z0-9]+-\d+[,;\s]*)+\)/g, '').trim()
    .replace(/^(?:Concern:\s*)?(?:[A-Z][A-Z0-9]+-\d+(?:[,\s]+[A-Z][A-Z0-9]+-\d+)*\s*[:—–-]\s*)?/, '').trim();
  if (!clean || /^(eslint|@ts-|prettier|biome|istanbul)/.test(clean)) return null;
  const end = clean.search(/[.!?](\s|$)/);
  const sentence = (end >= 0 ? clean.slice(0, end + 1) : clean).slice(0, 240);
  return sentence.charAt(0).toUpperCase() + sentence.slice(1);
}

/** The facts one Python source module contributes (imports, routes, docstring and extractor facts). */
function pythonSourceFacts(source: string, extractors: Extractor[]): SourceFacts {
  const lines = source.split('\n');
  const imports: SourceFacts['imports'] = [];
  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]!, text = raw.trim(), line = index + 1;
    const fromMatch = /^\s*from\s+(\.{1,3}[\w.]*|[\w.]+)\s+import\s+(.+)/.exec(raw);
    if (fromMatch) {
      const mod = fromMatch[1]!, rest = fromMatch[2]!.split('#')[0]!.replace(/[()]/g, '').trim();
      if (/^\.+$/.test(mod)) {
        for (const item of rest.split(',')) {
          const name = item.trim().split(/\s+as\s+/)[0]!.trim();
          if (name && name !== '*') imports.push({ specifier: `${mod}${name}`, line, text });
        }
      } else imports.push({ specifier: mod, line, text });
      continue;
    }
    const importMatch = /^\s*import\s+([\w.,\s]+)/.exec(raw);
    if (importMatch) {
      for (const item of importMatch[1]!.split(',')) {
        const name = item.trim().split(/\s+as\s+/)[0]!.trim();
        if (name) imports.push({ specifier: name, line, text });
      }
    }
  }
  const routes = [...source.matchAll(/\.(get|post|put|patch|delete|all)\(\s*(['"])(\/[^'"]*)\2/g)].map(match => {
    const line = lineOf(source, match.index);
    return { method: match[1]!.toUpperCase(), path: match[3]!, line, text: (lines[line - 1] ?? '').trim() };
  });
  const head = lines.slice(0, 5).join('\n');
  const generated = /@generated|DO NOT EDIT|auto-generated|autogenerated/i.test(head) || (source.length > 2000 && source.length / lines.length > 500);
  const body = source.replace(/^#!.*\n/, '');
  const docstring = /^\s*(?:#.*\n)*\s*(?:"""([\s\S]*?)"""|'''([\s\S]*?)''')/.exec(body);
  const commentLines = /^(\s*#.*\n?)+/.exec(body)?.[0].split('\n').map(l => l.replace(/^\s*#\s?/, '')).join(' ');
  const comment = firstSentence(docstring?.[1] ?? docstring?.[2] ?? commentLines ?? '');
  const exported = new Set<string>();
  for (const raw of lines) {
    const match = /^(?:(?:async\s+)?def|class)\s+([A-Za-z][A-Za-z0-9_]*)\b/.exec(raw);
    if (match) exported.add(match[1]!);
  }
  return {
    imports, exports: [...exported].sort(), routes, calls: [], loops: [], catchAll: [],
    extracted: Object.fromEntries(extractors.filter(entry => entry.source).map(entry => [entry.name, entry.source!(source)])),
    lines: lines.length, bytes: Buffer.byteLength(source), generated, comment, reexports: null,
  };
}

/** Resolve a Python relative or dotted import against the repository's committed file set. */
export function resolvePythonImport(fromFile: string, specifier: string, paths: ReadonlySet<string>): string | null {
  if (specifier.startsWith('.')) {
    const dots = /^\.+/.exec(specifier)![0].length;
    const rest = specifier.slice(dots).replace(/\./g, '/');
    let base = posix.dirname(fromFile);
    for (let up = 1; up < dots; up++) base = posix.dirname(base);
    const target = rest ? posix.join(base, rest) : base;
    return [`${target}.py`, `${target}/__init__.py`].find(candidate => paths.has(candidate)) ?? null;
  }
  const rel = specifier.replace(/\./g, '/');
  let dir = posix.dirname(fromFile);
  for (;;) {
    const base = dir === '.' ? rel : posix.join(dir, rel);
    const found = [`${base}.py`, `${base}/__init__.py`].find(candidate => paths.has(candidate));
    if (found) return found;
    if (dir === '.' || dir === '/') return null;
    const parent = posix.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/** The blobs `wanted` names (path → object id), from the cache when it holds their facts, else read in one `git cat-file --batch`. */
export async function readFacts(git: Git, wanted: Map<string, string>, cacheDir: string | undefined, extractors: Extractor[], maxReads = Infinity) {
  const cacheFile = cacheDir ? join(cacheDir, 'blob-facts.json') : null;
  let cache: Record<string, Facts> = {};
  if (cacheFile) try {
    const saved = JSON.parse(await readFile(cacheFile, 'utf8')) as { version: number; facts: Record<string, Facts> };
    if (saved.version === factsVersion) cache = saved.facts;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error; }
  const shas = [...new Set(wanted.values())];
  const stale = (facts: Facts | undefined) => !facts || ('extracted' in facts && extractors.some(entry => entry.source && !facts.extracted[entry.name]));
  const unread = shas.filter(sha => stale(cache[sha])), missing = unread.slice(0, maxReads);
  if (missing.length) {
    const out = await git(['cat-file', '--batch'], `${missing.join('\n')}\n`);
    let at = 0;
    const kindOf = new Map([...wanted].map(([path, sha]) => [sha, pythonPattern.test(path) ? 'py' : jsxPattern.test(path) ? 'tsx' : sourcePattern.test(path) ? 'ts' : 'text']));
    while (at < out.length) {
      const end = out.indexOf('\n', at);
      const [sha, , size] = out.slice(at, end).split(' ');
      const text = utf8(out.slice(end + 1, end + 1 + Number(size)));
      at = end + 2 + Number(size);
      const kind = kindOf.get(sha!);
      cache[sha!] = kind === 'py' ? pythonSourceFacts(text, extractors) : kind === 'tsx' || kind === 'ts' ? await sourceFacts(text, extractors, kind === 'tsx') : { text };
    }
    if (cacheFile) {
      await mkdir(cacheDir!, { recursive: true });
      const next = `${cacheFile}.${process.pid}.tmp`;
      await writeFile(next, JSON.stringify({ version: factsVersion, facts: cache }));
      await rename(next, cacheFile);
    }
  }
  return { facts: (path: string) => cache[wanted.get(path)!]!, remaining: unread.length - missing.length, stats: { blobs: shas.length, blobs_read: missing.length, blobs_cached: shas.length - unread.length } };
}
