import { z } from 'zod';

/**
 * A runtime that stops on a first-run consent prompt (GY-130).
 *
 * A runtime's first launch in a fresh worktree can stop on a dialog before it reads its request:
 * Codex asks whether to trust hooks that are new or changed, Claude Code whether to trust the
 * folder, others whether to send telemetry. Herdr reports such a pane `idle`, which is also what a
 * started session looks like, so the launcher reads the pane's screen for the dialog itself rather
 * than taking the state on trust. A screen is a consent prompt only when it ends on one dialog that
 * asks one of these questions directly above a numbered choice — a session merely printing the
 * words (this item's own description quotes the dialog), or printing them above some unrelated
 * list, is not a menu waiting for a keystroke.
 *
 * The launcher answers a prompt only when a rule below names it, and only with the option the rule
 * picks off the screen by its label, never by a guessed number: the least-privilege answer, which
 * grants nothing — never one that trusts hooks, trusts a folder's settings, or leaves the sandbox.
 * A prompt that asks for a credential, a login or a payment is never answered, whatever else it
 * says. Every other prompt holds the session for a human, who has `consentHoldMs` to answer it
 * before the watch supervisor releases the slot. A runtime's own settings-suggestion dialog —
 * Claude Code's "We recommend compacting earlier" (GY-1872) — is answered with the not-now key its
 * own footer offers, which leaves every setting as it is; it is never answered by choosing one of
 * its options, any of which would change one.
 */
export type ConsentKind = 'hooks' | 'trust' | 'folder' | 'telemetry' | 'credential' | 'payment' | 'settings';
export interface ConsentRule {
  id: string;
  kind: ConsentKind;
  /** What the prompt asks, on the screen. */
  asks: RegExp;
  /** The least-privilege option, found on the screen by its label; its first group is the option's number. */
  choose: RegExp;
  /** The option chosen, as the documentation and the session's record name it. */
  answer: string;
}
export interface ConsentPrompt { kind: ConsentKind; text: string; rule: ConsentRule | null; keys: string[] | null;
  /** GY-5246: the repository settings file a folder-trust prompt says trusting would load (`.claude/settings.local.json`); such a prompt is never answered. */
  loads?: string }
export interface ConsentAnswer { rule: string; kind: ConsentKind; prompt: string; answer: string; keys: string[]; at: string }

/** The prompts the launcher answers by itself, and how. Nothing here grants hook execution or a sandbox escape. */
export const consentAnswers: ConsentRule[] = [
  { id: 'hooks-continue-untrusted', kind: 'hooks', asks: /hooks? (?:is|are) new or changed|hooks can run outside the sandbox/i,
    choose: /^\W*(\d)[.)]\s*Continue without trusting\b/im, answer: 'Continue without trusting (hooks do not run)' },
  { id: 'telemetry-decline', kind: 'telemetry', asks: /\b(?:telemetry|usage (?:data|statistics)|anonymous (?:usage|data)|crash reports?|analytics)\b/i,
    choose: /^\W*(\d)[.)]\s*(?:No\b|Don'?t\b|Do not\b|Decline\b|Opt[ -]out\b|Disable\b)/im, answer: 'Decline (nothing is sent)' },
];
/**
 * A runtime settings-suggestion dialog (GY-1872), Claude Code's "We recommend compacting earlier"
 * among them: the screen ends on an arrow-selected menu whose footer offers esc as "not now" (or
 * "to dismiss"). It is answered with that one key, read off the footer — never with an option of
 * the menu, any of which would change a setting. The dialog is known by that shape, not by its
 * question's words, so the rule's `asks` names the footer; detectConsentPrompt answers it from its
 * settings-suggestion branch, never from the numbered rules above, which choose an option by
 * number — and only when the footer ends on the screen's last line, so the same words quoted above an
 * ordinary prompt end on that prompt, not on a menu, and are never answered.
 */
const settingsSuggestionAnswer: ConsentRule = {
  id: 'settings-not-now', kind: 'settings',
  asks: /(?:↑|↓|arrow keys?)[^\n]*\besc\b[^a-z\n]{0,3}(?:not now|to dismiss)|\besc\b[^a-z\n]{0,3}(?:not now|to dismiss)[^\n]*(?:↑|↓|arrow keys?)/i,
  choose: /\b(esc)\b[^a-z\n]{0,3}(?:not now|to dismiss)/i,
  answer: 'Not now (settings unchanged)',
};
/**
 * GY-3336: the one folder-trust prompt the launcher answers itself — a session launched in the
 * install's own checkout, the folder the operator connected Mainworks to. The master session runs
 * there confined, its HOME a scratch home, so the trust record the launch wrote never reaches the
 * runtime and it stops at the dialog; the operator already chose that folder, so the launcher
 * accepts its "Yes" for that folder alone. It is never in the global allow-list: a trust prompt in
 * any other folder — a fresh worktree, a review checkout — still fails the launch naming it. And
 * it never answers a folder-trust prompt that says trusting loads a settings file (GY-5246):
 * detectConsentPrompt returns that one unanswered whatever rules it was given.
 */
export const ownCheckoutTrustAnswer: ConsentRule = {
  id: 'folder-trust-own-checkout', kind: 'folder',
  asks: /\btrust\b[^\n]*\b(?:folder|directory|workspace|project|files in)\b|\b(?:folder|directory|workspace)\b[^\n]*\btrust|\ballow\b[^\n]*\bwork in this (?:folder|directory)/i,
  choose: /^\W{0,4}(\d)[.)]\s*(?:Yes,\s*I trust (?:this|the) folder|Yes,\s*proceed)\b/im,
  answer: "Yes, I trust this folder (the install's own checkout)",
};
/** What a prompt asks, for every kind the launcher recognises, answered or not. */
const promptKinds: [ConsentKind, RegExp][] = [
  ['payment', /\b(?:payment|credit card|billing|purchase|subscribe|subscription|upgrade to|pay\b)/i],
  ['credential', /\b(?:password|passphrase|api[ -]?key|access token|sign in|log ?in|login|authenticate|authorization code)\b/i],
  ['hooks', /\bhooks?\b[^\n]*\b(?:trust|new or changed|outside the sandbox)|\btrust\b[^\n]*\bhooks?\b/i],
  ['folder', /\btrust\b[^\n]*\b(?:folder|directory|workspace|project|files in)\b|\b(?:folder|directory|workspace)\b[^\n]*\btrust|\ballow\b[^\n]*\bwork in this (?:folder|directory)/i],
  ['telemetry', consentAnswers[1].asks],
  ['trust', /\b(?:do you trust|trust (?:all|this|these)|untrusted)\b/i],
];
/**
 * A choice waiting for a keystroke: numbered (`1. Yes`, `› 2) No`), or a Yes/No option of an
 * arrow-selected menu, which Antigravity CLI draws unnumbered (`> Yes, I trust this folder`).
 */
const menuOption = /^\W{0,4}(?:\d[.)]\s+\S|(?:Yes|No)\b[,.]?(?:\s|$))/m;
/** The prompts that are never answered by anybody but a human, whatever rule would match them. */
const neverAnswered: ConsentKind[] = ['credential', 'payment'];
/** How much of the screen bottom a dialog is read from, and how much of it a record keeps. */
const consentScreenLines = 25;
const consentTextLimit = 400;

/**
 * The dialog the screen ends on: its last numbered menu, and the few lines just above it that ask
 * the question. A menu is options no more than one line apart (an option may carry a description
 * line); the dialog must be the last thing drawn, with at most `consentFooterLines` below its
 * last option (a key hint, a box border), and its question must sit within `consentQuestionLines`
 * of the first option. Words that ask a consent question elsewhere in the tail — output above an
 * unrelated numbered list, or a list printed long ago — are not a dialog waiting for a keystroke.
 */
const consentQuestionLines = 5;
const consentFooterLines = 2;
function trailingDialog(lines: string[]): { lines: string[]; question: string[] } | null {
  let last = -1;
  for (let index = lines.length - 1; index >= Math.max(0, lines.length - 1 - consentFooterLines); index--) if (menuOption.test(lines[index])) { last = index; break; }
  if (last < 0) return null;
  let first = last;
  for (let index = last - 1; index >= 0 && first - index <= 2; index--) if (menuOption.test(lines[index])) first = index;
  const question = lines.slice(Math.max(0, first - consentQuestionLines), first);
  return { lines: [...question, ...lines.slice(first, last + 1)], question };
}

/** A line the runtime draws as the session's own transcript (Claude Code's assistant and tool-result bullets), never part of a dialog below it. */
const transcriptLine = /^[●⏺⎿]/;
/** A line that is the session's own input prompt, never the wrapped tail of a dialog's footer. */
const inputPromptLine = /^[❯>]/;
/**
 * The settings-suggestion dialog the screen ends on (GY-1872): its footer — the screen's last
 * line, or the last `consentFooterLines` lines a narrow pane wrapped it onto (production's
 * "… enter confirm · esc not" / "now") — and the lines that ask its question, those within
 * `consentQuestionLines` above the footer and below the last transcript line among them; or null.
 * The footer must end on the screen's last line, and a wrapped footer must need that line to read
 * as one: a session that merely quotes the footer above its ordinary prompt ends on the prompt, not
 * on a menu, and is not a dialog waiting for a keystroke. The session's own output above the dialog
 * ("Implemented login handling") is not what the keystroke answers, so it is not read for a
 * credential or a payment.
 */
function trailingSettingsSuggestion(lines: string[]): { question: string[]; footer: string } | null {
  const last = lines.length - 1;
  if (last < 1 || inputPromptLine.test(lines[last])) return null;
  for (let size = 1; size <= Math.min(consentFooterLines, last); size += 1) {
    const start = last - size + 1, footer = lines.slice(start, last + 1).join(' ');
    if (!settingsSuggestionAnswer.asks.test(footer)) continue;
    // A footer complete above the last line is a quotation over whatever the last line is.
    if (size > 1 && settingsSuggestionAnswer.asks.test(lines.slice(start, last).join(' '))) return null;
    const window = lines.slice(Math.max(0, start - consentQuestionLines), start);
    return { question: window.slice(window.findLastIndex(line => transcriptLine.test(line)) + 1), footer };
  }
  return null;
}

/**
 * The settings-suggestion prompt (GY-1872) the screen ends on, or null: recognised by its footer
 * shape alone and answered with the one key the footer names. A question that asks for a
 * credential or a payment is never answered, whatever its footer offers.
 */
function settingsSuggestionPrompt(lines: string[]): ConsentPrompt | null {
  const dialog = trailingSettingsSuggestion(lines);
  if (!dialog) return null;
  const { question, footer } = dialog, shown = [...question, footer].join(' / ');
  const text = shown.length > consentTextLimit ? `${shown.slice(0, consentTextLimit - 1)}…` : shown;
  const asking = promptKinds.find(([kind, asks]) => (kind === 'credential' || kind === 'payment') && asks.test(`${question.join('\n')}\n${footer}`));
  if (asking) return { kind: asking[0], text, rule: null, keys: null };
  const key = settingsSuggestionAnswer.choose.exec(footer)?.[1];
  return { kind: 'settings', text, rule: key ? settingsSuggestionAnswer : null, keys: key ? [key] : null };
}

/**
 * The consent prompt on a pane's screen, or null when the screen is not stopped on one. `answers`
 * are the rules the launcher may answer with — the allow-list, plus the install's own checkout's
 * folder-trust rule for a launch that runs there (GY-3336).
 */
export function detectConsentPrompt(screen: string | null | undefined, answers: readonly ConsentRule[] = consentAnswers): ConsentPrompt | null {
  if (!screen) return null;
  const tail = screen.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-consentScreenLines);
  const dialog = trailingDialog(tail);
  if (!dialog) return settingsSuggestionPrompt(tail);
  const { lines } = dialog, asked = dialog.question.join('\n'), bottom = lines.join('\n');
  // The question decides the kind; the options only ever pick the answer. A question wrapped at a
  // narrow pane can start above the lines read for it — Claude Code 2.1's folder-trust dialog asks
  // "Is this a project you created or one you trust?" six lines above its options at 60 columns —
  // so a question that names no kind is read from its options' labels ("Yes, I trust this folder")
  // instead (GY-1561) — of a menu of two or more, never one such line under unrelated output. That
  // only ever classifies: no rule answers a prompt off its options' words.
  const fromQuestion = promptKinds.find(([, asks]) => asks.test(asked))?.[0], options = lines.slice(dialog.question.length);
  const kind = fromQuestion ?? (options.filter(line => menuOption.test(line)).length >= 2 ? promptKinds.find(([, asks]) => asks.test(options.join('\n')))?.[0] : undefined);
  if (!kind) return null;
  // The prompt's own text: from the first line that asks (the whole question, when only an option
  // named the kind) through the last option offered.
  const first = fromQuestion ? lines.findIndex(line => promptKinds.some(([, asks]) => asks.test(line))) : 0;
  const shown = lines.slice(Math.max(0, first)).join(' / ');
  const text = shown.length > consentTextLimit ? `${shown.slice(0, consentTextLimit - 1)}…` : shown;
  if (neverAnswered.includes(kind)) return { kind, text, rule: null, keys: null };
  // GY-5246: trusting a folder whose own settings the runtime would then load ("Trusting this folder
  // loads .claude/settings.local.json") grants those settings, so not even the install's own
  // checkout answers it; the launch fails naming the file for its owner. Only the dialog's own
  // lines say what it would load: the same words in the session's output above it do not. The
  // file may be named after "loads" on the same line, or listed under it ("loads:" then one a line).
  const loads = kind === 'folder' ? /\bloads\b[\s\S]*?(\S*settings(?:\.local)?\.json)/i.exec(bottom)?.[1] : undefined;
  if (loads) return { kind, text, rule: null, keys: null, loads };
  // A rule matches the question; a launch that carries the install's own checkout's folder-trust
  // rule (GY-3336) also matches its options' labels, so the wrapped dialog GY-1561 classifies from
  // its options is answered too — that rule never rides the global allow-list.
  for (const rule of answers) {
    if (!rule.asks.test(asked) && !(rule === ownCheckoutTrustAnswer && answers !== consentAnswers && rule.asks.test(options.join('\n')))) continue;
    const option = rule.choose.exec(bottom)?.[1];
    if (option) return { kind: rule.kind, text, rule, keys: [option] };
  }
  return { kind, text, rule: null, keys: null };
}

/**
 * The dialog a pane's screen ends on, as one line — its question and its options — whatever it
 * asks, or null when the screen does not end on a menu. A launch Herdr reports blocked on a dialog
 * no classifier above names is refused naming this text (GY-1561), never only the dialog's key hint
 * ("Enter to confirm · Esc to cancel") and Herdr's state, which say nothing about what it asked.
 */
export function screenDialog(screen: string | null | undefined): string | null {
  if (!screen) return null;
  const dialog = trailingDialog(screen.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-consentScreenLines));
  if (!dialog) return null;
  const shown = dialog.lines.join(' / ');
  return shown.length > consentTextLimit ? `${shown.slice(0, consentTextLimit - 1)}…` : shown;
}

/**
 * GY-1863. The runtime notices a stalled prompt delivery may put away, and the one rule for them:
 * a dialog the runtime draws over its input — Claude Code's autocompact suggestion, and others of
 * that shape — that only sets a preference or goes away, whose key hint offers `esc` as the
 * no-change answer. It is not consent: nothing is granted, nothing is declined on the record's
 * behalf, and the session's own next keystroke works exactly as before. A notice is recognised
 * only as the last thing on the pane, with its dismiss hint at the bottom, and never when the
 * screen ends on a consent dialog or the notice's own lines ask a consent question — those stay
 * with a human. Output above the notice is not read for that: it is not what the keystroke answers.
 */
export interface NoticeDialog { kind: string; text: string; keys: string[] }
const noticeScreenLines = 12;
const noticeTextLimit = 300;
const noticeDialogs: { kind: string; asks: RegExp }[] = [
  { kind: 'autocompact', asks: /\bauto.?compact\b|\bcompacting\b/i },
];
const noticeHint = /\besc\b[^\n]{0,40}(?:not now|no thanks|dismiss|later|skip|cancel)|(?:not now|no thanks|dismiss|later|skip|cancel)[^\n]{0,40}\besc\b/i;
const noticeHintLines = 2;
export function detectNoticeDialog(screen: string | null | undefined): NoticeDialog | null {
  if (!screen) return null;
  const tail = screen.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-noticeScreenLines);
  if (tail.length < 2 || !noticeHint.test(tail.slice(-noticeHintLines).join(' '))) return null;
  // A consent dialog the screen ends on is never a notice, whatever else it offers — except the
  // settings-suggestion prompt (GY-1872), which is this notice named by its footer: its one answer
  // is the no-change key, so it is put away here as the master wake puts it away, by the kind the
  // catalogue names, or as a settings notice when the catalogue names none.
  const consent = detectConsentPrompt(tail.join('\n'));
  if (consent && consent.kind !== 'settings') return null;
  const found = noticeDialogs.find(dialog => dialog.asks.test(tail.join('\n')));
  if (!found) return consent?.keys ? { kind: 'settings', text: consent.text, keys: consent.keys } : null;
  // The notice is the tail from the first line that names it: output the session printed above it
  // ("Implemented login handling") asks nothing and is no reason to leave the overlay up, while a
  // consent question inside the notice's own lines still keeps it for a human.
  const first = tail.findIndex(line => found.asks.test(line)), notice = tail.slice(Math.max(0, first));
  if (promptKinds.some(([, asks]) => asks.test(notice.join('\n')))) return null;
  const text = notice.join(' / ');
  return { kind: found.kind, text: text.length > noticeTextLimit ? `${text.slice(0, noticeTextLimit - 1)}…` : text, keys: ['esc'] };
}

/**
 * Claude Code's "Settings Warning" dialog: a settings file the session loads holds rules it skips,
 * and it stops before reading its request (Herdr reports it blocked) until somebody picks
 * "Continue", "Fix with Claude" or "Exit". It is not a consent prompt and is never answered:
 * "Continue" runs the session without the skipped rules, and a skipped deny rule is a guard the
 * worker silently no longer has. Returns what the launcher reports — the rules Claude Code named —
 * or null when the screen does not end on that dialog.
 */
export function settingsWarning(screen: string | null | undefined): string | null {
  if (!screen) return null;
  const lines = screen.split('\n').map(line => line.replace(/\s+/g, ' ').trim()).filter(Boolean).slice(-consentScreenLines);
  const heading = lines.findLastIndex(line => /^Settings Warning$/i.test(line));
  if (heading < 0 || !trailingDialog(lines.slice(heading))) return null;
  const text = lines.slice(heading + 1).join(' ');
  const skipped = [...text.matchAll(/Invalid permission rule "([^"]+)" was skipped/g)].map(match => match[1]);
  const file = lines.slice(heading + 1).find(line => /settings(?:\.local)?\.json$/.test(line));
  const what = skipped.length ? `it skipped ${skipped.length} invalid permission rule${skipped.length === 1 ? '' : 's'} (${skipped.join(', ')})` : 'it skipped values in its settings';
  return `Claude Code stopped on a settings warning${file ? ` for ${file}` : ''}: ${what}; the launcher never answers it, since "Continue" would run the session without them`;
}

/**
 * Whether two dialogs are the same prompt: the same kind and the same text, read without the cursor
 * mark a human moves between options. A different dialog — a sign-in that follows an answered
 * folder trust — is a new prompt, not the old one still waiting.
 */
const promptIdentity = (kind: ConsentKind, text: string) => `${kind}\n${text.split(' / ').map(part => part.replace(/^\W+/, '')).join(' / ')}`;
export const sameConsentPrompt = (hold: { kind: ConsentKind; prompt: string }, prompt: Pick<ConsentPrompt, 'kind' | 'text'>) => promptIdentity(hold.kind, hold.prompt) === promptIdentity(prompt.kind, prompt.text);
/** An answered prompt as a session record keeps it. */
export const consentAnswerSchema = z.object({
  rule: z.string().min(1).max(80), kind: z.enum(['hooks', 'trust', 'folder', 'telemetry', 'credential', 'payment', 'settings']),
  prompt: z.string().min(1).max(consentTextLimit + 1), answer: z.string().min(1).max(200), keys: z.array(z.string().min(1).max(20)).min(1).max(4), at: z.string().min(1).max(40),
}).strict();
