package runner

import (
	"context"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// The trusted reviewer launcher contract at the stage boundary: only exit 0
// lets a review pass and reach candidate validation. Exit 1 records the
// reviewer's own rejection and never passes, and exit 75 — including the
// inconclusive outcome for a reviewer reply whose verdict contradicts its
// own blocking findings (Mainworks #6059) — is a retry that never approves,
// never silently turns an approval into a rejection, and never charges
// builder rework. See scripts/review_reply.py, scripts/review-launcher and
// v3/tests/review-launcher.py, which reproduce the contradictory #6059
// approval offline.
func TestReviewLauncherExitContract(t *testing.T) {
	p, _ := fixture(t)
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	seed := filepath.Join(t.TempDir(), "seed")
	if out, err := exec.Command("git", "clone", "-q", p.Repo, seed).CombinedOutput(); err != nil {
		t.Fatalf("%s %v", out, err)
	}
	if out, err := exec.Command("git", "-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "candidate").CombinedOutput(); err != nil {
		t.Fatalf("%s %v", out, err)
	}
	head, err := gitops.Submit(ctx, p.Repo, seed, base)
	if err != nil {
		t.Fatal(err)
	}
	a := ledger.Assignment{Work: ledger.Work{ID: 4711, Stage: "review", Base: base, Head: head, Candidate: head}}
	a.TestReport = "all checks passed"

	// Exit 75, as the launcher ends a launch with an unresolved internal
	// conflict between an approve verdict and blocking findings: no
	// verdict, nothing approved, and no path to validation.
	p.Review = "exit 75"
	r := ledger.Result{Outcome: "retry"}
	if err := p.execute(ctx, a, &r); err == nil || r.Outcome != "retry" {
		t.Fatalf("exit 75 must stay a retry: %v %+v", err, r)
	}

	// The adapter-unavailable case shares the exit code and the guarantee.
	r = ledger.Result{Outcome: "retry"}
	if err := p.execute(ctx, a, &r); err == nil || r.Outcome != "retry" {
		t.Fatalf("unavailable adapter must stay a retry: %v %+v", err, r)
	}

	// Exit 0 is the only path that returns nil, which is the only path the
	// step maps to a passed review and candidate validation.
	p.Review = "exit 0"
	r = ledger.Result{Outcome: "retry"}
	if err := p.execute(ctx, a, &r); err != nil {
		t.Fatalf("exit 0 must pass the review: %v %+v", err, r)
	}
	if r.Outcome == "failed" {
		t.Fatalf("exit 0 must not fail: %+v", r)
	}

	// Exit 1 records the reviewer's own rejection for the attempt log and
	// never passes.
	p.Review = `echo "Reviewer rejected: the permission check is gone"; exit 1`
	r = ledger.Result{Outcome: "retry"}
	if err := p.execute(ctx, a, &r); err == nil || r.Outcome != "failed" {
		t.Fatalf("exit 1 must fail and never pass: %v %+v", err, r)
	}
}
