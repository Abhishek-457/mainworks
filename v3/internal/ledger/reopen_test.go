package ledger

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

// Same bug metadata churn keeps one signature, a different bug does not.
func TestFailureSignature(t *testing.T) {
	a := "Code Reviewer · alpha · 1.2s · base 1111111 · submission 2222222 · candidate 3333333\nAt 2026-12-01T10:00:00Z in /tmp/mw-job-81/tree after 812ms\nreview id 4411 abcdef0123456789\nReview finding: the count reads zero"
	b := "Code Reviewer · beta · 9.9s · base aaaaaaa · submission bbbbbbb · candidate ccccccc\nAt 2026-12-02T11:30:15Z in /tmp/mw-job-93/tree after 3.5s\nreview id 9 fedcba9876543210\nReview finding: the count reads zero"
	if FailureSignature(a) == "" || FailureSignature(a) != FailureSignature(b) {
		t.Fatal("metadata churn changed the signature")
	}
	if FailureSignature(strings.Replace(a, "the count reads zero", "the total is negative", 1)) == FailureSignature(a) {
		t.Fatal("a different failure kept the signature")
	}
	if FailureSignature("Test Runner · host · 1s\n \n") != "" {
		t.Fatal("a reason without evidence has a signature")
	}
}

// Only parked Builder rework with a new revision and a new failure after an
// accepted plan reopens. Everything else stays with the operator.
func TestLeadReopenEligibility(t *testing.T) {
	plan := &LeadPlan{Revision: "aaa", Signature: FailureSignature("Test Runner · h · 1s\nFAIL: total reads zero"), Epoch: 5, Correction: "c", Regression: "r"}
	base := Work{Stage: "rework", Failures: 3, Head: "bbb", Reason: "Test Runner · h · 2s\nFAIL: total is negative", LeadReviewed: true, LeadPlan: plan, LeadInterventions: 1}
	if !base.NeedsLead() {
		t.Fatal("a new failure on a new revision did not reopen")
	}
	lease := time.Now().Add(time.Minute)
	for name, mutate := range map[string]func(*Work){
		"same revision":    func(w *Work) { w.Head = "aaa" },
		"same failure":     func(w *Work) { w.Reason = "Test Runner · h · 9s\nFAIL: total reads zero" },
		"decided failure":  func(w *Work) { w.LeadSeen = []string{FailureSignature(w.Reason)} },
		"escalated":        func(w *Work) { w.LeadEscalated = true },
		"limit":            func(w *Work) { w.LeadInterventions = LeadInterventionLimit },
		"waiting":          func(w *Work) { w.Waiting = "Waiting for account or workspace before launch" },
		"attention":        func(w *Work) { w.Attention = "Interactive QA blocked" },
		"conflicts":        func(w *Work) { w.Conflicts = 3 },
		"retries":          func(w *Work) { w.Retries = 3 },
		"recoveries":       func(w *Work) { w.Recoveries = 3 },
		"held":             func(w *Work) { w.Stage = "held" },
		"missing evidence": func(w *Work) { w.Reason = "" },
		"missing revision": func(w *Work) { w.Head = "" },
		"no plan":          func(w *Work) { w.LeadPlan = nil },
		"not parked":       func(w *Work) { w.Failures = 2 },
		"leased":           func(w *Work) { w.Expires = &lease },
	} {
		w := base
		mutate(&w)
		if w.NeedsLead() {
			t.Fatalf("%s reopened the Lead", name)
		}
	}
	// Rows decided before the count existed hold one decision.
	legacy := base
	legacy.LeadInterventions = 0
	if legacy.leadInterventions() != 1 || !legacy.NeedsLead() {
		t.Fatal("a legacy row with a plan did not count its decision")
	}
	// An unchanged plan is refused.
	if _, refused := leadPlanFor(base, FollowUpAnswer{Action: "retry", Diagnosis: "x", Correction: "c", Regression: "r", Revision: "bbb"}); !strings.Contains(refused, "unchanged") {
		t.Fatalf("an unchanged plan was accepted: %q", refused)
	}
}

// A generic failure key is not a same-failure verdict: two distinct review
// rejections can summarize to one key while their stable signatures differ.
// The reopening must accept a new plan for the second failure.
func TestLeadReopenGenericFailureKey(t *testing.T) {
	wrap := func(what string) string {
		return "Code Reviewer · host · 1.0s · base aaa · submission bbb · candidate ccc\nReview finding: reject: " + what
	}
	first, second := wrap("Download returns an empty file"), wrap("a duplicate charge is recorded on another revision")
	if FailureKey(Work{Reason: first}) != FailureKey(Work{Reason: second}) {
		t.Skip("the reasons do not share a generic failure key here")
	}
	if FailureSignature(first) == FailureSignature(second) || FailureSignature(first) == "" {
		t.Fatal("the stable signatures do not separate the failures")
	}
	ctx := t.Context()
	s, err := Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	cycle := func(id int64, n int, reason string) Work {
		t.Helper()
		a, err := s.ClaimAutomatic(ctx, id, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Head: fmt.Sprintf("%040x", n)}); err != nil {
			t.Fatal(err)
		}
		a, err = s.ClaimAutomatic(ctx, id, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Finish(ctx, a, Result{Outcome: "failed", Detail: reason}); err != nil {
			t.Fatal(err)
		}
		w, err := s.Preview(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return w
	}
	created, err := s.Create(ctx, "Duplicate charge", "the shop charges once", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	var w Work
	for n := range 3 {
		w = cycle(created.ID, n+1, first)
	}
	plan := FollowUpAnswer{Action: "retry", Diagnosis: "d", Correction: "return the file", Regression: "r", Revision: w.Head}
	if action, err := s.LeadFollowUp(ctx, w, plan); err != nil || action != "retry-authorized" {
		t.Fatalf("the first plan was not accepted: %q %v", action, err)
	}
	parked := cycle(created.ID, 4, second)
	if !parked.NeedsLead() {
		t.Fatalf("a different failure under one generic key did not reopen: %+v", parked)
	}
	if ready, err := s.LeadReopenReady(ctx, parked); err != nil || !ready {
		t.Fatal("the different failure is not ready", err)
	}
	plan.Revision, plan.Correction = parked.Head, "stop the second charge"
	if action, err := s.LeadFollowUp(ctx, parked, plan); err != nil || action != "retry-authorized" {
		t.Fatalf("the reopened plan was not accepted: %q %v", action, err)
	}
	if after, err := s.Preview(ctx, created.ID); err != nil || after.LeadInterventions != 2 || len(after.LeadSeen) != 2 || after.NeedsLead() {
		t.Fatalf("the reopening was not recorded: %+v %v", after, err)
	}
}

// Reopening on a disposable PostgreSQL ledger: a different failure on a new
// revision reopens once, also with concurrent loops and a restarted
// Coordinator, while same-bug metadata churn, A/B/A cycles, the decision
// limit and refused answers stay parked. Existing rows keep their history.
func TestLeadReopen(t *testing.T) {
	ctx := t.Context()
	url := pgtest.URL(t)
	key := rand.Text()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(ctx, url, key)
	must(err)
	defer s.Close()
	restarted, err := Open(ctx, url, key)
	must(err)
	defer restarted.Close()
	runs := 0
	// One new submission, then a failed check with fresh run metadata.
	cycle := func(id int64, bug string) Work {
		t.Helper()
		runs++
		a, err := s.ClaimAutomatic(ctx, id, time.Minute)
		must(err)
		must(s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Head: fmt.Sprintf("%040x", runs)}))
		a, err = s.ClaimAutomatic(ctx, id, time.Minute)
		must(err)
		detail := fmt.Sprintf("Test Runner · host-%d · %dms · base base · submission %040x · candidate %040x\nrun %d in /tmp/mw-job-%d/tree after %d.%ds\nFAIL: %s",
			runs, 100+runs, runs, runs+1000, runs, runs, runs%7, runs, bug)
		must(s.Finish(ctx, a, Result{Outcome: "failed", Detail: detail}))
		w, err := s.Preview(ctx, id)
		must(err)
		return w
	}
	park := func(title, bug string) Work {
		t.Helper()
		created, err := s.Create(ctx, title, "count.sh reports every result", 1, 0)
		must(err)
		var w Work
		for range 3 {
			w = cycle(created.ID, bug)
		}
		if !w.Parked() || !w.Plannable() || !w.NeedsLead() {
			t.Fatalf("%s did not park for the Lead: %+v", title, w)
		}
		return w
	}
	plan := func(w Work, tag string) FollowUpAnswer {
		return FollowUpAnswer{Action: "retry", Diagnosis: "diagnosis " + tag, Correction: "correction " + tag, Regression: "regression " + tag, Revision: w.Head}
	}
	decide := func(st *Store, w Work, a FollowUpAnswer, want string) Work {
		t.Helper()
		action, err := st.LeadFollowUp(ctx, w, a)
		if err != nil || action != want {
			t.Fatalf("%d: want %s, got %q %v", w.ID, want, action, err)
		}
		after, err := st.Preview(ctx, w.ID)
		must(err)
		return after
	}
	count := func(id int64, action string) int {
		t.Helper()
		st, err := s.State(ctx)
		must(err)
		n := 0
		for _, e := range st.Events {
			if e.WorkID == id && e.Action == action {
				n++
			}
		}
		return n
	}
	bugA, bugB, bugC, bugD := "count reads zero for a slow result", "total is negative after a refund", "export omits the header row", "retry loop never ends"

	// Same-bug metadata churn on a new revision never reopens.
	same := park("Same bug", bugA)
	decide(s, same, plan(same, "a"), "retry-authorized")
	churn := cycle(same.ID, bugA)
	if !churn.Parked() || churn.Head == same.Head || churn.NeedsLead() {
		t.Fatalf("metadata churn reopened the Lead: %+v", churn)
	}
	if ready, err := s.LeadReopenReady(ctx, churn); err != nil || ready {
		t.Fatal("metadata churn is ready", err)
	}
	if _, err := s.LeadFollowUp(ctx, churn, plan(churn, "b")); !errors.Is(err, ErrStale) {
		t.Fatal("a decision on the same evidence was recorded", err)
	}

	// A different failure reopens once, also with two loops on two stores.
	item := park("New failure", bugA)
	decide(s, item, plan(item, "a"), "retry-authorized")
	failed := cycle(item.ID, bugB)
	if !failed.NeedsLead() {
		t.Fatalf("a different failure did not reopen: %+v", failed)
	}
	if ready, err := restarted.LeadReopenReady(ctx, failed); err != nil || !ready {
		t.Fatal("the different failure is not ready", err)
	}
	var wg sync.WaitGroup
	results := make([]error, 2)
	for i, st := range []*Store{s, restarted} {
		wg.Add(1)
		go func() {
			defer wg.Done()
			_, results[i] = st.LeadFollowUp(ctx, failed, plan(failed, "b"))
		}()
	}
	wg.Wait()
	if (results[0] == nil) == (results[1] == nil) || !errors.Is(errors.Join(results...), ErrStale) {
		t.Fatalf("concurrent loops decided %v", results)
	}
	reopened, err := restarted.Preview(ctx, item.ID)
	must(err)
	if reopened.LeadPlan == nil || reopened.LeadPlan.Revision != failed.Head || reopened.Failures != 2 || reopened.LeadInterventions != 2 ||
		len(reopened.LeadSeen) != 2 || reopened.NeedsLead() || reopened.Reason != failed.Reason {
		t.Fatalf("the reopening was not recorded: %+v", reopened)
	}
	if count(item.ID, "retry-authorized") != 2 || count(item.ID, "failed") != 4 {
		t.Fatal("the decisions or the failure evidence are missing")
	}
	if aba := cycle(item.ID, bugA); !aba.Parked() || aba.NeedsLead() {
		t.Fatalf("an A/B/A cycle reopened: %+v", aba)
	}

	// The decision limit holds across reopenings.
	bound := park("Bounded", bugA)
	decide(s, bound, plan(bound, "a"), "retry-authorized")
	for i, bug := range []string{bugB, bugC} {
		w := cycle(bound.ID, bug)
		decide(restarted, w, plan(w, fmt.Sprint(i)), "retry-authorized")
	}
	if last := cycle(bound.ID, bugD); !last.Parked() || last.LeadInterventions != LeadInterventionLimit || last.NeedsLead() {
		t.Fatalf("the decision limit did not hold: %+v", last)
	}

	// Refused answers escalate once and the item stays parked.
	reopen := func(title string) (Work, Work) {
		t.Helper()
		first := park(title, bugA)
		decide(s, first, plan(first, "a"), "retry-authorized")
		return first, cycle(first.ID, bugB)
	}
	escalated := func(w Work, why string) {
		t.Helper()
		after, err := s.Preview(ctx, w.ID)
		must(err)
		if !after.Parked() || !after.LeadEscalated || after.Failures != 3 || after.NeedsLead() ||
			count(w.ID, "retry-authorized") != 1 || count(w.ID, "escalated") != 1 {
			t.Fatalf("%s was not escalated: %+v", why, after)
		}
		if _, err := s.LeadFollowUp(ctx, after, plan(after, "z")); !errors.Is(err, ErrStale) {
			t.Fatalf("%s was asked again on the same evidence: %v", why, err)
		}
	}
	first, w := reopen("Unchanged plan")
	unchanged := plan(first, "a")
	unchanged.Revision = w.Head
	decide(s, w, unchanged, "escalated")
	escalated(w, "an unchanged plan")
	first, w = reopen("Stale revision")
	decide(s, w, plan(first, "b"), "escalated")
	escalated(w, "a plan for the old revision")
	_, w = reopen("Malformed answer")
	decide(s, w, FollowUpAnswer{}, "escalated")
	escalated(w, "a malformed answer")
	_, w = reopen("Plain retry")
	must(s.LeadDecision(ctx, w, true))
	escalated(w, "a plain retry")

	// Existing rows decided before signatures read the failure from history.
	legacy := func(title, bug string) Work {
		t.Helper()
		first := park(title, bugA)
		decide(s, first, plan(first, "a"), "retry-authorized")
		_, err := s.db.Exec(ctx, `UPDATE mw3_work SET body=(body #- '{lead_plan,signature}')-'lead_seen'-'lead_interventions'-'lead_escalated' WHERE id=$1`, first.ID)
		must(err)
		return cycle(first.ID, bug)
	}
	old := legacy("Legacy same bug", bugA)
	if old.LeadPlan == nil || old.LeadPlan.Signature != "" || old.LeadInterventions != 0 || !old.NeedsLead() {
		t.Fatalf("not a legacy row: %+v", old)
	}
	if ready, err := s.LeadReopenReady(ctx, old); err != nil || ready {
		t.Fatal("a legacy row is ready on the same bug", err)
	}
	if _, err := s.LeadFollowUp(ctx, old, plan(old, "b")); !errors.Is(err, ErrStale) {
		t.Fatal("a legacy row was decided on the same bug", err)
	}
	fresh := legacy("Legacy new failure", bugB)
	if ready, err := s.LeadReopenReady(ctx, fresh); err != nil || !ready {
		t.Fatal("a legacy row is not ready on a new failure", err)
	}
	if after := decide(s, fresh, plan(fresh, "b"), "retry-authorized"); after.LeadInterventions != 2 || len(after.LeadSeen) != 2 {
		t.Fatalf("the legacy reopening was not recorded: %+v", after)
	}
	if aba := cycle(fresh.ID, bugA); aba.NeedsLead() {
		t.Fatalf("a legacy A/B/A cycle reopened: %+v", aba)
	}

	// The decision record stays private.
	shared, _, err := s.Dashboard(ctx, false, "")
	must(err)
	data, err := json.Marshal(shared)
	must(err)
	for _, private := range []string{"lead_seen", "lead_interventions", "lead_escalated", "lead_plan"} {
		if strings.Contains(string(data), private) {
			t.Fatal("the shared dashboard leaks", private)
		}
	}
}
