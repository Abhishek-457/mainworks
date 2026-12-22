package main

import (
	"bytes"
	"errors"
	"os"
	"strings"
	"testing"
)

// GY-6042: the trusted base policy on MW_BASE decides which checks and
// suites need the operator-provisioned nested-worker host. The gate asks
// with exit 79 before any check runs, only after the selector's whole
// answer is resolved — including the full-suite fallback. Candidate content
// can never trigger the request (a comment naming bwrap, a string literal
// naming './helpers/x.js', or a new suite the base never named stays on the
// default profile) and can never suppress it. Only the operator's nested
// wrapper (MW_GATE_NESTED) answers the request in place; a real defect
// there is still exit 1.
const nestedGatePolicy = `[
 {"check":"test","command":"sh run","selection":{"command":"sh select-tests","pattern":"^tests/[\\w./-]+\\.test\\.ts$","durations":"timing.json"}}
]`

// nestedBase commits the trusted policy, with the nested-worker mapping, on
// the base revision — the only place the gate reads it from.
func nestedBase(t *testing.T, nested string) string {
	t.Helper()
	t.Chdir(t.TempDir())
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	if _, err := git("init", "-q"); err != nil {
		t.Fatal(err)
	}
	for _, dir := range []string{"tests", "web", "src/server"} {
		if err := os.MkdirAll(dir, 0700); err != nil {
			t.Fatal(err)
		}
	}
	write(t, "mainworks.json", `{"delivery":{"mergeGate":{"preMerge":`+nestedGatePolicy+`,"nestedWorker":`+nested+`}}}`)
	write(t, "web/page", "original")
	write(t, "select-tests", `test -n "$MAINWORKS_SELECTION_BASE" || exit 1
printf '%s\n' "$@" > changed
printf '%s\n' "${SELECTION:-affected: chosen
tests/a.test.ts}"`)
	write(t, "run", `for file; do sh "$file" || exit 1; done`)
	write(t, "tests/a.test.ts", "echo a >> actual")
	write(t, "tests/b.test.ts", "echo b >> actual")
	return commit(t)
}

func nestedFixture(t *testing.T) string {
	t.Helper()
	base := nestedBase(t, `{"suites":["^tests/nested\\.test\\.ts$"],"checks":[]}`)
	write(t, "tests/nested.test.ts", "echo \"bwrap worker\" >> actual\n")
	return base
}

func expectNested(t *testing.T, err error, want string) {
	t.Helper()
	var nested *needsNested
	if err == nil || !errors.As(err, &nested) || !strings.Contains(nested.reason, want) {
		t.Fatalf("expected the nested-host request naming %s, got %v", want, err)
	}
}

func TestGateNeedsNestedHost(t *testing.T) {
	t.Run("ordinary selection keeps the default profile", func(t *testing.T) {
		base := nestedFixture(t)
		write(t, "tests/b.test.ts", "echo b2 >> actual")
		revision := commit(t)
		var log bytes.Buffer
		if err := run(base, revision, "", &log); err != nil {
			t.Fatal(err, log.String())
		}
		if actual, _ := os.ReadFile("actual"); string(actual) != "a\n" {
			t.Fatalf("ran %q", actual)
		}
	})
	t.Run("candidate text naming bubblewrap never triggers the request", func(t *testing.T) {
		base := nestedFixture(t)
		// A selected suite whose text names bwrap, a user namespace and a
		// fake helper import in comments and string literals stays on the
		// default profile: only the trusted base policy decides.
		write(t, "tests/a.test.ts", "// bwrap unshare landlock user namespace mount namespace\nconst s = './helpers/gone.js';\necho ordinary >> actual\n")
		revision := commit(t)
		var log bytes.Buffer
		if err := run(base, revision, "", &log); err != nil {
			t.Fatal(err, log.String())
		}
		if !strings.Contains(log.String(), "RUN test") {
			t.Fatalf("the check never ran: %s", log.String())
		}
	})
	t.Run("a suite the trusted base names in the actual selection asks for the host before any check", func(t *testing.T) {
		base := nestedFixture(t)
		revision := commit(t)
		t.Setenv("SELECTION", "affected: chosen\ntests/nested.test.ts")
		var log bytes.Buffer
		err := run(base, revision, "", &log)
		expectNested(t, err, "tests/nested.test.ts")
		if _, e := os.Stat("actual"); !os.IsNotExist(e) {
			t.Fatal("a check started before the routing request")
		}
	})
	t.Run("the full-suite fallback still asks: the selector's whole answer decides", func(t *testing.T) {
		base := nestedFixture(t)
		write(t, "web/page", "change")
		revision := commit(t)
		// The selector returns no file for this change, so the full suite
		// runs — including the nested fixture the change never touched.
		t.Setenv("SELECTION", "affected: documentation")
		var log bytes.Buffer
		err := run(base, revision, "", &log)
		expectNested(t, err, "tests/nested.test.ts")
	})
	t.Run("a candidate suite the base never named cannot opt in", func(t *testing.T) {
		base := nestedFixture(t)
		write(t, "tests/new.test.ts", "echo 'bwrap --unshare-pid' >> actual\n")
		revision := commit(t)
		t.Setenv("SELECTION", "affected: chosen\ntests/new.test.ts")
		var log bytes.Buffer
		if err := run(base, revision, "", &log); err != nil {
			t.Fatal("candidate content granted the capability:", err, log.String())
		}
	})
	t.Run("a check the trusted base names by ID asks too", func(t *testing.T) {
		base := nestedBase(t, `{"suites":[],"checks":["test"]}`)
		write(t, "tests/b.test.ts", "echo b2 >> actual")
		revision := commit(t)
		var log bytes.Buffer
		err := run(base, revision, "", &log)
		expectNested(t, err, "check test starts nested workers")
	})
	t.Run("the operator's nested wrapper answers in place and a real defect stays exit 1", func(t *testing.T) {
		base := nestedFixture(t)
		revision := commit(t)
		t.Setenv("MW_GATE_NESTED", "1")
		t.Setenv("SELECTION", "affected: chosen\ntests/nested.test.ts")
		var log bytes.Buffer
		if err := run(base, revision, "", &log); err != nil {
			t.Fatal(err, log.String())
		}
		if actual, _ := os.ReadFile("actual"); string(actual) != "bwrap worker\n" {
			t.Fatalf("ran %q", actual)
		}
		write(t, "tests/nested.test.ts", "exit 1\n")
		_ = os.Remove("actual")
		// The selector's own scratch output is untracked; clear it so the
		// broken candidate commit is clean.
		_ = os.Remove("changed")
		broken := commit(t)
		err := run(base, broken, "", &log)
		var failure *failed
		if err == nil || !errors.As(err, &failure) {
			t.Fatalf("a real defect on the capable host must stay a defect: %v", err)
		}
	})
	t.Run("a policy naming an undeclared check is a setup fault, not a routing request", func(t *testing.T) {
		base := nestedBase(t, `{"suites":[],"checks":["gone"]}`)
		var log bytes.Buffer
		err := run(base, base, "", &log)
		var nested *needsNested
		if err == nil || errors.As(err, &nested) {
			t.Fatalf("expected a policy fault, got %v", err)
		}
	})
	t.Run("an unreadable selected suite is still a selector fault", func(t *testing.T) {
		base := nestedFixture(t)
		revision := commit(t)
		t.Setenv("SELECTION", "affected: chosen\ntests/nested.test.ts\ntests/gone.test.ts")
		var log bytes.Buffer
		if err := run(base, revision, "", &log); err == nil {
			t.Fatal("invalid selection accepted")
		}
	})
}
