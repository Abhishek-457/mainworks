package ledger

import (
	"crypto/rand"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

// Doctor markers are supervision bookkeeping: they must never stand in for
// a work item's latest event in the compact dashboard view or push a real
// verdict out of the recent-activity window. Only doctor.Triage reads them.
func TestDoctorMarkersStayOutOfDashboardView(t *testing.T) {
	ctx := t.Context()
	s, err := Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	w, err := s.Create(ctx, "dashboard target", "criteria", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	a, err := s.Claim(ctx, w.ID, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "passed", Head: "h", Base: "b"}); err != nil {
		t.Fatal(err)
	}
	code := "di-test00"
	cur, err := s.Preview(ctx, w.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.DoctorSeen(ctx, w.ID, code, DoctorMarker{Until: time.Now().Add(time.Hour), Epoch: cur.Epoch}); err != nil {
		t.Fatal(err)
	}
	if err = s.DoctorEscalate(ctx, cur, code); err != nil {
		t.Fatal(err)
	}
	// The same escalation again at the same epoch is idempotent.
	if err = s.DoctorEscalate(ctx, cur, code); err != nil {
		t.Fatal("a repeated escalation at the same epoch was not idempotent:", err)
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	escalated := 0
	for _, e := range st.Events {
		if e.WorkID == w.ID && e.Action == "escalated" {
			escalated++
		}
	}
	if escalated != 1 {
		t.Fatal("expected one escalation event, got", escalated)
	}
	if len(st.Events) < 2 {
		t.Fatalf("expected the pass event, the marker and the escalation event, got %d", len(st.Events))
	}
	compact, _, err := s.Dashboard(ctx, true, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range compact.Events {
		if len(e.Action) > 7 && e.Action[:7] == "doctor " {
			t.Fatal("a doctor marker appeared in the compact dashboard view:", e.Action)
		}
		if e.WorkID == w.ID && e.Action == "passed" {
			return
		}
	}
	t.Fatal("the real pass event was pushed out of the compact view")
}
