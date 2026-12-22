package ledger

import (
	"crypto/rand"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

// Validation reads suite proof only from the work item's own passed Test
// Runner result on the same candidate and base. Builder output never counts,
// and a later failed Test Runner run invalidates an earlier pass.
func TestSuiteProof(t *testing.T) {
	ctx := t.Context()
	s, err := Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "reuse", "validation reuses trusted suites", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	claim := func(stage string) Assignment {
		t.Helper()
		a, err := s.Claim(ctx, w.ID, time.Minute)
		if err != nil || a.Stage != stage {
			t.Fatalf("claim %s: %v %s", stage, err, a.Stage)
		}
		return a
	}
	finish := func(a Assignment, r Result) {
		t.Helper()
		if err := s.Finish(ctx, a, r); err != nil {
			t.Fatal(err)
		}
	}
	forged := &SuiteRecord{Stage: "Test Runner", Candidate: "cand", Base: "base", Executed: []SuiteRun{{ID: "journey", Cases: 3, Digest: "forged", Runner: "r"}}}
	finish(claim("building"), Result{Outcome: "passed", Base: "base", Head: "head", Candidate: "cand", Suites: forged})
	finish(claim("verifying"), Result{Outcome: "passed", Base: "base", Candidate: "cand"})
	finish(claim("review"), Result{Outcome: "passed"})
	a := claim("validation")
	if a.SuiteProof != nil || a.SuiteProofEvent != 0 {
		t.Fatalf("Builder output became suite proof: %d %+v", a.SuiteProofEvent, a.SuiteProof)
	}
	finish(a, Result{Outcome: "failed"})
	proof := &SuiteRecord{Stage: "Test Runner", Candidate: "cand2", Base: "base2", Executed: []SuiteRun{{ID: "journey", Cases: 3, Digest: "d2", Runner: "r"}}}
	finish(claim("building"), Result{Outcome: "passed", Base: "base2", Head: "head2"})
	finish(claim("verifying"), Result{Outcome: "passed", Base: "base2", Candidate: "cand2", Suites: proof})
	finish(claim("review"), Result{Outcome: "passed"})
	a = claim("validation")
	var event int64
	if err := s.db.QueryRow(ctx, `SELECT id FROM mw3_events WHERE work_id=$1 AND actor='Test Runner' AND action='passed' ORDER BY id DESC LIMIT 1`, w.ID).Scan(&event); err != nil {
		t.Fatal(err)
	}
	if a.Candidate != "cand2" || a.SuiteProof == nil || a.SuiteProofEvent != event || len(a.SuiteProof.Executed) != 1 || a.SuiteProof.Executed[0].Digest != "d2" {
		t.Fatalf("trusted Test Runner proof not loaded: %d %+v", a.SuiteProofEvent, a.SuiteProof)
	}
	// A later failed Test Runner run on the same candidate and base must
	// invalidate the earlier passed result.
	finish(a, Result{Outcome: "failed"})
	finish(claim("building"), Result{Outcome: "passed", Base: "base2", Head: "head2", Candidate: "cand2"})
	finish(claim("verifying"), Result{Outcome: "failed", Base: "base2", Candidate: "cand2"})
	finish(claim("building"), Result{Outcome: "passed", Base: "base2", Head: "head2", Candidate: "cand2"})
	finish(claim("verifying"), Result{Outcome: "passed", Base: "base2", Candidate: "cand2"})
	finish(claim("review"), Result{Outcome: "passed"})
	a = claim("validation")
	if a.SuiteProof != nil || a.SuiteProofEvent != 0 {
		t.Fatalf("proof survived a later failed Test Runner run: %d %+v", a.SuiteProofEvent, a.SuiteProof)
	}
}
