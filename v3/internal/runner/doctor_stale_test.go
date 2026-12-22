package runner

import (
	"testing"
	"time"

	"mainworks.local/v3/internal/doctor"
	"mainworks.local/v3/internal/ledger"
)

// A repair that went live without fixing the fault is stale: the same fault
// recurs at a new epoch and no resume consumed the repair. The stale link
// never blocks remediation: a repair answer commissions a second brief and a
// feedback answer a Builder feedback brief, from the open record and from a
// competing loop's fresh history alike, and neither is recorded as observed.
func TestDoctorStaleRepairAllowsNewRepairAndFeedback(t *testing.T) {
	repairReply := `{"code":"wrapper-fix","diagnosis":"d","action":"repair","repair_title":"Fix the stale wrapper","repair_criteria":"Make the wrapper work."}`
	feedbackReply := `{"code":"wrapper-feedback","diagnosis":"the wrapper still loses its namespace","suggested_fix":"probe user namespaces first","regression_check":"run the nested gate twice","action":"feedback"}`
	for _, c := range []struct {
		name, reply, prefix string
		fresh               bool
		want                int
	}{
		{"repair", repairReply, "Fix the stale wrapper", false, 2},
		{"feedback", feedbackReply, "Builder feedback for work", true, 1},
	} {
		t.Run(c.name, func(t *testing.T) {
			ctx, s, p, dir := doctorSetup(t)
			doctorScript(t, dir, repairReply)
			w := doctorFailing(t, ctx, s, "stale repair target", doctorBwrap)
			h := &doctor.History{}
			start := time.Now()
			st, inc := doctorIncidentFor(t, ctx, s, w.ID)
			if err := p.doctorIncident(ctx, s, h, st, inc, start); err != nil {
				t.Fatal(err)
			}
			if len(h.Incidents) != 1 || h.Incidents[0].Repair == 0 {
				t.Fatal("test precondition: the first repair must be linked:", h.Incidents)
			}
			first := h.Incidents[0].Repair
			doctorLive(t, ctx, s, first)
			// The same fault recurs at a new epoch without any resume.
			doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "passed", Head: "h1", Base: "b1"})
			doctorStep(t, ctx, s, w.ID, ledger.Result{Outcome: "failed", Detail: doctorBwrap})
			doctorScript(t, dir, c.reply)
			hist := h
			if c.fresh {
				hist = &doctor.History{}
			}
			st, inc = doctorIncidentFor(t, ctx, s, w.ID)
			if err := p.doctorIncident(ctx, s, hist, st, inc, start.Add(3*time.Hour)); err != nil {
				t.Fatal("the stale repair blocked remediation:", err)
			}
			got := doctorRequests(t, dir)
			if len(got) != 2 || got[1].Repair != 0 {
				t.Fatal("the recurrence was not asked once without the stale link:", got)
			}
			if n := doctorBriefs(t, ctx, s, c.prefix); n != c.want {
				t.Fatal("the stale repair blocked a fresh brief:", n)
			}
			var rec *doctor.IncidentRecord
			for i := range hist.Incidents {
				if hist.Incidents[i].Key == inc.Key {
					rec = &hist.Incidents[i]
				}
			}
			if rec == nil || rec.Outcome != doctor.OutcomeRepairing || rec.Repair == 0 || rec.Repair == first {
				t.Fatalf("the fresh brief did not replace the stale link: %+v", rec)
			}
		})
	}
}

// Staleness binds to the acting item's latest failure or hold.
func TestDoctorRepairStaleBinding(t *testing.T) {
	t0 := time.Now()
	ev := func(id int64, action, stage string, at time.Time) ledger.Event {
		return ledger.Event{WorkID: id, Action: action, Stage: stage, At: at}
	}
	st := ledger.State{Events: []ledger.Event{ev(1, "failed", "rework", t0), ev(9, "passed", "live", t0.Add(time.Minute))}}
	if doctorRepairStale(st, 1, 9) || doctorRepairStale(st, 1, 8) {
		t.Fatal("a repair live after the failure, or never live, was treated as stale")
	}
	st.Events = append(st.Events, ev(1, "failed", "rework", t0.Add(2*time.Minute)))
	if !doctorRepairStale(st, 1, 9) {
		t.Fatal("a repair live before the recurrence kept its link")
	}
	st.Events = append(st.Events, ev(2, "attention", "validation", t0.Add(2*time.Minute)))
	if !doctorRepairStale(st, 2, 9) {
		t.Fatal("a repair live before a new hold kept its link")
	}
}
