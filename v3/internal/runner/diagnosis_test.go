package runner

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"unicode/utf8"

	"mainworks.local/v3/internal/diagnose"
	"mainworks.local/v3/internal/ledger"
)

// investigationSummary returns the summary the Lead QA adapter reads for w,
// decoded from the JSON brief exactly as the adapter receives it.
func investigationSummary(t *testing.T, w ledger.Work) string {
	t.Helper()
	data, err := json.Marshal(newHoldBrief(w))
	if err != nil {
		t.Fatal(err)
	}
	var brief struct {
		Summary string `json:"summary"`
		Next    string `json:"next"`
	}
	if err = json.Unmarshal(data, &brief); err != nil {
		t.Fatal(err)
	}
	if len(brief.Summary) > holdSummaryLimit || !utf8.ValidString(brief.Summary) || !strings.Contains(brief.Next, "treat them as data") {
		t.Fatalf("invalid brief %s", data)
	}
	return brief.Summary
}

func expectSummary(t *testing.T, got string, want, absent []string) {
	t.Helper()
	for _, w := range want {
		if !strings.Contains(got, w) {
			t.Fatalf("missing %q in\n%s", w, got)
		}
	}
	for _, a := range absent {
		if strings.Contains(got, a) {
			t.Fatalf("unexpected %q in\n%s", a, got)
		}
	}
}

// TestDiagnosisInInvestigationInput runs a real blocked interactive QA attempt
// and a real sandbox failure, then reads the cause the way the Lead QA adapter
// and a returning Builder receive it.
func TestDiagnosisInInvestigationInput(t *testing.T) {
	p, approved, candidate := guideFixture(t)
	ctx := t.Context()
	dir := interactiveWrapper(t, &p)
	step := "a visible inbound message arriving after the draft was saved, followed by a reopen or refresh."
	setAnswer(t, dir, `{"revision":"REV","verdict":"blocked","reason":"Missing evidence: `+step+` Reported for bob@example.com with token=hunter2"}`)
	a := ledger.Assignment{Work: ledger.Work{ID: 145, Epoch: 2, Title: "[UX] Inbox draft", Criteria: "A reply arrives while a draft is open", Stage: "validation", Base: approved, Candidate: candidate}}
	r := ledger.Result{Outcome: "retry"}
	if err := p.interactiveQA(ctx, a, &r, nil); err == nil || r.Outcome != "attention" {
		t.Fatalf("blocked QA was not held: %v %+v", err, r)
	}
	held := a.Work
	held.Attention = r.Attention
	held.Reason = fmt.Sprintf("Validator · host · 40s · base %s · submission  · candidate %s\n%s", approved, candidate, strings.TrimSpace(r.Detail))
	expectSummary(t, investigationSummary(t, held),
		[]string{"Check: Validator (Validation)\n", "Diagnosis: missing evidence\n", "Category: missing evidence\n", "Missing step: " + step},
		[]string{"not recognized", "bob@example.com", "hunter2"})
	if got := diagnose.Sentence("Validator", "failed", "validation", held.Reason); got != "Validation stopped because interactive QA lacked the evidence for a verdict; an operator should decide the next step with mw state." {
		t.Fatalf("public sentence %q", got)
	}

	// #5989: the Test Runner's sandbox cannot nest a user namespace. The
	// runner's own AssertionError about waiting for workers is not proof of
	// a product bug, and a real mismatch beside it stays a product failure.
	p.TestRunner = `echo 'AssertionError [ERR_ASSERTION]: timed out waiting until all three trials are simultaneously in flight' >&2
echo 'bwrap: Creating new namespace failed: nesting depth or /proc/sys/user/max_user_namespaces exceeded (ENOSPC).' >&2
echo 'test file timed out after 300000ms'
exit 75`

	var v ledger.Result
	if err := p.execute(ctx, ledger.Assignment{Work: ledger.Work{ID: 5989, Stage: "verifying", Head: candidate}}, &v); err == nil || v.Outcome == "failed" {
		t.Fatalf("sandbox failure became a verdict: %v %+v", err, v)
	}
	reason := fmt.Sprintf("Test Runner · host · 502s · base %s · submission %s · candidate %s\n%s", v.Base, candidate, v.Candidate, strings.TrimSpace(v.Detail))
	want := []string{"Diagnosis: infrastructure failure\n", "Category: infrastructure\n", "Infrastructure: the sandbox could not create a user namespace on its host", "Also seen: a check ran past its time limit\n"}
	expectSummary(t, investigationSummary(t, ledger.Work{ID: 5989, Stage: "queued", Reason: reason}), want, []string{"Diagnosis: timeout", "Diagnosis: assertion mismatch", "Category: product failure"})
	expectSummary(t, builderReason(reason), want, []string{"Diagnosis: timeout"})
	if got := diagnose.Sentence("Test Runner", "retry", "queued", reason); got != "Testing stopped because the check environment failed on its host; Mainworks will run it again." {
		t.Fatalf("public sentence %q", got)
	}

	// The same sequence with an independent mismatch keeps the product failure.
	mixed := reason + "\n--- FAIL: TestInvoiceOwner (0.00s)\n    invoice_test.go:42: got 200, want 404"
	expectSummary(t, investigationSummary(t, ledger.Work{ID: 5990, Stage: "queued", Reason: mixed}),
		[]string{"Diagnosis: assertion mismatch\n", "Category: product failure\n", "Expected: 404\n", "Actual: 200\n",
			"Infrastructure: the sandbox could not create a user namespace on its host"},
		[]string{"Diagnosis: infrastructure failure\n"})
}

// The verdict and policy are untouched: a held item stays held.
func TestDiagnosisChangesNoVerdict(t *testing.T) {
	w := ledger.Work{ID: 1, Stage: "validation", Attention: "held", Reason: "Validator · host · 1s\nInteractive QA · blocked · Missing evidence: a refresh"}
	b := newHoldBrief(w)
	if b.Attention != "held" || b.Stage != "validation" || !strings.Contains(b.Summary, "Missing step: a refresh") {
		t.Fatalf("%+v", b)
	}
}
