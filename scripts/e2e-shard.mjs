// GY-3874: one shard of the daily e2e catalog on a test machine. The host shim runs it in the trial
// image over the commit's checkout: it reads the case files the shard holds from LIST, runs them as a
// trial runs its bound cases, and writes one JSON line per case to RECORDS for the coordinator.
// Usage: node --import tsx scripts/e2e-shard.mjs LIST RECORDS BUDGET_MS [screenshots|none] [keep-going] [case-deadline=MS]
// GY-4002: a merge trial's shard passes `screenshots` to keep each case's last screenshot; a shard that
// cannot make its worktree or build marks its cases host failures, so a trial runs them on the coordinator.
// GY-4908: a Builder's `check trial` passes `keep-going`, so each case runs every step and names each failing one.
// GY-5786: it also passes `case-deadline=MS`: no case starts after that epoch time, and each case left is deferred to the merge trial.
import { execFileSync } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { runTrialE2eCases } from '../src/merge-writer/e2e-trial.ts';
import { keepGoingVariable } from '../src/e2e/runner.ts';
import { npmCiEnvironment } from '../src/cli/test-isolation.ts';
import { buildArgv, buildStepFailure, declaredBuildArgv, installArgv, packageManager } from '../src/package-manager.ts';

const [list, records, budget, keep, ...flags] = process.argv.slice(2), written = resolve(records), going = flags.includes('keep-going') ? 'keep-going' : undefined;
const caseDeadline = flags.find(flag => flag.startsWith('case-deadline='))?.slice('case-deadline='.length);
// GY-5062: BUDGET_MS counts from the shard's start, so checkout, install and build spend it too and the
// cases stop, each recorded, before the coordinator's kill of the same length leaves no record at all.
const deadline = Date.now() + Number(budget);
const proofs = readFileSync(resolve(list), 'utf8').split('\n').map(line => line.match(/^e2e\/cases\/(.+)\.json$/)?.[1]).filter(Boolean).map(id => `e2e:${id}`);
const mergeSha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
writeFileSync(written, '');
// GY-3974: a test machine runs several catalog shards over one clone at once, and a shard serves the head from
// where it works (scripts/e2e-serve.mjs writes its seed file into the checkout, GY-3666), so each works in its
// own checkout of the commit: its own files and index, the clone's objects and packages.
// GY-4114: a repository borrowing the clone's objects, not a worktree: git lists the clone's worktrees while it
// adds one, so two shards adding at once failed reading the other's half-written .git/worktrees entry.
// GY-4105, GY-4111: the checkout sits on durable disk (never tmpfs /tmp, where Mainworks refuses a managed worktree root, GY-88).
// GY-4685, GY-4882: build machines mount durable storage at /mnt via MAINWORKS_E2E_ROOT.
// Its short path fits Unix sockets and survives nested confinement replacing /tmp and /var/tmp.
const checkout = process.cwd(), root = process.env.MAINWORKS_E2E_ROOT || dirname(checkout), scratch = mkdtempSync(join(root, 's-')), worktree = join(scratch, 'c');
chmodSync(scratch, 0o2770);
const git = args => execFileSync('git', args, { stdio: 'pipe' });
let tmpAlias = null;
/** The shard ends with its checkout, as a trial does, leaving the clone as the shim made it. */
const finish = code => {
  if (tmpAlias) try { unlinkSync(tmpAlias); } catch { /* best-effort cleanup */ }
  try { rmSync(scratch, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
  process.exit(code);
};
/** Every case of the shard fails with one step when its worktree or build fails, so the day's filing names why. */
const refuse = (step, error) => {
  const { failingStep, output } = buildStepFailure(step, error);
  for (const proof of proofs) appendFileSync(written, `${JSON.stringify({ proof, case: proof.slice(4), executed: 0, failed: 1, failingStep, ...(output.length ? { output } : {}), hostFailure: true })}\n`);
  finish(1);
};
try {
  git(['init', '-q', worktree]);
  const objects = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-path', 'objects'], { encoding: 'utf8' }).trim();
  writeFileSync(join(worktree, '.git', 'objects', 'info', 'alternates'), `${objects}\n`);
  git(['-C', worktree, 'checkout', '-q', '--detach', mergeSha]);
  process.chdir(worktree);
} catch (error) { refuse(`the shard's worktree of ${mergeSha.slice(0, 12)}`, error); }
// GY-3968: the shard's checkout is a fresh clone, so install and build it first as a trial does:
// a pnpm/turbo project has no pre-installed warm node_modules (GY-4370), and a served dashboard needs dist/.
// GY-4247: run the build mainworks.json declares when one is declared, falling back to today's build otherwise.
const hasPackage = existsSync('package.json');
const manager = hasPackage ? packageManager(worktree) : { name: 'npm' };
if (manager.name === 'npm' && existsSync(join(checkout, 'node_modules'))) {
  try { symlinkSync(join(checkout, 'node_modules'), join(worktree, 'node_modules')); }
  catch (error) { refuse(`the shard's worktree of ${mergeSha.slice(0, 12)}`, error); }
}
if (hasPackage && (manager.name === 'pnpm' || (!existsSync(join(worktree, 'node_modules')) && existsSync(join(worktree, 'package-lock.json'))))) {
  const install = installArgv(manager);
  try { execFileSync(install[0], install.slice(1), { stdio: 'pipe', maxBuffer: 64 << 20, env: npmCiEnvironment(process.env) }); }
  catch (error) { refuse(`the install step ${install.join(' ')}`, error); }
}
const scripts = hasPackage ? JSON.parse(readFileSync('package.json', 'utf8')).scripts : undefined;
const declaredBuild = declaredBuildArgv(worktree, manager);
const build = declaredBuild ?? (scripts?.build || (manager.name === 'pnpm' && manager.workspace) ? buildArgv(manager, null) : null);
if (build) {
  try { execFileSync(build[0], build.slice(1), { stdio: 'pipe', maxBuffer: 64 << 20 }); }
  catch (error) { refuse(`the build step ${build.join(' ')}`, error); }
}
const home = join(scratch, 'h');
mkdirSync(home, { recursive: true });
mkdirSync(join(scratch, 't'), { recursive: true });
// GY-4685: an older host shim sets no MAINWORKS_E2E_ROOT, so the shard sits under its long run directory.
// A short /tmp link to the shard's own directory keeps TMPDIR short while every directory a step puts
// beside or under it (a test run's scratch root, tests/helpers/run-tests.ts) stays on the host disk.
if (!process.env.MAINWORKS_E2E_ROOT && scratch.length > 36) {
  const link = join('/tmp', `g-${basename(scratch).slice(2)}`);
  try { symlinkSync(scratch, link); tmpAlias = link; } catch { /* the direct durable path */ }
}
const tmp = join(tmpAlias ?? scratch, 't');
const env = {
  ...process.env,
  HOME: home, TMPDIR: tmp, TMP: tmp, TEMP: tmp, TURBO_CACHE_DIR: join(tmp, 'turbo'), npm_config_cache: join(home, '.npm'),
  XDG_CONFIG_HOME: join(home, '.config'), XDG_CACHE_HOME: join(home, '.cache'), XDG_DATA_HOME: join(home, '.local', 'share'), XDG_STATE_HOME: join(home, '.local', 'state'),
  ...(going === 'keep-going' ? { [keepGoingVariable]: '1' } : {}),
};
const cases = await runTrialE2eCases({ worktree, mergeSha, proofs, env, scratch,
  budgetMs: Math.max(1_000, deadline - Date.now()), ...(caseDeadline === undefined ? {} : { caseDeadline: Number(caseDeadline) }), holds: async path => existsSync(join(worktree, path)), log: line => console.log(line) });
for (const entry of cases) appendFileSync(written, `${JSON.stringify(keep === 'screenshots' ? entry : { ...entry, screenshot: undefined })}\n`);
// GY-5786: a case the deadline deferred failed nothing, so it does not fail the shard.
finish(cases.some(entry => entry.failed > 0 || entry.missing || (entry.executed === 0 && !entry.deferred)) ? 1 : 0);
