# Mainworks

**An open-source AI software factory: give AI coding agents a goal, get tested, reviewed, deployed code.**

Self-hosted autonomous coding agents (Claude Code, Codex and Gemini) build your goals.

[![License: Apache 2.0](https://img.shields.io/badge/license-Apache%202.0-blue)](LICENSE) [![Node 24+](https://img.shields.io/badge/node-%3E%3D24-green)](package.json)

[![AI coding agents ship one goal](docs/media/hero.gif)](docs/media/hero.mp4)

*One goal, start to live, hands-off.*

## Why not just Claude Code or Codex?

A coding agent is a robot arm: fast and precise, but it can't pick its next job, judge its own work, or recover when it stops. Run several and you end up doing all three for every one of them.

Mainworks is the factory around it: it hands each agent its next job, inspects every change, stops the line on a defect, moves work when an agent jams, and ships only what passed. You decide what to build; you don't stand on the floor. [Why Mainworks exists](docs/how-mainworks-works.md#why-mainworks-exists)

## What it looks like

![Work page listing changes by stage](docs/media/work.png)

**Work** shows every change's stage.

![One change with goal, checks, review](docs/media/change.png)

**Each change carries its proof**: requirement, test and reviewer.

![Lead page with conversation and decisions](docs/media/lead.png)

**Lead** summarizes progress and what needs you.

![Code map of Mainworks in 3D](docs/media/map-3d.png)

![Code map of Mainworks in 2D](docs/media/map-2d.png)

![Feature Map listing what Mainworks does](docs/media/feature-map.png)

![Tests page tiling each feature's coverage](docs/media/feature-coverage.png)

![Overview with merges and change states](docs/media/overview.png)

## How it works

![Pipeline running from goal to watch](docs/media/pipeline.svg)

1. **Goal** — you state it; Lead writes checkable requirements.
2. **Build** — an agent writes the change and tests in a sandbox.
3. **Review** — another agent reads the diff and runs the proof.
4. **Merge** — lands on latest main; the batch gate tests main and reverts what breaks it.
5. **Deploy** — verified main runs `delivery.deploy.uat`, UAT cases, then `delivery.deploy.production` (`~/.config/mainworks/<install>/deploy.env`, mode 0600).
6. **Watch** — failed releases roll back and reopen.
7. **Goal review** — once a goal is live, a reviewer walks it on your dashboard and files each shortfall.

## Release check without smoke

`mainworks lead config gateSmoke=off` leaves the shared smoke case out of each release check on this install. The daily run still covers smoke and files each failing step. `mainworks lead config gateSmoke=on` runs smoke in the release check again.

## Try it

Needs Linux, Docker, Git, Node 24 and a Claude Code, Codex or Gemini account.

```sh
git clone https://github.com/cryptob1/mainworks.git && cd mainworks
npm ci && npm run build
node bin/mainworks.mjs up --repo OWNER/NAME
```

`up` prints a link to connect an agent and type your first goal.

`mainworks doctor` checks prerequisites; see the [setup guide](docs/setup.md).

## How fast is it?

Mainworks building itself:

| | |
|---|---|
| Changes merged per day | about 60 |
| Start to merged, typical | about 25 minutes |
| Merged on the first attempt | about 7 in 10 |
| Machines | 24-core coordinator, 2 testers |

Our measurements; your tests set your speed.

## What to run it on

**Use a dedicated server, not a shared virtual one.** Shared CPUs get throttled; our shared 8-core server lost 60 to 75 percent of its CPU.

A good fit: a [Hetzner dedicated server](https://www.hetzner.com/dedicated-rootserver/) from the AX line with 64 GB RAM — roughly 50 to 110 US dollars a month; check the current price. (No affiliation with Hetzner.)

Add machines with `mainworks host add` below.

## Run Mainworks on several machines

Mainworks runs one coordinator per project. The heavy work, building, testing and reviewing, goes to any machine you add, so more machines means more changes at once.

1. Put your machines in one Tailscale tailnet.
2. From the coordinator, add each machine. It asks for that machine's sudo password once.

   ```sh
   mainworks host add you@build-1
   ```

3. Let it run builders as well as tests:

   ```sh
   mainworks host sessions gy-compute@build-1:2222 3
   ```

4. Running another project on the same machines? Share them, then add them from that project's coordinator. No sudo needed.

   ```sh
   mainworks host share build-1 "$(cat other-project-key.pub)"
   ```

Each project gets a fair share of every machine. A machine that goes away or runs hot is skipped until it is back.

To keep coordinators from reaching anything but the build machines, tag them in your tailnet policy:

```json
{ "src": ["tag:mainworks-server"], "dst": ["build-1", "build-2"], "ip": ["tcp:2222"] }
```

## Is it safe to let AI coding agents do this?

- Sandboxed agents cannot push to main; only reviewed, tested changes merge.
- Writers never approve or prove their own changes.
- Code and secrets stay on your server, reaching only Git and agent providers.
- Every decision is recorded.

## Work with a factory from Slack

Create a Slack app from [the manifest](integrations/slack/manifest.json) with Socket Mode on, invite it to a channel, and pipe its app and bot tokens into:

```sh
mainworks lead slack connect CHANNEL-ID YOUR-SLACK-ID
```

`mainworks lead slack allow SLACK-ID` adds people.

## Learn more

- [How the parts fit together](docs/architecture.md)
- [Running several projects on one server](docs/shared-server.md)
- [Contributing](AGENTS.md)

