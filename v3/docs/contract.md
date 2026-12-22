## What the pilot demonstrated

The invoice example is a scripted exercise on a disposable repository. In the first attempt the Builder implemented the download and the Test Runner checked the owner and a missing invoice. The Code Reviewer checked file scope and formatting. All three passed. The Validator then requested invoice 123 as Bob. He received Alice’s 11 bytes. The Validator rejected the change before merge.

On the second attempt Alice received 200 and Bob received 403 with zero bytes. The Merge writer advanced the local main branch. The Deployer copied the code to a revision-specific directory. A fresh process started that copy, made both HTTP requests and passed. This is a local test of the real interface. The demo uses synthetic identities and has no persistent customer endpoint. It does not measure model judgment, browser screenshots or throughput.

## One outcome, seven assignments

| Entry | Worker and input | Successful exit | What stops progress |
|---|---|---|---|
| Ready or rework | Builder receives the brief, current main and any previous submission | Queued with a saved commit | Missing commit or a defect returns to rework |
| Queued | Test Runner prepares the submitted change on current main and runs automated checks | Review with the exact candidate and base | Conflict or defect returns to rework |
| Review | Code Reviewer checks the candidate against the brief | Validation | A rejected change returns to rework; a moved main requeues for a fresh test without a defect |
| Validation | Validator tries the product interface | Approved | A failed scenario returns to rework; a moved main requeues for a fresh test without a defect |
| Approved | Merge writer compares main with the tested base | Merged | A moved base discards the approval and queues another check |
| Merged | Deployer publishes the landed revision and records a tag | Released | A failed deployment remains merged for retry |
| Released | Validator probes the deployed revision | Live | Failure remains released with the reason visible. With `RepairLive` it returns to rework instead, and with `Rollback` as well the last fully verified release is restored once while the item is repaired |

Building and Testing denote active work. The ledger keeps the original stage key `verifying` for Testing. See [Factory](factory.md) for the full stage list. A queued commit consumes no Builder session. A single command can run one assignment or continue through the sequence. The Coordinator can select work automatically by priority and readiness. Builders can work concurrently. Two batches progress through testing in parallel by default: `mw loop` and `mw drain` start ten workers without a flag, or one per test lane above ten, and the project's two default test lanes both admit work on fresh and upgraded installations. One proposed merge publishes at a time in merge order. Test jobs can run in isolated Docker containers on eligible SSH hosts.

## What survives a failure

- PostgreSQL stores the brief, current stage, assignment number and random assignment identity. Each accepted change to state writes its history in the same transaction. The dashboard receives no assignment secret.
- An assignment lasts the command timeout plus 30 seconds. On expiry another invocation can claim the step. Late results cannot supersede the new assignment. A repeated identical receipt is harmless. A different verdict for a completed assignment is rejected.
- Git retains submitted commits. After a Builder interruption the same host can recover eligible edits up to 32 MiB. Ignored files and sensitive paths are excluded. An external wrapper must supply another eligible account if credits run out.
- A command exit of zero means success. Exit one denotes a defect except during deployment. Timeouts, provider exhaustion signalled by exit 75 and other failures stop for retry. The Coordinator records the assignment separately from its bounded command output. Only trusted commands may run here.
- Git and deployments happen outside the database transaction. After interruption the Merge writer checks ancestry and the Deployer must tolerate repeating the same release. The live check must examine the deployed copy independently.

## When to move beyond the pilot

Before production self-hosting, test loss of a worker, exhausted credit, full disk, simultaneous assignments and interrupted publication. Separate worker credentials and filesystem access. Pin tools and test definitions. Measure operator interventions and time to a working release on comparable tasks, counting unfinished items. Stop rollout on any lost work, stale approval, duplicate publication or new escaped defect.

For each installation inventory a verified V2 backup offline, restore into a separate target and reconcile IDs, requirements, history and pending work. Freeze the old writer before cutover. Restore the prior writer only after stopping the new one and reconciling any writes made since the switch. V3 can archive, export, compare and display V2 records privately. Imported work stays inert. Production transfers and rollback after a V3 production write remain unproven.
