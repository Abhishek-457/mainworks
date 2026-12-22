import { posix } from 'node:path';
import { resolveRelativeImport } from '../cli/relative-imports.js';
import { words } from './units.js';

/** A workspace package: its directory and parsed package.json. */
interface Package { dir: string; manifest: any }

export interface CommandContext {
  /** Whether a path is a module of the repository. */
  has: (path: string) => boolean;
  paths: Set<string>;
  packages: Package[];
  byManifest: Map<string, Package>;
  rootManifest: any;
  json: (path: string) => any;
  /** The modules a workspace package was partitioned into. */
  modulesOf: (name: string) => string[] | undefined;
}

/** Resolves the source modules a deploy or start command runs (GY-4974), following package scripts, Node runners and Python servers. */
export function commandEntries({ has, paths, packages, byManifest, rootManifest, json, modulesOf }: CommandContext) {
  const moduleOf = (file: string) => {
    const stem = file.replace(/\.[cm]?[jt]sx?$/, '');
    const stems = [stem, stem.replace(/(^|\/)(?:dist|build|out)\//, '$1src/'), stem.replace(/(^|\/)(?:dist|build|out)\//, '$1')];
    return [file, ...stems.flatMap(base => ['ts', 'tsx', 'mts', 'cts', 'js', 'mjs', 'cjs'].flatMap(extension => [`${base}.${extension}`, `${base}/index.${extension}`]))].find(has) ?? null;
  };
  const pythonModuleOf = (spec: string, dir: string) => {
    const clean = spec.split(':')[0]!;
    if (!clean) return null;
    const rel = clean.endsWith('.py') ? clean : clean.replace(/\./g, '/');
    const base = posix.normalize(posix.join(dir, rel)).replace(/\.py$/, '');
    return [`${base}.py`, `${base}/__main__.py`, `${base}/__init__.py`].find(has) ?? null;
  };
  const pythonServers = new Set(['uvicorn', 'gunicorn', 'hypercorn', 'daphne', 'granian']);
  const pythonServerFlags = new Set(['--host', '--port', '-p', '--workers', '-w', '--worker-class', '-k', '--bind', '-b', '--log-level', '--timeout', '-t', '--config', '-c', '--env-file', '--root-path', '--limit-concurrency', '--backlog', '--ssl-keyfile', '--ssl-certfile', '--reload-dir', '--forwarded-allow-ips']);
  const flagsWithValue = new Set(['--import', '-r', '--require', '--loader', '--experimental-loader', '--env-file', '--tsconfig', '-C', '--conditions']);
  // The entry modules a command starts; `ran` keeps the innermost command and `started` the package directories its scripts ran in.
  const state = { ran: '', started: new Set<string>() };
  const entriesOf = (command: string, cwd: string, depth = 0): string[] => {
    let dir = cwd;
    const found: string[] = [];
    for (const segment of command.split(/&&|\|\||;/)) {
      const parts = words(segment.trim());
      while (parts[0] && (/^\w+=/.test(parts[0]) || ['exec', 'npx', 'pnpx', 'env'].includes(parts[0]))) parts.shift();
      if (['poetry', 'uv', 'pipenv', 'pdm'].includes(posix.basename(parts[0] ?? '')) && parts[1] === 'run') parts.splice(0, 2);
      if (/^python3?(?:\.\d+)*$/.test(posix.basename(parts[0] ?? '')) && parts[1] === '-m' && (pythonServers.has(parts[2] ?? '') || ['fastapi', 'flask', 'celery'].includes(parts[2] ?? ''))) parts.splice(0, 2);
      const tool = posix.basename(parts[0] ?? '');
      if (tool === 'cd') { dir = posix.join(dir, parts[1] ?? '.'); continue; }
      if (['npm', 'pnpm', 'yarn', 'bun'].includes(tool) && parts[1] !== 'exec' && !(tool === 'bun' && parts[1] && /\.[cm]?[jt]sx?$/.test(parts[1]))) {
        let pkgDir = dir, script: string | null = null;
        for (let index = 1; index < parts.length; index++) {
          const word = parts[index]!;
          const named = /^--(?:filter|workspace)=(.+)$/.exec(word)?.[1] ?? (['--filter', '-F', '--workspace', 'workspace'].includes(word) ? parts[++index] : undefined);
          if (named !== undefined) pkgDir = byManifest.get(named)?.dir ?? pkgDir;
          else if (['--prefix', '--dir', '-C'].includes(word)) pkgDir = posix.join(dir, parts[++index] ?? '.');
          else if (!word.startsWith('-') && !['run', 'run-script'].includes(word) && script === null) script = word;
        }
        const body = (pkgDir === '.' ? rootManifest : packages.find(entry => entry.dir === pkgDir)?.manifest ?? json(`${pkgDir}/package.json`))?.scripts?.[script ?? 'start'];
        state.started.add(pkgDir);
        if (typeof body === 'string' && depth < 4) found.push(...entriesOf(body, pkgDir, depth + 1));
        continue;
      }
      state.ran = dir === '.' ? segment.trim() : `${segment.trim()}\` in \`${dir}`;
      if (pythonServers.has(tool)) {
        let pyDir = dir;
        let target: string | null = null;
        for (let index = 1; index < parts.length; index++) {
          const word = parts[index]!;
          const appDir = /^--(?:app-dir|chdir)=(.+)$/.exec(word)?.[1] ?? (['--app-dir', '--chdir'].includes(word) ? parts[++index] : undefined);
          if (appDir !== undefined) { pyDir = posix.join(dir, appDir); continue; }
          if (pythonServerFlags.has(word)) { index++; continue; }
          if (word.startsWith('-')) continue;
          if (!target) target = word;
        }
        const file = target ? pythonModuleOf(target, pyDir) : null;
        if (file) found.push(file);
        continue;
      }
      if (tool === 'fastapi') {
        for (let index = 1; index < parts.length; index++) {
          const word = parts[index]!;
          if (['--host', '--port', '--workers', '--root-path', '--app'].includes(word)) { index++; continue; }
          if (word.startsWith('-') || ['run', 'dev'].includes(word)) continue;
          const file = pythonModuleOf(word, dir);
          if (file) { found.push(file); break; }
        }
        continue;
      }
      if (tool === 'flask' || tool === 'celery') {
        for (let index = 1; index < parts.length; index++) {
          const word = parts[index]!;
          const app = /^--app=(.+)$/.exec(word)?.[1] ?? (['-A', '--app'].includes(word) ? parts[++index] : undefined);
          if (app !== undefined) { const file = pythonModuleOf(app, dir); if (file) found.push(file); break; }
        }
        continue;
      }
      if (/^python3?(?:\.\d+)*$/.test(tool)) {
        for (let index = 1; index < parts.length; index++) {
          const word = parts[index]!;
          if (word === '-m') { const file = parts[++index] ? pythonModuleOf(parts[index]!, dir) : null; if (file) found.push(file); break; }
          if (word === '-c') break;
          if (['-W', '-X'].includes(word)) { index++; continue; }
          if (word.startsWith('-')) continue;
          const file = pythonModuleOf(word, dir);
          if (file) found.push(file);
          break;
        }
        continue;
      }
      const runner = ['node', 'tsx', 'ts-node', 'bun', 'deno', 'nodemon'].includes(tool);
      for (let index = runner ? 1 : 0; index < parts.length; index++) {
        const word = parts[index]!;
        if (flagsWithValue.has(word)) { index++; continue; }
        if (word.startsWith('-') || (runner && ['run', 'watch'].includes(word))) continue;
        const file = moduleOf(posix.normalize(posix.join(dir, word)));
        if (file) { found.push(file); break; }
        if (runner) break;
      }
    }
    return found;
  };
  // A bare import of a workspace package by manifest name: its subpath, else its declared entry, else all its modules.
  const packageEntry = (pkg: Package, subpath: string): string[] => {
    if (subpath) return [resolveRelativeImport(`${pkg.dir}/package.json`, `./${subpath}`, paths) ?? moduleOf(`${pkg.dir}/${subpath}`)].filter((path): path is string => !!path && has(path));
    const exported = pkg.manifest.exports;
    const declared = [typeof exported === 'string' ? exported : exported?.['.']?.import ?? exported?.['.']?.default ?? exported?.['.'], pkg.manifest.module, pkg.manifest.main, 'src/index', 'index']
      .filter((value): value is string => typeof value === 'string').map(value => moduleOf(posix.join(pkg.dir, value))).find(Boolean);
    return declared ? [declared] : modulesOf(pkg.manifest.name) ?? [];
  };
  return { entriesOf, packageEntry, state };
}
