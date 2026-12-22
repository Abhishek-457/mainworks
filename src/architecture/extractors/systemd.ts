import { posix } from 'node:path';
import type { Extractor, Unit } from '../units.js';
import { words } from '../units.js';

// systemd unit files whose ExecStart runs a file of this repository (an absolute path ending in a repository path).
export const systemd: Extractor = {
  name: 'systemd',
  files: path => path.endsWith('.service'),
  units: ({ files, paths }) => files.flatMap(({ path, text }): Unit[] => {
    const lines = text.split('\n');
    const index = lines.findIndex(line => /^\s*ExecStart\s*=/.test(line));
    if (index < 0) return [];
    let command = lines[index]!.replace(/^\s*ExecStart\s*=\s*[-@+!:]*/, '');
    for (let next = index; lines[next]!.trimEnd().endsWith('\\') && next + 1 < lines.length;) command = `${command.trimEnd().slice(0, -1)} ${lines[++next]!.trim()}`;
    let local = false;
    const mapped = words(command).map(word => {
      if (!/^(\/|%h|~|\$)/.test(word)) return word;
      const suffix = [...paths].filter(candidate => word.endsWith(`/${candidate}`)).sort((a, b) => b.length - a.length)[0];
      if (suffix) local = true;
      return suffix ?? word;
    });
    if (!local) return [];
    return [{ name: posix.basename(path, '.service'), rule: 'systemd', command: mapped.join(' '), cwd: '.', evidence: [{ path, line: index + 1, text: lines[index]!.trim() }] }];
  }),
};
