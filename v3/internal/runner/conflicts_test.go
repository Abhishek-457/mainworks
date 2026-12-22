package runner

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

// builderCommit writes one file named after the title and queues the item.
const builderCommit = `printf '%s\n' "$MW_TITLE" > "$MW_CRITERIA"
git add "$MW_CRITERIA"
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`

// Run with MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run TestEarlyConflictCheck -v
// A disposable repository and ledger: one item validates while two wait.
// A paused project and a main that moves during the inspection record
// nothing, for conflicts and for clean observations alike. Then the genuine
// conflict returns to its Builder with the path, and the unrelated clean
// branch stays queued and still runs every check.
func TestEarlyConflictCheck(t *testing.T) {
	url := pgtest.URL(t)
	p, key := fixture(t)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	preview := func(id int64) ledger.Work {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w
	}
	p.Builder = builderCommit
	p.TestRunner, p.Review, p.Validate = "true", "true", "true"
	create := func(title, file string) int64 {
		t.Helper()
		w, err := s.Create(ctx, title, file, 1, 1)
		must(err)
		if r, err := p.Step(ctx, s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
		return w.ID
	}
	validator := create("validator", "validator.txt")
	conflicting := create("conflicting", "shared.txt")
	clean := create("clean", "clean.txt")
	for range 2 {
		if r, err := p.Step(ctx, s, validator); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
	}
	if w := preview(validator); w.Stage != "validation" {
		t.Fatal("expected a candidate in validation", w)
	}
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	moveMain := func(file string) {
		t.Helper()
		if file != "" {
			must(os.WriteFile(filepath.Join(seed, file), []byte("main version\n"), 0600))
			batchGit(t, "-C", seed, "add", file)
		}
		batchGit(t, "-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "Main moved")
		batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	}
	untouched := func(why string) {
		t.Helper()
		for _, id := range []int64{conflicting, clean} {
			if w := preview(id); w.Stage != "queued" || w.ConflictSeen != "" || w.Failures != 0 || w.Conflicts != 0 || w.Candidate != "" {
				t.Fatal(why, w)
			}
		}
	}

	// A paused project is not inspected.
	must(s.Pause(ctx, true))
	moveMain("shared.txt")
	must(p.ScanConflicts(ctx, s))
	untouched("a paused project was inspected")
	must(s.Pause(ctx, false))

	// Main moves during the inspection: no stale result is recorded, not
	// even the clean observation of the unrelated branch.
	moved := false
	afterConflictCheck = func() {
		if !moved {
			moved = true
			moveMain("")
		}
	}
	t.Cleanup(func() { afterConflictCheck = func() {} })
	must(p.ScanConflicts(ctx, s))
	afterConflictCheck = func() {}
	if !moved {
		t.Fatal("nothing was inspected")
	}
	untouched("a stale check was recorded")

	// Behind the validating candidate, the genuine conflict goes back to its
	// Builder with the exact path. A conflict from a new base is not a failed
	// check: it counts its own event and never consumes failure budget.
	// The unrelated branch is only observed.
	before := preview(validator)
	must(p.ScanConflicts(ctx, s))
	base, err := gitops.Base(ctx, p.Repo)
	must(err)
	w := preview(conflicting)
	if w.Stage != "rework" || w.Failures != 0 || w.Conflicts != 1 || w.RetryAt != nil || w.Candidate != "" ||
		w.ConflictSeen != base+":"+w.Head || !strings.Contains(w.Reason, "\n- shared.txt") ||
		strings.Contains(w.Reason, "clean.txt") || !strings.Contains(w.Reason, base) {
		t.Fatal("conflict not returned to the Builder", w)
	}
	c := preview(clean)
	if c.Stage != "queued" || c.Candidate != "" || c.Failures != 0 || c.Conflicts != 0 || c.ConflictSeen != base+":"+c.Head {
		t.Fatal("clean branch changed", c)
	}
	if after := preview(validator); after.Stage != "validation" || after.Epoch != before.Epoch || after.Candidate != before.Candidate {
		t.Fatal("the validating candidate was disturbed", after)
	}

	// Observations are reused: nothing is inspected again on the same main.
	again, err := s.ConflictCandidates(ctx, base, 8, nil)
	if err != nil || len(again) != 0 {
		t.Fatal("inspected again", again, err)
	}
	must(p.ScanConflicts(ctx, s))
	if c2 := preview(clean); c2.Epoch != c.Epoch || c2.Stage != "queued" {
		t.Fatal("a second pass changed the clean branch", c2)
	}

	// The clean diagnostic approved nothing: the branch still runs its Test Runner.
	if r, err := p.Step(ctx, s, clean); err != nil || r.Outcome != "passed" {
		t.Fatalf("%v %+v", err, r)
	}
	if c = preview(clean); c.Stage != "review" || c.Candidate == "" {
		t.Fatal(c)
	}
}

// Run with MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run TestConflictBudget -v
// A conflict from a moved main is distinct from a failed acceptance check:
// two previous failures stay at two, the conflict counts its own event, and
// the item stays selectable. Three conflict returns alone park an item, the
// park threshold stays reserved for genuine failed checks, and a parked
// conflict is no longer inspected or selected.
func TestConflictBudget(t *testing.T) {
	url := pgtest.URL(t)
	p, key := fixture(t)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	preview := func(id int64) ledger.Work {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w
	}
	p.Builder = builderCommit
	p.TestRunner, p.Review, p.Validate = "true", "true", "true"
	create := func(title, file string) int64 {
		t.Helper()
		w, err := s.Create(ctx, title, file, 1, 1)
		must(err)
		if r, err := p.Step(ctx, s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
		return w.ID
	}
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	moveMain := func(file, content string) {
		t.Helper()
		must(os.WriteFile(filepath.Join(seed, file), []byte(content), 0600))
		batchGit(t, "-C", seed, "add", file)
		batchGit(t, "-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "-qm", "Main moved: "+content)
		batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	}

	// Three conflict returns alone park the item without any failure. Each
	// Builder update re-branches from the current main, so main must move
	// again for the next return, like it would in a busy project.
	repeater := create("repeater", "shared.txt")
	for i := 1; i <= 3; i++ {
		if w := preview(repeater); w.Stage == "rework" {
			// The Builder updates the branch from the current main.
			if r, err := p.Step(ctx, s, repeater); err != nil || r.Outcome != "passed" {
				t.Fatalf("%v %+v", err, r)
			}
		}
		moveMain("shared.txt", fmt.Sprint("main version ", i, "\n"))
		must(p.ScanConflicts(ctx, s))
		if w := preview(repeater); w.Conflicts != i || w.Failures != 0 {
			t.Fatal("wrong conflict accounting", i, w)
		}
	}
	if w := preview(repeater); w.Stage != "rework" || !w.Parked() {
		t.Fatal("three conflicts did not park the item", w)
	}
	if ids, err := s.ConflictCandidates(ctx, mustBase(t, p), 8, nil); err != nil || len(ids) != 0 {
		t.Fatal("a parked conflict was still a candidate", ids, err)
	}
	if id, err := s.Next(ctx); err != nil || id != 0 {
		t.Fatal("a parked conflict was still selected", id, err)
	}

	// Two previous failed checks stay at two after a conflict return. No
	// test ran for the conflict, so it must not consume the failure budget
	// that parks work. The failing Builder parks nothing: two failures leave
	// the item in rework, still one honest retry from the threshold.
	budgetFail := "exit 1"
	p.Builder = budgetFail
	bw, err := s.Create(ctx, "budget", "budget.txt", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	budget := bw.ID
	for i := 1; i <= 2; i++ {
		if _, err := p.Step(ctx, s, budget); err != nil {
			t.Log(err)
		}
		if w := preview(budget); w.Failures != i {
			t.Fatal("expected a recorded failure", i, w)
		}
	}
	p.Builder = builderCommit
	if r, err := p.Step(ctx, s, budget); err != nil || r.Outcome != "passed" {
		t.Fatalf("%v %+v", err, r)
	}
	moveMain("budget.txt", "main version\n")
	must(p.ScanConflicts(ctx, s))
	w := preview(budget)
	if w.Stage != "rework" || w.Failures != 2 || w.Conflicts != 1 || w.RetryAt != nil || w.Parked() {
		t.Fatal("the conflict consumed the failure budget", w)
	}
	base := mustBase(t, p)
	// Still selectable: one conflict does not park a rework item.
	if ids, err := s.ConflictCandidates(ctx, base, 8, nil); err != nil || len(ids) != 0 {
		t.Fatal("inspected twice", ids, err)
	}
}

func mustBase(t *testing.T, p Project) string {
	t.Helper()
	base, err := gitops.Base(t.Context(), p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	return base
}

// Run with MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/runner -run TestConflictScanSkipsUnreadable -v
// Eight queued submissions whose commits are temporarily unreadable must not
// consume the bounded scan: their git errors come back as infrastructure
// errors, never as defects, and the healthy conflict and the clean branch
// behind them are still inspected. Once the commits are readable again a
// later pass inspects the previously unreadable entries.
func TestConflictScanSkipsUnreadable(t *testing.T) {
	url := pgtest.URL(t)
	p, key := fixture(t)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	preview := func(id int64) ledger.Work {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w
	}
	p.Builder = builderCommit
	p.TestRunner, p.Review, p.Validate = "true", "true", "true"
	create := func(title, file string) int64 {
		t.Helper()
		w, err := s.Create(ctx, title, file, 1, 1)
		must(err)
		if r, err := p.Step(ctx, s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
		return w.ID
	}
	blocked := make([]int64, conflictBatch)
	heads := make([]string, conflictBatch)
	for i := range blocked {
		blocked[i] = create("blocked"+string(rune('a'+i)), "blocked"+string(rune('a'+i))+".txt")
		heads[i] = preview(blocked[i]).Head
		if heads[i] == "" {
			t.Fatal("no submission head", blocked[i])
		}
	}
	conflicting := create("conflicting", "shared.txt")
	clean := create("clean", "clean.txt")

	// A competing change to shared.txt lands on main, so the waiting item
	// conflicts while the candidate ahead keeps validating.
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	must(os.WriteFile(filepath.Join(seed, "shared.txt"), []byte("main version\n"), 0600))
	batchGit(t, "-C", seed, "add", "shared.txt")
	batchGit(t, "-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "-qm", "Main moved")
	batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")

	// Hide the eight blocked commits temporarily by moving their loose
	// object files aside, so cat-file cannot read them and everything else
	// still works. They are restored to confirm later recovery.
	hidden := make([]string, conflictBatch)
	for i, head := range heads {
		rel := batchGit(t, "-C", p.Repo, "rev-parse", "--git-path", "objects/"+head[:2]+"/"+head[2:])
		object := filepath.Join(p.Repo, rel)
		if _, err := os.Stat(object); err != nil {
			t.Fatalf("object %s is not loose: %v", head, err)
		}
		hidden[i] = object + ".hidden"
		must(os.Rename(object, hidden[i]))
	}

	// Every pass reports the git errors and moves past them. The conflict and
	// the clean branch behind them are still inspected, and the blocked items
	// are never cached as successes or defects.
	for range 3 {
		err := p.ScanConflicts(ctx, s)
		if err == nil || strings.Contains(err.Error(), "conflict, update") {
			t.Fatal("expected infrastructure errors from the blocked entries", err)
		}
		base, err := gitops.Base(ctx, p.Repo)
		must(err)
		w := preview(conflicting)
		if w.Stage != "rework" || w.Failures != 0 || w.Conflicts != 1 || !strings.Contains(w.Reason, "\n- shared.txt") {
			t.Fatal("the healthy conflict was not returned to its Builder", w)
		}
		if c := preview(clean); c.Stage != "queued" || c.Failures != 0 || c.Conflicts != 0 || c.ConflictSeen != base+":"+c.Head {
			t.Fatal("the clean branch was not inspected", c)
		}
		for i, id := range blocked {
			if w := preview(id); w.Stage != "queued" || w.Failures != 0 || w.Conflicts != 0 || w.ConflictSeen != "" || w.Head != heads[i] {
				t.Fatal("an unreadable entry was cached or damaged", w)
			}
		}
	}

	// Later recovery: with the commits readable again, a pass inspects them.
	for i := range hidden {
		must(os.Rename(hidden[i], hidden[i][:len(hidden[i])-len(".hidden")]))
	}
	must(p.ScanConflicts(ctx, s))
	base, err := gitops.Base(ctx, p.Repo)
	must(err)
	for _, id := range blocked {
		if w := preview(id); w.Stage != "queued" || w.ConflictSeen != base+":"+w.Head || w.Failures != 0 || w.Conflicts != 0 {
			t.Fatal("a recovered entry was not inspected", w)
		}
	}
	if again, err := s.ConflictCandidates(ctx, base, 8, nil); err != nil || len(again) != 0 {
		t.Fatal("inspected again", again, err)
	}
}

// The reason names the main, the submission and the exact paths, bounded at
// fifty named paths with the remainder summarized.
func TestConflictReasonNamesPaths(t *testing.T) {
	reason := ledger.ConflictReason("abc123", "def456", []string{"z path", "a\x00b\nfile"})
	for _, want := range []string{"abc123", "def456", "Nothing was tested or approved", "\n- z path", "\n- ab\\nfile"} {
		if !strings.Contains(reason, want) {
			t.Fatalf("reason missing %q: %s", want, reason)
		}
	}
	var many []string
	for i := range 51 {
		many = append(many, "p"+string(rune('a'+i%26))+string(rune('a'+i/26)))
	}
	reason = ledger.ConflictReason("abc123", "def456", many)
	if !strings.Contains(reason, "\n- and 1 more") {
		t.Fatalf("reason missing the truncation summary: %s", reason)
	}
	if strings.Contains(reason, "\n- "+many[50]) {
		t.Fatal("reason named more paths than the limit", reason)
	}
	if !strings.Contains(reason, "\n- "+many[49]) {
		t.Fatalf("reason missing the last named path: %s", reason)
	}
}
