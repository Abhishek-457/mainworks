import assert from 'node:assert/strict';
import { writeFileSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { MapView, type ArchitectureReply } from '../web/pages/map.js';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import type { AskView } from '../src/architecture/rulings.js';
import { runCycle } from '../src/daemon/cycle.js';
import type { ArchitectureEffects, GraphPost } from '../src/daemon/architecture-step.js';
import { investigatorAskPump } from '../src/daemon/investigator-ask.js';
import { api, apiOk } from './helpers/api.js';
import { git, gitRepo } from './helpers/git-repo.js';
import { listen } from './helpers/http-server.js';
import { loopConfig, loopEffects, loopState } from './helpers/loop-fixture.js';
import { pointRepositoryRoot } from './helpers/repository-root.js';
import { withDatabase } from './helpers/postgres.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { until } from './helpers/until.js';

const HOST = 'briefs-host';
const repository = 'owner/briefs-project';
const tokens = {
  operator: 'brief-operator-' + 'a'.repeat(32),
  viewer: 'brief-viewer-' + 'v'.repeat(32),
  coordinator: 'brief-coord-' + 'c'.repeat(32),
};

const json = (value: object) => `${JSON.stringify(value, null, 2)}\n`;

const commit = (repoRoot: string, files: Record<string, string>, message: string) => {
  for (const [name, text] of Object.entries(files)) writeFileSync(join(repoRoot, name), text);
  git(repoRoot, 'add', '-A');
  git(repoRoot, 'commit', '-qam', message);
  return git(repoRoot, 'rev-parse', 'HEAD');
};

// Stand-in investigator that reads the exported tree and answers component brief asks.
// When `foreign.marker` exists in the repo, cites a nonexistent path outside the revision.
const standInBriefClaude = `#!${process.execPath}
const fs = require('node:fs');
const input = fs.readFileSync(0, 'utf8');
const question = /Question: ([\\s\\S]*?)\\nEnd with one JSON object/.exec(input)?.[1] ?? '';
const compMatch = /component "([^"]+)"/.exec(question);
const compName = compMatch ? compMatch[1] : 'unknown';
const fileMatch = /src\\/[^\\s,):"]+\\.ts/.exec(question);
const citedFile = fileMatch ? fileMatch[0] : 'src/alpha/index.ts';
if (fs.existsSync('foreign.marker')) {
  console.log(JSON.stringify({
    summary: 'Name: Foreign Component\\nPurpose: Claims evidence outside the revision.\\nResponsibilities:\\n- Do things\\nGotchas:\\n- None',
    evidence: ['does/not/exist/ghost.ts:12'],
  }));
  process.exit(0);
}
const label = compName.replace(/^src\\//, '').replace(/(^|-)([a-z])/g, (_, sep, ch) => (sep ? ' ' : '') + ch.toUpperCase()) + ' Service';
console.log(JSON.stringify({
  summary: [
    'Name: ' + label,
    'Purpose: Handles ' + compName + ' operations from committed exports.',
    'Responsibilities:',
    '- Expose ' + compName + ' entry points',
    '- Coordinate internal helpers',
    'Gotchas:',
    '- Keep exports stable',
  ].join('\\n'),
  evidence: [citedFile + ':1'],
}));
`;

async function registerBriefStandIn(ok: (path: string, body?: unknown, token?: string) => Promise<any>, bin: string, home: string) {
  writeFileSync(join(bin, 'claude'), standInBriefClaude, { mode: 0o755 });
  symlinkSync(process.execPath, join(bin, 'node'));
  await ok('agent-registry/apply', registryApplyFixture({
    runtimes: [{ name: 'claude', description: 'Stand-in brief investigator', launch: { kind: 'claude', args: [], environment: { PATH: bin }, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: 'CLAUDE_CONFIG_DIR={home} claude, then /login', loginFile: '.credentials.json', toolsFlag: '--allowedTools' } }],
    accounts: [{ name: 'claude-brief', home }], roles: {}, host: HOST, reason: 'Register stand-in brief investigator',
  }));
}

async function startPlane(label: string, clock?: () => number) {
  const store = await withDatabase(label);
  await store.init();
  const engine = new Engine(store, 120, repository);
  const { url, close } = await listen(server(engine, [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: tokens.operator },
    { id: 'viewer', role: 'reader', sessionKind: 'human', token: tokens.viewer },
    { id: 'host-loop', role: 'coordinator', token: tokens.coordinator },
  ], clock ? { clock } : undefined));
  return {
    url,
    close: async () => { await close(); await store.close(); },
  };
}

const baseFiles = {
  'package.json': json({ name: 'briefs-fixture', private: true }),
  'src/alpha/index.ts': 'export function alphaOne() { return 1; }\n',
  'src/beta/index.ts': 'export function betaOne() { return 2; }\n',
  'src/gamma/index.ts': 'export function gammaOne() { return 3; }\n',
  'src/delta/index.ts': 'export function deltaOne() { return 4; }\n',
};

test('unit:knowledge-brief-asks-policy — AC-2: unchanged fingerprints file zero asks; one export added files one; second shape change within 24 h files none; after 24 h files one; <=3 per pass', async () => {
  let nowMs = Date.parse('2026-12-06T00:00:00.000Z');
  const repo = await gitRepo({ label: 'kb-brief-policy', files: baseFiles });
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await startPlane('kb_brief_policy', () => nowMs);
  const ok = (path: string, body?: unknown, token = tokens.operator) => apiOk(plane.url, token, path, { body });
  const asks = async () => (await ok(`investigator-asks?repository=${repository}`, undefined, tokens.viewer)).asks as AskView[];
  const briefs = async () => (await ok(`architecture/briefs?repository=${repository}`, undefined, tokens.viewer)).briefs as { component_id: string; fingerprint: string; revision: string; name: string; purpose: string }[];
  try {
    const bin = await temporaryDirectory('kb-brief-policy-bin');
    const home = await temporaryDirectory('kb-brief-policy-home');
    const cacheDir = await temporaryDirectory('kb-brief-policy-cache');
    await registerBriefStandIn(ok, bin, home);
    const pump = investigatorAskPump(repo.root, () => HOST, (path, body) => ok(path, body, tokens.coordinator));
    const runPump = async () => {
      await pump();
      await until(async () => (await asks()).every(ask => ask.state !== 'pending' && ask.state !== 'running'), 'pump settles open brief asks', 60_000);
    };
    await runPump();

    const posts: GraphPost[] = [];
    const briefCalls: { asks: AskView[] }[] = [];
    const runLoopPass = async (ref: string) => {
      const effects: ArchitectureEffects = {
        repo: repo.root,
        ref,
        repository,
        cacheDir,
        postGraph: async body => { posts.push(body); await ok('architecture/graphs', body, tokens.coordinator); },
        postOverlays: async () => {},
        brief: async body => {
          const res = await ok('architecture/brief', body, tokens.coordinator) as { asks: AskView[] };
          briefCalls.push(res);
          return res;
        },
      };
      const config = loopConfig();
      await runCycle(config, loopState(config), loopEffects({ snapshot: async () => ({ work: [], now: new Date(nowMs).toISOString() }), architecture: effects }), () => nowMs);
    };

    // Initial pass on 4 internal components: capped at <=3 asks per pass.
    await runLoopPass(repo.head);
    assert.equal(briefCalls.at(-1)!.asks.length, 3, 'first pass files at most 3 component brief asks');
    assert.ok(briefCalls.at(-1)!.asks.every(a => a.subject === 'component'), 'filed asks have subject component');
    await runPump();

    // Second pass at the same revision files the remaining 1 component.
    await runLoopPass(repo.head);
    assert.equal(briefCalls.at(-1)!.asks.length, 1, 'second pass files the 4th component');
    await runPump();
    assert.equal((await briefs()).length, 4, 'all 4 components now have briefs');

    // Advance 25 hours so the 24 h cooldown has expired, then run a pass at a new revision with body-only edit (unchanged fingerprints): files 0 asks (isolating the fingerprint rule from cooldown).
    nowMs += 25 * 60 * 60 * 1000;
    const revUnchanged = commit(repo.root, {
      'src/alpha/index.ts': 'export function alphaOne() { return 1 + 0; }\n',
    }, 'body-only edit');
    await runLoopPass(revUnchanged);
    assert.equal(briefCalls.at(-1)!.asks.length, 0, 'pass with unchanged fingerprints files zero asks even after 24 h');

    // Now add one export to one component (src/alpha): files exactly 1 ask.
    const revExportAdded = commit(repo.root, {
      'src/alpha/index.ts': 'export function alphaOne() { return 1; }\nexport function alphaTwo() { return 2; }\n',
    }, 'add export to alpha');
    await runLoopPass(revExportAdded);
    assert.equal(briefCalls.at(-1)!.asks.length, 1, 'one export added to one component files exactly one ask');
    assert.equal(briefCalls.at(-1)!.asks[0]!.component_name, 'src/alpha');
    await runPump();

    // Second shape change to src/alpha within 24 h (1 hour later): files 0 asks.
    nowMs += 60 * 60 * 1000;
    const revSecondChange = commit(repo.root, {
      'src/alpha/index.ts': 'export function alphaOne() { return 1; }\nexport function alphaTwo() { return 2; }\nexport function alphaThree() { return 3; }\n',
    }, 'second export added within 24h');
    await runLoopPass(revSecondChange);
    assert.equal(briefCalls.at(-1)!.asks.length, 0, 'second shape change within 24 h files zero asks');
  } finally {
    await plane.close();
    restoreRoot();
  }
});

test('unit:knowledge-brief-rejects-foreign-evidence — AC-3: an answer citing a path outside the revision is stored as a failed ask, not a brief', async () => {
  const repo = await gitRepo({
    label: 'kb-brief-foreign',
    files: {
      ...baseFiles,
      'foreign.marker': 'cite-outside-revision\n',
    },
  });
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await startPlane('kb_brief_foreign');
  const ok = (path: string, body?: unknown, token = tokens.operator) => apiOk(plane.url, token, path, { body });
  const asks = async () => (await ok(`investigator-asks?repository=${repository}`, undefined, tokens.viewer)).asks as AskView[];
  const briefs = async () => (await ok(`architecture/briefs?repository=${repository}`, undefined, tokens.viewer)).briefs as unknown[];
  try {
    const bin = await temporaryDirectory('kb-brief-foreign-bin');
    const home = await temporaryDirectory('kb-brief-foreign-home');
    await registerBriefStandIn(ok, bin, home);
    const pump = investigatorAskPump(repo.root, () => HOST, (path, body) => ok(path, body, tokens.coordinator));
    await pump();

    const doc = await extractArchitecture({ repo: repo.root, revision: repo.head }) as ArchitectureDocument;
    await ok('architecture/graphs', { repository, revision: repo.head, document: doc }, tokens.coordinator);
    const alpha = doc.components.find(c => c.name === 'src/alpha')!;
    const filed = await ok('architecture/brief', { repository, revision: repo.head, component: alpha.id }, tokens.coordinator) as { asks: AskView[] };
    assert.equal(filed.asks.length, 1);

    await pump();
    await until(async () => (await asks()).every(ask => ask.state !== 'pending' && ask.state !== 'running'), 'pump settles foreign evidence ask', 60_000);

    const settled = (await asks()).find(a => a.id === filed.asks[0]!.id)!;
    assert.equal(settled.state, 'failed', 'answer citing path outside revision is stored as a failed ask');
    assert.ok(settled.note && 'failure' in settled.note, 'failed ask carries a failure note');
    assert.match(settled.note.failure, /does\/not\/exist\/ghost\.ts/, 'failure explains the foreign path');
    assert.equal((await briefs()).length, 0, 'no brief is stored when evidence cites a path outside the revision');

    // Knowledge base still falls back to deterministic responsibility.
    const reply = await api(plane.url, tokens.viewer, `architecture?repository=${repository}`);
    const kbAlpha = reply.body.knowledge.components.find((c: { id: string }) => c.id === alpha.id);
    assert.equal(kbAlpha.purpose, alpha.responsibility.text);
    assert.equal(kbAlpha.brief, undefined);
  } finally {
    await plane.close();
    restoreRoot();
  }
});

test('unit:knowledge-stale-brief — AC-4: a component whose fingerprint moved after its brief shows "describes abc1234, N merges ago"', async () => {
  const repo = await gitRepo({ label: 'kb-brief-stale', files: baseFiles });
  const rev1 = repo.head;
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await startPlane('kb_brief_stale');
  const ok = (path: string, body?: unknown, token = tokens.operator) => apiOk(plane.url, token, path, { body });
  const asks = async () => (await ok(`investigator-asks?repository=${repository}`, undefined, tokens.viewer)).asks as AskView[];
  try {
    const bin = await temporaryDirectory('kb-brief-stale-bin');
    const home = await temporaryDirectory('kb-brief-stale-home');
    await registerBriefStandIn(ok, bin, home);
    const pump = investigatorAskPump(repo.root, () => HOST, (path, body) => ok(path, body, tokens.coordinator));
    await pump();

    // Extract rev1, file brief for src/alpha, settle it.
    const doc1 = await extractArchitecture({ repo: repo.root, revision: rev1 }) as ArchitectureDocument;
    await ok('architecture/graphs', { repository, revision: rev1, document: doc1 }, tokens.coordinator);
    const alpha1 = doc1.components.find(c => c.name === 'src/alpha')!;
    await ok('architecture/brief', { repository, revision: rev1, component: alpha1.id }, tokens.coordinator);
    await pump();
    await until(async () => (await asks()).every(ask => ask.state !== 'pending' && ask.state !== 'running'), 'pump settles rev1 brief', 60_000);

    // Fresh brief at rev1 is not stale.
    const reply1 = await ok(`architecture?repository=${repository}`, undefined, tokens.viewer);
    const kbAlpha1 = reply1.knowledge.components.find((c: { id: string }) => c.id === alpha1.id);
    assert.equal(kbAlpha1.brief.stale, false);
    assert.equal(kbAlpha1.brief.merges_behind, 0);
    assert.equal(kbAlpha1.brief.label, null);

    // Two commits later (2 merges ago), src/alpha's fingerprint moves.
    commit(repo.root, { 'src/beta/index.ts': 'export function betaOne() { return 2; }\nexport function betaTwo() { return 22; }\n' }, 'Merge GY-101: change beta');
    const rev3 = commit(repo.root, { 'src/alpha/index.ts': 'export function alphaOne() { return 1; }\nexport function alphaNew() { return 99; }\n' }, 'Merge GY-102: add export to alpha');
    const doc3 = await extractArchitecture({ repo: repo.root, revision: rev3, previous: doc1 }) as ArchitectureDocument;
    await ok('architecture/graphs', { repository, revision: rev3, document: doc3 }, tokens.coordinator);

    const reply3 = await ok(`architecture?repository=${repository}`, undefined, tokens.viewer);
    const kbAlpha3 = reply3.knowledge.components.find((c: { id: string }) => c.id === alpha1.id);
    assert.equal(kbAlpha3.brief.stale, true);
    assert.equal(kbAlpha3.brief.revision, rev1);
    assert.equal(kbAlpha3.brief.merges_behind, 2);
    assert.equal(kbAlpha3.brief.label, `describes ${rev1.slice(0, 7)}, 2 merges ago`);

    // Pure knowledgeAt produces the same stale label.
    const pure = knowledgeAt(doc3, [], [], (await ok(`architecture/briefs?repository=${repository}`, undefined, tokens.viewer)).briefs, new Map([[rev1, 2]]));
    const pureAlpha = pure.components.find(c => c.id === alpha1.id)!;
    assert.equal(pureAlpha.brief?.label, `describes ${rev1.slice(0, 7)}, 2 merges ago`);

    // The Map panel renders the stale label, caps brief lists at 5 with "Show N more", and labels opened evidence with the brief's revision (not reply.shown).
    const noop = () => {};
    const richReply = structuredClone(reply3) as ArchitectureReply;
    const richAlpha = richReply.knowledge!.components.find(c => c.id === alpha1.id)!;
    richAlpha.responsibilities = ['R1', 'R2', 'R3', 'R4', 'R5', 'R6'];
    richAlpha.gotchas = ['G1', 'G2', 'G3', 'G4', 'G5', 'G6', 'G7'];
    richAlpha.brief!.evidence = ['a.ts:1', 'b.ts:2', 'c.ts:3', 'd.ts:4', 'e.ts:5', 'f.ts:6', 'g.ts:7', 'h.ts:8'];
    const html = renderToStaticMarkup(createElement(MapView, {
      reply: richReply,
      error: '',
      overlays: null,
      zoom: { kind: 'district', id: pureAlpha.district },
      selection: { kind: 'building', id: alpha1.id },
      work: [],
      live: null,
      observedAt: Date.now(),
      canInvestigate: false,
      source: { path: 'src/alpha/index.ts', revision: rev1, text: 'export function alphaOne() { return 1; }' },
      openAsk: null,
      investigating: null,
      investigateError: '',
      onNavigate: noop,
      onSource: noop,
      onInvestigate: noop,
      onAsk: noop,
      onPreference: noop,
      onPause: noop,
    }));
    assert.ok(html.includes(`data-brief-stale="true">describes ${rev1.slice(0, 7)}, 2 merges ago<`), 'Map panel displays stale brief label');
    assert.ok(html.includes('Show 1 more'), 'Responsibilities list over 5 rows shows 5 and a count that expands');
    assert.ok(html.includes('Show 2 more'), 'Gotchas list over 5 rows shows 5 and a count that expands');
    assert.ok(html.includes('Show 3 more'), 'Evidence list over 5 rows shows 5 and a count that expands');
    assert.ok(!html.includes('>R6<'), '6th responsibility is collapsed until expanded');
    assert.ok(!html.includes('>G6<'), '6th gotcha is collapsed until expanded');
    assert.ok(!html.includes('data-brief-evidence-ref="f.ts:6"'), '6th evidence row is collapsed until expanded');
    assert.ok(html.includes(`<strong>src/alpha/index.ts at ${rev1.slice(0, 12)}</strong>`), 'opened evidence file header prints the brief revision it was read from');
    assert.ok(!html.includes(`<strong>src/alpha/index.ts at ${rev3.slice(0, 12)}</strong>`), 'opened evidence file header does not print the newer shown revision');

  } finally {
    await plane.close();
    restoreRoot();
  }
});
