package runner

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

func itemFile(id int64) string { return fmt.Sprintf("item-%d", id) }

// A conflicting main at candidate creation, before the Test Runner ran, is
// typed trusted evidence from gitops. It returns the submission for Builder
// conflict resolution with its genuine failure count intact, records an
// explicit history event, never parses test output (real failures that
// mention conflicts still count), keeps grouped isolation, and parks only
// after repeated unresolved conflicts. See docs/operations.md.
func TestConflictReturnsToBuilderWithFailureCountIntact(t *testing.T) {
	p, s, dir, ids := batchProject(t, "individual", "solo")
	id := ids[0]
	ctx := t.Context()
	auto := func(stage string) ledger.Result {
		t.Helper()
		r, err := p.Automatic(ctx, s, id)
		if err != nil {
			t.Fatal(err)
		}
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != stage {
			t.Fatal(w, err)
		}
		return r
	}
	moveMain := func(name, content string) {
		t.Helper()
		seed := filepath.Join(filepath.Dir(p.Repo), "seed")
		path := filepath.Join(seed, name)
		if err := os.WriteFile(path, []byte(content), 0600); err != nil {
			t.Fatal(err)
		}
		batchGit(t, "-C", seed, "add", name)
		batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "-qm", "Competing "+name)
		batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	}
	work := func() ledger.Work {
		t.Helper()
		w, err := s.Preview(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		return w
	}

	// Two genuine test failures first. The second one mentions conflict
	// markers in its output, yet it is still a failure: the verdict never
	// comes from parsing Test Runner output.
	p.TestRunner = "echo \"$MW_REVISION\" >> '" + filepath.Join(dir, "tests") + "'\nexit 1"
	if r := auto("rework"); r.Outcome != "failed" {
		t.Fatal(r)
	}
	// The Builder rebuilds, then the second failure's output mentions conflict
	// markers, yet it is still a failure: the verdict never comes from parsing
	// Test Runner output.
	auto("queued")
	p.TestRunner = "echo \"$MW_REVISION\" >> '" + filepath.Join(dir, "tests") + "'\necho 'merge conflict markers while resolving README'\nexit 1"
	if r := auto("rework"); r.Outcome != "failed" {
		t.Fatal(r)
	}
	if w := work(); w.Failures != 2 || w.Conflicts != 0 {
		t.Fatal("genuine failure misclassified", w.Failures, w.Conflicts)
	}

	// The Builder rebuilds on top of current main.
	p.TestRunner = "echo \"$MW_REVISION\" >> '" + filepath.Join(dir, "tests") + "'\ntest -f " + itemFile(id)
	if r := auto("queued"); r.Outcome != "passed" {
		t.Fatal(r)
	}

	// A new main that genuinely conflicts with the queued submission, before
	// any test ran: returned for Builder conflict resolution with the prior
	// failure count intact and an explicit history event.
	moveMain(itemFile(id), "competing edit")
	if r := auto("rework"); r.Outcome != "conflict" {
		t.Fatal(r)
	}
	w := work()
	if w.Failures != 2 || w.Conflicts != 1 || w.Candidate != "" || w.Group != "" {
		t.Fatal("conflict polluted the failure count or kept a candidate", w.Failures, w.Conflicts)
	}
	if !strings.Contains(w.Reason, "Builder conflict resolution") {
		t.Fatal("missing requeue reason", w.Reason)
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	found := false
	for _, e := range st.Events {
		if e.Action == "conflict" && e.WorkID == id {
			found = true
		}
	}
	if !found {
		t.Fatal("no explicit conflict history event")
	}

	// The Builder resolves on the new base; a clean main advancement never
	// counts a defect and every gate reruns on the resolved commit.
	p.Builder = `printf resolved > "item-$MW_ID"
git add "item-$MW_ID"
git -c user.email=builder@localhost -c user.name=Builder commit -qm resolved`
	moveMain("other", "clean competing change")
	if r := auto("queued"); r.Outcome != "passed" {
		t.Fatal(r)
	}
	for _, stage := range []string{"review", "validation", "approved", "merged", "released", "live"} {
		auto(stage)
	}
	if w := work(); w.Stage != "live" || w.Failures != 2 || w.Conflicts != 1 {
		t.Fatal("resolved commit did not rerun every gate", w)
	}
	// Two failing verifies plus the verifying pass on the resolved commit.
	// The conflicting candidate never reached the Test Runner.
	if n := len(batchLines(dir, "tests")); n != 3 {
		t.Fatal("tests", n, batchLines(dir, "tests"), "want 3")
	}
	st, err = s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	// A pass event saves the stage it enabled: verifying -> review,
	// review -> validation, validation -> approved.
	for _, stage := range []string{"review", "validation", "approved"} {
		ok := false
		for _, e := range st.Events {
			if e.WorkID == id && e.Stage == stage && e.Action == "passed" {
				ok = true
			}
		}
		if !ok {
			t.Fatal("gate did not rerun on the resolved commit", stage)
		}
	}
}

// Identical unresolved conflicts must not retry forever. Each conflict is
// recorded separately from genuine failures; the third parks the item for
// inspection and automatic dispatch skips it until a Lead authorizes retry.
func TestRepeatedConflictsParkForInspection(t *testing.T) {
	p, s, _, ids := batchProject(t, "individual", "repeat")
	id := ids[0]
	ctx := t.Context()
	moveMain := func(tag string) {
		t.Helper()
		seed := filepath.Join(filepath.Dir(p.Repo), "seed")
		name := itemFile(id)
		if err := os.WriteFile(filepath.Join(seed, name), []byte("competing "+tag), 0600); err != nil {
			t.Fatal(err)
		}
		batchGit(t, "-C", seed, "add", name)
		batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "-qm", "Competing "+tag)
		batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	}
	for i := 1; i <= 3; i++ {
		moveMain(fmt.Sprint(i))
		r, err := p.Automatic(ctx, s, id)
		if err != nil || r.Outcome != "conflict" {
			t.Fatal(i, r, err)
		}
		if w, _ := s.Preview(ctx, id); w.Conflicts != i || w.Failures != 0 {
			t.Fatal(w)
		}
		if i < 3 {
			// The Builder absorbs the conflicting main while rebuilding.
			if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "passed" {
				t.Fatal(r, err)
			}
		}
	}
	w, _ := s.Preview(ctx, id)
	if !w.Parked() {
		t.Fatal("unresolved conflicts did not park", w)
	}
	if next, err := s.Next(ctx); err != nil || next != 0 {
		t.Fatal("parked conflict still dispatched", next, err)
	}
	if err := s.LeadDecision(ctx, w, true); err != nil {
		t.Fatal(err)
	}
	fresh, _ := s.Preview(ctx, id)
	if fresh.Parked() {
		t.Fatal("lead retry not authorized", fresh)
	}
}

// A conflict outcome keeps the Builder's identity, so the same alias resolves
// its own submission and never reviews it.
func TestConflictKeepsBuilderIdentity(t *testing.T) {
	p, s, _, ids := batchProject(t, "individual", "owned")
	p.Registry = filepath.Join(t.TempDir(), "accounts.json")
	p.BuilderAccounts = []string{"bee"}
	host, _ := os.Hostname()
	available := Account{Host: host, Roles: []string{"worker"}, State: "available", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	data, _ := json.Marshal(map[string]Account{"bee": available})
	if err := os.WriteFile(p.Registry, data, 0600); err != nil {
		t.Fatal(err)
	}
	id := ids[0]
	ctx := t.Context()
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	name := itemFile(id)
	conflict := func(tag string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(seed, name), []byte("competing "+tag), 0600); err != nil {
			t.Fatal(err)
		}
		batchGit(t, "-C", seed, "add", name)
		batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "-qm", "Competing")
		batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	}
	conflict("one")
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "conflict" {
		t.Fatal(r, err)
	}
	// The Builder repairs on the new base, then main conflicts again before
	// the next verification: the same alias must stay attached to the work.
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "passed" {
		t.Fatal(r, err)
	}
	conflict("two")
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "conflict" {
		t.Fatal(r, err)
	}
	w, err := s.Preview(ctx, id)
	if err != nil {
		t.Fatal(err)
	}
	if w.Stage != "rework" || len(w.Builders) != 1 || w.Builders[0] != "bee" {
		t.Fatal("builder identity lost after conflict", w)
	}
}

// A shared candidate whose combination conflicts with a newer main stays
// isolated: the conflicting member is requeued to test alone while the
// compatible sibling keeps the shared candidate and ships, the conflicting
// member's solo run records the typed conflict, and no defect is counted
// anywhere.
func TestConflictIsolatesSharedCandidate(t *testing.T) {
	p, s, _, ids := batchProject(t, "adaptive", "first", "second")
	ctx := t.Context()
	// Competing main touches the first item's file before any candidate is
	// created, so the shared combination conflicts at creation time.
	competeWithBatch(t, p, ids[0])
	// Combine cannot include the conflicting head: that member is isolated
	// and requeued without a defect, while the compatible sibling proceeds
	// with the shared candidate.
	if r, err := p.Automatic(ctx, s, ids[0]); err != nil {
		t.Fatal(r, err)
	}
	w0, err := s.Preview(ctx, ids[0])
	if err != nil || w0.Stage != "queued" || !w0.Isolated || w0.Conflicts != 0 || w0.Failures != 0 {
		t.Fatal("conflicting member not isolated cleanly", w0, err)
	}
	w1, _ := s.Preview(ctx, ids[1])
	if w1.Stage == "queued" || w1.Candidate == "" {
		t.Fatal("sibling lost the shared candidate", w1)
	}
	// The sibling keeps the lane until it ships, then the isolated member
	// verifies alone and records the typed conflict.
	for {
		w1, err = s.Preview(ctx, ids[1])
		if err != nil {
			t.Fatal(err)
		}
		if w1.Stage == "live" {
			break
		}
		if r, err := p.Automatic(ctx, s, ids[1]); err != nil {
			t.Fatal(r, err)
		}
	}
	if w1.Conflicts != 0 || w1.Failures != 0 || w1.Isolated {
		t.Fatal("sibling did not ship cleanly", w1)
	}
	if r, err := p.Automatic(ctx, s, ids[0]); err != nil || r.Outcome != "conflict" {
		t.Fatal(r, err)
	}
	w, _ := s.Preview(ctx, ids[0])
	if w.Stage != "rework" || !w.Isolated || w.Conflicts != 1 || w.Failures != 0 {
		t.Fatal("isolated member lost its state on conflict", w)
	}
}

func competeWithBatch(t *testing.T, p Project, id int64) {
	t.Helper()
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	if err := os.WriteFile(filepath.Join(seed, itemFile(id)), []byte("competing"), 0600); err != nil {
		t.Fatal(err)
	}
	batchGit(t, "-C", seed, "add", itemFile(id))
	batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "-qm", "Competing")
	batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
}

// A conflict must not keep later lanes idle during the remaining tests.
func TestPartialCandidate(t *testing.T) {
	for _, excluded := range []int{0, 1} {
		t.Run(fmt.Sprint(excluded), func(t *testing.T) {
			p, s, dir, ids := batchProject(t, "adaptive", "first", "second", "next")
			p.MaxBatchSize = 2
			s.SetLanes(2)
			s.Prepared = make(chan struct{}, 1)
			competeWithBatch(t, p, ids[excluded])
			release := filepath.Join(dir, "release")
			p.TestRunner += "\nwhile [ ! -f '" + release + "' ]; do sleep 0.05; done"
			ctx := t.Context()
			done := make(chan error, 1)
			go func() { _, err := p.Automatic(ctx, s, ids[0]); done <- err }()
			defer func() {
				if err := os.WriteFile(release, nil, 0600); err != nil {
					t.Error(err)
				}
				if err := <-done; err != nil {
					t.Error(err)
				}
			}()
			select {
			case <-s.Prepared:
			case <-time.After(4 * time.Second):
				t.Fatal("next lane never opened during the shared test")
			}
			out, err := s.Preview(ctx, ids[excluded])
			if err != nil || out.Stage != "queued" || !out.Isolated || out.Candidate != "" || out.Failures != 0 {
				t.Fatal(out, err)
			}
			in, err := s.Preview(ctx, ids[1-excluded])
			if err != nil || in.Stage != "verifying" || in.Candidate == "" {
				t.Fatal(in, err)
			}
			next, err := s.Next(ctx)
			if err != nil || next == 0 {
				t.Fatal("idle lane", next, err)
			}
		})
	}
}
