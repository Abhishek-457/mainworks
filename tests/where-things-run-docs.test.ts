import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { fileURLToPath } from 'node:url';
import { guideText } from '../src/guide.js';
import { encodeLoopWhere, loopWhere, loopWhereRegistry, whereLogs, type WhereThingsRun } from '../src/model/where-things-run.js';
import { composeContainer, loopWhereReport } from '../src/master/where.js';
import { WhereThingsRunPanel } from '../web/pages/setup.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { legacyName } from '../bin/legacy-names.mjs';

// GY-3277: the docs, the walkthrough video and the Setup page show where every part of Mainworks
// runs — one diagram embedded in the README section and the dashboard Guide, the guide topic `infra`
// listing its every unit, container, port and log command, and the Setup page's panel naming this
// install's own values as its loop reports them.

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');

/** Every unit, container, port and log command the diagram carries: what the README section shows through it and `guide infra` lists. */
const diagramFacts = [
  'mainworks-master-OWNER-NAME.service',
  'journalctl --user -u mainworks-master-OWNER-NAME.service',
  'mainworks-deploy-OWNER-NAME.service',
  'journalctl --user -u mainworks-deploy-OWNER-NAME.service',
  'mainworks-OWNER-NAME-server-1',
  'docker logs mainworks-OWNER-NAME-server-1',
  'mainworks-OWNER-NAME-db-1',
  'docker logs mainworks-OWNER-NAME-db-1',
  '4310',
  'mainworks-trial-',
  '~/.config/mainworks/<install>/',
];

test('unit:tests/where-things-run-docs.test.ts — docs/architecture.md embeds the diagram, whose every unit, container, port and log command shows there, and points to guide infra', () => {
  const readme = read('README-v2.md');
  assert.ok(readme.includes('](docs/architecture.md)'), 'README-v2.md links docs/architecture.md');
  assert.ok(!readme.includes('where-things-run.svg'), 'README-v2.md does not embed where-things-run.svg directly');
  const arch = read('docs/architecture.md');
  assert.ok(arch.includes('](diagrams/where-things-run.svg)'), 'docs/architecture.md embeds the diagram');
  assert.ok(arch.includes('`mainworks guide infra`'), 'docs/architecture.md points to guide infra rather than copying its table');
  const shown = read('docs/diagrams/where-things-run.svg').replace(/<[^>]+>/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/\s+/g, ' ');
  for (const fact of diagramFacts) assert.ok(shown.includes(fact), `the embedded diagram lists ${fact}`);
});

test('unit:tests/where-things-run-docs.test.ts — guide infra prints the same facts as a table of part, runs-as, port and log commands', () => {
  const infra = guideText('infra');
  for (const word of ['| Part | Runs as | Where | Port | Logs |', 'OWNER-NAME', '--provider local', 'GitHub Actions']) assert.ok(infra.includes(word), `guide infra carries ${word}`);
  for (const fact of diagramFacts) assert.ok(infra.includes(fact), `guide infra lists ${fact}`);
  const printed = execFileSync('node', ['--import', 'tsx', 'src/cli.ts', 'guide', 'infra'], { cwd: root, encoding: 'utf8' });
  assert.equal(printed.trim(), infra.trim(), 'mainworks guide infra prints the topic');
});

test('unit:tests/where-things-run-docs.test.ts — the diagram SVG exists, names the same units and containers, and the dashboard Guide draws them as readable panels', () => {
  const svg = read('docs/diagrams/where-things-run.svg');
  assert.ok(svg.startsWith('<svg'), 'the diagram is an SVG');
  for (const fact of ['mainworks-master-OWNER-NAME.service', 'mainworks-deploy-OWNER-NAME.service', 'mainworks-OWNER-NAME-server-1', 'mainworks-OWNER-NAME-db-1', 'mainworks-trial-', '4310', 'YOUR HOST', 'DOCKER', 'GitHub', 'Agent providers', 'npm + GHCR', 'Your browser', 'Herdr'])
    assert.ok(svg.includes(fact), `the diagram names ${fact}`);
  // GY-3295: the Guide shows where things run as HTML panels, readable at any width, naming the same parts
  // (batch checks in plain words, not by their container name, GY-3714; GY-5169: the words `guide infra` uses since the per-head trial went).
  const guidePage = read('web/pages/guide.tsx');
  for (const fact of ['mainworks-master-OWNER-NAME.service', 'mainworks-deploy-OWNER-NAME.service', 'mainworks-OWNER-NAME-server-1', 'mainworks-OWNER-NAME-db-1', 'Batch checks', '4310', 'Your Linux host', 'GitHub', 'Agent providers', 'npm and GHCR', 'Your browser'])
    assert.ok(guidePage.includes(fact), `the Guide's Where things run panels name ${fact}`);
});

test('unit:tests/where-things-run-docs.test.ts — the loop reports its install\'s units, containers, port and directories, and the header carries them to the control plane', async () => {
  const home = await temporaryDirectory('where-things-run');
  const checkout = join(home, 'checkout');
  mkdirSync(join(checkout, '.mainworks'), { recursive: true });
  writeFileSync(join(checkout, '.mainworks', 'units.json'), JSON.stringify({ version: 1, slug: 'fixture-shop', master: 'mainworks-master-fixture-shop.service', executorTemplate: 'mainworks-executor-fixture-shop@.service', alias: false }));
  const configHome = join(home, 'config');
  const install = join(configHome, 'fixture-shop');
  mkdirSync(install, { recursive: true });
  const at = '2030-04-01T00:00:00.000Z';
  const master = { repository: 'fixture/shop', url: 'http://127.0.0.1:4310' };
  writeFileSync(join(install, 'install.json'), JSON.stringify({ version: 1, installId: 'fixture-shop', repository: 'fixture/shop', provider: 'compose', baseBranch: 'main', createdAt: at, updatedAt: at }));

  const where = await loopWhereReport(checkout, master, configHome);
  assert.deepEqual(where, {
    loopUnit: 'mainworks-master-fixture-shop.service', deployUnit: 'mainworks-deploy-fixture-shop.service',
    server: composeContainer('fixture-shop', 'server'), database: composeContainer('fixture-shop', 'db'),
    port: 4310, url: master.url, checkout, installDirectory: install,
  } satisfies WhereThingsRun);
  assert.equal(where!.server, 'mainworks-fixture-shop-server-1');
  assert.equal(where!.database, 'mainworks-fixture-shop-db-1');

  // The header round-trips exactly what the loop gathered, and refuses anything that is not one report.
  assert.deepEqual(loopWhere(encodeLoopWhere(where!)), where);
  for (const broken of ['off', '{}', encodeURIComponent(JSON.stringify({ ...where, loopUnit: '' })), 'not-json']) assert.equal(loopWhere(broken), null, `a read naming ${broken.slice(0, 20)} carries no report`);
  const registry = loopWhereRegistry({});
  registry.observe(loopWhere('off'));
  assert.equal(registry.latest, null);
  registry.observe(where);
  assert.deepEqual(registry.latest, where);

  // A local install runs its server under its own unit on an embedded cluster, in the same report.
  writeFileSync(join(install, 'install.json'), JSON.stringify({ version: 1, installId: 'fixture-shop', repository: 'fixture/shop', provider: 'local', baseBranch: 'main', createdAt: at, updatedAt: at }));
  const local = await loopWhereReport(checkout, master, configHome);
  assert.equal(local!.server, 'mainworks-local-fixture-shop.service');
  assert.match(local!.database, /^embedded Postgres \(/);
  // An install whose records do not name its parts reports nothing rather than guess.
  writeFileSync(join(install, 'install.json'), 'not json');
  assert.equal(await loopWhereReport(checkout, master, configHome), null);

  assert.equal(whereLogs('mainworks-master-fixture-shop.service'), 'journalctl --user -u mainworks-master-fixture-shop.service');
  assert.equal(whereLogs('mainworks-fixture-shop-server-1'), 'docker logs mainworks-fixture-shop-server-1');
  assert.equal(whereLogs(local!.database), null, 'the embedded cluster answers no docker logs command');
  // GY-5025: an install from before the rename keeps its Compose project's name, so its containers keep the former prefix.
  assert.equal(whereLogs(`${legacyName}-fixture-shop-server-1`), `docker logs ${legacyName}-fixture-shop-server-1`, 'a container of a kept project name reads its logs the same way');
  assert.equal(whereLogs(`${legacyName}-fixture-shop`), null, 'a project name alone is no container');
});

test('unit:tests/where-things-run-docs.test.ts — the Setup panel names this install\'s units, containers, port, URL, directories and master pane, and says so while the loop has not reported', () => {
  const where: WhereThingsRun = {
    loopUnit: 'mainworks-master-fixture-shop.service', deployUnit: 'mainworks-deploy-fixture-shop.service',
    server: 'mainworks-fixture-shop-server-1', database: 'mainworks-fixture-shop-db-1',
    port: 4310, url: 'http://127.0.0.1:4310', checkout: '/home/op/fixture-shop', installDirectory: '/home/op/.config/mainworks/fixture-shop',
  };
  const status = { setup: { where, panes: { configHome: '/home/op/.config/herdr', session: 'mainworks-master-fixture-shop', host: 'host-a', running: true, master: '3' } } };
  const html = renderToStaticMarkup(createElement(WhereThingsRunPanel, { where: status.setup.where, panes: status.setup.panes }));
  for (const shown of [
    'mainworks-master-fixture-shop.service', 'mainworks-deploy-fixture-shop.service',
    'mainworks-fixture-shop-server-1', 'docker logs mainworks-fixture-shop-server-1',
    'mainworks-fixture-shop-db-1', 'docker logs mainworks-fixture-shop-db-1',
    'http://127.0.0.1:4310', '4310', '/home/op/fixture-shop', '/home/op/.config/mainworks/fixture-shop',
    'mainworks-master-fixture-shop', 'master pane 3', 'journalctl --user -u mainworks-master-fixture-shop.service',
  ]) assert.ok(html.includes(shown), `the panel shows ${shown}`);
  const unknown = renderToStaticMarkup(createElement(WhereThingsRunPanel, { where: null, panes: null }));
  assert.match(unknown, /Not known yet/, 'with no report the panel says so instead of guessing');
});
