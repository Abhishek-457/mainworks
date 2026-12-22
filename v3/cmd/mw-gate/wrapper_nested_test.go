package main

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"syscall"
	"testing"
)

// GY-6042: the default isolated wrapper passes the gate's nested-host
// routing request through unchanged. Exit 79 (the trusted base policy named
// a suite or check in the gate's resolved selection) is never translated
// into a defect or a retry; the Coordinator routes or waits on it.
func TestWrapperPassesNestedRequest(t *testing.T) {
	if os.Getenv("MW_TEST_BWRAP") != "1" {
		t.Skip("set MW_TEST_BWRAP=1 on a Linux host with unprivileged Bubblewrap")
	}
	wrapper, err := filepath.Abs("../../scripts/mw-gate-isolated")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	work := filepath.Join(tmp, "checkout")
	if err = os.MkdirAll(filepath.Join(work, ".git"), 0700); err != nil {
		t.Fatal(err)
	}
	lock, err := os.OpenFile("/run/user/"+strconv.Itoa(os.Getuid())+"/mw-test.lock", os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Skip("runner directory unavailable: ", err)
	}
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		lock.Close()
		t.Skip("a live runner holds the slot: ", err)
	}
	defer lock.Close()

	for _, tc := range []struct{ stub, want string }{
		{"#!/bin/sh\nexit 79\n", "79"},
		{"#!/bin/sh\nexit 1\n", "1"},
		{"#!/bin/sh\nexit 0\n", "0"},
	} {
		t.Run(tc.want, func(t *testing.T) {
			gate := filepath.Join(tmp, "mw-gate-"+tc.want)
			if err = os.WriteFile(gate, []byte(tc.stub), 0700); err != nil {
				t.Fatal(err)
			}
			cmd := exec.Command(wrapper, gate)
			cmd.Dir = work
			cmd.Env = append(os.Environ(), "MW_BASE=", "MW_REVISION=")
			out, err := cmd.CombinedOutput()
			var exit *exec.ExitError
			code := 0
			if err != nil && errors.As(err, &exit) {
				code = exit.ExitCode()
			} else if err != nil {
				t.Skip("Bubblewrap unavailable on this host: ", string(out))
			}
			want, atoiErr := strconv.Atoi(tc.want)
			if atoiErr != nil {
				t.Fatal(atoiErr)
			}
			if code != want {
				t.Fatalf("expected exit %s, got %d: %s", tc.want, code, out)
			}
		})
	}
}
