package main

import (
	"errors"
	"fmt"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"
)

// Exercise the real gate, a host-only listener, a synthetic private home
// and a probe committed into a disposable repository. No live credentials.
func TestIsolatedGate(t *testing.T) {
	if os.Getenv("MW_TEST_BWRAP") != "1" {
		t.Skip("set MW_TEST_BWRAP=1 on a Linux host with unprivileged Bubblewrap")
	}
	wrapper, err := filepath.Abs("../../scripts/mw-gate-isolated")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	gate := filepath.Join(tmp, "mw-gate")
	if out, err := exec.Command("go", "build", "-o", gate, ".").CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	listener, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	// Confirm a connection succeeds outside the wrapper.
	c, err := net.DialTimeout("tcp4", listener.Addr().String(), time.Second)
	if err != nil {
		t.Fatal(err)
	}
	c.Close()
	secret := filepath.Join(tmp, "private")
	write(t, secret, "fake credential")
	t.Setenv("HOME", tmp)
	t.Setenv("MW_DATABASE_URL", "fake database")
	t.Setenv("SSH_AUTH_SOCK", secret)
	t.Setenv("MW_TITLE", "private task title")
	base := fixture(t, `[{"check":"isolation","command":"python3 probe.py"}]`)
	if err = os.Symlink(secret, "outside"); err != nil {
		t.Fatal(err)
	}
	write(t, "probe.py", fmt.Sprintf(`import os, socket
from pathlib import Path
assert not set(os.environ).intersection({'MW_DATABASE_URL','SSH_AUTH_SOCK','MW_TITLE'})
assert str(Path.home()) == '/tmp/home'
assert not Path(%q).exists() and not Path('outside').exists()
assert not Path('/home').exists() and not Path('/run').exists()
assert not Path('/etc').exists()
assert not os.access('probe.py',os.W_OK)
assert not os.access('/',os.W_OK)
(Path.home()/'scratch').write_text('private temporary output')
assert [name for _,name in socket.if_nameindex()] == ['lo']
try:
    socket.create_connection(('127.0.0.1',%d),timeout=1)
except ConnectionRefusedError:
    pass
else:
    raise AssertionError('host service reached')
with socket.socket() as server:
    server.bind(('127.0.0.1',0))
    server.listen()
    with socket.create_connection(server.getsockname(),timeout=1):
        pass
`, secret, listener.Addr().(*net.TCPAddr).Port))
	t.Setenv("MW_BASE", base)
	t.Setenv("MW_REVISION", commit(t))
	t.Setenv("MW_PROOFS", `["check:isolation"]`)
	check := func(path string, code int, message string) {
		t.Helper()
		out, err := exec.Command(wrapper, path).CombinedOutput()
		var exit *exec.ExitError
		if err != nil && !errors.As(err, &exit) {
			t.Fatal(err)
		}
		if (err == nil && code != 0) || (err != nil && exit.ExitCode() != code) || !strings.Contains(string(out), message) {
			t.Fatalf("expected %d and %q, got %v: %s", code, message, err, out)
		}
	}
	lock, err := os.OpenFile(fmt.Sprintf("/run/user/%d/mw-test.lock", os.Getuid()), os.O_CREATE|os.O_RDWR, 0600)
	if err != nil {
		t.Fatal(err)
	}
	defer lock.Close()
	if err = syscall.Flock(int(lock.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		t.Fatal(err)
	}
	// An explicit single slot keeps the established serial behavior: a held
	// mw-test.lock refuses the wrapper. The wrapper exits 76 when the host's
	// slots are all busy, the same host-busy code the mw-test adapter uses.
	t.Setenv("MW_TEST_SLOTS", "1")
	check(gate, 76, "Test Runner slot unavailable")
	lock.Close()
	t.Setenv("MW_TEST_SLOTS", "")
	check(gate, 0, "PASS isolation")
	write(t, "probe.py", "raise SystemExit(1)")
	t.Setenv("MW_REVISION", commit(t))
	check(gate, 1, "FAIL isolation")
	t.Setenv("MW_REVISION", base)
	check(gate, 75, "HEAD differs")
	check(filepath.Join(tmp, "absent"), 75, "absolute path")
}
