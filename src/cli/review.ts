import { spawnSync } from 'node:child_process';
import type { CliContext } from './context.js';
import { defineCommands } from './registry.js';

async function readStdin() {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks).toString('utf8');
}

/** How `review self` reads the worktree's git: output captured, failures named with the command. */
const selfGit = (...args: string[]) => {
  const result = spawnSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  if (result.error || result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr?.trim() || result.error?.message || `exit ${result.status}`}`);
  return result.stdout.trim();
};

/**
 * GY-4837: what `review self` adds for a Builder whose own diff changes web/. Of the five 'UI
 * defect' review refusals in the 24 h to 2026-12-04 09:42Z, four changed web/, each passed its
 * bound browser spec, and each defect was plain on the page as the head served it: GY-4732,
 * GY-4652 and GY-4761 showed a fact twice, GY-4761's Re-login changed nothing on screen, and
 * GY-4762's bar wrapped at 1024 px, a width its proof never opened (the fifth, GY-4806, changed
 * no web/ file: a browser test's clock seam). The launch brief cannot be where the rule reaches
 * them: it cannot see the diff, only 5 of the 33 merges that changed web/ in the week to 12-04
 * name a web/ path in the item, and it is at its 450-word budget (GY-3489). So the rule reaches the
 * Builder here, on the real diff, before complete: the UX standard's rule in one sentence, with
 * the page read as the product reviewer reads it.
 */
// GY-4689: GY-4652 missed old label assertions; GY-4653 missed the copy button in the Tab path.
// Make the existing consumer-tracing instruction concrete here, without changing review or trial rules.
const webChangeLesson = 'Your diff changes web/, which is judged on the page as it renders, not on a passing spec: show nothing twice on it, and before complete open each changed page as your own head serves it at 390 px, 1280 px and the narrowest width a criterion names, with every disclosure expanded and every action you added clicked, fixing anything clipped, overflowing or unchanged after a click; a disclosure does not exempt its contents from page rules, so use checkBuilderList from browser-tests/builder-ui-preflight.ts in the changed page spec with its independently known workload total and run npm run test:browser -- browser-tests/YOUR-PAGE.spec.ts before complete (25 queued items must start at 5 rows, Show 20 more must reveal all 25, and Show fewer must restore 5); trace changed labels and keyboard focus through every browser-tests/ consumer, preserving each assertion\'s meaning.';

/**
 * GY-4893: what `review self` adds for every Builder checking criteria before complete. Of the
 * five 'criterion unmet' review refusals in the 24 h before 2026-12-04 17:50Z, three missed
 * boundary/error states because tests only exercised the nominal fixture or schema parse:
 * GY-4782 (throwing/non-executing base probe retried unboundedly; failure.items[0] collided with
 * live inFlights), GY-4779 (unprefixed failing test title -> un-landable unit:<file>; culprit
 * absent from 24 h snapshot -> missing e2e: proof refused by POST /api/work every cycle), and
 * GY-4785 product review (0-account !fleet.managed fresh install returned early before reporting
 * machine logins). The launch brief is at its 450-word budget (GY-3489), so the rule reaches the
 * Builder here, right where it checks each criterion before complete.
 */
const criterionBoundaryLesson = 'Before complete, check each criterion on its empty, absent and failed-call states (0 items/accounts, missing lookup, unprefixed/unmatched input, throwing or refused call on a second cycle) through the real endpoint—not only the nominal fixture or schema parse.';

/**
 * GY-5073: what `review self` adds beside the boundary lesson when the item has criteria. Of the
 * five 'criterion unmet' code-review refusals in the 6 h before filing (GY-5056, GY-5062, GY-5053,
 * GY-5046, GY-5047), each claimed the criterion met after fixing only the primary path while a
 * sibling caller, fallback, inverse/abort path, or the fixed test a new pin should exercise stayed
 * unmet. complete refuses a new bound pin that still passes on the base tip (GY-5053); this sentence
 * reaches every Builder checking criteria before complete for the other sibling-path shapes.
 */
const criterionSiblingLesson = 'Before complete, for each criterion make every sibling caller, fallback and inverse/abort path of what you changed match the path you fixed (or commit PATH — out of scope: WHY), and confirm each new bound *-pinned.test.ts fails on the base tip.';

/**
 * `review self` (GY-1987): the worker judges its own diff by the standard the independent reviewer
 * will apply, before it submits. It reads the item through the worker's connection, as `status`
 * does (criteria, documentation obligation, base branch), takes head as this
 * worktree's HEAD and base as the merge-base with origin/BASE, and prints reviewStandard for that
 * diff, followed by the criterion-boundary lesson (GY-4893) and sibling-path lesson (GY-5073) when
 * the item carries criteria and the web/ lesson (GY-4837) when the diff changes web/. It runs no
 * model, posts nothing and records nothing: both reads are GETs, and the command always exits 0.
 */
async function reviewSelf({ api, args }: CliContext) {
  const [{ defaultChildRun }, { reviewStandard }, { extractChangedAssertions }, { readVerificationMaps }, { resolveWork }] = await Promise.all([
    import('../child-runner.js'), import('../review-prompt.js'), import('../model/changed-assertions.js'), import('../verification-maps.js'), import('./context.js'),
  ]);
  const work = await resolveWork(api, args[0]);
  const status = await api('status');
  const baseBranch = String(status.baseBranch ?? 'main');
  const head = selfGit('rev-parse', 'HEAD');
  const base = selfGit('merge-base', 'HEAD', `refs/remotes/origin/${baseBranch}`);
  const maps = await readVerificationMaps(process.cwd(), baseBranch, defaultChildRun).catch(() => []);
  const changedAssertions = extractChangedAssertions(selfGit('diff', '--no-color', '--no-ext-diff', base, head));
  // The diff's files with renames on both sides, as every other listing reads them, so a page moved out of web/ still changes web/.
  const files = selfGit('diff', '--name-only', '--no-renames', base, head).split('\n').filter(Boolean);
  const standard = reviewStandard({ key: work.key, head, base }, work.criteria, null, { maps, paths: files }, { changedAssertions, seam: work.goalSeam });
  console.log('Judge your own diff exactly as the independent reviewer will; fix every finding you would mark BLOCKING before you run complete.');
  console.log(standard);
  if (work.criteria?.length) {
    console.log(criterionBoundaryLesson);
    console.log(criterionSiblingLesson);
  }
  if (files.some(file => file.startsWith('web/'))) console.log(webChangeLesson);
}

/**
 * `review post` (GY-1492): the reviewer session posts its verdict through Mainworks, which checks
 * the launch's review binding and the bound head first. It never reads the repository connection
 * file: a reviewer holds no Mainworks credential. The binding carries a one-time verdict token
 * (GY-1525), and the verdict goes to `POST /api/work/:id/review-verdict` at MAINWORKS_URL as that token.
 * `review self` (GY-1987) is the worker's own read: it uses the worker's connection, never a
 * binding, and never writes.
 */
export const reviewCommands = defineCommands([{
  name: 'review',
  readsConnection: id => id === 'self',
  help: [
    '  review self GY-N              Worker only: print the standard the independent reviewer will',
    '                                judge this worktree\'s HEAD by (its diff against the merge-base',
    '                                with the item\'s base branch), so the worker fixes every',
    '                                BLOCKING finding before complete',
    '  review post --event APPROVE|REQUEST_CHANGES|COMMENT [--body TEXT]',
    '                                Reviewer session only: post its one verdict on the bound head',
    '                                (body from stdin without --body) after checking the head; the',
    '                                verdict goes to the control plane',
  ],
  async run(context) {
    const { id, args, print } = context;
    if (id === 'self') return reviewSelf(context);
    const [{ defaultChildRun }, { postReview, ReviewPostRefusal, reviewPostExample }, { cliPath }] = await Promise.all([
      import('../child-runner.js'), import('../review-post.js'), import('./context.js'),
    ]);
    if (id !== 'post') throw new Error(`Use review self GY-N, or review post --event APPROVE|REQUEST_CHANGES|COMMENT [--body TEXT], like this:\n${reviewPostExample(cliPath, 'APPROVE')}`);
    const flag = (name: string) => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
    const body = args.includes('--body') ? flag('--body') ?? '' : await readStdin();
    try { print(await postReview({ event: flag('--event'), body, cliPath, environment: process.env }, { run: defaultChildRun, fetch })); }
    catch (error) { if (error instanceof ReviewPostRefusal) { console.error(error.message); process.exitCode = 1; return; } throw error; }
  },
}]);
