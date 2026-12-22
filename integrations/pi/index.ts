import { realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { autonomyContract } from '../../src/autonomy';

/**
 * The Mainworks Pi extension (GY-169). A Pi session Mainworks starts through its headless runner
 * (src/runner/pi.ts) loads this and nothing else. It gives the agent Mainworks's actions as typed
 * tools, so the session's result is a validated tool call rather than prose; it puts the autonomy
 * contract in the session's system prompt; and it guards the one class of command a session must
 * never run blindly. Nothing here asks a person anything: there is no UI call anywhere in this
 * file, and a refused call returns its reason to the agent so it retries safely.
 *
 * `MAINWORKS_PI_ROLE=producer` selects the proof tool; unset, the producer is assumed.
 * The tools submit nothing to the control plane themselves: the runner hands the validated payload
 * to the loop, which applies it through the same routes a terminal session uses, and the gates
 * decide. The extension is self-contained apart from the one contract text it shares with every
 * other launched session.
 */

// ---- A minimal Pi extension surface: only what this extension uses ----------------------------
export interface ToolResult { content: { type: 'text'; text: string }[]; details: unknown; terminate?: boolean }
export interface ToolDefinition { name: string; label: string; description: string; promptSnippet?: string; parameters: JsonSchema; execute: (callId: string, params: any) => Promise<ToolResult> }
export interface ExtensionApi {
  registerTool(tool: ToolDefinition): void;
  on(event: string, handler: (event: any, ctx: any) => unknown): unknown;
}

// ---- Tool schemas and their validation -------------------------------------------------------
export type JsonSchema = { type: 'object' | 'string' | 'boolean' | 'integer' | 'number' | 'array'; description?: string; properties?: Record<string, JsonSchema>; required?: string[];
  additionalProperties?: boolean; enum?: readonly string[]; minLength?: number; maxLength?: number; pattern?: string; minimum?: number; maximum?: number; items?: JsonSchema; minItems?: number; maxItems?: number };

const text = (maxLength: number, description: string): JsonSchema => ({ type: 'string', minLength: 1, maxLength, description });
const sha = (description: string): JsonSchema => ({ type: 'string', pattern: '^[0-9a-fA-F]{40}$', description });
const count = (description: string): JsonSchema => ({ type: 'integer', minimum: 0, description });
export const evidenceParameters: JsonSchema = {
  type: 'object', additionalProperties: false, required: ['proof', 'sha', 'baseSha', 'policyRevision', 'result', 'executed', 'skipped', 'exercise'],
  properties: {
    proof: text(200, 'The proof id, such as unit:runner-pi-events'),
    sha: sha('The exact head you ran'), baseSha: sha('The exact base you were given'),
    policyRevision: { type: 'integer', minimum: 1, description: 'The policy revision you were given' },
    result: { type: 'string', enum: ['pass', 'fail'], description: 'pass only when every case ran and passed' },
    executed: count('The number of cases that actually ran'), skipped: count('The number of cases skipped'),
    exercise: { type: 'object', additionalProperties: false, required: ['behaviour', 'result', 'executed'], description: 'The same proof run against a tree with the criterion\'s behaviour removed',
      properties: { criterion: text(80, 'The criterion id, such as AC-1'), behaviour: text(300, 'The behaviour you removed'), result: { type: 'string', enum: ['pass', 'fail'] }, executed: count('Cases that ran against the stripped tree') } },
    environment: text(100, 'The runtime and how the result was produced'),
    scopeFiles: { type: 'array', minItems: 1, maxItems: 100, items: text(500, 'A path the proof depends on') },
  },
};

/** Every reason `value` does not match `schema`; empty when it does. */
export function schemaErrors(schema: JsonSchema, value: unknown, path = 'input'): string[] {
  const type = Array.isArray(value) ? 'array' : value === null ? 'null' : typeof value;
  if (schema.type === 'integer' ? !Number.isInteger(value) : schema.type !== type) return [`${path} must be ${schema.type === 'integer' ? 'an integer' : `a ${schema.type}`}`];
  const errors: string[] = [];
  if (typeof value === 'string') {
    if (schema.minLength !== undefined && value.trim().length < schema.minLength) errors.push(`${path} must not be empty`);
    if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path} must be at most ${schema.maxLength} characters`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${path} must match ${schema.pattern}`);
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${path} must be one of ${schema.enum.join(', ')}`);
  }
  if (typeof value === 'number' && schema.minimum !== undefined && value < schema.minimum) errors.push(`${path} must be at least ${schema.minimum}`);
  if (typeof value === 'number' && schema.maximum !== undefined && value > schema.maximum) errors.push(`${path} must be at most ${schema.maximum}`);
  if (Array.isArray(value)) {
    if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path} must have at least ${schema.minItems} entries`);
    if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path} must have at most ${schema.maxItems} entries`);
    if (schema.items) value.forEach((entry, index) => errors.push(...schemaErrors(schema.items!, entry, `${path}[${index}]`)));
  }
  if (type === 'object') {
    const record = value as Record<string, unknown>;
    for (const name of schema.required ?? []) if (record[name] === undefined) errors.push(`${path}.${name} is required`);
    for (const [name, entry] of Object.entries(record)) {
      const property = schema.properties?.[name];
      if (property) { if (entry !== undefined) errors.push(...schemaErrors(property, entry, `${path}.${name}`)); }
      else if (schema.additionalProperties === false) errors.push(`${path}.${name} is not a field of this tool`);
    }
  }
  return errors;
}

/** One accepted result per proof; the control plane independently validates every submission. */
export function mainworksTools(role: string | undefined = process.env.MAINWORKS_PI_ROLE): ToolDefinition[] {
  if (role && role !== 'producer') return [];
  const submitted = new Set<string>();
  const description = 'Submit one proof result on the exact head, base and policy revision, with its exercise run. Call once per proof, pass or fail.';
  return [{ name: 'mainworks_submit_evidence', label: 'Mainworks evidence', description, promptSnippet: description, parameters: evidenceParameters,
    async execute(_callId, params) {
      const errors = schemaErrors(evidenceParameters, params);
      if (errors.length) throw new Error(`mainworks_submit_evidence was not recorded: ${errors.join('; ')}. Correct the call and make it again.`);
      if (submitted.has(params.proof)) throw new Error(`mainworks_submit_evidence already recorded proof ${params.proof} in this session; the first submission stands`);
      submitted.add(params.proof);
      return { content: [{ type: 'text', text: `mainworks_submit_evidence recorded proof ${params.proof}. Mainworks applies it and its gates decide; do not repeat it.` }], details: params, terminate: false };
    } }];
}

// ---- The destructive-command guard -------------------------------------------------------------
export interface GuardContext { cwd: string; home?: string; sessionDirectories?: Iterable<string> }
export type GuardVerdict = { allow: true } | { allow: false; reason: string };

/** The end of a command substitution opened just before `start`: the index of its closing `)` (or backtick), honouring nesting and quotes. */
function substitutionEnd(line: string, start: number, backtick: boolean) {
  let depth = 0, quote: '"' | '\'' | null = null;
  for (let index = start; index < line.length; index++) {
    const char = line[index];
    if (quote === '\'') { if (char === '\'') quote = null; continue; }
    if (char === '\\') { index++; continue; }
    if (backtick) { if (char === '`') return index; continue; }
    if (quote === '"') { if (char === '"') quote = null; continue; }
    if (char === '\'' || char === '"') quote = char;
    else if (char === '(') depth++;
    else if (char === ')') { if (depth === 0) return index; depth--; }
  }
  return line.length;
}

/** A word of a shell line: its value as the shell would pass it, whether the shell would expand it, and the column it starts at on the line (GY-1653). */
type ShellWord = { value: string; dynamic: boolean; glob: boolean; at?: number };

/**
 * Split a shell line into the words of each simple command, honouring quotes; marks words whose
 * value the shell would expand. The body of every command substitution — `$(…)` or backticks,
 * quoted or not — is a command line of its own, so its commands are returned as segments too.
 * Each word records the column it starts at, counted on the whole line (`offset` places a nested body).
 */
function shellWords(line: string, offset = 0): ShellWord[][] {
  const segments: { words: ShellWord[] }[] = [{ words: [] }], nested: ShellWord[][] = [];
  let word: ShellWord | null = null, quote: '"' | '\'' | null = null, index = 0;
  const push = () => { if (word) segments.at(-1)!.words.push(word); word = null; };
  const current = () => word ??= { value: '', dynamic: false, glob: false, at: offset + index };
  const substitution = (index: number) => {
    const backtick = line[index] === '`', start = index + (backtick ? 1 : 2), end = substitutionEnd(line, start, backtick);
    nested.push(...shellWords(line.slice(start, end), offset + start));
    current().dynamic = true;
    current().value += line.slice(index, end + 1);
    return end;
  };
  for (; index < line.length; index++) {
    const char = line[index];
    if (quote === '\'') { if (char === '\'') quote = null; else current().value += char; continue; }
    if (quote === '"') {
      if (char === '"') quote = null;
      else if (char === '\\' && index + 1 < line.length) current().value += line[++index];
      else if (char === '`' || (char === '$' && line[index + 1] === '(')) index = substitution(index);
      else { if (char === '$') current().dynamic = true; current().value += char; }
      continue;
    }
    if (char === '\'' || char === '"') { quote = char; current(); continue; }
    if (char === '\\' && index + 1 < line.length) { current().value += line[++index]; continue; }
    if (char === '`' || (char === '$' && line[index + 1] === '(')) { index = substitution(index); continue; }
    if (/\s/.test(char) && char !== '\n') { push(); continue; }
    if (char === '\n' || char === ';' || char === '|' || char === '&' || char === '(' || char === ')') { push(); segments.push({ words: [] }); continue; }
    if (char === '$') current().dynamic = true;
    if ('*?[{'.includes(char)) current().glob = true;
    if (char === '~' && !word) current().dynamic = !line.slice(index + 1).match(/^(\/|\s|$)/);
    current().value += char;
  }
  push();
  return [...segments.map(segment => segment.words), ...nested].filter(words => words.length);
}

const inside = (path: string, directory: string) => { const rel = relative(directory, path); return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel); };
/** The path with every symbolic link it passes through resolved, as far as the path exists; a final component without a trailing slash is the link itself, as rm and mv treat it. */
function physical(path: string, trailingSlash: boolean) {
  const real = (entry: string): string => { try { return realpathSync(entry); } catch { const parent = dirname(entry); return parent === entry ? entry : join(real(parent), basename(entry)); } };
  return trailingSlash ? real(path) : join(real(dirname(path)), basename(path));
}
/** Words that open or continue a compound command: the simple command starts after them. */
const reserved = new Set(['!', '{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'coproc']);
/**
 * Programs that run the command after them, with the options of each that take a separate
 * argument and how many plain arguments come before the command (timeout's duration, flock's file).
 */
const wrappers = new Map<string, { arguments?: string[]; positional?: number }>([
  ['sudo', { arguments: ['-u', '-g', '-h', '-p', '-C', '-D', '-R', '-T', '-U', '-r', '-t', '--user', '--group', '--host', '--prompt', '--chdir', '--chroot', '--close-from', '--other-user', '--role', '--type', '--command-timeout'] }],
  ['doas', { arguments: ['-u', '-C'] }], ['command', {}], ['builtin', {}], ['nohup', {}], ['setsid', {}], ['unbuffer', {}], ['chronic', {}],
  ['time', { arguments: ['-f', '-o', '--format', '--output'] }], ['exec', { arguments: ['-a'] }],
  ['env', { arguments: ['-u', '-C', '--unset', '--chdir'] }], ['nice', { arguments: ['-n', '--adjustment'] }],
  ['ionice', { arguments: ['-c', '-n', '-p', '-P', '-u', '--class', '--classdata'] }], ['stdbuf', { arguments: ['-i', '-o', '-e', '--input', '--output', '--error'] }],
  ['timeout', { arguments: ['-s', '-k', '--signal', '--kill-after'], positional: 1 }], ['chrt', { positional: 1 }], ['taskset', { positional: 1 }],
  ['flock', { arguments: ['-w', '-E', '--timeout', '--conflict-exit-code'], positional: 1 }],
]);
const indirect = new Set(['xargs', 'eval', 'bash', 'sh', 'zsh', 'dash', 'find', 'parallel', 'watch', 'su', 'runuser', 'script']);
const assignment = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** The index of the word that names the simple command a segment runs, past reserved words, assignments and wrappers with their options and arguments, and whether a wrapper was passed. */
function commandIndex(words: ShellWord[]) {
  let index = 0, wrapped = false;
  for (;;) {
    while (index < words.length && (reserved.has(words[index].value) || assignment.test(words[index].value))) index++;
    const wrapper = wrappers.get(words[index]?.value.split('/').pop() ?? '');
    if (!wrapper) return { index, wrapped };
    wrapped = true;
    index++;
    let positional = wrapper.positional ?? 0;
    while (index < words.length) {
      const value = words[index].value;
      if (value === '--') { index++; break; }
      if (value.startsWith('-') && value.length > 1) { index += wrapper.arguments?.includes(value) ? 2 : 1; continue; }
      if (assignment.test(value)) { index++; continue; }
      if (positional > 0) { positional--; index++; continue; }
      break;
    }
    while (positional-- > 0 && index < words.length) index++;
  }
}

/**
 * Whether a bash command may run. rm and mv are refused when a target is a glob, a variable or
 * any other expansion, a path that cannot be resolved statically, or a path outside the worktree
 * — except inside a directory this session created with mktemp. A command that runs rm or mv
 * through another program (xargs, eval, sh -c, find -exec) is refused too, since its targets are
 * not on the line. The reason says what to do instead.
 */
export function guardCommand(command: string, context: GuardContext): GuardVerdict {
  const home = context.home ?? homedir(), worktree = physical(resolve(context.cwd), true), sessions = [...(context.sessionDirectories ?? [])].map(entry => physical(resolve(entry), true));
  const retry = `Retry with each target spelled out as a literal path inside the worktree ${worktree}${sessions.length ? ` or inside your mktemp directory ${sessions.join(', ')}` : ' or inside a directory you created with mktemp -d'}.`;
  let cwd: string | null = worktree;
  for (const words of shellWords(command)) {
    const { index, wrapped } = commandIndex(words);
    const name = words[index]?.value.split('/').pop() ?? '';
    if (name === 'cd') { const target = words[index + 1]; cwd = target && !target.dynamic && !target.glob && cwd ? resolve(cwd, target.value.replace(/^~(?=\/|$)/, home)) : null; continue; }
    if (indirect.has(name) && words.slice(index + 1).some(entry => /(^|\/|\s)(rm|mv)(\s|$)/.test(entry.value)))
      return { allow: false, reason: `Mainworks refused this command: it runs rm or mv through ${name}, so its targets cannot be checked. Run rm or mv directly. ${retry}` };
    // A wrapper whose arguments were not recognised could hide rm or mv behind them: refuse rather than guess.
    if (wrapped && name !== 'rm' && name !== 'mv' && words.slice(index + 1).some(entry => /^(rm|mv)$/.test(entry.value.split('/').pop() ?? '')))
      return { allow: false, reason: `Mainworks refused this command: it runs rm or mv behind ${words[0].value} with arguments Mainworks cannot parse, so its targets cannot be checked. Run rm or mv directly. ${retry}` };
    if (name !== 'rm' && name !== 'mv') continue;
    let options = true, redirect = false;
    for (const target of words.slice(index + 1)) {
      // A redirection is the shell's, not a target: `2>/dev/null`, or `>` and the word after it.
      if (redirect) { redirect = false; continue; }
      if (/^\d*(>>?|<)&?$/.test(target.value)) { redirect = true; continue; }
      if (/^\d*(>>?|<)/.test(target.value)) continue;
      if (options && target.value === '--') { options = false; continue; }
      if (options && target.value.startsWith('-') && !target.dynamic) continue;
      if (target.dynamic) return { allow: false, reason: `Mainworks refused this command: ${name} target "${target.value}" is a variable or expansion whose value cannot be checked before it runs. ${retry}` };
      if (target.glob) return { allow: false, reason: `Mainworks refused this command: ${name} target "${target.value}" is a glob whose matches cannot be checked before it runs. ${retry}` };
      if (!cwd && !isAbsolute(target.value) && !target.value.startsWith('~')) return { allow: false, reason: `Mainworks refused this command: ${name} target "${target.value}" is relative to a directory changed through an expansion, so it cannot be resolved. ${retry}` };
      const lexical = resolve(cwd ?? worktree, target.value.replace(/^~(?=\/|$)/, home));
      // Resolve symbolic links too: `rm -rf link/` on a link to a directory outside deletes outside.
      const path = physical(lexical, /\/\.?$/.test(target.value));
      if (sessions.some(directory => path === directory || inside(path, directory))) continue;
      if (!inside(path, worktree)) return { allow: false, reason: `Mainworks refused this command: ${name} target "${target.value}" resolves to ${path}, outside the worktree. ${retry}` };
    }
  }
  return { allow: true };
}

/**
 * GNU mktemp's options, parsed as mktemp parses them (GY-564): whether it creates a directory,
 * whether it creates anything at all, and the directory a `-p`/`--tmpdir` names. An option it does
 * not take, or more than one template, is `null` — a line nobody can say mktemp made.
 */
export function mktempOptions(words: string[]): { directory: boolean; dryRun: boolean; parent: string | null } | null {
  let directory = false, dryRun = false, parent: string | null = null, templates = 0, options = true;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    if (options && word === '--') { options = false; continue; }
    if (options && word.startsWith('--')) {
      const [name, value] = word.includes('=') ? [word.slice(0, word.indexOf('=')), word.slice(word.indexOf('=') + 1)] : [word, null];
      if (name === '--directory') directory = true;
      else if (name === '--dry-run') dryRun = true;
      else if (name === '--quiet') { /* no effect on what is created */ }
      else if (name === '--tmpdir') parent = value;
      else if (name === '--suffix') { if (value === null) index++; }
      else return null;
      continue;
    }
    if (options && word.startsWith('-') && word.length > 1) {
      for (let at = 1; at < word.length; at++) {
        const flag = word[at];
        if (flag === 'd') directory = true;
        else if (flag === 'u') dryRun = true;
        else if (flag === 'q' || flag === 't') { /* quiet; template under the temporary root */ }
        else if (flag === 'p') { parent = word.slice(at + 1) || words[++index] || null; if (parent === null) return null; break; }
        else return null;
      }
      continue;
    }
    if (++templates > 1) return null;
  }
  return { directory, dryRun, parent };
}

/**
 * The directory a `mktemp -d` call printed. Only a command that is nothing but that one mktemp
 * invocation counts, and only its single line of output (GY-391): a line a second command printed
 * beside it (`mktemp -d && ls -d /tmp/*`) is not a directory the session created. The line is kept
 * only when it is a real directory under the temporary root and, when `-p`/`--tmpdir` names a
 * parent, under that parent — a `--tmpdir` template may carry slashes and mktemp creates only its
 * final component, so an existing parent can hold it at any depth (GY-564).
 */
export function mktempDirectories(command: string, output: string, root = tmpdir()): string[] {
  const segments = shellWords(command);
  if (segments.length !== 1) return [];
  const [program, ...words] = segments[0];
  if (program.dynamic || program.value.split('/').pop() !== 'mktemp' || words.some(word => word.dynamic || word.glob)) return [];
  const options = mktempOptions(words.map(word => word.value));
  if (!options?.directory || options.dryRun) return [];
  const lines = output.split('\n').map(line => line.trim()).filter(Boolean);
  if (lines.length !== 1) return [];
  const [line] = lines, base = resolve(root);
  if (!isAbsolute(line) || !inside(resolve(line), base) || resolve(line).split(sep).includes('..')) return [];
  if (options.parent && (!isAbsolute(options.parent) || !inside(resolve(line), resolve(options.parent)))) return [];
  try { return statSync(line).isDirectory() ? [line] : []; } catch { return []; }
}

// ---- The extension -----------------------------------------------------------------------------
/** The section Mainworks adds to every Pi session's system prompt. */
export const systemPromptSection = `${autonomyContract} You run headless: nobody reads this session while it runs and nothing you print reaches a person. Your answer is the Mainworks tool call your request names, and nothing else counts as an answer. When a command is refused, read the reason and retry safely; never wait for anyone.`;

const outputText = (event: any) => [event?.content, event?.result?.content].flatMap(content => Array.isArray(content) ? content : []).map(part => part?.type === 'text' ? String(part.text ?? '') : '').join('\n');

export default function mainworks(pi: ExtensionApi) {
  const sessionDirectories = new Set<string>();
  for (const tool of mainworksTools()) pi.registerTool(tool);
  pi.on('before_agent_start', event => {
    const options = event?.systemPromptOptions;
    if (options?.sections) options.sections.mainworks_autonomy = systemPromptSection;
    else if (typeof event?.systemPrompt === 'string') return { systemPrompt: `${event.systemPrompt}\n\n${systemPromptSection}` };
    return undefined;
  });
  pi.on('tool_call', (event, ctx) => {
    const tool = String(event?.toolName ?? '');
    if (tool !== 'bash') return undefined;
    const command = String(event.input?.command ?? '');
    const context = { cwd: ctx?.cwd ?? process.cwd(), sessionDirectories };
    const verdict = guardCommand(command, context);
    return verdict.allow ? undefined : { block: true, reason: verdict.reason };
  });
  pi.on('tool_result', event => {
    if (event?.toolName !== 'bash' || event?.isError) return undefined;
    for (const directory of mktempDirectories(String(event.input?.command ?? ''), outputText(event))) sessionDirectories.add(directory);
    return undefined;
  });
}
