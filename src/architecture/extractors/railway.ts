import { posix } from 'node:path';
import type { Extractor, Unit } from '../units.js';

// railway.json and railway-NAME.json: deploy.startCommand, build.dockerfilePath, deploy.healthcheckPath.
export const railway: Extractor = {
  name: 'railway',
  files: path => /^railway(-[\w.-]+)?\.json$/.test(posix.basename(path)),
  units: ({ files, paths }) => files.flatMap(({ path, text }): Unit[] => {
    let config: { build?: { dockerfilePath?: unknown }; deploy?: { startCommand?: unknown; healthcheckPath?: unknown } };
    try { config = JSON.parse(text); } catch { return []; }
    if (!config || typeof config !== 'object' || (!config.build && !config.deploy)) return [];
    const base = posix.basename(path, '.json');
    const dir = posix.dirname(path);
    const name = base === 'railway' ? (dir === '.' ? 'app' : posix.basename(dir)) : base.slice('railway-'.length);
    const command = typeof config.deploy?.startCommand === 'string' ? config.deploy.startCommand : null;
    const rawDockerfile = typeof config.build?.dockerfilePath === 'string' ? posix.normalize(config.build.dockerfilePath) : null;
    const dockerfilePath = rawDockerfile ? (paths.has(rawDockerfile) ? rawDockerfile : posix.join(dir, rawDockerfile)) : null;
    const context = rawDockerfile && !paths.has(rawDockerfile) ? dir : '.';
    const lines = text.split('\n');
    const line = lines.findIndex(entry => command ? entry.includes('"startCommand"') : dockerfilePath ? entry.includes('"dockerfilePath"') : false) + 1 || 1;
    return [{
      name, rule: 'railway', command, cwd: dir, serves: Boolean(config.deploy?.healthcheckPath),
      ...(dockerfilePath ? { dockerfile: { path: dockerfilePath, target: null, context } } : {}),
      evidence: [{ path, line, text: lines[line - 1]!.trim() }],
    }];
  }),
};
