import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { accountHomeEnvironment, cursorLoggedIn, cursorLoginFile } from './master/runtimes.js';

// Provider contracts shared by the browser, control plane and host executor.

/** A provider an operator connects from Settings › Agents. */
export interface ConnectProvider {
  /** Stable id on the wire (`connect.provider`). */
  id: string;
  /** The operator-facing name the UI shows. */
  label: string;
  /** `api-key` providers take a pasted key sealed to the agent host; `subscription` providers run their own login. */
  kind: 'api-key' | 'subscription';
  /** The registry runtime the account runs on. */
  runtime: string;
  /** The registry model the account runs; added when the registry lacks it, left alone when it has one. */
  model: string;
  /** The capability class the default role placement follows (GY-409 AC-4). */
  tier: 'strong' | 'fast';
  /** Path of the provider's own auth file inside the login home, for `api-key` providers. */
  authFile?: string;
  /** The provider's auth file content: what `key` becomes, laid over whatever the file already held. */
  authDocument?: (existing: Record<string, unknown>, key: string) => Record<string, unknown>;
  /** A settings file the runtime needs beside the key, laid over whatever it held — no credential in it. */
  settings?: { file: string; document: (existing: Record<string, unknown>) => Record<string, unknown> };
  /**
   * The provider's own login command for `subscription` providers, and the env variable that selects
   * the login home. `env` is laid over the host's environment (to keep a login from opening a
   * browser on the host). `pasteCode` marks a login that, after the sign-in, asks for the code the
   * provider's page shows to be pasted back: the card asks the operator for it and the host writes
   * it to the login's stdin.
   */
  login?: { command: string; args: string[]; envVariable: string; env?: Record<string, string>; pasteCode?: boolean };
  /** Path inside the login home whose presence means the login completed. */
  loginFile?: string;
  /** The one-line smoke prompt: what is run inside the login home to decide the card's health. */
  smoke: { command: string; args: string[]; envVariable: string };
  /** One line of UI help under the provider's picker entry. */
  help: string;
}

const smokePrompt = 'Reply with the single word: ok';

/** The providers Settings › Agents offers, in the order the picker shows them. */
export const connectProviders: readonly ConnectProvider[] = [
  {
    id: 'z.ai', label: 'z.ai (GLM 5.4 plan)', kind: 'api-key', runtime: 'opencode', model: 'opencode-default', tier: 'fast',
    authFile: 'opencode/auth.json',
    // OpenCode's auth entries are a union discriminated on `type`: without `type: 'api'` it
    // discards the entry, so the pasted key would never be used and the smoke would pass on
    // whatever other provider the host still had.
    authDocument: (existing, key) => ({ ...existing, 'zai-coding-plan': { ...(existing['zai-coding-plan'] as Record<string, unknown> | undefined ?? {}), type: 'api', key } }),
    // The smoke pins the provider and model, so "healthy" means this key answered.
    smoke: { command: 'opencode', args: ['run', '--model', 'zai-coding-plan/glm-5.3-flash', smokePrompt], envVariable: 'XDG_DATA_HOME' },
    help: 'Your z.ai coding-plan key, wrapped by OpenCode. Cheap-model accounts join research, approval and proofs.',
  },
  {
    id: 'pi-zai', label: 'Pi (z.ai key)', kind: 'api-key', runtime: 'pi', model: 'pi-default', tier: 'fast',
    // Pi's own auth document under PI_CODING_AGENT_DIR: one entry per provider, a key as `api_key`.
    authFile: 'auth.json',
    authDocument: (existing, key) => ({ ...existing, zai: { type: 'api_key', key } }),
    // A registry account launches `pi` with no provider flag, so the home names z.ai as its default.
    settings: { file: 'settings.json', document: existing => ({ ...existing, defaultProvider: 'zai', defaultModel: 'glm-5.4' }) },
    smoke: { command: 'pi', args: ['-p', '--no-session', '--provider', 'zai', '--model', 'glm-5.4', smokePrompt], envVariable: 'PI_CODING_AGENT_DIR' },
    help: 'Your z.ai coding-plan key, run by the Pi coding agent. Pi accounts join approval and proofs.',
  },
  {
    id: 'anthropic-api', label: 'Anthropic API', kind: 'api-key', runtime: 'claude', model: 'claude-default', tier: 'strong',
    authFile: 'settings.json',
    authDocument: (existing, key) => {
      const updated = { ...existing, env: { ...((existing.env ?? {}) as Record<string, unknown>), ANTHROPIC_API_KEY: key } };
      return updated;
    },
    smoke: { command: 'claude', args: ['-p', smokePrompt], envVariable: 'CLAUDE_CONFIG_DIR' },
    help: 'An Anthropic API key Claude Code bills to your API account.',
  },
  {
    id: 'openai-api', label: 'OpenAI API', kind: 'api-key', runtime: 'codex', model: 'codex-default', tier: 'strong',
    authFile: 'auth.json',
    authDocument: (existing, key) => ({ ...existing, OPENAI_API_KEY: key }),
    smoke: { command: 'codex', args: ['exec', smokePrompt], envVariable: 'CODEX_HOME' },
    help: 'An OpenAI API key Codex bills to your API account.',
  },
  {
    id: 'claude', label: 'Claude (subscription)', kind: 'subscription', runtime: 'claude', model: 'claude-default', tier: 'strong',
    // Claude Code signs in with `claude auth login` (`claude login` is a session whose prompt is
    // "login"). Off a terminal it prints the sign-in URL and waits on stdin for the code the
    // provider's page shows after the sign-in, so the operator pastes that code back on the card.
    login: { command: 'claude', args: ['auth', 'login'], envVariable: 'CLAUDE_CONFIG_DIR', pasteCode: true }, loginFile: '.credentials.json',
    smoke: { command: 'claude', args: ['-p', smokePrompt], envVariable: 'CLAUDE_CONFIG_DIR' },
    help: 'Your Claude subscription. Finish the sign-in in your own browser.',
  },
  {
    id: 'chatgpt', label: 'ChatGPT / Codex (subscription)', kind: 'subscription', runtime: 'codex', model: 'codex-default', tier: 'strong',
    // The device flow: a URL and a one-time code that work from any browser, where plain `codex
    // login` waits on a localhost callback only a browser on the agent host can reach.
    login: { command: 'codex', args: ['login', '--device-auth'], envVariable: 'CODEX_HOME' }, loginFile: 'auth.json',
    smoke: { command: 'codex', args: ['exec', smokePrompt], envVariable: 'CODEX_HOME' },
    help: 'Your ChatGPT plan, through the Codex CLI. Finish the sign-in in your own browser.',
  },
  {
    id: 'cursor', label: 'Cursor (subscription)', kind: 'subscription', runtime: 'cursor', model: 'cursor-default', tier: 'strong',
    // Without NO_OPEN_BROWSER the login opens a browser on the host; the card's URL is the only path.
    // GY-3329: the login also runs with XDG_CONFIG_HOME on the account home, so on a host with no
    // desktop keyring the sign-in lands at ACCOUNT_HOME/cursor/auth.json, where a confined session
    // reads it — never in the operator's own ~/.config.
    login: { command: 'agent', args: ['login'], envVariable: 'CURSOR_CONFIG_DIR', env: { NO_OPEN_BROWSER: '1' } }, loginFile: cursorLoginFile,
    smoke: { command: 'agent', args: ['-p', '--trust', smokePrompt], envVariable: 'CURSOR_CONFIG_DIR' },
    help: 'Your Cursor plan. Finish the sign-in in your own browser.',
  },
];

/** The provider a connect request names, or null when it names no known one. */
export const connectProvider = (id: string): ConnectProvider | null => connectProviders.find(entry => entry.id === id) ?? null;

/** Strong accounts join worker/reviewer; cheap accounts join producer. Research placement is configured separately on the host. */
export function connectDefaultRoles(tier: ConnectProvider['tier'], runtime?: string): readonly string[] {
  // Only a Pi account joins the worker role among the cheap ones: worker dispatch treats every other runtime as strong (GY-1746).
  return tier === 'fast' ? [...(runtime === 'pi' ? ['worker'] : []), 'producer'] : ['worker', 'reviewer'];
}

/** Parse login URL and a digit-bearing code outside URLs, ignoring terminal colours and prose. */
export function parseLoginOutput(text: string): { url: string | null; code: string | null } {
  const plain = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '');
  const url = plain.match(/https?:\/\/[^\s"'<>]+/)?.[0] ?? null;
  const prose = plain.replace(/https?:\/\/[^\s"'<>]+/g, ' ');
  const code = [...prose.matchAll(/code\b(?:\s*is)?(?:\s*\([^)\n]*\))?[:\s]+([A-Za-z0-9][A-Za-z0-9-]{3,30})\b/gi)]
    .map(match => match[1]).find(candidate => /\d/.test(candidate)) ?? null;
  return { url, code };
}

/** Relay provider sign-in output and one pasted answer; finish on login-file arrival, cancellation, exit or timeout. */
export async function relaySubscriptionLogin(provider: ConnectProvider, home: string, options: { login?: { command: string; args: string[] }; pollMs?: number; loginTimeoutMs?: number; onPrinted?: (printed: { url: string | null; code: string | null }) => unknown; answer?: () => Promise<string | null>; isCancelled?: () => Promise<boolean> } = {}): Promise<{ url: string | null; code: string | null; loggedIn: boolean; error: string | null }> {
  const login = options.login ?? { command: provider.login!.command, args: provider.login!.args };
  const pollMs = options.pollMs ?? 2_000, timeoutMs = options.loginTimeoutMs ?? 10 * 60_000;
  const file = resolve(home, provider.loginFile ?? '');
  // GY-3831: a logged-out Cursor home can already hold a profile-only cli-config.json ({});
  // wait for a real sign-in instead of treating that pre-existing file as login completion.
  // GY-4141: wait for a non-empty (and, for JSON login files, parseable) login file so the poll
  // never kills the login child with SIGTERM between file creation/truncation and write completion.
  const loginFileReady = () => readFile(file, 'utf8').then(text => {
    if (!text.trim()) return false;
    if (file.endsWith('.json')) JSON.parse(text);
    return true;
  }).catch(() => false);
  const seen = () => provider.runtime === 'cursor' ? cursorLoggedIn(home) : loginFileReady();
  return await new Promise(done => {
    let child: ReturnType<typeof spawn>;
    const pasteCode = !!provider.login!.pasteCode;
    // GY-3329: a cursor login also runs with XDG_CONFIG_HOME on the account home, so the sign-in
    // it writes is the one a confined session reads; other runtimes name no such variable.
    try { child = spawn(login.command, login.args, { env: { ...process.env, ...provider.login!.env, [provider.login!.envVariable]: home, ...accountHomeEnvironment(provider.runtime, home) }, stdio: [pasteCode ? 'pipe' : 'ignore', 'pipe', 'pipe'] }); }
    catch (error) { done({ url: null, code: null, loggedIn: false, error: `${login.command} could not be started: ${error instanceof Error ? error.message : 'unknown reason'}` }); return; }
    let text = '', found: { url: string | null; code: string | null } | null = null, settled = false;
    const finish = (error: string | null, output = printed()) => {
      if (settled) return;
      settled = true;
      clearTimeout(limit); clearInterval(polling); clearTimeout(settle);
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      done({ ...output, loggedIn: error === null, error });
    };
    const printed = () => { found ??= parseLoginOutput(text); return found; };
    // The login blocks until the operator signs in, and the operator needs the URL to do that: hand
    // it on the moment it is printed (with the code, once both are out or the output settles).
    let announced = false, settle: ReturnType<typeof setTimeout> | undefined, lastAnnounced: { url: string | null; code: string | null } | null = null;
    const tell = () => {
      if (settled) return;
      const now = parseLoginOutput(text);
      if (!now.url && !now.code) return;
      clearTimeout(settle);
      const announce = () => { if (settled) return; found = parseLoginOutput(text); if (!announced || found.url !== lastAnnounced?.url || found.code !== lastAnnounced?.code) { announced = true; lastAnnounced = found; void Promise.resolve(options.onPrinted?.(found)).catch(() => {}); } };
      if (now.url && now.code) announce(); else settle = setTimeout(announce, 500);
    };
    const read = (chunk: Buffer) => { text += chunk.toString(); tell(); };
    child.stdout?.on('data', read);
    child.stderr?.on('data', read);
    const limit = setTimeout(() => finish(`${login.command} did not finish within ${Math.round(timeoutMs / 1000)}s and was stopped`, found ?? { url: null, code: null }), timeoutMs);
    // The pasted code goes to the login exactly once; a wrong one fails the login, and the card says so.
    let answered = !pasteCode || !options.answer, asking = false;
    child.stdin?.on('error', () => { /* the login exited before reading the code; its exit reports why */ });
    const ask = () => {
      if (answered || asking || !announced || settled) return;
      asking = true;
      void options.answer!().then(code => { if (code && !answered && !settled) { answered = true; child.stdin?.end(`${code.trim()}\n`); } }, () => {}).finally(() => { asking = false; });
    };
    const polling = setInterval(() => { if (settled) return; ask(); void seen().then(there => { if (there) finish(null); }); void (options.isCancelled?.() ?? Promise.resolve(false)).then(cancelled => { if (cancelled) finish('The connect was cancelled'); }, () => { /* a failed cancellation poll leaves the login running, as the answer poll does */ }); }, pollMs);
    limit.unref?.(); polling.unref?.();
    child.on('error', error => finish(`${login.command} failed: ${error instanceof Error ? error.message : 'unknown reason'}`));
    child.on('close', status => { void seen().then(there => {
      if (there) return finish(null);
      // The login's own last word (a rejected code, an expired sign-in) is what the card shows.
      const last = text.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').split('\n').map(line => line.trim()).filter(Boolean).at(-1);
      finish(`${login.command} exited ${status ?? 'to a signal'} before the login file appeared${last ? `: ${last.slice(0, 300)}` : ''}`);
    }); });
  });
}

/** Remove an echoed credential before a provider error reaches the UI, history or logs. */
export const redactKey = (text: string, key: string) => key.length > 8 ? text.split(key).join('[redacted]') : text;

