import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { writeFile } from 'node:fs/promises';
import { runPlanner } from '../src/master/planner.js';
import { loopConfig } from './helpers/loop-fixture.js';
import { type MasterConfig } from '../src/master/profiles.js';
import { gitRepo } from './helpers/git-repo.js';

const proof = 'integration:planner-uses-critical-path';

const backdateHead = (root: string, date: string) =>
  execFileSync('git', ['-C', root, 'commit', '--amend', '--no-edit', '--date', date], {
    stdio: 'ignore',
    env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t', GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date },
  });

const makeConfig = (root: string): MasterConfig => loopConfig({ url: 'https://mainworks.example', repository: 'owner/planner-critical-path', credentialFile: join(root, 'coordinator.token'), cliPath: '/bin/mainworks', hostId: 'planner-host', masterAgentName: 'master', githubAppId: undefined });

async function capturePrompt(root: string): Promise<string> {
  const prompts: string[] = [];
  await runPlanner(root, makeConfig(root), { brief: '## Current bets\n- Keep the line fed.', openTitles: [] }, {
    flow: async () => null,
    workSnapshot: async () => ({ work: [], now: new Date().toISOString() }),
    select: async () => ({
      account: { name: 'planner-acct', kind: 'claude', environment: {} } as any,
      health: null,
      skipped: [],
      release: async () => true,
    }),
    headless: async (_command, args, options) => {
      prompts.push(options.stdin ?? args.at(-1) ?? '');
      return '[]';
    },
    createWork: async () => ({ key: 'GY-9999' }),
  });
  assert.equal(prompts.length, 1, 'runPlanner launched one headless session');
  return prompts[0]!;
}

const lines = (count: number, prefix: string) =>
  Array.from({ length: count }, (_, i) => `export const ${prefix}${i} = ${i};`).join('\n') + '\n';

test(`${proof} — planner prompt reads 7-day source growth from origin/main`, async () => {
  const { root, git } = await gitRepo({
    label: 'planner-uses-critical-path',
    origin: true,
    files: { 'src/seed.ts': 'export const seed = 0;\n' },
  });
  // Make the initial seed commit older than 7 days on both HEAD and origin/main.
  backdateHead(root, '2020-01-01T00:00:00Z');
  git('push', '-qf', 'origin', 'main');
  const seedSha = git('rev-parse', 'HEAD');

  // Advance origin/main with recent 7-day source growth.
  await writeFile(join(root, 'src/on-origin-main.ts'), lines(120, 'orig'));
  await writeFile(join(root, 'src/also-on-origin.ts'), lines(60, 'also'));
  git('add', '-A');
  git('commit', '-qm', 'origin main growth');
  git('push', '-q', 'origin', 'main');

  // Leave local HEAD lagging behind origin/main with its own unpushed local growth.
  git('reset', '--hard', '-q', seedSha);
  await writeFile(join(root, 'src/local-head-only.ts'), lines(500, 'local'));
  git('add', '-A');
  git('commit', '-qm', 'local divergent growth');

  const prompt = await capturePrompt(root);

  // 7-day source growth comes from origin/main, not local HEAD.
  assert.ok(prompt.includes('1. src/on-origin-main.ts (+120 lines)'), `prompt lists origin/main top growing file:\n${prompt}`);
  assert.ok(prompt.includes('2. src/also-on-origin.ts (+60 lines)'), `prompt lists origin/main second growing file:\n${prompt}`);
  assert.ok(!prompt.includes('src/local-head-only.ts'), `prompt excludes local HEAD growth not on origin/main:\n${prompt}`);
});

test(`${proof} — empty origin/main growth does not fall back to local HEAD`, async () => {
  const { root, git } = await gitRepo({
    label: 'planner-uses-critical-path-empty',
    origin: true,
    files: { 'src/seed.ts': 'export const seed = 0;\n' },
  });
  backdateHead(root, '2020-01-01T00:00:00Z');
  git('push', '-qf', 'origin', 'main');

  // Local HEAD has recent growth, while origin/main has none in the last 7 days.
  await writeFile(join(root, 'src/local-only.ts'), lines(300, 'loc'));
  git('add', '-A');
  git('commit', '-qm', 'local only');

  const prompt = await capturePrompt(root);
  assert.ok(!prompt.includes('src/local-only.ts'), `empty origin/main growth does not fall back to local HEAD:\n${prompt}`);
});
