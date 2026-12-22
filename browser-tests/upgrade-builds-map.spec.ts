import { test, expect } from '@playwright/test';
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { freePort } from '../src/cli/test-isolation';
import { liveEffects, runUpgrade, upgradePlan, type UpgradeInputs } from '../src/cli/upgrade';
import { checkoutRelease, schemaVersion } from '../src/release';
import { runCycle } from '../src/daemon/cycle';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step';
import { knowledgeAt } from '../src/architecture/knowledge';
import type { ArchitectureReply } from '../web/pages/map';
import { apiOk } from '../tests/helpers/api';
import { checkoutServer, cliCheckout, cliRun, localRecord, olderGenerationRevision, repositoryRoot, schemaOf } from '../tests/helpers/cli-checkout';
import { git as gitIn, gitRepo } from '../tests/helpers/git-repo';
import { loopConfig, loopEffects, loopState } from '../tests/helpers/loop-fixture';
import { databaseUrl } from '../tests/helpers/postgres';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { proxyApi, source } from './architecture-world';

// e2e:upgrade-builds-map — GY-5121 AC-1 & AC-2.
// AC-1: A fixture control plane upgraded from a previous release with no knowledge base and no map
// shows the Map of each connected repository after its first loop passes, with progress shown
// meanwhile, and no command run by hand.
// AC-2: Connecting a new repository builds its knowledge base and Map the same way; after a merge
// that adds a component, the next pass shows it on the Map.

const shots = 'test-results/screenshots/upgrade-builds-map';
const adminToken = 'a'.repeat(32);

test('e2e:upgrade-builds-map — upgraded fixture install builds knowledge base and Map with progress, and newly connected repo updates after a merge adds a component', async ({ page, context }) => {
  test.setTimeout(300_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const shot = (name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

  const newer = gitIn(repositoryRoot, 'rev-parse', 'HEAD');
  const older = olderGenerationRevision(repositoryRoot, newer, 4);
  const oldRoot = (await cliCheckout(older.revision, 'upgrade-map-old')).root;
  const cliRoot = (await cliCheckout(newer, 'upgrade-map-cli')).root;
  const dbUrl = await databaseUrl('upgrade-builds-map');
  const directory = await temporaryDirectory('upgrade-builds-map');
  const backupFile = join(directory, 'backups', 'before.json');
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const { serve, stop } = checkoutServer(port);

  // Two existing connected repositories on the fixture install, plus a third connected later.
  const repoA = await gitRepo({
    label: 'upgrade-map-repo-a',
    files: {
      'package.json': '{"name":"alpha-app"}\n',
      'src/api/routes.ts': source('routes'),
      'src/api/auth.ts': source('auth'),
      'src/store/rows.ts': source('rows'),
      'src/store/pool.ts': source('pool'),
      'src/jobs/queue.ts': source('queue'),
      'src/jobs/runner.ts': source('runner'),
    },
  });
  const repoB = await gitRepo({
    label: 'upgrade-map-repo-b',
    files: {
      'package.json': '{"name":"beta-app"}\n',
      'src/web/app.ts': source('app'),
      'src/web/nav.ts': source('nav'),
      'src/data/models.ts': source('models'),
    },
  });
  const repoC = await gitRepo({
    label: 'upgrade-map-repo-c',
    files: {
      'package.json': '{"name":"gamma-app"}\n',
      'src/core/engine.ts': source('engine'),
      'src/core/config.ts': source('config'),
      'src/cli/main.ts': source('cliMain'),
    },
  });

  const nameA = 'acme/alpha-app';
  const nameB = 'acme/beta-app';
  const nameC = 'acme/gamma-app';

  const prevRepo = process.env.GITHUB_REPOSITORY;
  const prevRoot = process.env.MAINWORKS_REPOSITORY_ROOT;
  const prevHome = process.env.HOME;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.GITHUB_REPOSITORY = nameA;
  process.env.MAINWORKS_REPOSITORY_ROOT = repoA.root;
  process.env.HOME = directory;
  process.env.XDG_CONFIG_HOME = join(directory, 'config');

  try {
    // 1. Start the fixture control plane at the older schema generation with NO knowledge base and NO map.
    cliRun(oldRoot, dbUrl, 'db', 'migrate');
    expect(await schemaOf(dbUrl)).toBe(older.schema);
    await serve(oldRoot, older.revision, dbUrl);

    // 2. Run the real upgrade to the current release (backup -> checkout -> redeploy -> healthz).
    const inputs: UpgradeInputs = {
      cliRoot,
      repoRoot: cliRoot,
      current: checkoutRelease(cliRoot),
      target: { version: `unreleased ${newer.slice(0, 12)}`, revision: newer, schema: schemaVersion },
      databaseSchema: older.schema,
      install: localRecord,
      url,
      backupFile,
      cliChanges: [],
      databaseUrl: dbUrl,
    };
    const plan = upgradePlan(inputs);
    const live = liveEffects(inputs, join(directory, 'upgrade.json'));
    const upgraded = await runUpgrade(plan, {
      record: live.record,
      async run(step) {
        if (step.id === 'backup' || step.id === 'checkout') return live.run(step);
        if (step.id === 'redeploy') return serve(repositoryRoot, newer, dbUrl);
        if (step.id === 'health') return live.run(step);
      },
    });
    expect(upgraded, JSON.stringify(upgraded)).toEqual({ ok: true, steps: plan.steps.map(s => s.id) });
    expect(await schemaOf(dbUrl)).toBe(schemaVersion);

    // Immediately after upgrade, no knowledge base and no Map exist yet.
    const beforeA = await apiOk(url, adminToken, `architecture?repository=${nameA}`) as ArchitectureReply;
    const beforeB = await apiOk(url, adminToken, `architecture?repository=${nameB}`) as ArchitectureReply;
    expect(beforeA.knowledge).toBeNull();
    expect(beforeB.knowledge).toBeNull();

    // Wire the loop's architecture step for repoA (maxReads: 3 so the first pass posts partial progress)
    // and repoB, with no manual Map command.
    const postsA: GraphPost[] = [];
    const effectsA: ArchitectureEffects = {
      repo: repoA.root,
      ref: 'refs/heads/main',
      repository: nameA,
      cacheDir: await temporaryDirectory('upgrade-map-cache-a'),
      maxReads: 3,
      postGraph: async body => {
        postsA.push(structuredClone(body));
        await apiOk(url, adminToken, 'architecture/graphs', { body });
      },
      postOverlays: async () => {},
    };
    const postsB: GraphPost[] = [];
    const effectsB: ArchitectureEffects = {
      repo: repoB.root,
      ref: 'refs/heads/main',
      repository: nameB,
      cacheDir: await temporaryDirectory('upgrade-map-cache-b'),
      postGraph: async body => {
        postsB.push(structuredClone(body));
        await apiOk(url, adminToken, 'architecture/graphs', { body });
      },
      postOverlays: async () => {},
    };

    const config = loopConfig();
    const runPass = (effects: ArchitectureEffects, state = loopState(config)) =>
      runCycle(config, state, loopEffects({ snapshot: async () => ({ work: [], now: new Date().toISOString() }), architecture: effects }), Date.now);

    // 3. First loop pass for repoA hits maxReads and posts build progress; browser shows progress meanwhile!
    const stateA = loopState(config);
    await runPass(effectsA, stateA);
    expect(postsA.length).toBe(1);
    expect('partial' in postsA[0]! && postsA[0]!.partial).toBe(true);

    const midA = await apiOk(url, adminToken, `architecture?repository=${nameA}`) as ArchitectureReply;
    expect(midA.knowledge).toBeNull();
    expect(midA.progress).toBeTruthy();
    expect(midA.progress!.read).toBeGreaterThan(0);
    expect(midA.progress!.remaining).toBeGreaterThan(0);

    await proxyApi(context, url);
    await page.goto('/#map');
    await expect(page.locator('[data-map-progress]')).toBeVisible({ timeout: 15_000 });
    await expect(page.locator('[data-map-header]')).toContainText(`Building map · ${midA.progress!.read} of ${midA.progress!.blobs}`, { timeout: 15_000 });
    await shot('building-progress-1280');

    // 4. Subsequent loop passes finish repoA and repoB; the Map automatically renders repoA's campus with no manual command!
    while (!postsA.some(p => 'document' in p)) {
      await runPass(effectsA, stateA);
    }
    await runPass(effectsB, loopState(config));

    await page.locator('[data-map-canvas]').waitFor({ timeout: 20_000 });
    await expect(page.locator('[data-map-progress]')).toHaveCount(0);
    await shot('upgraded-map-ready-1280');

    // Verify no horizontal scroll at 390px either.
    await page.setViewportSize({ width: 390, height: 844 });
    const overflow390 = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
    expect(overflow390).toBe(false);
    await page.setViewportSize({ width: 1280, height: 800 });

    // Both connected repositories have their exact knowledgeAt(served/main) Map ready.
    const docA = (postsA.find(p => 'document' in p) as { document: any }).document;
    const docB = (postsB.find(p => 'document' in p) as { document: any }).document;
    const readyA = await apiOk(url, adminToken, `architecture?repository=${nameA}`) as ArchitectureReply;
    const readyB = await apiOk(url, adminToken, `architecture?repository=${nameB}`) as ArchitectureReply;
    expect(readyA.progress).toBeNull();
    expect(readyA.shown).toBe(repoA.head);
    expect(readyA.knowledge).toEqual(knowledgeAt(docA, [], []));
    expect(readyB.progress).toBeNull();
    expect(readyB.shown).toBe(repoB.head);
    expect(readyB.knowledge).toEqual(knowledgeAt(docB, [], []));

    // 5. AC-2: Connect a new repository (repoC); its loop builds its knowledge base and Map the same way.
    const beforeC = await apiOk(url, adminToken, `architecture?repository=${nameC}`) as ArchitectureReply;
    expect(beforeC.knowledge).toBeNull();

    const postsC: GraphPost[] = [];
    const effectsC: ArchitectureEffects = {
      repo: repoC.root,
      ref: 'refs/heads/main',
      repository: nameC,
      cacheDir: await temporaryDirectory('upgrade-map-cache-c'),
      maxReads: 2,
      postGraph: async body => {
        postsC.push(structuredClone(body));
        await apiOk(url, adminToken, 'architecture/graphs', { body });
      },
      postOverlays: async () => {},
    };
    const stateC = loopState(config);
    await runPass(effectsC, stateC);
    const midC = await apiOk(url, adminToken, `architecture?repository=${nameC}`) as ArchitectureReply;
    expect(midC.knowledge).toBeNull();
    expect(midC.progress).toBeTruthy();

    while (!postsC.some(p => 'document' in p)) {
      await runPass(effectsC, stateC);
    }
    const readyC = await apiOk(url, adminToken, `architecture?repository=${nameC}`) as ArchitectureReply;
    expect(readyC.shown).toBe(repoC.head);
    expect(readyC.progress).toBeNull();
    expect(readyC.knowledge!.components.map(c => c.name)).toContain('src/core');
    expect(readyC.knowledge!.components.map(c => c.name)).not.toContain('src/billing');

    // 6. AC-2: A merge adds a new component (src/billing) to repoC; the next loop pass shows it on the Map.
    mkdirSync(dirname(join(repoC.root, 'src/billing/invoice.ts')), { recursive: true });
    writeFileSync(join(repoC.root, 'src/billing/invoice.ts'), source('invoice'));
    writeFileSync(join(repoC.root, 'src/billing/ledger.ts'), source('ledger'));
    repoC.git('add', '-A');
    repoC.git('commit', '-qm', 'add billing component');
    const mergedHeadC = repoC.git('rev-parse', 'HEAD');

    // One pass extracts the newly added blobs (cached blobs are reused) and posts the updated knowledge base.
    await runPass(effectsC, stateC);
    const updatedC = await apiOk(url, adminToken, `architecture?repository=${nameC}`) as ArchitectureReply;
    expect(updatedC.shown).toBe(mergedHeadC);
    expect(updatedC.knowledge!.components.map(c => c.name)).toContain('src/billing');
  } finally {
    await context.unrouteAll();
    await stop();
    if (prevRepo === undefined) delete process.env.GITHUB_REPOSITORY; else process.env.GITHUB_REPOSITORY = prevRepo;
    if (prevRoot === undefined) delete process.env.MAINWORKS_REPOSITORY_ROOT; else process.env.MAINWORKS_REPOSITORY_ROOT = prevRoot;
    if (prevHome === undefined) delete process.env.HOME; else process.env.HOME = prevHome;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = prevXdg;
  }
});
