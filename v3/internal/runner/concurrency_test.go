package runner

import (
	"context"
	"errors"
	"os"
	"syscall"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func TestWorkLockSurvivesCleanup(t *testing.T) {
	p, _ := fixture(t)
	lock, err := p.lockWork(1)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err = os.MkdirAll(p.recovery(1), 0700); err != nil {
		t.Fatal(err)
	}
	if err = os.RemoveAll(p.recovery(1)); err != nil {
		t.Fatal(err)
	}
	if _, err = p.lockWork(1); !errors.Is(err, syscall.EWOULDBLOCK) {
		t.Fatalf("cleanup dropped lock: %v", err)
	}
	other, err := p.lockWork(2)
	if err != nil {
		t.Fatal(err)
	}
	other.Close()
}

func TestExpiredBuilderStillOwnsCheckout(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	p, key := fixture(t)
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "Build", "Keep partial edits", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := p.lockWork(w.ID)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	a, err := s.Claim(ctx, w.ID, time.Millisecond)
	if err != nil {
		t.Fatal(err)
	}
	time.Sleep(5 * time.Millisecond)
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "retry"}); !errors.Is(err, ledger.ErrStale) {
		t.Fatal(err)
	}
	for _, step := range []func(context.Context, *ledger.Store, int64) (ledger.Result, error){p.Step, p.Automatic} {
		if _, err = step(ctx, s, w.ID); !errors.Is(err, syscall.EWOULDBLOCK) {
			t.Fatalf("competing runner got %v", err)
		}
	}
	state, err := s.State(ctx)
	if err != nil || state.Work[0].Epoch != a.Epoch {
		t.Fatalf("competing claim changed assignment: %v %+v", err, state)
	}
	other, err := s.Create(ctx, "Other", "Independent outcome", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	if r, err := p.Automatic(ctx, s, other.ID); err != nil || r.Outcome != "passed" {
		t.Fatalf("unrelated assignment blocked: %v %+v", err, r)
	}
	lock.Close()
	if r, err := p.Automatic(ctx, s, w.ID); err != nil || r.Outcome != "passed" {
		t.Fatalf("recovery blocked: %v %+v", err, r)
	}
}

func TestDeploymentLockDoesNotBlockBuilders(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	p, key := fixture(t)
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "Independent change", "Can start while a deployment holds its lock", 0, 1)
	if err != nil {
		t.Fatal(err)
	}
	lock, err := os.Open(p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	if r, err := p.Automatic(ctx, s, w.ID); err != nil || r.Outcome != "passed" {
		t.Fatal(err, r)
	}
}
