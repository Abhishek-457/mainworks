# Reference

The detail the [getting-started guide](setup.md) leaves out.

- `mainworks guide setup` prints every prerequisite check and fix; `mainworks doctor` verifies a host.
- An install made under the former name keeps working: its next start moves it to the `mainworks` command and `MAINWORKS_*` settings, and the former settings are still read.

## Prerequisites

- Linux 7.0+ with Landlock ABI 9+ (`uname -r`; Ubuntu 26.04: `sudo apt install linux-image-oem-7.3`)
- Node 24+ and npm (`node --version`, `npm --version`)
- Installing Node 24: Ubuntu/Debian: `curl -fsSL https://deb.nodesource.com/setup_24.x | sudo bash - && sudo apt install nodejs`, Arch: `sudo pacman -S nodejs npm`, macOS: `brew install node@24`
- Git (`git --version`, `git remote -v`)
- Docker with Compose (`docker version`, `docker compose version`)
- GitHub CLI (`gh auth status`)
- bubblewrap (`bwrap --version`)
- Python 3 (`python3 --version`)
- Herdr (`herdr --version`; install: `curl -fsSL https://herdr.dev/install.sh | sh`)
- systemd user manager (`systemctl --user status`)
- An account for at least one agent: Claude Code, Codex or Gemini

## Who decides what

- You decide goals, money and credentials.
- Tell any agent; reverse relayed answers under Needs you.
- The master handles blockers.
- Only `now` items start. File work that must wait with `"horizon": "next"` or `"later"`; `lead horizon GY-N now REASON` starts it.

## Host

- Docker and Compose: on an AppArmor host up loads the `mainworks-trial` profile with sudo.
- Batch gate trials need Docker and Compose even for `--local`.
- Fair sharing: each worker, reviewer and producer session gets equal CPU and disk weight.
- Each session also gets a memory share: host memory in proportion to cores divided by live sessions, never under two cores.
- A lone session may use the whole machine.
- The loop, master, server and database weigh more, so they answer under load.
- `mainworks master status` → `sessionUsage` and Settings → Workers show each session's use beside its share.
- The overload alarm fires only when a session is saturated and over twice its share for five minutes.

## Lead sandbox

- The Lead runs in a sandbox by default, like every agent.
- On a host that is already a sandbox, such as a cloud machine, turn it off from the host shell: `mainworks lead config leadSandbox=off`.
- It takes effect at the next Lead launch; the Lead then sees host processes and the install directory, and its `lead restart` acts directly.
- `mainworks lead status` says when the Lead runs unconfined; `leadSandbox=on` restores the sandbox.
- Builders, reviewers, planners and caretakers stay sandboxed either way.

## Compute machines

- A compute machine lends Mainworks its CPU and nothing else.
- Batch gate trials and worker checks send it test shards first, falling back to the coordinator only when none is ready.
- A Builder check whose take loses its database returns to the queue; concurrent newer heads revalidate before replacing, keeping only the newest valid head.
- Add one with `mainworks host add you@HOST` in a terminal. It asks for that machine's sudo password once.
- It creates the unprivileged `gy-compute` user (no sudo, not in the docker group) with rootless Docker.
- It limits this machine's SSH key there to `mainworks-host-shim`: no shell.
- On a CPU with turbo or boost, setup asks whether to keep turbo or boost off across reboots. Yes installs a boot unit that turns it off; no changes nothing.
- Running `host add` again is a no-op. Later installs and releases update the helper without sudo.
- When `dockerd-rootless-setuptool.sh` or `slirp4netns` are absent, setup fetches static copies into `gy-compute`'s home. The machine needs `curl`, `python3` and `git`.
- Another install can use a prepared machine without root: run `mainworks host share HOST PUBLIC-KEY` here with its ssh-ed25519 key, then `host add` there.
- `mainworks host unshare HOST PUBLIC-KEY` removes that key.
- No SSH login of your own on the machine: `mainworks host prepare` prints the one-time sudo script to run there, then `mainworks host add gy-compute@HOST`.
- `host add` refuses an unreachable host, one without Docker, a plain-shell key, root or a docker-group user.
- Settings → Workers lists every host with cores, temperature, CPU steal, active runs and whether turbo is off; an unreachable host shows Away.
- Compute-only port: where port 22 is Tailscale SSH (which ignores keys), setup starts OpenSSH for `gy-compute` on port 2222, key-only and shim-only.
- On such a machine add `gy-compute@HOST:2222` or an alias from `~/.ssh/config`.
- Agent sessions on a host: `mainworks host sessions gy-compute@HOST 2` lets it run up to two worker sessions at once. 0 turns it back to test shards only.
- Claude, Codex, OpenCode and Cursor builders start there first, while it has room and is under its heat limit; this machine runs them only when no host has room.
- The account's login goes over SSH into the container's memory for that one session. It is never written to the host's disk and is gone when the session ends.
- A login the provider refreshed comes back here.
- The remote session's commits and changed files show up in the worktree here as it works.
- Its `mainworks` commands run here, so `complete` submits the commit it made.
- A resumed builder also gets the commit its brief names as the stopped attempt's saved work, under `refs/mainworks/source/COMMIT`.
- Its checkout stays on the branch it was given.
- The builder brings that work in with `git cherry-pick` or `git merge`.
- Work that was thrown away is not handed over.
- If the saved commit is missing here, the builder does not start and the dispatch reports why.
- A host that drops ends its session, and the item goes back to the queue.
- `mainworks master status` lists each session's host under `remoteSessions`.
- `host sessions` refuses a host whose helper is older than this release; run `mainworks host add you@HOST` again first.
- Tailnet check rule: Tailscale SSH rules reaching a host must use action `check`, never `accept`. `host add` warns if port 22 lets your account in unattended.
- `mainworks host remove USER@HOST` removes one; `mainworks host list` lists all, with whether turbo or boost is off on each.
- Add only machines you own: a host can forge its own shard results.
- Tests naming Docker, nested confinement (bwrap, unshare, landlock), npm exec or /var/tmp stay on the coordinator.
- Every other test, database, browser and loopback servers included, runs on compute machines first.
- Dropped shards hand back automatically. `mainworks master status` → `remoteShards` reports each machine.

## Accounts and multi-session capacity

- Workers and reviewers run headless, logged per item (`mainworks guide runtimes`).
- One account can run several sessions at once: `mainworks master registry account set NAME --max-sessions 3 --reason "allow parallel sessions"`.
- That cap is shared across every install on the host.
- A held account shows the provider's own sentence and reset time.
- Where a SAML organization or org policy blocks deploy keys, `--push-auth gh` pushes with your gh login instead of a deploy key.
- Sharing one machine across installs: the [shared server guide](shared-server.md).

## Onboarding a project

- Onboarded means main's `mainworks.json` declares `e2e.serve`, serving the real app on `$PORT`.
- Example serve: `{"command":"PORT=${PORT:-3000} npm start","url":"http://127.0.0.1:3000/","readySeconds":60}`.
- It also declares a `featureMap`: name, path or command, and traps, such as `[{"name":"Home","url":"/","traps":[]}]`.
- Every batch check and deploy check runs the feature map.
- A missing serve, missing feature map or placeholder serve shows as a Master fault in `mainworks master status` and Setup.
- The Lead files work to add them.

## Your app's address and live deploys

- Add `"app": { "url": "https://HOST.TAILNET.ts.net:PORT" }` to `mainworks.json` on main, never `127.0.0.1`, `localhost` or `::1`.
- The top bar then shows Open app, and Settings → Delivery shows the live commit and link.
- Work counts a merge as shipped once the live commit contains it.
- For apps deployed elsewhere (e.g. Railway), point `mainworks.json` at its version endpoint, answering a plain SHA or JSON `commit`/`sha`:

```json
{ "app": { "healthUrl": "https://your-app.example.com/version" } }
```

- Or declare several external apps under `delivery.applications` (`id`, `directory`, `versionUrl`).
- Mainworks polls each at most once a minute and never deploys or previews them.
- `mainworks master status` lists each as current, deploying, lagging or failed.

## Delivery feedback and publishing

- Work's **Taste** feed shows recent deliveries with evidence.
- **Looks good** records your call; **Send back** opens a follow-up item and proposed lesson.
- Verified deploys publish `@cryptob1/mainworks` with npm OIDC provenance plus both GHCR images via Actions — no host publish token.
- `mainworks guide publishing` covers owner setup.

## Architecture map

- `mainworks architecture --repo DIR --rev REV --out FILE` writes one revision's architecture as JSON. It reads committed files only, never the worktree.
- `--previous FILE` keeps component ids from an earlier document. `--cache DIR` keeps each file's facts, so a repeat run reads no file.
- Component kinds: `module` (a source directory outside workspace packages), `library` (a workspace package, app or shared), `external` (an imported npm package).
- Each component names the rule that made it: `workspace-package`, `source-directory`, `root-modules`, `override` or `external-package`.
- Inside a package, `src/model/**` is one component. Files directly in `src/` form `src (root modules)` when `src/` has subdirectories.
- Tests, `node_modules`, build output, vendored code and fixtures are never modules.
- Size signal: lines and bytes skip `.d.ts` declarations, generated files (an `@generated` or `DO NOT EDIT` header) and minified files. Module counts include them.
- Links carry file:line evidence. Imports and literal `fetch('/path')` calls to a served route are `observed`; templated or env-var base URLs are `inferred`.
- An import of a re-export barrel links to what the barrel re-exports.
- Responsibility, first match wins: `override`, `manifest-description`, `readme` (first paragraph), `barrel-comment` (the directory's index or same-named entry file), `module-comment` (the most-imported module's leading comment), `names`.
- Ids carry over by manifest name, then path, then Git rename following when half a component's modules moved.
- A merge keeps the largest contributor's id; the others are listed under `retired` with `merged_into`.
- The loop posts each revision's document to `POST /api/architecture/graphs` (`document`, or `sameAs` an unchanged earlier revision). Revisions are immutable, so a repeat post stores nothing.
- `GET /api/architecture?repository=` answers `served`, `shown` (the served revision or its nearest ancestor with a graph), `pending` (the served revision while its graph is missing), `rolledBackFrom`, `main` and `knowledge`. `GET /api/architecture/blob?revision=&path=` answers a file at a revision.
- `knowledge` is the knowledge base at the shown revision, the one read the Map and agents share: the document's components, each with its `district` and `purpose`, and its links with the rulings applied (`ruled_out` holds the denied ones).
- The Map draws `knowledge` as a town (`web/pages/map-town.ts`): one building per component on the layout engine's lots, sized by its lines.
- A building's shape follows its role (tanks, tower, office, plant, then hut or warehouse by size, else office). The 24 largest of a district stand on their own; the rest share one labelled block. One road per linked pair.
- Three.js draws the town in 3D (`map-3d.tsx`, a chunk of the dashboard bundle), and a browser without WebGL gets the same town from above in SVG (`map-2d.tsx`).
- `mainworks map PATH|NAME` prints what the Map's building panel shows for the file's component: purpose, responsibilities, gotchas, source, and each link with the line it is observed at.
- With no argument `map` prints the digest: one line per internal component. `ask` starts its investigator with it, and the Lead adds the planned components' lines to a Builder's brief.
- Both read `GET /api/architecture/card?query=`: the digest and the internal `components` with no query, else one component's card.
- The Map's themes (Frontier, Highlands, Colony) and its motion live in `web/pages/map-themes.ts` and `map-3d.tsx`; `GET`/`POST /api/map-preferences` keep each signed-in viewer's `{ theme, view }`. Pause or prefers-reduced-motion stills the base.
- Override in `mainworks.json`; a malformed entry becomes a document warning and extraction continues:

```json
{ "architecture": { "exclude": ["scripts"], "components": [{ "name": "engine", "paths": ["src/engine", "src/engine.ts"], "kind": "module", "responsibility": "Runs the merge loop." }] } }
```

- An entry without `paths` only sets the responsibility of the component with that name.
- `{ "name": "control-plane server", "service": "server" }` renames the service a deploy file calls `server`.
- Deploy files add `service`, `job` and `storage` components. Each ecosystem is one extractor file in `src/architecture/extractors/`: `compose`, `dockerfile`, `railway`, `systemd`, `package-bin`, `sql`, `drizzle`.
- A service's entry comes from its command: `node`, `tsx`, `pnpm --filter X start`, or a Dockerfile CMD run in its WORKDIR. A `dist/` path maps back to `src/`.
- A service owns the modules only its entries reach. Components holding modules that two or more services reach are listed as its `libraries`.
- A healthcheck or published port makes a `service`; without one it is a `job`, with one wing per `…Loop(` or `setInterval(` call in its entry.
- `storage` lists tables from `CREATE TABLE` strings and drizzle `pgTable`. Responsibility rules: `deploy-command` for services and jobs, `tables` for storage.
- More edge kinds: `deploy` (compose `depends_on`, or a URL naming another service), `data` (a query or drizzle call on a table), and inferred `event` (a table one service inserts into and another polls with `SKIP LOCKED`).
- An inferred link can be investigated: `POST /api/architecture/investigate` files one read-only investigator ask (`GET /api/investigator-asks`), and its CONFIRMED or DENIED verdict becomes a ruling keyed by the evidence's fingerprint (`GET /api/architecture/rulings`).
- A confirmed edge turns `confirmed` with its ask linked; a denied edge moves to `ruled_out`; either stands until the evidence changes.
- Without an edge the same call is the loop's pass (at most five asks for inferred links with neither a standing ruling nor an open ask).
- `unknown` lists what cannot be read statically, with the reason: a catch-all route, an app under `apps/` that nothing starts, a deploy command that starts no module.
- `mainworks architecture layout [--doc FILE | --repo DIR --rev REV] [--anchors FILE] [--seed SEED] [--tidy] [--out FILE]` computes a deterministic layout from an architecture document and persisted anchors.
- Districts are placed on a fixed square spiral by first appearance (`external` for third-party packages, top-level directory for internal components, `root` for root modules). Each district reserves at least 50% free slots for growth.
- Existing components keep their exact persisted placement across revisions (including renames, which show the new name at the same slot).
- New components are placed by a seeded force layout with neighbours fixed into the free slot in their district nearest their strongest neighbour.
- Campus style transitions by internal component count: `workshop` (0–3), `courtyard` (4–7), `campus` (8–14), `districts` (15+).
- Building size classes come from module counts and are explained with module and line counts in panel data: `shed` (0–2), `house` (3–7), `hall` (8–19), `tower` (20+).
- Removed and merged components become vacant lots at their former slot for 10 revisions (merged lots name the component they merged into) and their slot is not reused until the lot expires. `--tidy` clears vacant lots and compacts active placements.
- Decorative roads, rail and river are generated solely from the repository seed and never from dependency edges; the legend data states this explicitly.
