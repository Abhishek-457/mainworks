import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join } from 'node:path';
import { z } from 'zod';

/**
 * The end-to-end case repository (GY-1351). A case is a JSON file under `e2e/cases/`, reviewed like
 * code: an id, a title, tags, a target (`uat`: it runs against UAT before every release; `any`: on
 * demand only), whether it is `required` (only a required case can block a release, GY-1378; the
 * default is optional) and ordered steps against the HTTP API and the dashboard. `mainworks e2e sync`
 * registers each case as a revision of the scenario of the same id (src/scenarios.ts), so editing a
 * case publishes a new immutable revision and `e2e:ID` proofs keep pinning the revision they named.
 *
 * Values may name `{{token}}` (the target's credential), `{{run}}` (this run's id), `{{case}}`,
 * `{{secret:NAME}}` (a secret the case declares, GY-1536) and any value an earlier http step saved;
 * the runner (src/e2e/runner.ts) substitutes them.
 *
 * Beside the http and browser steps a case may run the project's own test command (`command`:
 * Playwright or anything, in the candidate checkout with `TARGET_URL` set) or hand a goal to the
 * agent-browser CLI (`agent`, judged by its `VERDICT:` line); src/e2e/steps.ts runs both.
 */
export const caseDirectory = 'e2e/cases';
export const caseRunner = 'mainworks-e2e';

const text = z.string().min(1).max(500);
const variable = z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]*$/, 'a variable name is letters, digits and _');
/** One check on an http step's JSON answer, at a dotted path (`criteria.0.id`; empty is the whole body). */
const assertion = z.object({
  path: z.string().max(200),
  equals: z.unknown().optional(),
  exists: z.boolean().optional(),
  type: z.enum(['array', 'object', 'string', 'number', 'boolean', 'null']).optional(),
  /** An array holding an element that matches this partial object, or a string holding this text. */
  includes: z.unknown().optional(),
}).strict().refine(entry => ['equals', 'exists', 'type', 'includes'].filter(op => op in entry).length === 1, 'an assertion names exactly one of equals, exists, type or includes');
const httpStep = z.object({
  kind: z.literal('http'), name: text.optional(),
  method: z.enum(['GET', 'POST']), path: z.string().regex(/^\//, 'a path starts with /').max(500),
  body: z.unknown().optional(),
  status: z.number().int().min(100).max(599),
  expect: z.array(assertion).max(50).default([]),
  /** Values to keep for later steps: variable name → dotted path into the answer. */
  save: z.record(variable, z.string().max(200)).optional(),
  /** A GET retried every few seconds until its status and expectations hold, for at most this long: what a later actor (the loop) settles. */
  waitSeconds: z.number().int().min(1).max(3600).optional(),
}).strict().refine(step => step.waitSeconds === undefined || step.method === 'GET', 'only a GET step waits: a POST is never repeated');
const browserStep = z.object({
  kind: z.literal('browser'), name: text.optional(),
  action: z.enum(['open', 'click', 'fill', 'expectText']),
  path: z.string().regex(/^\//, 'a path starts with /').max(500).optional(),
  role: z.enum(['button', 'link', 'heading', 'navigation', 'tab', 'textbox']).optional(),
  label: text.optional(), text: text.optional(), value: z.string().max(2000).optional(),
  /** Match `text` exactly (the default) or as a substring of the accessible name or text. */
  exact: z.boolean().optional(),
}).strict().superRefine((step, context) => {
  const needs: Record<typeof step.action, (keyof typeof step)[]> = { open: ['path'], click: ['text'], fill: ['label', 'value'], expectText: ['text'] };
  for (const field of needs[step.action]) if (step[field] === undefined) context.addIssue({ code: 'custom', path: [field], message: `a browser ${step.action} step needs ${field}` });
});
/** Both general steps default to ten minutes: a Playwright suite or an agent's browsing is not one request. */
const defaultGeneralStepTimeoutSeconds = 600;
const timeoutSeconds = z.number().int().min(1).max(3600).default(defaultGeneralStepTimeoutSeconds);
const commandStep = z.object({
  kind: z.literal('command'), name: text.optional(),
  /** Run through the shell in the candidate checkout with `TARGET_URL` set; exit 0 passes. */
  run: z.string().min(1).max(1500), timeoutSeconds,
  /** GY-4951: run alone, after every earlier step and before any later one, as every non-command step does; a command step otherwise runs beside its neighbours. */
  serial: z.boolean().optional(),
  /** GY-4951: a step bound to a shared slot or host state keeps its order, as `serial` does. */
  slotBound: z.boolean().optional(),
}).strict();
const agentStep = z.object({
  kind: z.literal('agent'), name: text.optional(),
  /** What agent-browser pursues at the target URL plus `path`, and the criteria it judges by. */
  goal: z.string().min(1).max(1000), success: z.array(text).min(1).max(20),
  path: z.string().regex(/^\//, 'a path starts with /').max(500).optional(), timeoutSeconds,
  /** GY-2985: with what was live serving as BASELINE_URL, the goal runs there too and one judge call compares the two runs; the case fails when the judge answers WORSE. Without a baseline the step runs once, as today. */
  compare: z.boolean().optional(),
}).strict();
const step = z.discriminatedUnion('kind', [httpStep, browserStep, commandStep, agentStep]);
/** A case or outcome id: also a file name and a ledger tag segment. */
const caseId = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, 'an id is lower-case letters, digits, ., _ and -').max(100);
export const caseSchema = z.object({
  id: caseId,
  title: z.string().min(1).max(200),
  description: z.string().min(1).max(2000).optional(),
  /** Optional featureMap name this case explicitly covers (GY-4771). */
  feature: z.string().trim().min(1).max(100).optional(),
  tags: z.array(z.string().regex(/^[a-z0-9][a-z0-9-]*$/, 'a tag is lower-case letters, digits and -').max(40)).max(20).default([]),
  target: z.enum(['uat', 'any']),
  /** Whether a failure of this case can block a release; an optional case still runs and is recorded. */
  required: z.boolean().default(false),
  /** Secrets the operator keeps for this case (GY-1536), exposed to its steps only as variables and `{{secret:NAME}}`. */
  secrets: z.array(variable.max(100)).max(20).default([]),
  steps: z.array(step).min(1).max(50),
  /** GY-3296: where the app under test runs — `local` (the trial's serve or application), or a name mainworks.json's e2e.environments declares. */
  environment: z.string().regex(/^[a-z][a-z0-9-]{0,39}$/, 'an environment name is lower-case letters, digits and -').default('local'),
}).strict().superRefine((entry, context) => {
  if (!entry.steps.some(s => s.kind !== 'browser' || s.action === 'expectText')) context.addIssue({ code: 'custom', path: ['steps'], message: 'a case checks something: at least one http, command or agent step or browser expectText step' });
  if (new Set(entry.secrets).size !== entry.secrets.length) context.addIssue({ code: 'custom', path: ['secrets'], message: 'a secret is declared once' });
  if (entry.secrets.includes('TARGET_URL')) context.addIssue({ code: 'custom', path: ['secrets'], message: 'TARGET_URL is the case target and cannot be a secret' });
  entry.steps.forEach((s, index) => { if (JSON.stringify(s).length > 2000) context.addIssue({ code: 'custom', path: ['steps', index], message: 'a step is at most 2000 characters of JSON' }); });
});
export type E2eCase = z.infer<typeof caseSchema>;
export type E2eStep = E2eCase['steps'][number];
export interface CaseFile { file: string; definition: E2eCase }

/** `steps.2.status`, or `(case)` for the document itself. */
const fieldOf = (path: readonly PropertyKey[]) => path.length ? path.map(String).join('.') : '(case)';

/** Validate one case file's text, refusing a malformed case by naming the file and the field. */
export function parseCase(file: string, source: string): E2eCase {
  let raw: unknown;
  try { raw = JSON.parse(source); } catch (error) { throw new Error(`${file}: (case): not valid JSON: ${(error as Error).message}`); }
  const parsed = caseSchema.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues.map(issue => `${file}: ${fieldOf(issue.path)}: ${issue.message}`).join('\n'));
  const named = basename(file, extname(file));
  if (named !== parsed.data.id) throw new Error(`${file}: id: the case id ${JSON.stringify(parsed.data.id)} must match its file name ${JSON.stringify(named)}`);
  return parsed.data;
}

const stepListSchema = z.array(step).min(1);
/**
 * GY-5013: a `<case>.d/` pin file adds one test file to a pins step (a command step in `<case>.d/pins*.json`)
 * instead of a step, so heads that each add a smoke check write their own file and never edit the same line of a shared step.
 */
const pinSchema = z.object({ pin: z.string().regex(/^tests\/[\w./-]+\.test\.ts$/, 'a pin names one tests/*.test.ts file'), why: text }).strict();

/** One file under `<case>.d/`: its steps (a single step object or a non-empty array of steps), or the test file it pins. */
function parseDropIn(file: string, source: string): { steps: E2eStep[]; pin?: string } {
  let raw: unknown;
  try { raw = JSON.parse(source); } catch (error) { throw new Error(`${file}: (step): not valid JSON: ${(error as Error).message}`); }
  if (raw && typeof raw === 'object' && 'pin' in raw) {
    const pin = pinSchema.safeParse(raw);
    if (!pin.success) throw new Error(pin.error.issues.map(issue => `${file}: ${fieldOf(issue.path)}: ${issue.message}`).join('\n'));
    return { steps: [], pin: pin.data.pin };
  }
  const parsed = Array.isArray(raw) ? stepListSchema.safeParse(raw) : step.safeParse(raw);
  if (!parsed.success) throw new Error(parsed.error.issues.map(issue => `${file}: ${fieldOf(issue.path)}: ${issue.message}`).join('\n'));
  const steps = Array.isArray(parsed.data) ? parsed.data : [parsed.data];
  steps.forEach((s, index) => {
    if (JSON.stringify(s).length > 2000) throw new Error(`${file}: ${Array.isArray(raw) ? index : '(step)'}: a step is at most 2000 characters of JSON`);
  });
  return { steps };
}

/** Validate one file under `<case>.d/`: the steps it adds (none for a pin file). */
export const parseStepFile = (file: string, source: string): E2eStep[] => parseDropIn(file, source).steps;

/** Assemble one case definition from its JSON text and sorted `<case>.d/` drop-in files, folding each pin into the first pins step with room. */
function assembleCase(file: string, source: string, dropIns: readonly { file: string; source: string }[]): CaseFile {
  const definition = parseCase(file, source);
  if (!dropIns.length) return { file, definition };
  const steps = [...definition.steps], pins: { file: string; pin: string }[] = [], pinSteps = new Set<number>();
  for (const entry of dropIns) {
    const dropIn = parseDropIn(entry.file, entry.source);
    if (basename(entry.file).startsWith('pins')) dropIn.steps.forEach((s, index) => { if (s.kind === 'command') pinSteps.add(steps.length + index); });
    steps.push(...dropIn.steps);
    if (dropIn.pin) pins.push({ file: entry.file, pin: dropIn.pin });
  }
  for (const { file: pinFile, pin } of pins) {
    const at = steps.findIndex((s, index) => pinSteps.has(index) && s.kind === 'command' && step.safeParse({ ...s, run: `${s.run} ${pin}` }).success && JSON.stringify(s).length + pin.length < 2000);
    if (at < 0) throw new Error(`${pinFile}: no step of ${definition.id} has room for this pin: add a command step in a new ${file.replace(/\.json$/, '.d')}/pins-N.json`);
    const target = steps[at] as Extract<E2eStep, { kind: 'command' }>;
    steps[at] = { ...target, run: `${target.run} ${pin}` };
  }
  return { file, definition: { ...definition, steps } };
}

/** Load one case file and append any step files from its `<case>.d/` directory in name order (GY-4138), folding each pin into the first pins step with room. */
export async function loadCase(root: string, file: string): Promise<CaseFile> {
  const source = await readFile(join(root, file), 'utf8');
  const dir = file.replace(/\.json$/, '.d');
  let names: string[];
  try { names = (await readdir(join(root, dir))).filter(name => name.endsWith('.json')).sort(); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return assembleCase(file, source, []);
    throw error;
  }
  const dropIns = await Promise.all(names.map(async name => ({ file: `${dir}/${name}`, source: await readFile(join(root, dir, name), 'utf8') })));
  return assembleCase(file, source, dropIns);
}

/** GY-5786: load one case file and its `<case>.d/` drop-ins as `commit` defines them through `git`, with no temporary directory. */
export async function loadCaseFromGit(git: (args: readonly string[]) => Promise<string>, commit: string, file: string): Promise<CaseFile> {
  const source = await git(['show', `${commit}:${file}`]);
  const dir = file.replace(/\.json$/, '.d');
  const listed = await git(['ls-tree', '--name-only', commit, '--', `${dir}/`]).catch(() => '');
  const paths = listed.split('\n').map(line => line.trim()).filter(line => line.endsWith('.json')).sort();
  const dropIns = await Promise.all(paths.map(async path => ({ file: path, source: await git(['show', `${commit}:${path}`]) })));
  return assembleCase(file, source, dropIns);
}

/** Every case file under `directory` (relative to `root`), sorted by id: the valid ones, and each malformed file with why. */
async function inspectCases(root: string, directory = caseDirectory) {
  const names = (await readdir(join(root, directory))).filter(name => name.endsWith('.json')).sort();
  const invalid: { id: string; file: string; error: string }[] = []; const cases: CaseFile[] = [];
  for (const name of names) {
    const file = `${directory}/${name}`;
    try { cases.push(await loadCase(root, file)); } catch (error) { invalid.push({ id: basename(name, '.json'), file, error: (error as Error).message }); }
  }
  return { cases, invalid };
}

/**
 * GY-5030: every case under e2e/cases/ as `commit` defines it, read through `git` (stdout of `git ARGS`)
 * into a temporary copy: the valid cases, sorted by id, and each malformed file with why. None when
 * the commit holds no case directory.
 */
export async function casesAt(git: (args: readonly string[]) => Promise<string>, commit: string) {
  const paths = (await git(['ls-tree', '-r', '--name-only', commit, '--', `${caseDirectory}/`])).split('\n').filter(path => path.endsWith('.json'));
  if (!paths.length) return { cases: [], invalid: [] };
  // One `git grep` for every line of every file (`COMMIT:PATH\0LINE`), not one `git show` per file: hundreds of cases read in well under a second.
  const text = new Map(paths.map(path => [path, '']));
  const listed = await git(['-c', 'grep.lineNumber=false', '-c', 'grep.column=false', 'grep', '--null', '--no-color', '-I', '-e', '', commit, '--', `${caseDirectory}/`]);
  for (const line of listed.split('\n')) {
    const at = line.indexOf('\0'), path = line.slice(commit.length + 1, at);
    if (at > 0 && text.has(path)) text.set(path, `${text.get(path)}${line.slice(at + 1)}\n`);
  }
  const dir = await mkdtemp(join(tmpdir(), 'gy-cases-'));
  try {
    for (const [path, source] of text) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), source);
    }
    return await inspectCases(dir);
  } finally { await rm(dir, { recursive: true, force: true }); }
}

/** Every case under `directory` (relative to `root`), sorted by id; any malformed file refuses the whole read. */
export async function loadCases(root: string, directory = caseDirectory): Promise<CaseFile[]> {
  const { cases, invalid } = await inspectCases(root, directory);
  if (invalid.length) throw new Error(invalid.map(entry => entry.error).join('\n'));
  return cases;
}

/** The cases a run selects: one id, every case with a tag, a target, or all of them. */
export function selectCases(cases: readonly CaseFile[], selector: { id?: string; tag?: string; target?: 'uat'; all?: boolean }) {
  if (selector.id) {
    const found = cases.filter(entry => entry.definition.id === selector.id);
    if (!found.length) throw new Error(`No E2E case ${selector.id} under ${caseDirectory}/`);
    return found;
  }
  if (selector.tag) return cases.filter(entry => entry.definition.tags.includes(selector.tag!));
  if (selector.target) return cases.filter(entry => entry.definition.target === selector.target);
  if (selector.all) return [...cases];
  throw new Error('Name a case, --tag TAG or --all');
}

/** A step in words, for the scenario registry and for naming a failing step. */
export function describeStep(step: E2eStep): string {
  if (step.name) return step.name;
  if (step.kind === 'http') return `${step.method} ${step.path}`;
  if (step.kind === 'command') return `run ${step.run.length > 80 ? `${step.run.slice(0, 77)}...` : step.run}`;
  if (step.kind === 'agent') return `agent "${step.goal.length > 80 ? `${step.goal.slice(0, 77)}...` : step.goal}"`;
  return { open: `open ${step.path}`, click: `click ${step.role ? `${step.role} ` : ''}"${step.text}"`, fill: `fill "${step.label}"`, expectText: `expect ${step.role ? `${step.role} ` : 'text '}"${step.text}"` }[step.action];
}

/**
 * The scenario definition a case registers as: the registry's own fields, with each step recorded
 * in full so any edit to a case — a step, a body, an assertion, a tag, a declared secret — is a
 * new revision. The secrets are named in `setup` by name only; their values are never a case's.
 */
export function scenarioDefinition({ file, definition }: CaseFile) {
  const expected = definition.steps.flatMap(s => s.kind === 'http'
    ? [`${s.method} ${s.path} answers ${s.status}`, ...s.expect.map(check => `${check.path || '(body)'} ${Object.entries(check).filter(([key]) => key !== 'path').map(([key, value]) => `${key} ${JSON.stringify(value)}`).join('')}`)]
    : s.kind === 'command' ? [`${describeStep(s)} exits 0`]
    : s.kind === 'agent' ? s.success.map(criterion => `agent-browser finds: ${criterion}`)
    : s.action === 'expectText' ? [`the page shows ${s.role ? `${s.role} ` : ''}"${s.text}"`] : []);
  return {
    id: definition.id, title: definition.title, purpose: definition.description ?? definition.title,
    setup: definition.secrets.map(name => `secret ${name}`), steps: definition.steps.map(s => JSON.stringify(s)), expected: expected.slice(0, 50).map(line => line.slice(0, 2000)),
    environment: definition.target, runner: caseRunner, testPath: file, tags: definition.tags, required: definition.required,
  };
}
export type CaseScenario = ReturnType<typeof scenarioDefinition>;

const definitionKeys = ['id', 'title', 'purpose', 'setup', 'steps', 'expected', 'environment', 'runner', 'testPath', 'tags', 'required'] as const;
/** Whether a registered revision is exactly this case's definition. */
const sameDefinition = (revision: Record<string, unknown>, definition: CaseScenario) =>
  definitionKeys.every(key => JSON.stringify(revision[key] ?? (key === 'tags' ? [] : null)) === JSON.stringify(definition[key]));

/** The newest registered revision of a case that is exactly its current definition, or null when the case is not synced. */
export function registeredRevision(registry: readonly { id: string; revision: number }[], definition: CaseScenario): number | null {
  const match = registry.filter(entry => entry.id === definition.id && sameDefinition(entry as Record<string, unknown>, definition)).sort((a, b) => b.revision - a.revision)[0];
  return match?.revision ?? null;
}

export type Api = (path: string, data?: unknown, requestId?: string) => Promise<any>;
export interface SyncResult { id: string; revision: number; change: 'created' | 'revised' | 'unchanged' }

/**
 * Register every case as a scenario revision through the existing registry (`POST /api/scenarios`,
 * an operator's command). A case whose newest revision already matches is left alone; any other is
 * published on top of the newest revision, so the registry refuses a concurrent edit rather than
 * losing it, and earlier revisions — and the proofs that pin them — stay as they were.
 */
export async function syncCases(api: Api, cases: readonly CaseFile[]): Promise<SyncResult[]> {
  const registry: { id: string; revision: number }[] = await api('scenarios');
  const results: SyncResult[] = [];
  for (const entry of cases) {
    const definition = scenarioDefinition(entry);
    const latest = registry.filter(scenario => scenario.id === definition.id).sort((a, b) => b.revision - a.revision)[0];
    if (latest && sameDefinition(latest as Record<string, unknown>, definition)) { results.push({ id: definition.id, revision: latest.revision, change: 'unchanged' }); continue; }
    const published = await api('scenarios', { ...definition, expectedRevision: latest?.revision ?? 0 }, `e2e-sync:${definition.id}:${(latest?.revision ?? 0) + 1}`);
    results.push({ id: definition.id, revision: published.revision, change: latest ? 'revised' : 'created' });
  }
  return results;
}

/**
 * The release contract (GY-1378), `e2e/contract.json`: every required customer outcome, the
 * criteria a customer would state it by, and the cases that prove it. An outcome id becomes a
 * ledger tag segment (`rc-hold/OUTCOME/…`), so it follows the case id rule. A case may prove several
 * outcomes; the contract binds only required cases, so nothing optional ever holds a release.
 */
export const contractSchema = z.object({
  outcomes: z.array(z.object({
    id: caseId, title: z.string().min(1).max(200),
    criteria: z.array(text).max(20).default([]),
    cases: z.array(caseId).min(1).max(50),
  }).strict()).min(1).max(100),
}).strict().superRefine((contract, context) => {
  contract.outcomes.forEach((outcome, index) => {
    if (contract.outcomes.findIndex(other => other.id === outcome.id) !== index) context.addIssue({ code: 'custom', path: ['outcomes', index, 'id'], message: `outcome ${outcome.id} is declared twice` });
    if (new Set(outcome.cases).size !== outcome.cases.length) context.addIssue({ code: 'custom', path: ['outcomes', index, 'cases'], message: `outcome ${outcome.id} binds a case twice` });
  });
});
export type ReleaseContract = z.infer<typeof contractSchema>;

