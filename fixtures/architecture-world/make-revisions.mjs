#!/usr/bin/env node
// GY-4978 (for GY-4981): the Architecture world's fixture repository, built from nothing in seven revisions on
// main, each a small TypeScript factory the way `mainworks architecture` reads one (src/ directories
// with a commented barrel, root modules, web/ pages and components, tests):
//
//   1 workshop    one bench assembles orders                      2 components
//   2 storage     parts kept between stations                     3
//   3 services    HTTP services and a scheduler that calls them  5
//   4 growth      assembly, painting, packing, shipping, quality,
//                inventory, billing, maintenance and the web
//                pages: the districts                            15
//   5 dependency change and docs-only commit: a branch adds an import from
//     packing to storage, then a docs-only commit; main merges it     15, one new edge
//   6 shrink      assembly and painting become one finishing cell (a merge),
//                quality is let go (a removal), services is renamed gateway  13
//   7 rollback    the shrink is reverted                          15
//
// Every commit is made with a fixed identity and fixed dates, so the same source builds the same
// trees and the same commit ids on every run. Run it (`node make-revisions.mjs DIR`) to build
// DIR/architecture-world and print { root, revisions: [{ name, sha, tree }] } for main's seven; the
// two branch commits are in `branch`.
import { execFileSync } from 'node:child_process';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

const identity = { GIT_AUTHOR_NAME: 'Fixture Builder', GIT_AUTHOR_EMAIL: 'fixture@mainworks.invalid', GIT_COMMITTER_NAME: 'Fixture Builder', GIT_COMMITTER_EMAIL: 'fixture@mainworks.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const day = (index, hour = 9) => `2026-03-${String(index).padStart(2, '0')}T${String(hour).padStart(2, '0')}:00:00 +0000`;

/** The files of the workshop revision: one bench, the orders it takes, and the program that starts it. */
const workshop = {
  'package.json': `${JSON.stringify({ name: 'fixture-factory', private: true, type: 'module', scripts: { start: 'node src/main.ts' } })}\n`,
  'README.md': '# Fixture factory\n\nA small factory that grows from one workshop to several districts, shrinks, and is rolled back.\n',
  'src/main.ts': "// Starts the factory: one bench takes the day's orders.\nimport { assemble } from './workshop/index.js';\n\nassemble([]);\n",
  'src/workshop/index.ts': '/** The workshop: one bench assembles each order by hand. */\nexport * from \'./bench.js\';\nexport * from \'./order.js\';\n',
  'src/workshop/bench.ts': "import type { Order } from './order.js';\n\n/** Assembles one order at the bench. */\nexport const assemble = (orders: Order[]) => orders.map(order => ({ ...order, built: true }));\n",
  'src/workshop/order.ts': '/** An order the workshop is asked to build. */\nexport interface Order { id: string; part: string }\n',
  'tests/workshop.test.ts': "import assert from 'node:assert/strict';\nimport { assemble } from '../src/workshop/index.js';\n\nassert.equal(assemble([]).length, 0);\n",
};

/** Storage: parts and bins, and the bench that takes from them. */
const storage = {
  'src/storage/index.ts': '/** Parts and finished orders kept between stations. */\nexport * from \'./parts.js\';\nexport * from \'./bins.js\';\n',
  'src/storage/parts.ts': '/** A part taken from a bin. */\nexport interface Part { sku: string; qty: number }\nexport const part = (sku: string, qty = 1): Part => ({ sku, qty });\n',
  'src/storage/bins.ts': "import { part, type Part } from './parts.js';\n\n/** The bins along the workshop wall. */\nexport const bins: Record<string, Part[]> = { screws: [part('screw', 500)], panels: [part('panel', 20)] };\n",
  'src/workshop/bench.ts': "import type { Order } from './order.js';\nimport { bins } from '../storage/index.js';\n\n/** Assembles one order at the bench from the bins. */\nexport const assemble = (orders: Order[]) => orders.map(order => ({ ...order, part: order.part in bins ? order.part : 'panels', built: true }));\n",
};

/** Services: the HTTP routes the floor calls, and a scheduler that fetches the waiting orders. */
const services = {
  'src/services/index.ts': '/** The HTTP services the floor calls for work. */\nexport * from \'./orders.js\';\nexport * from \'./parts.js\';\n',
  'src/services/orders.ts': "import type { Order } from '../workshop/index.js';\n\n/** Orders waiting for a bench. */\nexport const orders: Order[] = [];\nexport const routes = (app: { get(path: string, handler: () => unknown): void }) => {\n  app.get('/api/orders', () => orders);\n};\n",
  'src/services/parts.ts': "import { bins } from '../storage/index.js';\n\n/** The parts each bin holds, served to the floor. */\nexport const partsRoutes = (app: { get(path: string, handler: () => unknown): void }) => {\n  app.get('/api/parts', () => bins);\n};\n",
  'src/scheduler/index.ts': '/** Decides which bench runs the next order. */\nexport * from \'./queue.js\';\nexport * from \'./clock.js\';\n',
  'src/scheduler/queue.ts': "/** Pulls the next order from the services. */\nexport const next = async () => {\n  const response = await fetch('/api/orders');\n  return response.ok ? response.json() : [];\n};\n",
  'src/scheduler/clock.ts': '/** The shift clock the scheduler reads. */\nexport const now = () => new Date();\n',
  'src/main.ts': "import { assemble } from './workshop/index.js';\nimport { routes } from './services/index.js';\n\nassemble([]);\nroutes({ get: (_path, handler) => handler() });\n",
};

/** Growth: the districts — assembly, painting, packing, shipping with a README, quality, inventory, billing, maintenance, and the web pages. */
const growth = {
  'src/assembly/index.ts': '/** Assembles panels into products. */\nexport * from \'./line.js\';\nexport * from \'./cells.js\';\nexport * from \'./jigs.js\';\n',
  'src/assembly/line.ts': "import { assemble } from '../workshop/index.js';\nimport type { Order } from '../workshop/order.js';\n\n/** Runs the bench's assembly along the line. */\nexport const runLine = (orders: Order[]) => assemble(orders);\n",
  'src/assembly/cells.ts': "/** The assembly cells fed by the line. */\nexport const cells = ['A', 'B', 'C'];\n",
  'src/assembly/jigs.ts': '/** Jigs each cell keeps. */\nexport const jigs = (cell: string) => [`${cell}-1`, `${cell}-2`];\n',
  'src/painting/index.ts': '/** Paints assembled products. */\nexport * from \'./booth.js\';\nexport * from \'./paint.js\';\nexport * from \'./drying.js\';\nexport * from \'./cure.js\';\n',
  'src/painting/booth.ts': "import { cells } from '../assembly/index.js';\n\n/** One booth per assembly cell. */\nexport const booths = cells.length;\n",
  'src/painting/paint.ts': "/** The colours the booths spray. */\nexport const colours = ['blue', 'green'];\n",
  'src/painting/drying.ts': '/** Drying racks after the booths. */\nexport const racks = 4;\n',
  'src/packing/index.ts': "import { inspect } from '../quality/index.js';\n\n/** Packs finished products for shipping. */\nexport * from './boxes.js';\nexport * from './labels.js';\nexport const checked = inspect();\n",
  'src/packing/boxes.ts': '/** A box of finished products. */\nexport const box = (qty: number) => ({ qty });\n',
  'src/packing/labels.ts': '/** The shipping label of a box. */\nexport const label = (id: string) => `PKG-${id}`;\n',
  'src/shipping/index.ts': '/** Ships packed orders to customers. */\nexport * from \'./dock.js\';\nexport * from \'./fleet.js\';\nexport * from \'./routes.js\';\n',
  'src/shipping/README.md': '# Shipping\n\nPacked orders leave by the dock.\n',
  'src/shipping/dock.ts': "import { box } from '../packing/index.js';\n\n/** Loads one box onto a van. */\nexport const load = () => box(1);\n",
  'src/shipping/fleet.ts': '/** Vans that run the shipping routes. */\nexport const vans = 3;\n',
  'src/shipping/routes.ts': "import { vans } from './fleet.js';\n\n/** The shipping routes served to the floor. */\nexport const shippingRoutes = (app: { get(path: string, handler: () => unknown): void }) => {\n  app.get('/api/shipping', () => vans);\n};\n",
  'src/quality/index.ts': '/** Checks products before they pack. */\nexport * from \'./inspect.js\';\nexport * from \'./report.js\';\n',
  'src/quality/inspect.ts': "import { racks } from '../painting/index.js';\n\n/** Inspects what left the drying racks. */\nexport const inspect = () => racks;\n",
  'src/quality/report.ts': '/** The quality report of a shift. */\nexport const report: string[] = [];\n',
  'src/inventory/index.ts': '/** Counts parts and products across the floor. */\nexport * from \'./count.js\';\nexport * from \'./ledger.js\';\nexport * from \'./alerts.js\';\n',
  'src/inventory/count.ts': "import { bins } from '../storage/index.js';\n\n/** How many bins the floor holds. */\nexport const count = () => Object.keys(bins).length;\n",
  'src/inventory/ledger.ts': '/** The ledger of counted parts. */\nexport const ledger: Record<string, number> = {};\n',
  'src/inventory/alerts.ts': '/** Alerts raised when a bin runs low. */\nexport const alerts: string[] = [];\n',
  'src/billing/index.ts': '/** Invoices shipped orders. */\nexport * from \'./invoice.js\';\nexport * from \'./rates.js\';\n',
  'src/billing/invoice.ts': "import { label } from '../packing/index.js';\n\n/** The invoice of one shipped box. */\nexport const invoice = (id: string) => ({ id: label(id) });\n",
  'src/billing/rates.ts': '/** What each part costs. */\nexport const rates: Record<string, number> = { panel: 12, screw: 1 };\n',
  'src/maintenance/index.ts': '/** Keeps the benches and booths running. */\nexport * from \'./repairs.js\';\nexport * from \'./rota.js\';\n',
  'src/maintenance/repairs.ts': "import { jigs } from '../assembly/index.js';\n\n/** Jigs due for repair. */\nexport const repairs = (cell: string) => jigs(cell);\n",
  'src/maintenance/rota.ts': '/** Who services the floor each shift. */\nexport const rota: string[] = [];\n',
  'web/pages/index.tsx': '/** The floor\'s pages. */\nexport * from \'./Floor.js\';\nexport * from \'./Shipments.js\';\n',
  'web/pages/Floor.tsx': "import { cells } from '../../src/assembly/index.js';\n\n/** The floor page: one card per assembly cell. */\nexport const Floor = () => cells.length;\n",
  'web/pages/Shipments.tsx': '/** The shipments page. */\nexport const Shipments = () => null;\n',
  'web/components/index.tsx': '/** Shared pieces the pages draw. */\nexport * from \'./Card.js\';\nexport * from \'./Table.js\';\nexport * from \'./Badge.js\';\n',
  'web/components/Card.tsx': '/** A card around a station. */\nexport const Card = () => null;\n',
  'web/components/Table.tsx': '/** A table of orders. */\nexport const Table = () => null;\n',
  'web/components/Badge.tsx': '/** A status badge. */\nexport const Badge = () => null;\n',
};

/** The dependency change on the branch: packing now reads the storage bins. */
const dependencyChange = {
  'src/packing/index.ts': "import { inspect } from '../quality/index.js';\nimport { bins } from '../storage/index.js';\n\n/** Packs finished products for shipping. */\nexport * from './boxes.js';\nexport * from './labels.js';\nexport const checked = inspect();\nexport const packed = Object.keys(bins).length;\n",
};

/** Growth as the shrink leaves it: finishing is assembly and painting in one cell, quality is gone, gateway is services renamed. */
const shrink = {
  'src/finishing/index.ts': '/** Finishing: assembly and painting in one cell. */\nexport * from \'./line.js\';\nexport * from \'./cells.js\';\nexport * from \'./jigs.js\';\nexport * from \'./booth.js\';\nexport * from \'./paint.js\';\nexport * from \'./drying.js\';\nexport * from \'./cure.js\';\n',
  'src/finishing/booth.ts': "import { cells } from './cells.js';\n\n/** One booth per assembly cell. */\nexport const booths = cells.length;\n",
  'src/finishing/drying.ts': '/** Drying racks after the booths. */\nexport const racks = 4;\n',
  'src/finishing/cure.ts': "import { racks } from './drying.js';\n\n/** Curing after the racks, now that one cell does both jobs. */\nexport const cure = () => racks * 2;\n",
  'src/packing/index.ts': "import { bins } from '../storage/index.js';\n\n/** Packs finished products for shipping. */\nexport * from './boxes.js';\nexport * from './labels.js';\nexport const packed = Object.keys(bins).length;\n",
  'src/main.ts': "import { assemble } from './workshop/index.js';\nimport { routes } from './gateway/index.js';\n\nassemble([]);\nroutes({ get: (_path, handler) => handler() });\n",
  'src/maintenance/repairs.ts': "import { jigs } from '../finishing/index.js';\n\n/** Jigs due for repair. */\nexport const repairs = (cell: string) => jigs(cell);\n",
  'web/pages/Floor.tsx': "import { cells } from '../../src/finishing/index.js';\n\n/** The floor page: one card per assembly cell. */\nexport const Floor = () => cells.length;\n",
};

export const revisionNames = ['workshop', 'storage', 'services', 'growth', 'dependency change and docs-only commit', 'shrink', 'rollback'];
export const branchNames = ['dependency change', 'docs-only commit'];

const git = (root, date, ...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...identity, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } }).trim();

/** Writes `files` under `root` (directories made as needed); a null value removes the file. */
function write(root, files) {
  for (const [path, text] of Object.entries(files)) {
    if (text === null) { rmSync(join(root, path), { force: true }); continue; }
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

/** Moves every module of `from` into `to` (the directory itself first), as a refactor's `git mv` does. */
function moveDirectory(root, from, to) {
  mkdirSync(dirname(join(root, to)), { recursive: true });
  git(root, day(0), 'mv', from, to);
}

/**
 * Builds the repository under `directory` (removed first when it exists) and answers its root, main's
 * seven revisions with their commits and trees, and the two branch commits.
 */
export function makeRevisions(directory) {
  const root = join(directory, 'architecture-world');
  rmSync(root, { recursive: true, force: true });
  mkdirSync(root, { recursive: true });
  git(root, day(0), 'init', '-q', '-b', 'main');
  for (const [key, value] of Object.entries({ 'user.name': identity.GIT_AUTHOR_NAME, 'user.email': identity.GIT_AUTHOR_EMAIL, 'commit.gpgsign': 'false', 'core.autocrlf': 'false' })) git(root, day(0), 'config', key, value);
  const commit = (message, date) => { git(root, date, 'add', '-A'); git(root, date, 'commit', '-q', '--allow-empty', '-m', message); return git(root, date, 'rev-parse', 'HEAD'); };
  const named = (name, sha) => ({ name, sha, tree: git(root, day(0), 'rev-parse', `${sha}^{tree}`) });

  const revisions = [];
  write(root, workshop);
  revisions.push(named(revisionNames[0], commit('Workshop: one bench assembles orders', day(1))));
  write(root, storage);
  revisions.push(named(revisionNames[1], commit('Storage: parts kept between stations', day(2))));
  write(root, services);
  revisions.push(named(revisionNames[2], commit('Services: the floor calls for orders and parts', day(3))));
  write(root, growth);
  revisions.push(named(revisionNames[3], commit('Growth: assembly, painting, packing, shipping, quality, inventory, billing, maintenance and the web pages', day(4))));

  // The branch: a dependency change, then a docs-only commit; main merges both.
  git(root, day(4, 10), 'checkout', '-q', '-b', 'walkthrough-docs');
  const branch = [];
  write(root, dependencyChange);
  branch.push(named(branchNames[0], commit('Packing reads the storage bins', day(4, 10))));
  write(root, { 'docs/walkthrough.md': '# Walkthrough\n\nHow the fixture factory grows from a workshop to districts.\n' });
  branch.push(named(branchNames[1], commit('Docs: the growth walkthrough', day(4, 11))));
  git(root, day(5, 8), 'checkout', '-q', 'main');
  git(root, day(5, 8), 'merge', '--no-ff', '-q', '-m', 'Merge the walkthrough docs and the packing dependency into main', 'walkthrough-docs');
  revisions.push(named(revisionNames[4], git(root, day(0), 'rev-parse', 'HEAD')));

  // The shrink: assembly and painting become finishing, quality goes, services is renamed gateway.
  moveDirectory(root, 'src/assembly', 'src/finishing');
  moveDirectory(root, 'src/painting/booth.ts', 'src/finishing/booth.ts');
  moveDirectory(root, 'src/painting/paint.ts', 'src/finishing/paint.ts');
  moveDirectory(root, 'src/painting/drying.ts', 'src/finishing/drying.ts');
  moveDirectory(root, 'src/services', 'src/gateway');
  write(root, { ...shrink, 'src/painting/index.ts': null, 'src/quality/index.ts': null, 'src/quality/inspect.ts': null, 'src/quality/report.ts': null });
  revisions.push(named(revisionNames[5], commit('Shrink: assembly and painting become finishing, quality is let go, services is renamed gateway', day(6))));

  // The rollback: the shrink is reverted, so the tree is the merge's again.
  git(root, day(7, 8), 'revert', '--no-edit', revisions[5].sha);
  revisions.push(named(revisionNames[6], git(root, day(0), 'rev-parse', 'HEAD')));
  return { root, revisions, branch };
}

if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  const directory = process.argv[2];
  if (!directory) { console.error('usage: node fixtures/architecture-world/make-revisions.mjs DIRECTORY'); process.exit(2); }
  console.log(JSON.stringify(makeRevisions(directory), null, 2));
}
