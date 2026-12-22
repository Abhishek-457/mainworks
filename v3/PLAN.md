# Mainworks V3

Build a small, independent factory in Go and PostgreSQL. Start with one repository on one trusted Linux machine. The existing Mainworks installation remains the authority for its own projects until an explicit cutover. No production writes or automatic upgrades in this experiment.

## Outcome

An operator describes a change and what must be true. An isolated Builder session works on a branch. Its exact commit enters a durable verification queue and releases the Builder. A separate runner checks the proposed integration and records a verdict. An independent reviewer judges the change and a Validator exercises the application where relevant. Only a verified, approved revision may advance the pilot branch. Record delivery and check the result independently. A failed action must say why and who can act next.

## Build order

1. Bootstrap this separate repository, decisions and resumable handover. Use local Git commits as checkpoints.
2. Implement one authoritative PostgreSQL ledger for work, assignments, jobs, evidence and release history. Reject stale owners, conflicting retries and evidence for another version. Store the verdict independently from its full details.
3. Exercise the worker path with a real disposable Git repository. Verify a candidate based on the current main, reject a moved base, publish without a forced push and recover from an interrupted acknowledgement.
4. Provide a local operator interface with active and waiting work, history, failure detail and a readable replay. Support actual worker commands without exposing database secrets to them.
5. Rehearse migration offline with verified backups, compare counts, list omissions, quarantine active assignments. No imported credential, approval or running job grants authority.
6. Run real Postgres integration tests and a complete isolated delivery, including deliberate failures. Record the commands, outcomes, remaining gaps and recovery procedure in HANDOVER.md.
7. Before self-hosting, prove safety under restarts, model exhaustion, host loss, disk pressure, simultaneous work and interrupted upgrades. Pilot on disposable repositories, then Mainworks itself, then opt-in installations one at a time. Keep rollback possible and compare against the existing scorecard.

## Decisions

Keep the coordinator and execution boundary small. Use PostgreSQL transactions and history, a short list of explicit commands, and disposable checkouts. Keep AI judgment separate from deterministic work. Resource exhaustion is an execution issue. Missing evidence cannot authorize delivery. Avoid infrastructure replacements until the pilot locates a measured bottleneck.

Measure median and p90 time to healthy delivery, completed outcomes, first-pass results, queue time, recoverable execution errors, retries, compute and supervision per outcome. Require zero lost changes, duplicate deliveries or stale approvals. Separate the reliability trial from throughput claims. One successful demo cannot establish that V3 is faster.

## Checkpoint after the first engine upgrade

Steps 1–6 are exercised in the pilot. Step 7 is underway. The pilot upgraded its own binary and verified it from a second machine. Read [the measured results](docs/status.md) and [the production transfer sequence](docs/parity.md). Do not interpret any local pass as proof that a V2 installation is safe to replace. Prioritize preserving existing authority and required checks over duplicating every old page.
