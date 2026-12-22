import { parseArgs } from 'node:util';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { basename, dirname, resolve } from 'node:path';
import { defineCommands } from './registry.js';

export const architectureCommands = defineCommands([{
  name: 'architecture',
  help: [
    '  architecture [--repo DIR] [--rev REV] [--previous FILE] [--cache DIR] [--out FILE]',
    '                                Map a revision into components and evidence-backed links (JSON)',
    '  architecture layout [--doc FILE | --repo DIR --rev REV] [--anchors FILE] [--seed SEED] [--tidy] [--out FILE]',
    '                                Lay out an architecture document with stable districts, anchors and lots (JSON)',
  ],
  readsConnection: () => false,
  async run(context) {
    if (context.rest[0] === 'layout') {
      const { values } = parseArgs({
        args: context.rest.slice(1),
        options: {
          doc: { type: 'string' },
          repo: { type: 'string' },
          rev: { type: 'string' },
          previous: { type: 'string' },
          cache: { type: 'string' },
          anchors: { type: 'string' },
          seed: { type: 'string' },
          tidy: { type: 'boolean' },
          out: { type: 'string' },
        },
        allowPositionals: false,
      });
      const document = values.doc
        ? JSON.parse(await readFile(resolve(values.doc), 'utf8'))
        : await (await import('../architecture/extract.js')).extractArchitecture({
          repo: resolve(values.repo ?? '.'),
          revision: values.rev ?? 'HEAD',
          previous: values.previous ? JSON.parse(await readFile(resolve(values.previous), 'utf8')) : null,
          ...(values.cache ? { cacheDir: resolve(values.cache) } : {}),
        });
      const anchorsPath = values.anchors ? resolve(values.anchors) : null;
      let previousAnchors = null;
      if (anchorsPath) {
        try {
          previousAnchors = JSON.parse(await readFile(anchorsPath, 'utf8'));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
            throw new Error(`Could not read anchors file ${anchorsPath}: ${(error as Error).message}`);
          }
        }
      }
      const { layoutArchitecture } = await import('../architecture/layout.js');
      const seed = values.seed ?? previousAnchors?.seed ?? (values.repo ? basename(resolve(values.repo)) : 'default');
      const layout = layoutArchitecture(document, previousAnchors, { seed, tidy: Boolean(values.tidy) });
      if (anchorsPath) {
        await mkdir(dirname(anchorsPath), { recursive: true });
        const tmp = `${anchorsPath}.${process.pid}.tmp`;
        await writeFile(tmp, `${JSON.stringify(layout.anchors, null, 2)}\n`);
        await rename(tmp, anchorsPath);
      }
      const json = `${JSON.stringify(layout, null, 2)}\n`;
      if (!values.out) { process.stdout.write(json); return; }
      await writeFile(resolve(values.out), json);
      console.log(`${layout.placements.length} placements, ${layout.lots.length} lots (${layout.campus.style}) at ${layout.revision.slice(0, 12)}: ${values.out}`);
      return;
    }
    const { values } = parseArgs({
      args: context.rest,
      options: { repo: { type: 'string' }, rev: { type: 'string' }, previous: { type: 'string' }, cache: { type: 'string' }, out: { type: 'string' } },
      allowPositionals: false,
    });
    const { extractArchitecture } = await import('../architecture/extract.js');
    const document = await extractArchitecture({
      repo: resolve(values.repo ?? '.'), revision: values.rev ?? 'HEAD',
      previous: values.previous ? JSON.parse(await readFile(values.previous, 'utf8')) : null,
      ...(values.cache ? { cacheDir: resolve(values.cache) } : {}),
    });
    const json = `${JSON.stringify(document, null, 2)}\n`;
    if (!values.out) { process.stdout.write(json); return; }
    await writeFile(values.out, json);
    console.log(`${document.components.length} components, ${document.edges.length} edges at ${document.revision.slice(0, 12)}${document.warnings.length ? `; ${document.warnings.length} warnings` : ''}: ${values.out}`);
  },
}]);
