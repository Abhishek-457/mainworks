import { test, expect, type Page } from '@playwright/test';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { servedClone } from '../tests/helpers/served-clone';
import { apiOk } from '../tests/helpers/api';
import { git } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { loopConfig, loopEffects, loopState } from '../tests/helpers/loop-fixture';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { registryApplyFixture } from '../tests/helpers/registry-fixture';
import { until } from '../tests/helpers/until';
import { runCycle } from '../src/daemon/cycle';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step';
import { investigatorAskPump } from '../src/daemon/investigator-ask';
import type { ArchitectureDocument } from '../src/architecture/extract';
import { knowledgeAt, type Knowledge } from '../src/architecture/knowledge';
import type { ComponentBrief } from '../src/architecture/briefs';
import type { AskView, Ruling } from '../src/architecture/rulings';
import type { ArchitectureReply } from '../web/pages/map';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';

// e2e:knowledge-brief-mainworks — GY-5111 AC-1.
// On this repository's origin/main with a registered investigator account, loop passes extract the
// revision and file brief asks (<=3 per pass), the host pump answers them on the exported tree,
// knowledgeAt gives src/master a purpose that is not the deterministic text with evidence paths
// that all exist at its revision, and the Map shows it.

const HOST = 'kb-brief-mainworks-host';
const repository = 'mainworks/knowledge-brief';
const coordinatorToken = `kb-brief-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';
const shots = 'test-results/screenshots/knowledge-brief-mainworks';

const noSideScroll = async (page: Page, label: string) => {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${label} scrolls sideways`).toBeLessThanOrEqual(0);
};

/** Asserts no two rendered building labels in the visible SVG district overlap each other. */
const noLabelOverlap = async (page: Page, label: string) => {
  const overlaps = await page.locator('[data-map-canvas]').evaluate(svg => {
    const boxes = [...svg.querySelectorAll('.map-building-label')].map(el => {
      const r = el.getBoundingClientRect();
      return { text: el.textContent ?? '', left: r.left, right: r.right, top: r.top, bottom: r.bottom };
    });
    const hits: string[] = [];
    for (let i = 0; i < boxes.length; i++) {
      for (let j = i + 1; j < boxes.length; j++) {
        const a = boxes[i]!, b = boxes[j]!;
        if (a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom) {
          hits.push(`${a.text} <-> ${b.text}`);
        }
      }
    }
    return hits;
  });
  expect(overlaps, `${label}: overlapping building labels`).toEqual([]);
};

// Stand-in investigator that reads the real exported origin/main tree and produces a grounded brief
// with real file:line citations from files that exist in that tree.
const standInMainworksInvestigator = `#!${process.execPath}
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
const question = /Question: ([\\s\\S]*?)\\nEnd with one JSON object/.exec(input)?.[1] ?? '';
const compMatch = /component "([^"]+)"/.exec(question);
const compName = compMatch ? compMatch[1] : 'unknown';
const files = [...question.matchAll(/(?:src|web|scripts|e2e)\\/[^\\s,):"]+\\.[a-z]+/g)].map(m => m[0]).filter(p => fs.existsSync(p));
const chosen = [...new Set(files)].slice(0, 3);
if (!chosen.length && fs.existsSync('package.json')) chosen.push('package.json');
if (compName === 'src/master') {
  const masterFiles = fs.existsSync('src/master')
    ? fs.readdirSync('src/master').filter(f => f.endsWith('.ts')).sort().map(f => 'src/master/' + f + ':1')
    : chosen.map(p => p + ':1');
  const evidence = masterFiles.length >= 6 ? masterFiles.slice(0, 7) : [...new Set([...masterFiles, ...chosen.map(p => p + ':1')])];
  console.log(JSON.stringify({
    summary: [
      'Name: Master Orchestrator',
      'Purpose: Dispatches autonomous workers, manages runtime profiles and enforces master policy.',
      'Responsibilities:',
      '- Dispatch implementation, review and proof sessions to host runtimes',
      '- Load master configuration and runtime adapter profiles',
      '- Reconcile session state and account leases',
      '- Coordinate merge-writer and gate promotions',
      '- Track host liveness and restart stalled workers',
      '- Record operator decisions and audit history',
      'Gotchas:',
      '- Keep master dispatch independent of specific agent runtimes',
    ].join('\\n'),
    evidence,
  }));
  process.exit(0);
}
const displayName = compName.replace(/^src\\//, '').replace(/(^|[\\/-])([a-z])/g, (_, sep, ch) => (sep ? ' ' : '') + ch.toUpperCase());
console.log(JSON.stringify({
  summary: [
    'Name: ' + displayName,
    'Purpose: Implements ' + compName + ' responsibilities in the Mainworks codebase.',
    'Responsibilities:',
    '- Provide ' + compName + ' entry points',
    'Gotchas:',
    '- Keep public exports aligned with callers',
  ].join('\\n'),
  evidence: chosen.map(p => p + ':1'),
}));
`;

test('e2e:knowledge-brief-mainworks — loop passes brief src/master with real evidence and the Map shows it', async ({ page, context }) => {
  test.setTimeout(480_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });
  const shot = (name: string) => page.screenshot({ path: `${shots}/${name}.png`, fullPage: true });

  const checkout = process.cwd();
  const scratch = await temporaryDirectory('knowledge-brief-mainworks');
  const { clone, served } = await servedClone(checkout, scratch, (() => {
    try { return git(checkout, 'rev-parse', '--verify', '-q', 'origin/main^{commit}'); }
    catch { return git(checkout, 'rev-parse', 'HEAD'); }
  })());
  const restoreRoot = pointRepositoryRoot(clone);

  const plane = await openLivePlane(context, `kb_brief_mainworks_${Date.now()}`, {
    repository,
    gitRunner: 'default',
    principals: [
      { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
      { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
    ],
  });
  const ok = (path: string, body?: unknown, token = adminToken) => apiOk(plane.url, token, path, { body, headers: { Connection: 'close' } });
  const read = async <T>(path: string): Promise<T> => (await (await fetch(`${plane.url}/api/${path}`, { headers: { Authorization: `Bearer ${adminToken}`, Connection: 'close' } })).json()) as T;

  try {
    // Register an investigator account on the host coordinator.
    const bin = join(scratch, 'bin');
    const home = join(scratch, 'home');
    mkdirSync(bin, { recursive: true });
    mkdirSync(home, { recursive: true });
    writeFileSync(join(bin, 'claude'), standInMainworksInvestigator, { mode: 0o755 });
    symlinkSync(process.execPath, join(bin, 'node'));
    await ok('agent-registry/apply', registryApplyFixture({
      runtimes: [{ name: 'claude', description: 'Stand-in mainworks investigator', launch: { kind: 'claude', args: [], environment: { PATH: bin }, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: 'CLAUDE_CONFIG_DIR={home} claude, then /login', loginFile: '.credentials.json', toolsFlag: '--allowedTools' } }],
      accounts: [{ name: 'claude-mainworks', home }],
      roles: {},
      host: HOST,
      reason: 'Register investigator account for KB briefs e2e',
    }));

    const pump = investigatorAskPump(clone, () => HOST, (path, body) => ok(path, body, coordinatorToken));
    const runPump = async () => {
      await pump();
      await until(async () => {
        const asks = (await read<{ asks: AskView[] }>('investigator-asks')).asks;
        return asks.every(ask => ask.state !== 'pending' && ask.state !== 'running');
      }, 'host pump settles brief asks', 120_000);
    };
    await runPump();

    const posts: GraphPost[] = [];
    const cacheDir = join(scratch, 'architecture');
    const runLoopPass = async () => {
      const effects: ArchitectureEffects = {
        repo: clone,
        ref: served,
        repository,
        cacheDir,
        postGraph: async body => { posts.push(structuredClone(body)); await ok('architecture/graphs', body, coordinatorToken); },
        postOverlays: async () => {},
        brief: async body => ok('architecture/brief', body, coordinatorToken),
      };
      const config = loopConfig();
      await runCycle(config, loopState(config), loopEffects({ snapshot: async () => ({ work: [], now: new Date().toISOString() }), architecture: effects }), Date.now);
    };

    // Run loop passes + host pump until src/master has a brief (capped at 15 passes).
    await runLoopPass();
    await until(() => posts.some(post => 'document' in post), 'first loop pass posts the architecture document', 240_000);
    const document = (posts.find(post => 'document' in post) as { document: ArchitectureDocument }).document;
    const masterDoc = document.components.find(c => c.name === 'src/master')!;
    expect(masterDoc).toBeTruthy();

    for (let pass = 0; pass < 15; pass++) {
      await runPump();
      const briefs = (await read<{ briefs: ComponentBrief[] }>('architecture/briefs')).briefs;
      if (briefs.some(b => b.component_id === masterDoc.id && b.fingerprint === masterDoc.fingerprint)) break;
      await runLoopPass();
    }

    // Mark origin/main served and verify knowledgeAt + GET /api/architecture.
    await servingFixture(clone)(served);
    const reply = await read<ArchitectureReply>('architecture');
    const rulings = (await read<{ rulings: Ruling[] }>('architecture/rulings')).rulings;
    const asks = (await read<{ asks: AskView[] }>('investigator-asks')).asks;
    const briefs = (await read<{ briefs: ComponentBrief[] }>('architecture/briefs')).briefs;
    const knowledge: Knowledge = knowledgeAt(document, rulings, asks, briefs);
    expect(reply.knowledge).toEqual(knowledge);

    const master = knowledge.components.find(c => c.id === masterDoc.id)!;
    expect(master.purpose).not.toBe(masterDoc.responsibility.text);
    expect(master.brief).toBeTruthy();
    expect(master.brief!.stale).toBe(false);
    expect(master.brief!.evidence.length).toBeGreaterThan(0);
    for (const ref of master.brief!.evidence) {
      const path = ref.replace(/:\d+(?:-\d+)?$/, '');
      const kind = git(clone, 'cat-file', '-t', `${served}:${path}`);
      expect(kind, `evidence path ${path} exists at ${served}`).toBe('blob');
    }

    // Real browser on Map shows src/master's briefed name, purpose, FirstFive-capped lists, and non-overlapping district labels.
    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-page]')).toBeVisible({ timeout: VERIFY_TIMEOUT_MS });
    await page.evaluate(link => { location.hash = link; }, `map/building/${encodeURIComponent(master.id)}`);
    const panel = page.locator('[data-map-panel="building"]');
    await expect(panel).toHaveAttribute('data-building', master.id, { timeout: VERIFY_TIMEOUT_MS });
    await expect(panel.locator('[data-building-name]')).toHaveText(master.name);
    await expect(panel.locator('[data-responsibility]')).toHaveText(master.purpose);
    await expect(panel.locator('[data-responsibility]')).not.toHaveText(masterDoc.responsibility.text);
    // Lists over 5 rows show 5 and expand via "Show N more".
    const respSection = panel.locator('section[aria-label="Responsibilities"]');
    await expect(respSection.locator('li')).toHaveCount(5);
    await expect(respSection.getByRole('button', { name: 'Show 1 more' })).toBeVisible();
    const evidenceSection = panel.locator('section[aria-label="Brief evidence"]');
    if (master.brief!.evidence.length > 5) {
      await expect(evidenceSection.locator('li')).toHaveCount(5);
      await expect(evidenceSection.getByRole('button', { name: `Show ${master.brief!.evidence.length - 5} more` })).toBeVisible();
    }
    const firstEvidence = panel.locator('[data-brief-evidence-ref]').first();
    await expect(firstEvidence).toBeVisible();
    await firstEvidence.click();
    const firstEvidencePath = master.brief!.evidence[0]!.replace(/:\d+(?:-\d+)?$/, '');
    const sourcePre = panel.locator(`[data-source-text="${firstEvidencePath}"]`);
    await expect(sourcePre).toContainText(`${firstEvidencePath} at ${master.brief!.revision.slice(0, 12)}`, { timeout: 15_000 });
    await expect(sourcePre).toHaveAttribute('data-source-revision', master.brief!.revision);
    await noLabelOverlap(page, 'src district at 1280');
    await shot('src-master-brief-1280');
    await noSideScroll(page, 'src/master brief panel at 1280');

    await page.setViewportSize({ width: 390, height: 844 });
    await noSideScroll(page, 'src/master brief panel at 390');
    await noLabelOverlap(page, 'src district at 390');
    await shot('src-master-brief-390');
  } finally {
    await plane.close();
    restoreRoot();
  }
});
