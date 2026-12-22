import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// GY-3925 (superseding GY-3886): the README is the owner-approved front door — opening with the
// bold promise, true badges only, plain sections, and every fenced command, inline CLI command
// and relative file link resolving on main.
// GY-5668: a link's anchor resolves too, and the page it opens carries the owner-approved text word for word.
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');
const tracked = new Set(execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean));
const searchTerms = ['AI coding agents', 'open-source', 'Claude Code', 'Codex', 'Gemini'];
const keywords = ['AI coding agents', 'open source', 'Claude Code', 'Codex', 'Gemini', 'self-hosted', 'code review', 'merge queue', 'autonomous'];
const sections = ['Why not just Claude Code or Codex?', 'What it looks like', 'How it works', 'Release check without smoke', 'Try it', 'How fast is it?', 'What to run it on', 'Run Mainworks on several machines', 'Is it safe to let AI coding agents do this?', 'Work with a factory from Slack', 'Learn more'];

// The page the README's first section links: its title, then the owner-approved section (GY-5668).
const whyMainworksExists = `## Why Mainworks exists

A coding agent such as Claude Code or Codex is a robot arm: fast and precise, but it can't pick its next job, judge its own work, or recover when it stops. Mainworks is the factory that turns many arms into output nobody has to stand over.

| In a factory | Alone, an agent… | Mainworks… |
|---|---|---|
| A conveyor brings each arm its next part | waits for you to hand it work, and collides with other agents on the same files | hands out work so each change has one owner, a lease and its own workspace |
| Inspection at every station | grades its own work, with the blind spots that wrote it | has a different agent review each change and run its proof |
| Parts are checked in the assembled product | tests its branch, not main after other changes landed | tries every change on latest main and checks main again |
| A stop cord halts the line on a defect | keeps merging while main is broken | stops the line, reverts the change that broke main, and reopens it |
| A jammed arm's work moves to another | stops at a context limit, usage cap, crash or question | rotates sessions and accounts and resumes the work |
| The process sheet records what works | forgets what yesterday's session learned | keeps the product brief, lessons and each item's history |
| Shipping releases only inspected goods, and recalls bad ones | stops at the pull request | deploys only verified main, watches it and rolls back |

You own the plant: you set goals, spend money and grant access. Agents decide everything else.`;

const help = execFileSync(process.execPath, ['--import', 'tsx', join(root, 'src/cli.ts'), '--help'], { cwd: root, encoding: 'utf8' });

/** Every fenced and inline command in FILE resolves; returns the inline `mainworks …` commands. */
function commandsResolve(file: string, text: string, manifest: any) {
  // Every fenced command resolves: the clone URL is this repository, npm scripts exist, node runs a tracked file, mainworks names a CLI command.
  const commands = [...text.matchAll(/```sh\n([^`]+)```/g)].flatMap(match => match[1]!.trim().split('\n')).flatMap(line => line.split(' && '));
  assert.ok(commands.length >= 5, `${file} commands checked: ${commands.length}`);
  for (const command of commands) {
    const [program, first, second] = command.trim().split(/\s+/);
    if (program === 'git' && first === 'clone') assert.equal(second, 'https://github.com/cryptob1/mainworks.git', command);
    else if (program === 'cd') assert.equal(first, manifest.name, command);
    else if (program === 'npm' && first === 'run') assert.ok(manifest.scripts[second!], `${command}: npm script ${second} exists`);
    else if (program === 'npm') assert.equal(first, 'ci', command);
    else if (program === 'node') assert.ok(tracked.has(first!), `${command}: ${first} is tracked`);
    else if (program === 'mainworks') assert.match(help, new RegExp(`^\\s+${first}\\b`, 'm'), `mainworks ${first} is in the CLI help`);
    else assert.fail(`unknown command in ${file}: ${command}`);
  }

  // Every inline `mainworks …` command names a command the CLI's help lists.
  const inline = [...text.matchAll(/`mainworks ([a-z][a-z-]*(?: [a-z][a-z-]*)?)[^`]*`/g)].map(match => match[1]!);
  assert.ok(inline.length >= 1, `${file} inline commands checked: ${inline.length}`);
  for (const command of inline) assert.match(help, new RegExp(`^\\s+${command.split(' ')[0]}\\b`, 'm'), `mainworks ${command} is in the CLI help`);
  return inline;
}

test('unit:readme-commands-and-links-resolve — the README opens with the promise, carries true badges, and every fenced command, inline CLI command and file link resolves', () => {
  // #6007: the V2 README is README-v2.md, beside README.md at the root, so its links resolve from the same directory.
  const readme = read('README-v2.md');
  const manifest = JSON.parse(read('package.json'));
  const lines = readme.split('\n');
  assert.equal(lines[0], '# Mainworks');
  const promise = lines[2]!.replace(/\*\*/g, '');
  assert.ok(promise.toLowerCase().includes('ai coding agents'), 'the promise says AI coding agents');
  assert.equal(manifest.description, promise, 'package.json description is the promise');
  for (const term of keywords) assert.ok(Array.isArray(manifest.keywords) && manifest.keywords.includes(term.toLowerCase()), `package.json keywords include ${term}`);

  assert.deepEqual([...readme.matchAll(/^## (.+)$/gm)].map(match => match[1]), sections);

  const steps = readme.split('\n## How it works\n')[1]!.split('\n## ')[0]!.trim().split('\n').filter(line => /^\d+\. /.test(line)).map(line => line.toLowerCase());
  ['goal', 'build', 'review', 'merge', 'deploy', 'watch'].forEach((step, index) => assert.ok(steps[index]?.includes(step), `step ${index + 1} is ${step}`));

  const early = `${readme.split(/\s+/).slice(0, 200).join(' ')}\n${lines.filter(line => line.startsWith('#')).join('\n')}`.toLowerCase();
  for (const term of searchTerms) assert.ok(early.includes(term.toLowerCase()), `${term} is in a heading or the first 200 words`);

  const badges = [...readme.matchAll(/img\.shields\.io\/badge\/([^)\s]+)/g)].map(match => decodeURIComponent(match[1]!));
  assert.deepEqual(badges.map(badge => badge.split('-')[0]), ['license', 'node'], 'badges are the license and Node version only');
  assert.ok(badges[0]!.includes(manifest.license.replace('-', ' ')), `the license badge says ${manifest.license}`);
  assert.ok(badges[1]!.includes(manifest.engines.node), `the Node badge says ${manifest.engines.node}`);
  assert.doesNotMatch(readme, /GY-\d+/, 'no internal ids');

  // Every relative file link names a tracked file, and a link's anchor names one of that file's headings.
  const links = [...readme.matchAll(/\]\(([^)\s]+)\)/g)].map(match => match[1]!).filter(target => !/^[a-z]+:/i.test(target));
  assert.ok(links.length >= 6, `links checked: ${links.length}`);
  for (const link of links) {
    const [file, anchor] = link.split('#');
    assert.ok(tracked.has(file!), `README links ${link}, which is a tracked file`);
    if (!anchor) continue;
    const headings = [...read(file!).matchAll(/^#{1,6} (.+)$/gm)].map(match => match[1]!.toLowerCase().replace(/[^\p{L}\p{N}\s-]/gu, '').trim().replace(/\s+/g, '-'));
    assert.ok(headings.includes(anchor), `README link ${link} resolves: ${file} has a heading with that anchor`);
  }
  assert.ok(links.includes('docs/how-mainworks-works.md#why-mainworks-exists'), 'the README links the Why Mainworks exists section of the how-it-works page');

  const inline = commandsResolve('README-v2.md', readme, manifest);
  assert.ok(inline.some(found => found.startsWith('doctor')), 'the README names mainworks doctor');
});

test('unit:readme-commands-and-links-resolve — docs/how-mainworks-works.md opens with the owner-approved Why Mainworks exists section, word for word', () => {
  const guide = read('docs/how-mainworks-works.md');
  const opening = `# How Mainworks works\n\n${whyMainworksExists}\n`;
  assert.equal(guide.slice(0, opening.length), opening);
});

test('unit:readme-commands-and-links-resolve — the walkthrough separates current delivery, the pending handoff and future experiments', () => {
  const sections = read('docs/how-mainworks-works.md').split('\n## ');
  assert.deepEqual(sections.slice(2).map(section => section.split('\n')[0]), [
    'From goal to live today', 'What trade-offs did we make?', 'What changes in V2?', 'Future experiments',
  ]);
  const [, , flow, choices, pending, future] = sections;
  assert.deepEqual([...flow.matchAll(/^(\d+)\. \*\*(.+?)\*\*/gm)].map(m => m[1] + ' ' + m[2]), [
    '1 You set a goal.', '2 The Lead plans the work.', '3 The scheduler assigns a Builder.',
    '4 The Builder writes and tests the change.', '5 The Builder submits the commit.',
    '6 A reviewer checks the work.', '7 The merge queue checks readiness.',
    '8 The merge writer updates main.', '9 Mainworks checks the release.',
    '10 The project deploys.', '11 A reviewer checks the live result.',
  ]);
  assert.match(flow, /waits for the required check on that exact commit/);
  assert.deepEqual([...choices.matchAll(/^- \*\*(.+?)\*\*/gm)].map(m => m[1]), [
    'Planning', 'Parallel work', 'Task size', 'Test coverage', 'Independent review',
    'Batch checks', 'Compute limits', 'Release timing', 'Recovery', 'Upgrades',
  ]);
  assert.match(pending, /opt-in change is off by default and still awaits final verification/);
  assert.match(pending, /A receipt means verification is pending/);
  assert.match(future, /We may try assigning checks/);
});

// GY-3940: the getting-started guide's commands resolve the same way; its links and anchors are checked by setup-guide-is-the-approved-text.
test('unit:readme-commands-and-links-resolve — every fenced and inline command in docs/setup.md resolves, and it names mainworks doctor', () => {
  const inline = commandsResolve('docs/setup.md', read('docs/setup.md'), JSON.parse(read('package.json')));
  assert.ok(inline.some(found => found.startsWith('doctor')) && inline.some(found => found.startsWith('host add')), 'docs/setup.md names mainworks doctor and host add');
});
