import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { boardApi } from '../browser-tests/ui-board.js';
import { extractArchitecture, type ArchitectureDocument } from '../src/architecture/extract.js';
import { knowledgeAt } from '../src/architecture/knowledge.js';
import type { Overlays } from '../src/architecture/overlays.js';
import { MapView, type ArchitectureReply } from '../web/pages/map.js';
import { gitRepo } from './helpers/git-repo.js';

const noop = () => {};

const renderMap = (reply: ArchitectureReply | null, overlays: Overlays | null, selection: { kind: 'building'; id: string } | null = null) =>
  renderToStaticMarkup(createElement(MapView, {
    reply,
    error: '',
    overlays,
    zoom: { kind: 'campus' },
    selection,
    work: [],
    live: null,
    observedAt: Date.parse('2026-01-01T00:00:00Z'),
    canInvestigate: false,
    source: null,
    openAsk: null,
    investigating: null,
    investigateError: '',
    onNavigate: noop,
    onSource: noop,
    onInvestigate: noop,
    onAsk: noop,
  }));

// GY-5316: e2e:ux-layout failed on eb5b18730118 because boardApi/fixtureApi fell through to `[]` for
// /api/architecture and /api/architecture/overlays, and MapView dereferenced overlays.figures /
// overlays.changed / overlays.lobby without guarding missing arrays, crashing the React tree and
// leaving <main> without an <h1> on #map for reader and admin at both 390 and 1280 px.
test('unit:e2e-ux-layout-pinned — boardApi returns valid architecture/overlays shapes and MapView survives malformed overlays', async () => {
  for (const role of ['reader', 'admin']) {
    const architecture = boardApi('architecture', role) as Record<string, unknown>;
    assert.equal(Array.isArray(architecture), false, `boardApi('architecture', '${role}') must return an ArchitectureReply object, not []`);
    assert.equal(typeof architecture.repository, 'string');
    assert.equal(architecture.knowledge, null);

    const overlays = boardApi('architecture/overlays', role) as Record<string, unknown>;
    assert.equal(Array.isArray(overlays), false, `boardApi('architecture/overlays', '${role}') must return an Overlays object, not []`);
    assert.ok(Array.isArray(overlays.figures));
    assert.ok(Array.isArray(overlays.lobby));
    assert.ok(Array.isArray(overlays.buildings));
    assert.ok(Array.isArray(overlays.changed));

    const html = renderMap(architecture as unknown as ArchitectureReply, overlays as unknown as Overlays);
    assert.match(html, /<h1>Map<\/h1>/);
  }

  const repo = await gitRepo({
    label: 'ux-layout-pinned',
    files: { 'web/pages/map.ts': 'export const map = 1;\n' },
  });
  const doc = await extractArchitecture({ repo: repo.root, revision: repo.head }) as ArchitectureDocument;
  const knowledge = knowledgeAt(doc, [], []);
  const building = knowledge.components.find(component => component.kind !== 'external')!;
  assert.ok(building, 'extracted repo has an internal building');

  const populatedReply: ArchitectureReply = {
    repository: 'fixture/shop',
    served: knowledge.revision,
    shown: knowledge.revision,
    pending: null,
    rolledBackFrom: null,
    main: knowledge.revision,
    knowledge,
  };

  // Even if a non-Overlays payload (like the old `[]` fallback or a partial object) reaches MapView,
  // rendering the campus or a selected building must still produce <h1>Map</h1> instead of throwing.
  for (const badOverlays of [
    [] as unknown as Overlays,
    { figures: [], lobby: [] } as unknown as Overlays,
    { revision: 'rev' } as unknown as Overlays,
  ]) {
    const campusHtml = renderMap(populatedReply, badOverlays, null);
    assert.match(campusHtml, /<h1>Map<\/h1>/);
    const buildingHtml = renderMap(populatedReply, badOverlays, { kind: 'building', id: building.id });
    assert.match(buildingHtml, /<h1>Map<\/h1>/);
  }
});
