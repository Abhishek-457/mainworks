package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// Stale candidates must not pay for review or candidate validation once
// trusted main moved past the tested base. The ledger requeues for
// verification on the new base transactionally, base movement is never a
// defect, and an unreadable main never skips. See docs/operations.md.
func TestStaleCandidateSkipsReviewAndValidation(t *testing.T) {
	p, s, dir, ids := batchProject(t, "individual", "first", "second")
	ctx := t.Context()
	reviews, validations := filepath.Join(dir, "reviews"), filepath.Join(dir, "validations")
	p.Review = `echo run >> '` + reviews + `'
test -n "$MW_SUBMISSION"`
	p.Validate = `echo run >> '` + validations + `'
` + p.Validate
	moveMain := func(tag string) string {
		t.Helper()
		seed := filepath.Join(filepath.Dir(p.Repo), "seed")
		batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "--allow-empty", "-qm", "Competing change "+tag)
		batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
		return batchGit(t, "--git-dir="+p.Repo, "rev-parse", "main")
	}
	auto := func(id int64, stage string) ledger.Result {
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
	// Unchanged base: review and validation run as before.
	auto(ids[0], "review")
	auto(ids[0], "validation")
	auto(ids[0], "approved")
	if n, m := len(batchLines(dir, "reviews")), len(batchLines(dir, "validations")); n != 1 || m != 1 {
		t.Fatal("expensive stage counts", n, m)
	}
	moved := moveMain("one")
	// Publication still fences its own stale candidate without a defect.
	if r, err := p.Step(ctx, s, ids[0]); err != nil || r.Outcome != "base-moved" {
		t.Fatal(r, err)
	}
	// Verify the requeued item on the new base, then move main again before
	// its review: the reviewer never runs and the ledger requeues the item.
	auto(ids[0], "review")
	moved = moveMain("two")
	if w, _ := s.Preview(ctx, ids[0]); w.Base == moved {
		t.Fatal("main did not move")
	}
	if r := auto(ids[0], "queued"); r.Outcome != "base-moved" {
		t.Fatal(r)
	}
	w, err := s.Preview(ctx, ids[0])
	if err != nil || w.Stage != "queued" || w.Candidate != "" || w.Group != "" || w.Failures != 0 || w.Retries != 0 || w.Owner != "" {
		t.Fatal("stale work kept its candidate or counted a defect", w, err)
	}
	if !strings.Contains(w.Reason, "Main moved past the tested base") {
		t.Fatal("missing requeue reason", w.Reason)
	}
	if n, m := len(batchLines(dir, "reviews")), len(batchLines(dir, "validations")); n != 1 || m != 1 {
		t.Fatal("an expensive stage ran on a stale base", n, m)
	}
	found := false
	st, _ := s.State(ctx)
	for _, e := range st.Events {
		if e.Action == "base-moved" && e.Stage == "queued" && (e.WorkID == ids[0] || e.WorkID == ids[1]) {
			found = true
		}
	}
	if !found {
		t.Fatal("no base-moved history event on the requeued work")
	}
	// Requeued work verifies and ships on the new base without a defect.
	batchDrain(t, p, s)
	tip, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	if out := batchGit(t, "--git-dir="+p.Repo, "merge-base", "--is-ancestor", moved, tip); out != "" {
		t.Fatal("lost the competing change", out)
	}
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "live" || w.Failures != 0 {
			t.Fatal(w, err)
		}
		if out := batchGit(t, "--git-dir="+p.Repo, "merge-base", "--is-ancestor", w.Candidate, tip); out != "" {
			t.Fatal("released a revision off the final main", w, out)
		}
	}
	if n := len(batchLines(dir, "reviews")); n != 3 {
		t.Fatal("fresh reviews missing", n)
	}
	if out := batchGit(t, "--git-dir="+p.Repo, "merge-base", "--is-ancestor", moved, tip); out != "" {
		t.Fatal("lost the competing change", out)
	}
}

func TestStaleSharedCandidateRequeuesGroup(t *testing.T) {
	p, s, dir, ids := batchProject(t, "adaptive", "first", "second")
	ctx := t.Context()
	reviews := filepath.Join(dir, "reviews")
	p.Review = `echo run >> '` + reviews + `'
test -n "$MW_SUBMISSION"`
	auto := func(id int64, stage string) {
		t.Helper()
		if _, err := p.Automatic(ctx, s, id); err != nil {
			t.Fatal(err)
		}
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != stage {
			t.Fatal(w, err)
		}
	}
	// One shared Test Runner candidate puts every member into review.
	auto(ids[0], "review")
	for _, id := range ids {
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != "review" || w.Candidate == "" || w.Group == "" {
			t.Fatal("member lost the shared candidate", w, err)
		}
	}
	if n := len(batchLines(dir, "reviews")); n != 0 {
		t.Fatal("a reviewer ran before any review step", n)
	}
	moved := func() string {
		t.Helper()
		seed := filepath.Join(filepath.Dir(p.Repo), "seed")
		batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "--allow-empty", "-qm", "Competing change group")
		batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
		return batchGit(t, "--git-dir="+p.Repo, "rev-parse", "main")
	}()
	// The first member's review skips and dissolves the whole group in one
	// transaction. Base movement is never a defect for any member.
	r, err := p.Automatic(ctx, s, ids[0])
	if err != nil || r.Outcome != "base-moved" {
		t.Fatal(r, err)
	}
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "queued" || w.Candidate != "" || w.Group != "" || w.Failures != 0 || w.Owner != "" {
			t.Fatal("group member kept the stale candidate or a defect", w, err)
		}
	}
	if n := len(batchLines(dir, "reviews")); n != 0 {
		t.Fatal("a reviewer ran on the stale shared candidate", n)
	}
	// The group re-forms on the new base and every member ships.
	batchDrain(t, p, s)
	tip, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	if out := batchGit(t, "--git-dir="+p.Repo, "merge-base", "--is-ancestor", moved, tip); out != "" {
		t.Fatal("lost the competing change", out)
	}
	for _, id := range ids {
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != "live" || w.Candidate != tip || w.Failures != 0 || w.Isolated {
			t.Fatal(w, err)
		}
	}
}

// A publish landing between the stale-base check and the verdict still
// avoids a wasted validator: the next stage sees the moved main, skips and
// requeues for verification on the new base.
func TestRacingPublishSkipsValidation(t *testing.T) {
	p, s, dir, ids := batchProject(t, "individual", "solo")
	ctx := t.Context()
	validations := filepath.Join(dir, "validations")
	p.Validate = `echo run >> '` + validations + `'
` + p.Validate
	competing := filepath.Join(filepath.Dir(p.Repo), "seed")
	id := ids[0]
	if _, err := p.Automatic(ctx, s, id); err != nil {
		t.Fatal(err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "review" {
		t.Fatal(w, err)
	}
	// The review sees an unchanged base and runs. Its script publishes a
	// competing change mid-flight, like another item merging in parallel.
	standard := p.Review
	p.Review = `git -C ` + competing + ` -c user.email=racing@localhost -c user.name=Racing commit --allow-empty -qm "Racing publish"
git -C ` + competing + ` push -q ` + p.Repo + ` main
` + standard
	r, err := p.Automatic(ctx, s, id)
	if err != nil || r.Outcome != "passed" {
		t.Fatal(r, err)
	}
	p.Review = standard
	// The next claim sees the moved main, skips the validator and requeues.
	if r := func() ledger.Result {
		r, err := p.Automatic(ctx, s, id)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}(); r.Outcome != "base-moved" {
		t.Fatal(r)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "queued" || w.Candidate != "" || w.Failures != 0 {
		t.Fatal("validation ran on a moved base", w, err)
	}
	if n := len(batchLines(dir, "validations")); n != 0 {
		t.Fatal("validator ran on a stale base", n)
	}
	batchDrain(t, p, s)
	tip, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "live" || w.Candidate != tip || w.Failures != 0 {
		t.Fatal(w, err)
	}
}

// An unreadable main never skips. The expensive stage proceeds and the
// publication compare-and-swap still fences the stale candidate at merge.
func TestUnknownMainNeverSkipsReview(t *testing.T) {
	p, s, dir, ids := batchProject(t, "individual", "solo")
	ctx := t.Context()
	reviews := filepath.Join(dir, "reviews")
	p.Review = `echo run >> '` + reviews + `'
test -n "$MW_SUBMISSION"`
	id := ids[0]
	if _, err := p.Automatic(ctx, s, id); err != nil {
		t.Fatal(err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "review" {
		t.Fatal(w, err)
	}
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "--allow-empty", "-qm", "Competing change")
	batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	// Main moved but the runner cannot learn it: the review still runs.
	p.Remote = filepath.Join(t.TempDir(), "missing.git")
	r, err := p.Automatic(ctx, s, id)
	if err != nil || r.Outcome != "passed" {
		t.Fatal(r, err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "validation" {
		t.Fatal(w, err)
	}
	if n := len(batchLines(dir, "reviews")); n != 1 {
		t.Fatal("review did not run with unknown main", n)
	}
}

// An account-backed reviewer reservation must not swallow the base-moved
// outcome. The deferred guard turns an unlaunched error into "waiting" for
// every other failure, but a requeue is not a reservation failure: the item
// must leave review with the stale candidate cleared.
func TestAccountBackedReviewSkipsStaleBase(t *testing.T) {
	p, s, dir, ids := batchProject(t, "individual", "solo")
	ctx := t.Context()
	reviews := filepath.Join(dir, "reviews")
	p.Review = `echo run >> '` + reviews + `'
test -n "$MW_SUBMISSION"`
	p.Registry = filepath.Join(t.TempDir(), "accounts.json")
	host, _ := os.Hostname()
	future := time.Now().Add(time.Hour)
	data, err := json.Marshal(map[string]Account{
		"b1": {Host: host, Roles: []string{"worker"}, State: "available", Slots: 1, ValidUntil: future},
		"b2": {Host: host, Roles: []string{"worker"}, State: "available", Slots: 1, ValidUntil: future},
		"r1": {Host: host, Roles: []string{"reviewer"}, State: "available", Slots: 1, ValidUntil: future},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err = os.WriteFile(p.Registry, data, 0600); err != nil {
		t.Fatal(err)
	}
	p.BuilderAccounts = []string{"b1", "b2"}
	p.ReviewAccounts = []string{"r1"}
	id := ids[0]
	if _, err := p.Automatic(ctx, s, id); err != nil {
		t.Fatal(err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "review" || w.Candidate == "" {
		t.Fatal(w, err)
	}
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	batchGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "--allow-empty", "-qm", "Competing change account")
	batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	r, err := p.Automatic(ctx, s, id)
	if err != nil || r.Outcome != "base-moved" {
		t.Fatal("account-backed review did not requeue the stale candidate", r, err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "queued" || w.Candidate != "" || w.Failures != 0 || w.Retries != 0 || w.Owner != "" || w.Waiting != "" {
		t.Fatal("stale work kept its candidate or a waiting state", w, err)
	}
	if n := len(batchLines(dir, "reviews")); n != 0 {
		t.Fatal("the reserved reviewer ran on a stale base", n)
	}
}
