package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"syscall"
	"testing"
)

// The isolated wrapper shares the mw-test slot pool before starting any
// check, so a free second slot admits it while the first is held, a full
// host refuses with the same message as before, and an invalid configured
// count is a configuration fault. The wrapper validates the slot count
// before touching Bubblewrap, so these paths need no sandbox.
func TestWrapperSlots(t *testing.T) {
	wrapper, err := filepath.Abs("../../scripts/mw-gate-isolated")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	gate := filepath.Join(tmp, "mw-gate")
	if err := os.WriteFile(gate, []byte("#!/bin/sh\nexit 0\n"), 0700); err != nil {
		t.Fatal(err)
	}
	work := filepath.Join(tmp, "checkout")
	if err := os.MkdirAll(filepath.Join(work, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	lock := func(name string) *os.File {
		t.Helper()
		f, err := os.OpenFile("/run/user/"+strconv.Itoa(os.Getuid())+"/"+name, os.O_CREATE|os.O_RDWR, 0600)
		if err != nil {
			t.Skip("runner directory unavailable: ", err)
		}
		if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
			f.Close()
			t.Skip("a live runner holds ", name)
		}
		return f
	}
	run := func(env ...string) (string, int) {
		t.Helper()
		cmd := exec.Command(wrapper, gate)
		cmd.Dir = work
		cmd.Env = append(append(os.Environ(), "MW_BASE=", "MW_REVISION="), env...)
		out, err := cmd.CombinedOutput()
		code := 0
		var exit *exec.ExitError
		if errors.As(err, &exit) {
			code = exit.ExitCode()
		} else if err != nil {
			t.Fatal(err)
		}
		return string(out), code
	}
	const message = "Test Runner slot unavailable"
	const invalid = "MW_TEST_SLOTS must be empty or an integer from 1 to 16"

	// An invalid configured count is a configuration fault, never a run.
	out, code := run("MW_TEST_SLOTS=zero")
	if code != 75 || !strings.Contains(out, invalid) || strings.Contains(out, message) {
		t.Fatalf("invalid slots: code %d: %s", code, out)
	}
	out, code = run("MW_TEST_SLOTS=+2")
	if code != 75 || !strings.Contains(out, invalid) {
		t.Fatalf("+2 accepted: code %d: %s", code, out)
	}
	out, code = run("MW_TEST_SLOTS=99")
	if code != 75 || !strings.Contains(out, invalid) {
		t.Fatalf("99 accepted: code %d: %s", code, out)
	}

	// Slot one held but the wrapper's default of two slots still admits it.
	first := lock("mw-test.lock")
	out, code = run()
	if strings.Contains(out, message) || strings.Contains(out, invalid) {
		t.Fatalf("default slot two not used: code %d: %s", code, out)
	}

	// Every configured slot held refuses the wrapper before Bubblewrap with
	// the same host-busy wire code (76) the mw-test adapter uses, so the
	// Coordinator's ordered host list treats both adapters identically.
	second := lock("mw-test-2.lock")
	out, code = run()
	if code != 76 || !strings.Contains(out, message) {
		t.Fatalf("full host with default slots: code %d: %s", code, out)
	}
	out, code = run("MW_TEST_SLOTS=2")
	if code != 76 || !strings.Contains(out, message) {
		t.Fatalf("full host: code %d: %s", code, out)
	}
	second.Close()

	// Slot two is free, so the wrapper admits the job despite slot one held.
	out, code = run("MW_TEST_SLOTS=2")
	if strings.Contains(out, message) || strings.Contains(out, invalid) {
		t.Fatalf("free slot not used: code %d: %s", code, out)
	}
	// An explicit 1 keeps the established serial behavior: slot one held
	// refuses the wrapper with the host-busy code exactly as a single-slot
	// host: only a full set of busy slots gives exit 76.
	out, code = run("MW_TEST_SLOTS=1")
	if code != 76 || !strings.Contains(out, message) {
		t.Fatalf("explicit 1 not serial: code %d: %s", code, out)
	}
	first.Close()
}
