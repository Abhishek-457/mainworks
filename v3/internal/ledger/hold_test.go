package ledger

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

// Run with MW_REQUIRE_DATABASE_TESTS=1 go test ./internal/ledger -run TestHold -v

// holdStore drives one item to a validation attention hold.
func holdStore(t *testing.T) (*Store, Work) {
	t.Helper()
	ctx := t.Context()
	s, err := Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	w, err := s.Create(ctx, "Details toggle", "Opening details shows them", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	pass := Result{Outcome: "passed", Base: "base", Head: "head"}
	for _, r := range []Result{pass, {Outcome: "passed", Base: "base", Candidate: "tested"}, pass} {
		a, err := s.Claim(ctx, w.ID, time.Minute)
		if err != nil {
			t.Fatal(err)
		}
		if err = s.Finish(ctx, a, r); err != nil {
			t.Fatal(err)
		}
	}
	a, err := s.Claim(ctx, w.ID, time.Minute)
	if err != nil || a.Stage != "validation" {
		t.Fatal(a.Work, err)
	}
	hold := Result{Outcome: "attention", Candidate: "tested", Attention: "Interactive QA was blocked. The preview never started", Detail: "wrapper exit 3"}
	if err = s.Finish(ctx, a, hold); err != nil {
		t.Fatal(err)
	}
	held, err := s.Preview(ctx, w.ID)
	if err != nil || !held.Held() {
		t.Fatal(held, err)
	}
	return s, held
}

func TestHoldInvestigationLifecycle(t *testing.T) {
	ctx := t.Context()
	s, held := holdStore(t)
	candidates, err := s.HoldCandidates(ctx)
	if err != nil || len(candidates) != 1 || candidates[0].ID != held.ID || !candidates[0].NeedsHoldReview(time.Now()) {
		t.Fatal(candidates, err)
	}
	if path, files, err := s.HoldEvidence(ctx, held.ID); err != nil || path != "" || len(files) != 0 {
		t.Fatal("unexpected evidence", path, files, err)
	}
	if prior, err := s.HoldPrior(ctx, held.ID); err != nil || len(prior) != 0 {
		t.Fatal(prior, err)
	}
	if note := s.NoteHold(ctx, held); !strings.HasPrefix(note, "Not investigated yet") {
		t.Fatal(note)
	}
	// Exactly one claim wins per work and hold.
	claimed, err := s.ClaimHold(ctx, held.ID)
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.ClaimHold(ctx, held.ID); !errors.Is(err, ErrStale) {
		t.Fatal("second claim won", err)
	}
	if now, err := s.Preview(ctx, held.ID); err != nil || !now.HoldClaimed(time.Now()) || now.NeedsHoldReview(time.Now()) {
		t.Fatal("claim not recorded", now, err)
	}
	// Decisions about a changed item are stale and leave the hold alone.
	stale := claimed
	stale.Epoch++
	if err = s.LeadHold(ctx, stale, HoldDecision{Action: "wait", Diagnosis: "no"}); !errors.Is(err, ErrStale) {
		t.Fatal("stale epoch accepted", err)
	}
	stale = claimed
	stale.Candidate = "moved"
	if err = s.LeadHold(ctx, stale, HoldDecision{Action: "repair", Diagnosis: "no", RepairTitle: "t", RepairCriteria: "c"}); !errors.Is(err, ErrStale) {
		t.Fatal("stale candidate accepted", err)
	}
	for _, bad := range []HoldDecision{{Action: "wait", Diagnosis: "  "}, {Action: "retry", Diagnosis: "d"}, {Action: "approve", Diagnosis: "d"}, {Action: "repair", Diagnosis: "d"}} {
		if err = s.LeadHold(ctx, claimed, bad); !errors.Is(err, ErrHoldAnswer) {
			t.Fatal("accepted", bad, err)
		}
	}
	if _, err = DecodeHoldDecision([]byte(`{"action":"wait","diagnosis":"d","approve":true}`)); !errors.Is(err, ErrHoldAnswer) {
		t.Fatal("unknown field accepted")
	}
	if _, err = DecodeHoldDecision([]byte(`{"action":"wait","diagnosis":"d"} retry`)); !errors.Is(err, ErrHoldAnswer) {
		t.Fatal("extra output accepted")
	}
	// Wait records the diagnosis privately and keeps the hold.
	if err = s.LeadHold(ctx, claimed, HoldDecision{Action: "wait", Diagnosis: "Preview server is not installed"}); err != nil {
		t.Fatal(err)
	}
	after, err := s.Preview(ctx, held.ID)
	if err != nil || after.Attention == "" || after.Stage != "validation" || after.Epoch != held.Epoch || after.NeedsHoldReview(time.Now()) {
		t.Fatal("wait changed the hold", after, err)
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	last := st.Events[len(st.Events)-1]
	if last.Actor != "Lead" || last.Action != "hold-waiting" || !strings.Contains(last.Detail, "Preview server is not installed") {
		t.Fatal("diagnosis not recorded", last)
	}
	// The decision event carries the current time, not the hold's origin.
	if last.At.Before(after.Updated.Add(-time.Minute)) {
		t.Fatal("decision event has a stale timestamp", last.At, after.Updated)
	}
	shared, _, err := s.Dashboard(ctx, false, "")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range shared.Events {
		if strings.Contains(e.Detail+e.Summary, "Preview server") {
			t.Fatal("diagnosis exposed on the shared dashboard", e)
		}
	}
	// A decided hold is never claimed again, also after a restart.
	if _, err = s.ClaimHold(ctx, held.ID); !errors.Is(err, ErrStale) {
		t.Fatal("decided hold claimed again", err)
	}
	if note := s.NoteHold(ctx, after); !strings.Contains(note, "Preview server is not installed") || !strings.Contains(note, "mw qa-retry") {
		t.Fatal(note)
	}
}

func TestHoldRepairDedupAndRecheck(t *testing.T) {
	ctx := t.Context()
	s, held := holdStore(t)
	claimed, err := s.ClaimHold(ctx, held.ID)
	if err != nil {
		t.Fatal(err)
	}
	decision := HoldDecision{Action: "repair", Diagnosis: "Missing preview fixture", RepairTitle: "Install the preview fixture", RepairCriteria: "The preview fixture serves any candidate"}
	if err = s.LeadHold(ctx, claimed, decision); err != nil {
		t.Fatal(err)
	}
	// A replayed decision cannot commission a second repair.
	if err = s.LeadHold(ctx, claimed, decision); !errors.Is(err, ErrStale) {
		t.Fatal("replayed decision accepted", err)
	}
	after, err := s.Preview(ctx, held.ID)
	if err != nil || after.HoldRepair == 0 || after.Attention == "" || after.Epoch != held.Epoch {
		t.Fatal("repair not linked", after, err)
	}
	repair, err := s.Preview(ctx, after.HoldRepair)
	if err != nil || repair.Stage != "ready" || repair.Title != decision.RepairTitle {
		t.Fatal(repair, err)
	}
	if note := s.NoteHold(ctx, after); !strings.Contains(note, "rechecks only after the repair verifies live") {
		t.Fatal(note)
	}
	if err = s.RecheckHold(ctx, after, "too early"); err == nil || errors.Is(err, ErrStale) {
		t.Fatal("rechecked before the repair verified live", err)
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	repairs := 0
	for _, w := range st.Work {
		if w.Title == decision.RepairTitle {
			repairs++
		}
	}
	if repairs != 1 {
		t.Fatal("duplicate repair commissioned", repairs)
	}
	// The repair passes every gate to live. Nothing approves the held item.
	pass := Result{Outcome: "passed", Base: "base", Head: "fix"}
	for _, r := range []Result{pass, {Outcome: "passed", Base: "base", Candidate: "fixed"}, pass, pass, pass, pass, pass} {
		a, err := s.Claim(ctx, repair.ID, time.Minute)
		if err != nil {
			t.Fatal(a.Work, err)
		}
		if err = s.Finish(ctx, a, r); err != nil {
			t.Fatal(err)
		}
	}
	if done, err := s.Preview(ctx, repair.ID); err != nil || done.Stage != "live" {
		t.Fatal(done, err)
	}
	stale := after
	stale.Epoch--
	if err = s.RecheckHold(ctx, stale, "wrong epoch"); !errors.Is(err, ErrStale) {
		t.Fatal("stale recheck accepted", err)
	}
	if err = s.RecheckHold(ctx, after, "Fixture installed and verified live"); err != nil {
		t.Fatal(err)
	}
	rechecked, err := s.Preview(ctx, held.ID)
	if err != nil || rechecked.Attention != "" || rechecked.Stage != "validation" || rechecked.Candidate != "tested" || rechecked.Epoch != after.Epoch+1 || rechecked.HoldRepair != 0 {
		t.Fatal("recheck did not clear the hold", rechecked, err)
	}
	// The held stage reruns in full. A blocked rerun holds again and is a new hold.
	a, err := s.Claim(ctx, held.ID, time.Minute)
	if err != nil || a.Stage != "validation" || a.Candidate != "tested" {
		t.Fatal(a.Work, err)
	}
	if err = s.Finish(ctx, a, Result{Outcome: "attention", Candidate: "tested", Attention: "Interactive QA was blocked again"}); err != nil {
		t.Fatal(err)
	}
	again, err := s.Preview(ctx, held.ID)
	if err != nil || again.Stage != "validation" || !again.NeedsHoldReview(time.Now()) {
		t.Fatal(again, err)
	}
}

func TestHoldReleaseAndExpiry(t *testing.T) {
	ctx := t.Context()
	s, held := holdStore(t)
	claimed, err := s.ClaimHold(ctx, held.ID)
	if err != nil {
		t.Fatal(err)
	}
	// A lost investigation expires so the hold is asked about again.
	old := time.Now().Add(-holdClaim - time.Minute)
	lost := claimed
	lost.HoldAt = &old
	if lost.HoldClaimed(time.Now()) || !lost.NeedsHoldReview(time.Now()) {
		t.Fatal("an expired claim still blocks the hold")
	}
	if err = s.ReleaseHold(ctx, held.ID); err != nil {
		t.Fatal(err)
	}
	released, err := s.Preview(ctx, held.ID)
	if err != nil || released.HoldSeen != "" || released.HoldAt != nil || !released.NeedsHoldReview(time.Now()) {
		t.Fatal("release did not reopen the hold", released, err)
	}
	if _, err = s.ClaimHold(ctx, held.ID); err != nil {
		t.Fatal("released hold cannot be claimed", err)
	}
}

func TestHoldUnavailableAdapter(t *testing.T) {
	ctx := t.Context()
	s, held := holdStore(t)
	if _, err := s.ClaimHold(ctx, held.ID); err != nil {
		t.Fatal(err)
	}
	// An adapter that cannot decide records a fixed reason and backs off.
	if err := s.FailHold(ctx, held.ID, "The Lead QA adapter exited with status 3."); err != nil {
		t.Fatal(err)
	}
	after, err := s.Preview(ctx, held.ID)
	if err != nil || after.Attention == "" || after.HoldFailures != 1 || after.HoldRetryAt == nil || after.HoldSeen != "" {
		t.Fatal("failed investigation not recorded", after, err)
	}
	if after.NeedsHoldReview(time.Now()) || !after.NeedsHoldReview(after.HoldRetryAt.Add(time.Second)) {
		t.Fatal("no backoff after a failed investigation")
	}
	if _, err = s.ClaimHold(ctx, held.ID); !errors.Is(err, ErrStale) {
		t.Fatal("claimed during the backoff", err)
	}
	if HoldBackoff(1) != 10*time.Second || HoldBackoff(2) != 20*time.Second || HoldBackoff(40) != time.Hour {
		t.Fatal("backoff", HoldBackoff(1), HoldBackoff(2), HoldBackoff(40))
	}
	note := s.NoteHold(ctx, after)
	if !strings.Contains(note, "exited with status 3") || !strings.Contains(note, "mw qa-retry") {
		t.Fatal("mw attention hides the adapter failure", note)
	}
	// The reason stays off the shared dashboard.
	shared, _, err := s.Dashboard(ctx, false, "")
	if err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(shared)
	if err != nil || strings.Contains(string(data), "status 3") || strings.Contains(string(data), "hold_issue") {
		t.Fatal("hold issue published", string(data), err)
	}
	// After the backoff a claim clears the issue and a decision resets the failures.
	past, _ := json.Marshal(time.Now().Add(-time.Second))
	if _, err = s.db.Exec(ctx, "UPDATE mw3_work SET body=jsonb_set(body,'{hold_retry_at}',$2::text::jsonb) WHERE id=$1", held.ID, string(past)); err != nil {
		t.Fatal(err)
	}
	claimed, err := s.ClaimHold(ctx, held.ID)
	if err != nil || claimed.HoldIssue != "" {
		t.Fatal("hold with a recorded issue cannot be claimed again", claimed, err)
	}
	if err = s.LeadHold(ctx, claimed, HoldDecision{Action: "wait", Diagnosis: "Fixture missing"}); err != nil {
		t.Fatal(err)
	}
	done, err := s.Preview(ctx, held.ID)
	if err != nil || done.HoldIssue != "" || done.HoldFailures != 0 || done.HoldRetryAt != nil {
		t.Fatal("decision left a failure behind", done, err)
	}
}
