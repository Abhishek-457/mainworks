import { posix } from 'node:path';
import type { Evidence, Extractor, Unit } from '../units.js';

// Compose services: build or image, command, healthcheck and ports, depends_on and URLs naming another service.
type Value = string | Node[] | { [key: string]: Node } | null;
interface Node { line: number; value: Value }

/** Images that are data stores, by the engine name the document shows. */
const engines: [RegExp, string][] = [
  [/^(?:[\w.-]+\/)*(?:postgres|postgis|pgvector|timescaledb)[:@]?/, 'Postgres'], [/^(?:[\w.-]+\/)*(?:mysql|mariadb)[:@]?/, 'MySQL'],
  [/^(?:[\w.-]+\/)*(?:redis|valkey)[:@]?/, 'Redis'], [/^(?:[\w.-]+\/)*mongo[:@]?/, 'MongoDB'],
];

export const compose: Extractor = {
  name: 'compose',
  files: path => /^(docker-)?compose\.ya?ml$/.test(posix.basename(path)),
  units: ({ files }) => files.flatMap(({ path, text }) => {
    const services = map(parseYaml(text).value)?.services;
    const lines = text.split('\n');
    const evidence = (line: number): Evidence => ({ path, line, text: (lines[line - 1] ?? '').trim() });
    return Object.entries(map(services?.value) ?? {}).flatMap(([name, node]): Unit[] => {
      const service = map(node.value) ?? {};
      const image = scalar(service.image);
      const build = service.build?.value;
      const storage = !build && image ? engines.find(([pattern]) => pattern.test(image))?.[1] : undefined;
      if (!build && !storage) return [];
      const settings = map(build) ?? {};
      const context = posix.join(posix.dirname(path), typeof build === 'string' ? build : scalar(settings.context) ?? '.');
      const command = service.command?.value;
      const connects: Unit['connects'] = [];
      const dependsOn = service.depends_on?.value;
      for (const entry of Array.isArray(dependsOn) ? dependsOn.map(item => [scalar(item), item.line] as const) : Object.entries(map(dependsOn) ?? {}).map(([key, item]) => [key, item.line] as const)) {
        if (entry[0]) connects.push({ name: entry[0], evidence: evidence(entry[1]) });
      }
      const environment = service.environment?.value;
      const variables = Array.isArray(environment) ? environment.map(item => [scalar(item)?.replace(/^[^=]*=/, ''), item.line] as const)
        : Object.values(map(environment) ?? {}).map(item => [scalar(item), item.line] as const);
      for (const [value, line] of variables) {
        const host = value && /^[a-z][\w+.-]*:\/\/(?:[^@/\s]*@)?([\w.-]+)/i.exec(value)?.[1];
        if (host && host !== name && services && map(services.value)?.[host]) connects.push({ name: host, evidence: evidence(line) });
      }
      return [{
        name, rule: 'compose', evidence: [evidence(node.line)], connects,
        ...(storage ? { storage } : {
          command: Array.isArray(command) ? command.map(scalar).join(' ') : scalar(service.command) ?? null,
          dockerfile: { path: posix.join(context, scalar(settings.dockerfile) ?? 'Dockerfile'), target: scalar(settings.target) ?? null, context },
          serves: Boolean(service.healthcheck || service.ports || service.expose),
        }),
      }];
    });
  }),
};

const map = (value: Value | undefined) => value && typeof value === 'object' && !Array.isArray(value) ? value : null;
const scalar = (node: Node | undefined) => typeof node?.value === 'string' ? node.value : undefined;
const unquote = (text: string) => text.replace(/^(['"])(.*)\1$/, '$2');

/** The YAML Compose files use: block maps and lists, flow `[…]`/`{…}`, quoted and plain scalars, `|` blocks; each node keeps its line. */
function parseYaml(text: string): Node {
  const lines = text.split('\n').map((raw, index) => ({ line: index + 1, indent: raw.search(/\S/), text: stripComment(raw) }))
    .filter(entry => entry.indent >= 0 && entry.text.trim() && !entry.text.trim().startsWith('#') && !/^(---|\.\.\.)$/.test(entry.text.trim()));
  let at = 0;
  const block = (indent: number): Value => {
    const first = lines[at];
    if (!first || first.indent < indent) return null;
    const own = first.indent;
    if (/^-( |$)/.test(first.text.trim())) {
      const list: Node[] = [];
      while (lines[at] && lines[at]!.indent === own && /^-( |$)/.test(lines[at]!.text.trim())) {
        const entry = lines[at]!, rest = entry.text.trim().slice(1).trim();
        if (/^[^'"{[\s][^:]*:( |$)/.test(rest)) {
          lines[at] = { ...entry, indent: own + 2, text: `${' '.repeat(own + 2)}${rest}` };
          list.push({ line: entry.line, value: block(own + 2) });
        } else { at++; list.push(rest ? flow(rest, entry.line) : { line: entry.line, value: block(own + 1) }); }
      }
      return list;
    }
    const result: Record<string, Node> = {};
    while (lines[at] && lines[at]!.indent === own) {
      const entry = lines[at++]!;
      const match = /^\s*("[^"]*"|'[^']*'|[^:]+?):(?:\s+(.*))?$/.exec(entry.text);
      if (!match) continue;
      const rest = match[2]?.trim() ?? '';
      if (/^[|>][-+]?$/.test(rest)) {
        const body: string[] = [];
        while (lines[at] && lines[at]!.indent > own) body.push(lines[at++]!.text.trim());
        result[unquote(match[1]!)] = { line: entry.line, value: body.join(rest.startsWith('|') ? '\n' : ' ') };
      } else {
        const next = lines[at];
        result[unquote(match[1]!)] = rest ? flow(rest, entry.line)
          : { line: entry.line, value: next && (next.indent > own || (next.indent === own && /^-( |$)/.test(next.text.trim()))) ? block(next.indent) : null };
      }
    }
    return result;
  };
  return { line: 1, value: block(0) };
}

function stripComment(raw: string) {
  let quote = '';
  for (let index = 0; index < raw.length; index++) {
    const char = raw[index]!;
    if (quote) { if (char === quote) quote = ''; } else if (char === '"' || char === "'") quote = char;
    else if (char === '#' && (index === 0 || /\s/.test(raw[index - 1]!))) return raw.slice(0, index).trimEnd();
  }
  return raw.trimEnd();
}

function flow(text: string, line: number): Node {
  let at = 0;
  const space = () => { while (text[at] === ' ') at++; };
  const atom = (key: boolean) => {
    space();
    if (text[at] === '"' || text[at] === "'") { const quote = text[at++]; const start = at; while (at < text.length && text[at] !== quote) at++; return text.slice(start, at++); }
    const start = at;
    while (at < text.length && !(key ? /[:,}\]]/ : /[,}\]]/).test(text[at]!)) at++;
    return text.slice(start, at).trim();
  };
  const value = (): Node => {
    space();
    if (text[at] === '[') {
      at++;
      const list: Node[] = [];
      for (space(); at < text.length && text[at] !== ']'; space()) { list.push(value()); space(); if (text[at] === ',') at++; }
      at++;
      return { line, value: list };
    }
    if (text[at] === '{') {
      at++;
      const result: Record<string, Node> = {};
      for (space(); at < text.length && text[at] !== '}'; space()) {
        const key = atom(true);
        space();
        if (text[at] === ':') at++;
        result[key] = value();
        space();
        if (text[at] === ',') at++;
      }
      at++;
      return { line, value: result };
    }
    return { line, value: atom(false) };
  };
  return /^[[{]/.test(text) ? value() : { line, value: unquote(text) };
}
