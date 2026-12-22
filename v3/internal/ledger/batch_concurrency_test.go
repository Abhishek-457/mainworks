package ledger

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"
)

// Group verdicts update sibling rows. Concurrent verdicts must serialize
// without deadlock, and one failure isolates every member whatever the order.
func TestConcurrentGroupVerdicts(t *testing.T) {
	s, ids, must := queuedStore(t, false, false, false)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 4)
	if err != nil || len(members) != 2 {
		t.Fatal(members, err)
	}
	pass := Result{Outcome: "passed", Base: "base", Candidate: "combined"}
	verdicts := map[int64]Result{ids[0]: pass, members[0].ID: {Outcome: "failed", Detail: "finding"}, members[1].ID: pass}
	var wg sync.WaitGroup
	errs := make(chan error, 3)
	for _, a := range append([]Assignment{lead}, members...) {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if err := s.Finish(ctx, a, verdicts[a.ID]); err != nil && !errors.Is(err, ErrStale) {
				errs <- err
			}
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "queued" || !w.Isolated || w.Group != "" || w.Candidate != "" || w.Failures != 0 {
			t.Fatal("inconsistent group outcome", w, err)
		}
	}
}
