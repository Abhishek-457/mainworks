package ledger

import (
	"context"
	"crypto/rand"
	"errors"
	"os"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

func TestLead(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := context.Background()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	steps := []Brief{{Title: "First", Criteria: "one", Priority: 1, Feature: 1}, {Title: "Second", Criteria: "two", Feature: 4}}
	ids, err := s.Plan(ctx, "goal", steps)
	if err != nil {
		t.Fatal(err)
	}
	again, err := s.Plan(ctx, "goal", steps)
	if err != nil || len(again) != 2 || again[0] != ids[0] {
		t.Fatal(again, err)
	}
	if _, err = s.Plan(ctx, "goal", steps[1:]); err == nil {
		t.Fatal("changed plan accepted")
	}
	if _, err = s.Claim(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Claim(ctx, ids[0], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	for range 3 {
		a, err := s.Claim(ctx, ids[0], time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.Finish(ctx, a, Result{Outcome: "failed"}); err != nil {
			t.Fatal(err)
		}
	}
	if id, err := s.Next(ctx); err != nil || id != 0 {
		t.Fatal(id, err)
	}
	for i := range 7 {
		claim := s.ClaimAutomatic
		if i == 0 {
			claim = s.Claim
		}
		a, err := claim(ctx, ids[0], time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Head: "head", Candidate: "candidate"}); err != nil {
			t.Fatal(err)
		}
	}
	if id, err := s.Next(ctx); err != nil || id != ids[1] {
		t.Fatal(id, err)
	}
}

func TestProjectBinding(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := context.Background()
	path := t.TempDir()
	open := func(key string) *Store {
		s, err := Open(ctx, url, key)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(s.Close)
		return s
	}
	first := open(rand.Text())
	if err := first.Bind(ctx, path); err != nil {
		t.Fatal(err)
	}
	alias := t.TempDir() + "/current.git"
	if err := os.Symlink(path, alias); err != nil {
		t.Fatal(err)
	}
	second := open(rand.Text())
	if err := second.Bind(ctx, alias); err != nil || second.project != first.project {
		t.Fatal(err)
	}
	if second.BoundRepo() != first.BoundRepo() {
		t.Fatal("alias split the project")
	}
	if err := os.Remove(alias); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(t.TempDir(), alias); err != nil {
		t.Fatal(err)
	}
	switched := open(rand.Text())
	if err := switched.Bind(ctx, alias); err != nil {
		t.Fatal(err)
	}
	if switched.BoundRepo() == second.BoundRepo() || second.BoundRepo() != first.BoundRepo() {
		t.Fatal("retargeted alias reused archive identity")
	}
	if _, err := first.Create(ctx, "old", "stale", 1, 1); err == nil {
		t.Fatal("old process can create work")
	}
	if _, err := second.Create(ctx, "new", "active", 1, 1); err != nil {
		t.Fatal(err)
	}
	if err := open(rand.Text()).Bind(ctx, path); err == nil {
		t.Fatal("lost active policy")
	}
}

func TestCorrectionAfterFailedLiveCheck(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := context.Background()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	advance := func(id int64, outcome string) {
		t.Helper()
		a, err := s.ClaimAutomatic(ctx, id, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.Finish(ctx, a, Result{Outcome: outcome, Head: "head", Candidate: "revision", Base: "base"}); err != nil {
			t.Fatal(err)
		}
	}
	first, err := s.Create(ctx, "first", "original", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	second, err := s.Create(ctx, "second", "correction", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	advance(first.ID, "passed")
	advance(second.ID, "passed")
	advance(first.ID, "passed")
	if _, err = s.ClaimAutomatic(ctx, second.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("speculative verification", err)
	}
	for range 4 {
		advance(first.ID, "passed")
	}
	for range 3 {
		advance(second.ID, "passed")
	}
	if _, err = s.Claim(ctx, second.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("overtook pending delivery", err)
	}
	for range 3 {
		advance(first.ID, "failed")
	}
	for range 3 {
		advance(second.ID, "passed")
	}
	st, err := s.State(ctx)
	if err != nil || st.Work[0].Stage != "released" || st.Work[1].Stage != "live" {
		t.Fatal(err, st.Work)
	}
}

func TestParallelPlan(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	steps := []Brief{{Title: "One", Criteria: "a"}, {Title: "Two", Criteria: "b", Needs: &[]int{}}, {Title: "Both", Criteria: "c", Needs: &[]int{1, 3}}}
	if _, err = s.Plan(ctx, "branch", steps); err == nil {
		t.Fatal("self dependency")
	}
	steps[2].Needs = &[]int{1, 2}
	ids, err := s.Plan(ctx, "branch", steps)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Plan(ctx, "branch", steps); err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{ids[1], ids[0]} {
		if _, err = s.Claim(ctx, ids[2], time.Minute); !errors.Is(err, ErrBusy) {
			t.Fatal("prerequisite bypass", err)
		}
		for range 7 {
			a, err := s.ClaimAutomatic(ctx, id, time.Minute)
			if err != nil {
				t.Fatal(err)
			}
			if err = s.Finish(ctx, a, Result{Outcome: "passed", Head: "head", Candidate: "candidate", Base: "base"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	if _, err = s.ClaimAutomatic(ctx, ids[2], time.Minute); err != nil {
		t.Fatal(err)
	}
}

func TestLiveRepairKeepsDependenciesAndProofs(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.RepairLive = true
	s.RequiredProofs = []string{"download"}
	ids, err := s.Plan(ctx, "billing", []Brief{{Title: "invoice", Criteria: "private"}, {Title: "mail", Criteria: "receipt"}})
	if err != nil {
		t.Fatal(err)
	}
	for attempt := 0; attempt < 2; attempt++ {
		for i := 0; i < 7; i++ {
			id, err := s.Next(ctx)
			if err != nil || id != ids[0] {
				t.Fatal(id, err)
			}
			a, err := s.ClaimAutomatic(ctx, id, time.Minute)
			if err != nil || len(a.Proofs) != 1 || a.Criteria != "private" {
				t.Fatal(a, err)
			}
			if attempt == 1 && i == 0 && (a.Stage != "building" || a.Head != "head" || a.Reason == "") {
				t.Fatal(a)
			}
			r := Result{Outcome: "passed", Head: "head", Candidate: "revision", Base: "base"}
			if a.Stage == "validation" || a.Stage == "released" {
				if err = s.Finish(ctx, a, r); err == nil {
					t.Fatal("accepted missing proof")
				}
				env := "candidate"
				if a.Stage == "released" {
					env = "live"
				}
				r.Evidence = &Evidence{Revision: "revision", Environment: env, Passed: map[string]string{"download": "ok"}}
			}
			if attempt == 0 && i == 6 {
				if err = s.Finish(ctx, a, Result{Outcome: "retry", Detail: "probe busy"}); err != nil {
					t.Fatal(err)
				}
				a, err = s.Claim(ctx, id, time.Minute)
				if err != nil || a.Stage != "released" {
					t.Fatal(a, err)
				}
				r = Result{Outcome: "failed", Detail: "live error"}
			}
			if err = s.Finish(ctx, a, r); err != nil {
				t.Fatal(err)
			}
		}
	}
	if id, err := s.Next(ctx); err != nil || id != ids[1] {
		t.Fatal(id, err)
	}
}

func TestWaitingReviewerReleasesIntegrationLane(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ids, err := s.Plan(ctx, "goal", []Brief{{Title: "A", Criteria: "a"}, {Title: "B", Criteria: "b", Needs: &[]int{}}})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{ids[0], ids[1], ids[0]} {
		a, err := s.ClaimAutomatic(ctx, id, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.Finish(ctx, a, Result{Outcome: "passed", Head: "head", Candidate: "candidate", Base: "base"}); err != nil {
			t.Fatal(err)
		}
	}
	if _, err = s.ClaimAutomatic(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("review should reserve lane", err)
	}
	w, err := s.Preview(ctx, ids[0])
	if err != nil || w.Stage != "review" {
		t.Fatal(w, err)
	}
	w.Waiting = "No independent reviewer available"
	if _, err = s.ClaimReserved(ctx, w, time.Minute, true); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	id, err := s.Next(ctx, ids[0])
	if err != nil || id != ids[1] {
		t.Fatal(id, err)
	}
	if a, err := s.ClaimAutomatic(ctx, id, time.Minute); err != nil || a.Stage != "verifying" {
		t.Fatal(a, err)
	}
}

func TestExpiredClaimAccountWait(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "expire", "test", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	for range 3 {
		if _, err = s.Claim(ctx, w.ID, time.Minute); err != nil {
			t.Fatal(err)
		}
		if _, err = s.db.Exec(ctx, "UPDATE mw3_work SET expires=clock_timestamp() WHERE id=$1", w.ID); err != nil {
			t.Fatal(err)
		}
	}
	w, err = s.Preview(ctx, w.ID)
	if err != nil || w.Recoveries != 2 {
		t.Fatal(w, err)
	}
	w.Account = "disabled"
	a, err := s.ClaimReserved(ctx, w, time.Minute, true)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "waiting"}); err != nil {
		t.Fatal(err)
	}
	w, err = s.Preview(ctx, w.ID)
	if err != nil || w.Recoveries != 2 || w.Waiting == "" {
		t.Fatal(w, err)
	}
}

// A released reservation restores the full parked budget, including the
// conflict count. Without it a conflict-parked item claimed manually and
// released before launch would lose its parked state and gain a fresh
// automatic conflict budget without any new attempt running.
func TestReleasedReservationKeepsConflictBudget(t *testing.T) {
	ctx := t.Context()
	s, err := Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "conflictpark", "test", 0, 0)
	if err != nil {
		t.Fatal(err)
	}
	conflict := Result{Outcome: "conflict", Detail: "main conflicts"}
	// Created work is built first; the Builder pass queues a fresh candidate.
	a, err := s.ClaimAutomatic(ctx, w.ID, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Head: "h", Candidate: "c"}); err != nil {
		t.Fatal(err)
	}
	for i := 1; i <= 3; i++ {
		a, err = s.ClaimAutomatic(ctx, w.ID, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.Finish(ctx, a, conflict); err != nil {
			t.Fatal(err)
		}
		if i < 3 {
			// The Builder rebuilds between conflicts, so the next conflict is
			// a fresh verifying attempt.
			a, err = s.ClaimAutomatic(ctx, w.ID, time.Minute)
			if err != nil {
				t.Fatal(err)
			}
			if err = s.Finish(ctx, a, Result{Outcome: "passed", Base: "base", Head: "h", Candidate: "c"}); err != nil {
				t.Fatal(err)
			}
		}
	}
	w, err = s.Preview(ctx, w.ID)
	if err != nil || !w.Parked() || w.Conflicts != 3 {
		t.Fatal(w, err)
	}
	// A manual reservation of the parked item released before launch must
	// restore the conflict budget, exactly like failures and recoveries.
	w.Account = "bee"
	a, err = s.ClaimReserved(ctx, w, time.Minute, false)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "waiting"}); err != nil {
		t.Fatal(err)
	}
	w, err = s.Preview(ctx, w.ID)
	if err != nil || !w.Parked() || w.Conflicts != 3 || w.Waiting == "" {
		t.Fatal("released reservation lost the conflict budget", w, err)
	}
}

func TestRehearsalOrigin(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	b := Brief{Title: "A", Criteria: "B"}
	if _, err = s.Plan(ctx, "ordinary", []Brief{b}); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Rehearse(ctx, "ordinary", b, "commit", "base", "id"); err == nil {
		t.Fatal("accepted ordinary intake")
	}
	if _, err = s.Rehearse(ctx, "trial", b, "commit", "base", "id"); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Rehearse(ctx, "trial", b, "other", "base", "id"); err == nil {
		t.Fatal("reused different head")
	}
	if _, err = s.Plan(ctx, "trial", []Brief{b}); err == nil {
		t.Fatal("ordinary plan reused rehearsal")
	}
}

func TestQueueReasons(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("requires disposable database")
	}
	ctx := t.Context()
	s, err := Open(ctx, url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ids, err := s.Plan(ctx, "goal", []Brief{{Title: "A", Criteria: "a"}, {Title: "B", Criteria: "b", Needs: &[]int{}}})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []int64{ids[0], ids[1], ids[0]} {
		a, err := s.ClaimAutomatic(ctx, id, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.Finish(ctx, a, Result{Outcome: "passed", Head: "head", Candidate: "candidate", Base: "base"}); err != nil {
			t.Fatal(err)
		}
	}
	reason := func(compact bool) QueueReason {
		t.Helper()
		st, _, err := s.Dashboard(ctx, compact, "")
		if err != nil || len(st.Queue) != 1 || st.Queue[0].WorkID != ids[1] {
			t.Fatal(st.Queue, err)
		}
		return st.Queue[0]
	}
	if q := reason(true); q.Reason != "lane" || q.Blocker != ids[0] || q.BlockerStage != "review" {
		t.Fatal(q)
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	if q := reason(false); q.Reason != "paused" {
		t.Fatal(q)
	}
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	w, err := s.Preview(ctx, ids[0])
	if err != nil {
		t.Fatal(err)
	}
	w.Waiting = "No independent reviewer available"
	if _, err = s.ClaimReserved(ctx, w, time.Minute, true); !errors.Is(err, ErrBusy) {
		t.Fatal(err)
	}
	if q := reason(true); q.Reason != "next" || q.Blocker != 0 {
		t.Fatal(q)
	}
	if id, err := s.Next(ctx, ids[0]); err != nil || id != ids[1] {
		t.Fatal(id, err)
	}
}
