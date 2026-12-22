package doctor

import (
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

const bwrapDetail = "Test Runner · build-1 · 1.2s · base b1 · submission · candidate\nbwrap: Creating new namespace failed: Not supported\nexit status 255\n"

// A loaded loop is healthy: one validation owner with a live lease blocks 63
// queued jobs through its lane. Queue age alone with a busy configured worker
// is the steady state and pays for nothing. After the lease expires only the
// expired blocker is flagged, never the queue.
func TestBusyQueueIsHealthy(t *testing.T) {
	now := time.Now()
	st := ledger.State{Work: []ledger.Work{{
		ID: 1, Stage: "validation", Owner: "validator-1", Epoch: 3,
		Updated: now, Expires: ptrTime(now.Add(30 * time.Minute)),
	}}}
	for i := int64(0); i < 63; i++ {
		id := 10 + i
		st.Work = append(st.Work, ledger.Work{ID: id, Stage: "queued", Epoch: 1, Updated: now.Add(-2 * time.Hour)})
		st.Queue = append(st.Queue, ledger.QueueReason{WorkID: id, Reason: "lane", Blocker: 1, BlockerStage: "validation"})
	}
	if got := Triage(st, now, 1); len(got) != 0 {
		t.Fatal("a busy queue with a healthy owner was flagged:", got)
	}
	// After the owner lease expires, only the expired blocker appears.
	st.Work[0].Expires = ptrTime(now.Add(-time.Minute))
	got := Triage(st, now, 1)
	if len(got) != 1 || got[0].Trigger != TriggerExpired || got[0].Primary.ID != 1 {
		t.Fatal("expected only the expired blocker:", got)
	}
	// And after the item reaches live, the queue stays quiet for good.
	st.Work[0].Stage = "live"
	if got := Triage(st, now, 1); len(got) != 0 {
		t.Fatal("a live item still blocked the queue view:", got)
	}
}

// #6059 style: a later legitimate Code Reviewer rejection that quotes an
// earlier namespace fault stays authoritative. An explicit event Actor
// always wins: the incident names the reviewer, its review stage and the
// reviewer's own host, and it never merges with the older Test Runner host
// incident or renames it.
func TestReviewerQuotedNamespace(t *testing.T) {
	now := time.Now()
	w := ledger.Work{ID: 9, Stage: "rework", Epoch: 3, Failures: 2, Updated: now, Machine: "review-9"}
	st := ledger.State{Work: []ledger.Work{w}, Events: []ledger.Event{
		{WorkID: 9, Actor: "Test Runner", Action: "failed", Stage: "verifying", Detail: bwrapDetail, Revision: "c9"},
		{WorkID: 9, Actor: "Builder", Action: "assigned", Stage: "verifying", Detail: "Assignment 4 · build-1 · Reserved alias x"},
		{WorkID: 9, Actor: "Builder", Action: "assigned", Stage: "review", Detail: "Assignment 5 · review-9 · Reserved alias y"},
		{WorkID: 9, Actor: "Code Reviewer", Action: "failed", Stage: "review",
			Detail: "Findings: revert. The runner failed the same way:\n" + bwrapDetail, Revision: "c9"},
	}}
	got := Triage(st, now, 2)
	if len(got) != 1 {
		t.Fatal("expected one incident for the authoritative rejection:", got)
	}
	inc := got[0]
	if inc.Actor != "Code Reviewer" || strings.Contains(inc.Cause, "infra") {
		t.Fatal("an earlier operational fault overwrote the authoritative rejection:", inc.Actor, inc.Cause)
	}
	if inc.Stage != "review" || inc.Host != "review-9" {
		t.Fatal("stage and host did not come from the rejection's own assignment and role line:", inc.Stage, inc.Host)
	}
	if inc.Epoch != 3 {
		t.Fatal("the incident lost the work's epoch:", inc.Epoch)
	}
	// The reviewer's quote alone (single failure, no repeat) pays nothing.
	st2 := ledger.State{Work: []ledger.Work{w}, Events: st.Events[3:]}
	st2.Work[0].Failures = 1
	if got := Triage(st2, now, 2); len(got) != 0 {
		t.Fatal("a first rejection quoting infrastructure text paid for diagnosis:", got)
	}
	// With no operational failure to point at, a repeated rejection stays
	// the reviewer's own incident: the explicit Actor always wins.
	st2.Work[0].Failures = 2
	got = Triage(st2, now, 2)
	if len(got) != 1 || got[0].Actor != "Code Reviewer" || strings.Contains(got[0].Cause, "infra") {
		t.Fatal("the repeated quote was not kept a reviewer verdict:", got)
	}
}

// The Test Runner's own namespace fault is scoped to the host of its own
// role line, not to the work's current machine, and its stage comes from the
// assignment preceding the failure. Same host and cause share one
// investigation across jobs; a different host never merges.
func TestFailureBindsStageHostOfItsEvent(t *testing.T) {
	now := time.Now()
	failed := func(id int64, host string) ledger.Event {
		return ledger.Event{WorkID: id, Actor: "Test Runner", Action: "failed", Stage: "verifying",
			Detail: "Test Runner · " + host + " · 1.2s · base b1 · submission · candidate\nbwrap: Creating new namespace failed: Not supported\n"}
	}
	w := ledger.Work{ID: 7, Stage: "rework", Epoch: 5, Failures: 2, Updated: now, Machine: "build-9"}
	st := ledger.State{Work: []ledger.Work{w}, Events: []ledger.Event{
		{WorkID: 7, Actor: "Builder", Action: "assigned", Stage: "verifying", Detail: "Assignment 3 · build-2 · Reserved alias x"},
		failed(7, "build-2"),
	}}
	got := Triage(st, now, 2)
	if len(got) != 1 || got[0].Cause != "infra:namespace@build-2" || got[0].Stage != "verifying" || got[0].Host != "build-2" {
		t.Fatal("the incident did not bind the failing event's stage and host:", got)
	}
	// The same fault on the same host across jobs is one investigation.
	other := ledger.Work{ID: 8, Stage: "rework", Epoch: 2, Failures: 2, Updated: now, Machine: "build-9"}
	st.Work = append(st.Work, other)
	st.Events = append(st.Events,
		ledger.Event{WorkID: 8, Actor: "Builder", Action: "assigned", Stage: "verifying", Detail: "Assignment 6 · build-2 · Reserved alias y"},
		failed(8, "build-2"))
	if got = Triage(st, now, 2); len(got) != 1 || len(got[0].Affected) != 2 {
		t.Fatal("same-cause failures on one host did not share an investigation:", got)
	}
	// A different host is a different incident.
	third := ledger.Work{ID: 11, Stage: "rework", Epoch: 1, Failures: 2, Updated: now, Machine: "build-2"}
	st.Work = append(st.Work, third)
	st.Events = append(st.Events,
		ledger.Event{WorkID: 11, Actor: "Builder", Action: "assigned", Stage: "verifying", Detail: "Assignment 7 · build-3 · Reserved alias z"},
		failed(11, "build-3"))
	got = Triage(st, now, 2)
	if len(got) != 2 {
		t.Fatal("unrelated hosts merged into one incident:", got)
	}
	for _, inc := range got {
		if inc.Host != inc.Cause[strings.LastIndex(inc.Cause, "@")+1:] {
			t.Fatal("an incident lost its own host scoping:", inc.Cause, inc.Host)
		}
	}
}

// Coordinator bookkeeping — doctor markers, escalation signals and hold
// linkage — never hides the authoritative failing event: detection depends
// on the latest failing event, not on supervisory events written after it.
func TestSupervisoryEventsDoNotHideTheFailure(t *testing.T) {
	now := time.Now()
	w := ledger.Work{ID: 6, Stage: "rework", Epoch: 2, Failures: 2, Updated: now, Machine: "build-1"}
	st := ledger.State{Work: []ledger.Work{w}, Events: []ledger.Event{
		{WorkID: 6, Actor: "Builder", Action: "assigned", Stage: "verifying", Detail: "Assignment 2 · build-1 · Reserved alias x"},
		{WorkID: 6, Actor: "Test Runner", Action: "failed", Stage: "verifying", Detail: bwrapDetail, Revision: "c6"},
		{WorkID: 6, Actor: "Factory Doctor", Action: "doctor di-abc123", Stage: "verifying", Detail: "incident di-abc123 epoch 2 until 1"},
		{WorkID: 6, Actor: "Factory Doctor", Action: "escalated", Stage: "rework", Detail: "Factory Doctor incident di-abc123 asks for operator review at rework."},
	}}
	got := Triage(st, now, 2)
	if len(got) != 1 || got[0].Trigger != TriggerRecurring || got[0].Actor != "Test Runner" || got[0].Cause != "infra:namespace@build-1" {
		t.Fatal("supervisory events displaced the failing incident:", got)
	}
	// The same holds for parked work behind hold linkage events.
	st.Work[0].Failures = 3
	st.Events = append(st.Events,
		ledger.Event{WorkID: 6, Actor: "Lead", Action: "hold-repair", Stage: "rework", Detail: "Commissioned repair #12."})
	if got = Triage(st, now, 2); len(got) != 1 || got[0].Actor != "Test Runner" {
		t.Fatal("hold bookkeeping displaced the parked failure:", got)
	}
}

// The identical Attention boilerplate must not merge holds: the cause after
// the blocked marker decides. Two holds with the same boilerplate but
// distinct causes stay two incidents; two with a repeated identical cause
// share one.
func TestHoldCauseDedupByTypedBlock(t *testing.T) {
	now := time.Now()
	boiler := "Interactive QA was blocked. Nothing was approved. Inspect the private log and QA evidence"
	hold := func(id int64, block string) ledger.Work {
		return ledger.Work{ID: id, Stage: "validation", Epoch: 1, Attention: boiler,
			Reason: "Interactive QA · blocked · " + block + "\nwrapper log", Updated: now, Candidate: "c" + string(rune('a'+id))}
	}
	st := ledger.State{Work: []ledger.Work{
		hold(1, "step budget exhausted before the final check"),
		hold(2, "the layout does not support a short phone viewport"),
	}}
	got := Triage(st, now, 2)
	if len(got) != 2 {
		t.Fatal("distinct causes behind identical boilerplate merged:", got)
	}
	for _, inc := range got {
		if len(inc.Affected) != 1 || !strings.HasPrefix(inc.Cause, "block:") {
			t.Fatal("a hold lost its own cause:", inc.Cause, inc.Affected)
		}
	}
	st.Work[1].Reason = st.Work[0].Reason
	st.Work[1].Candidate = "c2"
	if got := Triage(st, now, 2); len(got) != 1 || len(got[0].Affected) != 2 {
		t.Fatal("a repeated identical cause did not dedup:", got)
	}
	// A hold without a typed block stays distinct per item.
	blank := ledger.Work{ID: 3, Stage: "validation", Epoch: 1, Attention: boiler, Updated: now}
	st.Work = append(st.Work, blank)
	got = Triage(st, now, 2)
	if len(got) != 2 {
		t.Fatal("an ambiguous hold merged with the typed incident:", got)
	}
	// Two holds without a typed block never merge with each other either.
	st.Work = append(st.Work, ledger.Work{ID: 4, Stage: "validation", Epoch: 1, Attention: boiler, Updated: now})
	if got := Triage(st, now, 2); len(got) != 3 {
		t.Fatal("two ambiguous holds merged into one incident:", got)
	}
}

// The exact revision binds the incident: a candidate when present, the
// failing event's revision otherwise.
func TestFailureRevisionSelection(t *testing.T) {
	now := time.Now()
	w := ledger.Work{ID: 5, Stage: "queued", Epoch: 2, Failures: 2, Updated: now}
	st := ledger.State{Work: []ledger.Work{w}, Events: []ledger.Event{
		{WorkID: 5, Actor: "Test Runner", Action: "failed", Stage: "verifying", Detail: bwrapDetail, Revision: "event-rev"},
	}}
	got := Triage(st, now, 2)
	if len(got) != 1 || got[0].Revision != "event-rev" {
		t.Fatal("the event revision was not selected for failed work:", got)
	}
	st.Work[0].Candidate = "candidate-rev"
	if got := Triage(st, now, 2); len(got) != 1 || got[0].Revision != "candidate-rev" {
		t.Fatal("the candidate revision was not preferred:", got)
	}
}

func ptrTime(t time.Time) *time.Time { return &t }
