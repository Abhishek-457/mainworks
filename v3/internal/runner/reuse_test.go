package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// A Test Runner adapter that stops on the first failing suite and records the
// cases and wall time each required suite printed. Independent suites run
// concurrently, each with its own scratch files, and the receipt is assembled
// in the declared order, so concurrency never changes a verdict.
const runSuitesStrict = `dir=$(mktemp -d)
ids=$(printf '%s' "$MW_REQUIRED_SUITES" | sed 's/[]\[",]/ /g')
for id in $ids; do
  (
    start=$(date +%s%N)
    out=$(sh "suites/$id") || { echo fail > "$dir/$id.status"; exit 1; }
    ns=$(( $(date +%s%N) - start ))
    seconds=$(awk -v ns="$ns" 'BEGIN { printf "%.3f", ns / 1000000000 }')
    cases=$(printf '%s\n' "$out" | grep -c '^ok' || true)
    printf '{"id":"%s","status":"passed","cases":%s,"seconds":%s}' "$id" "$cases" "$seconds" > "$dir/$id.json"
  ) &
done
wait
receipt=
for id in $ids; do
  test -f "$dir/$id.json" || { echo "FAIL $id"; exit 1; }
  item=$(cat "$dir/$id.json")
  receipt="$receipt${receipt:+,}$item"
done
printf '{"revision":"%s","suites":[%s]}' "$MW_REVISION" "$receipt" > "$MW_SUITE_RESULTS"`

// A Validator that runs every suite unless the Coordinator proved it reusable.
const validateSuites = `test -n "$MW_SUITE_RESULTS"
receipt=
for id in unit journey; do
  case "$MW_REUSED_SUITES" in *'"'"$id"'"'*) continue ;; esac
  out=$(sh "suites/$id") || exit 1
  cases=$(printf '%s\n' "$out" | grep -c '^ok' || true)
  item=$(printf '{"id":"%s","status":"passed","cases":%s}' "$id" "$cases")
  receipt="$receipt${receipt:+,}$item"
done
printf '{"revision":"%s","suites":[%s]}' "$MW_REVISION" "$receipt" > "$MW_SUITE_RESULTS"`

func commitSuites(t *testing.T, p Project, base string, suites map[string]string) string {
	t.Helper()
	ctx := t.Context()
	tree := filepath.Join(t.TempDir(), "change")
	if err := gitops.Checkout(ctx, p.Repo, base, tree); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(filepath.Join(tree, "suites"), 0700); err != nil {
		t.Fatal(err)
	}
	for name, body := range suites {
		if err := os.WriteFile(filepath.Join(tree, "suites", name), []byte(body), 0600); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-ec", "git add suites && git -c user.name=Fixture -c user.email=fixture@localhost commit -qm 'Change suites'")
	cmd.Dir = tree
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%v: %s", err, out)
	}
	head, err := gitops.Submit(ctx, p.Repo, tree, base)
	if err != nil {
		t.Fatal(err)
	}
	return head
}

func suiteIDs(r ledger.Result, reused bool) []string {
	ids := []string{}
	if r.Suites == nil {
		return ids
	}
	if reused {
		for _, s := range r.Suites.Reused {
			ids = append(ids, s.ID)
		}
	} else {
		for _, s := range r.Suites.Executed {
			ids = append(ids, s.ID)
		}
	}
	slices.Sort(ids)
	return ids
}

func TestSuiteReuse(t *testing.T) {
	p, _ := fixture(t)
	p.RehearsalChecks, p.MigrationChecks, p.MigrationSandbox = nil, nil, nil
	p.QAAgent, p.QACapture, p.InteractiveQA, p.InteractivePaths = "", "", "", nil
	p.TestFlows = map[string]TestFlow{"release": {Suites: []string{"unit", "journey"}}}
	p.ReuseSuites = []string{"journey"}
	p.TestRunner, p.Validate = runSuitesStrict, validateSuites
	t.Setenv("MW_RUNNER_IDENTITY", "fixture-runner-1")
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	good := map[string]string{"unit": "echo ok\necho ok\n", "journey": "sleep 0.6\necho ok\n"}
	verify := func(head string) (ledger.Result, error) {
		t.Helper()
		r := ledger.Result{Outcome: "retry"}
		err := p.execute(ctx, ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head}}, &r)
		return r, err
	}
	validate := func(head string, tested ledger.Result, proof *ledger.SuiteRecord, event int64) (ledger.Result, time.Duration) {
		t.Helper()
		a := ledger.Assignment{Work: ledger.Work{Stage: "validation", Head: head, Base: tested.Base, Candidate: tested.Candidate}, SuiteProof: proof, SuiteProofEvent: event}
		r := ledger.Result{Outcome: "retry", Base: a.Base, Head: head, Candidate: a.Candidate}
		start := time.Now()
		if err := p.execute(ctx, a, &r); err != nil {
			t.Fatalf("validation failed: %v\n%s", err, r.Detail)
		}
		return r, time.Since(start)
	}
	none, journeyAndUnit := []string{}, []string{"journey", "unit"}

	head := commitSuites(t, p, base, good)
	tested, err := verify(head)
	if err != nil || tested.Suites == nil || tested.Suites.Stage != "Test Runner" || !slices.Equal(suiteIDs(tested, false), journeyAndUnit) {
		t.Fatalf("Test Runner did not record its suites: %v\n%s", err, tested.Detail)
	}
	if tested.Suites.Executed[0].Runner == "" || tested.Suites.Seconds <= 0 || !strings.Contains(tested.Detail, "Test Runner command") {
		t.Fatalf("Test Runner did not attribute its suites: %+v\n%s", tested.Suites, tested.Detail)
	}

	// Before: without proof the Validator repeats the deterministic suite.
	fresh, before := validate(head, tested, nil, 0)
	if !slices.Equal(suiteIDs(fresh, true), none) || !slices.Equal(suiteIDs(fresh, false), journeyAndUnit) || !strings.Contains(fresh.Detail, "Suite journey runs afresh in validation") {
		t.Fatalf("fresh validation: %+v\n%s", fresh.Suites, fresh.Detail)
	}
	if !strings.Contains(fresh.Detail, "Validator command") {
		t.Fatalf("no Validator command time: %s", fresh.Detail)
	}
	// After: the trusted Test Runner result stands in for that suite only.
	reused, after := validate(head, tested, tested.Suites, 41)
	if !slices.Equal(suiteIDs(reused, true), []string{"journey"}) || !slices.Equal(suiteIDs(reused, false), []string{"unit"}) ||
		reused.Suites.Reused[0].Event != 41 || !strings.Contains(reused.Detail, "Suite journey reused from Test Runner event 41") {
		t.Fatalf("reused validation: %+v\n%s", reused.Suites, reused.Detail)
	}
	t.Logf("validation before reuse %v, after reuse %v", before, after)
	if after >= before {
		t.Fatalf("reuse did not shorten validation: before %v, after %v", before, after)
	}

	// Invalid or mismatched proof runs the suite afresh.
	tamper := func(change func(*ledger.SuiteRecord)) *ledger.SuiteRecord {
		c := *tested.Suites
		c.Executed = slices.Clone(c.Executed)
		change(&c)
		return &c
	}
	for name, proof := range map[string]*ledger.SuiteRecord{
		"digest": tamper(func(c *ledger.SuiteRecord) {
			for i := range c.Executed {
				c.Executed[i].Digest = strings.Repeat("0", 64)
			}
		}),
		"repeated": tamper(func(c *ledger.SuiteRecord) { c.Executed = append(c.Executed, c.Executed...) }),
		"zero cases": tamper(func(c *ledger.SuiteRecord) {
			for i := range c.Executed {
				c.Executed[i].Cases = 0
			}
		}),
		"missing suite":  tamper(func(c *ledger.SuiteRecord) { c.Executed = nil }),
		"builder record": tamper(func(c *ledger.SuiteRecord) { c.Stage = "Builder" }),
		"other base":     tamper(func(c *ledger.SuiteRecord) { c.Base = c.Candidate }),
	} {
		r, _ := validate(head, tested, proof, 41)
		if !slices.Equal(suiteIDs(r, true), none) || !slices.Contains(suiteIDs(r, false), "journey") {
			t.Fatalf("%s proof was accepted: %+v\n%s", name, r.Suites, r.Detail)
		}
	}
	if r, _ := validate(head, tested, tested.Suites, 0); !slices.Equal(suiteIDs(r, true), none) {
		t.Fatalf("proof without its Test Runner event was accepted: %s", r.Detail)
	}
	t.Setenv("MW_RUNNER_IDENTITY", "fixture-runner-2")
	if r, _ := validate(head, tested, tested.Suites, 41); !slices.Equal(suiteIDs(r, true), none) || !strings.Contains(r.Detail, "identity differs") {
		t.Fatalf("proof from another runner was accepted: %s", r.Detail)
	}
	// An unpinned identity on this host never reuses anything.
	t.Setenv("MW_RUNNER_IDENTITY", "")
	if r, _ := validate(head, tested, tested.Suites, 41); !slices.Equal(suiteIDs(r, true), none) || !strings.Contains(r.Detail, "not pinned") {
		t.Fatalf("reuse without a pinned identity was accepted: %s", r.Detail)
	}
	t.Setenv("MW_RUNNER_IDENTITY", "fixture-runner-1")

	// Proof recorded without a pinned identity is never trusted, not even
	// from this same host: an unpinned verification must run afresh later.
	t.Setenv("MW_RUNNER_IDENTITY", "")
	anon, err := verify(head)
	if err != nil || anon.Suites == nil || len(anon.Suites.Executed) == 0 || anon.Suites.Executed[0].Runner != "" {
		t.Fatalf("unpinned verification: %v\n%s", err, anon.Detail)
	}
	t.Setenv("MW_RUNNER_IDENTITY", "fixture-runner-1")
	if r, _ := validate(head, anon, anon.Suites, 42); !slices.Equal(suiteIDs(r, true), none) || !strings.Contains(r.Detail, "identity differs") {
		t.Fatalf("proof without a pinned runner was accepted: %s", r.Detail)
	}

	// A changed revision changes the digest and never takes the old proof.
	changed := commitSuites(t, p, base, map[string]string{"unit": "echo ok\necho ok\necho ok\n", "journey": good["journey"]})
	retested, err := verify(changed)
	if err != nil || retested.Suites == nil {
		t.Fatalf("changed revision: %v\n%s", err, retested.Detail)
	}
	if retested.Candidate == tested.Candidate || retested.Suites.Executed[0].Digest == tested.Suites.Executed[0].Digest {
		t.Fatal("a changed revision kept the suite digest")
	}
	stale, _ := validate(changed, retested, tested.Suites, 41)
	if !slices.Equal(suiteIDs(stale, true), none) || !strings.Contains(stale.Detail, "another candidate or base") {
		t.Fatalf("stale proof was accepted: %+v\n%s", stale.Suites, stale.Detail)
	}

	// A deliberate regression fails the Test Runner and records no proof.
	broken := commitSuites(t, p, base, map[string]string{"unit": good["unit"], "journey": "echo broken\nexit 1\n"})
	failed, err := verify(broken)
	if err == nil || failed.Outcome != "failed" || failed.Suites != nil {
		t.Fatalf("regression: %v %s %+v\n%s", err, failed.Outcome, failed.Suites, failed.Detail)
	}
}

func TestReuseSuitesPolicy(t *testing.T) {
	p, _ := fixture(t)
	path := filepath.Join(t.TempDir(), "project.json")
	p.TestFlows = map[string]TestFlow{"release": {Suites: []string{"unit", "journey"}}}
	load := func(reuse []string) (string, error) {
		t.Helper()
		p.ReuseSuites = reuse
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		_, key, err := Load(path)
		return key, err
	}
	plain, err := load(nil)
	if err != nil {
		t.Fatal(err)
	}
	opted, err := load([]string{"journey"})
	if err != nil || opted == plain {
		t.Fatalf("ReuseSuites was not bound to project policy: %v", err)
	}
	for _, reuse := range [][]string{{"admin"}, {"journey", "journey"}, {"$(touch evaluated)"}} {
		if _, err := load(reuse); err == nil {
			t.Fatalf("accepted %q", reuse)
		}
	}
}

// Reuse trusts the pinned runner and environment identity, not the hostname.
// When candidate, base, commands, suite and digest all match on one host but
// the identity was not pinned when the Test Runner ran, a later validation
// must execute the suite afresh. Here the suite calls an external runtime
// outside the repository; after verification that runtime breaks, so a fresh
// run fails while a trusted proof skips it.
func TestReuseRunnerIdentity(t *testing.T) {
	p, _ := fixture(t)
	p.RehearsalChecks, p.MigrationChecks, p.MigrationSandbox = nil, nil, nil
	p.QAAgent, p.QACapture, p.InteractiveQA, p.InteractivePaths = "", "", "", nil
	p.TestFlows = map[string]TestFlow{"release": {Suites: []string{"unit", "journey"}}}
	p.ReuseSuites = []string{"journey"}
	p.TestRunner, p.Validate = runSuitesStrict, validateSuites
	ctx := t.Context()
	runtime := filepath.Join(t.TempDir(), "mw-runtime")
	if err := os.WriteFile(runtime, []byte("echo ok\n"), 0600); err != nil {
		t.Fatal(err)
	}
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	head := commitSuites(t, p, base, map[string]string{"unit": "echo ok\necho ok\n", "journey": "sh " + runtime + " || exit 1\necho ok\n"})
	verify := func(identity string) ledger.Result {
		t.Setenv("MW_RUNNER_IDENTITY", identity)
		r := ledger.Result{Outcome: "retry"}
		if err := p.execute(ctx, ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head}}, &r); err != nil {
			t.Fatalf("verification as %q failed: %v\n%s", identity, err, r.Detail)
		}
		return r
	}
	validate := func(tested ledger.Result, proof *ledger.SuiteRecord, event int64, identity string) (ledger.Result, time.Duration, error) {
		t.Setenv("MW_RUNNER_IDENTITY", identity)
		a := ledger.Assignment{Work: ledger.Work{Stage: "validation", Head: head, Base: tested.Base, Candidate: tested.Candidate}, SuiteProof: proof, SuiteProofEvent: event}
		r := ledger.Result{Outcome: "retry", Base: a.Base, Head: head, Candidate: a.Candidate}
		start := time.Now()
		err := p.execute(ctx, a, &r)
		return r, time.Since(start), err
	}
	pinned := verify("fixture-runner-1")
	anon := verify("")

	// The external runtime breaks. Candidate, base, commands and suite digest
	// stay exactly the same, on the same host.
	if err := os.WriteFile(runtime, []byte("echo broken\nexit 1\n"), 0600); err != nil {
		t.Fatal(err)
	}

	// Pinned on both sides: the trusted proof stands in, the broken runtime
	// never runs, and skipping it is much faster than executing the suite.
	r, skipped, err := validate(pinned, pinned.Suites, 7, "fixture-runner-1")
	if err != nil || !slices.Equal(suiteIDs(r, true), []string{"journey"}) || !slices.Equal(suiteIDs(r, false), []string{"unit"}) {
		t.Fatalf("trusted proof was not honored: %v\n%s", err, r.Detail)
	}
	// Proof recorded while the identity was unpinned never counts, even from
	// this same host. The validation runs the suite afresh and fails on the
	// broken runtime, which proves the journey really re-executed.
	r, afresh, afreshErr := validate(anon, anon.Suites, 8, "fixture-runner-1")
	if afreshErr == nil || r.Outcome != "failed" || !strings.Contains(r.Detail, "identity differs") || slices.Contains(suiteIDs(r, true), "journey") {
		t.Fatalf("unpinned proof was honored: %v %s\n%s", afreshErr, r.Outcome, r.Detail)
	}
	// Unpinned on both sides must also run afresh, never reuse.
	r, _, err = validate(anon, anon.Suites, 8, "")
	if err == nil || r.Outcome != "failed" || !strings.Contains(r.Detail, "not pinned") || slices.Contains(suiteIDs(r, true), "journey") {
		t.Fatalf("reuse without a pinned identity on both sides: %v %s\n%s", err, r.Outcome, r.Detail)
	}
	t.Logf("validation with trusted proof %v, afresh with unpinned proof %v", skipped, afresh)
}

// The journey suite runs in a real headless Chromium, offline, and the
// validation wall time with reuse is compared against the run before reuse.
func TestBrowserSuiteReuse(t *testing.T) {
	const browser = "/usr/bin/chromium"
	if _, err := os.Stat(browser); err != nil {
		t.Skip("system Chromium not installed at " + browser)
	}
	p, _ := fixture(t)
	p.RehearsalChecks, p.MigrationChecks, p.MigrationSandbox = nil, nil, nil
	p.QAAgent, p.QACapture, p.InteractiveQA, p.InteractivePaths = "", "", "", nil
	p.TestFlows = map[string]TestFlow{"release": {Suites: []string{"unit", "journey"}}}
	p.ReuseSuites = []string{"journey"}
	p.TestRunner, p.Validate = runSuitesStrict, validateSuites
	t.Setenv("MW_RUNNER_IDENTITY", "fixture-runner-1")
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	journey := "for i in 1 2 3; do " + browser + " --headless --no-sandbox --disable-gpu --disable-dev-shm-usage --dump-dom about:blank >/dev/null 2>&1 || exit 1; done\necho ok\n"
	head := commitSuites(t, p, base, map[string]string{"unit": "echo ok\necho ok\n", "journey": journey})
	tested := ledger.Result{Outcome: "retry"}
	if err := p.execute(ctx, ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head}}, &tested); err != nil {
		t.Fatalf("Test Runner failed: %v\n%s", err, tested.Detail)
	}
	if tested.Suites == nil || len(tested.Suites.Executed) != 2 {
		t.Fatalf("Test Runner recorded no suites: %s", tested.Detail)
	}
	validate := func(proof *ledger.SuiteRecord, event int64) (ledger.Result, time.Duration) {
		a := ledger.Assignment{Work: ledger.Work{Stage: "validation", Head: head, Base: tested.Base, Candidate: tested.Candidate}, SuiteProof: proof, SuiteProofEvent: event}
		r := ledger.Result{Outcome: "retry", Base: a.Base, Head: head, Candidate: a.Candidate}
		start := time.Now()
		if err := p.execute(ctx, a, &r); err != nil {
			t.Fatalf("validation failed: %v\n%s", err, r.Detail)
		}
		return r, time.Since(start)
	}
	_, before := validate(nil, 0)
	reused, after := validate(tested.Suites, 9)
	if !slices.Equal(suiteIDs(reused, true), []string{"journey"}) || !slices.Equal(suiteIDs(reused, false), []string{"unit"}) {
		t.Fatalf("browser suite was not reused: %+v\n%s", reused.Suites, reused.Detail)
	}
	t.Logf("browser validation before reuse %v, after reuse %v", before, after)
	if before < 300*time.Millisecond {
		t.Fatalf("the browser journey did not really run: %v", before)
	}
	if after >= before {
		t.Fatalf("reuse did not shorten the browser validation: before %v, after %v", before, after)
	}
}

// Independent suites run concurrently where safe; suites that share state
// run in order. A failing suite stops its shared group and is reported.
// Suites without a state key share nothing and each may run at once.
func TestSuiteConcurrency(t *testing.T) {
	var mu sync.Mutex
	active, maxActive := map[string]int{}, map[string]int{}
	var order []string
	start := time.Now()
	err := RunIndependentSuites(context.Background(), 2, []SuiteIsolation{
		{ID: "alpha", State: "db"}, {ID: "beta", State: "db"}, {ID: "gamma", State: "port-4101"},
	}, func(ctx context.Context, s SuiteIsolation) error {
		mu.Lock()
		active[s.State]++
		if active[s.State] > maxActive[s.State] {
			maxActive[s.State] = active[s.State]
		}
		order = append(order, s.ID)
		mu.Unlock()
		time.Sleep(150 * time.Millisecond)
		mu.Lock()
		active[s.State]--
		mu.Unlock()
		return nil
	})
	elapsed := time.Since(start)
	if err != nil {
		t.Fatal(err)
	}
	if maxActive["db"] != 1 || maxActive["port-4101"] != 1 {
		t.Fatalf("suites sharing state overlapped: %v", maxActive)
	}
	// Suites that share state keep their order, while independent groups may
	// interleave.
	alpha, beta := slices.Index(order, "alpha"), slices.Index(order, "beta")
	if alpha < 0 || beta < alpha {
		t.Fatalf("a shared group changed its order: %v", order)
	}
	// alpha and gamma ran at the same time; serially this takes at least 450ms.
	if elapsed >= 400*time.Millisecond {
		t.Fatalf("independent suites did not run concurrently: %v", elapsed)
	}
	// Empty keys share nothing: three keyless suites with two slots overlap.
	err = RunIndependentSuites(context.Background(), 2, []SuiteIsolation{
		{ID: "solo-1"}, {ID: "solo-2"}, {ID: "solo-3"},
	}, func(ctx context.Context, s SuiteIsolation) error {
		mu.Lock()
		order = append(order, s.ID)
		mu.Unlock()
		time.Sleep(150 * time.Millisecond)
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if elapsed := time.Since(start); elapsed >= 700*time.Millisecond {
		t.Fatalf("keyless suites did not run concurrently: %v", elapsed)
	}
	boom := errors.New("boom")
	calls := 0
	err = RunIndependentSuites(context.Background(), 2, []SuiteIsolation{
		{ID: "first", State: "same"}, {ID: "second", State: "same"}, {ID: "third", State: "other"},
	}, func(ctx context.Context, s SuiteIsolation) error {
		mu.Lock()
		calls++
		mu.Unlock()
		if s.ID == "first" {
			return boom
		}
		time.Sleep(50 * time.Millisecond)
		return nil
	})
	if !errors.Is(err, boom) || calls != 2 {
		t.Fatalf("a failing suite did not stop its group: %v, %d calls", err, calls)
	}
}

// When the gate asks for the nested-worker host with exit 79, the suites
// actually execute in another runner and environment. Their record must
// carry no runner identity, so a validation on a host with the same local
// pinned label can never take them as proof.
func TestReuseNestedRoutingIdentity(t *testing.T) {
	p, _ := fixture(t)
	p.RehearsalChecks, p.MigrationChecks, p.MigrationSandbox = nil, nil, nil
	p.QAAgent, p.QACapture, p.InteractiveQA, p.InteractivePaths = "", "", "", nil
	p.TestFlows = map[string]TestFlow{"release": {Suites: []string{"unit", "journey"}}}
	p.ReuseSuites = []string{"journey"}
	p.TestRunner = "echo routed && exit 79"
	p.Validate = validateSuites
	p.TestRunnerNested = runSuitesStrict
	t.Setenv("MW_RUNNER_IDENTITY", "local-coordinator")
	ctx := t.Context()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	head := commitSuites(t, p, base, map[string]string{"unit": "echo ok\necho ok\n", "journey": "echo ok\n"})
	tested := ledger.Result{Outcome: "retry"}
	if err := p.execute(ctx, ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head}}, &tested); err != nil {
		t.Fatalf("routed verification failed: %v\n%s", err, tested.Detail)
	}
	if tested.Suites == nil || len(tested.Suites.Executed) != 2 || tested.Suites.Executed[0].Runner != "" {
		t.Fatalf("routed suites kept a runner identity: %+v\n%s", tested.Suites, tested.Detail)
	}
	// A validation on this host, which pins a local identity, must run the
	// suite afresh: the routed proof names no environment at all.
	a := ledger.Assignment{Work: ledger.Work{Stage: "validation", Head: head, Base: tested.Base, Candidate: tested.Candidate}, SuiteProof: tested.Suites, SuiteProofEvent: 11}
	r := ledger.Result{Outcome: "retry", Base: a.Base, Head: head, Candidate: a.Candidate}
	if err := p.execute(ctx, a, &r); err != nil {
		t.Fatalf("validation failed: %v\n%s", err, r.Detail)
	}
	if slices.Contains(suiteIDs(r, true), "journey") || !strings.Contains(r.Detail, "identity differs") {
		t.Fatalf("routed proof was reused across environments: %+v\n%s", r.Suites, r.Detail)
	}
}
