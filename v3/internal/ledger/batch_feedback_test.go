package ledger

import (
	"crypto/rand"
	"fmt"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

// Failed shared candidates shrink the effective batch size and passed live
// checks restore it. The feedback is one row per project, so it survives a
// restart. Transport retries, conflict isolation, isolated deliveries,
// failed deployments and failed live checks never count, and one split
// counts once however many members return.
func TestBatchFeedback(t *testing.T) {
	url := pgtest.URL(t)
	project := rand.Text()
	open := func(name string) *Store {
		t.Helper()
		s, err := Open(t.Context(), url, name)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open(project)
	defer s.Close()
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	// A fresh submission, queued and eligible to share.
	ready := func() int64 {
		t.Helper()
		w, err := s.CreateBrief(ctx, Brief{Title: "item " + rand.Text(), Criteria: "independent"})
		must(err)
		a, err := s.Claim(ctx, w.ID, time.Minute)
		must(err)
		must(s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Head: fmt.Sprint("head-", w.ID)}))
		return w.ID
	}
	size := func(configured int) (int, string) {
		t.Helper()
		n, reason, err := s.BatchLimit(ctx, configured)
		must(err)
		return n, reason
	}
	counter := func(name string) int {
		t.Helper()
		var n int
		must(s.db.QueryRow(ctx, `SELECT `+name+` FROM mw3_batch WHERE project=$1`, s.project).Scan(&n))
		return n
	}
	group := func(limit int) []Assignment {
		t.Helper()
		first := ready()
		ready()
		lead, err := s.ClaimAutomatic(ctx, first, time.Minute)
		must(err)
		members, err := s.JoinBatch(ctx, lead, time.Minute, limit, 4)
		must(err)
		if len(members) == 0 {
			t.Fatal("no group formed")
		}
		return append([]Assignment{lead}, members...)
	}
	finish := func(all []Assignment, r Result) {
		t.Helper()
		for _, a := range all {
			must(s.Finish(ctx, a, r))
		}
	}
	split := func() []Assignment {
		t.Helper()
		all := group(4)
		finish(all, Result{Outcome: "isolate", Split: true, Detail: "shared candidate failed"})
		return all
	}
	// step claims one assignment by hand, records r and checks the stage.
	step := func(id int64, r Result, want string) {
		t.Helper()
		a, err := s.Claim(ctx, id, time.Minute)
		must(err)
		must(s.Finish(ctx, a, r))
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != want {
			t.Fatal(want, w, err)
		}
	}
	// walk delivers one item alone. A rough walk first fails its deployment
	// and then its live check before both pass.
	walk := func(id int64, rough bool) {
		t.Helper()
		pass := Result{Outcome: "passed", Base: "base", Candidate: fmt.Sprint("c-", id)}
		for _, stage := range []string{"review", "validation", "approved", "merged"} {
			step(id, pass, stage)
		}
		if rough {
			step(id, Result{Outcome: "retry", Detail: "deployment failed"}, "merged")
		}
		step(id, pass, "released")
		if rough {
			step(id, Result{Outcome: "failed", Detail: "live check failed"}, "released")
		}
		step(id, pass, "live")
	}
	deliver := func() { walk(ready(), false) }
	// sharedWalk carries a formed group through one publication and one
	// deployment to each member's own live check. A rough walk fails the
	// deployment once and the last member's first live check.
	sharedWalk := func(all []Assignment, rough bool) {
		t.Helper()
		pass := Result{Outcome: "passed", Base: "base", Candidate: "shared-" + rand.Text()}
		finish(all, pass)
		for _, stage := range []string{"validation", "approved"} {
			for _, a := range all {
				step(a.ID, pass, stage)
			}
		}
		step(all[0].ID, pass, "merged")
		if rough {
			step(all[0].ID, Result{Outcome: "retry", Detail: "deployment failed"}, "merged")
		}
		good := counter("good")
		step(all[0].ID, pass, "released")
		for i, a := range all {
			if counter("good") != good {
				t.Fatal("a delivery counted before every member passed live")
			}
			if rough && i == len(all)-1 {
				step(a.ID, Result{Outcome: "failed", Detail: "live check failed"}, "released")
			}
			step(a.ID, pass, "live")
		}
	}
	if n, reason := size(4); n != 4 || reason != "" {
		t.Fatal("unadapted limit", n, reason)
	}
	// One split starts the streak. A second consecutive split halves.
	split()
	if n, _ := size(4); n != 4 {
		t.Fatal("one split already shrank the batch", n)
	}
	split()
	if n, reason := size(4); n != 2 || reason != BatchSplitReason {
		t.Fatal("two splits did not halve", n, reason)
	}
	// Sibling isolation counts the group's attempt once.
	before := counter("splits")
	all := group(2)
	finish(all[1:], Result{Outcome: "isolate", Split: true})
	finish(all[:1], Result{Outcome: "isolate", Split: true})
	if got := counter("splits"); got != before+1 {
		t.Fatal("sibling isolation was counted more than once", before, got)
	}
	if n, _ := size(4); n != 1 {
		t.Fatal("repeated splits did not reach individual runs", n)
	}
	// Conflict isolation and transport retries end an attempt uncounted.
	before = counter("splits")
	finish(group(2), Result{Outcome: "isolate", Detail: "conflicts with the shared candidate"})
	finish(group(2), Result{Outcome: "retry", Detail: "transport"})
	var pending int
	must(s.db.QueryRow(ctx, `SELECT count(*) FROM mw3_batch_attempt WHERE project=$1`, s.project).Scan(&pending))
	if got := counter("splits"); got != before || pending != 0 {
		t.Fatal("a conflict or transport retry counted or stayed open", before, got, pending)
	}
	// Clean individual deliveries restore sharing step by step.
	deliver()
	if n, _ := size(4); n != 1 {
		t.Fatal("one delivery already restored sharing", n)
	}
	deliver()
	if n, reason := size(4); n != 2 || reason != BatchRecoveryReason {
		t.Fatal("two deliveries did not restore sharing", n, reason)
	}
	for range 4 {
		deliver()
	}
	if n, reason := size(4); n != 4 || reason != "" {
		t.Fatal("deliveries did not reach the configured maximum", n, reason)
	}
	// An isolated member delivered alone is no evidence for sharing.
	split()
	isolated := split()
	if n, _ := size(4); n != 2 {
		t.Fatal("splits at the maximum did not halve", n)
	}
	walk(isolated[0].ID, false)
	deliver()
	if n, _ := size(4); n != 2 {
		t.Fatal("an isolated delivery counted toward recovery", n)
	}
	deliver()
	if n, _ := size(4); n != 3 {
		t.Fatal("deliveries did not climb", n)
	}
	// The feedback is scoped per project and survives a restart.
	other := open(rand.Text())
	if n, _, err := other.BatchLimit(ctx, 4); err != nil || n != 4 {
		t.Fatal("another project saw this feedback", n, err)
	}
	other.Close()
	reopened := open(project)
	defer reopened.Close()
	if n, reason, err := reopened.BatchLimit(ctx, 4); err != nil || n != 3 || reason != BatchRecoveryReason {
		t.Fatal("restart lost the adapted size", n, reason, err)
	}
	// A failed deployment or live check never earns recovery, for an item
	// delivered alone or for a group, even once a retry passes live.
	walk(ready(), true)
	sharedWalk(group(4), true)
	if n, _ := size(4); n != 3 || counter("good") != 0 {
		t.Fatal("a failed deployment or live check counted as a delivery", n, counter("good"))
	}
	// A clean shared delivery counts once when its last member passes live.
	sharedWalk(group(4), false)
	if counter("good") != 1 || counter("splits") != 0 {
		t.Fatal("a clean shared delivery did not count once", counter("good"), counter("splits"))
	}
	deliver()
	if n, reason := size(4); n != 4 || reason != "" {
		t.Fatal("clean deliveries did not restore the configured maximum", n, reason)
	}
	// A lower configuration caps the reading without rewriting the row.
	if n, _ := size(2); n != 2 {
		t.Fatal("configured maximum not applied", n)
	}
}
