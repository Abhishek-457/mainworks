package runner

import (
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

// TestSuiteProofLedgerReuse drives the real ledger claim query against a
// disposable PostgreSQL database and a real Git fixture. The Validator takes a
// suite only from the work item's own latest passed Test Runner event on the
// same candidate and base, never from Builder output, and a later Test Runner
// run on that candidate supersedes the earlier proof.
func TestSuiteProofLedgerReuse(t *testing.T) {
	url := pgtest.URL(t)
	p, key := fixture(t)
	p.RehearsalChecks, p.MigrationChecks, p.MigrationSandbox = nil, nil, nil
	p.QAAgent, p.QACapture, p.InteractiveQA, p.InteractivePaths = "", "", "", nil
	p.TestFlows = map[string]TestFlow{"release": {Suites: []string{"unit", "journey"}}}
	p.ReuseSuites = []string{"journey"}
	p.TestRunner, p.Validate = runSuitesStrict, validateSuites
	t.Setenv("MW_RUNNER_IDENTITY", "fixture-runner-1")
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	head := commitSuites(t, p, base, map[string]string{"unit": "echo ok\necho ok\n", "journey": "sleep 0.4\necho ok\n"})
	w, err := s.Create(ctx, "reuse", "validation reuses trusted suites", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	claim := func(stage string) ledger.Assignment {
		t.Helper()
		a, err := s.Claim(ctx, w.ID, time.Minute)
		if err != nil || a.Stage != stage {
			t.Fatalf("claim %s: %v %s", stage, err, a.Stage)
		}
		return a
	}
	finish := func(a ledger.Assignment, r ledger.Result) {
		t.Helper()
		if err := s.Finish(ctx, a, r); err != nil {
			t.Fatalf("finish %s %s: %v", a.Stage, r.Outcome, err)
		}
	}
	event := func(actor string) int64 {
		t.Helper()
		st, err := s.State(ctx)
		if err != nil {
			t.Fatal(err)
		}
		var id int64
		for _, e := range st.Events {
			if e.WorkID == w.ID && e.Actor == actor && e.Action == "passed" && e.ID > id {
				id = e.ID
			}
		}
		return id
	}
	validate := func(a ledger.Assignment) (ledger.Result, time.Duration, error) {
		t.Helper()
		r := ledger.Result{Outcome: "retry", Base: a.Base, Head: a.Head, Candidate: a.Candidate}
		start := time.Now()
		err := p.execute(ctx, a, &r)
		return r, time.Since(start), err
	}

	// A Builder result that claims to carry suite proof never counts.
	forged := &ledger.SuiteRecord{Stage: "Test Runner", Candidate: "forged", Base: base,
		Executed: []ledger.SuiteRun{{ID: "journey", Cases: 9, Digest: "forged", Runner: "forged"}}}
	finish(claim("building"), ledger.Result{Outcome: "passed", Base: base, Head: head, Suites: forged})
	a := claim("verifying")
	tested := ledger.Result{Outcome: "retry"}
	if err := p.execute(ctx, a, &tested); err != nil || tested.Suites == nil {
		t.Fatalf("Test Runner failed: %v\n%s", err, tested.Detail)
	}
	tested.Outcome = "passed"
	finish(a, tested)
	runnerEvent := event("Test Runner")
	finish(claim("review"), ledger.Result{Outcome: "passed"})
	va := claim("validation")
	t.Logf("validation claim loaded suite proof from event %d (Test Runner event %d, Builder event %d)", va.SuiteProofEvent, runnerEvent, event("Builder"))
	if va.Candidate != tested.Candidate || va.Base != tested.Base || va.SuiteProof == nil || va.SuiteProofEvent != runnerEvent {
		t.Fatalf("trusted Test Runner proof not loaded: event %d, want %d: %+v", va.SuiteProofEvent, runnerEvent, va.SuiteProof)
	}
	for _, run := range va.SuiteProof.Executed {
		if run.Digest == "forged" || run.Runner == "forged" {
			t.Fatalf("Builder output became suite proof: %+v", va.SuiteProof)
		}
	}
	unproven := va
	unproven.SuiteProof, unproven.SuiteProofEvent = nil, 0
	fresh, before, err := validate(unproven)
	if err != nil || slices.Contains(suiteIDs(fresh, true), "journey") {
		t.Fatalf("validation without proof: %v\n%s", err, fresh.Detail)
	}
	reused, after, err := validate(va)
	if err != nil || !slices.Equal(suiteIDs(reused, true), []string{"journey"}) || !slices.Equal(suiteIDs(reused, false), []string{"unit"}) ||
		!strings.Contains(reused.Detail, fmt.Sprintf("Suite journey reused from Test Runner event %d", runnerEvent)) {
		t.Fatalf("ledger proof was not reused: %v %+v\n%s", err, reused.Suites, reused.Detail)
	}
	t.Logf("validation before reuse %v, after reuse %v", before, after)
	if after >= before {
		t.Fatalf("reuse did not shorten validation: before %v, after %v", before, after)
	}

	// A deliberate regression on the same candidate and base is recorded as a
	// failed Test Runner run. Only the latest Test Runner run on that candidate
	// counts. Here the next pass recorded no suites, so the earlier passed
	// proof is never reused again.
	finish(va, ledger.Result{Outcome: "failed", Detail: "rejected"})
	finish(claim("building"), ledger.Result{Outcome: "passed", Base: base, Head: head})
	finish(claim("verifying"), ledger.Result{Outcome: "failed", Base: tested.Base, Candidate: tested.Candidate, Detail: "deliberate regression"})
	finish(claim("building"), ledger.Result{Outcome: "passed", Base: base, Head: head})
	finish(claim("verifying"), ledger.Result{Outcome: "passed", Base: tested.Base, Candidate: tested.Candidate})
	finish(claim("review"), ledger.Result{Outcome: "passed"})
	va = claim("validation")
	if va.SuiteProof != nil || va.SuiteProofEvent != 0 {
		t.Fatalf("superseded proof was loaded: %d %+v", va.SuiteProofEvent, va.SuiteProof)
	}
	again, _, err := validate(va)
	if err != nil || slices.Contains(suiteIDs(again, true), "journey") || !strings.Contains(again.Detail, "no trusted Test Runner result") {
		t.Fatalf("superseded proof was reused: %v\n%s", err, again.Detail)
	}
}
