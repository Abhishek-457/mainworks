package runner

import (
	"errors"
	"fmt"
	"path/filepath"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

// Two members review the shared candidate at once. One fails, which isolates
// and requeues the other and ends its lease. The other review must stop
// promptly without recording a verdict, and the item must still run later.
func TestSiblingFailureStopsParallelReview(t *testing.T) {
	checkSiblingRevocation(t, false)
}

// A review can also fail after another member starts validation.
func TestSiblingFailureStopsParallelValidation(t *testing.T) {
	checkSiblingRevocation(t, true)
}

func checkSiblingRevocation(t *testing.T, validating bool) {
	t.Helper()
	defer func(d time.Duration) { leaseCheck = d }(leaseCheck)
	leaseCheck = 50 * time.Millisecond
	p, s, dir, ids := batchProject(t, "adaptive", "failing review", "slow review")
	p.Seconds = 600
	if _, err := p.Automatic(t.Context(), s, ids[0]); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if w, err := s.Preview(t.Context(), id); err != nil || w.Stage != "review" || w.Group == "" {
			t.Fatal("expected a shared review", w, err)
		}
	}
	started := filepath.Join(dir, "started")
	review, validate := p.Review, p.Validate
	if validating {
		if r, err := p.Automatic(t.Context(), s, ids[1]); err != nil || r.Outcome != "passed" {
			t.Fatal(r, err)
		}
		p.Validate = fmt.Sprintf("touch '%s'; exec sleep 300", started)
	}
	p.Review = fmt.Sprintf(`if [ "$MW_ID" = %d ]; then touch '%s'; exec sleep 300; fi
while [ ! -f '%s' ]; do sleep 0.05; done
exit 1`, ids[1], started, started)
	type outcome struct {
		err     error
		elapsed time.Duration
	}
	slow := make(chan outcome, 1)
	go func() {
		begin := time.Now()
		_, err := p.Automatic(t.Context(), s, ids[1])
		slow <- outcome{err, time.Since(begin)}
	}()
	if r, err := p.Automatic(t.Context(), s, ids[0]); err != nil || r.Outcome != "failed" {
		t.Fatal(r, err)
	}
	var got outcome
	select {
	case got = <-slow:
	case <-time.After(30 * time.Second):
		t.Fatal("obsolete assignment kept running after losing its lease")
	}
	if !errors.Is(got.err, ledger.ErrStale) || got.elapsed > 30*time.Second {
		t.Fatal("obsolete assignment was not stopped", got.err, got.elapsed)
	}
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != "queued" || !w.Isolated || w.Group != "" || w.Failures != 0 || w.Retries != 0 {
			t.Fatal("unexpected outcome", w, err)
		}
	}
	state, err := s.State(t.Context())
	last := ""
	for _, e := range state.Events {
		if e.WorkID == ids[1] {
			last = e.Action
		}
	}
	if err != nil || last != "isolated" {
		t.Fatal("the obsolete assignment recorded a verdict", last, err)
	}
	// The newer assignments run normally.
	p.Review, p.Validate = review, validate
	batchDrain(t, p, s)
	for _, id := range ids {
		if w, err := s.Preview(t.Context(), id); err != nil || w.Stage != "live" {
			t.Fatal(w, err)
		}
	}
}
