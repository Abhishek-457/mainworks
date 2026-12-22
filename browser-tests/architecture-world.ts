import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { BrowserContext } from '@playwright/test';
import { adminToken, git, pipelineWorld, type World } from '../tests/helpers/pipeline-world';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import type { Principal, Work } from '../src/model';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract';
import { withoutWebGL } from './map-scene';

// GY-4979: the Map's browser world, with agents at work. A real plane over a real checkout (pipeline-world):
// every item is a real commit submitted and observed from the checkout, claimed by named accounts,
// with the loop's session observations recorded through the session command, as the loop records them.

export const operator: Principal = { id: 'operator', role: 'admin' };
const coordinator: Principal = { id: 'coordinator', role: 'coordinator' };
export const account = (id: string, displayName: string): Principal => ({ id, role: 'worker', displayName });
export const source = (name: string) => `export const ${name} = '${name}';\n`;
/** Three components: src/store is the largest (4 modules), src/server has 3, src/merge-writer 2. */
const files = {
  'src/store/a.ts': source('a'), 'src/store/b.ts': source('b'), 'src/store/c.ts': source('c'), 'src/store/d.ts': source('d'),
  'src/server/a.ts': source('a'), 'src/server/b.ts': source('b'), 'src/server/c.ts': source('c'),
  'src/merge-writer/a.ts': source('a'), 'src/merge-writer/b.ts': source('b'),
};

/** The dashboard loads from the preview server; every /api request it makes is answered by the control plane at `url`. */
export async function proxyApi(context: BrowserContext, url: string) {
  // GY-5117: these cases read the Map's 2D view, so the browser has no WebGL.
  await withoutWebGL(context);
  await context.route('**/*', async route => {
    const { pathname, search } = new URL(route.request().url());
    await route.fetch(pathname.startsWith('/api/') ? { url: url + pathname + search } : {})
      .then(response => route.fulfill({ response }), () => route.abort('connectionrefused')).catch(() => {});
  });
}

/**
 * `document`, when given, is main's graph instead of the fixture's own, posted at main and at each of `history` commits merged
 * before it, as the loop posts a graph after each merge (GY-5166: a real-sized graph with a real-sized history).
 */
export async function architectureWorld(context: BrowserContext, label: string, document?: ArchitectureDocument, history = 0) {
  const world = await pipelineWorld(label, files);
  const restore = pointRepositoryRoot(world.checkout);
  const post = (revision: string, graph: ArchitectureDocument) => fetch(`${world.url}/api/architecture/graphs`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}`, 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() },
    body: JSON.stringify({ repository: world.config.repository, revision, document: { ...graph, revision } }) });
  if (history) {
    // GY-5396: create the history commits in one git fast-import stream (preserving main's tree) and
    // bulk-insert their full documents into architecture_graphs instead of 2000 git spawns + 1000 HTTP POSTs;
    // main's own graph is still posted via HTTP below, and every historical row keeps its full document for GY-5166.
    try {
      git(world.checkout, 'checkout', '-q', '--detach');
      const base = git(world.checkout, 'rev-parse', 'main');
      const chunks: string[] = [];
      for (let merged = 0; merged < history; merged++) {
        const message = `Merge ${merged}`;
        chunks.push(`commit refs/heads/main\ncommitter Fixture <fixture@mainworks.invalid> ${1_700_000_000 + merged} +0000\ndata ${Buffer.byteLength(message)}\n${message}\n${merged === 0 ? `from ${base}\n` : ''}`);
      }
      chunks.push(`commit refs/heads/main\ncommitter Fixture <fixture@mainworks.invalid> ${1_700_000_000 + history} +0000\ndata 4\nMain\n`);
      execFileSync('git', ['-C', world.checkout, 'fast-import', '--quiet'], { input: chunks.join('') });
      const merges = git(world.checkout, 'rev-list', '--reverse', `--max-count=${history}`, 'main~1').split('\n').filter(Boolean);
      git(world.checkout, 'push', '-q', 'origin', 'main');
      git(world.checkout, 'checkout', '-q', '--detach', 'main');
      const serialized = JSON.stringify(document!);
      await world.engine.store.pool.query(
        `INSERT INTO architecture_graphs(repository, revision, document, same_as)
         SELECT $1, rev, $3::jsonb, NULL
         FROM unnest($2::text[]) AS rev
         ON CONFLICT (repository, revision) DO NOTHING`,
        [world.config.repository, merges, serialized],
      );
    } catch (error) {
      restore();
      await world.close();
      throw error;
    }
  }
  // The loop posts main's graph, as it does after a release; the Map draws it and the overlays stand on it.
  const revision = git(world.checkout, 'rev-parse', 'main');
  const posted = await post(revision, document ?? await extractArchitecture({ repo: world.checkout, revision }));
  if (!posted.ok) throw new Error(`posting the graph answered ${posted.status}: ${await posted.text()}`);
  await proxyApi(context, world.url);
  const run = (actor: Principal, command: string, item: Work, data: Record<string, unknown>) => world.engine.execute(actor, command as never, item.id, data, randomUUID());
  /** The loop sees `who`'s session on the item working, as its session report records it. */
  const working = async (item: Work, handle: { id: string; kind: 'implementation' | 'review' | 'proof'; principal?: string; head?: string }) =>
    run(coordinator, 'session', item, { ...handle, runtime: 'claude', host: 'fixture', subject: item.title, observed: 'working', observedAt: new Date().toISOString() });
  return {
    world, run,
    /** A submitted item sent back for rework and claimed by `who`, whose implementation session the loop sees working. */
    async reworkedBy(item: Work, who: Principal) {
      await run(operator, 'rework', item, { reason: 'Picked up by another account', previousWorkerStopped: true });
      return this.claimedBy(item, who);
    },
    async claimedBy(item: Work, who: Principal) {
      const claimed = await run(who, 'claim', item, {});
      await run(who, 'session', claimed, { id: `${who.id}:${claimed.epoch}`, kind: 'implementation', epoch: claimed.epoch, runtime: 'claude', host: 'fixture', subject: claimed.title });
      await working(claimed, { id: `${who.id}:${claimed.epoch}`, kind: 'implementation' });
      return claimed;
    },
    /** A claimed item with nothing observed or planned. */
    async unplaced(title: string, who: Principal) {
      let item = await world.engine.execute(operator, 'create', null, { type: 'chore', title, criteria: [{ id: 'AC-1', text: 'Works', proofs: ['unit:declared', 'e2e:fixture'] }] }, randomUUID());
      item = await run(operator, 'ready', item, {});
      return this.claimedBy(item, who);
    },
    /** `who` commits `changes` on the reworked item's branch and submits the head, as `complete` does. */
    async submittedBy(item: Work, who: Principal, changes: Record<string, string>) {
      // A rework continues on the item's linked branch, in a fresh workspace.
      const branch = item.candidate!.branch;
      git(world.checkout, 'checkout', '-q', branch);
      for (const [path, content] of Object.entries(changes)) { await mkdir(dirname(join(world.checkout, path)), { recursive: true }); await writeFile(join(world.checkout, path), content); }
      git(world.checkout, 'add', '-A'); git(world.checkout, 'commit', '-qm', item.title);
      const head = git(world.checkout, 'rev-parse', 'HEAD');
      git(world.checkout, 'checkout', '-q', '--detach');
      await run(who, 'workspace', item, { epoch: item.epoch, host: 'fixture', path: join(world.root, `${branch}-${item.epoch}`), branch });
      return run(who, 'submit', item, { epoch: item.epoch, head });
    },
    /** A reviewer session bound to the item's submitted head, seen working. */
    reviewing: (item: Work) => working(item, { id: `review-${item.key}-${item.candidate!.sha.slice(0, 7)}`, kind: 'review', principal: 'reviewer', head: item.candidate!.sha }),
    /** A proof session bound to the item's submitted head, seen working: its Producer. */
    producing: (item: Work) => working(item, { id: `proof-${item.key}-${item.candidate!.sha.slice(0, 7)}`, kind: 'proof', principal: 'producer', head: item.candidate!.sha }),
    async signIn(page: import('@playwright/test').Page) {
      const { code } = await (await fetch(`${world.url}/api/sign-in-links`, { method: 'POST', headers: { Authorization: `Bearer ${adminToken}` } })).json() as { code: string };
      await page.goto(`/#sign-in=${code}&work`);
      await page.getByRole('navigation', { name: 'Main' }).waitFor({ timeout: 15_000 });
      await page.evaluate(() => { location.hash = 'map'; });
      await page.locator('[data-map-canvas]').waitFor({ timeout: 15_000 });
    },
    /** Opens `name`'s building from its map link, which zooms to its district and selects it. */
    async open(page: import('@playwright/test').Page, name: string) {
      const { buildings } = await (await fetch(`${world.url}/api/architecture/overlays`, { headers: { Authorization: `Bearer ${adminToken}` } })).json() as { buildings: { id: string; name: string }[] };
      const id = buildings.find(entry => entry.name === name)!.id;
      await page.evaluate(link => { location.hash = link; }, `map/building/${encodeURIComponent(id)}`);
      await page.locator(`[data-map-panel="building"][data-building="${id}"]`).waitFor({ timeout: 15_000 });
      await page.locator('[data-map-canvas][data-zoom="district"]').waitFor({ timeout: 15_000 });
    },
    close: async () => { await context.unrouteAll(); restore(); await world.close(); },
  };
}
export type ArchitectureWorld = Awaited<ReturnType<typeof architectureWorld>>;
export type { World };
