package ledger

import (
	"crypto/rand"
	"errors"
	"fmt"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

func queuedStore(t *testing.T, solo ...bool) (*Store, []int64, func(error)) {
	t.Helper()
	url := pgtest.URL(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(t.Context(), url, rand.Text())
	must(err)
	t.Cleanup(s.Close)
	var ids []int64
	for i, alone := range solo {
		priority := 1
		if i == 3 {
			priority = 0
		}
		w, err := s.CreateBrief(t.Context(), Brief{Title: fmt.Sprint("item ", i), Criteria: "independent", Priority: priority, Solo: alone})
		must(err)
		a, err := s.Claim(t.Context(), w.ID, time.Minute)
		must(err)
		must(s.Finish(t.Context(), a, Result{Outcome: "passed", Base: "base", Head: fmt.Sprint("head", i)}))
		ids = append(ids, w.ID)
	}
	return s, ids, must
}

func TestBatchMembership(t *testing.T) {
	s, ids, must := queuedStore(t, false, false, true, false, false)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 3)
	if err != nil || len(members) != 2 || members[0].ID != ids[3] || members[1].ID != ids[1] || members[0].Group == "" {
		t.Fatal("expected priority order without solo work", members, err)
	}
	if again, err := s.JoinBatch(ctx, lead, time.Minute, 3); err != nil || len(again) != 0 {
		t.Fatal("formed a second group", again, err)
	}
	if _, err = s.ClaimAutomatic(ctx, ids[4], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("overtook the shared candidate", err)
	}
	must(s.Finish(ctx, members[0], Result{Outcome: "isolate", Detail: "conflict"}))
	w, err := s.Preview(ctx, ids[3])
	if err != nil || w.Stage != "queued" || !w.Isolated || w.Group != "" || w.Failures != 0 {
		t.Fatal(w, err)
	}
	must(s.Finish(ctx, lead, Result{Outcome: "retry"}))
	must(s.Finish(ctx, members[1], Result{Outcome: "retry"}))
	w, err = s.Preview(ctx, ids[1])
	if err != nil || w.Stage != "queued" || w.Isolated || w.Group != "" || w.Retries != 1 {
		t.Fatal("transient fault isolated the member", w, err)
	}
	alone, err := s.ClaimAutomatic(ctx, ids[3], time.Minute)
	must(err)
	if more, err := s.JoinBatch(ctx, alone, time.Minute, 3); err != nil || len(more) != 0 {
		t.Fatal("isolated item formed a group", more, err)
	}
}

func TestGroupFailureIsolatesMembers(t *testing.T) {
	s, ids, must := queuedStore(t, false, false)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 4)
	if err != nil || len(members) != 1 {
		t.Fatal(members, err)
	}
	pass := Result{Outcome: "passed", Base: "base", Candidate: "combined"}
	must(s.Finish(ctx, lead, pass))
	must(s.Finish(ctx, members[0], pass))
	for range 2 {
		a, err := s.Claim(ctx, ids[0], time.Minute)
		must(err)
		must(s.Finish(ctx, a, pass))
	}
	if _, err = s.Claim(ctx, ids[0], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("merged before every member passed", err)
	}
	a, err := s.Claim(ctx, ids[1], time.Minute)
	must(err)
	must(s.Finish(ctx, a, Result{Outcome: "failed", Detail: "finding"}))
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "queued" || !w.Isolated || w.Group != "" || w.Candidate != "" || w.Failures != 0 {
			t.Fatal("expected isolation without blame", w, err)
		}
	}
}

func TestRecoveredMemberDissolvesGroup(t *testing.T) {
	s, ids, must := queuedStore(t, false, false, false)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 4)
	if err != nil || len(members) != 2 || members[1].ID != ids[2] {
		t.Fatal(members, err)
	}
	// The lead records the shared Test Runner pass, then the process dies.
	pass := Result{Outcome: "passed", Base: "base", Candidate: "combined"}
	must(s.Finish(ctx, lead, pass))
	_, err = s.db.Exec(ctx, "UPDATE mw3_work SET expires=clock_timestamp() WHERE id=ANY($1)", ids[1:])
	must(err)
	recovered, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	must(err)
	if recovered.Stage != "verifying" || recovered.Group != "" {
		t.Fatal("recovered into the shared run", recovered.Work)
	}
	for _, id := range []int64{ids[0], ids[2]} {
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "queued" || w.Group != "" || w.Candidate != "" || w.Isolated || w.Failures != 0 {
			t.Fatal("member kept the shared candidate", w, err)
		}
	}
	if err = s.Finish(ctx, members[1], pass); !errors.Is(err, ErrStale) {
		t.Fatal("dissolved member recorded a verdict", err)
	}
	must(s.Finish(ctx, recovered, Result{Outcome: "passed", Base: "base", Candidate: "alone"}))
	w, err := s.Preview(ctx, ids[1])
	if err != nil || w.Stage != "review" || w.Candidate != "alone" || w.Group != "" {
		t.Fatal(w, err)
	}
}

func TestGroupDeployLeasesMembers(t *testing.T) {
	s, ids, must := queuedStore(t, false, false)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 4)
	if err != nil || len(members) != 1 {
		t.Fatal(members, err)
	}
	pass := Result{Outcome: "passed", Base: "base", Candidate: "combined"}
	must(s.Finish(ctx, lead, pass))
	must(s.Finish(ctx, members[0], pass))
	for _, id := range ids {
		for range 2 {
			a, err := s.Claim(ctx, id, time.Minute)
			must(err)
			must(s.Finish(ctx, a, pass))
		}
	}
	publish, err := s.Claim(ctx, ids[0], time.Minute)
	must(err)
	must(s.Finish(ctx, publish, Result{Outcome: "passed", Detail: "published"}))
	leased := func(id int64) bool {
		t.Helper()
		work, err := s.FollowUp(ctx)
		must(err)
		for _, w := range work {
			if w.ID == id {
				return w.Expires != nil && w.Expires.After(time.Now())
			}
		}
		t.Fatal("missing work", id)
		return false
	}
	for attempt := range 2 {
		deploy, err := s.Claim(ctx, ids[0], time.Minute)
		must(err)
		if deploy.Stage != "merged" || len(deploy.Members) != 1 || deploy.Members[0].ID != ids[1] || !leased(ids[1]) {
			t.Fatal("deployment does not hold the group", deploy.Work, deploy.Members)
		}
		if _, err = s.Claim(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
			t.Fatal("second deployer claimed a member", err)
		}
		if attempt == 0 {
			must(s.Finish(ctx, deploy, Result{Outcome: "retry", Detail: "outage"}))
			if leased(ids[1]) {
				t.Fatal("unfinished deployment kept the member leased")
			}
			continue
		}
		must(s.Finish(ctx, deploy, Result{Outcome: "passed", Detail: "deployed"}))
	}
	for _, id := range ids {
		w, err := s.Preview(ctx, id)
		if err != nil || w.Stage != "released" || w.Candidate != "combined" || w.Owner != "" {
			t.Fatal(w, err)
		}
	}
	if leased(ids[1]) {
		t.Fatal("released member kept a lease")
	}
}

// Repairs, source-check work and different Builder histories never share a
// candidate, and repair or source-check work never leads a group.
func TestBatchKeepsSpecialWorkApart(t *testing.T) {
	s, ids, must := queuedStore(t, false, false, false, false, false, false, false)
	ctx := t.Context()
	set := func(id int64, field, value string) {
		t.Helper()
		_, err := s.db.Exec(ctx, "UPDATE mw3_work SET body=jsonb_set(body,$2::text[],$3::text::jsonb) WHERE id=$1", id, []string{field}, value)
		must(err)
	}
	for i, id := range ids {
		if i != 1 {
			set(id, "builders", `["alice"]`)
		}
	}
	set(ids[1], "builders", `["alice","bob"]`)
	set(ids[2], "repairs", "1")
	set(ids[3], "source_checks", `["legacy"]`)
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 3)
	if err != nil || len(members) != 2 || members[0].ID != ids[4] || members[1].ID != ids[5] {
		t.Fatal("expected only native work with the same Builder history", members, err)
	}
	for _, a := range append([]Assignment{lead}, members...) {
		must(s.Finish(ctx, a, Result{Outcome: "retry"}))
	}
	for _, id := range ids[2:4] {
		alone, err := s.ClaimAutomatic(ctx, id, time.Minute)
		must(err)
		if more, err := s.JoinBatch(ctx, alone, time.Minute, 3); err != nil || len(more) != 0 {
			t.Fatal("repair or source-check work led a group", id, more, err)
		}
		must(s.Finish(ctx, alone, Result{Outcome: "retry"}))
	}
}

// A verified baseline, then two batched changes. One passes its live check,
// the other fails and the deployment rolls back to the baseline once.
func TestGroupRollbackRechecksMembers(t *testing.T) {
	s, ids, must := queuedStore(t, false, false, false)
	s.RepairLive = true
	ctx := t.Context()
	step := func(id int64, r Result) Assignment {
		t.Helper()
		a, err := s.Claim(ctx, id, time.Minute)
		must(err)
		must(s.Finish(ctx, a, r))
		return a
	}
	pass := Result{Outcome: "passed"}
	step(ids[2], Result{Outcome: "passed", Base: "base", Candidate: "baseline"})
	for range 5 {
		step(ids[2], pass)
	}
	if w, err := s.Preview(ctx, ids[2]); err != nil || w.Stage != "live" {
		t.Fatal("missing baseline", w, err)
	}
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 4)
	if err != nil || len(members) != 1 || members[0].ID != ids[1] {
		t.Fatal(members, err)
	}
	shared := Result{Outcome: "passed", Base: "base", Candidate: "combined"}
	must(s.Finish(ctx, lead, shared))
	must(s.Finish(ctx, members[0], shared))
	for _, id := range ids[:2] {
		step(id, pass)
		step(id, pass)
	}
	step(ids[0], pass)
	if deploy := step(ids[0], pass); deploy.Stage != "merged" || len(deploy.Members) != 1 {
		t.Fatal("expected one shared deployment", deploy.Work, deploy.Members)
	}
	if a := step(ids[0], pass); a.Stage != "released" || a.LastLive != "baseline" {
		t.Fatal(a.Work, a.LastLive)
	}
	failed, err := s.Claim(ctx, ids[1], time.Minute)
	must(err)
	if failed.Stage != "released" || failed.LastLive != "baseline" {
		t.Fatal("wrong rollback target", failed.Work, failed.LastLive)
	}
	must(s.Finish(ctx, failed, Result{Outcome: "failed", Detail: "broken", RolledBack: true}))
	w, err := s.Preview(ctx, ids[0])
	if err != nil || w.Stage != "released" || !w.Recheck || w.After != ids[1] || w.Candidate != "combined" || w.Group != "" {
		t.Fatal("rolled-back member stayed live", w, err)
	}
	if w, err = s.Preview(ctx, ids[1]); err != nil || w.Stage != "rework" || w.Repairs != 1 {
		t.Fatal(w, err)
	}
	if _, err = s.Claim(ctx, ids[0], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("rolled-back member checked live again before the repair", err)
	}
	dependent, err := s.CreateBrief(ctx, Brief{Title: "dependent", Criteria: "needs the first change"})
	must(err)
	_, err = s.db.Exec(ctx, "UPDATE mw3_work SET body=jsonb_set(body,'{needs}',$2::text::jsonb) WHERE id=$1", dependent.ID, fmt.Sprintf("[%d]", ids[0]))
	must(err)
	if _, err = s.Claim(ctx, dependent.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("rolled-back member satisfied a dependency", err)
	}
	// Repair on current main. The waiting member does not hold the release.
	step(ids[1], Result{Outcome: "passed", Base: "combined", Head: "repair"})
	step(ids[1], Result{Outcome: "passed", Base: "combined", Candidate: "repaired"})
	for range 4 {
		step(ids[1], pass)
	}
	if a := step(ids[1], pass); a.Stage != "released" || a.LastLive != "baseline" {
		t.Fatal("chose a partly verified release", a.Work, a.LastLive)
	}
	w, err = s.Preview(ctx, ids[0])
	if err != nil || w.Stage != "released" || w.Recheck || w.Candidate != "repaired" {
		t.Fatal("member was not rechecked after repair", w, err)
	}
	if a := step(ids[0], pass); a.LastLive != "baseline" {
		t.Fatal(a.LastLive)
	}
	for _, id := range ids {
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != "live" {
			t.Fatal(w, err)
		}
	}
	if _, err = s.Claim(ctx, dependent.ID, time.Minute); err != nil {
		t.Fatal("dependency not restored", err)
	}
	state, err := s.State(ctx)
	must(err)
	live, rolled := 0, 0
	for _, e := range state.Events {
		if e.WorkID != ids[0] {
			continue
		}
		if e.Action == "passed" && e.Stage == "live" {
			live++
		}
		if e.Action == "rolled-back" {
			rolled++
		}
	}
	if live != 2 || rolled != 1 {
		t.Fatal("lost per-item history", live, rolled)
	}
}

// Dissolving a group ends a member's Code Reviewer assignment. The requeued
// member keeps no owner, account, harness or model from that assignment.
func TestDissolveClearsAgentLabels(t *testing.T) {
	s, ids, must := queuedStore(t, false, false)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	members, err := s.JoinBatch(ctx, lead, time.Minute, 4)
	if err != nil || len(members) != 1 {
		t.Fatal(members, err)
	}
	pass := Result{Outcome: "passed", Base: "base", Candidate: "combined"}
	must(s.Finish(ctx, lead, pass))
	must(s.Finish(ctx, members[0], pass))
	w, err := s.Preview(ctx, ids[1])
	must(err)
	w.Account, w.Harness, w.Model = "gold", "codex", "gpt-5"
	review, err := s.ClaimReserved(ctx, w, time.Minute, false)
	must(err)
	if review.Stage != "review" || review.Harness != "codex" || review.Model != "gpt-5" {
		t.Fatal("reviewer labels not recorded", review.Work)
	}
	if held, err := s.Preview(ctx, ids[1]); err != nil || held.Harness != "codex" || held.Model != "gpt-5" {
		t.Fatal(held, err)
	}
	a, err := s.Claim(ctx, ids[0], time.Minute)
	must(err)
	must(s.Finish(ctx, a, Result{Outcome: "failed", Detail: "finding"}))
	w, err = s.Preview(ctx, ids[1])
	if err != nil || w.Stage != "queued" || w.Group != "" || w.Owner != "" || w.Account != "" || w.Harness != "" || w.Model != "" {
		t.Fatal("requeued member kept assignment labels", w, err)
	}
	pub, _, err := s.Dashboard(ctx, false, "")
	must(err)
	for _, item := range pub.Work {
		if item.ID == ids[1] && (item.Harness != "" || item.Model != "") {
			t.Fatal("dashboard shows stale labels", item)
		}
	}
}
