package ledger

import (
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

// The ordered merge queue admits independent candidates up to the configured
// capacity, binds each follower to the exact expected predecessor commit and
// invalidates descendants without defect charge when a predecessor fails.
// Every test passes the lane count through SetLanes, so the queue logic stays
// isolated from where a configurable lane count may later come from.
// Each test uses its own project key so a shared test database never mixes
// queued work between tests.

func sha(t *testing.T, seed string) string {
	t.Helper()
	out := ""
	for len(out) < 40 {
		out += fmt.Sprintf("%x", seed)
	}
	return out[:40]
}

func laneStore(t *testing.T, lanes int, n int) (*Store, []int64, func(error)) {
	t.Helper()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(t.Context(), pgtest.URL(t), "lane:"+t.TempDir())
	must(err)
	t.Cleanup(s.Close)
	s.SetLanes(lanes)
	var ids []int64
	for i := 0; i < n; i++ {
		w, err := s.CreateBrief(t.Context(), Brief{Title: fmt.Sprint("lane item ", i), Criteria: "independent"})
		must(err)
		a, err := s.Claim(t.Context(), w.ID, time.Minute)
		must(err)
		must(s.Finish(t.Context(), a, Result{Outcome: "passed", Base: "m1", Head: sha(t, fmt.Sprint("h", i))}))
		ids = append(ids, w.ID)
	}
	return s, ids, must
}

// passVerify runs one verifying stage to a passed review claim on base.
func passVerify(t *testing.T, s *Store, id int64, base string) string {
	t.Helper()
	a, err := s.ClaimAutomatic(t.Context(), id, time.Minute)
	if err != nil {
		t.Fatalf("claim %d: %v", id, err)
	}
	cand := sha(t, fmt.Sprint("c", id, base))
	if err := s.Finish(t.Context(), a, Result{Outcome: "passed", Base: base, Candidate: cand}); err != nil {
		t.Fatalf("finish %d: %v", id, err)
	}
	return cand
}

func TestLanesBindExpectedPredecessor(t *testing.T) {
	s, ids, must := laneStore(t, 3, 3)
	ctx := t.Context()
	a, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	if a.QueueBase != "" || a.QueueAfter != 0 || a.Lane != 1 {
		t.Fatal("first entrant must verify on main", a.QueueBase, a.QueueAfter, a.Lane)
	}
	candA := sha(t, "candA")
	must(s.Finish(ctx, a, Result{Outcome: "passed", Base: "m1", Candidate: candA}))

	b, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	if b.QueueBase != candA || b.QueueAfter != ids[0] || b.Lane != 2 {
		t.Fatal("second entrant must build on the exact expected predecessor commit", b.QueueBase, b.QueueAfter, b.Lane)
	}
}

func TestLanesCapacityAndOrder(t *testing.T) {
	s, ids, _ := laneStore(t, 2, 3)
	ctx := t.Context()
	candA := passVerify(t, s, ids[0], "m1")
	// Two members fill the configured capacity. A third waits, even though a
	// proven predecessor exists, and a later item never overtakes an earlier
	// queued one.
	passVerify(t, s, ids[1], candA)
	if _, err := s.ClaimAutomatic(ctx, ids[2], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("exceeded lane capacity", err)
	}
	st, err := s.State(ctx)
	if err != nil || len(st.Queue) != 1 || st.Queue[0].TestLanes != 2 || st.Queue[0].LanesBusy != 2 || st.Queue[0].Blocker != ids[1] {
		t.Fatal("incorrect lane occupancy", err, st.Queue)
	}
	// A member without a proven candidate blocks the whole ordered queue.
	s2, ids2, must2 := laneStore(t, 3, 3)
	a, err := s2.ClaimAutomatic(ctx, ids2[0], time.Minute)
	must2(err)
	if a.QueueBase != "" {
		t.Fatal("unexpected binding")
	}
	for _, id := range ids2[1:] {
		if _, err := s2.ClaimAutomatic(ctx, id, time.Minute); !errors.Is(err, ErrBusy) {
			t.Fatal("entered before the predecessor proved a candidate", err)
		}
	}
}

func TestSingleLaneStaysSerial(t *testing.T) {
	s, ids, must := laneStore(t, 0, 2)
	ctx := t.Context()
	if _, err := s.ClaimAutomatic(ctx, ids[0], time.Minute); err != nil {
		must(err)
	}
	// The historical single test lane: nothing else enters while one item is
	// in the pipeline, exactly as before the ordered queue existed.
	if _, err := s.ClaimAutomatic(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("single lane must stay serial", err)
	}
}

func TestLanesOneMergeWriter(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	candA := passVerify(t, s, ids[0], "m1")
	// B rides on A's proven candidate.
	b, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	if b.QueueBase != candA {
		t.Fatal("missing speculative base")
	}
	candB := sha(t, "candB")
	must(s.Finish(ctx, b, Result{Outcome: "passed", Base: candA, Candidate: candB}))
	// Advance B's review while A stays in its own review.
	b2, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	must(s.Finish(ctx, b2, Result{Outcome: "passed"}))
	b3, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	must(s.Finish(ctx, b3, Result{Outcome: "passed"}))
	// B has reached the approved stage. One ordered merge writer: it must not
	// publish while an earlier lane member is still in the pipeline.
	if _, err := s.ClaimAutomatic(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("approved claim overtook an earlier lane member", err)
	}
}

func TestLanesInvalidationHasNoDefect(t *testing.T) {
	s, ids, must := laneStore(t, 3, 3)
	ctx := t.Context()
	a, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	candA := sha(t, "candA")
	must(s.Finish(ctx, a, Result{Outcome: "passed", Base: "m1", Candidate: candA}))
	b, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	candB := sha(t, "candB")
	must(s.Finish(ctx, b, Result{Outcome: "passed", Base: candA, Candidate: candB}))
	c, err := s.ClaimAutomatic(ctx, ids[2], time.Minute)
	must(err)
	if c.QueueBase != candB {
		t.Fatal("chain binding broken", c.QueueBase)
	}
	// A fails its review. B and C are invalidated: requeued once, no defect
	// charge, leases released so their running jobs can no longer report.
	review, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	must(s.Finish(ctx, review, Result{Outcome: "failed", Detail: "review rejected"}))
	wb, err := s.Preview(ctx, ids[1])
	must(err)
	wc, err := s.Preview(ctx, ids[2])
	must(err)
	for _, w := range []Work{wb, wc} {
		if w.Stage != "queued" || w.Failures != 0 || w.Retries != 0 || w.Recoveries != 0 {
			t.Fatal("descendant requeued with defect charge", w.ID, w.Stage, w.Failures, w.Retries, w.Recoveries)
		}
		if w.QueueBase != "" || w.QueueAfter != 0 || w.Lane != 0 || w.Candidate != "" {
			t.Fatal("stale binding kept", w.ID, w.QueueBase, w.QueueAfter, w.Lane)
		}
	}
	if wb.Reason == "" || !strings.Contains(wb.Reason, "not a defect") {
		t.Fatal("missing requeue explanation", wb.Reason)
	}
	// Released leases: the invalidated assignments can no longer report a
	// new verdict.
	err = s.Finish(ctx, b, Result{Outcome: "failed", Detail: "late verdict"})
	if err == nil || (!errors.Is(err, ErrStale) && !errors.Is(err, ErrConflict)) {
		t.Fatal("lease of invalidated descendant survived", err)
	}
	// The rebuilt chain rebinding starts fresh from the new earliest item.
	fresh, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	if fresh.QueueBase != "" || fresh.Lane == 0 {
		t.Fatal("rebuilt candidate must rebind from main", fresh.QueueBase, fresh.Lane)
	}
}

func TestLanesStaleSpeculativeBaseRequeuesOnce(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	passVerify(t, s, ids[0], "m1")
	b, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	// An outside push moved main sideways: main is no longer an ancestor of
	// the expected predecessor. The runner reports base-moved; the item is
	// requeued without defect and its binding is cleared.
	must(s.Finish(ctx, b, Result{Outcome: "base-moved", Detail: "main diverged"}))
	w, err := s.Preview(ctx, ids[1])
	must(err)
	if w.Stage != "queued" || w.Failures != 0 || w.QueueBase != "" {
		t.Fatal("stale speculative base handling", w.Stage, w.Failures, w.QueueBase)
	}
}

func TestBlockedPredecessorRequeuesSpeculativeReview(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	first := passVerify(t, s, ids[0], "m1")
	passVerify(t, s, ids[1], first)
	reviewer, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	review, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	must(s.Finish(ctx, review, Result{Outcome: "passed"}))
	qa, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	must(s.Finish(ctx, qa, Result{Outcome: "attention", Attention: "QA unavailable"}))
	blocked, err := s.Preview(ctx, ids[0])
	must(err)
	if blocked.Attention == "" || blocked.Stage != "validation" {
		t.Fatal("lost QA hold")
	}
	follower, err := s.Preview(ctx, ids[1])
	must(err)
	if follower.Stage != "queued" || follower.Candidate != "" || follower.QueueBase != "" || follower.Owner != "" || follower.Failures != 0 {
		t.Fatal("dependent review still active after QA hold", follower.Stage)
	}
	if err := s.Finish(ctx, reviewer, Result{Outcome: "passed"}); !errors.Is(err, ErrStale) {
		t.Fatal("late verdict", err)
	}
	next, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	if next.QueueBase != "" {
		t.Fatal("used held candidate")
	}
}

func TestReservedLaneLosesPredecessorReviewer(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	first, err := s.Preview(ctx, ids[0])
	must(err)
	a, err := s.ClaimReserved(ctx, first, time.Minute, true)
	must(err)
	cand := sha(t, "first")
	must(s.PrepareCandidates(ctx, []Assignment{a}, "m1", cand))
	a.Base, a.Candidate = "m1", cand
	second, err := s.Preview(ctx, ids[1])
	must(err)
	b, err := s.ClaimReserved(ctx, second, time.Minute, true)
	must(err)
	if b.QueueBase != cand {
		t.Fatal("reserved test did not use prepared predecessor")
	}
	must(s.Finish(ctx, a, Result{Outcome: "passed", Base: "m1", Candidate: cand}))
	first, err = s.Preview(ctx, ids[0])
	must(err)
	first.Waiting = "No reviewer available"
	if _, err = s.ClaimReserved(ctx, first, time.Minute, true); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	if err = s.PrepareCandidates(ctx, []Assignment{b}, cand, sha(t, "late")); !errors.Is(err, ErrStale) {
		t.Fatalf("a lost lease must let the worker continue, got %v", err)
	}
	follower, err := s.Preview(ctx, ids[1])
	must(err)
	if follower.Stage != "queued" || follower.QueueBase != "" || follower.Owner != "" {
		t.Fatal("dependent test still held", follower.Stage)
	}
}

func TestUnclaimedApprovalPrecedesFollower(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	first := passVerify(t, s, ids[0], "m1")
	passVerify(t, s, ids[1], first)
	for _, id := range ids {
		for range 2 {
			a, err := s.ClaimAutomatic(ctx, id, time.Minute)
			must(err)
			must(s.Finish(ctx, a, Result{Outcome: "passed"}))
		}
	}
	if _, err := s.ClaimAutomatic(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("later candidate took publication", err)
	}
	_, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
}

func TestShortReviewRetryKeepsChain(t *testing.T) {
	s, ids, must := laneStore(t, 3, 3)
	ctx := t.Context()
	first := passVerify(t, s, ids[0], "m1")
	second := passVerify(t, s, ids[1], first)
	a, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	must(s.Finish(ctx, a, Result{Outcome: "retry"}))
	b, err := s.Preview(ctx, ids[1])
	must(err)
	if b.Stage != "review" || b.Candidate != second {
		t.Fatal("lost tested follower during backoff", b.Stage)
	}
	c, err := s.ClaimAutomatic(ctx, ids[2], time.Minute)
	must(err)
	if c.QueueBase != second {
		t.Fatal("forked chain during backoff", c.QueueBase)
	}
}

func TestAuditedWorkWaitsForRealMain(t *testing.T) {
	for _, key := range []string{"rehearsal_base", "resumed_from", "repairs", "source_checks"} {
		t.Run(key, func(t *testing.T) {
			s, ids, must := laneStore(t, 2, 2)
			ctx := t.Context()
			passVerify(t, s, ids[0], "m1")
			value := map[string]string{"rehearsal_base": `"m1"`, "resumed_from": `"previous"`, "repairs": "1", "source_checks": `["gate"]`}[key]
			_, err := s.db.Exec(ctx, `UPDATE mw3_work SET body=jsonb_set(body,ARRAY[$2::text],$3::jsonb) WHERE id=$1`, ids[1], key, value)
			must(err)
			if _, err := s.ClaimAutomatic(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
				t.Fatal("speculative audited claim", err)
			}
		})
	}
}

// A manual step on an auto-parked item begins a fresh retry budget under
// every lane count. Keying the reset off the mutated claim filter instead of
// the manual flag left failures=3, so the loop refused the item forever.
func TestManualStepAdvancesParkedItemWithLanes(t *testing.T) {
	for _, lanes := range []int{1, 2} {
		t.Run(fmt.Sprint(lanes), func(t *testing.T) {
			s, ids, must := laneStore(t, lanes, 1)
			ctx := t.Context()
			for range 3 {
				a, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
				must(err)
				must(s.Finish(ctx, a, Result{Outcome: "failed", Detail: "broken"}))
			}
			w, err := s.Preview(ctx, ids[0])
			must(err)
			if !w.Parked() || w.Stage != "rework" {
				t.Fatal("item not parked", w.Stage, w.Failures)
			}
			// Explicit step runs the stage and resets the budget.
			a, err := s.Claim(ctx, ids[0], time.Minute)
			must(err)
			if a.Stage != "building" {
				t.Fatal("manual step did not run", a.Stage)
			}
			must(s.Finish(ctx, a, Result{Outcome: "passed", Base: "m1", Head: sha(t, "fixed")}))
			a, err = s.Claim(ctx, ids[0], time.Minute)
			must(err)
			must(s.Finish(ctx, a, Result{Outcome: "passed", Base: "m1", Candidate: sha(t, "cand")}))
			w, err = s.Preview(ctx, ids[0])
			must(err)
			if w.Failures != 0 || w.Retries != 0 || w.Recoveries != 0 || w.Stage != "review" {
				t.Fatal("manual step did not restore a parked item", w.Stage, w.Failures, w.Retries, w.Recoveries)
			}
			// The automatic loop takes over again from the fresh budget.
			a, err = s.ClaimAutomatic(ctx, ids[0], time.Minute)
			must(err)
			must(s.Finish(ctx, a, Result{Outcome: "passed"}))
		})
	}
}

// A rebuilt candidate verifies fresh: a real failure clears the speculative
// binding, or ordering excluded the rebuilt queued row while its old
// predecessor candidate was still in flight.
func TestFailedVerificationClearsSpeculativeBinding(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	candA := passVerify(t, s, ids[0], "m1")
	b, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	if b.QueueBase != candA {
		t.Fatal("missing speculative base")
	}
	must(s.Finish(ctx, b, Result{Outcome: "failed", Detail: "test rejected"}))
	w, err := s.Preview(ctx, ids[1])
	must(err)
	if w.Stage != "rework" || w.QueueBase != "" || w.QueueAfter != 0 || w.Lane != 0 || w.StalePredecessor != "" {
		t.Fatal("failure kept the speculative binding", w.Stage, w.QueueBase, w.QueueAfter, w.Lane)
	}
}

func TestSpareLaneReportsQueueOrder(t *testing.T) {
	s, ids, must := laneStore(t, 2, 3)
	passVerify(t, s, ids[0], "m1")
	st, err := s.State(t.Context())
	must(err)
	if len(st.Queue) != 2 || st.Queue[0].WorkID != ids[1] || st.Queue[0].Reason != "next" || st.Queue[1].WorkID != ids[2] || st.Queue[1].Reason != "order" || st.Queue[1].Blocker != 0 {
		t.Fatalf("one open lane, one earlier item waiting: %+v", st.Queue)
	}
}

func TestFinishApprovedBeforeStartingMoreTests(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	passVerify(t, s, ids[0], "m1")
	for range 2 {
		a, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
		must(err)
		must(s.Finish(ctx, a, Result{Outcome: "passed"}))
	}
	next, err := s.Next(ctx)
	must(err)
	if next != ids[0] {
		t.Fatalf("picked %d instead of approved work %d", next, ids[0])
	}
	// A second worker can still prepare the next item.
	next, err = s.Next(ctx, ids[0])
	must(err)
	if next != ids[1] {
		t.Fatalf("spare worker could not start %d: got %d", ids[1], next)
	}
}

func TestOrderedBusyReview(t *testing.T) {
	for _, outcome := range []string{"available", "timeout", "unavailable"} {
		t.Run(outcome, func(t *testing.T) {
			s, ids, must := laneStore(t, 2, 2)
			ctx := t.Context()
			parent := passVerify(t, s, ids[0], "m1")
			follower, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
			must(err)
			wait := func(reason string) {
				w, err := s.Preview(ctx, ids[0])
				must(err)
				w.Waiting = reason
				if _, err = s.ClaimReserved(ctx, w, time.Minute, true); !errors.Is(err, ErrBusy) {
					t.Fatal(err)
				}
			}
			wait("All eligible sessions busy")
			wait("All eligible sessions busy")
			current, err := s.Preview(ctx, ids[1])
			must(err)
			if current.Stage != "verifying" || current.QueueBase != parent {
				t.Fatal("brief reviewer wait discarded running test", current.Stage)
			}
			if outcome == "available" {
				w, err := s.Preview(ctx, ids[0])
				must(err)
				w.Waiting, w.Account = "", "independent"
				a, err := s.ClaimReserved(ctx, w, time.Minute, true)
				must(err)
				if a.Candidate != parent || a.Waiting != "" {
					t.Fatal("review lost candidate")
				}
				must(s.Finish(ctx, follower, Result{Outcome: "passed", Base: parent, Candidate: sha(t, "next")}))
				return
			}
			if outcome == "timeout" {
				_, err = s.db.Exec(ctx, `UPDATE mw3_work SET body=jsonb_set(body,'{updated_at}',to_jsonb(clock_timestamp()-interval '65 seconds')) WHERE id=$1`, ids[0])
				must(err)
				wait("All eligible sessions busy")
			} else {
				wait("No eligible account with current credit and health information")
			}
			current, err = s.Preview(ctx, ids[1])
			must(err)
			if current.Stage != "queued" || current.QueueBase != "" || current.Failures != 0 {
				t.Fatal("stale dependency retained or billed")
			}
			if err = s.Finish(ctx, follower, Result{Outcome: "passed", Base: parent, Candidate: sha(t, "late")}); !errors.Is(err, ErrStale) {
				t.Fatal("late result", err)
			}
		})
	}
}

func TestLiveFailureKeepsApprovedFollowerAfterRestart(t *testing.T) {
	ctx := t.Context()
	s, ids, must := laneStore(t, 2, 2)
	base := passVerify(t, s, ids[0], "m1")
	next := passVerify(t, s, ids[1], base)
	for _, id := range []int64{ids[1], ids[0]} {
		for range 2 {
			a, err := s.ClaimAutomatic(ctx, id, time.Minute)
			must(err)
			must(s.Finish(ctx, a, Result{Outcome: "passed"}))
		}
	}
	url := s.db.Config().ConnString()
	project := s.project
	s.Close()
	reopened, err := Open(ctx, url, project)
	must(err)
	defer reopened.Close()
	reopened.SetLanes(2)
	if _, err = reopened.ClaimAutomatic(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("follower overtook predecessor after restart", err)
	}
	for _, stage := range []string{"approved", "merged", "released"} {
		a, e := reopened.ClaimAutomatic(ctx, ids[0], time.Minute)
		must(e)
		if a.Stage != stage {
			t.Fatal(a.Stage)
		}
		outcome := "passed"
		if stage == "released" {
			outcome = "failed"
		}
		must(reopened.Finish(ctx, a, Result{Outcome: outcome}))
	}
	state, err := reopened.State(ctx)
	must(err)
	for _, w := range state.Work {
		if w.ID == ids[1] && w.Stage == "approved" && w.Base == base && w.Candidate == next {
			return
		}
	}
	t.Fatal("live failure discarded a proven follower on unchanged main")
}

func TestLaneFailureOnUntestedBase(t *testing.T) {
	s, ids, must := laneStore(t, 3, 3)
	ctx := t.Context()
	prepare := func(i int, base string) Assignment {
		a, err := s.ClaimAutomatic(ctx, ids[i], time.Minute)
		must(err)
		candidate := sha(t, fmt.Sprint("prepared", i))
		must(s.PrepareCandidates(ctx, []Assignment{a}, base, candidate))
		a.Base, a.Candidate = base, candidate
		return a
	}
	first := prepare(0, "main")
	second := prepare(1, first.Candidate)
	last := prepare(2, second.Candidate)
	failed := Result{Outcome: "failed", Detail: "inventory mismatch"}
	must(s.Finish(ctx, second, failed))
	must(s.Finish(ctx, second, failed))
	for _, id := range ids[1:] {
		w, err := s.Preview(ctx, id)
		must(err)
		if w.Stage != "queued" || w.Candidate != "" || w.Failures != 0 {
			t.Fatalf("item %d: %s failures %d", id, w.Stage, w.Failures)
		}
	}
	if _, err := s.ClaimAutomatic(ctx, second.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatalf("retry on same untested base: %v", err)
	}
	if err := s.Finish(ctx, last, failed); !errors.Is(err, ErrStale) {
		t.Fatalf("obsolete descendant: %v", err)
	}
	must(s.Finish(ctx, first, failed))
	retry := prepare(1, "main")
	if retry.QueueBase != "" || retry.Head != second.Head {
		t.Fatal("wrong retry")
	}
	must(s.Finish(ctx, retry, failed))
	w, err := s.Preview(ctx, second.ID)
	must(err)
	if w.Stage != "rework" || w.Failures != 1 {
		t.Fatalf("failure on main: %s failures %d", w.Stage, w.Failures)
	}
}

func TestLaneDeferredFailureWaitsForTestedBase(t *testing.T) {
	s, ids, must := laneStore(t, 4, 4)
	ctx := t.Context()
	prepare := func(i int, base string) Assignment {
		a, err := s.ClaimAutomatic(ctx, ids[i], time.Minute)
		must(err)
		candidate := sha(t, fmt.Sprint("change", i))
		must(s.PrepareCandidates(ctx, []Assignment{a}, base, candidate))
		a.Base, a.Candidate = base, candidate
		return a
	}
	pass := func(a Assignment) {
		must(s.Finish(ctx, a, Result{Outcome: "passed", Base: a.Base, Candidate: a.Candidate}))
	}
	first := prepare(0, "main")
	second := prepare(1, first.Candidate)
	failed := Result{Outcome: "failed", Detail: "inventory mismatch"}
	must(s.Finish(ctx, second, failed))
	third := prepare(2, first.Candidate)
	pass(first)
	if _, err := s.ClaimAutomatic(ctx, second.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatalf("retried on untested replacement: %v", err)
	}
	state, err := s.State(ctx)
	must(err)
	var blocker int64
	for _, q := range state.Queue {
		if q.WorkID == second.ID {
			blocker = q.Blocker
		}
	}
	if blocker != third.ID {
		t.Fatalf("wrong test blocker %d", blocker)
	}
	pass(third)
	retry := prepare(1, third.Candidate)
	if retry.QueueBase != third.Candidate || !retry.Isolated || retry.Failures != 0 {
		t.Fatal("expected solo retry on tested replacement before merge")
	}
	must(s.Finish(ctx, retry, failed))
	w, err := s.Preview(ctx, second.ID)
	must(err)
	if w.Stage != "rework" || w.Failures != 1 {
		t.Fatalf("confirmed failure: %s failures %d", w.Stage, w.Failures)
	}
}

func TestReviewedRetestOrder(t *testing.T) {
	for _, approved := range []bool{false, true} {
		s, ids, must := laneStore(t, 3, 3)
		ctx := t.Context()
		base := passVerify(t, s, ids[0], "main")
		next := passVerify(t, s, ids[1], base)
		passVerify(t, s, ids[2], next)
		pass := func() {
			a, err := s.ClaimAutomatic(ctx, ids[2], time.Minute)
			must(err)
			must(s.Finish(ctx, a, Result{Outcome: "passed"}))
		}
		pass()
		if approved {
			pass()
		}
		a, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
		must(err)
		must(s.Finish(ctx, a, Result{Outcome: "failed", Detail: "review rejected"}))
		id, err := s.Next(ctx)
		must(err)
		if id != ids[2] {
			t.Fatalf("first retest %d, want %d", id, ids[2])
		}
		if _, err = s.ClaimAutomatic(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
			t.Fatal("unreviewed work overtook reviewed retest", err)
		}
		b, err := s.ClaimAutomatic(ctx, id, time.Minute)
		must(err)
		if b.Stage != "verifying" || b.QueueBase != "" || b.Candidate != "" || !b.Isolated {
			t.Fatal("expected fresh individual verification")
		}
		must(s.Finish(ctx, b, Result{Outcome: "passed", Base: "main", Candidate: sha(t, "new")}))
		w, err := s.Preview(ctx, id)
		must(err)
		if w.Stage != "review" || w.RetestFirst {
			t.Fatal("must require fresh review and consume queue preference")
		}
	}
}

func TestReviewReservationHandoff(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	first := passVerify(t, s, ids[0], "m1")
	second := passVerify(t, s, ids[1], first)
	for i := 0; i < 2; i++ {
		w, err := s.Preview(ctx, ids[0])
		must(err)
		w.Account, w.Waiting = "independent", ""
		a, err := s.ClaimReserved(ctx, w, time.Minute, true)
		must(err)
		must(s.Finish(ctx, a, Result{Outcome: "waiting"}))
		next, err := s.Preview(ctx, ids[1])
		must(err)
		if i == 0 && (next.Stage != "review" || next.Candidate != second || next.QueueBase != first) {
			t.Fatalf("reviewer handoff discarded unchanged follower: %s", next.Stage)
		}
		if i == 1 && (next.Stage != "queued" || next.Candidate != "") {
			t.Fatal("repeated launch failure should release followers")
		}
	}
}

func TestDivergenceCheckRespectsNewLeaseAndWriter(t *testing.T) {
	s, ids, must := laneStore(t, 2, 2)
	ctx := t.Context()
	first := passVerify(t, s, ids[0], "m1")
	passVerify(t, s, ids[1], first)
	seen, err := s.FirstCandidate(ctx)
	must(err)
	for _, stage := range []string{"review", "validation", "approved"} {
		a, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
		must(err)
		if stage == "approved" {
			seen, err = s.FirstCandidate(ctx)
			must(err)
		}
		must(s.RequeueDiverged(ctx, seen, "outside"))
		w, err := s.Preview(ctx, ids[0])
		must(err)
		if w.Stage != stage || w.Candidate != first || w.Epoch != a.Epoch || w.Owner == "" {
			t.Fatal("lost active assignment", stage, w.Stage)
		}
		if stage != "approved" {
			must(s.Finish(ctx, a, Result{Outcome: "passed"}))
		}
	}
}
