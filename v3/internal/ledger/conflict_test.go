package ledger

import (
	"errors"
	"testing"
	"time"
)

// Conflict verdicts are typed outcomes bound to the assignment lease like any
// other verdict: expired assignments cannot record one, replays are idempotent,
// a conflict only applies while verifying, three unresolved conflicts park the
// item until a Lead authorizes one more attempt, and a manual claim starts a
// fresh budget. See docs/operations.md.
func TestConflictVerdicts(t *testing.T) {
	s, ids, must := queuedStore(t, false, false)
	ctx := t.Context()
	id := ids[0]
	conflict := Result{Outcome: "conflict", Detail: "main conflicts"}
	pass := Result{Outcome: "passed", Base: "base", Head: "h", Candidate: "c"}
	var a Assignment
	var err error

	// The real path: verifying -> conflict -> rework, counted apart from failures.
	a, err = s.ClaimAutomatic(ctx, id, time.Minute)
	must(err)
	if a.Stage != "verifying" {
		t.Fatal("expected verifying", a.Work)
	}
	must(s.Finish(ctx, a, conflict))
	w, err := s.Preview(ctx, id)
	must(err)
	if w.Stage != "rework" || w.Conflicts != 1 || w.Failures != 0 || w.Owner != "" {
		t.Fatal(w)
	}
	// An identical replay is acknowledged; a different one conflicts.
	must(s.Finish(ctx, a, conflict))
	if err = s.Finish(ctx, a, Result{Outcome: "conflict", Detail: "different"}); !errors.Is(err, ErrConflict) {
		t.Fatal("different replay accepted", err)
	}
	// A conflict outside verifying is refused and counts nothing.
	a, err = s.Claim(ctx, id, time.Minute)
	must(err)
	if a.Stage != "building" {
		t.Fatal("expected building", a.Work)
	}
	if err = s.Finish(ctx, a, conflict); err == nil || err.Error() != "unexpected conflict" {
		t.Fatal("conflict accepted outside verifying", err)
	}
	if _, err = s.db.Exec(ctx, "UPDATE mw3_work SET principal=NULL,expires=NULL WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	// An expired lease cannot record a conflict and nothing changes.
	a, err = s.ClaimAutomatic(ctx, id, time.Minute)
	must(err)
	if _, err = s.db.Exec(ctx, "UPDATE mw3_work SET expires=clock_timestamp()-interval '1 minute' WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, conflict); !errors.Is(err, ErrStale) {
		t.Fatal("expired lease recorded a conflict", err)
	}
	if w, _ = s.Preview(ctx, id); w.Conflicts != 1 || w.Stage != "building" {
		t.Fatal("expired verdict changed state", w)
	}

	// The third unresolved conflict parks the item; dispatch skips it.
	for i := 2; i <= 3; i++ {
		a, err = s.ClaimAutomatic(ctx, id, time.Minute)
		must(err)
		must(s.Finish(ctx, a, pass))
		a, err = s.ClaimAutomatic(ctx, id, time.Minute)
		must(err)
		must(s.Finish(ctx, a, conflict))
		if w, _ = s.Preview(ctx, id); w.Conflicts != i {
			t.Fatal("conflict not counted", w)
		}
	}
	w, _ = s.Preview(ctx, id)
	if !w.Parked() {
		t.Fatal("unresolved conflicts did not park", w)
	}
	if next, err := s.Next(ctx); err != nil || next == id {
		t.Fatal("parked conflict still dispatched", next, err)
	}
	// A manual claim of the parked item starts a fresh automatic budget.
	a, err = s.Claim(ctx, id, time.Minute)
	must(err)
	if a.Conflicts != 0 || a.Failures != 0 || a.Retries != 0 || a.Recoveries != 0 {
		t.Fatal("manual claim kept the parked budget", a.Work)
	}

	// On a second item, one Lead retry lowers the conflict budget; a second
	// stall stays parked and the stale Lead decision is refused.
	id = ids[1]
	for i := 1; i <= 3; i++ {
		a, err = s.ClaimAutomatic(ctx, id, time.Minute)
		must(err)
		must(s.Finish(ctx, a, conflict))
		if i < 3 {
			// The Builder rebuilds, so the next conflict is a fresh attempt.
			a, err = s.ClaimAutomatic(ctx, id, time.Minute)
			must(err)
			must(s.Finish(ctx, a, pass))
		}
	}
	w, _ = s.Preview(ctx, id)
	if !w.Parked() || !w.NeedsLead() {
		t.Fatal("unresolved conflicts did not park", w)
	}
	if err = s.LeadDecision(ctx, w, true); err != nil {
		t.Fatal(err)
	}
	if w, _ = s.Preview(ctx, id); w.Parked() || w.Conflicts != 2 {
		t.Fatal("lead retry did not lower the conflict budget", w)
	}
	if err = s.LeadDecision(ctx, w, true); !errors.Is(err, ErrStale) {
		t.Fatal("second lead retry accepted", err)
	}
}

func TestSupersede(t *testing.T) {
	s, ids, must := queuedStore(t, false)
	ctx := t.Context()
	w, e := s.Preview(ctx, ids[0])
	must(e)
	retire := func(epoch int64) error { return s.Supersede(ctx, w.ID, epoch, w.Head, "replacement", "covered") }
	if retire(w.Epoch) == nil {
		t.Fatal("unpaused")
	}
	must(s.Pause(ctx, true))
	if !errors.Is(retire(w.Epoch+1), ErrStale) {
		t.Fatal("stale")
	}
	must(retire(w.Epoch))
	a, e := s.Preview(ctx, w.ID)
	must(e)
	if a.Stage != "archived" || a.Head != w.Head || a.Epoch != w.Epoch+1 {
		t.Fatal(a)
	}
}
