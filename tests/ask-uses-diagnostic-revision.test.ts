import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { legacyPrefix } from '../bin/legacy-names.mjs';
import { Engine } from '../src/engine.js';
import { server } from '../src/server.js';
import { onSearchPath } from '../src/runtime-binary.js';
import { investigatorAskPump } from '../src/daemon/investigator-ask.js';
import { withDatabase } from './helpers/postgres.js';
import { listen } from './helpers/http-server.js';
import { apiOk } from './helpers/api.js';
import { temporaryDirectory } from './helpers/temp-dirs.js';
import { gitRepo } from './helpers/git-repo.js';
import { registryApplyFixture } from './helpers/registry-fixture.js';
import { itemObservation } from './helpers/observation-fixture.js';

/**
 * e2e:ask-uses-diagnostic-revision (GY-5867) — `ask` on a diagnostic failure on main, with no candidate, exports the
 * full verified commit its description names, not the workspace branch or the caller's HEAD; a candidate still wins,
 * other items keep their fallbacks, and an unresolvable commit is reported as a failure. Local and delegated asks alike.
 */
const cli = fileURLToPath(new URL('../bin/mainworks.mjs', import.meta.url));
const HOST = 'diagnostic-ask-host';

// A stand-in investigator: records what its checkout holds and the request it was given, then answers.
const recordingClaude = `#!${process.execPath}
const fs = process.getBuiltinModule('node:fs');
const stdin = fs.readFileSync(0, 'utf8');
fs.writeFileSync(process.env.FAKE_RECORD, JSON.stringify({ argv: process.argv.slice(2), stdin, readme: fs.readFileSync('README.md', 'utf8'), onlyA: fs.existsSync('only-a.txt') }));
console.log(JSON.stringify({ summary: 'Read ' + fs.readFileSync('README.md', 'utf8').trim(), evidence: ['README.md:1'] }));
`;

const pathWithout = (...programs: string[]) => {
  const kept = (process.env.PATH ?? '/usr/bin:/bin').split(delimiter).filter(dir => dir && programs.every(program => !onSearchPath(program, dir)));
  if (!kept.includes(dirname(process.execPath))) kept.unshift(dirname(process.execPath));
  return kept.join(delimiter);
};

test('e2e:ask-uses-diagnostic-revision — ask on a diagnostic failure reads the verified commit its description names', async () => {
  const store = await withDatabase('ask-diagnostic-revision');
  await store.init();
  const engine = new Engine(store, 120, 'owner/project');
  engine.gitRunner = null;
  const operator = { id: 'operator', role: 'admin' as const, sessionKind: 'human' as const }, worker = { id: 'worker', role: 'worker' as const };
  const tokens = { operator: 'operator-' + 'a'.repeat(32), worker: 'worker-' + 'w'.repeat(32), coordinator: 'coord-' + 'c'.repeat(32) };
  const { url, close } = await listen(server(engine, [
    { ...operator, token: tokens.operator },
    { ...worker, token: tokens.worker },
    { id: 'host-loop', role: 'coordinator', token: tokens.coordinator },
  ]));
  const ok = (path: string, body?: unknown, token = tokens.operator) => apiOk(url, token, path, { body });
  let poller: ReturnType<typeof setInterval> | null = null;
  try {
    // Real history: verified commit A holds only-a.txt; the caller's HEAD B and the workspace branch W do not.
    const { root: repo, git } = await gitRepo({ label: 'ask-diagnostic-repo', files: { 'README.md': 'commit A\n', 'only-a.txt': 'A only\n' }, message: 'A' });
    const commitA = git('rev-parse', 'HEAD');
    git('rm', '-q', 'only-a.txt'); writeFileSync(join(repo, 'README.md'), 'workspace W\n'); git('commit', '-qam', 'W');
    const commitW = git('rev-parse', 'HEAD');
    writeFileSync(join(repo, 'README.md'), 'candidate C\n'); git('commit', '-qam', 'C');
    const commitC = git('rev-parse', 'HEAD');
    git('reset', '-q', '--hard', commitW); writeFileSync(join(repo, 'README.md'), 'caller B\n'); git('commit', '-qam', 'B');
    const commitB = git('rev-parse', 'HEAD');

    const bin = await temporaryDirectory('ask-diagnostic-bin'), home = await temporaryDirectory('ask-diagnostic-home');
    const record = join(bin, 'record.json');
    writeFileSync(join(bin, 'claude'), recordingClaude, { mode: 0o755 });
    symlinkSync(process.execPath, join(bin, 'node'));
    writeFileSync(join(home, '.credentials.json'), '{}');
    await ok('agent-registry/apply', registryApplyFixture({
      runtimes: [{ name: 'claude', description: 'Recording investigator', launch: { kind: 'claude', args: [], environment: { PATH: bin, FAKE_RECORD: record }, homeVariable: 'CLAUDE_CONFIG_DIR', modelFlag: '--model', login: 'claude /login', loginFile: '.credentials.json', toolsFlag: '--allowedTools' } }],
      models: [{ name: 'opus', provider: 'Anthropic', id: 'claude-opus-4', cost: { inputPerMTok: null, outputPerMTok: null }, capability: { tier: 'strong', contextTokens: null } }],
      host: HOST, accounts: [{ name: 'claude-d', home }], reason: 'Register the recording investigator',
    }));

    const env: NodeJS.ProcessEnv = { ...process.env, PATH: pathWithout('claude', 'codex', 'opencode', 'cursor-agent'), NODE_COMPILE_CACHE: join(bin, 'compile-cache'), MAINWORKS_URL: url, MAINWORKS_TOKEN: tokens.worker, MAINWORKS_HOST_ID: HOST };
    for (const key of ['MAINWORKS_TOKEN_FILE', 'MAINWORKS_ASK_RUNTIME', `${legacyPrefix}_URL`, `${legacyPrefix}_TOKEN`, `${legacyPrefix}_HOST_ID`, `${legacyPrefix}_TOKEN_FILE`, `${legacyPrefix}_ASK_RUNTIME`, 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'CURSOR_CONFIG_DIR']) delete env[key];
    const ask = async (key: string) => JSON.parse((await promisify(execFile)(process.execPath, [cli, 'ask', key, 'Which', 'revision?'], { cwd: repo, env })).stdout);
    const seen = () => { const read = JSON.parse(readFileSync(record, 'utf8')); rmSync(record); return read; };

    const file = (title: string, description: string) => ok('work', { type: 'bug', priority: 2, title, description, why: 'w', simplest: 's', criteria: [{ id: 'AC-1', text: 'Asked', proofs: ['e2e:create-work-item'] }] });
    const diagnostic = await file('Diagnostic failure on main: e2e:some-case', `The post-verify sweep of the verified commit ${commitA} failed e2e:some-case: boom. It never blocks a gate or a merge; fix it at its cause.`);
    // The worker's workspace branch W is a distinguishable fallback the diagnostic commit must outrank.
    await ok(`work/${diagnostic.id}/ready`, { reason: 'Ready' });
    const claimed = await ok(`work/${diagnostic.id}/claim`, {}, tokens.worker);
    const branch = `mainworks/${diagnostic.key.toLowerCase()}-${claimed.epoch}`;
    git('branch', branch, commitW);
    await ok(`work/${diagnostic.id}/workspace`, { epoch: claimed.epoch, host: HOST, path: '/tmp/ask-diagnostic', branch }, tokens.worker);
    const shortSha = await file('Diagnostic failure on main: e2e:other-case', `The scheduled full run against the verified commit ${commitA.slice(0, 12)} failed e2e:other-case.`);
    const ordinary = await file('An ordinary bug', `The post-verify sweep of the verified commit ${commitA} failed e2e:some-case.`);
    const missing = 'f'.repeat(40);
    const unresolvable = await file('Diagnostic failure on main: e2e:gone-case', `The post-verify sweep of the verified commit ${missing} failed e2e:gone-case.`);

    for (const road of ['local', 'delegated'] as const) {
      if (road === 'delegated') {
        const pump = investigatorAskPump(repo, () => HOST, (path, body) => ok(path, body, tokens.coordinator));
        await pump();
        poller = setInterval(() => { void pump().catch(() => {}); }, 50);
      }
      // AC-1 / AC-3: the diagnostic item exports A, not workspace W or caller B, and the response names A.
      const answer = await ask(diagnostic.key);
      assert.equal(answer.kind, 'investigator.answered', `${road}: ${answer.failure}`);
      assert.equal(answer.head, commitA, `${road}: the response names the revision it exported`);
      let read = seen();
      assert.equal(read.readme, 'commit A\n', `${road}: the investigator reads the verified commit`);
      assert.equal(read.onlyA, true, `${road}: A-only content is readable`);
      assert.ok(read.stdin.includes(`at ${commitA}.`), `${road}: the request names the exported revision`);
      assert.ok(read.stdin.includes('Question: Which revision?'), `${road}: the question is delivered unchanged`);
      assert.equal(read.argv[read.argv.indexOf('--allowedTools') + 1], 'Read,Grep,Glob', `${road}: read-only tools are unchanged`);

      // AC-2: a diagnostic description without a full verified commit, and a non-diagnostic item, keep the caller's HEAD.
      for (const item of [shortSha, ordinary]) {
        const fallback = await ask(item.key);
        assert.equal(fallback.head, commitB, `${road}: ${item.title} keeps the HEAD fallback, reported as the resolved commit`);
        read = seen();
        assert.equal(read.readme, 'caller B\n');
        assert.equal(read.onlyA, false);
      }

      // AC-2: a named commit the repository cannot export is a failure naming it, never another checkout's answer.
      if (road === 'local') {
        await assert.rejects(ask(unresolvable.key), (error: Error & { stderr?: string }) => (error.stderr ?? '').includes(missing));
      } else {
        const failed = await ask(unresolvable.key);
        assert.equal(failed.kind, 'investigator.failed');
        assert.equal(failed.head, missing);
        assert.ok(failed.failure.includes(missing), failed.failure);
      }
    }

    // AC-2: once a candidate is observed, it takes precedence over the diagnostic commit.
    const submitted = await engine.execute(worker, 'submit', diagnostic.id, { epoch: claimed.epoch, pr: 7 }, randomUUID());
    await engine.observe(diagnostic.id, submitted.revision, itemObservation(submitted, commitC, commitB));
    const candidate = await ask(diagnostic.key);
    assert.equal(candidate.head, commitC);
    assert.equal(seen().readme, 'candidate C\n');
  } finally {
    if (poller) clearInterval(poller);
    await close();
    await store.close();
  }
});
