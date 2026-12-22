package ledger

import (
	"context"
	"crypto/rand"
	"errors"
	"testing"

	"mainworks.local/v3/internal/pgtest"
)

// PlanWhileRunning is Plan for automatic publishers. It deduplicates like
// Plan but refuses with ErrPaused while dispatch is paused.
func TestPlanWhileRunning(t *testing.T) {
	ctx := context.Background()
	s, err := Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	steps := []Brief{{Title: "Patch release", Criteria: "one", Priority: 1, Solo: true}}
	ids, err := s.PlanWhileRunning(ctx, "Release Mainworks 3.1.10-dev", steps)
	if err != nil || len(ids) != 1 {
		t.Fatal(ids, err)
	}
	// An identical goal deduplicates without adding work.
	again, err := s.PlanWhileRunning(ctx, "Release Mainworks 3.1.10-dev", steps)
	if err != nil || len(again) != 1 || again[0] != ids[0] {
		t.Fatal(again, err)
	}
	// A changed plan is refused like Plan.
	changed := []Brief{{Title: "Different release", Criteria: "two", Priority: 2, Solo: true}}
	if _, err = s.PlanWhileRunning(ctx, "Release Mainworks 3.1.10-dev", changed); err == nil {
		t.Fatal("changed plan accepted")
	}
	// While paused nothing is planned and no goal is recorded.
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	pausedIDs, err := s.PlanWhileRunning(ctx, "Release Mainworks 3.1.11-dev", steps)
	if len(pausedIDs) != 0 || !errors.Is(err, ErrPaused) {
		t.Fatal("paused plan", pausedIDs, err)
	}
	if ids2, err := s.Goal(ctx, "Release Mainworks 3.1.11-dev"); err != nil || len(ids2) != 0 {
		t.Fatal("goal recorded while paused", ids2, err)
	}
	if st, err := s.State(ctx); err != nil || len(st.Work) != 1 {
		t.Fatal("work added while paused", err)
	}
	// Resuming allows the same plan.
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	after, err := s.PlanWhileRunning(ctx, "Release Mainworks 3.1.11-dev", steps)
	if err != nil || len(after) != 1 {
		t.Fatal(after, err)
	}
}
