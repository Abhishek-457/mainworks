package runner

import (
	"context"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
)

// shellQuote wraps path in single quotes for the host shell script.
func shellQuote(s string) string { return `'` + strings.ReplaceAll(s, `'`, `'\''`) + `'` }

// fakeAdapterHost builds the pinned image ID, a fake Docker that reports a
// ready image and gives each concurrent container its own work directory,
// and df/awk shims so the pressure and free-space checks pass on this host.
func fakeAdapterHost(t *testing.T) (bin, shim, pin string) {
	t.Helper()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	dir := t.TempDir()
	bin = filepath.Join(dir, "mw-test")
	build := exec.Command("go", "build", "-o", bin, "./cmd/mw-test")
	build.Dir = root
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("go build mw-test: %v: %s", err, out)
	}
	shim = filepath.Join(dir, "shim")
	if err := os.MkdirAll(shim, 0700); err != nil {
		t.Fatal(err)
	}
	put := func(name, body string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(shim, name), []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}
	pin = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
	put("df", `#!/bin/sh
echo "d 1 1 99999999"
`)
	put("awk", `#!/bin/sh
case "$2" in /proc/pressure/io) echo "${FIXTURE_PSI:-0}";; *) exec /usr/bin/awk "$@";; esac
`)
	put("docker", `#!/bin/bash
echo "$@" >> "$HOME/invocations"
case "$1" in
image) echo "${FIXTURE_IMAGE:-ready}";;
rm) exit 0;;
run)
while [[ "$1" != -c ]]; do
  case "$1" in MW_REVISION=*) export "$1";; esac
  shift
done
args=("${@//\/tmp\/src/$HOME/work.$$}")
exec /bin/sh "${args[@]}";;
*) exit 2;;
esac
`)
	return bin, shim, pin
}

// The Coordinator forwards its operator-configured MW_TEST_SLOTS to the
// Test Runner adapter, so the capacity Settings reports is the capacity the
// adapter enforces. Unset keeps the adapters' default of two slots.
func TestRunnerForwardsSlots(t *testing.T) {
	for _, tc := range []struct{ env, want string }{{"2", "2"}, {"", "unset"}} {
		t.Run("env="+tc.env, func(t *testing.T) {
			p, _ := fixture(t)
			if tc.env == "" {
				os.Unsetenv("MW_TEST_SLOTS")
			} else {
				t.Setenv("MW_TEST_SLOTS", tc.env)
			}
			out := filepath.Join(t.TempDir(), "slots")
			p.TestRunner = `printf '%s\n' "$MW_REVISION"
printf '%s' "${MW_TEST_SLOTS-unset}" > ` + shellQuote(out)
			a := ledger.Assignment{Work: ledger.Work{ID: 9, Title: "Download", Criteria: "Deny Bob", Stage: "verifying", Reason: "waiting"}}
			rootCtx := context.Background()
			base, err := p.Base(rootCtx)
			if err != nil {
				t.Fatal(err)
			}
			a.Head = base
			ctx, cancel := context.WithTimeout(t.Context(), 20*time.Second)
			defer cancel()
			var r ledger.Result
			if err := p.execute(ctx, a, &r); err != nil {
				t.Log("execute:", err, "outcome:", r.Outcome)
			}
			b, err := os.ReadFile(out)
			if err != nil {
				t.Fatal(err)
			}
			if strings.TrimSpace(string(b)) != tc.want {
				t.Fatalf("adapter saw MW_TEST_SLOTS=%q, want %q", b, tc.want)
			}
		})
	}
}

// Coordinator-level capacity proof through the real adapter: two disposable
// independent assignments run through the real execute path and the real
// mw-test binary on one host, and overlap only because the Coordinator
// forwarded MW_TEST_SLOTS so the adapter's admission loop admits two slots
// at once. A removed forwarding line cannot change this default-two overlap,
// so TestRunnerForwardsSlots pins the forwarding itself; this test pins that
// two full adapter runs under the forwarded configuration really execute
// concurrently and produce exactly one container execution each.
func TestCoordinatorTwoSlotOverlap(t *testing.T) {
	p, _ := fixture(t)
	// Forwarded exactly as the Coordinator does for a configured operator.
	t.Setenv("MW_TEST_SLOTS", "2")
	bin, shim, pin := fakeAdapterHost(t)
	// Both runtime locks must be free for the overlap window; a live runner
	// on this host makes the proof impossible, so skip rather than flake.
	for _, name := range []string{"mw-test.lock", "mw-test-2.lock"} {
		f, err := os.OpenFile("/run/user/"+strconv.Itoa(os.Getuid())+"/"+name, os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			t.Skip("runner directory unavailable: ", err)
		}
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		f.Close()
		if err != nil {
			t.Skip("a live runner holds ", name)
		}
	}
	dir := t.TempDir()
	marks := filepath.Join(dir, "marks")
	overlap := filepath.Join(dir, "overlapped")
	inner := `echo x >> ` + shellQuote(marks) + `
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  lines=$(wc -l < ` + shellQuote(marks) + ` 2>/dev/null || echo 0)
  test "$lines" -ge 2 && { touch ` + shellQuote(overlap) + `; exit 0; }
  sleep .05
done
exit 0`
	p.TestRunner = "PATH=" + shellQuote(shim+":/usr/local/bin:/usr/bin:/bin") + " exec " + shellQuote(bin) +
		" -hosts local -image " + pin + " -timeout 30s -- " + shellQuote(inner)
	a := ledger.Assignment{Work: ledger.Work{ID: 10, Title: "Download", Criteria: "Deny Bob", Stage: "verifying", Reason: "waiting"}}
	base, err := p.Base(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	a.Head = base
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	errs := make(chan error, 2)
	logs := make(chan string, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			var r ledger.Result
			errs <- p.execute(ctx, a, &r)
			logs <- r.Detail
		}()
	}
	wg.Wait()
	close(errs)
	for err := range errs {
		if err != nil {
			t.Fatalf("execute: %v", err)
		}
	}
	close(logs)
	// Each assignment ran the container exactly once on this host.
	for detail := range logs {
		if got := strings.Count(detail, "Running on local"); got != 1 {
			t.Fatalf("adapter reported %d executions: %s", got, detail)
		}
	}
	if _, err := os.Stat(overlap); err != nil {
		t.Fatalf("two independent assignments did not overlap on two forwarded slots")
	}
}

// Constrained-host counterpart to TestCoordinatorTwoSlotOverlap: with an
// explicit MW_TEST_SLOTS=1 the same two concurrent assignments through the
// real execute path and the real mw-test binary cannot run together. The
// second assignment is parked with the slot outcome while the first holds
// the one slot, the freed slot then admits a re-run, and each inner job
// waits up to one second for a second start that can only appear if the
// adapter admitted two slots, so a missing overlap marker proves the
// historical serial behavior on a one-slot host.
func TestCoordinatorOneSlotRunsSerially(t *testing.T) {
	p, _ := fixture(t)
	t.Setenv("MW_TEST_SLOTS", "1")
	// Slot one keeps the historical lock, so the proof needs the runtime
	// directory and a free mw-test.lock; a live runner on this host makes
	// the serial outcome ambiguous, so skip rather than flake.
	if f, err := os.OpenFile("/run/user/"+strconv.Itoa(os.Getuid())+"/mw-test.lock", os.O_CREATE|os.O_RDWR, 0600); err != nil {
		t.Skip("runner directory unavailable: ", err)
	} else {
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
		f.Close()
		if err != nil {
			t.Skip("a live runner holds mw-test.lock")
		}
	}
	bin, shim, pin := fakeAdapterHost(t)
	dir := t.TempDir()
	marks := filepath.Join(dir, "marks")
	overlap := filepath.Join(dir, "overlapped")
	inner := `echo x >> ` + shellQuote(marks) + `
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  lines=$(wc -l < ` + shellQuote(marks) + ` 2>/dev/null || echo 0)
  test "$lines" -ge 2 && { touch ` + shellQuote(overlap) + `; exit 0; }
  sleep .05
done
exit 0`

	p.TestRunner = "PATH=" + shellQuote(shim+":/usr/local/bin:/usr/bin:/bin") + " exec " + shellQuote(bin) +
		" -hosts local -image " + pin + " -timeout 30s -- " + shellQuote(inner)
	base, err := p.Base(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	assignment := func(id int64) ledger.Assignment {
		a := ledger.Assignment{Work: ledger.Work{ID: id, Title: "Download", Criteria: "Deny Bob", Stage: "verifying", Reason: "waiting"}}
		a.Head = base
		return a
	}
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	var wg sync.WaitGroup
	type attempt struct {
		err    error
		detail string
	}
	results := make(chan attempt, 2)
	for i := 0; i < 2; i++ {
		wg.Add(1)
		go func(id int64) {
			defer wg.Done()
			var r ledger.Result
			err := p.execute(ctx, assignment(id), &r)
			results <- attempt{err: err, detail: r.Detail + " outcome=" + r.Outcome}
		}(int64(10 + i))
	}
	wg.Wait()
	close(results)
	executions, parked := 0, 0
	for a := range results {
		executions += strings.Count(a.detail, "Running on local")
		if a.err != nil {
			if !strings.Contains(a.detail, "outcome=slot") || !strings.Contains(a.detail, "slots busy") {
				t.Fatalf("expected the parked slot outcome: %v\n%s", a.err, a.detail)
			}
			parked++
		} else if !strings.Contains(a.detail, "Running on local") {
			t.Fatalf("the admitted assignment did not run: %s", a.detail)
		}
	}
	// Exactly one container execution and one capacity park: no overlap.
	if executions != 1 || parked != 1 {
		t.Fatalf("executions %d parked %d, want one admitted and one parked", executions, parked)
	}
	if _, err := os.Stat(overlap); err == nil {
		t.Fatalf("two assignments overlapped although MW_TEST_SLOTS=1 admits one slot")
	}
	// The freed slot admits the parked assignment on its next attempt.
	if err := os.Remove(marks); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	var r ledger.Result
	if err := p.execute(ctx, assignment(12), &r); err != nil {
		t.Fatalf("re-attempt: %v\n%s", err, r.Detail)
	}
	if got := strings.Count(r.Detail, "Running on local"); got != 1 {
		t.Fatalf("re-attempt ran %d containers: %s", got, r.Detail)
	}
	if _, err := os.Stat(overlap); err == nil {
		t.Fatalf("the re-attempt overlapped although MW_TEST_SLOTS=1 admits one slot")
	}
}
