package runner

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

// GY-6042: when the gate reports that the trusted base policy names a check
// or actually selected suite in its resolved plan (exit 79, before any check
// runs), the whole gate is routed to the operator-provisioned nested-worker
// test host on the exact candidate; ordinary checks keep the default
// TestRunner and its default isolation; with no capable host the check
// waits with a concrete environment reason without consuming a Builder
// retry; and a real assertion failure on the capable host still fails the
// check. The tests use a real Git repository and a disposable PostgreSQL
// database. The scripts stand in for the trusted gate and wrappers on the
// Coordinator side; their request contract (exit 79 with a reason on
// stderr, no check run before it, and the wrapper's own MW_GATE_NESTED
// answer) is pinned by the cmd/mw-gate tests and the wrapper pass-through.
func nestedDispatchProject(t *testing.T, dir string) Project {
	t.Helper()
	p, _ := fixture(t)
	marker := filepath.Join(dir, "nested")
	p.Builder = `mkdir -p tests
printf 'ordinary build of item-$MW_ID\n' > "item-$MW_ID"
[ ! -f ` + marker + ` ] || printf 'the trusted base names this suite\n' > tests/nested.test.ts
git add -A
git -c user.email=builder@localhost -c user.name=Builder commit -qm "item-$MW_ID"`
	// The default gate: when the candidate carries a suite the trusted base
	// names, it asks for the dedicated host with exit 79 before anything
	// runs; anything else keeps the default isolation.
	p.TestRunner = `echo "$MW_REVISION" >> '` + filepath.Join(dir, "default-host") + `'
if [ -f tests/nested.test.ts ]; then
  echo "tests/nested.test.ts starts nested workers (named by the trusted base policy)" >&2
  exit 79
fi`
	// The operator-provisioned capable host: the whole gate runs there on
	// the exact candidate. Provisioned as a canonical absolute command
	// outside the repository, exactly like the operator's wrapper.
	wrapper := filepath.Join(dir, "mw-gate-nested")
	if err := os.WriteFile(wrapper, []byte(`#!/bin/sh
echo "$MW_REVISION" >> '`+filepath.Join(dir, "nested-host")+`'
test -f '`+filepath.Join(dir, "fail")+`' && exit 1
test -f tests/nested.test.ts || exit 1
`), 0700); err != nil {
		t.Fatal(err)
	}
	p.TestRunnerNested = wrapper
	p.Review = "test -n \"$MW_SUBMISSION\""
	p.Validate = "test -f \"item-$MW_ID\""
	p.Deploy = `echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"`
	p.Live = `test -f "item-$MW_ID"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"`
	return p
}

func nestedDispatchStore(t *testing.T, p Project) *ledger.Store {
	t.Helper()
	s, err := ledger.Open(t.Context(), pgtest.URL(t), nestedDispatchKey(t, p))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	return s
}

func nestedDispatchKey(t *testing.T, p Project) string {
	t.Helper()
	data, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "project.json")
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	_, key, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

// createNestedItem builds one item; the nested item's Builder leaves a
// fixture for a suite the trusted base names in the candidate.
func createNestedItem(t *testing.T, p Project, s *ledger.Store, dir string, nested bool) int64 {
	t.Helper()
	w, err := s.Create(t.Context(), "an item", "Adds its own file", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	marker := filepath.Join(dir, "nested")
	if nested {
		if err := os.WriteFile(marker, []byte("fixture"), 0600); err != nil {
			t.Fatal(err)
		}
	}
	_, err = p.Step(t.Context(), s, w.ID)
	if nested {
		os.Remove(marker)
	}
	if err != nil {
		t.Fatal(err)
	}
	return w.ID
}

// driveNested advances one item like mw drain, tolerating the recorded
// verdicts a worker records before returning the exec error (the ledger
// settled them).
func driveNested(t *testing.T, p Project, s *ledger.Store, id int64) {
	t.Helper()
	for range 40 {
		w, err := s.Preview(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		if w.Stage == "live" {
			return
		}
		if w.RetryAt != nil && w.RetryAt.After(time.Now()) {
			t.Fatalf("stuck waiting: %+v", w)
		}
		if _, err = p.Automatic(t.Context(), s, id); err != nil &&
			!errors.Is(err, ledger.ErrBusy) && !errors.Is(err, ledger.ErrStale) &&
			!strings.Contains(err.Error(), "exit status") {
			t.Fatal(id, err)
		}
	}
	t.Fatal("the item never reached live")
}

func nestedHostRuns(t *testing.T, path string) []string {
	t.Helper()
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		t.Fatal(err)
	}
	return strings.Fields(string(data))
}

func TestNestedDispatchPolicyKey(t *testing.T) {
	// An upgraded project: provisioning the nested host never changes the
	// policy key, and an invalid wrapper path is refused.
	legacy := `{"Repo":"/mirror","Builder":"b","Verifier":"t","Review":"r","Validate":"v","Deploy":"d","Live":"l","Seconds":10}`
	path := filepath.Join(t.TempDir(), "project.json")
	writeKey := func(config string) string {
		t.Helper()
		if err := os.WriteFile(path, []byte(config), 0600); err != nil {
			t.Fatal(err)
		}
		_, key, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		return key
	}
	sum := fmt.Sprintf("%x", sha256.Sum256([]byte(legacy)))
	if key := writeKey(legacy); key != sum {
		t.Fatal("legacy policy key changed")
	}
	p := Project{Repo: "/mirror", Builder: "b", TestRunner: "t", Review: "r", Validate: "v", Deploy: "d", Live: "l", Seconds: 10}
	data, _ := json.Marshal(p)
	if key := writeKey(string(data)); key != sum {
		t.Fatal("TestRunnerNested must not change the policy key")
	}
	p.TestRunnerNested = "/srv/mw/scripts/mw-gate-nested /srv/mw/bin/mw-gate"
	data, _ = json.Marshal(p)
	writeKey(string(data))
	for _, bad := range []string{"scripts/mw-gate-nested", "/srv/mw/./wrapper", "/mirror/wrapper"} {
		p.TestRunnerNested = bad
		data, _ = json.Marshal(p)
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		if _, _, err := Load(path); err == nil {
			t.Fatalf("accepted TestRunnerNested %q", bad)
		}
	}
}

func TestNestedDispatchPlacement(t *testing.T) {
	dir := t.TempDir()
	p := nestedDispatchProject(t, dir)
	s := nestedDispatchStore(t, p)

	t.Run("ordinary checks keep the default host", func(t *testing.T) {
		id := createNestedItem(t, p, s, dir, false)
		driveNested(t, p, s, id)
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != "live" || w.Failures != 0 {
			t.Fatal(w, err)
		}
		if runs := nestedHostRuns(t, filepath.Join(dir, "default-host")); len(runs) != 1 {
			t.Fatalf("expected the default gate once, got %v", runs)
		}
		if _, e := os.Stat(filepath.Join(dir, "nested-host")); !os.IsNotExist(e) {
			t.Fatal("the capable host must stay idle for ordinary checks")
		}
	})

	t.Run("the nested fixture runs whole on the capable host at the exact candidate", func(t *testing.T) {
		id := createNestedItem(t, p, s, dir, true)
		driveNested(t, p, s, id)
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != "live" || w.Failures != 0 {
			t.Fatal(w, err)
		}
		// The default gate asked (one attempt line) and the capable host ran
		// the whole gate exactly once at the same candidate.
		if runs := nestedHostRuns(t, filepath.Join(dir, "default-host")); len(runs) != 2 || runs[1] != w.Candidate {
			t.Fatalf("expected the default attempt then the capable host at %s, got default %v, nested %v", w.Candidate, runs, nestedHostRuns(t, filepath.Join(dir, "nested-host")))
		}
		runs := nestedHostRuns(t, filepath.Join(dir, "nested-host"))
		if len(runs) != 1 || runs[0] != w.Candidate {
			t.Fatalf("expected one whole gate run on the capable host at the exact candidate %s, got %v", w.Candidate, runs)
		}
	})
}

func TestNestedDispatchMixedBatch(t *testing.T) {
	dir := t.TempDir()
	p := nestedDispatchProject(t, dir)
	p.ReleaseStrategy = "adaptive"
	s := nestedDispatchStore(t, p)
	ids := []int64{
		createNestedItem(t, p, s, dir, false),
		createNestedItem(t, p, s, dir, true),
	}
	// Group members take their later stages beside each other; keep driving
	// both until both are live.
	for range 40 {
		w0, err := s.Preview(t.Context(), ids[0])
		if err != nil {
			t.Fatal(err)
		}
		w1, err := s.Preview(t.Context(), ids[1])
		if err != nil {
			t.Fatal(err)
		}
		if w0.Stage == "live" && w1.Stage == "live" {
			break
		}
		for _, id := range ids {
			if _, err := p.Automatic(t.Context(), s, id); err != nil &&
				!errors.Is(err, ledger.ErrBusy) && !errors.Is(err, ledger.ErrStale) &&
				!strings.Contains(err.Error(), "exit status") {
				t.Fatal(id, err)
			}
		}
	}
	// The combined candidate carries the nested fixture, so the whole shared
	// gate ran once on the capable host and no member was isolated.
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != "live" || w.Failures != 0 {
			t.Fatal(w, err)
		}
	}
	runs := nestedHostRuns(t, filepath.Join(dir, "nested-host"))
	if len(runs) != 1 || runs[0] != nestedLiveCandidate(t, s, ids[0]) || runs[0] != nestedLiveCandidate(t, s, ids[1]) {
		t.Fatalf("expected one shared run of the combined candidate on the capable host, got %v", runs)
	}
	// The default gate asked once for the combined candidate, then the whole
	// shared gate ran on the capable host.
	if asked := nestedHostRuns(t, filepath.Join(dir, "default-host")); len(asked) != 1 || asked[0] != runs[0] {
		t.Fatalf("expected one default attempt at the combined candidate, got %v", asked)
	}
}

func nestedLiveCandidate(t *testing.T, s *ledger.Store, id int64) string {
	t.Helper()
	w, err := s.Preview(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return w.Candidate
}

func TestNestedDispatchWaitsWithoutRetry(t *testing.T) {
	dir := t.TempDir()
	p := nestedDispatchProject(t, dir)
	p.TestRunnerNested = "" // no capable host is provisioned
	s := nestedDispatchStore(t, p)
	id := createNestedItem(t, p, s, dir, true)
	for range 40 {
		w, err := s.Preview(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		if w.RetryAt != nil && w.RetryAt.After(time.Now()) {
			break
		}
		if _, err = p.Automatic(t.Context(), s, id); err != nil &&
			!errors.Is(err, ledger.ErrBusy) && !errors.Is(err, ledger.ErrStale) &&
			!strings.Contains(err.Error(), "exit status") {
			t.Fatal(id, err)
		}
	}
	w, err := s.Preview(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	if w.Stage != "queued" || w.Retries != 0 || w.Failures != 0 || w.RetryAt == nil || !w.RetryAt.After(time.Now()) {
		t.Fatalf("expected a wait that consumes no retry, got %+v", w)
	}
	if !strings.Contains(w.Reason, "tests/nested.test.ts") || !strings.Contains(w.Reason, "nested") || !strings.Contains(w.Reason, "TestRunnerNested") {
		t.Fatalf("the wait must name the suite and the concrete environment reason: %q", w.Reason)
	}
	if _, e := os.Stat(filepath.Join(dir, "nested-host")); !os.IsNotExist(e) {
		t.Fatal("an incapable host never took the gate")
	}
}

func TestNestedDispatchRealFailure(t *testing.T) {
	dir := t.TempDir()
	p := nestedDispatchProject(t, dir)
	s := nestedDispatchStore(t, p)
	id := createNestedItem(t, p, s, dir, true)
	if err := os.WriteFile(filepath.Join(dir, "fail"), []byte("fail"), 0600); err != nil {
		t.Fatal(err)
	}
	// One verify: the whole gate runs on the capable host and the real
	// assertion failure fails the check as a Builder defect.
	for {
		w, err := s.Preview(t.Context(), id)
		if err != nil {
			t.Fatal(err)
		}
		if w.Stage != "queued" {
			break
		}
		if _, err = p.Automatic(t.Context(), s, id); err != nil &&
			!errors.Is(err, ledger.ErrBusy) && !errors.Is(err, ledger.ErrStale) &&
			!strings.Contains(err.Error(), "exit status") {
			t.Fatal(id, err)
		}
	}
	w, err := s.Preview(t.Context(), id)
	if err != nil || w.Stage != "rework" || w.Failures != 1 || w.Retries != 0 {
		t.Fatalf("a real assertion failure on the capable host must fail the check once: %+v %v", w, err)
	}
	if runs := nestedHostRuns(t, filepath.Join(dir, "nested-host")); len(runs) != 1 {
		t.Fatalf("expected exactly one capable-host run, got %v", runs)
	}
	if asked := nestedHostRuns(t, filepath.Join(dir, "default-host")); len(asked) != 1 || asked[0] != nestedHostRuns(t, filepath.Join(dir, "nested-host"))[0] {
		t.Fatalf("expected one default attempt at the exact candidate, got %v", asked)
	}
}

// The migration/rehearsal source-check loop takes the same routing at its
// Test Runner entry: the capable host runs outside the sandbox verdict
// mapping, so the loop maps its exits itself — a real assertion failure
// (exit 1) still fails the check exactly as it would anywhere else, a slot
// request (exit 76) still holds, and with no capable host the check waits
// on the slot path without charging a retry.
func TestNestedDispatchRehearsalLoop(t *testing.T) {
	requireSandbox(t)
	newRehearsal := func(t *testing.T) Project {
		t.Helper()
		p, _ := fixture(t)
		root := t.TempDir()
		p.Registry = filepath.Join(root, "accounts")
		p.ScenarioProducer = filepath.Join(root, "protected")
		p.BuilderAccounts = []string{"b"}
		p.ReviewAccounts = []string{"r"}
		p.RehearsalChecks = map[string]string{"required": "true"}
		mirror := filepath.Join(root, "isolated.git")
		if err := NewMirror(p.Repo, mirror); err != nil {
			t.Fatal(err)
		}
		p.Repo = mirror
		return p
	}
	head := func(t *testing.T, p Project) string {
		t.Helper()
		h, err := p.Base(t.Context())
		if err != nil {
			t.Fatal(err)
		}
		return h
	}

	t.Run("no capable host waits on the slot path", func(t *testing.T) {
		p := newRehearsal(t)
		p.TestRunner = `echo "tests/nested.test.ts starts nested workers" >&2
exit 79`
		p.TestRunnerNested = ""
		r := ledger.Result{}
		err := p.execute(t.Context(), ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head(t, p)}}, &r)
		if err == nil || r.Outcome != "slot" {
			t.Fatalf("expected a slot hold, got outcome %q err %v", r.Outcome, err)
		}
		if !strings.Contains(r.Detail, "TestRunnerNested") || !strings.Contains(r.Detail, "tests/nested.test.ts") {
			t.Fatalf("the hold must name the suite and the setup: %q", r.Detail)
		}
	})

	t.Run("a routed host asking again is an infrastructure fault, not a wait", func(t *testing.T) {
		p := newRehearsal(t)
		p.TestRunner = "exit 79"
		p.TestRunnerNested = "exit 79"
		r := ledger.Result{}
		err := p.execute(t.Context(), ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head(t, p)}}, &r)
		if err == nil || r.Outcome == "slot" || r.Outcome == "failed" {
			t.Fatalf("expected an infrastructure fault, got outcome %q err %v", r.Outcome, err)
		}
	})

	t.Run("a real assertion failure on the capable host fails the check", func(t *testing.T) {
		p := newRehearsal(t)
		p.TestRunner = "exit 79"
		p.TestRunnerNested = "echo gate ran >&2\nexit 1"
		r := ledger.Result{}
		err := p.execute(t.Context(), ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head(t, p)}}, &r)
		var exit *exec.ExitError
		if err == nil || !errors.As(err, &exit) || r.Outcome != "failed" {
			t.Fatalf("a real defect must stay a defect, got outcome %q err %v", r.Outcome, err)
		}
		if !strings.Contains(r.Detail, "gate ran") {
			t.Fatalf("the capable host output is missing: %q", r.Detail)
		}
	})
}
