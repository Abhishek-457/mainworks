import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { BrowserContext } from '@playwright/test';
import { architectureWorld } from '../browser-tests/architecture-world.js';
import { extractArchitecture } from '../src/architecture/extract.js';
import { adminToken, git } from './helpers/pipeline-world.js';

// GY-5396: e2e:ui-architecture was cancelled mid-run (after 5 of 6 tests) on worker-west-compute
// because browser-tests/ui-architecture.spec.ts took >6 min even on an idle host:
// 1. All 6 independent tests ran serially (test.describe.configure({ mode: 'serial' })).
// 2. At 390x844, clicking <g data-building="..."> hit the geometric midpoint shifted onto its
//    pointer-events:none <foreignObject class="map-figure-box">, stalling 120 s until the lease expired.
// 3. architectureWorld(..., real, 1000) spawned 2000 synchronous git processes and sent 1000 HTTP POSTs
//    of the ~730 KB graph (~730 MB over HTTP + Zod) to seed 1000 historical commits.
test('unit:e2e-ui-architecture-pinned — 1000-merge world seeds quickly with full documents and ui-architecture avoids serial/390px-stall bottlenecks', async () => {
  const spec = readFileSync(new URL('../browser-tests/ui-architecture.spec.ts', import.meta.url), 'utf8');
  assert.doesNotMatch(spec, /test\.describe\.configure\(\{\s*mode:\s*['"]serial['"]\s*\}\)/, 'ui-architecture tests are independent and must not force serial execution');
  assert.doesNotMatch(
    spec,
    /locator\(`\[data-map-canvas\] \[data-building="\$\{packing\.id\}"\]`\)\.click\(\)/,
    'clicking <g data-building> at 390 px stalls 120 s on the pointer-events:none figure box; click .map-roof instead',
  );
  const worldHelper = readFileSync(new URL('../browser-tests/architecture-world.ts', import.meta.url), 'utf8');
  assert.match(worldHelper, /fast-import/, 'history commits must be created in one git fast-import stream instead of 2000 git spawns');
  assert.match(worldHelper, /unnest\(\$2::text\[\]\)/, 'history graphs must be bulk-inserted instead of 1000 HTTP POSTs');

  const head = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const real = await extractArchitecture({ repo: process.cwd(), revision: head });
  const stubContext = {
    addInitScript: async () => {},
    route: async () => {},
    unrouteAll: async () => {},
  } as unknown as BrowserContext;

  const map = await architectureWorld(stubContext, 'e2e-ui-architecture-pinned', real, 1000);
  try {
    const commits = git(map.world.checkout, 'rev-list', '--count', 'main');
    assert.ok(Number(commits) >= 1002, `expected >= 1002 commits on main, got ${commits}`);
    const stored = await map.world.engine.store.pool.query<{ count: string; distinct_revs: string; with_doc: string }>(
      `SELECT count(*)::text AS count,
              count(DISTINCT revision)::text AS distinct_revs,
              count(*) FILTER (WHERE document IS NOT NULL AND same_as IS NULL AND pg_column_size(document) > 10000)::text AS with_doc
       FROM architecture_graphs
       WHERE repository = $1`,
      [map.world.config.repository],
    );
    assert.equal(Number(stored.rows[0]!.count), 1001, '1000 past merges plus main');
    assert.equal(Number(stored.rows[0]!.distinct_revs), 1001);
    assert.equal(Number(stored.rows[0]!.with_doc), 1001, 'every stored row keeps its full document for GY-5166');

    const readStarted = Date.now();
    const answer = await fetch(`${map.world.url}/api/architecture`, { headers: { Authorization: `Bearer ${adminToken}` } });
    assert.equal(answer.status, 200);
    const body = await answer.json() as { shown: string | null; knowledge: { components: unknown[] } | null };
    assert.equal(body.shown, git(map.world.checkout, 'rev-parse', 'main'));
    assert.ok((body.knowledge?.components.length ?? 0) >= 30);
    assert.ok(Date.now() - readStarted < 10_000, 'GET /api/architecture answers within 10 s with 1001 stored graphs');
  } finally {
    await map.close();
  }
});
