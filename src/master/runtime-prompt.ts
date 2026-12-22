// Concern: what a blocked or stopped session's runtime shows — its prompts and its provider limit notices — and the loop's answer.
import { exhaustionNoticeLabelWords, exhaustionNoticeMaxLength, exhaustionTailLines, limitSignalReset, parseResetTime, type ExhaustionSignal } from '../model/capacity.js';
import { exhaustionTail, outOfCreditsScreen } from '../exhaustion-screen.js';
import { providerUsageErrors, runtimeAdapter } from './runtimes.js';
/**
 * A runtime's own safety prompt, read off a blocked session's screen (GY-197).
 *
 * Runtimes keep some prompts beyond every approval flag they take — Claude Code asks before an
 * `rm` whose target it cannot resolve even under `--dangerously-skip-permissions` — and a session
 * that stops on one waits for a person no one will be. The loop answers the shapes it knows with
 * the answer that does nothing: a Yes/No (or proceed/cancel) menu whose "yes" runs a destructive
 * command is declined, and the session is then told how to carry on without that command. A
 * permission menu whose "yes" grants the runtime something (OpenCode's Access external directory,
 * with its Allow once / Always allow / Reject options, GY-2959) is `permission`: the safe answer
 * is the same decline — Reject leaves the worker inside its worktree — so its reject key is the
 * loop's answer. A runtime's folder-trust dialog is `folder-trust`: the loop never answers it
 * (consent-prompt.ts), it relaunches the session, whose launch records the folder's trust before
 * the runtime starts (GY-1304). Claude's usage-limit menu is `usage-limit`: the account is spent,
 * the loop never chooses on it (one choice spends money, which only a person may do) and fails
 * the session over instead (GY-1566). Any other prompt is `unknown`, and the loop ends the
 * attempt on it rather than waiting.
 */
export interface RuntimePrompt {
  /**
   * `destructive-command` and `permission` are known shapes with a safe decline; `folder-trust` is a
   * runtime's folder-trust dialog, which the loop answers by relaunching; `usage-limit` is Claude's
   * menu on a spent account, which the loop answers by failing the session over; `unknown` is
   * everything else a blocked screen shows.
   */
  kind: 'destructive-command' | 'permission' | 'folder-trust' | 'usage-limit' | 'unknown';
  /** The prompt's own words, collapsed to one line and bounded, as the record quotes it. */
  text: string;
  /** The keys that choose the non-destructive answer, and that answer's label; null for an unknown prompt. */
  keys: string[] | null; answer: string | null;
  /** A `usage-limit` menu's exhaustion: the provider's notice above it and the reset time parsed from it. */
  exhaustion?: ExhaustionSignal;
}
export const runtimePromptTextLimit = 400;
/** A numbered menu option, inside a dialog's box borders or not. */
const menuOption = /^[\s│┃║]*(?:[❯>›▶→]\s*)?(\d)[.)]\s+(.+?)\s*[│┃║]?\s*$/;
const affirmative = /^(?:yes|proceed|continue|allow|run|approve)\b/i, negative = /^(?:no|cancel|deny|decline|reject|abort)\b/i;
/** The runtime's own words for a prompt whose "yes" cannot be taken back. */
const runtimeWarning = /\b(?:dangerous|destructive|irreversible|cannot be undone|permanently (?:delete|remove))/i;
/**
 * A command the prompt shows, classified by its verb at a command position (the start of a line,
 * after `(`, `;`, `&&`, `|`, a backtick, `$(`, `sudo` or `xargs`): a deletion, move or overwrite,
 * or a git command that discards work (GY-223) — including `find … -delete`, `git rm` and
 * `rsync --delete` (GY-472). A word such as "remove" or "force" in the prompt's prose does not
 * make it destructive; the command it would run does.
 */
const destructiveCommand = /(?:^|[;&|(`]|\$\(|\bsudo\s+|\bxargs\s+(?:-\S+\s+)*)\s*(?:(?:rm|rmdir|unlink|shred|mv|truncate|dd)\s|find\s[^;&|]*\s-delete\b|rsync\s[^;&|]*--(?:delete|remove-source-files)\b|git\s+(?:rm\s|clean\b|reset\s+--hard\b|push\b.*(?:--force\b|\s-f\b)|branch\s+-D\b|checkout\s+--\s))/i;
/**
 * A shell redirect that truncates a file: a lone `>` (or `>|`, `2>`, `&>`) after a word and a
 * space, onto a target that names a file — a path with a `/` or a name with an extension. An
 * append (`>>`), a descriptor duplication (`2>&1`), `/dev/null`, an arrow (`->`) and a comparison
 * such as `x > 5.0` are not overwrites.
 */
const overwriteRedirect = /\S\s+[0-9&]?>\|?(?![>&])\s*["']?(?!\/dev\/null\b)[\w~.$\/-]*(?:\/|\.[A-Za-z]\w*)/;
/** A command's own confirmation, such as `rm: remove regular file 'x'?` or `mv: overwrite 'y'?`. */
const commandConfirmation = /^(?:rm|rmdir|unlink|shred|mv|cp):\s/i;
/** Box borders, bullets and a shell's `$` before a command on a runtime's screen. */
const screenFrame = /^[\s│┃║╎┆>$●⎿•]+/;
/** Whether a prompt's "yes" is destructive: the runtime says so, or a command it shows is one. */
export function destructivePrompt(lines: string[]) {
  if (runtimeWarning.test(lines.join(' '))) return true;
  return lines.some(entry => { const line = entry.replace(screenFrame, ''); return destructiveCommand.test(line) || commandConfirmation.test(line) || overwriteRedirect.test(line); });
}
/**
 * The trust option of a runtime's folder-trust dialog, numbered or arrow-selected: Claude Code and
 * Antigravity both label it "Yes, I trust this folder", and a screen read may draw the menu
 * unnumbered with "No, exit" first (`❯ No, exit` / `Yes, I trust this folder`). Codex labels it
 * "Trust and continue" under "Trust this folder?" (`› 1. Trust and continue` / `2. Quit`, GY-1306).
 */
const folderTrustOption = /^[\s│┃║]*(?:[❯>›▶→]\s*)?(?:\d[.)]\s+)?(?:Yes,? I trust this (?:folder|project|workspace)|Trust and continue)\b/i;
/** How far above the screen's bottom a folder-trust option may sit: its menu, then a key hint below it. */
const folderTrustLines = 4;
const collapse = (lines: string[]) => {
  const text = lines.map(entry => entry.replace(/\s+/g, ' ').trim()).filter(Boolean).join(' / ');
  return text.length > runtimePromptTextLimit ? `${text.slice(0, runtimePromptTextLimit - 1)}…` : text;
};
/**
 * Claude's usage-limit menu (GY-1566). On a spent account Claude Code prints its limit notice
 * (`You've hit your weekly limit · resets Oct 10, 10pm (America/Los_Angeles)`) and then asks
 * `What do you want to do?` — `1. Stop and wait for limit to reset`, `2. Wait here, then continue
 * automatically at …`, `3. Switch to usage credits` (later `Add funds to continue with usage
 * credits`) — and the session, blocked rather than stopped, holds its lease for as long as nobody answers. The menu is the runtime's own dialog:
 * its question directly above, its stop-and-wait choice beside a wait or credits choice, its cursor
 * on a choice and its key hint below, the last thing on the screen. An agent's prose about a quota,
 * even one quoting the notice, the question and the choices, has no cursor or key hint, so it is
 * never read as this menu.
 */
const limitMenuQuestion = /^What do you want to do\?$/i;
const limitMenuStop = /^Stop and wait\b.*\blimit\b/i;
const limitMenuWait = /^Wait here\b.*\bcontinue automatically\b/i;
const limitMenuCredits = /\b(?:usage credits|extra usage|add funds)\b/i;
/** How far above the menu its limit notice may sit: the notice, its hint line, a blank and the question. */
const limitMenuNoticeLines = 12;
/** What only the runtime draws around its menu: the selection cursor on a choice, and its key hint below. */
const limitMenuCursor = /^[\s│┃║]*[❯>›▶→]/, limitMenuHint = /\bEnter to confirm\b|\bEsc to cancel\b/i;
function usageLimitMenu(above: string[], options: { number: string; label: string }[], drawn: string[], below: string[], now: number): ExhaustionSignal | null {
  const frameless = (entry: string) => entry.replace(/^[^A-Za-z0-9]+/, '').replace(/[│┃|]\s*$/, '').trim().replace(/\s{2,}/g, ' ');
  if (below.length > 2 || !options.some(option => limitMenuStop.test(option.label))) return null;
  // An agent quoting the question, its choices and even the notice is not the dialog: the runtime's own cursor and key hint must be there.
  if (!drawn.some(entry => limitMenuCursor.test(entry)) || !below.some(entry => limitMenuHint.test(entry))) return null;
  if (!options.some(option => limitMenuWait.test(option.label) || limitMenuCredits.test(option.label))) return null;
  const lines = above.slice(-limitMenuNoticeLines).map(frameless).filter(Boolean);
  if (!limitMenuQuestion.test(lines.at(-1) ?? '')) return null;
  // The menu vouches for the notice above it, so the notice need not lead its line here.
  const claude = runtimeLimitNotices('claude');
  const noticeAt = (line: string) => Math.min(...claude.map(pattern => pattern.exec(line)?.index ?? Infinity));
  const found = [...lines].reverse().find(line => line.length <= exhaustionNoticeMaxLength && noticeAt(line) < Infinity);
  // The notice as the provider wrote it, without the label the runtime drew in front of it.
  const notice = found ? found.slice(noticeAt(found)) : undefined;
  // The wait choice names the same reset ("continue automatically at Oct 10, 10pm") when the notice does not.
  const waitChoice = options.find(option => limitMenuWait.test(option.label))?.label.replace(/^.*?\bcontinue automatically\b\s*(?:at|on)?\s*/i, 'resets ');
  const resetsAt = (notice ? parseResetTime(notice, now) : null) ?? (waitChoice ? parseResetTime(waitChoice, now) : null);
  return { reason: (notice ?? `Claude's usage-limit menu: ${lines.at(-1)}`).slice(0, 300), resetsAt };
}

/**
 * The prompt a blocked session's screen shows. Only the bottom of the screen is read — the last
 * menu on it and the lines just above that menu — so a command the session ran earlier and that
 * scrolled up cannot make the current prompt look destructive. Null when there is no screen.
 */
export function classifyRuntimePrompt(screen: string | null | undefined, now = Date.now()): RuntimePrompt | null {
  if (screen === null || screen === undefined) return null;
  const lines = screen.split('\n').map(entry => entry.replace(/\u001b\[[0-9;]*[A-Za-z]/g, '').trimEnd());
  const filled = lines.map((entry, index) => ({ entry, index })).filter(({ entry }) => entry.trim());
  if (!filled.length) return null;
  // A folder-trust dialog is the last thing drawn: its trust option within the bottom few lines.
  if (filled.slice(-folderTrustLines).some(({ entry }) => folderTrustOption.test(entry))) return { kind: 'folder-trust', text: collapse(filled.slice(-folderTrustLines - 4).map(({ entry }) => entry)), keys: null, answer: null };
  // The last run of numbered options is the prompt's menu; the prompt is the lines above it.
  let end = -1;
  for (let at = filled.length - 1; at >= 0; at--) if (menuOption.test(filled[at].entry)) { end = at; break; }
  if (end >= 0) {
    let start = end;
    while (start > 0 && menuOption.test(filled[start - 1].entry)) start--;
    const options = filled.slice(start, end + 1).map(({ entry }) => { const [, number, label] = menuOption.exec(entry)!; return { number, label }; });
    const question = filled.slice(Math.max(0, start - 8), start).map(({ entry }) => entry);
    const text = collapse([...question, ...options.map(option => `${option.number}. ${option.label}`)]);
    // Claude's usage-limit menu is never answered: its choices wait on the spent account or spend money.
    const entries = (from: number, to?: number) => filled.slice(from, to).map(({ entry }) => entry);
    const exhaustion = usageLimitMenu(entries(0, start), options, entries(start, end + 1), entries(end + 1), now);
    if (exhaustion) return { kind: 'usage-limit', text, keys: null, answer: null, exhaustion };
    const yes = options.find(option => affirmative.test(option.label)), no = options.find(option => negative.test(option.label));
    if (yes && no && destructivePrompt(question)) return { kind: 'destructive-command', text, keys: [no.number], answer: `${no.number}. ${no.label}` };
    // A permission menu grants the runtime something; the decline keeps the session where it is.
    if (yes && no) return { kind: 'permission', text, keys: [no.number], answer: `${no.number}. ${no.label}` };
    return { kind: 'unknown', text, keys: null, answer: null };
  }
  const tail = filled.slice(-4).map(({ entry }) => entry);
  // An inline yes/no question, such as `Proceed? [y/N]`, is declined with `n`.
  if (/[[(]\s*y(?:es)?\s*\/\s*n(?:o)?\s*[\])]/i.test(tail.at(-1) ?? '') && destructivePrompt(tail)) return { kind: 'destructive-command', text: collapse(tail), keys: ['n', 'Enter'], answer: 'n' };
  return { kind: 'unknown', text: collapse(tail), keys: null, answer: null };
}

// ---------------------------------------------------------------------------
// What a stopped session's output must say before the loop reads it as its provider saying the
// account is spent (GY-421). Only the runtimes' own provider-authored limit notices count —
// Claude's "You've hit your … limit · resets …", Codex's usage-limit banner, the provider APIs'
// 429 usage error — and never free text the agent itself wrote: GY-402's epoch 2 was failed over
// on its own narration "tmp disk quota is exhausted (a known local issue)…", an account with 86%
// of its window left, because a generic quota-exhausted pattern matched the prose about a disk.
// Each runtime is matched against its own catalog, and a runtime with no catalog of its own
// against the usage errors the provider APIs return, which every runtime's output can carry. The
// line scan is detectExhaustion's (the tail only, the notice leading its line behind at most
// `exhaustionNoticeLabelWords` words of label); the catalogs replace its generic list wherever a
// session is being judged mid-work.
// ---------------------------------------------------------------------------

/** The notices a session on `runtime` is judged against; an unnamed runtime gets the shared provider errors. */
const runtimeLimitNotices = (runtime: string | null | undefined): readonly RegExp[] => runtimeAdapter(runtime)?.limitNotices ?? providerUsageErrors;

/** The label a runtime draws in front of a provider error — `Error:`, `API Error:`, `Error code: 429 -` — which is not the agent's voice. */
const severityLabel = /^(?:\[[^\]]*\]\s*)?(?:api\s+)?error(?:\s+code)?\s*[:#]?\s*(?:\d{3}\s*)?[-–—:]*\s*/i;

/** A zone-less calendar wall clock, matched only where the reset parser would read one without a zone: not beside a zone the provider did name (`… 08:27:35 UTC`, `…T08:27:35+08:00`) and not the truncated head of a longer time (`08:27:35` must never become `08:27Z:35`). */
const zonelessWallClock = /(\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?)(?!\d|[.:]\d|\s*(?:Z|UTC|[+-]\d{2}:?\d{2}))/g;
/** Whether a notice names its zone in parentheses (`… 08:27:35 (America/Los_Angeles)`): the reset parser reads the wall clock in that zone, so the Beijing default must not override it. The same shape and validity test as the parser's own. */
function namesZone(text: string): boolean {
  const zone = /\(\s*([A-Za-z]+(?:\/[A-Za-z0-9_+-]+)+|UTC)\s*\)/.exec(text)?.[1];
  if (!zone) return false;
  try { new Intl.DateTimeFormat('en-US', { timeZone: zone }); return true; } catch { return false; }
}
/**
 * Whether the tail of a stopped session's output is `runtime`'s provider saying the account is
 * spent. The same tail, lead-of-line and reset-time rules as `detectExhaustion`, matched against
 * the runtime's own provider-authored notices instead of generic quota wording, so a worker's own
 * prose about a quota — a disk's, not the account's — is never a failover. A leading severity
 * label (the runtime's rendering of the provider's answer) is not counted as label words. A
 * runtime whose provider writes its reset without a zone has that wall clock read in UTC.
 */
export function detectRuntimeExhaustion(output: string, runtime: string | null | undefined, now: number): ExhaustionSignal | null {
  // A session blocked on Claude's usage-limit menu is spent, whatever stands around the notice (GY-1566).
  const menu = classifyRuntimePrompt(output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').slice(-exhaustionTailLines).join('\n'), now);
  // A menu whose notice names no readable reset takes the wording's default hold, as the scan's notices do (GY-2962).
  if (menu?.kind === 'usage-limit' && menu.exhaustion) return { ...menu.exhaustion, resetsAt: limitSignalReset(menu.exhaustion.reason, menu.exhaustion.resetsAt, now) };
  // So is one stopped on Claude Code's out-of-usage-credits screen (GY-1889): the runtime's own pair,
  // held for the bounded unknown-reset window, since the screen names no reset to wait for.
  const credits = outOfCreditsScreen(output);
  if (credits) return credits;
  const notices = runtimeLimitNotices(runtime);
  const lines = exhaustionTail(output);
  for (let index = lines.length - 1; index >= 0; index--) {
    // The banner, with what the terminal drew before it removed and its padding collapsed (as in findExhaustion).
    const line = lines[index].replace(/^[^A-Za-z0-9]+/, '').replace(severityLabel, '');
    if (line.length > exhaustionNoticeMaxLength) continue;
    const at = notices.map(notice => notice.exec(line)?.index ?? -1).filter(offset => offset >= 0);
    if (!at.length || (line.slice(0, Math.min(...at)).match(/\S+/g) ?? []).length > exhaustionNoticeLabelWords) continue;
    const context = [line, ...lines.slice(index + 1, index + 3)].join(' ');
    // The runtime's zone-less resets are its provider's UTC wall clock (GY-1817); every other shape parses as before.
    // A notice that names no reset at all — Z.AI's 429 rate-limit envelope — is held for the envelope's own default (GY-2943).
    return { reason: line.slice(0, 300), resetsAt: limitSignalReset(line, parseResetTime(runtimeAdapter(runtime)?.zonelessBeijingResets && !namesZone(context) ? context.replace(zonelessWallClock, '$1+08:00') : context, now), now) };
  }
  return null;
}
/**
 * A headless run's limit notice (GY-3389), read only from what the runtime itself said, never from an
 * assistant's message (GY-3457: a final reply quoting another account's limit text is work): the
 * error reply of its JSON report (`claude -p`'s usage-credits result, `is_error: true`), the message
 * of a JSON error event (OpenCode's `{"type":"error",…,"error":{"type":"provider.quota",…}}`, GY-3427),
 * and, for a run that failed (`ok` false), the tail it printed — such as OpenCode's bare Z.AI
 * `{"type":"provider.quota",…}` line or pi's `429 … 1310` error. A run that exited 0 was not stopped by
 * its provider, so its printed text is never read as a notice.
 */
export function detectHeadlessExhaustion(output: string, runtime: string | null | undefined, now: number, ok = false): ExhaustionSignal | null {
  const said = output.split('\n').flatMap(line => {
    let event: any;
    try { event = JSON.parse(line); } catch { return []; }
    const text = event?.type === 'result' && event.is_error === true ? event.result : event?.type === 'error' ? event.error?.message : null;
    return typeof text === 'string' ? [text] : [];
  });
  return (said.length ? detectRuntimeExhaustion(said.join('\n'), runtime, now) : null) ?? (ok ? null : detectRuntimeExhaustion(output, runtime, now));
}

/**
 * Each runtime's not-logged-in message, as its one-shot form prints it before exiting non-zero:
 * Cursor ("Authentication required. Please run 'agent login' first"), Claude Code ("Not logged in ·
 * Please run /login", "Invalid API key · Please run /login"), Codex ("Not logged in", "run codex
 * login"), OpenCode ("opencode auth login"), Pi ("No API key found") and Muse, which names the login
 * file it reads and found missing (`~/.config/muse/auth.json`, GY-3414) or says "missing meta
 * credentials: run `muse login`" (GY-3441).
 */
// GY-5072: Claude Code's lapsed OAuth login answers `Failed to authenticate` / `OAuth session (token) expired`.
const loginUnavailablePattern = /login home unreachable|login home token file .* is missing|no usable login|live session outside the lease|login home [^\n]+ answered (?:401|403|404|5\d\d)|is outside allowed login homes/i;
/** Whether TEXT says a session could not borrow a usable login from the login home (GY-5056); kept here so the watch supervisor reads it without loading the login home. */
export const isLoginUnavailableMessage = (text: string): boolean => loginUnavailablePattern.test(text);
const loggedOutMessage = /login expired|failed to authenticate|oauth (?:session|token) (?:has )?expired|authentication required|not logged in|not authenticated|please run .{0,20}login|(codex|agent|auth|muse) login|missing \w+ credentials|no api key found|\bauth\.json\b.{0,60}\b(?:does not exist|not found|is missing)\b|\b(?:no such file or directory|does not exist|not found)\b.{0,80}\bauth\.json\b/i;
// GY-5817: a runtime that cannot parse its login file (Codex: `failed to deserialize CLI auth`, `missing field \`refresh_token\``)
// may then say "Not logged in", though the login is valid; the parse error is the cause, never a sign-out.
const loginParseError = /\bfailed to (?:deserialize|parse)\b.{0,40}\bauth\b|\binvalid credential JSON\b|\bmissing field `\w+`|\binvalid ID token format\b/i;
/** The line of TEXT where a runtime says it could not parse its login file, or null. */
export function detectLoginParseError(text: string): string | null {
  const line = text.split('\n').map(line => line.trim()).find(line => loginParseError.test(line));
  return line ? line.slice(0, 300) : null;
}
/** The line of a failed run's output that says its account is not logged in, or null. Only short output is read: a login refusal is the whole of what the agent printed, never a line inside its work. */
export function detectLoggedOut(output: string): string | null {
  if (output.length > 4000 || detectLoginParseError(output)) return null;
  const line = output.split('\n').map(text => text.trim()).find(text => loggedOutMessage.test(text));
  return line ? line.slice(0, 300) : null;
}


/**
 * GY-5055: the line of a session's last output saying its shell or sandbox failed before running any
 * command (Muse: `bubblewrap setup failed before command execution: bwrap: Failed to make / slave`), or null.
 */
export function detectShellFailure(output: string): string | null {
  const rows = output.split('\n').map(text => text.trim()).filter(Boolean);
  // GY-5189: a JSON stream is read for what the runtime itself reported as an error (an error event or a
  // tool call that failed), never the agent's own text or the output of a command its shell did run.
  const json = rows.some(text => /^\{.*\}$/.test(text) && !!parsedRow(text));
  const lines = (json ? rows.flatMap(text => runtimeErrors(parsedRow(text))) : rows).slice(-20);
  // The sandbox's own error names the cause; the agent's summary of it is the fallback.
  const line = lines.find(text => /\b(?:bwrap|bubblewrap)\b.{0,120}\b(?:fail(?:ed)?|not permitted)\b/i.test(text))
    ?? lines.find(text => /\bsandbox (?:shell )?(?:is down|setup failed|failed to start)\b|\bshell (?:failed|could not start) before\b/i.test(text));
  return line ? line.replace(/^[-*•\s]+/u, '').slice(0, 300) : null;
}
const parsedRow = (text: string): any => { try { return JSON.parse(text); } catch { return null; } };
/** The lines a JSON stream row holds as the runtime's own error: OpenCode's failed tool, Codex's failed command, Claude's error tool result, any error event. */
function runtimeErrors(row: any): string[] {
  const texts = [
    /error/i.test(String(row?.type)) ? row.error?.message ?? row.error ?? row.message : null,
    row?.item?.type === 'error' ? row.item.message : null,
    // Codex's failed command: only its first line, where a shell that never started prints its error before any command output.
    row?.item?.type === 'command_execution' && row.item.status === 'failed' ? String(row.item.aggregated_output ?? '').trim().split('\n')[0] : null,
    row?.part?.state?.status === 'error' ? row.part.state.error : null,
    ...(Array.isArray(row?.message?.content) ? row.message.content : []).filter((part: any) => part?.type === 'tool_result' && part.is_error)
      .flatMap((part: any) => Array.isArray(part.content) ? part.content.map((entry: any) => entry?.text) : [part.content]),
  ];
  return texts.flatMap(text => typeof text === 'string' ? text.split('\n').map(line => line.trim()).filter(Boolean) : typeof text === 'object' && text ? [JSON.stringify(text)] : []);
}

/** Parse only a reset stated by this provider; a missing reset remains unknown. */
export const runtimeResetTime = (text: string, runtime: string, now: number) => parseResetTime(runtimeAdapter(runtime)?.zonelessBeijingResets && !namesZone(text) ? text.replace(zonelessWallClock, '$1+08:00') : text, now);

/** A pane's current login refusal, without its scrollback or terminal colour codes. */
export function detectPaneLoggedOut(output: string): ExhaustionSignal | null {
  const tail = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').split('\n').filter(line => line.trim()).slice(-12);
  if (detectLoginParseError(tail.join('\n'))) return null;
  const line = tail.map(line => line.trim().replace(/^[●✻❯>!⚠⎿■×✗\s]+/u, '').replace(/^error:\s*/i, '')).find(line =>
    /^(?:login expired|failed to authenticate|oauth (?:session|token) (?:has )?expired|not logged in|not authenticated|authentication required|invalid api key|please run .{0,20}login|no api key found|missing \w+ credentials)\b/i.test(line));
  const reason = line && detectLoggedOut(line);
  return reason ? { reason, resetsAt: null } : null;
}
