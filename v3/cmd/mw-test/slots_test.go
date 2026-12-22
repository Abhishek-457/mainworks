package main

import (
	"bytes"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"
)

// Child entry point: hold one admission slot until the parent lets go.
func TestSlotsHoldProcess(t *testing.T) {
	if os.Getenv("MW_TEST_SLOT_CHILD") != "1" {
		return
	}
	os.Exit(run([]string{"-image", pin, "-timeout", "30s", "--", os.Getenv("MW_TEST_SLOT_SCRIPT")},
		os.Getenv("MW_TEST_SLOT_REVISION"), "", os.Stdout, os.Stderr, os.Getenv("MW_TEST_SLOT_LOCK")))
}

// Give each concurrent fake container its own disposable work directory,
// because real containers never share one filesystem like this shim does.
func concurrentDocker(t *testing.T, dir string) {
	t.Helper()
	path := filepath.Join(dir, "docker")
	body, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(path, bytes.ReplaceAll(body, []byte(`$HOME\/work`), []byte(`$HOME/work.$$`)), 0700); err != nil {
		t.Fatal(err)
	}
}

// killMatching ends every process whose full command line contains path,
// because the fake container command runs in its own process group under
// timeout and keeps the inherited admission lock file descriptor open.
func killMatching(t *testing.T, path string) {
	t.Helper()
	entries, err := os.ReadDir("/proc")
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid == os.Getpid() {
			continue
		}
		line, err := os.ReadFile("/proc/" + e.Name() + "/cmdline")
		if err != nil || !bytes.Contains(line, []byte(path)) {
			continue
		}
		if p, err := os.FindProcess(pid); err == nil {
			_ = p.Kill()
		}
	}
}

func flockPath(t *testing.T, path string) *os.File {
	t.Helper()
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	return f
}

// Empty resolves to two slots per the owner requirement, an explicit 1 stays
// serial, and every invalid value including +2, 0 and 99 is a fault.
func TestSlotCount(t *testing.T) {
	for env, want := range map[string]int{"": 2, "1": 1, "2": 2, "4": 4, "16": 16, "0": 0, "17": 0, "99": 0, "x": 0, "-2": 0, "+2": 0} {
		got, err := slotCount(env)
		if (err != nil) != (want == 0) || (err == nil && got != want) {
			t.Fatalf("slotCount(%q) = %d, %v", env, got, err)
		}
	}
}

// An invalid configured count is a configuration fault: nothing runs and no
// container is contacted, exactly like the isolated gate wrapper.
func TestSlotConfigFault(t *testing.T) {
	sha := checkout(t)
	for _, env := range []string{"zero", "0", "99", "+2"} {
		t.Setenv("MW_TEST_SLOTS", env)
		var out, log bytes.Buffer
		if run([]string{"-image", pin, "--", "true"}, sha, "", &out, &log, filepath.Join(os.Getenv("HOME"), "admission.lock")) != retry {
			t.Fatalf("env %q ran with an invalid slot count", env)
		}
		if strings.Contains(log.String(), "Running on") {
			t.Fatalf("env %q executed: %s", env, log.String())
		}
	}
	if _, err := os.Stat("invocations"); !os.IsNotExist(err) {
		t.Fatal("contacted Docker before validating the slot count")
	}
}

// Two independent jobs must overlap on one host with the default of two
// slots. Each job appends to the same marker file and waits until both lines
// exist, which only happens while both hold different slots. An install that
// silently serializes again fails this test.
func TestTwoSlotsOverlap(t *testing.T) {
	sha := checkout(t)
	dir := os.Getenv("HOME")
	overlap := filepath.Join(dir, "overlapped")
	concurrentDocker(t, dir)
	script := `echo x >> "$HOME/marks"
for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  lines=$(wc -l < "$HOME/marks" 2>/dev/null || echo 0)
  test "$lines" -ge 2 && { touch "$HOME/overlapped"; exit 0; }
  sleep .05
done
exit 0`

	// Empty means the new default of two, exactly as an unconfigured install.
	os.Unsetenv("MW_TEST_SLOTS")
	// Each run writes its own log: the two runs execute concurrently.
	var first, second, firstLog, secondLog bytes.Buffer
	done := make(chan int, 2)
	go func() {
		done <- run([]string{"-image", pin, "--", script}, sha, "", &first, &firstLog, filepath.Join(dir, "admission.lock"))
	}()
	go func() {
		done <- run([]string{"-image", pin, "--", script}, sha, "", &second, &secondLog, filepath.Join(dir, "admission.lock"))
	}()
	codes := [2]int{<-done, <-done}
	logs := firstLog.String() + secondLog.String()
	for i, code := range codes {
		if code != 0 {
			t.Fatalf("job %d exited %d: %s", i, code, logs)
		}
	}
	if _, err := os.Stat(overlap); err != nil {
		t.Fatalf("jobs did not overlap on two default slots: %v\n%s", err, logs)
	}
}

// With the default two slots both taken, the host is skipped and the
// Coordinator's ordered host list moves the job to the next configured host
// without duplicate execution. Releasing a lock lets the next assignment
// onto that slot.
func TestBusyHostFallsBackToSpare(t *testing.T) {
	sha := checkout(t)
	dir := os.Getenv("HOME")
	slot1 := flockPath(t, filepath.Join(dir, "admission.lock"))
	slot2 := flockPath(t, filepath.Join(dir, "mw-test-2.lock"))
	defer slot1.Close()
	defer slot2.Close()
	if err := os.MkdirAll(filepath.Join(dir, "spare"), 0700); err != nil {
		t.Fatal(err)
	}
	// Empty configuration: the host still runs two slots by default.
	os.Unsetenv("MW_TEST_SLOTS")
	var out, log bytes.Buffer
	if code := run([]string{"-image", pin, "-hosts", "local,spare", "--", "echo ran"}, sha, "", &out, &log, filepath.Join(dir, "admission.lock")); code != 0 {
		t.Fatalf("code %d, want 0: %s", code, log.String())
	}
	if got := strings.Count(log.String(), "Running on"); got != 1 {
		t.Fatalf("executed %d times: %s", got, log.String())
	}
	if !strings.Contains(log.String(), "Skip local") || !strings.Contains(log.String(), "Running on spare") {
		t.Fatal(log.String())
	}
	if lines := strings.Split(strings.TrimSpace(out.String()), "\n"); len(lines) != 1 || lines[0] != "ran" {
		t.Fatalf("duplicate execution: %q", out.String())
	}
	if _, err := os.Stat(filepath.Join(dir, "spare", "admission.lock")); err != nil {
		t.Fatal("spare host never took its own slot lock")
	}

	// Releasing one lock of the full host admits the next job on it. The
	// Docker shim reuses the fake container's work directory.
	slot2.Close()
	if err := os.RemoveAll(filepath.Join(dir, "work")); err != nil {
		t.Fatal(err)
	}
	out, log = bytes.Buffer{}, bytes.Buffer{}
	if code := run([]string{"-image", pin, "--", "true"}, sha, "", &out, &log, filepath.Join(dir, "admission.lock")); code != 0 {
		t.Fatalf("freed slot not used: %d %s", code, log.String())
	}
}

// Every configured slot held refuses the assignment with no execution.
func TestFullHostRefuses(t *testing.T) {
	sha := checkout(t)
	dir := os.Getenv("HOME")
	slot1 := flockPath(t, filepath.Join(dir, "admission.lock"))
	slot2 := flockPath(t, filepath.Join(dir, "mw-test-2.lock"))
	t.Setenv("MW_TEST_SLOTS", "2")
	var out, log bytes.Buffer
	marker := filepath.Join(dir, "third-marker")
	if code := run([]string{"-image", pin, "--", "touch " + quote(marker)}, sha, "", &out, &log, filepath.Join(dir, "admission.lock")); code != slotBusy {
		t.Fatalf("code %d, want %d: %s", code, slotBusy, log.String())
	}
	if !strings.Contains(log.String(), "slot unavailable") {
		t.Fatal(log.String())
	}
	if _, err := os.Stat(marker); !os.IsNotExist(err) {
		t.Fatal("duplicate execution while every slot was busy")
	}
	slot1.Close()
	slot2.Close()
}

// A cancelled assignment releases its slot: the host shell and its children
// die with the process group, the flock closes with them, and the next
// independent job runs without a duplicate of the cancelled one.
func TestCancellationFreesSlot(t *testing.T) {
	sha := checkout(t)
	dir := os.Getenv("HOME")
	entered := filepath.Join(dir, "entered")
	release := filepath.Join(dir, "release")
	_ = os.Remove(release)
	concurrentDocker(t, dir)
	cmd := exec.Command(os.Args[0], "-test.run=^TestSlotsHoldProcess$", "-test.timeout=60s")
	cmd.Dir = dir
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Env = append(os.Environ(), "MW_TEST_SLOT_CHILD=1", "MW_TEST_SLOTS=2",
		"MW_TEST_SLOT_SCRIPT=touch "+quote(entered)+"\nwhile ! test -e "+quote(release)+"; do sleep .02; done",
		"MW_TEST_SLOT_REVISION="+sha, "MW_TEST_SLOT_LOCK="+filepath.Join(dir, "admission.lock"))
	var childLog bytes.Buffer
	cmd.Stdout, cmd.Stderr = &childLog, &childLog
	started := time.Now()
	waitErr := make(chan error, 1)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { waitErr <- cmd.Wait() }()
	var childErr error
	var once sync.Once
	childWait := func() error {
		once.Do(func() { childErr = <-waitErr })
		return childErr
	}
	defer func() {
		_ = syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL)
		_ = childWait()
	}()
	for {
		select {
		case err := <-waitErr:
			t.Fatalf("child exited early: %v log %q", err, childLog.String())
		default:
		}
		if _, err := os.Stat(entered); err == nil {
			break
		}
		if time.Since(started) > 5*time.Second {
			t.Fatalf("cancelled job never entered Docker: %q", childLog.String())
		}
		time.Sleep(10 * time.Millisecond)
	}
	var out, log bytes.Buffer
	// Slot two admits a second job while the first holds slot one.
	if code := run([]string{"-image", pin, "--", "true"}, sha, "", &out, &log, filepath.Join(dir, "admission.lock")); code != 0 {
		t.Fatalf("second job did not take the free slot: %d %s", code, log.String())
	}
	// Cancel the first job outright. The container command runs in its own
	// process group under timeout, so end that tree as well.
	if err := syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL); err != nil {
		t.Fatal(err)
	}
	killMatching(t, entered)
	if err := childWait(); err == nil {
		t.Fatalf("cancelled child exited 0: %s", childLog.String())
	}
	deadline := time.Now().Add(5 * time.Second)
	for {
		out, log = bytes.Buffer{}, bytes.Buffer{}
		code := run([]string{"-image", pin, "--", "true"}, sha, "", &out, &log, filepath.Join(dir, "admission.lock"))
		if code == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatalf("slot stayed busy after cancellation: %d %s %s", code, log.String(), childLog.String())
		}
		time.Sleep(50 * time.Millisecond)
	}
	if strings.Count(childLog.String(), "Running on") != 1 {
		t.Fatalf("cancelled job ran more than once: %s", childLog.String())
	}
}

// With an explicit 1 the established single-lock behavior is unchanged: a
// held mw-test.lock refuses a second job exactly as before the slot option.
func TestSingleSlotCompatibility(t *testing.T) {
	sha := checkout(t)
	dir := os.Getenv("HOME")
	held := flockPath(t, filepath.Join(dir, "admission.lock"))
	defer held.Close()
	for _, env := range []string{"1", "0x1", " 1"} {
		t.Setenv("MW_TEST_SLOTS", env)
		var out, log bytes.Buffer
		// A held single slot is a capacity wait; invalid counts are faults.
		want := retry
		if env == "1" {
			want = slotBusy
		}
		if code := run([]string{"-image", pin, "--", "true"}, sha, "", &out, &log, filepath.Join(dir, "admission.lock")); code != want {
			t.Fatalf("env %q: code %d, want %d: %s", env, code, want, log.String())
		}
	}
	// Explicit 1 with the lock free still runs.
	t.Setenv("MW_TEST_SLOTS", "1")
	held.Close()
	var out, log bytes.Buffer
	if code := run([]string{"-image", pin, "--", "true"}, sha, "", &out, &log, filepath.Join(dir, "admission.lock")); code != 0 {
		t.Fatalf("explicit 1 refused a free lock: %d %s", code, log.String())
	}
}

// An explicit refusal (I/O pressure) still skips the host even when extra
// slots are configured. Resource checks never relax with capacity.
func TestSlotExpansionKeepsIORefusal(t *testing.T) {
	sha := checkout(t)
	t.Setenv("MW_TEST_SLOTS", "4")
	var out, log bytes.Buffer
	if code := run([]string{"-image", pin, "-hosts", "io", "--", "true"}, sha, "", &out, &log, filepath.Join(os.Getenv("HOME"), "admission.lock")); code != retry {
		t.Fatalf("code %d, want %d", code, retry)
	}
	if !strings.Contains(log.String(), "Skip io") {
		t.Fatal(log.String())
	}
}
