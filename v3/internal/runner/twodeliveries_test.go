package runner

// Benchmark for two independent deliveries through one shared V3 runner.
// It runs fully offline: a disposable bare Git repository, a real disposable
// PostgreSQL cluster from pgtest, two automatic dispatch workers, and
// deterministic fake test, review and deployment commands. The fixture is
// reusable for #6012. See docs/benchmark-two-deliveries.md.

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

const (
	testSleep   = "0.6" // candidate test, seconds
	reviewSleep = "0.25"
	deploySleep = "0.2"
	mergeSleep  = "0.05"
)

type deliveryEvent struct {
	slot      int
	id        int64
	stage     string
	outcome   string
	base      string
	candidate string
	at        time.Time
}

type testStart struct {
	id       int64
	base     string
	revision string
	start    time.Time
	end      time.Time
}

type publishRecord struct {
	revision string
	start    time.Time
	end      time.Time
}

type windowRecord struct {
	id    int64
	start time.Time
	end   time.Time
}

// twoDeliveryFixture builds a disposable pilot project with deterministic
// fake roles. Builder histories are distinct: every work commits its own
// file under its own author. The returned root holds the test, merge,
// publication and live observation logs, so the audit reads what actually
// ran instead of trusting the ledger alone.
func twoDeliveryFixture(tb testing.TB, lanes int) (Project, string, string) {
	tb.Helper()
	root := filepath.Join(tb.TempDir(), "pilot")
	if err := os.MkdirAll(root, 0700); err != nil {
		tb.Fatal(err)
	}
	repo := filepath.Join(root, "origin.git")
	seed := filepath.Join(root, "seed")
	if err := os.MkdirAll(seed, 0700); err != nil {
		tb.Fatal(err)
	}
	git := func(dir string, args ...string) {
		tb.Helper()
		cmd := exec.Command("git", append([]string{"-C", dir}, args...)...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null")
		if out, err := cmd.CombinedOutput(); err != nil {
			tb.Fatalf("git %s: %v\n%s", strings.Join(args, " "), err, out)
		}
	}
	git(seed, "init", "-q", "-b", "main")
	if err := os.WriteFile(filepath.Join(seed, "README"), []byte("Two delivery benchmark\n"), 0600); err != nil {
		tb.Fatal(err)
	}
	git(seed, "add", "README")
	git(seed, "-c", "user.email=seed@localhost", "-c", "user.name=Seed", "commit", "-qm", "Seed")
	git(seed, "clone", "-q", "--bare", "--no-local", ".", repo)

	testLog := filepath.Join(root, "test-starts.log")
	publishLog := filepath.Join(root, "publish.log")
	liveLog := filepath.Join(root, "live.log")
	mergeLog := filepath.Join(root, "merge-windows.log")
	live := filepath.Join(root, "live")
	quote := func(path string) string { return "'" + path + "'" }

	builder := func() string {
		return `test -z "$MW_DATABASE_URL"
sleep 0.25
echo "$MW_ID" > feature-$MW_ID.txt
git add -A
git -c user.email=builder$MW_ID@localhost -c user.name="Builder $MW_ID" commit -qm "$MW_TITLE: add feature $MW_ID"
echo "$MW_ID second" >> feature-$MW_ID.txt
git -c user.email=builder$MW_ID@localhost -c user.name="Builder $MW_ID" commit -aqm "$MW_TITLE: follow-up on the same history"`
	}

	p := Project{
		Repo:      repo,
		Seconds:   60,
		TestLanes: lanes,
		Builder:   builder(),
		// The test start timestamp is taken before the sleep, so the recorded
		// window measures the actual test, not just its tail.
		TestRunner: `s=$(date +%s%N)
sleep ` + testSleep + `
test -f feature-$MW_ID.txt || exit 1
printf '%s %s %s %s %s\n' "$MW_ID" "$MW_BASE" "$MW_REVISION" "$s" "$(date +%s%N)" >> ` + quote(testLog),
		Review: `sleep ` + reviewSleep + `
changed=$(git diff --name-only "$MW_BASE" HEAD)
test "$changed" = "feature-$MW_ID.txt" || { echo "unexpected scope: $changed"; exit 1; }`,
		Validate: `test -f feature-$MW_ID.txt`,
		Deploy: `s=$(date +%s%N)
sleep ` + deploySleep + `
d=` + quote(live) + `
mkdir -p "$d/$MW_REVISION"
cp feature-$MW_ID.txt "$d/$MW_REVISION/feature-$MW_ID.txt"
git rev-parse HEAD > "$d/$MW_REVISION/.revision"
ln -sfn "$MW_REVISION" "$d/current.next"
mv -Tf "$d/current.next" "$d/current"
cat "$d/$MW_REVISION/.revision" > "$MW_OBSERVED_REVISION"
printf '%s %s %s\n' "$MW_REVISION" "$s" "$(date +%s%N)" >> ` + quote(publishLog),
		Live: `current=` + quote(live) + `/current
test "$(cat "$current/.revision")" = "$MW_REVISION" || exit 1
cmp feature-$MW_ID.txt "$current/feature-$MW_ID.txt"
printf '%s %s %s\n' "$MW_ID" "$MW_REVISION" "$(date +%s%N)" >> ` + quote(liveLog) + `
cat "$current/.revision" > "$MW_OBSERVED_REVISION"`,
	}
	// PostMerge runs inside the merged stage while the runner holds the
	// repository fence, so its windows measure the serialized merge and
	// publication gate separately from the deploy duration. It requires
	// RepairLive and at least two test lanes (validated in Load), so the
	// one-lane variant of the fixture records no merge windows.
	if p.LaneLimit() >= 2 {
		p.RepairLive = true
		p.PostMerge = `s=$(date +%s%N)
sleep ` + mergeSleep + `
printf '%s %s %s\n' "$MW_ID" "$s" "$(date +%s%N)" >> ` + quote(mergeLog)
	}
	for _, path := range []string{testLog, publishLog, liveLog, mergeLog} {
		if err := os.WriteFile(path, nil, 0600); err != nil {
			tb.Fatal(err)
		}
	}
	return p, p.policyKey(), root
}

// runTwoDeliveries drives two independently planned changes through two
// automatic dispatch workers and returns the recorded observations.
func runTwoDeliveries(tb testing.TB, url string, lanes int) (p Project, root string, events []deliveryEvent) {
	tb.Helper()
	ctx := context.Background()
	var key string
	p, key, root = twoDeliveryFixture(tb, lanes)
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		tb.Fatal(err)
	}
	defer s.Close()
	// Mirror the deployed entry point: cmd/mw sets the lane count and the
	// post-merge check flag after Open.
	s.SetLanes(p.LaneLimit())
	s.PostMerge = p.PostMerge != ""
	started := time.Now()
	ids, err := s.Plan(ctx, "Two independent deliveries", []ledger.Brief{
		// Needs set to an empty list: without it each planned outcome depends
		// on the previous one, and the ledger delivers them one by one. Two
		// independent deliveries must be able to proceed in parallel.
		{Title: "Feature one", Criteria: "Add feature one without touching feature two", Feature: 1, Needs: &[]int{}},
		{Title: "Feature two", Criteria: "Add feature two without touching feature one", Feature: 2, Needs: &[]int{}},
	})
	if err != nil || len(ids) != 2 {
		tb.Fatalf("%v %v", err, ids)
	}

	var mu sync.Mutex
	var wg sync.WaitGroup
	record := func(e deliveryEvent) {
		mu.Lock()
		defer mu.Unlock()
		events = append(events, e)
		tb.Logf("slot %d work %d -> stage %s outcome %s base %s candidate %s", e.slot, e.id, e.stage, e.outcome, short(e.base), short(e.candidate))
	}
	allLive := func() bool {
		st, err := s.State(ctx)
		if err != nil {
			return false
		}
		for _, w := range st.Work {
			if w.Stage != "live" {
				return false
			}
		}
		return len(st.Work) == len(ids)
	}
	// Two independent dispatch slots. They share the runner: the per-work
	// flock in Project.step serializes steps on the same work ID while
	// different work IDs proceed in parallel.
	for slot := 1; slot <= 2; slot++ {
		wg.Add(1)
		go func(slot int) {
			defer wg.Done()
			var skipped []int64
			for ctx.Err() == nil {
				id, err := s.Next(ctx, skipped...)
				if err != nil {
					tb.Errorf("slot %d: %v", slot, err)
					return
				}
				if id == 0 {
					if allLive() {
						return
					}
					skipped = nil
					time.Sleep(10 * time.Millisecond)
					continue
				}
				r, err := p.Automatic(ctx, s, id)
				var stage string
				if st, e := s.State(ctx); e == nil {
					for _, w := range st.Work {
						if w.ID == id {
							stage = w.Stage
						}
					}
				}
				record(deliveryEvent{slot: slot, id: id, stage: stage, outcome: r.Outcome, base: r.Base, candidate: r.Candidate, at: time.Now()})
				if err == nil {
					skipped = nil
					continue
				}
				if errors.Is(err, ledger.ErrStale) || errors.Is(err, ledger.ErrBusy) || errors.Is(err, syscall.EWOULDBLOCK) {
					skipped = append(skipped, id)
					continue
				}
				tb.Errorf("slot %d work %d: %v (%s)", slot, id, err, r.Outcome)
				return
			}
		}(slot)
	}
	wg.Wait()
	tb.Logf("recorded %d automatic steps in %.3fs", len(events), time.Since(started).Seconds())
	tb.Logf("two deliveries wall time: %s", time.Since(started).Round(time.Millisecond))
	return p, root, events
}

type auditReport struct {
	delivered     int
	totalStarts   int
	redundant     int
	stale         int
	testOverlap   time.Duration
	publishOrder  []string
	mergeWindows  []windowRecord
	mergeOverlaps int
}

func readRows(root, name string) ([][]string, error) {
	data, err := os.ReadFile(filepath.Join(root, name))
	if err != nil {
		return nil, err
	}
	var rows [][]string
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if line == "" {
			continue
		}
		rows = append(rows, strings.Fields(line))
	}
	return rows, nil
}

func stamp(field string) (time.Time, error) {
	var ns int64
	if _, err := fmt.Sscanf(field, "%d", &ns); err != nil {
		return time.Time{}, fmt.Errorf("bad timestamp %q: %w", field, err)
	}
	return time.Unix(0, ns), nil
}

func overlap(a, b [2]time.Time) time.Duration {
	lo, hi := a[0], a[1]
	if b[0].After(lo) {
		lo = b[0]
	}
	if b[1].Before(hi) {
		hi = b[1]
	}
	if hi.After(lo) {
		return hi.Sub(lo)
	}
	return 0
}

// isAncestor reports whether base is an ancestor of tip (or equal).
func isAncestor(repo, base, tip string) (bool, error) {
	if base == tip {
		return true, nil
	}
	cmd := exec.Command("git", "--git-dir="+repo, "merge-base", "--is-ancestor", base, tip)
	cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null")
	err := cmd.Run()
	if err == nil {
		return true, nil
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) && exit.ExitCode() == 1 {
		return false, nil
	}
	return false, fmt.Errorf("merge-base failed: %w", err)
}

// auditProblems checks the benchmark criteria against independent log
// evidence. It never trusts the ledger alone: every delivered change must
// have a recorded test start (id, tested base, tested candidate) and its own
// passed live event whose revision equals that candidate, the live stream
// must match the serial publication order, publication must never overlap,
// and the merged-stage merge windows must stay serialized against the
// deployment intervals. Missing evidence of any kind is a problem, never a
// skip.
func auditProblems(p Project, root string, events []deliveryEvent) (auditReport, []string) {
	var problems []string
	say := func(format string, args ...any) {
		problems = append(problems, fmt.Sprintf(format, args...))
	}
	var rep auditReport

	if len(events) == 0 {
		say("no automatic steps were recorded")
		return rep, problems
	}

	// The ledger must show both changes delivered live by some slot.
	final := map[int64]string{}
	slots := map[int]bool{}
	for _, e := range events {
		final[e.id] = e.stage
		slots[e.slot] = true
	}
	var delivered []int64
	for id, stage := range final {
		if stage == "live" {
			delivered = append(delivered, id)
			continue
		}
		say("work %d did not reach live (last stage %s)", id, stage)
	}
	rep.delivered = len(delivered)
	if rep.delivered != 2 {
		say("incomplete deliveries: %d of 2 live", rep.delivered)
	}
	if len(slots) != 2 {
		say("expected both dispatch slots to step, saw %d", len(slots))
	}

	liveBase, err := gitops.Base(context.Background(), p.Repo)
	if err != nil {
		say("reading main: %v", err)
		return rep, problems
	}

	// Actual test starts: which base and candidate each work really tested.
	starts := map[int64][]testStart{}
	rows, err := readRows(root, "test-starts.log")
	if err != nil {
		say("reading test evidence: %v", err)
		return rep, problems
	}
	deliveredSet := map[int64]bool{}
	for _, id := range delivered {
		deliveredSet[id] = true
	}
	for _, row := range rows {
		if len(row) != 5 {
			say("unexpected test log line: %q", row)
			continue
		}
		var id int64
		if _, err := fmt.Sscanf(row[0], "%d", &id); err != nil {
			say("bad work id %q: %v", row[0], err)
			continue
		}
		start, err := stamp(row[3])
		if err != nil {
			say("work %d: %v", id, err)
			continue
		}
		end, err := stamp(row[4])
		if err != nil {
			say("work %d: %v", id, err)
			continue
		}
		starts[id] = append(starts[id], testStart{id: id, base: row[1], revision: row[2], start: start, end: end})
		if !deliveredSet[id] {
			say("test start recorded for work %d, which never delivered", id)
		}
	}
	// A delivered change with no test start is a hard failure, not a skip.
	for _, id := range delivered {
		if len(starts[id]) == 0 {
			say("missing test evidence: no recorded test start for delivered work %d", id)
		}
	}

	// Passed live events: the publication stream the live check recorded.
	liveRows, err := readRows(root, "live.log")
	if err != nil {
		say("reading live evidence: %v", err)
		return rep, problems
	}
	type liveEvent struct {
		revision string
		at       time.Time
	}
	liveByID := map[int64][]liveEvent{}
	var liveOrder []string
	for _, row := range liveRows {
		if len(row) != 3 {
			say("unexpected live log line: %q", row)
			continue
		}
		var id int64
		if _, err := fmt.Sscanf(row[0], "%d", &id); err != nil {
			say("bad live work id %q: %v", row[0], err)
			continue
		}
		at, err := stamp(row[2])
		if err != nil {
			say("live work %d: %v", id, err)
			continue
		}
		liveByID[id] = append(liveByID[id], liveEvent{revision: row[1], at: at})
		liveOrder = append(liveOrder, row[1])
	}
	liveIDs := map[int64]bool{}
	for id := range liveByID {
		liveIDs[id] = true
	}
	for _, id := range delivered {
		if !liveIDs[id] {
			say("missing live evidence: no passed live event for delivered work %d", id)
		}
	}
	for id := range liveIDs {
		if !deliveredSet[id] {
			say("live event recorded for work %d, which never delivered", id)
		}
	}

	// Per work: order starts, report redundancy and stale bases, and require
	// the specific passed live event of this work to carry the exact last
	// tested candidate. Matching against ANY published revision would hide
	// swapped or removed evidence.
	last := map[int64]testStart{}
	for id, list := range starts {
		rep.totalStarts += len(list)
		sort.Slice(list, func(i, j int) bool { return list[i].start.Before(list[j].start) })
		for _, s := range list {
			fmt.Fprintf(os.Stderr, "work %d tested candidate %s against base %s from %s\n", id, short(s.revision), short(s.base), s.start.Format("15:04:05.000"))
		}
		if len(list) == 0 {
			continue
		}
		last[id] = list[len(list)-1]
		seen := map[string]bool{}
		for _, s := range list {
			if seen[s.base] {
				say("work %d retested the same base %s: a stale result was not discarded", id, short(s.base))
			}
			seen[s.base] = true
		}
		// The last test of a delivered work must sit on the merged base.
		if anc, err := isAncestor(p.Repo, last[id].base, liveBase); err != nil {
			say("work %d: %v", id, err)
		} else if !anc {
			say("work %d published candidate %s tested against base %s, but main is %s", id, short(last[id].revision), short(last[id].base), short(liveBase))
		}
		// The passed live event of this exact work must serve the candidate
		// its last test verified.
		if len(liveByID[id]) == 0 {
			continue
		}
		matched := false
		for _, ev := range liveByID[id] {
			if ev.revision == last[id].revision {
				matched = true
			}
		}
		if !matched {
			say("work %d: tested revision %s has no matching passed live event (live shows %v)", id, short(last[id].revision), liveByID[id])
		}
	}
	rep.redundant = rep.totalStarts - rep.delivered

	// Actual overlap between the two works' test windows.
	ids := append([]int64(nil), delivered...)
	sort.Slice(ids, func(i, j int) bool { return ids[i] < ids[j] })
	for i, a := range ids {
		for _, b := range ids[i+1:] {
			if la, ok := last[a]; ok {
				if lb, ok := last[b]; ok {
					rep.testOverlap += overlap([2]time.Time{la.start, la.end}, [2]time.Time{lb.start, lb.end})
				}
			}
		}
	}

	// Publication must be serial and match the live stream exactly.
	var published []publishRecord
	pubRows, err := readRows(root, "publish.log")
	if err != nil {
		say("reading publication evidence: %v", err)
		return rep, problems
	}
	for _, row := range pubRows {
		if len(row) != 3 {
			say("unexpected publish log line: %q", row)
			continue
		}
		start, err := stamp(row[1])
		if err != nil {
			say("publish %s: %v", short(row[0]), err)
			continue
		}
		end, err := stamp(row[2])
		if err != nil {
			say("publish %s: %v", short(row[0]), err)
			continue
		}
		published = append(published, publishRecord{revision: row[0], start: start, end: end})
	}
	sort.Slice(published, func(i, j int) bool { return published[i].start.Before(published[j].start) })
	lastEnd := time.Time{}
	for i, rec := range published {
		if rec.start.Before(lastEnd) {
			say("concurrent publication: %s started while %s was still publishing", short(rec.revision), short(published[i-1].revision))
		}
		if rec.end.Before(rec.start) {
			say("publish log out of order for %s", short(rec.revision))
		}
		lastEnd = rec.end
		rep.publishOrder = append(rep.publishOrder, rec.revision)
	}
	for i, rev := range liveOrder {
		if i >= len(rep.publishOrder) || rep.publishOrder[i] != rev {
			say("live stream does not match publication order at position %d: live %v, published %v", i, liveOrder, rep.publishOrder)
			break
		}
	}
	if len(liveOrder) != len(rep.publishOrder) {
		say("%d live events for %d publications", len(liveOrder), len(rep.publishOrder))
	}
	if len(published) != rep.delivered {
		say("%d publications for %d delivered changes", len(published), rep.delivered)
	}

	// The live installation serves the newest published revision.
	if len(published) > 0 {
		current, err := os.Readlink(filepath.Join(root, "live", "current"))
		if err != nil {
			say("reading live installation: %v", err)
		} else if current != published[len(published)-1].revision {
			say("live serves %s, expected the last published revision %s", short(current), short(published[len(published)-1].revision))
		}
	}

	// Merge windows: the serialized merged-stage gate, measured separately
	// from the deployment duration.
	if p.PostMerge != "" {
		mergeRows, err := readRows(root, "merge-windows.log")
		if err != nil {
			say("reading merge window evidence: %v", err)
		}
		for _, row := range mergeRows {
			if len(row) != 3 {
				say("unexpected merge window line: %q", row)
				continue
			}
			var id int64
			if _, err := fmt.Sscanf(row[0], "%d", &id); err != nil {
				say("bad merge window id %q: %v", row[0], err)
				continue
			}
			start, err := stamp(row[1])
			if err != nil {
				say("merge window %d: %v", id, err)
				continue
			}
			end, err := stamp(row[2])
			if err != nil {
				say("merge window %d: %v", id, err)
				continue
			}
			rep.mergeWindows = append(rep.mergeWindows, windowRecord{id: id, start: start, end: end})
		}
		if len(rep.mergeWindows) != rep.delivered {
			say("%d merge windows for %d delivered changes: the merged-stage gate must run once per delivery", len(rep.mergeWindows), rep.delivered)
		}
		sort.Slice(rep.mergeWindows, func(i, j int) bool { return rep.mergeWindows[i].start.Before(rep.mergeWindows[j].start) })
		for i, w := range rep.mergeWindows {
			if w.end.Before(w.start) {
				say("merge window out of order for work %d", w.id)
			}
			if i > 0 && w.start.Before(rep.mergeWindows[i-1].end) {
				rep.mergeOverlaps++
				say("merge windows overlap: work %d entered the merged-stage gate while work %d held it", w.id, rep.mergeWindows[i-1].id)
			}
			for _, pub := range published {
				if overlap([2]time.Time{w.start, w.end}, [2]time.Time{pub.start, pub.end}) > 0 {
					say("merge window of work %d overlaps the deployment of %s: the repository fence did not serialize them", w.id, short(pub.revision))
				}
			}
		}
	}

	// Stale results: review or validation attempts against a moved base.
	for _, e := range events {
		if e.outcome == "base-moved" {
			rep.stale++
		}
	}
	return rep, problems
}

// auditTwoDeliveries logs the measurements and fails the run on any problem.
func auditTwoDeliveries(tb testing.TB, p Project, root string, events []deliveryEvent) {
	tb.Helper()
	rep, problems := auditProblems(p, root, events)
	for _, s := range rep.mergeWindows {
		tb.Logf("merge window work %d: %s -> %s", s.id, s.start.Format("15:04:05.000"), s.end.Format("15:04:05.000"))
	}
	tb.Logf("test starts: %d, delivered: %d, redundant tests per delivered change: %.1f",
		rep.totalStarts, rep.delivered, func() float64 {
			if rep.delivered == 0 {
				return 0
			}
			return float64(rep.redundant) / float64(rep.delivered)
		}())
	tb.Logf("measured test overlap across the two slots: %s", rep.testOverlap.Round(time.Millisecond))
	tb.Logf("stale results discarded: %d", rep.stale)
	tb.Logf("serial publication order: %v", rep.publishOrder)
	tb.Logf("serialized merged-stage gate: %d windows, %d overlaps", len(rep.mergeWindows), rep.mergeOverlaps)
	for _, problem := range problems {
		tb.Errorf("%s", problem)
	}
}

func short(rev string) string {
	if len(rev) > 8 {
		return rev[:8]
	}
	return rev
}

// TestTwoDeliveriesBenchmark runs the benchmark body once and enforces every
// criterion. It needs a disposable PostgreSQL; set MW_TEST_DATABASE_URL or
// install PostgreSQL so pgtest can start a private cluster.
func TestTwoDeliveriesBenchmark(t *testing.T) {
	url := pgtest.URL(t)
	p, root, events := runTwoDeliveries(t, url, 0)
	auditTwoDeliveries(t, p, root, events)
}

// TestTwoDeliveriesSharedTestLock runs the same two deliveries with one test
// lane, so the shared runner lock must serialize the two works' test windows.
// The default two-slot benchmark records the overlap it actually achieves;
// here one lane must record none.
func TestTwoDeliveriesSharedTestLock(t *testing.T) {
	url := pgtest.URL(t)
	p, root, events := runTwoDeliveries(t, url, 1)
	auditTwoDeliveries(t, p, root, events)
	if p.LaneLimit() != 1 {
		t.Fatalf("expected one test lane, got %d", p.LaneLimit())
	}
	rows, err := readRows(root, "test-starts.log")
	if err != nil {
		t.Fatal(err)
	}
	var windows [][2]time.Time
	for _, row := range rows {
		if len(row) != 5 {
			t.Fatalf("unexpected test log line: %q", row)
		}
		start, err := stamp(row[3])
		if err != nil {
			t.Fatal(err)
		}
		end, err := stamp(row[4])
		if err != nil {
			t.Fatal(err)
		}
		windows = append(windows, [2]time.Time{start, end})
	}
	for i, a := range windows {
		for _, b := range windows[i+1:] {
			if d := overlap(a, b); d > 0 {
				t.Errorf("one test lane overlapped two test windows by %s: the shared test lock did not serialize them", d.Round(time.Millisecond))
			}
		}
	}
}

// BenchmarkTwoDeliveries measures elapsed wall time for two independent
// deliveries through the shared runner. Run it with:
//
//	go test ./internal/runner -run '^$' -bench BenchmarkTwoDeliveries -benchtime 1x
func BenchmarkTwoDeliveries(b *testing.B) {
	url := pgtest.URL(b)
	for i := 0; i < b.N; i++ {
		p, root, events := runTwoDeliveries(b, url, 0)
		auditTwoDeliveries(b, p, root, events)
	}
}

// TestTwoDeliveriesAuditRejections proves the audit fails on tampered
// evidence: removed test starts, removed live events, swapped work IDs,
// mismatched published revisions, concurrent publication and a dropped
// merge window. A good run must first audit clean.
func TestTwoDeliveriesAuditRejections(t *testing.T) {
	url := pgtest.URL(t)
	p, root, events := runTwoDeliveries(t, url, 0)
	_, problems := auditProblems(p, root, events)
	if len(problems) != 0 {
		t.Fatalf("clean run reported problems: %v", problems)
	}

	rewrite := func(name string, edit func([][]string) [][]string) string {
		t.Helper()
		dir := copyRoot2(t, root, "")
		rows, err := readRows(dir, name)
		if err != nil {
			t.Fatal(err)
		}
		rows = edit(rows)
		var buf strings.Builder
		for _, row := range rows {
			buf.WriteString(strings.Join(row, " "))
			buf.WriteString("\n")
		}
		if err := os.WriteFile(filepath.Join(dir, name), []byte(buf.String()), 0600); err != nil {
			t.Fatal(err)
		}
		return dir
	}
	expect := func(dir, want string) {
		t.Helper()
		_, problems := auditProblems(p, dir, events)
		if len(problems) == 0 {
			t.Fatalf("%s: audit passed, expected a failure mentioning %q", want, want)
		}
		found := false
		for _, problem := range problems {
			if strings.Contains(problem, want) {
				found = true
			}
			t.Logf("%s: %s", want, problem)
		}
		if !found {
			t.Fatalf("%s: no problem mentioned %q; got %v", want, want, problems)
		}
	}

	// Removed test evidence: a delivered change without any test start.
	truncated := copyRoot2(t, root, "")
	if err := os.WriteFile(filepath.Join(truncated, "test-starts.log"), nil, 0600); err != nil {
		t.Fatal(err)
	}
	expect(truncated, "missing test evidence")

	// Removed live evidence: one work has no passed live event.
	expect(rewrite("live.log", func(rows [][]string) [][]string {
		return rows[:len(rows)-1]
	}), "missing live evidence")

	// Swapped IDs: the live events carry each other's work ID, so no work's
	// live event matches its tested candidate.
	expect(rewrite("live.log", func(rows [][]string) [][]string {
		rows[0][0], rows[1][0] = rows[1][0], rows[0][0]
		return rows
	}), "no matching passed live event")

	// Mismatched tested and published revisions: the publication stream no
	// longer carries the tested candidate in the live order.
	expect(rewrite("publish.log", func(rows [][]string) [][]string {
		rows[0][0], rows[1][0] = rows[1][0], rows[0][0]
		return rows
	}), "does not match publication order")

	// Concurrent publication: two deployments overlap in time.
	expect(rewrite("publish.log", func(rows [][]string) [][]string {
		rows[1][1] = rows[0][1]
		return rows
	}), "concurrent publication")

	// Dropped merge window: the merged-stage gate ran once, not per delivery.
	if p.PostMerge != "" {
		expect(rewrite("merge-windows.log", func(rows [][]string) [][]string {
			return rows[:len(rows)-1]
		}), "merge windows")
	}

}

// copyRoot2 copies the fixture root (logs and live installation) into a
// fresh temp directory. The bare repository keeps its layout, so git
// operations inside the audit still resolve.
func copyRoot2(t *testing.T, root, _ string) string {
	t.Helper()
	dst := t.TempDir()
	out, err := exec.Command("cp", "-a", root+"/.", dst+"/").CombinedOutput()
	if err != nil {
		t.Fatalf("cp: %v\n%s", err, out)
	}
	return dst
}
