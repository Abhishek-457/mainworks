# Working on Mainworks

Keep it simple. Build the simplest thing that meets the criteria and gives users a good experience. Do not over-engineer: no defensive layers, extra gates, permission checks or tests for hypothetical cases. Prefer deleting code to adding it. Agents are capable: do not build process around corner cases.

## UX standard

UX standard: write for the owner first. One plain sentence per idea. Show state, numbers and the one next action, not prose. Keep internal ids, jargon and agent-to-agent chatter out of the primary view; Details holds the rest. An error says what to do in one line and is never false. Show nothing twice. Every page works at 390 and 1280 px with no horizontal scroll.

Keep the control plane independent of agent runtimes. Herdr is the first integration, not the source of ownership truth.

The initial MVP is a single-agent bootstrap under the operator's supervision. Do not launch other agents for bootstrap work. Once Mainworks's own repository is connected and its gates are active, claim subsequent implementation work in Mainworks and use its assigned worktree.

Autonomy is the default: agents act without asking. The human operator keeps exactly three decisions: goals and priorities, money and accounts, and credentials for people. The master applies every other decision (release, unblock, requirements, rework, close, grant, attest) at once with its own operator-agent identity. Never ask a human to run a command an agent identity is permitted to run.

Domain mutations must be transactional, append history, and enforce principal identity and lease epochs. Never add a client-controlled arbitrary lifecycle-state endpoint. Do not grant implementation workers trusted evidence-producer credentials. Never weaken a task's requirements to make its implementation pass.

Run `npm run build` and `npm run test:affected -- <your bound proof test files>` for domain/API changes: it runs the tests your change affects plus those files; `npm test` is for whole-suite runs by hand. Tests use `withDatabase(label)` from `tests/helpers/postgres.ts`, a unique database on a shared temporary Postgres cluster; do not substitute production data. Tests create every temporary directory with `temporaryDirectory(label[, parent])` from `tests/helpers/temp-dirs.ts`. Keep README.md short and current: it is the only documentation page; procedures agents need live in CLI text (`mainworks guide`, `master guide`), and docs/ holds only the walkthrough media. Keep external I/O outside coordination transactions.

The CLI is `mainworks` and its settings are `MAINWORKS_*`.

No secrets belong in Git. `.mainworks/credentials.json` and `.env` are local-only. Installation credentials belong under `~/.config/mainworks/<install>/` with mode 0600, never in a repository. Installation and deployment changes go through `src/install/`, the Dockerfile and `compose.yaml`. Preview infrastructure changes with `mainworks install --plan` before applying (no GitHub App, branch protection or Actions gates; the merge writer deploy key, or a repository-scoped fine-grained token where deploy keys are disabled, is the only GitHub access).

<!-- mainworks -->
## Mainworks coordination

This repository uses Mainworks for ownership and delivery gates; ignored
`.mainworks/connection.json` names the control plane and the machine-specific
CLI and connection settings. Never put credentials in AGENTS.md or Git.

Before editing, claim an authorized work item and use its assigned worktree.
Never weaken requirements, and never use an operator/producer token for
implementation or proof. Act without asking, and record blockers with the CLI.
Submit with `complete GY-N EPOCH --head SHA`; make `complete` your last action.
For any procedure, run `node $MAINWORKS_CLI guide TOPIC`
(worker: claim, sync, complete, park, blocked; reviewer: review; producer: proof; `guide` alone lists the rest).
<!-- /mainworks -->
