import { oldLoopUnit, oldExecutorUnit, installedMasterUnit, installedUnitPrefix } from "../../bin/legacy-names.mjs";
import { underTestRunner } from '../runtime-environment.js';
// Concern: the systemd unit names one installation owns on a host (GY-1441).
//
// A host may run several installations side by side — a production coordinator and a pilot from a
// fresh clone. A fixed unit name (`mainworks-master.service`, `mainworks-executor@.service`) made
// the second install's setup rewrite and restart the first's loop and executors. Every unit an
// install writes is therefore named for that install (its repository slug), and the names it chose
// are recorded beside its master configuration, so every reader — the loop's self-upgrade, the
// host-supervision step, status, the master's harness — names the same units. A host whose single
// install predates this keeps its legacy names through a recorded alias: the record says the
// install owns `mainworks-master.service`, so nothing about a working host changes.
import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { stateDirectory, unitPrefix, type UnitPrefix } from './layout.js';

export const legacyLoopUnit = oldLoopUnit;
/** The legacy executor unit's file name, read from the host to tell whose the legacy alias is (GY-1452); no unit is templated from it. */
export const legacyExecutorUnit = oldExecutorUnit;
/** Where an install records the units it owns; local and ignored, like every file under `.mainworks/`. */
export const installUnitsFile = '.mainworks/units.json';
/** GY-3711: the record's path in ROOT's own state directory (`.mainworks` for a fresh install). */
export const installUnitsPath = (root: string) => resolve(stateDirectory(root), 'units.json');

// Not strict: a record written before GY-3964 still names its executorTemplate. Nothing reads that; the parse
// drops it and keeps the rest, so such a record loads and is rewritten without it.
const recordSchema = z.object({
  version: z.literal(1),
  /** The install slug the names derive from; null for the legacy alias. */
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).max(80).nullable(),
  master: z.string().regex(installedMasterUnit),
  /** True when the install kept the pre-GY-1441 names because its units already ran this checkout. */
  alias: z.boolean(),
});
export type InstallUnits = z.infer<typeof recordSchema>;

/**
 * `OWNER/NAME` as a unit-name fragment: lower case, every other character a single dash. When that
 * loses information — a `.` or `_` in the name, a run of separators, or truncation — a short hash of
 * the repository is appended, so `owner/foo.bar` and `owner/foo-bar` never share units.
 */
export function installSlug(repository: string) {
  const plain = repository.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  if (!plain) throw new Error(`The repository ${JSON.stringify(repository)} gives no unit-name slug`);
  const [owner, name, ...rest] = repository.toLowerCase().split('/');
  const lossless = !rest.length && name !== undefined && plain.length <= 80 && `${owner}-${name}` === plain && /^[a-z0-9-]+$/.test(`${owner}${name}`) && !/--/.test(plain);
  if (lossless) return plain;
  const hash = createHash('sha256').update(repository.toLowerCase()).digest('hex').slice(0, 8);
  return `${plain.slice(0, 71).replace(/-+$/, '')}-${hash}`;
}
/** The names a new install of REPOSITORY writes: `PREFIX-master-OWNER-NAME.service`; PREFIX is `mainworks` for a fresh install (GY-3711). */
export function perInstallUnits(repository: string, prefix: UnitPrefix = 'mainworks'): InstallUnits {
  const slug = installSlug(repository);
  return { version: 1, slug, master: `${prefix}-master-${slug}.service`, alias: false };
}
export const legacyInstallUnits: InstallUnits = { version: 1, slug: null, master: legacyLoopUnit, alias: true };
/** The packaged example's name (examples/master/mainworks-master.service): a hand-copied install runs it with no record. */
export const exampleLoopUnit = 'mainworks-master.service';

/** The install's deploy unit (GY-2877), named beside its loop unit: `mainworks-deploy.service` for the legacy alias, `mainworks-deploy-OWNER-NAME.service` otherwise. */
export const deployUnitOf = (units: Pick<InstallUnits, 'master'>) => units.master.replace(installedUnitPrefix, '$1-deploy');

/** The command that records an install's own units in its checkout: `master init` resolves and writes them. */
export const initialiseUnitsCommand = 'mainworks master init';
/** A legacy-named unit file beside the install: where it is, and its text (null when it is not installed). */
export interface LegacyUnitFile { path: string; text: string | null }
/** The host's user unit directory: where every install's user units, legacy-named ones included, live. */
export const userUnitDirectory = (env: NodeJS.ProcessEnv = process.env) =>
  join(env.XDG_CONFIG_HOME?.trim() || join(env.HOME?.trim() || homedir(), '.config'), 'systemd', 'user');
/**
 * The legacy-named loop and executor units in UNIT_DIRECTORY, read synchronously. Under the test
 * runner only a directory under the system temporary directory is read, as `testSuiteHomeGuard`
 * (loop-unit.ts) only writes one: the operator's real units belong to no checkout a test made.
 */
export function legacyUnitFiles(unitDirectory = userUnitDirectory()): LegacyUnitFile[] {
  const temporary = canonical(tmpdir());
  if (underTestRunner() && !`${canonical(unitDirectory)}${sep}`.startsWith(`${temporary}${sep}`)) return [];
  return [legacyLoopUnit, legacyExecutorUnit, exampleLoopUnit].map(name => {
    const path = join(unitDirectory, name);
    try { return { path, text: readFileSync(path, 'utf8') }; } catch (error) { if (!absent(error)) throw error; return { path, text: null }; }
  });
}

/**
 * GY-3519: every install checkout registered as a master loop unit on this host (`mainworks-master*.service`).
 * Under the test runner only a directory under the system temporary directory is read, so tests never touch the operator's units.
 */
export function hostInstallCheckouts(unitDirectory = userUnitDirectory(), home = homedir()): string[] {
  const temporary = canonical(tmpdir());
  if (underTestRunner() && !`${canonical(unitDirectory)}${sep}`.startsWith(`${temporary}${sep}`)) return [];
  let entries: string[];
  try { entries = readdirSync(unitDirectory); } catch { return []; }
  const seen = new Set<string>(), checkouts: string[] = [];
  for (const name of entries) {
    if (!installedMasterUnit.test(name)) continue;
    let text: string;
    try { text = readFileSync(join(unitDirectory, name), 'utf8'); } catch { continue; }
    const directory = unitCheckout(text, home).workingDirectory;
    if (!directory || !existsSync(directory)) continue;
    const resolved = canonical(directory);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    checkouts.push(resolved);
  }
  return checkouts;
}

/** Thrown when ROOT records no units and a legacy-named unit runs another checkout: its names are that install's, never ROOT's (GY-1452). */
export class LegacyUnitRefusal extends Error {
  override readonly name = 'LegacyUnitRefusal';
  constructor(readonly unitPath: string, readonly checkout: string, readonly root: string) {
    super(`${root} records no units (${installUnitsFile} is absent), and the legacy unit ${unitPath} runs another checkout (${checkout}), not this one; run ${initialiseUnitsCommand} in ${root} to record this install's own units, rather than act on that install's loop and executors`);
  }
}

/**
 * The units ROOT owns when it records none: an install written before GY-1441 used the legacy names,
 * so they are its alias only while every legacy-named unit installed beside it runs ROOT itself. A
 * legacy unit that runs another checkout is that install's: this fails closed by naming it.
 */
export function unrecordedInstallUnits(root: string, legacy: LegacyUnitFile[], home = homedir()): InstallUnits {
  for (const { path, text } of legacy) {
    const checkout = text === null ? null : foreignUnitText(text, root, home);
    if (checkout) throw new LegacyUnitRefusal(path, checkout, root);
  }
  // GY-5682: a hand-copied example with no old-name loop unit beside it is this install's loop.
  const installed = (name: string) => legacy.some(unit => unit.text !== null && basename(unit.path) === name);
  return !installed(legacyLoopUnit) && installed(exampleLoopUnit) ? { ...legacyInstallUnits, master: exampleLoopUnit } : legacyInstallUnits;
}

/**
 * The units a record names. No record (null) is an install written before GY-1441, which keeps the
 * legacy names only when ABSENT (`unrecordedInstallUnits`) finds no legacy unit running another
 * checkout. A record that exists but cannot be read fails closed: guessing the legacy names could
 * act on another install's loop and executors.
 */
export function parseInstallUnits(text: string | null, where: string, absent: () => InstallUnits): InstallUnits {
  if (text === null) return absent();
  try { return recordSchema.parse(JSON.parse(text)); }
  catch (error) { throw new Error(`${where} does not record this install's units (${error instanceof Error ? error.message.split('\n')[0] : String(error)}); fix or remove it and rerun master init, rather than guess which units are this install's`); }
}
const absent = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOENT';
/** The units an install recorded, read synchronously by every reader; with no record, the legacy alias only when it is ROOT's own. */
export function readInstallUnits(root: string, unitDirectory = userUnitDirectory(), home = homedir()): InstallUnits {
  const file = installUnitsPath(root);
  let text: string | null;
  try { text = readFileSync(file, 'utf8'); } catch (error) { if (!absent(error)) throw error; text = null; }
  return parseInstallUnits(text, file, () => unrecordedInstallUnits(root, legacyUnitFiles(unitDirectory), home));
}

/**
 * The words of one systemd command line, as systemd.service's "Command lines" section splits one:
 * whitespace separates words only outside single or double quotes, quoted text concatenates with
 * whatever word it opens inside or abuts, and a backslash inside double quotes escapes the next
 * character. `loopUnitText` spells a launcher path that holds whitespace quoted, so a reader that
 * splits the line bare reads one current launcher as several wrong ones and rewrites a unit that
 * needed nothing (GY-1880). Specifier and `$` expansions resolve in the manager's own environment,
 * which no unit reader sees, so a word still holding one is kept as written — it matches a launcher
 * path under no reading. An unquoted line splits on whitespace exactly as the readers before this
 * parser did. It is defined beside the ExecStart reader (`unitCheckout`), so every reader words
 * the line one way.
 */
export function systemdCommandLineWords(line: string): string[] {
  const words: string[] = [];
  let word = '', started = false, quote: '"' | "'" | null = null;
  for (let at = 0; at < line.length; at++) {
    const character = line[at]!;
    if (quote) {
      if (quote === '"' && character === '\\' && at + 1 < line.length) { word += line[++at]; continue; }
      if (character === quote) { quote = null; continue; }
      word += character;
      continue;
    }
    if (character === '"' || character === "'") { quote = character; started = true; continue; }
    if (/\s/.test(character)) {
      if (started) { words.push(word); word = ''; started = false; }
      continue;
    }
    word += character;
    started = true;
  }
  if (started || quote) words.push(word);
  return words;
}

const canonical = (path: string) => { const absolute = resolve(path); try { return realpathSync(absolute); } catch { return absolute; } };
const setting = (text: string, key: string, home: string) =>
  text.split(/\r?\n/).find(line => line.startsWith(`${key}=`))?.slice(key.length + 1).replace(/%%|%h/g, specifier => specifier === '%%' ? '%' : home) ?? null;

/** The checkout a unit file runs: its WorkingDirectory, or the directory its ExecStart script lives under. */
export function unitCheckout(text: string, home = homedir()) {
  const working = setting(text, 'WorkingDirectory', home)?.replace(/^"|"$/g, '') ?? null;
  const start = setting(text, 'ExecStart', home);
  return { workingDirectory: working, execStart: start };
}

/** This package's own executor script, which a unit for a repository without one runs. */
const packageExecutorScript = fileURLToPath(new URL('../../scripts/mainworks-executor.mjs', import.meta.url));
/**
 * Whether the unit TEXT (read from this machine or a host) belongs to the checkout ROOT: its
 * WorkingDirectory is ROOT, and its ExecStart names no script outside ROOT's own `scripts/` or `bin/`.
 * Returns the other checkout it names when it does not, null when it is ROOT's.
 */
export function foreignUnitText(text: string, root: string, home = homedir()): string | null {
  const { workingDirectory, execStart } = unitCheckout(text, home);
  const own = canonical(root);
  if (workingDirectory && canonical(workingDirectory) !== own) return workingDirectory;
  // GY-1880: the line is worded by systemd's quoting rules, so a script path holding whitespace that
  // a unit spells quoted reads back as exactly its checkout instead of dissolving into fragments no
  // reader can name (the old bare split read such a unit as this checkout's own).
  const script = execStart ? systemdCommandLineWords(execStart).find(part => /\/scripts\/mainworks-executor\.mjs$/.test(part)) : undefined;
  // A unit an older install wrote to run this package's executor script, working in ROOT, is ROOT's.
  const packaged = workingDirectory && script && canonical(script) === canonical(packageExecutorScript);
  if (script && !packaged && canonical(dirname(dirname(script))) !== own) return dirname(dirname(script));
  return null;
}

/** The names an install of REPOSITORY at ROOT takes when it records none yet: what `resolveInstallUnits` writes. */
export function proposedInstallUnits(root: string, repository: string, unitDirectory: string, home = homedir()): InstallUnits {
  const files = legacyUnitFiles(unitDirectory), legacy = files.filter(unit => unit.text !== null);
  return legacy.length && legacy.every(unit => foreignUnitText(unit.text!, root, home) === null) ? unrecordedInstallUnits(root, files, home) : perInstallUnits(repository, unitPrefix(root));
}
/**
 * The names this install writes, decided once and recorded: an existing record stands; a host
 * whose legacy loop unit already runs this checkout keeps the legacy names (the recorded alias);
 * every other install takes its own per-repository names, so a second install on the host can
 * never collide with the first.
 */
export async function resolveInstallUnits(root: string, repository: string, unitDirectory: string, home = homedir()): Promise<InstallUnits> {
  const file = installUnitsPath(root);
  let text: string | null;
  try { text = await readFile(file, 'utf8'); } catch (error) { if (!absent(error)) throw error; text = null; }
  if (text !== null) return parseInstallUnits(text, file, () => legacyInstallUnits);
  return recordInstallUnits(root, proposedInstallUnits(root, repository, unitDirectory, home));
}
/** Writes `units` as the record ROOT keeps (installUnitsFile), atomically; the caller has decided they are ROOT's. */
export async function recordInstallUnits(root: string, units: InstallUnits): Promise<InstallUnits> {
  const file = installUnitsPath(root);
  await mkdir(dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  await writeFile(temporary, `${JSON.stringify(units, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  await rename(temporary, file);
  return units;
}
