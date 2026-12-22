// Concern: GY-4790 — the whole-page screenshots a product review of a dashboard change is given:
// which pages a head's diff touches, the files the capture writes, and the capture itself.
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { ChildProcessError, type ChildRun } from './child-runner.js';

/**
 * Every dashboard page, by the `#id` it opens at: the `views` registry of web/pages/index.tsx, in
 * its order (tests/product-review-any-web-change.test.ts holds the two lists together).
 */
export const dashboardPages = ['home', 'work', 'needs-you', 'milestones', 'releases', 'tests', 'scenarios', 'map', 'features', 'lead', 'product', 'settings'] as const;
/** The widths each page is captured at, full page; the viewport is 800 px high. */
export const pageShotWidths = [1280, 1140, 390] as const;

/**
 * The dashboard pages a head's changed paths touch: a change to a page's own file
 * (web/pages/<id>.tsx; work-details.tsx is the Work page's item view) touches that page, and any
 * other change under web/ — the shell, a component, a style, the registry — is on every page.
 * Null when nothing under web/ changed: no page is captured.
 */
export function touchedPages(files: readonly string[]): string[] | null {
  const web = files.filter(file => file.startsWith('web/'));
  if (!web.length) return null;
  const own = web.flatMap(file => { const match = /^web\/pages\/([a-z-]+)\.tsx$/.exec(file); return match ? [match[1]!] : []; })
    .map(id => (id === 'work-details' ? 'work' : id === 'goals' ? 'milestones' : id))
    .filter(id => (dashboardPages as readonly string[]).includes(id));
  return own.length === web.length ? [...new Set(own)] : [...dashboardPages];
}

export const pageShotName = (side: 'before' | 'after', page: string, width: number) => `${side}-${page}-${width}.png`;
/** Every screenshot a capture of `pages` writes — each page's before and after beside each other, at each width — in the order the request lists them. */
export const pageShotNames = (pages: readonly string[], widths: readonly number[] = pageShotWidths) =>
  pages.flatMap(page => widths.flatMap(width => (['before', 'after'] as const).map(side => pageShotName(side, page, width))));
/** The after shots alone: a served head's capture (GY-5103) has no before pair. */
export const servedPageShotNames = (pages: readonly string[], widths: readonly number[] = pageShotWidths) =>
  pages.flatMap(page => widths.map(width => pageShotName('after', page, width)));

/** What a product review request is told about its whole-page screenshots: `baseTip` and `head` are the commits the before and after shots were built from; `served` names the live control plane the after shots were read from instead of the seed — the head on the install's own repository and a snapshot of its database taken at `snapshotAt`, with no before pair. `sideways` and `notLoaded` are the capture's findings, one line each (GY-5244: a page whose work snapshot did not answer in time is captured as it stood and named). */
export interface PageShots { directory: string; pages: string[]; widths: number[]; names: string[]; sideways: string[]; notLoaded: string[]; baseTip?: string; head: string; served?: { url: string; snapshotAt: string } }

/**
 * The capture tool, beside this code: scripts/product-review-pages.mjs. With `--guard` the same
 * walk is the layout guard (GY-5264): every page at every width, measured and not shot.
 */
export const pageShotsTool = fileURLToPath(new URL('../scripts/product-review-pages.mjs', import.meta.url));

/** How long the tool may run before it is killed — with its whole process group (GY-5515), so the embedded Postgres and browser it started end with it. GY-5505: it is told to stop starting shots at three quarters of it, so a busy machine still gets the shots it took. */
export const pageShotsLimitMs = 10 * 60_000;

/** Lines of Node's report of an uncaught error that say nothing about the error: where Node threw it, the caret, the stack, the error's empty `log`, the closing brace and Node's version. */
const crashReportLine = /^(node:internal\/|triggerUncaughtException\(|\^+$|at |log: \[\]$|\}$|Node\.js v\d)/;

/** GY-5500: a capture that fails is named by how the script ended and the last lines of its stderr, on one line; never by its command line. GY-5516: never by Node's crash-report lines either. */
function captureFailure(error: unknown) {
  if (!(error instanceof ChildProcessError)) return error;
  const how = error.timedOut ? 'ran out of time and was killed' : error.signal ? `was killed by ${error.signal}` : error.status !== null ? `exited with code ${error.status}` : `could not be started (${(error.cause as Error | undefined)?.message ?? 'no reason given'})`;
  const tail = error.stderr.split('\n').map(line => line.trim()).filter(line => line && !crashReportLine.test(line)).slice(-3).join(' / ');
  return new Error(`the capture script ${how}: ${tail || 'it wrote nothing to stderr'}`, { cause: error });
}

/** One run of the tool: each shot it names is there or listed as not captured, or the capture failed — the reviewer's environment's fault, never the head's. */
async function capture(input: { run: ChildRun; cwd: string; pages: readonly string[]; out: string; widths?: readonly number[]; baseTip?: string; head: string; served?: PageShots['served']; limitMs?: number }, args: string[]) {
  const widths = [...(input.widths ?? pageShotWidths)], limitMs = input.limitMs ?? pageShotsLimitMs;
  const stdout = String(await Promise.resolve().then(() => input.run(process.execPath, [pageShotsTool, ...args, '--pages', input.pages.join(','), '--out', input.out, '--widths', widths.join(','), '--deadline-ms', String(Math.round(limitMs * 0.75))], { cwd: input.cwd, timeoutMs: limitMs, group: true })).catch(error => { throw captureFailure(error); }));
  const last = stdout.trim().split('\n').at(-1) ?? '';
  const report = z.object({ shots: z.array(z.string()), sideways: z.array(z.string()).default([]), notLoaded: z.array(z.string()).default([]) }).safeParse(last ? JSON.parse(last) : {});
  const expected = input.served ? servedPageShotNames(input.pages, widths) : pageShotNames(input.pages, widths);
  const listed = (name: string) => report.data!.notLoaded.some(line => line.startsWith(name.replace(/-(\d+)\.png$/, ' at $1 px ')));
  if (!report.success || expected.some(name => !report.data.shots.includes(name) && !listed(name))) throw new Error(`the whole-page screenshots were not all captured: ${last || 'no report'}`);
  const names = expected.filter(name => report.data.shots.includes(name));
  return { directory: input.out, pages: [...input.pages], widths, names, sideways: report.data.sideways, notLoaded: report.data.notLoaded, ...(input.baseTip ? { baseTip: input.baseTip } : {}), head: input.head, ...(input.served ? { served: input.served } : {}) };
}

/**
 * Captures `pages` from the base tip's built dashboard (`before`) and the head's (`after`), full
 * page at each width, into `out`, on a fresh copy of the realistic seed (src/e2e/realistic-seed.ts),
 * and answers what the request names. The tool runs in this code's own tree, so its seed and
 * browser come from there; the two dist directories come from the review's checkouts.
 */
export async function pageShotsFor(input: { run: ChildRun; cwd: string; pages: readonly string[]; out: string; before: string; after: string; baseTip: string; head: string; widths?: readonly number[]; limitMs?: number }): Promise<PageShots> {
  return capture(input, ['--before', input.before, '--after', input.after]);
}

/**
 * GY-5103: captures `pages` from the head as its own e2e.serve command serves it at `url` — the
 * install's own repository checkout and a snapshot of its database taken at `snapshotAt` — full
 * page at each width, into `out`, as the local viewer sees them. After only: nothing is compared
 * with the seed.
 */
export async function servedPageShotsFor(input: { run: ChildRun; cwd: string; pages: readonly string[]; out: string; url: string; head: string; snapshotAt: string; widths?: readonly number[]; limitMs?: number }): Promise<PageShots> {
  return capture({ ...input, served: { url: input.url, snapshotAt: input.snapshotAt } }, ['--after-url', input.url]);
}
