// Concern: GY-5107 — the approved reference design a product review judges a change against. When
// the item's goal has a reference the owner approved (docs/references/<goal>.html), the launcher
// renders it at each captured width, compares it cell by cell with the change's whole-page
// screenshots, and hands the reviewer the picture beside the candidate's. A change that is clearly
// not the reference at every width is refused without a session, the differences named.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { ChildRun } from './child-runner.js';
import type { GoalReference } from './model/goal-reference.js';
import type { MasterConfig } from './master/profiles.js';
import { readCredentialFile } from './private-file.js';
import { cellDifference, decodePng, type CellDifference } from './reference-diff.js';
import { pageShotName, type PageShots } from './review-page-shots.js';

/** The capture tool, beside this code: scripts/reference-shot.mjs. */
export const referenceShotTool = fileURLToPath(new URL('../scripts/reference-shot.mjs', import.meta.url));
/**
 * The share of the reference a page may differ in and still look like it. Beyond this at every
 * width a change is clearly not the reference; nearer than it at any width, the reviewer judges.
 */
export const referenceDifferenceLimit = 0.5;
/** The most one screenshot a verdict uploads may hold (the route's own limit, server/review-verdict.ts). */
const screenshotBytesMax = 2 * 1024 * 1024;

/** What a product review has of its goal's approved reference. */
export interface ReferenceCheck {
  reference: GoalReference;
  /** Where the reference's screenshots are, one `reference-<width>.png` per width. */
  directory: string;
  shots: string[];
  /** Per width, each captured page's difference from the reference and the closest of them; a width where no page loaded is left out (GY-5244), as is one where no page was captured. */
  widths: { width: number; pages: { page: string; difference: CellDifference }[]; closest: { page: string; difference: CellDifference } }[];
  /** False when every width's closest page is clearly not the reference. */
  alike: boolean;
}

/** The goal's reference while its file is the one the owner approved: none while it is a draft or has changes requested. */
export async function approvedReference(config: Pick<MasterConfig, 'url' | 'credentialFile'>, goal: string): Promise<GoalReference | null> {
  const response = await fetch(`${config.url}/api/goal-references?goal=${encodeURIComponent(goal)}`, { headers: { Authorization: `Bearer ${await readCredentialFile(config.credentialFile)}` }, signal: AbortSignal.timeout(30_000) });
  if (!response.ok) throw new Error(`the control plane answered ${response.status} for the reference of the goal "${goal}"`);
  return ((await response.json()) as { references: GoalReference[] }).references.find(reference => reference.state === 'approved') ?? null;
}

/**
 * Render `html` — the reference as it stands in the tree being reviewed — at each width, full
 * page, into `out`. The tool runs in this code's own tree, so its browser comes from there.
 */
export async function referenceShotsFor(input: { run: ChildRun; cwd: string; html: string; out: string; widths: readonly number[] }): Promise<{ directory: string; shots: string[] }> {
  await mkdir(input.out, { recursive: true });
  await writeFile(join(input.out, 'reference.html'), input.html);
  const stdout = String(await input.run(process.execPath, [referenceShotTool, '--file', join(input.out, 'reference.html'), '--out', input.out, '--widths', input.widths.join(',')], { cwd: input.cwd, timeoutMs: 5 * 60_000 }));
  const last = stdout.trim().split('\n').at(-1) ?? '';
  const report = z.object({ shots: z.array(z.string()) }).safeParse((() => { try { return JSON.parse(last); } catch { return null; } })());
  const shots = input.widths.map(width => `reference-${width}.png`);
  if (!report.success || shots.some(name => !report.data.shots.includes(name))) throw new Error(`the reference design was not captured at every width: ${last || 'no report'}`);
  return { directory: input.out, shots };
}

/** Each captured page's difference from the reference at each width, with the closest page. GY-5244: a page that did not load is no comparison, so a width where none loaded is left out. */
export async function compareReference(shots: { directory: string }, pages: PageShots): Promise<ReferenceCheck['widths']> {
  const compared = await Promise.all(pages.widths.map(async width => {
    const reference = decodePng(await readFile(join(shots.directory, `reference-${width}.png`)));
    const loaded = [];
    for (const page of pages.pages) {
      if (pages.notLoaded.some(line => line.startsWith(`after-${page} at ${width} px `))) continue;
      loaded.push({ page, difference: cellDifference(reference, decodePng(await readFile(join(pages.directory, pageShotName('after', page, width))))) });
    }
    return { width, pages: loaded };
  }));
  return compared.filter(width => width.pages.length).map(width => ({ ...width, closest: width.pages.reduce((best, entry) => entry.difference.share < best.difference.share ? entry : best) }));
}

/**
 * The goal's approved reference as it stands in tree `sha`: null when the goal has none, or when
 * its file there is not the content the owner approved (it changed since). A control plane that
 * cannot answer throws, as the launch's own registration does.
 */
export async function approvedReferenceAt(input: { config: Pick<MasterConfig, 'url' | 'credentialFile'>; goal: string; run: ChildRun; cwd: string; sha: string }): Promise<{ reference: GoalReference; html: string } | null> {
  const reference = await approvedReference(input.config, input.goal);
  if (!reference) return null;
  const html = String(await input.run('git', ['-C', input.cwd, 'show', `${input.sha}:${reference.path}`]));
  return createHash('sha256').update(html).digest('hex') === reference.sha ? { reference, html } : null;
}

/** The goal's approved reference for the tree `sha`, rendered at each captured width and compared with the change's whole-page screenshots. */
export async function referenceCheckFor(input: { config: Pick<MasterConfig, 'url' | 'credentialFile'>; goal: string; run: ChildRun; cwd: string; sha: string; out: string; pages: PageShots }): Promise<ReferenceCheck | null> {
  const approved = await approvedReferenceAt(input);
  if (!approved) return null;
  const { directory, shots } = await referenceShotsFor({ run: input.run, cwd: input.cwd, html: approved.html, out: input.out, widths: input.pages.widths });
  const widths = await compareReference({ directory }, input.pages);
  // GY-5244: with no page loaded there is nothing to compare, so the review has no reference verdict, as a goal without an approved reference.
  if (!widths.length) return null;
  return { reference: approved.reference, directory, shots, widths, alike: widths.some(width => width.closest.difference.share <= referenceDifferenceLimit) };
}

const percent = (share: number) => `${Math.round(share * 100)}%`;
const differing = (page: { page: string; difference: CellDifference }) => `the closest page, ${page.page}, differs in ${percent(page.difference.share)} of the reference${page.difference.bands.length ? ` (most of ${page.difference.bands.join(', ')} of its height)` : ''}`;

/** The measured comparison, worded for a verdict: what was approved and how far the change is from it. */
export function referenceFindings(check: ReferenceCheck): string {
  const latest = check.reference.history.at(-1)!;
  return `Reference check: the owner approved ${check.reference.path} for the goal "${check.reference.goal}" (${latest.at.slice(0, 10)}, by ${latest.by}); its screenshots are ${check.shots.join(', ')}. Measured against this change's whole-page screenshots: ${check.widths.map(width => `at ${width.width} px ${differing(width.closest)}`).join('; ')}.`;
}

/** The refusal of a change that is clearly not the reference, the differences named. */
export const referenceRefusal = (check: ReferenceCheck) => `This change does not look like the approved reference design for its goal. ${referenceFindings(check)} Make the page look like the reference, or ask the owner to request changes to the reference on the goal's page.`;

/** The request's reference section: the picture beside the candidate's, and what the verdict must say of it. */
export function referenceSection(check: ReferenceCheck): string {
  const latest = check.reference.history.at(-1)!;
  return `This item's goal has an approved reference design, ${check.reference.path}, which the owner approved on ${latest.at.slice(0, 10)}${latest.note ? ` (note: "${latest.note}")` : ''}. Its screenshots, full page at ${check.shots.map(shot => `${shot.replace(/\D/g, '')} px`).join(' and ')} (visible text beside each as .txt): ${check.shots.map(shot => join(check.directory, shot)).join(', ')}. `
    + `Compare each with the after screenshots above of the same width; measured, ${check.widths.map(width => `at ${width.width} px ${differing(width.closest)}`).join('; ')}. `
    + 'State in the verdict body how the change differs from the reference, even when approving. A candidate that meets every criterion but does not look like the reference is refused (REQUEST_CHANGES or REJECT) with the differences named. ';
}

/** The reference and the closest candidate page at each width, uploaded with a refusal so the item's panel shows them side by side; one over the route's limit is left out. */
export async function referenceScreenshots(check: ReferenceCheck, pages: PageShots): Promise<{ name: string; mediaType: 'image/png'; bytes: string }[]> {
  const wanted = check.widths.flatMap(width => [
    { directory: check.directory, name: `reference-${width.width}.png` },
    { directory: pages.directory, name: pageShotName('after', width.closest.page, width.width) },
  ]);
  const uploaded = await Promise.all(wanted.map(async ({ directory, name }) => {
    const bytes = await readFile(join(directory, name));
    return bytes.length <= screenshotBytesMax ? { name, mediaType: 'image/png' as const, bytes: bytes.toString('base64') } : null;
  }));
  return uploaded.filter((shot): shot is NonNullable<typeof shot> => !!shot);
}
