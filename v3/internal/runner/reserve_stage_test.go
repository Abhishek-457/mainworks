package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

// reserveLifecycle lists every real work stage in the ledger lifecycle. The
// tests filter it to reviewer entry stages instead of inventing synthetic
// ones, so a lifecycle change keeps this coverage honest.
var reserveLifecycle = []string{
	"ready", "rework", "building", "queued", "verifying",
	"review", "validation", "approved", "merged", "released",
}

// reserveReviewStages returns every stage whose active role is a Code Reviewer.
func reserveReviewStages() (stages []string) {
	for _, stage := range reserveLifecycle {
		if ledger.ActiveStage(stage) == "review" {
			stages = append(stages, stage)
		}
	}
	return stages
}

// A reviewer reservation never returns the Builder, for every real stage
// that dispatch treats as review. The Builder is listed first in the pool
// so a missed exclusion would pick it.
func TestReserveExcludesBuilderForReviewStages(t *testing.T) {
	stages := reserveReviewStages()
	if len(stages) == 0 {
		t.Fatal("lifecycle defines no reviewer entry stage")
	}
	p := Project{ReviewAccounts: []string{"builder", "independent"}}
	for _, stage := range stages {
		for _, id := range []int64{1, 2, 3, 4} {
			w := ledger.Work{ID: id, Stage: stage, Builders: []string{"builder"}}
			for range 3 {
				name, slot, wait, err := p.reserve(w)
				if err != nil || slot != nil || name != "independent" || wait != "" {
					t.Fatalf("stage %s id %d: got %q %q %v", stage, id, name, wait, err)
				}
			}
		}
	}
}

// When the Builder is the only configured reviewer, review waits with a
// reason instead of letting the Builder approve its own work.
func TestReserveOnlyBuilderEligibleWaits(t *testing.T) {
	p := Project{ReviewAccounts: []string{"builder"}}
	for _, stage := range reserveReviewStages() {
		w := ledger.Work{ID: 2, Stage: stage, Builders: []string{"builder"}}
		name, slot, wait, err := p.reserve(w)
		if err != nil || slot != nil || name != "" || wait == "" {
			t.Fatalf("stage %s: got %q %q %v", stage, name, wait, err)
		}
	}
}

// The same exclusion holds with a real shared registry and slot locks.
func TestReserveRegistryExcludesBuilderForReview(t *testing.T) {
	host, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	p := Project{Registry: filepath.Join(dir, "accounts.json"), ReviewAccounts: []string{"builder", "independent"}}
	a := Account{Host: host, Roles: []string{"worker", "reviewer"}, State: "available", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	data, err := json.Marshal(map[string]Account{"builder": a, "independent": a})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.Registry, data, 0600); err != nil {
		t.Fatal(err)
	}
	for _, stage := range reserveReviewStages() {
		w := ledger.Work{ID: 2, Stage: stage, Builders: []string{"builder"}}
		name, slot, wait, err := p.reserve(w)
		if err != nil || slot == nil || name != "independent" || wait != "" {
			t.Fatalf("stage %s: got %q %q %v", stage, name, wait, err)
		}
		slot.Close()
	}
	// Only the Builder is a reviewer: wait instead of self review.
	data, err = json.Marshal(map[string]Account{"builder": a})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.Registry, data, 0600); err != nil {
		t.Fatal(err)
	}
	p.ReviewAccounts = []string{"builder"}
	name, slot, wait, err := p.reserve(ledger.Work{ID: 2, Stage: "review", Builders: []string{"builder"}})
	if slot != nil {
		slot.Close()
	}
	if err != nil || slot != nil || name != "" || wait == "" {
		t.Fatalf("only builder eligible: got %q %q %v", name, wait, err)
	}
}
