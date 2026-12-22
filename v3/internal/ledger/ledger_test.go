package ledger

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"reflect"
	"regexp"
	"slices"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/diagnose"
)

func TestRecovery(t *testing.T) {
	ctx := context.Background()
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	project := rand.Text()
	open := func() *Store {
		s, err := Open(ctx, url, project)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	defer func() { s.Close() }()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	w, err := s.Create(ctx, "invoice", "a second customer cannot download", 1, 0)
	must(err)
	a, err := s.Claim(ctx, w.ID, time.Minute)
	must(err)
	handoff := Result{Outcome: "passed", Base: "base", Head: "head"}
	must(s.Finish(ctx, a, handoff))
	s.Close()
	s = open()
	must(s.Finish(ctx, a, handoff))
	old, err := s.Claim(ctx, w.ID, time.Minute)
	must(err)
	if old.Stage != "verifying" || old.Head != "head" {
		t.Fatal(old)
	}
	if _, err = s.Claim(ctx, w.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	_, err = s.db.Exec(ctx, "UPDATE mw3_work SET expires=clock_timestamp() WHERE id=$1", w.ID)
	must(err)
	s.Close()
	s = open()
	fresh, err := s.Claim(ctx, w.ID, time.Minute)
	must(err)
	if fresh.Epoch <= old.Epoch {
		t.Fatal("epoch not advanced")
	}
	if err = s.Finish(ctx, old, Result{Outcome: "passed", Base: "b", Candidate: "c"}); !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	spoof := fresh
	spoof.principal = "somebody else"
	if err = s.Finish(ctx, spoof, Result{Outcome: "failed"}); !errors.Is(err, ErrStale) {
		t.Fatal(err)
	}
	fail := Result{Outcome: "failed", Detail: strings.Repeat("failure", 1000)}
	must(s.Finish(ctx, fresh, fail))
	must(s.Finish(ctx, fresh, fail))
	if err = s.Finish(ctx, fresh, Result{Outcome: "passed"}); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	st, err := s.State(ctx)
	must(err)
	if len(st.Events) != 6 || st.Work[0].Reason != fail.Detail || st.Work[0].Stage != "rework" || st.Events[4].Action != "recovered" {
		t.Fatalf("unexpected history %d", len(st.Events))
	}
	for _, r := range []Result{handoff, {Outcome: "passed", Base: "base", Candidate: "tested"}, {Outcome: "passed"}} {
		assignment, err := s.Claim(ctx, w.ID, time.Minute)
		must(err)
		must(s.Finish(ctx, assignment, r))
	}
	validation, err := s.Claim(ctx, w.ID, time.Minute)
	must(err)
	verdict := Result{Outcome: "failed", Candidate: validation.Candidate}
	must(s.Finish(ctx, validation, verdict))
	must(s.Finish(ctx, validation, verdict))
	verdict.Candidate = "different"
	if err = s.Finish(ctx, validation, verdict); !errors.Is(err, ErrConflict) {
		t.Fatal("conflicting validation accepted", err)
	}
}

func TestConcurrentClaims(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	ctx := context.Background()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if _, err = s.Create(ctx, "empty", " ", 0, 1); err == nil {
		t.Fatal("accepted empty criteria")
	}
	w, err := s.Create(ctx, "report", "show report", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	start := make(chan struct{})
	results := make(chan error, 8)
	for range 8 {
		go func() { <-start; _, err := s.Claim(ctx, w.ID, time.Minute); results <- err }()
	}
	close(start)
	winners := 0
	for range 8 {
		err := <-results
		if err == nil {
			winners++
		} else if !errors.Is(err, ErrBusy) {
			t.Fatal(err)
		}
	}
	if winners != 1 {
		t.Fatal(winners)
	}
}

func TestDashboardRevalidation(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := context.Background()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var tag string
	changed := func() State {
		t.Helper()
		state, next, err := s.Dashboard(ctx, true, tag)
		if err != nil || next == tag {
			t.Fatalf("stamp did not advance %q %v", next, err)
		}
		tag = next
		cached, same, err := s.Dashboard(ctx, true, tag)
		if err != nil || same != tag || len(cached.Work) != 0 || len(cached.Events) != 0 {
			t.Fatal("unchanged poll fetched history", err)
		}
		return state
	}
	changed()
	w, err := s.Create(ctx, "demo", "works", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	changed()
	a, err := s.Claim(ctx, w.ID, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if changed().Work[0].Expires == nil {
		t.Fatal("lease missing")
	}
	if err = s.Finish(ctx, a, Result{Outcome: "retry", Detail: "private diagnostic"}); err != nil {
		t.Fatal(err)
	}
	st := changed()
	if st.Work[0].Reason != "" || st.Work[0].Expires != nil || st.Events[2].Detail != "" {
		t.Fatal("unexpected shared data", st)
	}
	full, err := s.State(ctx)
	if err != nil || full.Events[2].Detail != "private diagnostic" {
		t.Fatal("operator lost detail", err)
	}
	if err = s.Pause(ctx, true); err != nil || !changed().Paused {
		t.Fatal("pause invisible", err)
	}
}

func TestAgentLabel(t *testing.T) {
	for in, want := range map[string]string{
		"claude-code": "claude-code", "gpt-5.1": "gpt-5.1", "opus_4": "opus_4",
		"": "", "/srv/logins/build": "", "https://x.example/y": "", "ops@example.com": "",
		"sk-ant-api03-AbCdEf0123456789AbCdEf0123": "", "3f9a1c22d4e5b6a7c8d9": "", "a..b": "",
		"two words": "", strings.Repeat("m", 49): "", "-lead": "",
	} {
		if got := AgentLabel(in); got != want {
			t.Errorf("AgentLabel(%q) = %q, want %q", in, got, want)
		}
	}
}

// Each Builder and Code Reviewer assignment keeps the harness and model
// selected at that moment, including retries. Unknown stays unknown.
func TestAgentRecordPerAssignment(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "agents", "record each assignment", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	claim := func(account, harness, model string) Assignment {
		t.Helper()
		current, err := s.Preview(ctx, w.ID)
		if err != nil {
			t.Fatal(err)
		}
		current.Account, current.Harness, current.Model = account, harness, model
		a, err := s.ClaimReserved(ctx, current, time.Minute, false)
		if err != nil {
			t.Fatal(err)
		}
		return a
	}
	a := claim("blue", "claude-code", "opus")
	if a.Harness != "claude-code" || a.Model != "opus" {
		t.Fatal(a.Work)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "retry"}); err != nil {
		t.Fatal(err)
	}
	if cur, err := s.Preview(ctx, w.ID); err != nil || cur.Harness != "" || cur.Model != "" {
		t.Fatal(cur, err)
	}
	// The retry uses another account whose model label is not a plain identifier.
	a = claim("green", "codex", "/srv/logins/green")
	if err = s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Head: "head"}); err != nil {
		t.Fatal(err)
	}
	// Roles without an account pool record nothing.
	a = claim("", "claude-code", "opus")
	if a.Stage != "verifying" || a.Harness != "" || a.Model != "" {
		t.Fatal(a.Work)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Candidate: "candidate"}); err != nil {
		t.Fatal(err)
	}
	a = claim("gold", "codex", "gpt-5")
	if a.Stage != "review" {
		t.Fatal(a.Work)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "passed"}); err != nil {
		t.Fatal(err)
	}
	check := func(events []Event) {
		t.Helper()
		var got []string
		for _, e := range events {
			if e.WorkID != w.ID || (e.Action != "assigned" && e.Action != "recovered") {
				continue
			}
			rec := "unknown"
			if e.Agent != nil {
				rec = e.Agent.Harness + "/" + e.Agent.Model
			}
			got = append(got, e.Actor+" "+rec)
		}
		want := []string{"Builder claude-code/opus", "Builder codex/", "Test Runner unknown", "Code Reviewer codex/gpt-5"}
		if !slices.Equal(got, want) {
			t.Fatal(got)
		}
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	check(st.Events)
	pub, _, err := s.Dashboard(ctx, false, "")
	if err != nil {
		t.Fatal(err)
	}
	check(pub.Events)
}

// The reduction the snapshot SQL applies to a passing Test Runner run must
// keep exactly the shard markers and the Node tests/pass/fail lines, so
// diagnose.PassedTests sees the same input as the parser tests. This mirrors
// PostgreSQL ARE syntax against realistic output, including a Playwright run,
// a focused rerun, CRLF line ends and marker-prefixed totals.
func TestTestTotalsPattern(t *testing.T) {
	// PostgreSQL ARE supports the trailing lookahead; Go's regexp does not.
	// The snapshot feeds one line at a time with line ends normalized, so the
	// lookahead is exactly the end-of-line anchor here.
	goPattern := strings.Replace(testTotalsPattern, `(?=\r?\n|$)`, `$`, 1)
	re := regexp.MustCompile(goPattern)
	shard := func(i, of, exit int) string { return fmt.Sprintf("Full suite shard %d/%d (exit %d)", i, of, exit) }
	log := strings.Join([]string{
		"Running 2 tests using 1 worker",
		"  2 passed (4.6s)",
		"# tests 6",
		"# pass 6",
		"# fail 0",
		shard(1, 8, 0),
		"✔ invoice (1ms)",
		"# tests 123",
		"# suites 0",
		"# pass 123",
		"# fail 0",
		"# duration_ms 812",
		shard(2, 8, 0),
		"✔ invoice (1ms)",
		"ℹ tests 77",
		"ℹ pass 77",
		"ℹ fail 0",
		"ℹ cancelled 0",
		shard(3, 8, 0),
		"prefixed log line # tests 999 stays private",
		"# tests 98",
		"# pass 98",
		"# fail 0",
		"",
	}, "\n") + "\r\n"
	var kept []string
	for _, line := range strings.Split(strings.ReplaceAll(log, "\r\n", "\n"), "\n") {
		if m := re.FindStringSubmatch(line); m != nil {
			kept = append(kept, m[1])
		}
	}
	want := []string{"# tests 6", "# pass 6", "# fail 0",
		shard(1, 8, 0), "# tests 123", "# pass 123", "# fail 0",
		shard(2, 8, 0), "ℹ tests 77", "ℹ pass 77", "ℹ fail 0",
		shard(3, 8, 0), "# tests 98", "# pass 98", "# fail 0"}
	if !slices.Equal(kept, want) {
		t.Fatalf("got %q\nwant %q", kept, want)
	}
	// The complete numbered set of the real #114 layout yields its verified total.
	counts := []int{123, 77, 98, 68, 63, 43, 62, 80}
	var full []string
	for i, n := range counts {
		full = append(full, shard(i+1, 8, 0), fmt.Sprintf("# tests %d", n), fmt.Sprintf("# pass %d", n), "# fail 0")
	}
	if got := diagnose.PassedTests(strings.Join(full, "\n")); got != 614 {
		t.Fatalf("validated total %d, want 614", got)
	}
	// An incomplete numbered set shows no count.
	if got := diagnose.PassedTests(strings.Join(kept, "\n")); got != 0 {
		t.Fatalf("incomplete shard set gave %d, want 0", got)
	}
	// The private full line and Playwright wording never match.
	for _, line := range []string{"prefixed log line # tests 999 stays private", "  2 passed (4.6s)", "Running 2 tests using 1 worker"} {
		if re.MatchString(line) {
			t.Fatalf("pattern matched %q", line)
		}
	}
}

// A validation claim carries the trusted Test Runner receipts for this work
// item and exact candidate: matched from the recorded pass, stale when the
// latest pass names another candidate and missing without any pass.
func TestValidationTestEvidence(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	flows := map[string]map[string]SuiteProof{"inbox-translate": {"inbox-translate.spec.ts": {Status: "passed", Cases: 3, Assertions: []string{"budget-denial", "simulated-outage"}}}}
	w, err := s.Create(ctx, "Translate inbox", "The toggle translates the inbox", 1, 0)
	must(err)
	for _, r := range []Result{{Outcome: "passed", Base: "base", Head: "head"}, {Outcome: "passed", Base: "base", Candidate: "c1", Flows: flows}, {Outcome: "passed"}} {
		a, err := s.Claim(ctx, w.ID, time.Minute)
		must(err)
		must(s.Finish(ctx, a, r))
	}
	// Claim validation, then let the lease expire so the next claim recovers it.
	claim := func() Assignment {
		t.Helper()
		a, err := s.Claim(ctx, w.ID, time.Minute)
		must(err)
		if a.Stage != "validation" || a.Candidate != "c1" {
			t.Fatal(a.Work)
		}
		_, err = s.db.Exec(ctx, "UPDATE mw3_work SET expires=clock_timestamp() WHERE id=$1", w.ID)
		must(err)
		return a
	}
	if a := claim(); a.TestMatch != "matched" || !reflect.DeepEqual(a.TestFlows, flows) {
		t.Fatalf("matched receipts were not loaded: %q %+v", a.TestMatch, a.TestFlows)
	}
	_, err = s.db.Exec(ctx, `INSERT INTO mw3_events(work_id,at,actor,action,stage,detail,epoch,result)
 VALUES ($1,clock_timestamp(),'Test Runner','passed','review','',1000,$2)`, w.ID, Result{Outcome: "passed", Candidate: "c0", Flows: flows})
	must(err)
	if a := claim(); a.TestMatch != "stale" || a.TestFlows != nil {
		t.Fatalf("a pass for another candidate became evidence: %q %+v", a.TestMatch, a.TestFlows)
	}
	_, err = s.db.Exec(ctx, "DELETE FROM mw3_events WHERE work_id=$1 AND actor='Test Runner'", w.ID)
	must(err)
	if a := claim(); a.TestMatch != "missing" || a.TestFlows != nil {
		t.Fatalf("missing proof was invented: %q %+v", a.TestMatch, a.TestFlows)
	}
}
