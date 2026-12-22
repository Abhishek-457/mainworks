package main

import (
	"context"
	"crypto/rand"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

func TestPlannerTimeoutClosesInheritedPipes(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	s, err := ledger.Open(t.Context(), url, rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	dir := t.TempDir()
	root := filepath.Join(dir, "project")
	if err = exec.Command("python3", "../../demo/setup.py", root).Run(); err != nil {
		t.Fatal(err)
	}
	lock := filepath.Join(dir, "child")
	planner := filepath.Join(dir, "planner")
	script := fmt.Sprintf(`#!/bin/sh
exec 3>%q
flock -n 3 || exit 1
sleep 10 &
wait
`, lock)
	if err = os.WriteFile(planner, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MW_PLANNER", planner)
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	start := time.Now()
	err = planGoal(ctx, s, runner.Project{Repo: filepath.Join(root, "origin.git")}, "Goal")
	if !errors.Is(err, context.DeadlineExceeded) || time.Since(start) > 4*time.Second {
		t.Fatalf("expected bounded deadline, got %v after %v", err, time.Since(start))
	}
	if _, err = os.Stat(lock); err != nil {
		t.Fatal(err)
	}
	if err = exec.Command("flock", "-w", "1", lock, "true").Run(); err != nil {
		t.Fatalf("planner child still running: %v", err)
	}
	if state, err := s.State(t.Context()); err != nil || len(state.Work) != 0 {
		t.Fatalf("unexpected work after timeout: %+v %v", state.Work, err)
	}
}
