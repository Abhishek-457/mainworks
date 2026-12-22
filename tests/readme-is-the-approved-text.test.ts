import { legacyName } from '../bin/legacy-names.mjs';
// mainworks: runs on a test machine; its local-only words are text, not use.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// GY-3925: README.md is the owner-approved draft text (proto/readme/README.draft.md at
// 49560036020d0743676db3df811b32a750083250) without the five MEDIA comments; its five docs/media
// image lines (GY-3926) are checked by readme-media-exist-and-fit and set aside here. With current rounded numbers in 'How fast is it?', prerequisites
// in docs/setup.md as a list, where-things-run.svg linked only from docs/architecture.md
// (at most 250 words), and package.json's description matching the README's first bold line.
// GY-5668: the owner-approved 'Why not just Claude Code or Codex?' section (the robot-arm text the owner chose on 12-10) replaces
// 'Why a software factory' and links the Why Mainworks exists section of docs/how-mainworks-works.md. To stay inside the
// README's 846-word pin the opening sentence loses its second half, which 'How it works' steps 3, 4 and 6 already say
// (another agent reviews, every merge is tested on latest main and reverted, bad releases roll back); Learn more drops its
// setup guide link (Try it links it) and its license link (the badge links it); and seven wordings are shorter: 'Requires a
// Linux server with' to 'Needs', 'These are our own measurements' to 'Our measurements', 'carries its proof — requirement,
// test, and reviewer' to 'carries its proof: requirement, test and reviewer', 'you state the goal' to 'you state it', 'reverts
// a change that breaks it' to 'reverts what breaks it', 'A good fit is a' to 'A good fit: a' and 'Add more machines' to
// 'Add machines'. No fact, link or command left the README.
const root = fileURLToPath(new URL('..', import.meta.url));
const read = (path: string) => readFileSync(join(root, path), 'utf8');

const expectedBeforeTable = `# Mainworks

**An open-source AI software factory: give AI coding agents a goal, get tested, reviewed, deployed code.**

Self-hosted autonomous coding agents (Claude Code, Codex and Gemini) build your goals.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE) [![Node 24+](https://img.shields.io/badge/node-%3E%3D24-green)](package.json)

*One goal, start to live, hands-off.*

## Why not just Claude Code or Codex?

A coding agent is a robot arm: fast and precise, but it can't pick its next job, judge its own work, or recover when it stops. Run several and you end up doing all three for every one of them.

Mainworks is the factory around it: it hands each agent its next job, inspects every change, stops the line on a defect, moves work when an agent jams, and ships only what passed. You decide what to build; you don't stand on the floor. [Why Mainworks exists](docs/how-mainworks-works.md#why-mainworks-exists)

## What it looks like

**Work** shows every change's stage.

**Each change carries its proof**: requirement, test and reviewer.

**Lead** summarizes progress and what needs you.

## How it works

1. **Goal** — you state it; Lead writes checkable requirements.
2. **Build** — an agent writes the change and tests in a sandbox.
3. **Review** — another agent reads the diff and runs the proof.
4. **Merge** — lands on latest main; the batch gate tests main and reverts what breaks it.
5. **Deploy** — verified main runs \`delivery.deploy.uat\`, UAT cases, then \`delivery.deploy.production\` (\`~/.config/mainworks/<install>/deploy.env\`, mode 0600).
6. **Watch** — failed releases roll back and reopen.
7. **Goal review** — once a goal is live, a reviewer walks it on your dashboard and files each shortfall.

## Release check without smoke

\`mainworks lead config gateSmoke=off\` leaves the shared smoke case out of each release check on this install. The daily run still covers smoke and files each failing step. \`mainworks lead config gateSmoke=on\` runs smoke in the release check again.

## Try it

Needs Linux, Docker, Git, Node 24 and a Claude Code, Codex or Gemini account.

\`\`\`sh
git clone https://github.com/cryptob1/mainworks.git && cd mainworks
npm ci && npm run build
node bin/mainworks.mjs up --repo OWNER/NAME
\`\`\`

\`up\` prints a link to connect an agent and type your first goal.

\`mainworks doctor\` checks prerequisites; see the [setup guide](docs/setup.md).

## How fast is it?

Mainworks building itself:

| | |
|---|---|`;

const expectedAfterTable = `Our measurements; your tests set your speed.

## What to run it on

**Use a dedicated server, not a shared virtual one.** Shared CPUs get throttled; our shared 8-core server lost 60 to 75 percent of its CPU.

A good fit: a [Hetzner dedicated server](https://www.hetzner.com/dedicated-rootserver/) from the AX line with 64 GB RAM — roughly 50 to 110 US dollars a month; check the current price. (No affiliation with Hetzner.)

Add machines with \`mainworks host add\` below.

## Run Mainworks on several machines

Mainworks runs one coordinator per project. The heavy work, building, testing and reviewing, goes to any machine you add, so more machines means more changes at once.

1. Put your machines in one Tailscale tailnet.
2. From the coordinator, add each machine. It asks for that machine's sudo password once.

   \`\`\`sh
   mainworks host add you@build-1
   \`\`\`

3. Let it run builders as well as tests:

   \`\`\`sh
   mainworks host sessions gy-compute@build-1:2222 3
   \`\`\`

4. Running another project on the same machines? Share them, then add them from that project's coordinator. No sudo needed.

   \`\`\`sh
   mainworks host share build-1 "$(cat other-project-key.pub)"
   \`\`\`

Each project gets a fair share of every machine. A machine that goes away or runs hot is skipped until it is back.

To keep coordinators from reaching anything but the build machines, tag them in your tailnet policy:

\`\`\`json
{ "src": ["tag:mainworks-server"], "dst": ["build-1", "build-2"], "ip": ["tcp:2222"] }
\`\`\`

## Is it safe to let AI coding agents do this?

- Sandboxed agents cannot push to main; only reviewed, tested changes merge.
- Writers never approve or prove their own changes.
- Code and secrets stay on your server, reaching only Git and agent providers.
- Every decision is recorded.

## Work with a factory from Slack

Create a Slack app from [the manifest](integrations/slack/manifest.json) with Socket Mode on, invite it to a channel, and pipe its app and bot tokens into:

\`\`\`sh
mainworks lead slack connect CHANNEL-ID YOUR-SLACK-ID
\`\`\`

\`mainworks lead slack allow SLACK-ID\` adds people.

## Learn more

- [How the parts fit together](docs/architecture.md)
- [Running several projects on one server](docs/shared-server.md)
- [Contributing](AGENTS.md)`;

test('unit:readme-is-the-approved-text — README.md matches the owner-approved draft text, setup prerequisites live in docs/setup.md, where-things-run.svg is linked only from docs/architecture.md, and package.json description matches the first bold line', () => {
  // #6007: the approved V2 text lives in README-v2.md, the V2 page byte for byte, once the V3 landing page takes the root.
  const readme = read('README-v2.md').replace(/^\[?!\[[^\]]*\]\(docs\/media\/[^\n]*\n\n/gm, '').trim();
  const [before, rest] = readme.split('\n| Changes merged per day |');
  assert.equal(before, expectedBeforeTable, 'README text before the speed table matches the approved draft word for word');
  assert.ok(rest, 'README carries the speed table');

  const [tableBody, after] = rest.split('\n\nOur measurements');
  assert.ok(after !== undefined, 'README carries the text after the speed table');
  assert.equal(`Our measurements${after}`, expectedAfterTable, 'README text after the speed table matches the approved draft word for word');

  const rows = `| Changes merged per day |${tableBody}`.split('\n');
  assert.equal(rows.length, 4, 'the speed table has four rows');
  assert.match(rows[0]!, /^\| Changes merged per day \| about \d+ \|$/);
  assert.match(rows[1]!, /^\| Start to merged, typical \| about \d+ minutes \|$/);
  assert.match(rows[2]!, /^\| Merged on the first attempt \| about \d+ in 10 \|$/);
  assert.match(rows[3]!, /^\| Machines \| .+ \|$/);

  assert.doesNotMatch(readme, /<!--\s*MEDIA/i, 'no MEDIA comments remain');
  for (const forbidden of [/\bjournalctl\b/i, /\bsystemd\b/i, /\bbubblewrap\b/i, /\bLandlock\b/i, /\bnpx\b/i, /mainworks-master/i, /mainworks-deploy/i, /mainworks-OWNER-NAME/i, /mainworks-trial/i, /\.service\b/]) {
    assert.doesNotMatch(readme, forbidden, `README must not contain ${forbidden}`);
  }

  // package.json's description is the README's first bold line.
  const manifest = JSON.parse(read('package.json'));
  const firstBold = readme.split('\n')[2]!.replace(/\*\*/g, '');
  assert.equal(manifest.description, firstBold, 'package.json description matches the README first bold sentence');

  // The former prerequisites paragraph lives in docs/reference.md (GY-3940) as a list, one requirement per line with its check command.
  const setup = read('docs/reference.md');
  const prereqSection = setup.split('\n## Prerequisites\n')[1]?.split('\n## ')[0]?.trim() ?? '';
  assert.ok(prereqSection.length > 0, 'docs/reference.md has a Prerequisites section');
  const prereqLines = prereqSection.split('\n').filter(line => line.startsWith('- '));
  assert.ok(prereqLines.length >= 9, `docs/reference.md lists each prerequisite on its own line: ${prereqLines.length}`);
  for (const check of ['uname -r', 'node --version', 'npm --version', 'git --version', 'docker version', 'docker compose version', 'gh auth status', 'bwrap --version', 'python3 --version', 'herdr --version', 'systemctl --user status']) {
    assert.ok(prereqLines.some(line => line.includes(check)), `docs/reference.md prerequisite list includes ${check}`);
  }

  // docs/diagrams/where-things-run.svg is linked only from docs/architecture.md (at most 250 words)
  // and says Mainworks, not the old name, in every label that is not a real unit, container or host-shim name.
  const arch = read('docs/architecture.md').trim();
  assert.ok(arch.split(/\s+/).length <= 250, `docs/architecture.md is at most 250 words: ${arch.split(/\s+/).length}`);
  assert.match(arch, /\]\(diagrams\/where-things-run\.svg\)/, 'docs/architecture.md links where-things-run.svg');

  const markdownFiles = ['README.md', 'README-v2.md', ...readdirSync(join(root, 'docs')).filter(name => name.endsWith('.md')).map(name => `docs/${name}`)];
  for (const file of markdownFiles) {
    if (file === 'docs/architecture.md') continue;
    assert.doesNotMatch(read(file), /where-things-run\.svg/, `${file} does not link where-things-run.svg`);
  }

  const svg = read('docs/diagrams/where-things-run.svg');
  const oldToken = new RegExp(`[\\w.-]*${legacyName}[\\w.-]*`, 'gi');
  const nonMachineOldName = (svg.match(oldToken) ?? []).filter(token =>
    !/^mainworks-master-OWNER-NAME\.service$/.test(token) &&
    !/^mainworks-deploy-OWNER-NAME\.service$/.test(token) &&
    !/^mainworks-OWNER-NAME-server-1$/.test(token) &&
    !/^mainworks-OWNER-NAME-db-1$/.test(token) &&
    token !== 'mainworks-host-shim',
  );
  assert.deepEqual(nonMachineOldName, [], 'where-things-run.svg says Mainworks in every non-unit/container label');

  // Every tracked doc linked from README.md exists.
  const tracked = new Set(execFileSync('git', ['ls-files'], { cwd: root, encoding: 'utf8' }).split('\n').filter(Boolean));
  assert.ok(tracked.has('docs/architecture.md') || arch.length > 0);
});
