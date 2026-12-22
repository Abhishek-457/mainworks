package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
)

// The isolated wrapper forwards MW_REUSED_SUITES into the sandbox as data, so
// a Validator behind the standard trusted wrapper still learns which suites
// are proven. Nothing else in the environment travels.
func TestIsolatedWrapperForwardsReusedSuites(t *testing.T) {
	if os.Getenv("MW_TEST_BWRAP") != "1" {
		t.Skip("set MW_TEST_BWRAP=1 on a Linux host with unprivileged Bubblewrap")
	}
	wrapper, err := filepath.Abs("../../scripts/mw-gate-isolated")
	if err != nil {
		t.Fatal(err)
	}
	tmp := t.TempDir()
	if f, err := os.OpenFile("/run/user/"+strconv.Itoa(os.Getuid())+"/mw-reused-probe", os.O_CREATE|os.O_RDWR, 0600); err != nil {
		t.Skipf("no writable private runtime directory: %v", err)
	} else {
		f.Close()
		os.Remove("/run/user/" + strconv.Itoa(os.Getuid()) + "/mw-reused-probe")
	}
	gate := filepath.Join(tmp, "mw-gate")
	if out, err := exec.Command("go", "build", "-o", gate, ".").CombinedOutput(); err != nil {
		t.Fatal(err, string(out))
	}
	base := fixture(t, `[{"check":"reused","command":"python3 probe.py"}]`)
	write(t, "probe.py", `import os, sys
assert os.environ.get("MW_REUSED_SUITES") == '["journey"]'
assert "MW_SUITE_RESULTS" not in os.environ and "MW_DATABASE_URL" not in os.environ
sys.exit(0)
`)
	t.Setenv("MW_BASE", base)
	t.Setenv("MW_REVISION", commit(t))
	t.Setenv("MW_PROOFS", `["check:reused"]`)
	t.Setenv("MW_REUSED_SUITES", `["journey"]`)
	t.Setenv("MW_DATABASE_URL", "fake database")
	out, err := exec.Command(wrapper, gate).CombinedOutput()
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
}
