package ledger

import (
	"crypto/rand"
	"errors"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

func TestResolveAttention(t *testing.T) {
	ctx := t.Context()
	s, err := Open(ctx, pgtest.URL(t), rand.Text())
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
	w, err := s.Create(ctx, "invoice button", "saves the invoice", 1, 0)
	must(err)
	for _, r := range []Result{{Outcome: "passed", Base: "base", Head: "head"}, {Outcome: "passed", Base: "base", Candidate: "tested"}, {Outcome: "passed"}} {
		a, err := s.Claim(ctx, w.ID, time.Minute)
		must(err)
		must(s.Finish(ctx, a, r))
	}
	w, err = s.Preview(ctx, w.ID)
	must(err)
	if err = s.ResolveAttention(ctx, w.ID, w.Epoch, "Nothing held"); !errors.Is(err, ErrStale) {
		t.Fatal("resolved work that was not held", err)
	}
	a, err := s.Claim(ctx, w.ID, time.Minute)
	must(err)
	if a.Stage != "validation" {
		t.Fatal(a.Work)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "attention", Candidate: "tested"}); err == nil {
		t.Fatal("held without an instruction")
	}
	hold := Result{Outcome: "attention", Candidate: "tested", Attention: "Interactive QA was unavailable. Run mw qa-retry", Detail: "wrapper exit 3"}
	must(s.Finish(ctx, a, hold))
	must(s.Finish(ctx, a, hold))
	held, err := s.Preview(ctx, w.ID)
	if err != nil || held.Stage != "validation" || held.Attention != hold.Attention || held.Candidate != "tested" {
		t.Fatal(held, err)
	}
	if _, err = s.Claim(ctx, w.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("claimed held work", err)
	}
	if _, err = s.ClaimAutomatic(ctx, w.ID, time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("dispatched held work", err)
	}
	if id, err := s.Next(ctx); err != nil || id != 0 {
		t.Fatal("held work is next", id, err)
	}
	if err = s.ResolveAttention(ctx, w.ID, held.Epoch-1, "Restarted the preview"); !errors.Is(err, ErrStale) {
		t.Fatal("stale decision accepted", err)
	}
	if err = s.ResolveAttention(ctx, w.ID, held.Epoch, "  "); err == nil {
		t.Fatal("accepted an empty note")
	}
	must(s.ResolveAttention(ctx, w.ID, held.Epoch, "Restarted the preview"))
	if err = s.ResolveAttention(ctx, w.ID, held.Epoch, "Again"); !errors.Is(err, ErrStale) {
		t.Fatal("repeated decision accepted", err)
	}
	got, err := s.Preview(ctx, w.ID)
	if err != nil || got.Attention != "" || got.Stage != "validation" || got.Epoch != held.Epoch+1 || got.Candidate != "tested" {
		t.Fatal(got, err)
	}
	st, err := s.State(ctx)
	must(err)
	last := st.Events[len(st.Events)-1]
	if last.Actor != "Operator" || last.Action != "attention-resolved" || last.Detail != "Restarted the preview" {
		t.Fatal("missing audit event", last)
	}
	shared, _, err := s.Dashboard(ctx, false, "")
	if err != nil || shared.Events[len(shared.Events)-1].Detail != "" {
		t.Fatal("note exposed on the shared dashboard", err)
	}
	again, err := s.Claim(ctx, w.ID, time.Minute)
	if err != nil || again.Stage != "validation" || again.Candidate != "tested" {
		t.Fatal("validation does not rerun", again.Work, err)
	}
}

// A held member cannot keep its shared candidate or block its siblings.
func TestAttentionDissolvesSharedCandidate(t *testing.T) {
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
	for _, id := range []int64{ids[0], ids[0], ids[1]} {
		a, err := s.Claim(ctx, id, time.Minute)
		must(err)
		must(s.Finish(ctx, a, pass))
	}
	held, err := s.Claim(ctx, ids[1], time.Minute)
	must(err)
	if held.Stage != "validation" || held.Group == "" {
		t.Fatal(held.Work)
	}
	must(s.Finish(ctx, held, Result{Outcome: "attention", Candidate: "combined", Attention: "Interactive QA was blocked"}))
	other, err := s.Preview(ctx, ids[0])
	if err != nil || other.Stage != "queued" || other.Group != "" || other.Candidate != "" || other.Isolated || other.Failures != 0 {
		t.Fatal("sibling kept the shared candidate", other, err)
	}
	w, err := s.Preview(ctx, ids[1])
	if err != nil || w.Stage != "queued" || !w.Isolated || w.Group != "" || w.Candidate != "" || w.Attention == "" {
		t.Fatal(w, err)
	}
	if _, err = s.Claim(ctx, ids[1], time.Minute); !errors.Is(err, ErrBusy) {
		t.Fatal("claimed held work", err)
	}
	must(s.ResolveAttention(ctx, ids[1], w.Epoch, "Fixed the preview"))
	again, err := s.Claim(ctx, ids[1], time.Minute)
	if err != nil || again.Stage != "verifying" || again.Group != "" {
		t.Fatal("held member did not rerun alone", again.Work, err)
	}
}
