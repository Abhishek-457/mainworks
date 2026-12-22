# Factory Doctor

The Factory Doctor investigates stalled work at any stage and recovers it only
through the Coordinator's existing ledger paths. It is shared V3 supervision
for new and upgraded projects and never calls a model for healthy work or
normal waits.

## Triggers

`mw loop` and `mw drain` start one doctor loop beside the workers, independent
of `LeadQA` and `LeadFollowUp`, at most once a minute. It flags
`recurring-failure` (the latest failing event of the work repeated, the work
parked, or an operational infrastructure fault; the actor comes from that
event, the stage and host from the assignment that preceded it and the
event's own role line, never from quoted prose, and a later legitimate
rejection stays authoritative even when it quotes an older infrastructure
fault), `qa-block` (keyed by the reported block after
`Interactive QA · blocked · `), `expired-assignment`, `stalled-assignment`
(30 minutes), `agent-unavailable` (15 minutes) and `queue-stalled`
(dispatchable work unmoved for 30 minutes while a configured worker is free,
seen on every pass for 10 more minutes; a restart or gap starts that window
again, and a fully occupied loop is never a stall). Doctor markers, hold
linkage and escalation events are supervision bookkeeping and never displace
the failing event detection.

## Deduplication and protocol

Same actor, stage and cause is one incident; infrastructure causes are scoped
by host. Private history lives in `MW_DOCTOR_DIR` (default `PROJECT.doctor`).
Loops on other hosts read a ledger event `doctor di-<hash>` with epoch, linked
repair, verified repair state and wait-until time, written after every call,
failure, refusal and escalation. Three calls per incident, backoff from two
minutes to one hour, one repair per incident verified once per repair state.

`Doctor` names an absolute executable, outside the policy key. It gets one
bounded JSON request on stdin (task, stage, epoch, revision, attempts,
trigger, cause, related IDs, deterministic summary, evidence references,
prior QA reasons, repair) with a 60 second timeout and no credentials, and
prints one JSON verdict: `code`, `diagnosis`, `suggested_fix`,
`regression_check`, `action` (`none`, `feedback`, `repair`, `resume` with
`verified`, `escalate`). It runs with a clean environment: a fixed PATH and
the identity of the one item being asked about, no credentials and no
caller `HOME`. Prompt: diagnose the stalled item, never run commands,
approve, change evidence, decide payments or bypass gates. Feedback
becomes a linked brief and never touches an active lease. CLI: `mw doctor
[inspect]`, `mw doctor request ID` (current epoch only), `mw doctor resolve
INCIDENT`. Setup: set `Doctor` and restart. Upgrade: absent settings change
nothing and Lead paths keep their work. Rollback: remove `Doctor` and
restart; no live infrastructure is changed.

Each hold linked to a shared repair is bound to its exact epoch, candidate
and attention text; a resume rechecks only holds still matching their binding.
`mw doctor resolve` also publishes the closed marker so competing loops stop.

An `escalate` verdict always reaches the Lead and the operator through the
authorized ledger paths: a parked or waiting item the doctor owns goes
through the Lead decision path, and every affected item otherwise gets one
visible `escalated` Factory Doctor event, or keeps the Lead's own escalation of that epoch.
An escalation is recorded in the cross-host marker as the decided state for
its exact work item and epoch, so an unchanged escalation never buys a
second paid call — not on this host, not on a competing loop, and not after
the bounded one-hour wait expires. Only a changed epoch or revision reopens
the investigation. When the call budget of three is spent the incident
escalates the same way before it closes, and its record and marker follow
the epoch the Lead path moved the work to.

A marker binds to the work item it was recorded on and that item's epoch, so
a sibling's marker never suppresses another item. `mw doctor resolve` refuses
an incident whose work moved to a new epoch. A `resume` needs remediation the
ledger can verify — a linked repair that verified live, a hold still matching
its binding, or a passing run at the current revision after the latest
failure — never the doctor's claim alone. Feedback and repair criteria are
bounded to 1200 bytes and titles to the 200-byte ledger limit.

## Recurrence and Lead hand-off

Live proof binds to the occurrence it remediates. A linked repair counts for
a resume only when it passed its live check after the work's latest failure,
or after the hold it clears. A resume consumes the repair: the record closes
as `resumed`, the cross-host marker records `used-<repair>` and drops the
link, and neither a new record nor a competing loop adopts it again. A
genuine recurrence opens a fresh incident without a repair, so a new repair
can be commissioned. Verified resumes are bounded to two per incident across
epochs and hosts; past that bound a recurrence escalates to the Lead instead.

`LeadQA` keeps every hold, including holds it left for the operator.
`LeadFollowUp` keeps parked and long-waiting work until it recorded its one
decision; after the Lead handed off or exhausted its path the doctor may
diagnose the item through the same ledger checks. `mw doctor inspect` and
`mw doctor request` evaluate queue stalls against `-workers N`, which should
match the running `mw loop -workers` value; the default is the loop default.

## Stale repairs and feedback

A linked repair that passed its live check before the work's latest failure
or hold went live without fixing the occurrence. It is stale: the doctor
drops the link wherever it came from (the open record, an inherited record,
the cross-host marker or the hold), so a new `repair` verdict commissions a
fresh brief. `feedback` is always commissionable and never refused as a
duplicate: it becomes its own linked Builder feedback brief. Only a repair
still in progress, or live after the latest failure, keeps its link.

Queue stalls must be seen on every pass: a pause of more than five minutes
between sightings, a restart or a stall that cleared and came back restarts
the ten-minute confirmation window.
