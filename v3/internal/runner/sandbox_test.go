package runner

import (
	"os"
	"os/exec"
	"strings"
	"testing"
)

// requireSandbox skips the test when this host cannot create the private
// user, mount and network namespaces that the rehearsal and migration
// checks need. A namespace exhaustion (bwrap reports ENOSPC, often from
// container nesting depth or /proc/sys/user/max_*_namespaces) is an
// environment limitation, not a code defect. Set MW_REQUIRE_SANDBOX_TESTS=1
// to fail instead of skipping, mirroring MW_REQUIRE_DATABASE_TESTS.
func requireSandbox(t *testing.T) {
	t.Helper()
	if _, err := os.Stat("/usr/bin/bwrap"); err != nil {
		skipOrFail(t, "/usr/bin/bwrap is not installed: "+err.Error())
	}
	check := exec.Command("/usr/bin/bwrap", "--unshare-all", "--unshare-user", "--disable-userns",
		"--ro-bind", "/usr/bin", "/usr/bin", "--symlink", "usr/bin", "/bin",
		"--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64",
		"--proc", "/proc", "--dev", "/dev",
		"--", "/bin/sh", "-c", "exit 0")
	if out, err := check.CombinedOutput(); err != nil {
		skipOrFail(t, "sandbox namespaces unavailable: "+strings.TrimSpace(string(out))+" "+err.Error())
	}
}

func skipOrFail(t *testing.T, reason string) {
	t.Helper()
	if os.Getenv("MW_REQUIRE_SANDBOX_TESTS") == "1" {
		t.Fatal(reason)
	}
	t.Skip(reason)
}
