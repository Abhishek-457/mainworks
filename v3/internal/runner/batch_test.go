package runner

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func TestReleaseStrategySettings(t *testing.T) {
	p, _ := fixture(t)
	path := filepath.Join(t.TempDir(), "project.json")
	load := func(strategy string, size int) (string, error) {
		q := p
		q.ReleaseStrategy, q.MaxBatchSize = strategy, size
		data, _ := json.Marshal(q)
		if err := os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		_, key, err := Load(path)
		return key, err
	}
	unset, err := load("", 0)
	individual, err2 := load("individual", 0)
	adaptive, err3 := load("adaptive", 0)
	sized, err4 := load("adaptive", 2)
	if err = errors.Join(err, err2, err3, err4); err != nil || individual != unset || adaptive == unset || sized == adaptive {
		t.Fatal("unexpected policy keys", err)
	}
	for _, bad := range []struct {
		strategy string
		size     int
	}{{"batch", 0}, {"individual", 2}, {"", 3}, {"adaptive", -1}, {"adaptive", 17}} {
		if _, err := load(bad.strategy, bad.size); err == nil {
			t.Fatal("accepted", bad)
		}
	}
	if (Project{}).batchLimit() != 1 || (Project{ReleaseStrategy: "adaptive"}).batchLimit() != 4 || (Project{ReleaseStrategy: "adaptive", MaxBatchSize: 1}).batchLimit() != 1 {
		t.Fatal("wrong batch limit")
	}
	migrated := Project{ReleaseStrategy: "adaptive", MigrationChecks: map[string]string{"legacy": "true"}}
	rehearsal := Project{ReleaseStrategy: "adaptive", RehearsalChecks: map[string]string{"legacy": "true"}}
	if migrated.batchLimit() != 4 || rehearsal.batchLimit() != 1 {
		t.Fatal("native work in a migrated installation must batch and rehearsal must not")
	}
}

// A project whose commands record every expensive step. Items are built
// first, so several are ready when the Test Runner starts.
func batchProject(t *testing.T, strategy string, titles ...string) (Project, *ledger.Store, string, []int64) {
	t.Helper()
	url := pgtest.URL(t)
	p, key := fixture(t)
	s, err := ledger.Open(t.Context(), url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	s.RequiredProofs = []string{"own-file"}
	dir := t.TempDir()
	evidence := `printf '{"revision":"%s","environment":"%s","passed":{"own-file":"present"}}' "$MW_REVISION" "$MW_ENVIRONMENT" > "$MW_EVIDENCE"`
	p.ReleaseStrategy = strategy
	p.Builder = `printf '%s' "$MW_TITLE" > "item-$MW_ID"
git add "item-$MW_ID"
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`
	p.TestRunner = `echo "$MW_REVISION" >> '` + filepath.Join(dir, "tests") + `'
if grep -q broken item-* 2>/dev/null; then exit 1; fi`
	p.Review = `test -n "$MW_SUBMISSION"`
	p.Validate = `test -f "item-$MW_ID"` + "\n" + evidence
	p.Deploy = `echo "$MW_REVISION" >> '` + filepath.Join(dir, "deploys") + `'
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"`
	p.Live = `test -f "item-$MW_ID"
echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"` + "\n" + evidence
	var ids []int64
	for _, title := range titles {
		w, err := s.Create(t.Context(), title, "Adds its own file", 1, 1)
		if err != nil {
			t.Fatal(err)
		}
		if r, err := p.Step(t.Context(), s, w.ID); err != nil || r.Outcome != "passed" {
			t.Fatalf("%v %+v", err, r)
		}
		ids = append(ids, w.ID)
	}
	return p, s, dir, ids
}

// Dispatch like mw drain with one worker.
func batchDrain(t *testing.T, p Project, s *ledger.Store) {
	t.Helper()
	var skipped []int64
	for range 200 {
		id, err := s.Next(t.Context(), skipped...)
		if err != nil || id == 0 {
			if err != nil {
				t.Fatal(err)
			}
			return
		}
		if _, err = p.Automatic(t.Context(), s, id); err != nil {
			if !errors.Is(err, ledger.ErrBusy) && !errors.Is(err, ledger.ErrStale) {
				t.Fatal(id, err)
			}
			skipped = append(skipped, id)
			continue
		}
		skipped = nil
	}
	t.Fatal("dispatch did not settle")
}

func batchLines(dir, name string) []string {
	data, _ := os.ReadFile(filepath.Join(dir, name))
	return strings.Fields(string(data))
}

func batchGit(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %s %v", args, out, err)
	}
	return strings.TrimSpace(string(out))
}

func TestCombinedRelease(t *testing.T) {
	p, s, dir, ids := batchProject(t, "adaptive", "first", "second", "third")
	batchDrain(t, p, s)
	tests, deploys := batchLines(dir, "tests"), batchLines(dir, "deploys")
	tip, err := gitops.Base(t.Context(), p.Repo)
	if err != nil || len(tests) != 1 || len(deploys) != 1 || tests[0] != tip || deploys[0] != tip {
		t.Fatal("expected one shared test and deployment", tests, deploys, err)
	}
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != "live" || w.Candidate != tip || w.Failures != 0 {
			t.Fatal(w, err)
		}
		if got := batchGit(t, "--git-dir="+p.Repo, "rev-parse", fmt.Sprintf("refs/tags/mw-%d", id)); got != tip {
			t.Fatal("missing release tag", id, got)
		}
	}
}

func TestCombinedFailureIsolatesMembers(t *testing.T) {
	p, s, dir, ids := batchProject(t, "adaptive", "good change", "broken change")
	batchDrain(t, p, s)
	good, err := s.Preview(t.Context(), ids[0])
	if err != nil || good.Stage != "live" || good.Failures != 0 {
		t.Fatal("unrelated item was blamed", good, err)
	}
	bad, err := s.Preview(t.Context(), ids[1])
	if err != nil || bad.Stage == "live" || bad.Failures == 0 {
		t.Fatal(bad, err)
	}
	// The shared run failed. The good item then ran on its own candidate.
	tests := batchLines(dir, "tests")
	if len(tests) < 3 || tests[1] != good.Candidate || len(batchLines(dir, "deploys")) != 1 {
		t.Fatal("did not isolate members", tests)
	}
	if exec.Command("git", "--git-dir="+p.Repo, "cat-file", "-e", fmt.Sprintf("refs/heads/main:item-%d", ids[1])).Run() == nil {
		t.Fatal("failing change reached main")
	}
	state, err := s.State(t.Context())
	isolated := map[int64]bool{}
	for _, e := range state.Events {
		isolated[e.WorkID] = isolated[e.WorkID] || e.Action == "isolate"
	}
	if err != nil || !isolated[ids[0]] || !isolated[ids[1]] {
		t.Fatal("missing isolation history", err)
	}
}

func TestIndividualReleaseIsDefault(t *testing.T) {
	p, s, dir, ids := batchProject(t, "", "first", "second")
	batchDrain(t, p, s)
	if len(batchLines(dir, "tests")) != 2 || len(batchLines(dir, "deploys")) != 2 {
		t.Fatal("individual mode shared a step")
	}
	for _, id := range ids {
		if w, err := s.Preview(t.Context(), id); err != nil || w.Stage != "live" || w.Group != "" {
			t.Fatal(w, err)
		}
	}
}

func TestCombinedCandidateOnMovedBase(t *testing.T) {
	p, s, dir, ids := batchProject(t, "adaptive", "first", "second")
	step := func(id int64, stage string) {
		t.Helper()
		_, err := p.Automatic(t.Context(), s, id)
		if w, e := s.Preview(t.Context(), id); err != nil || e != nil || w.Stage != stage {
			t.Fatal(w, err, e)
		}
	}
	for _, stage := range []string{"review", "validation", "approved"} {
		step(ids[0], stage)
	}
	if _, err := p.Automatic(t.Context(), s, ids[0]); !errors.Is(err, ledger.ErrBusy) {
		t.Fatal("merged before every member passed", err)
	}
	for _, stage := range []string{"validation", "approved"} {
		step(ids[1], stage)
	}
	old := batchLines(dir, "tests")
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	batchGit(t, "-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "Competing change")
	batchGit(t, "-C", seed, "push", "-q", p.Repo, "main")
	competing := batchGit(t, "-C", seed, "rev-parse", "HEAD")
	batchDrain(t, p, s)
	tests, deploys := batchLines(dir, "tests"), batchLines(dir, "deploys")
	tip, err := gitops.Base(t.Context(), p.Repo)
	if err != nil || len(old) != 1 || len(tests) != 2 || tests[1] == old[0] || len(deploys) != 1 || deploys[0] != tip {
		t.Fatal("stale shared candidate", old, tests, deploys, err)
	}
	if exec.Command("git", "--git-dir="+p.Repo, "merge-base", "--is-ancestor", competing, tip).Run() != nil {
		t.Fatal("lost the competing change")
	}
	for _, id := range ids {
		if w, err := s.Preview(t.Context(), id); err != nil || w.Stage != "live" || w.Candidate != tip || w.Isolated || w.Failures != 0 {
			t.Fatal(w, err)
		}
	}
}

func TestHybridBatch(t *testing.T) {
	p, s, dir, ids := batchProject(t, "adaptive", "one", "two")
	s.SetLanes(3)
	s.RepairLive, s.PostMerge = true, true
	p.PostMerge = "echo $MW_REVISION >> " + filepath.Join(dir, "post")
	batchDrain(t, p, s)
	checks, deploys := batchLines(dir, "post"), batchLines(dir, "deploys")
	if len(checks) != 1 || len(deploys) != 1 || checks[0] != deploys[0] {
		t.Fatal(checks, deploys)
	}
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != "live" || w.CheckedRevision != checks[0] {
			t.Fatal(err, w)
		}
	}
}

func TestReviewSizeBeforeBatch(t *testing.T) {
	t.Setenv("MW_BATCH_DIFF_BYTES", "1024")
	p, s, dir, ids := batchProject(t, "adaptive", "small", strings.Repeat("x", 2000), "another small")
	batchDrain(t, p, s)
	if got := len(batchLines(dir, "tests")); got != 2 {
		t.Fatalf("want a pair and a solo check, got %d", got)
	}
	var revisions []string
	for _, id := range ids {
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != "live" {
			t.Fatal(w, err)
		}
		revisions = append(revisions, w.Candidate)
	}
	if revisions[0] != revisions[2] || revisions[0] == revisions[1] {
		t.Fatal("wrong group", revisions)
	}
}
