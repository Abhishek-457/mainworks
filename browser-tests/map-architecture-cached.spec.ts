import { test, expect } from '@playwright/test';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { apiOk } from '../tests/helpers/api';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { extractArchitecture } from '../src/architecture/extract';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';
import { knowledgeOf, pointRepositoryRoot, storeRepository } from './map-world';

// e2e:map-architecture-cached — GY-5659 AC-3. A real browser keeps the Map open for 60 s over a real control plane
// with no new revision: it downloads the architecture document once, and every later read is a 304. A new revision
// served afterwards still reaches the page on the next poll.

const repository = 'fixture/python';
const coordinatorToken = `map-cached-coordinator-${'x'.repeat(32)}`;
const adminToken = 'test-human-operator';

test('e2e:map-architecture-cached — with the Map open 60 s and no new revision the browser downloads the architecture once; a new revision still shows', async ({ page, context }) => {
  test.setTimeout(180_000);
  const { repo, document } = await knowledgeOf(storeRepository(), 'map_cached');
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `map_cached_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: adminToken },
    { id: 'loop', role: 'coordinator', sessionKind: 'ai', token: coordinatorToken },
  ] });
  try {
    const serve = servingFixture(repo.root);
    await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body: { repository, revision: repo.head, document } as never });
    await serve(repo.head);

    const reads: number[] = [];
    page.on('response', response => { if (new URL(response.url()).pathname === '/api/architecture') reads.push(response.status()); });
    await signInWithLink(page, plane.url, 'map');
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(repo.head.slice(0, 12), { timeout: VERIFY_TIMEOUT_MS });
    await page.waitForTimeout(60_000);
    console.log(`map-architecture-cached: ${reads.length} reads in 60 s: ${reads.join(' ')}`);
    expect(reads.filter(status => status === 200)).toHaveLength(1);
    expect(reads.length).toBeGreaterThanOrEqual(10);
    expect(reads.slice(1).every(status => status === 304)).toBe(true);

    writeFileSync(join(repo.root, 'audit.py'), 'def audit():\n    return True\n');
    repo.git('add', '.'); repo.git('commit', '-q', '-m', 'audit');
    const next = repo.git('rev-parse', 'HEAD');
    await apiOk(plane.url, coordinatorToken, 'architecture/graphs', { body: { repository, revision: next, document: await extractArchitecture({ repo: repo.root, revision: next, previous: document }) } as never });
    await serve(next);
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(next.slice(0, 12), { timeout: 15_000 });
    expect(reads.filter(status => status === 200)).toHaveLength(2);
  } finally {
    await plane.close();
    restoreRoot();
  }
});
