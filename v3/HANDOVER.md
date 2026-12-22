# Resume the V3 pilot

Work in ~/code/mainworks-v3 on branch v3. This is the independent Go rebuild authorized by the Owner. Keep the Graphyard checkout and other installations separate. Start with git status, the last commits, [recorded results](docs/status.md), [the parity comparison](docs/parity.md) and [the plan](PLAN.md). The private pilot is at 6cc2bf3, tagged mw-27 (released after mw-28). Start with Factory → Work and Product → Quality. It includes the Product tabs and the work inspector's scoped receipts, scrolling activity and goal links. The engine unit uses product.conf, cases.conf and receipts.conf drop-ins. See docs/quality.md for the archive and docs/factory.md for navigation. Keep the explicit release map in .local/self/pilot-map.json. The .local/map-pilot.py helper only generates the original skeleton. Check observation text before enabling any new receipt. Compare the served revision with the release tag. The private pilot runs a separate project with no authority over the source installations.

## Development after the parity audit

See docs/operations.md for the optional registry, mw agents, mw attention, RequiredProofs and RepairLive. See docs/cutover.md for isolated rehearse-item intake. The installed pilot includes these capabilities. Its account pool remains disabled. Use a fresh disposable project for the changed policy. A status feed must come from the trusted provider integration. No real provider access or spending was enabled.

## Latest rehearsal

Read the December 15 evening entry in [recorded results](docs/status.md) before using older counts below. The Mainworks isolated database transfer and rollback passed. The production writer remains on V2 for each project. Pausing dispatch leaves GitHub observation jobs running. Use a fresh native snapshot after all writers drain. Generate the verified logical backup from the same fixed copy. Keep the private rehearsal receipts outside Git. The local pointer is `.local/handoff-active`. The read-only work dashboards use loopback ports 18977 (Mainworks), 18976 (Cortex) and 18975 (OpenSDR).

## Current authority

- Graphyard V2 serves dbfcab80840. Planning and scheduled dispatch are paused. User units mainworks-master and mainworks-deploy remain disabled and stopped. Keep the original holds, workspaces and leases intact. A healthy HTTP response does not prove a Lead is working.
- OpenSDR and Cortex on worker-east still use V2. Snapshots are point-in-time rehearsals. Do not start a restored dispatcher, treat a V2 approval as current, or enable a second writer against any project.
- The V3 release trial controls only .local/self/engine.git. The private upgrade command imports a fixed Git bundle. It is unsuitable for general tasks. Never start another update using that command for an unrelated goal. Build an appropriate trusted project configuration and review the scripts first.
- Restoring V2 dispatch would require confirming no other writer, reconciling outstanding edits, assignments and publication state, re-enabling its two units and explicitly resuming planning and selected work. The pilot never does this on startup.

## Verify without modifying production

The PostgreSQL pilot container is mainworks-v3-pilot-db. Keep its persistent volume and the 0600 files under ~/.config/mainworks-v3. Never print environment values or copy logs, application data or archived credentials into Git.

```sh
source .local/test-env
go vet ./...
go test -race -count=1 ./...
export MW_PROJECT="$(cat .local/self/upgrade)/project.json"
.local/self/current/mw version --json
.local/self/current/mw state | jq '.work[] | {id,stage,candidate}'
systemctl --user status mainworks-v3-{engine,pilot,math}.service
```

The engine dashboard reads the independently installed binary at .local/self/current/mw. Its tailnet port is 8451. Invoice uses the project path in .local/proofproject on 8449. Math uses .local/math-env on 8450. Only the latter two services use bin/mw. The private guide on 8448 is generated with ~/.local/share/mw-guide-venv/bin/python render.py in ~/Documents/mainworks-review. The local browser, validate-site, engine-ui and factory scripts under .local exercise the guides, responsive layouts and telemetry. The 24-hour transient unit mw3-pilot-watch samples services and hosts every five minutes into ~/.config/mainworks-v3/health.log. It records observations only while the host and service remain up.

## Migration checks

The private directory ~/.config/mainworks-v3/migrations holds each source file, verification reports, Git mirrors, continuity summaries, exported archives and isolated restore results. Each project has separate mw3_PROJECT_archive and mw3_PROJECT_restore databases. Older Cortex emitted plain JSON even when named .gz. The compressed wrapper was compared against those original bytes.

```sh
for project in mainworks opensdr cortex
do
  bash .local/check-counts "$project"
  bash .local/reconcile "$project"
  bash .local/archive-browser "$project"
done
```

Use [migration](docs/migration.md) and [continuity](docs/continuity.md) for portable commands. All three isolated restore, count, scenario and work comparisons passed. The checks above depend on the private rehearsal paths. Redundant test exports were compared and removed. Original protected files, archive bytes, reports and restored databases remain available. The restored schema history is rebuilt by V2, so compare schema versions and every business table. Verify the feature config against the same commit as the mirror. The app trials run in a separate network namespace with disposable data. Their private outputs are under the path in .local/shadow-root.

## Next release decision

Consult the project-specific blockers and switch sequence in docs/parity.md. Resolve every item with missing policy, unexplained disposition or unfinished proof. Preserve external artifacts. Verify access isolation, recovery and rollback using a nonproduction deployment of the same application and gate set. Capture a fresh snapshot at a writer freeze. Mainworks goes first. Require separate proof for OpenSDR and then Cortex. Keep Docker for now. The five-pair K3s experiment and the parallel Builder trial are documented in docs/compute.md and docs/parity.md.

## December 13, late shift

- The cutover command is read-only. See [cutover planning](docs/cutover.md). The latest draft holds 67 Mainworks, 41 OpenSDR and 9 Cortex items. These are overlapping conditions on Mainworks items including 58 holds, 16 assignments and 15 pending checks. Never release work by deleting conditions from a draft.
- The original Mainworks snapshot mirror was shallow. A separate private rehearsal copy at the migration root under `full-Vgw6Hz/mainworks.git` now has 24,894 commits reachable from main. Two missing parents came from the local Graphyard object database. Full Git fsck and the dry run passed with identical main and zero shallow-history blockers. The original backup is untouched.
- Review [pre-merge testing](docs/premerge.md) and [activation trials](docs/rollout.md). The GitHub transport uses a dedicated SSH executable. Its offline Git server test exercised a rejected push, an accepted push, retries and remote advancement. No production credentials or pushes. Deployment trials cover actual HTTP process restarts and compatible-schema rollback. The isolated pre-merge command does not cover all worker roles. Never enable production on this evidence alone.
- The full V2 browser rehearsal is in the directory recorded by `.local/browser-trial`. Check browser.log for the final summary. The first run lacked a built dist and was stopped. The replacement runs npm run build before the browser command in its own network and process namespaces. Keep its result separate from the 15 core scenarios.
- Check the local user timer mw3-continue and its private clone at ~/.config/mainworks-v3/continue/work before starting new implementation. Its work needs review and integration. The timer cannot publish production changes. The self-hosted pilot uses the latest project file referenced by `.local/self/upgrade`. Select a work item by ID in state output. The last array element may be an older item.

## Direct legacy rehearsal, December 14

Use scripts/migrate-legacy and docs/migration.md with a freshly built mw. This is a private import, never a writer transfer. Tested original 145df7bd76d CLI and 2026.10.18.1 APIs against disposable source and restore databases. Both matched two synthetic items. Tested a wrong receipt, a populated destination, a damaged file and rollback. Schema 1 has no worker_checks. Do not convert a missing table into a passed check.

Fresh independent script runs matched 75 OpenSDR items (41 held, 5 pins) and 38 Cortex items (9 held, 0 pins). These projects are active on V2. A matching restore proves the snapshot contents only. Repeat after draining writers before activation. For a private dashboard work export capture a source receipt as described in docs/quality.md. Check the served snapshot date. Never use the optional history list to dispatch work.

## December 14 protected dashboard trial

Development branch now includes strict proposal mapping checks, the optional Git plan in scripts/migrate-legacy and the dashboard-http producer. The original trial used mw-26. Use docs/operations.md for the operator-owned wrapper and isolated trial. The private trial used .local/test-shadow under a user systemd unit with nested user namespaces. It passed against the real pilot release. The new producer is not bound to the running ledger. A policy change needs a new isolated project, never a silent update to in-flight work.

The December 14 reread of the three restored snapshots is in the private directory named by .local/pin-root. All final drafts matched the earlier files byte for byte. The optional script path reproduced the OpenSDR and Cortex drafts from verified backups. .local/recovery-path points to the recovery manifest, bundle and test restore of 43 clean worktrees. All heads were directly referenced in the private backup mirror. Verify worktrees again at freeze. No legacy work was released, no authority transferred and no account material copied. Check the operator's account choice, review production publication credentials and tag policy, preserve non-Git artifacts and reconcile unresolved work before attempting a writer change.
## December 14 checkpoint

The V3 work and case archives were checked against the real OpenSDR and Cortex exports over loopback on a disposable database. The browser opened the first and last items at 375 and 1440 pixels. All 113 work records and 90 case records matched. See docs/status.md for the five candidate test results. Never convert a candidate-authored test into a trusted V2 pin.

On the source machines, check current policy and writer state again. Complete the Mainworks installation rehearsal before transferring any production writer. The reviewed V3 release path checks the served revision and then runs the protected Live producer. An installation probe must support MW_DEACTIVATE for a failed first activation. The private pilot uses separate fixture roles.

The 30-minute systemd user timer mw3-continue.timer checks the current v3 branch in an isolated clone. Earlier uncommitted passes are retained separately. After all three verified production switches, mark migration-verified in the private continue directory and disable the timer.


## Pilot upgrade verified

The installed mw-27 tree matches v3 at 97d18e9. Its candidate and live dashboard checks and invoice denial passed. Four reviewed images across items 27 and 28 opened on desktop and mobile. Raw command output stays private. The source repository has no configured public remote. The pilot Git repository is isolated.

Next, reconcile the 15 pending source checks and source holds, confirm authorized production accounts and their limits, and verify the real release target and rollback. Do not retry the completed upgrade or treat the synthetic invoice as a production installation test. A missing list of available proofs grants no proofs. Repeating a draft formatting change in the timer clone will not advance that migration.

The post-pilot CLI commit 48fe1fd reports pending_check_heads separately. The read-only comparison in .local/pending-audit.py used .local/pending-heads from the restored worker_checks job input. The private file ~/.config/mainworks-v3/migrations/pending-review.json records the 15 trial heads, matching workspaces and isolated merge results. All 43 worktrees were unchanged on recheck. No trial verdict was issued. Use the trusted source producer with the exact trial commits before resolving any hold. Cortex’s Android tasks used .local/android21-ci and .local/apk-ram. Investigate the background dispatcher exception in .local/android21.log.

## December 14 evening

The V3 CLI in .local/target-mw was built with mirror binding. Regenerate plans for the exact destination path. Current drafts are .local/mirror-specific.json, .local/opensdr-target.json and .local/cortex-target.json. The project shadow dashboards use separate restored ledgers on loopback at 18975 and 18976. Neither has a dispatcher. OpenSDR's upgrade and rollback exercise used isolated ports and the source deployment script. See .local/sdr-switch.log. The original running revision was f08f1e5. Cortex GY-26 is now in the mirror. Its three checks passed on df2a8bf but have no V2 pins. See the status guide for the distinction.

The user service mw3-check-replay processes one saved trial at a time in .local/trials15. The 30-minute timer reads that queue, restarts interrupted runs once and publishes counts. It never attests results. GY-5638 failed the guide size assertion only on the candidate in a three-revision comparison. The first replay also recorded one failed E2E case without the case ID. Subsequent runs log case IDs. GY-5664 started before the four-worker limit and needs a bounded rerun of timed-out browser checks. Check the current receipts before repeating work.
