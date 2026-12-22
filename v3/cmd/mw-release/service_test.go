package main

import (
	"context"
	"crypto/rand"
	"fmt"
	"net"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
)

func TestServiceTrial(t *testing.T) {
	if os.Getenv("MW_RELEASE_TRIAL") != "service" {
		t.Skip("set MW_RELEASE_TRIAL=service and a disposable MW_TEST_DATABASE_URL")
	}
	exercise(t, "service")
}

// Run only a read-only loopback dashboard and isolated CLI writes. Do not
// inherit a configured fleet, production project, external account or token.
func serviceFixture(t *testing.T, root, d, install, mw string) (string, func()) {
	t.Helper()
	u, err := url.Parse(os.Getenv("MW_TEST_DATABASE_URL"))
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") || (u.Hostname() != "localhost" && u.Hostname() != "127.0.0.1" && u.Hostname() != "::1") || u.Query().Has("host") {
		t.Fatal("set MW_TEST_DATABASE_URL to a disposable loopback PostgreSQL URL")
	}
	db, err := pgx.Connect(t.Context(), u.String())
	if err != nil {
		t.Fatal("cannot connect to disposable PostgreSQL")
	}
	schema := "mw_trial_" + strings.ToLower(rand.Text())
	if _, err = db.Exec(t.Context(), "CREATE SCHEMA "+schema); err != nil {
		db.Close(context.Background())
		t.Fatal(err)
	}
	t.Cleanup(func() {
		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		defer db.Close(ctx)
		if _, err := db.Exec(ctx, "DROP SCHEMA "+schema+" CASCADE"); err != nil {
			t.Error(err)
		}
	})
	values := u.Query()
	values.Set("search_path", schema)
	u.RawQuery = values.Encode()

	project, err := exec.Command("python3", filepath.Join(root, "demo/setup.py"), filepath.Join(d, "pilot")).Output()
	if err != nil {
		t.Fatal(err)
	}
	env := []string{"HOME=" + d, "PATH=/usr/local/bin:/usr/bin:/bin", "MW_DATABASE_URL=" + u.String(), "MW_PROJECT=" + strings.TrimSpace(string(project))}
	want := filepath.Join(d, "titles")
	add := func(exe, title string) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), exe, "add", "-title", title, "-criteria", "Remains readable")
		cmd.Env = env
		if err := cmd.Run(); err != nil {
			t.Fatalf("trial write failed: %v", err)
		}
		f, err := os.OpenFile(want, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0600)
		if err != nil {
			t.Fatal(err)
		}
		defer f.Close()
		if _, err = fmt.Fprintln(f, title); err != nil {
			t.Fatal(err)
		}
	}
	add(mw, "Before restart")
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	port := strconv.Itoa(listener.Addr().(*net.TCPAddr).Port)
	listener.Close()
	probe := filepath.Join(d, "http-check")
	script := fmt.Sprintf("#!/bin/sh\nexec python3 %q %s %q\n", filepath.Join(root, "demo/rollout-service.py"), port, want)
	if err = os.WriteFile(probe, []byte(script), 0700); err != nil {
		t.Fatal(err)
	}

	// A temporary supervisor owns only the process it launched. Wait for the
	// previous listener to close before starting the newly selected executable.
	current := filepath.Join(install, "current")
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	t.Cleanup(func() { cancel(); <-done })
	go func() {
		defer close(done)
		var server *exec.Cmd
		stop := func() {
			if server != nil {
				server.Process.Signal(syscall.SIGTERM)
				server.Wait()
				server = nil
			}
		}
		defer stop()
		var running string
		ticker := time.NewTicker(25 * time.Millisecond)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				next, err := os.Readlink(current)
				if err != nil && !os.IsNotExist(err) {
					t.Error(err)
					return
				}
				if next == running {
					continue
				}
				stop()
				running = next
				if next == "" {
					continue
				}
				cmd := exec.CommandContext(ctx, current, "serve", "-port", port)
				cmd.SysProcAttr = &syscall.SysProcAttr{Pdeathsig: syscall.SIGKILL}
				cmd.Env = env
				if err := cmd.Start(); err != nil {
					if ctx.Err() == nil {
						t.Error(err)
					}
					return
				}
				server = cmd
				t.Logf("started mw serve pid=%d revision=%s", cmd.Process.Pid, next)
			}
		}
	}()
	return probe, func() { add(current, "After restart") }
}
