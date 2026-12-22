package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"
	"time"

	"mainworks.local/v3/internal/runner"
)

func writeProbe(t *testing.T, path, prefix, until string) {
	t.Helper()
	script := "#!/bin/sh\n" + prefix + `echo '{"blue":{"roles":["worker"],"state":"available","slots":1,"valid_until":"` + until + `"}}'` + "\n"
	if err := os.WriteFile(path, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}
}

// The loop refreshes the registry between assignments and stops on shutdown.
func TestPeriodicAccountRefresh(t *testing.T) {
	dir := t.TempDir()
	p := runner.Project{Registry: filepath.Join(dir, "status.json"), AccountProbe: filepath.Join(dir, "probe"), BuilderAccounts: []string{"blue"}, ReviewAccounts: []string{"blue"}}

	// Without a probe nothing runs and the call returns at once.
	none := p
	none.AccountProbe = ""
	done := make(chan struct{})
	go func() { refreshAccounts(t.Context(), none, time.Millisecond); close(done) }()
	select {
	case <-done:
	case <-time.After(5 * time.Second):
		t.Fatal("refresh ran without a probe")
	}
	if _, err := os.Stat(p.Registry); !os.IsNotExist(err) {
		t.Fatal("registry written without a probe", err)
	}

	// A reading valid beyond fifteen minutes is rejected, never stored.
	writeProbe(t, p.AccountProbe, "", time.Now().Add(time.Hour).UTC().Format(time.RFC3339))
	if err := p.RefreshAccounts(t.Context()); err == nil {
		t.Fatal("extended reading accepted")
	}
	if _, err := os.Stat(p.Registry); !os.IsNotExist(err) {
		t.Fatal("stale extension stored", err)
	}

	calls := filepath.Join(dir, "calls")
	writeProbe(t, p.AccountProbe, "echo x >>"+calls+"\n", time.Now().Add(2*time.Minute).UTC().Format(time.RFC3339))
	ctx, cancel := context.WithCancel(t.Context())
	done = make(chan struct{})
	go func() { refreshAccounts(ctx, p, 10*time.Millisecond); close(done) }()
	deadline := time.Now().Add(20 * time.Second)
	for {
		if accounts, err := p.Accounts(); err == nil && accounts["blue"].State == "available" {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("registry not refreshed while idle")
		}
		time.Sleep(20 * time.Millisecond)
	}
	// Repeated ticks coalesce on the fresh registry instead of reprobing.
	time.Sleep(100 * time.Millisecond)
	cancel()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("refresher did not stop on shutdown")
	}
	data, err := os.ReadFile(calls)
	if err != nil || len(data) != 2 {
		t.Fatal("probe not coalesced", string(data), err)
	}
}
