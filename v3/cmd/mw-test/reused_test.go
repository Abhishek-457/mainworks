package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestReusedSuitesValidation(t *testing.T) {
	for raw, want := range map[string]string{
		"":              "",
		`[]`:            `[]`,
		`["a"]`:         `["a"]`,
		`["b","a"]`:     `["b","a"]`,
		`["a.spec.ts"]`: `["a.spec.ts"]`,
	} {
		got, err := reusedSuites(raw)
		if err != nil || got != want {
			t.Fatalf("reusedSuites(%q) = %q, %v", raw, got, err)
		}
	}
	for _, raw := range []string{"a", `["a","a"]`, `["bad id"]`, `["$(touch x)"]`, `[1]`, `{"a":1}`} {
		if got, err := reusedSuites(raw); err == nil {
			t.Fatalf("reusedSuites(%q) accepted %q", raw, got)
		}
	}
}

// The validated MW_REUSED_SUITES travels into the test container as data,
// exactly like MW_REVISION.
func TestReusedSuitesForwarding(t *testing.T) {
	sha := checkout(t)
	var out, log bytes.Buffer
	script := `test "$MW_REUSED_SUITES" = '["journey","unit"]'
printf '%s' "$MW_REUSED_SUITES"`
	code := run([]string{"-image", pin, "-hosts", "local", "--", script}, sha, `["journey","unit"]`, &out, &log, filepath.Join(os.Getenv("HOME"), "admission.lock"))
	if code != 0 || out.String() != `["journey","unit"]` {
		t.Fatalf("code %d, output %s, %s", code, out.String(), log.String())
	}
	// An invalid payload is a configuration fault, never a run.
	log.Reset()
	if code := run([]string{"-image", pin, "-hosts", "local", "--", "true"}, sha, `not json`, &out, &log, filepath.Join(os.Getenv("HOME"), "admission.lock")); code != 75 || !strings.Contains(log.String(), "MW_REUSED_SUITES") {
		t.Fatalf("invalid MW_REUSED_SUITES: code %d, %s", code, log.String())
	}
}
