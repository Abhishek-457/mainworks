package main

import (
	"bytes"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

const gates = `[
 {"check":"browser-tests/","command":"sh browser","paths":["web/","src/server/routes.ts"]},
 {"check":"test","command":"sh run","selection":{"command":"sh select-tests","pattern":"^tests/[\\w./-]+\\.test\\.ts$","durations":"timing.json"}}
]`

func write(t *testing.T, path, content string) {
	t.Helper()
	if err := os.WriteFile(path, []byte(content), 0600); err != nil {
		t.Fatal(err)
	}
}

func commit(t *testing.T) string {
	t.Helper()
	for _, args := range [][]string{{"add", "."}, {"-c", "user.name=Test", "-c", "user.email=gate@example.invalid", "commit", "-qm", "change"}} {
		if out, err := exec.Command("git", args...).CombinedOutput(); err != nil {
			t.Fatal(err, string(out))
		}
	}
	head, err := git("rev-parse", "HEAD")
	if err != nil {
		t.Fatal(err)
	}
	return strings.TrimSpace(head)
}

func fixture(t *testing.T, policy string) string {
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
	write(t, "mainworks.json", `{"delivery":{"mergeGate":{"preMerge":`+policy+`}}}`)
	write(t, "web/page", "original")
	write(t, "browser", `echo browser >> actual
exit "${BROWSER_EXIT:-0}"`)
	write(t, "select-tests", `test -n "$MAINWORKS_SELECTION_BASE" || exit 1
printf '%s\n' "$@" > changed
printf '%s\n' "${SELECTION:-affected: chosen
tests/a.test.ts}"`)
	write(t, "run", `for file; do sh "$file" || exit 1; done`)
	write(t, "tests/a.test.ts", "echo a >> actual")
	write(t, "tests/b.test.ts", "echo b >> actual")
	return commit(t)
}

func TestRequiredCoverage(t *testing.T) {
	for _, test := range []struct{ name, path, proofs, selection, ran string }{
		{"exact file", "src/server/routes.ts", "", "", "browser\na\n"},
		{"nearby file", "src/server/routes.tsx", "", "", "a\n"},
		{"directory", "web/details", "", "", "browser\na\n"},
		{"prefix is not a directory", "web-old", "", "", "a\n"},
		{"bound check overrides paths", "api", `["check:browser-tests/"]`, "", "browser\na\n"},
		{"moved out of directory", "renamed", "", "", "browser\na\n"},
		{"empty selection runs all", "README", "", "affected: documentation", "a\nb\n"},
		{"full runs all", "build", "", "full: config\ntests/b.test.ts", "a\nb\n"},
	} {
		t.Run(test.name, func(t *testing.T) {
			base := fixture(t, gates)
			if test.path == "renamed" {
				if err := os.Rename("web/page", test.path); err != nil {
					t.Fatal(err)
				}
			} else {
				write(t, test.path, "change")
			}
			// Proposals cannot remove base checks from their own trial.
			write(t, "mainworks.json", `{}`)
			head := commit(t)
			t.Setenv("SELECTION", test.selection)
			var log bytes.Buffer
			if err := run(base, head, test.proofs, &log); err != nil {
				t.Fatal(err, log.String())
			}
			actual, err := os.ReadFile("actual")
			if err != nil || string(actual) != test.ran {
				t.Fatalf("ran %q, %v", actual, err)
			}
			changed, _ := os.ReadFile("changed")
			if !strings.Contains(string(changed), test.path) || !strings.Contains(log.String(), "PASS test") || !strings.Contains(log.String(), head) {
				t.Fatalf("paths %q, log %s", changed, log.String())
			}
		})
	}
}

func TestNoFalsePass(t *testing.T) {
	base := fixture(t, gates)
	write(t, "web/page", "updated")
	revision := commit(t)
	for _, test := range []struct {
		label, proofs, selection, exit string
		failure                        bool
	}{
		{"undeclared", `["check:unknown"]`, "", "", false},
		{"missing test", "", "affected: changed\ntests/gone.test.ts", "", false},
		{"bad selector protocol", "", "unexpected", "", false},
		{"browser defect", "", "", "1", true},
		{"infrastructure retry", "", "", "75", false},
	} {
		t.Run(test.label, func(t *testing.T) {
			t.Setenv("SELECTION", test.selection)
			t.Setenv("BROWSER_EXIT", test.exit)
			var log bytes.Buffer
			err := run(base, revision, test.proofs, &log)
			var f *failed
			if err == nil || errors.As(err, &f) != test.failure || strings.Contains(log.String(), "preMerge passed=") {
				t.Fatal(err, log.String())
			}
		})
	}
	var log bytes.Buffer
	if run(base, base, "", &log) == nil {
		t.Fatal("wrong revision accepted")
	}
	write(t, "web/page", "dirty")
	if run(base, revision, "", &log) == nil {
		t.Fatal("uncommitted code accepted")
	}
}

func TestUnsupportedContract(t *testing.T) {
	for _, policy := range []string{`[]`, `[{"check":"build","source":"workflow"}]`, `[{"check":"db","command":"test","services":["postgres"]}]`, `[{"check":"x","command":"true","paths":["other/"]}]`} {
		t.Run(policy, func(t *testing.T) {
			base := fixture(t, policy)
			write(t, "web/page", "updated")
			var log bytes.Buffer
			if run(base, commit(t), "", &log) == nil {
				t.Fatal("unexpected pass", log.String())
			}
		})
	}
}

func TestRequiredSuites(t *testing.T) {
	base := fixture(t, gates)
	write(t, "api", "change")
	head := commit(t)
	dir := t.TempDir()
	var log bytes.Buffer
	// Without a declaration only the suite selected for the edit runs.
	if err := runSuites(base, head, "", "", "", &log); err != nil {
		t.Fatal(err, log.String())
	}
	if actual, _ := os.ReadFile("actual"); string(actual) != "a\n" {
		t.Fatalf("ran %q", actual)
	}
	if err := os.Remove("actual"); err != nil {
		t.Fatal(err)
	}
	results := filepath.Join(dir, "results.json")
	if err := runSuites(base, head, "", `["browser-tests/","test"]`, results, &log); err != nil {
		t.Fatal(err, log.String())
	}
	if actual, _ := os.ReadFile("actual"); string(actual) != "browser\na\n" {
		t.Fatalf("ran %q", actual)
	}
	var receipt struct {
		Revision string
		Suites   []suiteResult
	}
	data, err := os.ReadFile(results)
	if err != nil || json.Unmarshal(data, &receipt) != nil || receipt.Revision != head || len(receipt.Suites) != 2 ||
		receipt.Suites[0] != (suiteResult{"browser-tests/", "passed", 1}) || receipt.Suites[1] != (suiteResult{"test", "passed", 1}) {
		t.Fatalf("receipt %s, %v", data, err)
	}
	// An undeclared suite is a configuration fault, never a defect or a pass.
	other := filepath.Join(dir, "other.json")
	err = runSuites(base, head, "", `["journey"]`, other, &log)
	var f *failed
	if err == nil || errors.As(err, &f) {
		t.Fatal(err)
	}
	if _, statErr := os.Stat(other); !os.IsNotExist(statErr) {
		t.Fatal("wrote results for an unexecuted suite")
	}
}
