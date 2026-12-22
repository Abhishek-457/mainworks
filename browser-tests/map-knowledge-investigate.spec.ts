import { test, expect } from '@playwright/test';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { gitRepo } from '../tests/helpers/git-repo';
import { pointRepositoryRoot } from '../tests/helpers/repository-root';
import { servingFixture } from '../tests/helpers/architecture-serve';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { extractArchitecture } from '../src/architecture/extract';
import { HOST, queue, queueWorkspace, registerStandIn, repository, rulingsClient } from '../tests/helpers/architecture-rulings-fixture';
import { VERIFY_TIMEOUT_MS } from '../web/pages/login';
import { openLivePlane, signInWithLink } from './signed-in';

// GY-5109: the Map's Investigate control, in a real browser over a real control plane. The page no
// longer receives a view from the investigate call: it files the ask and reads the knowledge base
// again. Investigate on an inferred link turns it to "Investigating…", the host pump's CONFIRMED
// verdict turns the link confirmed with an Ask button, and Ask opens the investigator's summary.

const tokens = { operator: 'operator-' + 'a'.repeat(32), viewer: 'viewer-' + 'v'.repeat(32), coordinator: 'coord-' + 'c'.repeat(32) };
const shots = 'test-results/screenshots/map-knowledge-investigate';

test('e2e:map-knowledge-investigate — Investigate files the ask and the Map shows it on the link; a CONFIRMED verdict shows the link confirmed and Ask opens the summary', async ({ page, context }) => {
  test.setTimeout(240_000);
  await page.setViewportSize({ width: 1280, height: 800 });
  mkdirSync(shots, { recursive: true });

  // A workspace whose api inserts into the outbox table its worker polls: one link static extraction can only infer.
  const repo = await gitRepo({ label: 'map-knowledge-investigate', files: queueWorkspace('revision one\n') });
  const extracted = await extractArchitecture({ repo: repo.root, revision: repo.head });
  const api = extracted.components.find(component => component.name === 'api')!, worker = extracted.components.find(component => component.name === 'worker')!;
  const outbox = queue(extracted, 'outbox')!;
  expect(outbox.confidence).toBe('inferred');
  const restoreRoot = pointRepositoryRoot(repo.root);
  const plane = await openLivePlane(context, `map_knowledge_investigate_${Date.now()}`, { repository, gitRunner: 'default', principals: [
    { id: 'operator', role: 'admin', sessionKind: 'human', token: tokens.operator },
    { id: 'viewer', role: 'reader', sessionKind: 'human', token: tokens.viewer },
    { id: 'host-loop', role: 'coordinator', token: tokens.coordinator },
  ] });
  const client = rulingsClient(plane.url, tokens);
  try {
    const bin = await temporaryDirectory('map-knowledge-investigate-bin'), home = await temporaryDirectory('map-knowledge-investigate-home');
    await registerStandIn(client.ok, bin, home, join(home, 'record.jsonl'));
    await client.ok('architecture/graphs', { repository, revision: repo.head, document: extracted }, tokens.coordinator);
    await servingFixture(repo.root)(repo.head);
    const { investigatorAskPump } = await import('../src/daemon/investigator-ask.js');
    const pump = investigatorAskPump(repo.root, () => HOST, (path, body) => client.ok(path, body, tokens.coordinator));

    await signInWithLink(page, plane.url, 'map', tokens.operator);
    await expect(page.locator('[data-map-header]')).toContainText('Live revision', { timeout: VERIFY_TIMEOUT_MS });
    await expect(page.locator('[data-map-rev-shown]')).toHaveText(repo.head.slice(0, 12), { timeout: VERIFY_TIMEOUT_MS });
    await page.evaluate(link => { location.hash = link; }, `map/building/${encodeURIComponent(api.id)}`);
    const panel = page.locator('[data-map-panel="building"]');
    await expect(panel).toHaveAttribute('data-building', api.id);
    const link = panel.locator(`[data-edge="${api.id}->${worker.id}"]`);
    await expect(link).toHaveAttribute('data-confidence', 'inferred');
    const investigate = link.getByRole('button', { name: 'Investigate' });
    await expect(investigate).toBeVisible();

    // Investigate files one ask; the Map reads the knowledge base again and shows the open ask on the link.
    await investigate.click();
    await expect(link.locator('[data-ask-state]')).toHaveText('Investigating…', { timeout: 15_000 });
    await expect(link.getByRole('button', { name: 'Investigate' })).toHaveCount(0);
    const [ask] = await client.asks();
    expect(ask.state).toBe('pending');
    expect(ask.by).toBe('operator');
    expect(ask.question).toMatch(/api links to worker through the outbox table as event/);
    await expect(link.locator('[data-evidence]')).toHaveText(`${outbox.evidence[0]!.path}:${outbox.evidence[0]!.line}`);
    await page.screenshot({ path: `${shots}/investigating-1280.png`, fullPage: true });

    // The host pump answers CONFIRMED: within one poll the link is confirmed and offers the ask.
    const settled = await client.runAsks(() => pump());
    expect(settled.find(entry => entry.id === ask.id)?.ruling).toBe('confirmed');
    await expect(link).toHaveAttribute('data-confidence', 'confirmed', { timeout: 15_000 });
    const askButton = link.getByRole('button', { name: 'Ask', exact: true });
    await expect(askButton).toHaveAttribute('data-ask-link', ask.id);
    await expect(link.locator('[data-ask-state]')).toHaveCount(0);

    // Ask opens the investigator's summary; Ask again closes it.
    await askButton.click();
    const detail = panel.locator(`[data-ask-detail="${ask.id}"]`);
    await expect(detail).toBeVisible();
    await expect(detail).toContainText('CONFIRMED: the api inserts and the worker polls the same table.');
    await page.screenshot({ path: `${shots}/confirmed-1280.png`, fullPage: true });
    await askButton.click();
    await expect(detail).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  } finally {
    await plane.close();
    restoreRoot();
  }
});
