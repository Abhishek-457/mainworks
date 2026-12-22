package runner

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func obsFmtInt(id int64) string { return strconv.FormatInt(id, 10) }

// Supervision must release a running review or candidate validation whose
// tested base conclusively lost, without waiting for the verdict. The tests
// below use a disposable Git repository and PostgreSQL with deliberately
// slow stages. See docs/operations.md for how operators tell an interrupted
// stale check from a failure: base movement records a "base-moved" history
// event with no defect, while a genuine failure records "failed" and a
// replacement lease ends in no verdict from the stopped assignment at all.

// obsGit runs one Git command and trims the output.
func obsGit(t *testing.T, args ...string) string {
	t.Helper()
	out, err := exec.Command("git", args...).CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
	return strings.TrimSpace(string(out))
}

// moveMain commits a competing change on the fixture seed and pushes it to
// the integration repository, like another item merging in parallel.
func moveMain(t *testing.T, repo, tag string) string {
	t.Helper()
	seed := filepath.Join(filepath.Dir(repo), "seed")
	obsGit(t, "-C", seed, "-c", "user.email=competing@localhost", "-c", "user.name=Competing", "commit", "--allow-empty", "-qm", "Competing change "+tag)
	obsGit(t, "-C", seed, "push", "-q", repo, "main")
	return obsGit(t, "--git-dir="+repo, "rev-parse", "main")
}

// obsWaitFor polls until path exists.
func obsWaitFor(t *testing.T, path string) {
	t.Helper()
	for range 3000 {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatal("timed out waiting for", path)
}

// gone waits until every recorded process exited. A killed process group
// must leave no orphan descendants behind.
func gone(t *testing.T, pids string) bool {
	t.Helper()
	for range 500 {
		if noneAlive(t, pids) {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return false
}

func noneAlive(t *testing.T, pids string) bool {
	t.Helper()
	b, err := os.ReadFile(pids)
	if err != nil {
		t.Fatal(err)
	}
	for _, f := range strings.Fields(string(b)) {
		pid, err := strconv.Atoi(f)
		if err != nil {
			t.Fatal(err)
		}
		if err := syscall.Kill(pid, 0); err == nil {
			return false
		}
	}
	return true
}

// driveObsoleteStage pushes one item through the named stages.
func driveObsoleteStage(t *testing.T, p Project, s *ledger.Store, id int64, stages ...string) {
	t.Helper()
	for _, stage := range stages {
		if _, err := p.Automatic(t.Context(), s, id); err != nil {
			t.Fatal(stage, err)
		}
		w, err := s.Preview(t.Context(), id)
		if err != nil || w.Stage != stage {
			t.Fatalf("after %s: stage %s, %v", stage, w.Stage, err)
		}
	}
}

// countEvents counts history events for one work item, optionally in one
// stage.
func countEvents(t *testing.T, s *ledger.Store, id int64, action string, stage ...string) int {
	t.Helper()
	state, err := s.State(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, e := range state.Events {
		if e.WorkID != id || e.Action != action {
			continue
		}
		if len(stage) > 0 && !slices.Contains(stage, e.Stage) {
			continue
		}
		n++
	}
	return n
}

func fastLease(t *testing.T) {
	t.Helper()
	d := leaseCheck
	leaseCheck = 100 * time.Millisecond
	t.Cleanup(func() { leaseCheck = d })
}

// A slow review or validation whose main moved to a competing change must be
// stopped promptly: the ledger requeues once for verification on the new
// base without a defect, and the killed process group leaves no orphan.
func TestMovedMainStopsRunningReviewAndValidation(t *testing.T) {
	fastLease(t)
	p, s, dir, ids := batchProject(t, "individual", "solo")
	ctx := t.Context()
	id := ids[0]
	driveObsoleteStage(t, p, s, id, "review")
	started, release, pids := filepath.Join(dir, "started"), filepath.Join(dir, "release"), filepath.Join(dir, "pids")
	p.Review = `echo $$ > '` + pids + `'
(sleep 300) & echo $! >> '` + pids + `'
touch '` + started + `'
while [ ! -f '` + release + `' ]; do sleep 0.05; done`

	slow := make(chan ledger.Result, 1)
	errs := make(chan error, 1)
	go func() {
		r, err := p.Automatic(ctx, s, id)
		slow <- r
		errs <- err
	}()
	obsWaitFor(t, started)
	moved := moveMain(t, p.Repo, "review")
	select {
	case r := <-slow:
		if err := <-errs; err != nil || r.Outcome != "base-moved" {
			t.Fatal(r, err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("obsolete review kept running after main moved")
	}
	if !gone(t, pids) {
		t.Fatal("stopped review left orphan descendants")
	}
	w, err := s.Preview(ctx, id)
	if err != nil || w.Stage != "queued" || w.Candidate != "" || w.Group != "" || w.Failures != 0 || w.Retries != 0 || w.Owner != "" {
		t.Fatal("stale work kept its candidate or counted a defect", w, err)
	}
	if !strings.Contains(w.Reason, "Main moved past the tested base") {
		t.Fatal("missing requeue reason", w.Reason)
	}
	if n := countEvents(t, s, id, "base-moved", "queued"); n != 1 {
		t.Fatal("requeued a conclusive obsolescence more than once", n)
	}
	// The requeued item verifies on the new base with a fast review, and a
	// slow validation is stopped the same way when main moves during that
	// stage.
	p.Review = `test -n "$MW_SUBMISSION"`
	if _, err = p.Automatic(ctx, s, id); err != nil {
		t.Fatal(err)
	}
	if w, err = s.Preview(ctx, id); err != nil || w.Stage != "review" {
		t.Fatal(w, err)
	}
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "passed" {
		t.Fatal(r, err)
	}
	standard := p.Validate
	validateStart, validateRelease, validatePids := filepath.Join(dir, "vstarted"), filepath.Join(dir, "vrelease"), filepath.Join(dir, "vpids")
	p.Validate = `echo $$ > '` + validatePids + `'
(sleep 300) & echo $! >> '` + validatePids + `'
touch '` + validateStart + `'
while [ ! -f '` + validateRelease + `' ]; do sleep 0.05; done
` + standard

	slow, errs = make(chan ledger.Result, 1), make(chan error, 1)
	go func() {
		r, err := p.Automatic(ctx, s, id)
		slow <- r
		errs <- err
	}()
	obsWaitFor(t, validateStart)
	moveMain(t, p.Repo, "validation")
	select {
	case r := <-slow:
		if err := <-errs; err != nil || r.Outcome != "base-moved" {
			t.Fatal(r, err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("obsolete validation kept running after main moved")
	}
	if !gone(t, validatePids) {
		t.Fatal("stopped validation left orphan descendants")
	}
	if w, err = s.Preview(ctx, id); err != nil || w.Stage != "queued" || w.Candidate != "" || w.Failures != 0 || w.Retries != 0 {
		t.Fatal("stale validation kept its candidate or counted a defect", w, err)
	}
	if n := countEvents(t, s, id, "base-moved", "queued"); n != 2 {
		t.Fatal("unexpected base-moved history", n)
	}
	// The item ships once on the final main without any defect recorded.
	p.Review, p.Validate = `test -n "$MW_SUBMISSION"`, standard
	batchDrain(t, p, s)
	tip, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	w, err = s.Preview(ctx, id)
	if err != nil || w.Stage != "live" || w.Candidate != tip || w.Failures != 0 || w.Retries != 0 {
		t.Fatal(w, err)
	}
	if out := obsGit(t, "--git-dir="+p.Repo, "merge-base", "--is-ancestor", moved, tip); out != "" {
		t.Fatal("lost the competing change", out)
	}
}

// A speculative successor whose candidate landed when its predecessor merged
// keeps running and still ships without moving main. While main only
// advances along the expected chain (prefix advances), the follower keeps
// running too; only an unrelated divergence stops it.
func TestPredecessorMergeLetsSuccessorFinish(t *testing.T) {
	fastLease(t)
	p, s, dir, ids := batchProject(t, "adaptive", "first", "second")
	ctx := t.Context()
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	// One shared Test Runner candidate puts every member into review.
	if _, err := p.Automatic(ctx, s, ids[0]); err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != "review" || w.Candidate == "" || w.Group == "" {
			t.Fatal("member lost the shared candidate", w, err)
		}
	}
	started, release := filepath.Join(dir, "pstarted"), filepath.Join(dir, "prelease")
	standard := p.Review
	p.Review = `if [ "$MW_ID" = ` + obsFmtInt(ids[1]) + ` ]; then
  touch '` + started + `'
  while [ ! -f '` + release + `' ]; do sleep 0.05; done
  exit 0
fi
git -C ` + seed + ` fetch -q ` + p.Repo + ` "$MW_REVISION"
git -C ` + seed + ` push -q ` + p.Repo + ` "FETCH_HEAD:main"` + "\n" + standard

	slow := make(chan error, 1)
	go func() {
		_, err := p.Automatic(ctx, s, ids[1])
		slow <- err
	}()
	obsWaitFor(t, started)
	// The predecessor lands: main advances to the shared candidate while the
	// successor's review still runs. The watcher must keep it alive.
	if r, err := p.Automatic(ctx, s, ids[0]); err != nil || r.Outcome != "passed" {
		t.Fatal(r, err)
	}
	tip, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	if w, _ := s.Preview(ctx, ids[1]); w.Candidate != tip {
		t.Fatal("predecessor did not merge the shared candidate", w)
	}
	time.Sleep(300 * time.Millisecond)
	if w, err := s.Preview(ctx, ids[1]); err != nil || w.Stage != "review" {
		t.Fatal("the watcher stopped a successor whose predecessor landed", w, err)
	}
	if err = os.WriteFile(release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err = <-slow; err != nil {
		t.Fatal("the successor review did not finish", err)
	}
	if n := countEvents(t, s, ids[1], "base-moved"); n != 0 {
		t.Fatal("a landed candidate was requeued as obsolete", n)
	}
	// Both members publish through the landed candidate without moving main.
	p.Review = standard
	batchDrain(t, p, s)
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "live" || w.Candidate != tip || w.Failures != 0 || w.Retries != 0 {
			t.Fatal(w, err)
		}
	}
}

// A verdict that wins the race against a moved main stands: a failure keeps
// its defect, a pass publishes through the landed path, and no outcome is
// recorded twice.
func TestVerdictWinsRaceWithMovedMain(t *testing.T) {
	p, s, _, ids := batchProject(t, "individual", "solo")
	ctx := t.Context()
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	id := ids[0]
	compete := func(tag string) string {
		return `git -C ` + seed + ` -c user.email=racing@localhost -c user.name=Racing commit --allow-empty -qm "Racing ` + tag + `"
git -C ` + seed + ` push -q ` + p.Repo + ` main
`
	}
	driveObsoleteStage(t, p, s, id, "review")
	// The review itself merges a competing change and then fails: a genuine
	// defect recorded once, never a base-moved duplicate.
	p.Review = compete("fail") + "exit 1"
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "failed" {
		t.Fatal(r, err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "rework" || w.Failures != 1 {
		t.Fatal(w, err)
	}
	if n, m := countEvents(t, s, id, "failed", "rework"), countEvents(t, s, id, "base-moved"); n != 1 || m != 0 {
		t.Fatal("unexpected race history", n, m)
	}
	// Repair, then a passing review that lands a competing change first: the
	// verdict stands once and the stale candidate is fenced by publication.
	driveObsoleteStage(t, p, s, id, "queued", "review")
	p.Review = compete("pass") + `test -n "$MW_SUBMISSION"`
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "passed" {
		t.Fatal(r, err)
	}
	if n, m := countEvents(t, s, id, "passed", "validation"), countEvents(t, s, id, "base-moved"); n != 1 || m != 0 {
		t.Fatal("the pass was recorded twice", n, m)
	}
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "base-moved" {
		t.Fatal(r, err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "queued" || w.Failures != 1 || w.Retries != 0 {
		t.Fatal("stale candidate kept or a new defect counted", w, err)
	}
	if n := countEvents(t, s, id, "base-moved"); n != 1 {
		t.Fatal("publication fenced more than once", n)
	}
	p.Review = `test -n "$MW_SUBMISSION"`
	batchDrain(t, p, s)
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "live" {
		t.Fatal(w, err)
	}
}

// An unreadable main never cancels a running expensive stage. The stage
// finishes and publication still fences the stale candidate at merge.
func TestUnreadableMainKeepsSlowReviewRunning(t *testing.T) {
	fastLease(t)
	p, s, dir, ids := batchProject(t, "individual", "solo")
	ctx := t.Context()
	id := ids[0]
	driveObsoleteStage(t, p, s, id, "review")
	started, release := filepath.Join(dir, "ustarted"), filepath.Join(dir, "urelease")
	standard := p.Review
	p.Review = `touch '` + started + `'
while [ ! -f '` + release + `' ]; do sleep 0.05; done
` + standard

	p.Remote = filepath.Join(t.TempDir(), "missing.git")
	slow := make(chan error, 1)
	go func() {
		_, err := p.Automatic(ctx, s, id)
		slow <- err
	}()
	obsWaitFor(t, started)
	_ = moveMain(t, p.Repo, "unreadable")
	time.Sleep(300 * time.Millisecond)
	if err := os.WriteFile(release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	if err := <-slow; err != nil {
		t.Fatal("the review did not finish on an unreadable main", err)
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "validation" {
		t.Fatal(w, err)
	}
	if n := countEvents(t, s, id, "base-moved"); n != 0 {
		t.Fatal("an unreadable main requeued the work", n)
	}
	p.Remote = ""
	p.Review = standard
	batchDrain(t, p, s)
	if w, err := s.Preview(ctx, id); err != nil || w.Stage != "live" {
		t.Fatal(w, err)
	}
}

// A replacement lease ends the stopped assignment without any verdict, and
// the replacement runs the stage exactly once. A second principal claims the
// item while the first review still runs, exactly like a competing runner:
// the old process must stop promptly, record nothing, and leave no
// duplicate retry behind.
func TestReplacementLeaseStopsWithoutStrike(t *testing.T) {
	fastLease(t)
	url := pgtest.URL(t)
	p, key := fixture(t)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	s.RequiredProofs = []string{"own-file"}
	dir := t.TempDir()
	evidence := `printf '{"revision":"%s","environment":"%s","passed":{"own-file":"present"}}' "$MW_REVISION" "$MW_ENVIRONMENT" > "$MW_EVIDENCE"`
	p.ReleaseStrategy = "individual"
	p.Builder = `printf '%s' "$MW_TITLE" > "item-$MW_ID"
git add "item-$MW_ID"
git -c user.email=builder@localhost -c user.name=Builder commit -qm "$MW_TITLE"`

	p.TestRunner = "true"
	p.Review = `test -n "$MW_SUBMISSION"`
	p.Validate = "true\n" + evidence
	p.Deploy = `echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"`
	p.Live = `echo "$MW_REVISION" > "$MW_OBSERVED_REVISION"` + "\ntrue\n" + evidence
	w, err := s.Create(ctx, "solo", "Adds its own file", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	id := w.ID
	if _, err = p.Step(ctx, s, id); err != nil {
		t.Fatal(err)
	}
	if _, err = p.Automatic(ctx, s, id); err != nil {
		t.Fatal(err)
	}
	if lw, err := s.Preview(ctx, id); err != nil || lw.Stage != "review" {
		t.Fatal(lw, err)
	}
	count, started, release, pids := filepath.Join(dir, "count"), filepath.Join(dir, "rstarted"), filepath.Join(dir, "rrelease"), filepath.Join(dir, "rpids")
	p.Review = `n=$(cat '` + count + `' 2>/dev/null || echo 0); n=$((n+1)); echo "$n" > '` + count + `'
echo $$ > '` + pids + `'
if [ "$n" = 1 ]; then
  (sleep 300) & echo $! >> '` + pids + `'
  touch '` + started + `'
  while [ ! -f '` + release + `' ]; do sleep 0.05; done
fi
test -n "$MW_SUBMISSION"`

	slow := make(chan error, 1)
	go func() {
		_, err := p.Automatic(ctx, s, id)
		slow <- err
	}()
	obsWaitFor(t, started)
	// A replacement runner claims the item: its lease is allowed to lapse
	// and a new principal takes a fresh assignment. The old process must
	// stop promptly and record no verdict at all.
	pool, err := pgxpool.New(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = pool.Exec(ctx, "UPDATE mw3_work SET expires=clock_timestamp()-interval '1 second' WHERE id=$1", id); err != nil {
		t.Fatal(err)
	}
	// The replacement lease goes to a different principal with its own epoch,
	// like any competing claim from another runner.
	replacement, err := s.Claim(ctx, id, 50*time.Millisecond)
	if err != nil {
		t.Fatal("the replacement runner could not claim the item:", err)
	}
	pool.Close()
	select {
	case err := <-slow:
		if !errors.Is(err, ledger.ErrStale) {
			t.Fatal("the stopped assignment did not report its stale lease", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the replaced review kept running")
	}
	if !gone(t, pids) {
		t.Fatal("the replaced review left orphan descendants")
	}
	if w, err := s.Preview(ctx, id); err != nil || w.Epoch != replacement.Epoch {
		t.Fatal("the replacement lease did not stick", w.Epoch, replacement.Epoch, err)
	}
	for _, check := range []struct{ action, stage string }{{"passed", "validation"}, {"failed", "rework"}, {"base-moved", "queued"}} {
		if n := countEvents(t, s, id, check.action, check.stage); n != 0 {
			t.Fatal("the replaced assignment recorded", check.action)
		}
	}
	if b, err := os.ReadFile(count); err != nil || strings.TrimSpace(string(b)) != "1" {
		t.Fatal("unexpected review attempts", b, err)
	}
	// The replacement runs the stage once and ships. No duplicate retry was
	// queued behind the stopped assignment.
	time.Sleep(100 * time.Millisecond) // let the short replacement lease lapse
	if r, err := p.Automatic(ctx, s, id); err != nil || r.Outcome != "passed" {
		t.Fatal(r, err)
	}
	if b, err := os.ReadFile(count); err != nil || strings.TrimSpace(string(b)) != "2" {
		t.Fatal("the stage ran more than once after replacement", b, err)
	}
	if n := countEvents(t, s, id, "passed", "validation"); n != 1 {
		t.Fatal("duplicate pass after replacement", n)
	}
	batchDrain(t, p, s)
	if lw, err := s.Preview(ctx, id); err != nil || lw.Stage != "live" || lw.Failures != 0 || lw.Retries != 0 {
		t.Fatal(lw, err)
	}
}

// A speculative follower whose expected predecessor is still pending must
// keep its slow review while main advances along the expected chain (a
// prefix advance keeps main an ancestor of the QueueBase). Only an
// unrelated divergence from that chain obsoletes the running review, once,
// without a defect. An accelerated leaseCheck catches a false cancellation
// of the follower while main still precedes the QueueBase.
func TestSpeculativeFollowerSurvivesPrefixAdvance(t *testing.T) {
	fastLease(t)
	ctx := t.Context()
	root := filepath.Join(t.TempDir(), "overlap")
	p, key := laneProject(t, root, 2, "")
	s, err := ledger.Open(ctx, pgtest.URL(t), key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(2)
	ids := laneItems(t, s, 2)
	step := func(id int64, want string) {
		t.Helper()
		r, e := p.Automatic(ctx, s, id)
		if e != nil || r.Outcome != want {
			t.Fatalf("work %d: got %s, %v, want %s: %s", id, r.Outcome, e, want, r.Detail)
		}
	}
	// The predecessor proves its candidate B; the follower then verifies
	// speculatively on B, which is still unlanded, and reaches review. The
	// predecessor branch carries two commits, so its first commit X is a
	// strict ancestor of the proven candidate B and can stand in for a
	// prefix advance of main that is neither B nor the tested base.
	build := p.Builder
	p.Builder = `if [ "$MW_ID" = ` + obsFmtInt(ids[0]) + ` ]; then
  echo one > "a-$MW_ID.txt"
  git add -A
  git -c user.email=b@l -c user.name=B commit -qm "work $MW_ID one"
  echo two > "b-$MW_ID.txt"
fi
` + build

	step(ids[0], "passed") // build with a two-commit chain
	step(ids[0], "passed") // verify proves candidate B
	first, err := s.Preview(ctx, ids[0])
	if err != nil || first.Candidate == "" {
		t.Fatal("missing proven predecessor", err, first.Stage)
	}
	step(ids[1], "passed") // build
	step(ids[1], "passed") // speculative verify on B
	second, err := s.Preview(ctx, ids[1])
	if err != nil || second.QueueBase != first.Candidate {
		t.Fatal("follower lost its speculative binding", err, second.QueueBase)
	}
	// A slow review for the follower only.
	started, release, pids := filepath.Join(root, "ostarted"), filepath.Join(root, "orelease"), filepath.Join(root, "opids")
	standard := p.Review
	p.Review = `if [ "$MW_ID" = ` + obsFmtInt(ids[1]) + ` ]; then
  echo $$ > '` + pids + `'
  (sleep 300) & echo $! >> '` + pids + `'
  touch '` + started + `'
  while [ ! -f '` + release + `' ]; do sleep 0.05; done
fi
` + standard

	slow := make(chan error, 1)
	go func() {
		_, err := p.Automatic(ctx, s, ids[1])
		slow <- err
	}()
	obsWaitFor(t, started)
	// Prefix advance: main moves to the predecessor's first commit X, a
	// strict ancestor of the QueueBase B, while B itself is still unlanded.
	// The predecessor may still be pending, so the follower must keep
	// running even though main already differs from its tested base.
	pre := obsGit(t, "--git-dir="+p.Repo, "rev-parse", first.Head+"^")
	obsGit(t, "--git-dir="+p.Repo, "update-ref", "refs/heads/main", pre)
	time.Sleep(400 * time.Millisecond)
	if w, err := s.Preview(ctx, ids[1]); err != nil || w.Stage != "review" {
		t.Fatal("a prefix advance stopped the speculative follower", w, err)
	}
	if n := countEvents(t, s, ids[1], "base-moved"); n != 0 {
		t.Fatal("a prefix advance requeued the speculative follower", n)
	}
	// Unrelated divergence: a commit outside the expected chain. The review
	// stops once, records no defect and leaves no orphan.
	tree := obsGit(t, "--git-dir="+p.Repo, "rev-parse", "main^{tree}")
	diverged := obsGit(t, "--git-dir="+p.Repo, "-c", "user.email=outside@localhost", "-c", "user.name=Outside", "commit-tree", tree, "-p", "main", "-m", "unrelated push")
	obsGit(t, "--git-dir="+p.Repo, "update-ref", "refs/heads/main", diverged)
	select {
	case err := <-slow:
		if err != nil {
			t.Fatal("the obsolete follower returned an error", err)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("the diverged follower kept running")
	}
	if !gone(t, pids) {
		t.Fatal("the stopped follower left orphan descendants")
	}
	w, err := s.Preview(ctx, ids[1])
	if err != nil || w.Stage != "queued" || w.Failures != 0 || w.Retries != 0 || w.QueueBase != "" {
		t.Fatal("the diverged follower kept its binding or a defect", w, err)
	}
	if n := countEvents(t, s, ids[1], "base-moved", "queued"); n != 1 {
		t.Fatal("requeued the divergence more than once", n)
	}
	// The chain still ships once the unrelated push is undone.
	obsGit(t, "--git-dir="+p.Repo, "update-ref", "refs/heads/main", pre)
	p.Review = standard
	batchDrain(t, p, s)
	for _, id := range ids {
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != "live" || w.Failures != 0 || w.Retries != 0 {
			t.Fatal(w, err)
		}
	}
}
