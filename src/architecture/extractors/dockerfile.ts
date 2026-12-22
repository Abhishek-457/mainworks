import { posix } from 'node:path';
import type { Evidence, Extractor, Unit } from '../units.js';

// Dockerfile stages: CMD/ENTRYPOINT, the WORKDIR it runs in relative to where `COPY . .` put the repository, EXPOSE.
interface Stage { name: string | null; workdir: string; first: string | null; root: string | null; command: string | null; entrypoint: string | null; expose: boolean; evidence: Evidence }

export const dockerfile: Extractor = {
  name: 'dockerfile',
  files: path => /^(Dockerfile(\.[\w.-]+)?|[\w.-]+\.Dockerfile)$/.test(posix.basename(path)),
  units: ({ files }) => files.flatMap(({ path, text }): Unit[] => {
    const lines = text.split('\n');
    const stages: Stage[] = [];
    let stage: Stage | null = null;
    for (let index = 0; index < lines.length; index++) {
      const line = index + 1;
      let instruction = lines[index]!.trim();
      while (instruction.endsWith('\\') && index + 1 < lines.length) instruction = `${instruction.slice(0, -1)} ${lines[++index]!.trim()}`;
      const match = /^(\w+)\s+(.*)$/.exec(instruction);
      if (!match || instruction.startsWith('#')) continue;
      const [keyword, rest] = [match[1]!.toUpperCase(), match[2]!.trim()];
      const evidence = { path, line, text: lines[line - 1]!.trim() };
      if (keyword === 'FROM') {
        const [, base, name] = /^(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?/i.exec(rest) ?? [];
        const parent = stages.find(entry => entry.name === base);
        stages.push(stage = parent ? { ...parent, name: name ?? null, evidence: parent.command ? parent.evidence : evidence } : { name: name ?? null, workdir: '/', first: null, root: null, command: null, entrypoint: null, expose: false, evidence });
      } else if (!stage) continue;
      else if (keyword === 'WORKDIR') { stage.workdir = posix.resolve(stage.workdir, rest); stage.first ??= stage.workdir; }
      else if (keyword === 'COPY' && /^(?:--(?!from)\S+\s+)*\.\/?\s+\.\/?$/.test(rest)) stage.root = stage.workdir;
      else if (keyword === 'CMD') { stage.command = form(rest); stage.evidence = evidence; }
      else if (keyword === 'ENTRYPOINT') { stage.entrypoint = form(rest); stage.evidence = evidence; }
      else if (keyword === 'EXPOSE') stage.expose = true;
    }
    const base = posix.basename(path);
    const name = base === 'Dockerfile' ? (posix.dirname(path) === '.' ? 'app' : posix.basename(posix.dirname(path))) : base.replace(/^Dockerfile\.|\.Dockerfile$/g, '');
    return stages.map((entry, index) => {
      const cwd = posix.relative(entry.root ?? entry.first ?? '/', entry.workdir);
      return {
        name, rule: 'dockerfile', evidence: [entry.evidence], serves: entry.expose,
        command: [entry.entrypoint, entry.command].filter(Boolean).join(' ') || null,
        cwd: !cwd || cwd.startsWith('..') ? '.' : cwd,
        provides: { dockerfile: path, stage: entry.name, final: index === stages.length - 1 },
      };
    });
  }),
};

/** Exec form `["node", "x"]` or shell form, as one command line. */
const form = (rest: string) => {
  try { const parsed = JSON.parse(rest); if (Array.isArray(parsed)) return parsed.join(' '); } catch { /* shell form */ }
  return rest;
};
