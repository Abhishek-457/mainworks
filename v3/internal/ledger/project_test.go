package ledger

import (
	"crypto/rand"
	"os"
	"slices"
	"testing"
	"time"
)

// Appending reviewers swaps only the binding. Every item keeps its history.
func TestExtendPolicyKeepsWork(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	old, next, repo := "old-"+rand.Text(), "next-"+rand.Text(), t.TempDir()
	s, err := Open(ctx, url, old)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err = s.Bind(ctx, repo); err != nil {
		t.Fatal(err)
	}
	w, err := s.Create(ctx, "invoice", "private", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	a, err := s.Claim(ctx, w.ID, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err = s.ExtendPolicy(ctx, repo, old, next, "test"); err == nil {
		t.Fatal("extended during an active assignment")
	}
	if err = s.Finish(ctx, a, Result{Outcome: "retry", Detail: "interrupted"}); err != nil {
		t.Fatal(err)
	}
	before, err := s.Preview(ctx, w.ID)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.ExtendPolicy(ctx, repo, "stale-"+old, next, "test"); err == nil {
		t.Fatal("swapped from a stale policy")
	}
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	if err = s.ExtendPolicy(ctx, repo, old, next, "test"); err == nil {
		t.Fatal("extended while dispatch runs")
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	if err = s.ExtendPolicy(ctx, repo, old, next, "test"); err != nil {
		t.Fatal(err)
	}
	if err = s.ExtendPolicy(ctx, repo, old, next, "test"); err == nil {
		t.Fatal("replayed a completed swap")
	}
	after, err := s.Preview(ctx, w.ID)
	if err != nil || after.Epoch != before.Epoch || after.Stage != before.Stage || after.Retries != before.Retries || after.Reason != before.Reason || !slices.Equal(after.Builders, before.Builders) {
		t.Fatal(before, after, err)
	}
	var history int
	if err = s.db.QueryRow(ctx, "SELECT count(*) FROM mw3_policy_history WHERE repo=$1 AND old_policy=$2 AND new_policy=$3", s.BoundRepo(), old, next).Scan(&history); err != nil || history != 1 {
		t.Fatal(history, err)
	}
	for key, ok := range map[string]bool{old: false, next: true} {
		other, err := Open(ctx, url, key)
		if err != nil {
			t.Fatal(err)
		}
		err = other.Bind(ctx, repo)
		other.Close()
		if (err == nil) != ok {
			t.Fatal("binding", key, err)
		}
	}
}
