import { posix } from 'node:path';
import type { Extractor, Unit } from '../units.js';

// package.json `bin`: the root package's commands are the CLI; a workspace package's are `NAME CLI`.
export const packageBin: Extractor = {
  name: 'package-bin',
  files: path => posix.basename(path) === 'package.json',
  units: ({ files, paths }) => files.flatMap(({ path, text }): Unit[] => {
    let manifest: { name?: unknown; bin?: unknown };
    try { manifest = JSON.parse(text); } catch { return []; }
    const dir = posix.dirname(path);
    const bins = typeof manifest.bin === 'string' ? [manifest.bin] : manifest.bin && typeof manifest.bin === 'object' ? Object.values(manifest.bin) : [];
    const entries = [...new Set(bins.filter((bin): bin is string => typeof bin === 'string').map(bin => posix.join(dir, bin)).filter(bin => paths.has(bin)))].sort();
    if (!entries.length) return [];
    const lines = text.split('\n');
    const line = lines.findIndex(entry => entry.includes('"bin"')) + 1 || 1;
    return [{ name: dir === '.' ? 'CLI' : `${typeof manifest.name === 'string' ? manifest.name : dir} CLI`, rule: 'package-bin', kind: 'service', entries, evidence: [{ path, line, text: lines[line - 1]!.trim() }] }];
  }),
};
