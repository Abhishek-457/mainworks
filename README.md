# Mainworks

**Mainworks coordinates AI coding agents that work on the same software project.** It’s open source and runs on your own infrastructure.

You describe a change you want. Mainworks assigns tasks to your agents, tests their changes together with the latest code, and requires an independent review before merging. If a test fails, the agent that wrote the code can see which check failed and try again.

[Get started](#get-started) · [Connect your agents](v3/docs/operations.md#1-plan-the-work) · [How it works](v3/docs/factory.md) · [Apache 2.0](LICENSE)

## What are my agents working on?

Each dial counts changes at one stage of delivery. In this replay, **two changes are being built and a third is under review**. Select a stage to see the tasks. Drag the timeline back to see where a change got stuck.

![Factory dashboard with two changes in Building and one in Review.](docs/media/factory-v3.png)

## Why use Mainworks with Claude Code or Codex?

When several agents work at once, someone has to divide up the work, check that the changes work together, and track which version reached users. Mainworks handles that coordination.

![Left, agents working independently follow tangled paths. Right, agents coordinated by Mainworks move in formation.](docs/media/agent-swarm.png)

The **Lead** is the agent that turns your goal into tasks and describes how to tell when each one is done. **Builders** write the code in separate branches. A **reviewer** checks each change against the request. You can follow the whole process in one dashboard.

## A real example from the dashboard above

We used Mainworks to improve its own dashboard. The old display might say “4 in testing.” We couldn’t tell whether all four tests were running or three were waiting to start.

Our request was simple. **Show how many jobs are running and how many are waiting at each stage.** The “2 running” label under Building in the first screenshot is part of that change.

Mainworks tracked the request as **#5982**. Tests and review sent it back three times. The fourth attempt passed. Here’s how to read the record below.

- **Candidate · Passed** means the proposed change passed its checks before merge.
- **Live · Passed** means Mainworks checked the deployed dashboard. Both entries show the same code version, `895f07cefa`, so we know the tested version reached the server.

![Delivery record for change 5982 with the last failed test and matching version numbers before and after deployment.](docs/media/validation-v3.png)

That version check answers “Did we deploy the right code?” To answer “Can a user complete the task?”, [define the steps users take](v3/docs/quality.md#feature-flows) and [set up browser tests](v3/docs/qa.md).

## Get started

Mainworks V3 is available as a **local pilot**. Build the command-line tool on a trusted Linux machine with Go 1.25 or later and a recent version of Git.

```sh
git clone https://github.com/cryptob1/mainworks.git
cd mainworks
cd v3
go build -o bin/mw ./cmd/mw
```

Building the tool creates `bin/mw`. To run your first project, [connect a Git repository and a dedicated PostgreSQL database](v3/README.md#use-another-trusted-project), then configure the commands that build, test, review and deploy changes. Start with a disposable repository. Those commands run with your user permissions, so keep credentials outside the workspace.

[Read the dashboard guide](v3/README.md#reading-the-dashboard) · [V2 documentation](README-v2.md) · [Migrate from V2](v3/docs/migration.md)

## Contribute

[Report a bug](https://github.com/cryptob1/mainworks/issues/new) with the steps you took, what you expected and what happened. To contribute code, start with the [repository guide](AGENTS.md).
