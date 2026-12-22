import { test, expect } from '@playwright/test';
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { main } from '../src/cli/index';
import { gitRunnerFor } from '../src/merge-writer/local-observation';
import { referenceSlug } from '../src/model/goal-reference';
import { plannerMasterConfig } from '../tests/helpers/planner-fixture';
import { gitRepo } from '../tests/helpers/git-repo';
import { temporaryDirectory } from '../tests/helpers/temp-dirs';
import { startPlane } from './signed-in';

// GY-5769: the owner approves the Grill me page's look before GY-5756 builds it. The reference is
// one static HTML file on the real install's data: real features and item keys, a real screenshot,
// and the dashboard's own styles. The owner approved this draft in chat on 12-11, so its banner
// names the design and asks for no decision: the state is the Goals page's, which reads it from the
// ledger, where the reference stays Draft until the Lead records that approval once this merges.

const referencePath = 'docs/references/owner-stays-aligned.html';
const file = resolve(referencePath);
const source = () => readFileSync(file, 'utf8');
const shots = 'test-results/screenshots/reference-owner-stays-aligned';

const realData = {
  feature: 'Cut rework at the source',
  item: 'GY-5640',
  // GY-5640's title as the approved card shows it: its opening clause, cut to one line.
  title: 'Goal review: On the Lead page the Latest update card cuts off its newest line',
  answered: [
    ['keep', 'Checks proven by outcomes', 'GY-5662'],
    ['change', 'Fast dashboard', 'GY-5617'],
    ['remove', 'Map', 'GY-5390'],
  ],
} as const;

for (const viewport of [{ width: 1440, height: 900 }, { width: 390, height: 844 }]) {
  test(`e2e:reference-owner-stays-aligned — AC-1: the Grill me reference renders with the dashboard's styles and the real install's data at ${viewport.width} px`, async ({ page }) => {
    test.setTimeout(120_000);
    await page.setViewportSize(viewport);
    await page.goto(pathToFileURL(file).href, { waitUntil: 'load' });
    await expect(page.locator('main.main h1')).toHaveText('Grill me');
    await expect(page.getByText('3 questions about what shipped')).toBeVisible();
    // The owner approved this draft in chat on 12-11: the banner names the design; it no longer reads as a draft or asks for a decision.
    const banner = page.locator('.reference-banner');
    await expect(banner).toContainText('Reference design for the Grill me page');
    await expect(banner).not.toContainText('Draft');
    await expect(banner).not.toContainText('Approve');

    // The dashboard's own styles, not a look-alike: Night Yard's background, surface and type.
    const styles = await page.evaluate(() => {
      const body = getComputedStyle(document.body), panel = getComputedStyle(document.querySelector('main .panel')!), heading = getComputedStyle(document.querySelector('main h1')!);
      return { background: body.backgroundColor, font: body.fontFamily, panel: panel.backgroundColor, headingSize: heading.fontSize };
    });
    expect(styles.background, 'Night Yard background').toBe('rgb(7, 11, 20)');
    expect(styles.panel, 'dashboard panel surface').toBe('rgb(10, 16, 28)');
    expect(styles.font, 'dashboard font').toContain('IBM Plex Sans');
    expect(styles.headingSize, 'dashboard page title').toBe(viewport.width <= 650 ? '24px' : '28px');

    // The queued question: its feature and item, recommended answer first, and every choice.
    await expect(page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Grill me 3' })).toBeVisible();
    const question = page.locator(`[data-grill-question="${realData.item}"]`);
    await expect(question).toBeVisible();
    await expect(question.getByRole('link', { name: realData.feature, exact: true })).toBeVisible();
    await expect(question.getByRole('link', { name: realData.item, exact: true })).toBeVisible();
    await expect(question.getByRole('link', { name: realData.title, exact: true })).toBeVisible();
    await expect(question.locator('[data-reference-state="recommended"]')).toContainText('Recommended: Keep');
    for (const choice of ['Keep', 'Change', 'Remove', 'Skip']) await expect(question.getByRole('button', { name: choice, exact: true })).toBeVisible();
    await expect(question).toContainText('Skip moves to the next question');
    // A real screenshot, held in the file so it draws offline and in the framed reference.
    const shot = page.locator(`img.grill-shot[data-screenshot="${realData.item}"]`);
    await expect(shot).toHaveAttribute('src', /^data:image\/jpeg;base64,/);
    expect(await shot.evaluate(image => (image as HTMLImageElement).naturalWidth), 'the screenshot is a real picture').toBeGreaterThan(0);
    await expect(shot).toHaveAttribute('alt', /Screenshot/);

    // The three answered states, each on a real feature and item key.
    const answers = page.getByRole('region', { name: 'Your answers', exact: true });
    await expect(answers.locator('[data-grill-answer]')).toHaveCount(3);
    for (const [state, feature, key] of realData.answered) {
      await expect(answers.locator(`[data-grill-answer="${state}"]`)).toContainText(feature);
      await expect(answers.locator(`[data-grill-answer="${state}"]`)).toContainText(key);
    }
    await expect(answers.locator('[data-grill-answer="keep"]')).toContainText('Kept');
    await expect(answers.locator('[data-grill-answer="change"]')).toContainText('Change filed');
    await expect(answers.locator('[data-grill-answer="remove"]')).toContainText('Removal filed');

    // The change in the owner's words, and the empty queue with no menu count.
    const change = page.locator('[data-reference-state="change"]');
    await expect(change.getByRole('textbox', { name: 'What should change' })).toBeVisible();
    await expect(change.getByRole('button', { name: 'File the change', exact: true })).toBeVisible();
    await expect(change).toContainText('Paste a screenshot');
    await expect(change).toContainText(realData.item);
    const empty = page.locator('[data-reference-state="empty"]');
    await expect(empty.getByRole('heading', { name: 'Nothing to ask' })).toBeVisible();
    await expect(empty).toContainText('Each change that ships appears here once.');
    await expect(empty.getByRole('link', { name: 'Grill me', exact: true })).toBeVisible();
    await expect(empty.locator('[data-grill-count]')).toHaveCount(0);

    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `${viewport.width} px scrolls sideways`).toBeLessThanOrEqual(0);
    mkdirSync(shots, { recursive: true });
    await page.screenshot({ path: `${shots}/owner-stays-aligned-${viewport.width}.png`, fullPage: true });
  });
}

test('e2e:reference-owner-stays-aligned — AC-1: the Lead reference list shows the Grill me design as Draft for Owner stays aligned', async () => {
  test.setTimeout(120_000);
  const repository = await gitRepo({ label: 'reference-owner-stays-aligned-repository', files: { [referencePath]: source() }, origin: true });
  const plane = await startPlane(`reference_owner_stays_aligned_${Date.now()}`, {
    repository: 'cryptob1/mainworks',
    gitRunner: gitRunnerFor(repository.root),
    principals: [
      { id: 'master', role: 'coordinator', sessionKind: 'ai', token: 'reference-master-token-0000000000000000' },
      { id: 'operator', role: 'admin', sessionKind: 'human', token: 'test-human-operator' },
    ],
  });
  try {
    // The Lead's own CLI, through a real master session, names the file and its state.
    const scratch = await temporaryDirectory('reference-owner-stays-aligned-cli');
    const cliRoot = join(scratch, 'repo');
    mkdirSync(join(cliRoot, '.mainworks'), { recursive: true });
    await gitRepo({ root: cliRoot });
    const credentialFile = join(scratch, 'coordinator.token');
    writeFileSync(credentialFile, 'reference-master-token-0000000000000000');
    chmodSync(credentialFile, 0o600);
    writeFileSync(join(cliRoot, '.mainworks', 'master.json'), JSON.stringify(plannerMasterConfig(cliRoot, {
      url: plane.url,
      repository: 'cryptob1/mainworks',
      credentialFile,
      cliPath: resolve('bin/mainworks.mjs'),
    }), null, 2));
    chmodSync(join(cliRoot, '.mainworks', 'master.json'), 0o600);

    // No decision is recorded against this file yet: the Lead records the owner's chat approval once GY-5769 merges.
    const listed = JSON.parse(await runCliIn(cliRoot, ['lead', 'reference', 'list'])) as { references: { goal: string; path: string; state: string; history: unknown[] }[] };
    expect(listed.references, 'one reference file on main').toHaveLength(1);
    expect(listed.references[0]).toMatchObject({ path: referencePath, state: 'draft', history: [] });
    expect(listed.references[0]!.goal, 'the file names Owner stays aligned').toBe(referenceSlug('Owner stays aligned'));
  } finally {
    await plane.close();
  }
});

async function runCliIn(root: string, argv: string[]) {
  const previous = process.cwd(), lines: string[] = [], log = console.log;
  process.chdir(root);
  console.log = (...values: unknown[]) => { lines.push(values.join(' ')); };
  try { await main(argv); } finally { console.log = log; process.chdir(previous); }
  return lines.join('\n');
}
