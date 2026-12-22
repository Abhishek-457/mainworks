package main

import (
	"context"
	"crypto/rand"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

// A blocked QA hold is prompted by the dedicated hold loop even while every
// worker is busy or between one-minute reviews, and drain still exits with
// LeadQA configured. Run with:
//   MW_REQUIRE_DATABASE_TESTS=1 go test ./cmd/mw -run TestSuperviseHolds -v
func TestSuperviseHoldsPromptsWithoutWorker(t *testing.T) {
	ctx := t.Context()
	s, err := ledger.Open(ctx, pgtest.URL(t), rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "Download button", "The download saves the invoice", 1, 0)
	if err != nil {
		t.Fatal(err)
	}
	pass := ledger.Result{Outcome: "passed", Base: "base", Head: "head"}
	for _, r := range []ledger.Result{pass, {Outcome: "passed", Base: "base", Candidate: "tested"}, pass} {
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
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "attention", Candidate: "tested", Attention: "Interactive QA was blocked. The preview never started"}); err != nil {
		t.Fatal(err)
	}
	held, err := s.Preview(ctx, w.ID)
	if err != nil || !held.Held() {
		t.Fatal(held, err)
	}

	// The adapter records each prompt on one line and answers wait.
	dir := t.TempDir()
	adapter := filepath.Join(dir, "lead-qa")
	script := "#!/bin/sh\ncat >> " + filepath.Join(dir, "prompts") + "\necho >> " + filepath.Join(dir, "prompts") + "\nprintf '%s' '{\"action\":\"wait\",\"diagnosis\":\"d\"}'\n"
	if err = os.WriteFile(adapter, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	prompts := func() int {
		data, _ := os.ReadFile(filepath.Join(dir, "prompts"))
		return strings.Count(string(data), "\n")
	}
	// Repo keeps the per-work lock files inside the test directory.
	p := runner.Project{LeadQA: adapter, Repo: filepath.Join(dir, "repo.git")}
	stop, cancel := context.WithCancel(ctx)
	done := make(chan struct{})
	go func() { defer close(done); superviseHolds(stop, p, s, 10*time.Millisecond) }()

	deadline := time.Now().Add(10 * time.Second)
	for {
		now, err := s.Preview(ctx, w.ID)
		if err != nil {
			t.Fatal(err)
		}
		if now.HoldSeen == now.HoldKey() && now.HoldAt == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the hold loop never recorded a Lead decision")
		}
		time.Sleep(10 * time.Millisecond)
	}
	cancel()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("the hold loop did not stop")
	}
	after, err := s.Preview(ctx, w.ID)
	if err != nil || after.Attention == "" || prompts() != 1 {
		t.Fatal("investigation changed the hold or asked twice", after, prompts(), err)
	}

	// Drain: the hold loop stops as soon as the workers finish, so mw drain
	// exits with LeadQA configured. Its final pass never re-asks a decided hold.
	finished := make(chan struct{})
	go func() { defer close(finished); superviseWhile(ctx, p, s, time.Hour, true, func() {}) }()
	select {
	case <-finished:
	case <-time.After(5 * time.Second):
		t.Fatal("drain did not exit with LeadQA configured")
	}
	if prompts() != 1 {
		t.Fatal("drain asked about a decided hold again", prompts())
	}
}
