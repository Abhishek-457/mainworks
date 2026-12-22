package runner

import (
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

// The shared repository-owned V3 verification path v3/scripts/verify-v3 must
// run the whole ./internal/runner package through v3/scripts/verify-runner,
// never an allowlist of old test names, and must stay separate from the
// legacy V2 delivery adapter in mainworks.json: that adapter's isolated
// preMerge context has neither a disposable PostgreSQL nor nested user
// namespaces, so a gate wired there can never run. The entry point's default
// gate mode is the only verification evidence: a missing mandatory capability
// or a skipped test is reported as infrastructure unavailable (exit 75),
// never a pass. Developer partial mode is kept separate.
//
// Each check invokes the script itself in a disposable module fixture under
// t.TempDir. The real checkout may be read-only and fixed file names could
// overwrite a user file or race concurrent runs.

const verifyMarker = "arbitrary new runner test selected"

const verifyNewTest = "package runner\n\nimport \"testing\"\n\nfunc TestZzVerifyEntryArbitraryNewTest(t *testing.T) {\n\tt.Log(\"" + verifyMarker + "\")\n}\n"

func verifyScript(t *testing.T, relative string) string {
	t.Helper()
	script, err := os.ReadFile(filepath.Join("..", "..", relative))
	if err != nil {
		t.Fatal(err)
	}
	return string(script)
}

// verifyFixture lays out a disposable module with the entry-point script and
// the given test files in internal/runner.
func verifyFixture(t *testing.T, tests map[string]string) string {
	t.Helper()
	fixture := t.TempDir()
	for _, dir := range []string{"scripts", filepath.Join("internal", "runner")} {
		if err := os.MkdirAll(filepath.Join(fixture, dir), 0700); err != nil {
			t.Fatal(err)
		}
	}
	files := map[string]string{"go.mod": "module mwverify\n\ngo 1.25\n"}
	for name, source := range tests {
		files[filepath.Join("internal", "runner", name)] = source
	}
	for name, data := range files {
		if err := os.WriteFile(filepath.Join(fixture, name), []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
	}
	if err := os.WriteFile(filepath.Join(fixture, "scripts", "verify-runner"), []byte(verifyScript(t, filepath.Join("scripts", "verify-runner"))), 0700); err != nil {
		t.Fatal(err)
	}
	return fixture
}

// runVerify invokes the fixture's copy of the script verbatim and returns
// its exit code and combined output.
func runVerify(t *testing.T, fixture string, env []string, args ...string) (int, string) {
	t.Helper()
	sub := exec.Command(filepath.Join(fixture, "scripts", "verify-runner"), args...)
	sub.Dir = fixture
	sub.Env = append(os.Environ(),
		"GOPROXY=off", "GOTOOLCHAIN=local", "GOFLAGS=",
		"GOCACHE="+filepath.Join(fixture, "gocache"), "GOPATH="+filepath.Join(fixture, "gopath"),
		"MW_VERIFY_WITHOUT=", "MW_REQUIRE_DATABASE_TESTS=", "MW_REQUIRE_SANDBOX_TESTS=", "MW_QUEUE_BENCH=")
	sub.Env = append(sub.Env, env...)
	out, err := sub.CombinedOutput()
	var exit *exec.ExitError
	switch {
	case err == nil:
		return 0, string(out)
	case errors.As(err, &exit):
		return exit.ExitCode(), string(out)
	}
	t.Fatalf("verify-runner did not start: %v\n%s", err, out)
	return 0, ""
}

func TestVerifyEntrySelectsNewTests(t *testing.T) {
	text := verifyScript(t, filepath.Join("scripts", "verify-runner"))
	if !strings.Contains(text, "go test -count=1") || !strings.Contains(text, "./internal/runner") {
		t.Fatalf("verify-runner does not run the whole package: %s", text)
	}
	if strings.Contains(text, " -run ") {
		t.Fatal("verify-runner restricts test names; it must never allowlist them")
	}
	for _, want := range []string{"MW_REQUIRE_DATABASE_TESTS", "MW_REQUIRE_SANDBOX_TESTS", "MW_VERIFY_MODE", "MW_QUEUE_BENCH"} {
		if !strings.Contains(text, want) {
			t.Fatalf("verify-runner must handle %s", want)
		}
	}
	// The shared V3 verification path invokes the entry point, and the legacy
	// V2 delivery adapter in mainworks.json does not: its isolated preMerge
	// context lacks PostgreSQL and nested namespaces, so a gate wired there
	// exits 75 on every future V3 submission and never counts as evidence.
	shared := verifyScript(t, filepath.Join("scripts", "verify-v3"))
	if !strings.Contains(shared, "scripts/verify-runner") || !strings.Contains(shared, "exec") {
		t.Fatalf("shared V3 verification does not invoke the runner verification entry point: %s", shared)
	}
	if info, err := os.Stat(filepath.Join("..", "..", "scripts", "verify-v3")); err != nil || info.Mode()&0100 == 0 {
		t.Fatalf("shared V3 verification entry point is not executable: %v", err)
	}
	config, err := os.ReadFile(filepath.Join("..", "..", "..", "mainworks.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(config), "v3-runner") || strings.Contains(string(config), "verify-runner") {
		t.Fatal("the V2 delivery adapter must not run V3 runner verification; use the shared V3 path")
	}

	// Drop an arbitrary new test into the fixture package and prove the
	// script, invoked verbatim, selects and runs it.
	fixture := verifyFixture(t, map[string]string{"zz_new_test.go": verifyNewTest})
	code, out := runVerify(t, fixture, []string{"MW_VERIFY_MODE=partial"}, "-v")
	if code != 0 || !strings.Contains(out, verifyMarker) || !strings.Contains(out, "ok  \tmwverify/internal/runner") {
		t.Fatalf("verify-runner did not select a newly added runner test: exit %d\n%s", code, out)
	}
	if !strings.Contains(out, "not gate evidence") {
		t.Fatalf("partial mode must say it is not gate evidence:\n%s", out)
	}
}

func TestVerifyEntryGateRefusesMissingCapability(t *testing.T) {
	fixture := verifyFixture(t, map[string]string{"zz_new_test.go": verifyNewTest})
	without := "MW_VERIFY_WITHOUT=database sandbox"
	// An empty mode is the default, gate mode.
	for _, mode := range []string{"MW_VERIFY_MODE=", "MW_VERIFY_MODE=gate"} {
		code, out := runVerify(t, fixture, []string{mode, without}, "-v")
		if code != 75 || !strings.Contains(out, "infrastructure unavailable") ||
			!strings.Contains(out, "missing database") || !strings.Contains(out, "missing sandbox") {
			t.Fatalf("%s: missing capabilities were not reported as infrastructure unavailable: exit %d\n%s", mode, code, out)
		}
		if strings.Contains(out, verifyMarker) || strings.Contains(out, "mwverify/internal/runner") {
			t.Fatalf("%s: tests ran without mandatory capabilities:\n%s", mode, out)
		}
	}
	code, out := runVerify(t, fixture, []string{"MW_VERIFY_MODE=gate"}, "-run=TestZz")
	if code != 75 || !strings.Contains(out, "refuses test filters") {
		t.Fatalf("gate mode accepted a test filter: exit %d\n%s", code, out)
	}
	// Developer partial mode still runs, labelled partial.
	code, out = runVerify(t, fixture, []string{"MW_VERIFY_MODE=partial", without}, "-v")
	if code != 0 || !strings.Contains(out, "PARTIAL run - database") || !strings.Contains(out, "PARTIAL run - sandbox") ||
		!strings.Contains(out, verifyMarker) || !strings.Contains(out, "not gate evidence") {
		t.Fatalf("partial mode did not run with a PARTIAL warning: exit %d\n%s", code, out)
	}
}

func TestVerifyEntryGateRefusesSkips(t *testing.T) {
	skipped := "package runner\n\nimport \"testing\"\n\nfunc TestZzCapabilityAbsent(t *testing.T) {\n\tt.Skip(\"capability absent\")\n}\n"
	fixture := verifyFixture(t, map[string]string{"zz_new_test.go": verifyNewTest, "zz_skip_test.go": skipped})
	code, out := runVerify(t, fixture, []string{"MW_VERIFY_MODE=gate"})
	if code == 75 && strings.Contains(out, "missing ") {
		// Gate mode already refused on this host, which is what the shared
		// gate reports here. Only a fully capable host reaches the skip check.
		t.Skip("host lacks a mandatory capability, gate mode refused before running tests")
	}
	if code != 75 || !strings.Contains(out, "tests skipped in gate mode") || !strings.Contains(out, "TestZzCapabilityAbsent") {
		t.Fatalf("gate mode passed a run with a skipped test: exit %d\n%s", code, out)
	}
	// The external dashboard trial is the one documented skip.
	dashboard := "package runner\n\nimport \"testing\"\n\nfunc TestDashboardProducerTrial(t *testing.T) {\n\tt.Skip(\"requires a running V3 pilot\")\n}\n"
	fixture = verifyFixture(t, map[string]string{"zz_new_test.go": verifyNewTest, "dashboard_trial_test.go": dashboard})
	code, out = runVerify(t, fixture, []string{"MW_VERIFY_MODE=gate"})
	if code != 0 || !strings.Contains(out, "FULL run passed") || !strings.Contains(out, verifyMarker) {
		t.Fatalf("gate mode did not pass a full run: exit %d\n%s", code, out)
	}
}

// In full gate mode the queue benchmark runs instead of skipping: when the
// package contains a test reading MW_QUEUE_BENCH, verify-runner sets it to 1
// rather than allowlisting the skip. Without that benchmark, as on the
// current base, the flag stays unset.
func TestVerifyEntryGateEnablesQueueBench(t *testing.T) {
	bench := "package runner\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\nfunc TestZzQueueBench(t *testing.T) {\n\tif os.Getenv(\"MW_QUEUE_BENCH\") != \"1\" {\n\t\tt.Skip(\"set MW_QUEUE_BENCH=1\")\n\t}\n\tt.Log(\"queue benchmark ran\")\n}\n"
	fixture := verifyFixture(t, map[string]string{"zz_new_test.go": verifyNewTest, "zz_queue_bench_test.go": bench})
	code, out := runVerify(t, fixture, []string{"MW_VERIFY_MODE=gate"})
	if code == 75 && strings.Contains(out, "missing ") {
		t.Skip("host lacks a mandatory capability, gate mode refused before running tests")
	}
	if code != 0 || !strings.Contains(out, "queue benchmark ran") || !strings.Contains(out, "--- PASS: TestZzQueueBench") {
		t.Fatalf("gate mode did not run the queue benchmark: exit %d\n%s", code, out)
	}
	absent := "package runner\n\nimport (\n\t\"os\"\n\t\"testing\"\n)\n\nfunc TestZzNoQueueBench(t *testing.T) {\n\tif os.Getenv(\"MW_QUEUE\" + \"_BENCH\") != \"\" {\n\t\tt.Fatal(\"queue benchmark flag set without a benchmark\")\n\t}\n}\n"
	fixture = verifyFixture(t, map[string]string{"zz_new_test.go": verifyNewTest, "zz_no_bench_test.go": absent})
	code, out = runVerify(t, fixture, []string{"MW_VERIFY_MODE=gate"})
	if code != 0 || !strings.Contains(out, "--- PASS: TestZzNoQueueBench") || strings.Contains(out, "queue benchmark present") {
		t.Fatalf("gate mode set MW_QUEUE_BENCH without a queue benchmark: exit %d\n%s", code, out)
	}
}
