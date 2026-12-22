package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestQASetup(t *testing.T) {
	dir := t.TempDir()
	report := func(project, share string) string {
		t.Helper()
		var out bytes.Buffer
		if err := qaSetup(&out, project, share); err != nil {
			t.Fatal(err)
		}
		return out.String()
	}
	has := func(out string, want ...string) {
		t.Helper()
		for _, s := range want {
			if !strings.Contains(out, s) {
				t.Fatalf("missing %q in\n%s", s, out)
			}
		}
	}
	lacks := func(out string, bad ...string) {
		t.Helper()
		for _, s := range bad {
			if strings.Contains(out, s) {
				t.Fatalf("unexpected %q in\n%s", s, out)
			}
		}
	}
	var example map[string]any
	if err := json.Unmarshal([]byte(qaExample), &example); err != nil || example["InteractiveQA"] == nil || example["InteractivePaths"] == nil || example["QAArchive"] == nil || example["InteractiveSteps"] == nil {
		t.Fatal("example is not a copyable configuration", err)
	}
	t.Setenv("MW_DATABASE_URL", "postgres://user:secret-pass@db/x")
	out := report("", "")
	has(out, "Project: not configured", "[UX]", "MW_SHARE_QA=1", `"InteractivePaths"`, "existing work finishes", "Sharing is disabled by default", "Sharing: MW_SHARE_QA is not 1 in this shell", "dashboard.env", "Driver: not configured", "Real run: not verified", "Set MW_PROJECT")
	lacks(out, "secret-pass", "Sharing: off")
	has(out, "InteractiveSteps and InteractiveMinutes limits stay out of the policy key", "Factory -> Settings shows the effective limits")

	path := filepath.Join(dir, "project.json")
	write := func(extra map[string]any) []byte {
		t.Helper()
		cfg := map[string]any{"Repo": filepath.Join(dir, "repo.git"), "Seconds": 60}
		for _, k := range []string{"Builder", "TestRunner", "Review", "Validate", "Deploy", "Live"} {
			cfg[k] = "true"
		}
		for k, v := range extra {
			cfg[k] = v
		}
		b, err := json.Marshal(cfg)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
		return b
	}
	write(map[string]any{"InteractiveQA": "relative/wrapper", "QAArchive": "/tmp/archive"})
	has(report(path, ""), "configuration rejected", "InteractiveQA must be")

	write(nil)
	has(report(path, ""), "Interactive QA: not configured", "Driver: not configured", "Add QAArchive", "add InteractiveQA")

	wrapper := filepath.Join(dir, "wrapper")
	if err := os.WriteFile(wrapper, []byte("#!/bin/sh\ntouch \"$0.ran\"\n"), 0700); err != nil {
		t.Fatal(err)
	}
	archive := filepath.Join(dir, "archive")
	saved := write(map[string]any{"InteractiveQA": wrapper, "QAArchive": archive, "InteractivePaths": []string{"web/"}})
	has(report(path, ""), "install -d -m 0700 "+archive, "Driver: not configured", "changes under web/ or a [UX] title")
	if _, err := os.Stat(archive); !os.IsNotExist(err) {
		t.Fatal("qa-setup created the archive")
	}
	if err := os.Mkdir(archive, 0700); err != nil {
		t.Fatal(err)
	}
	has(report(path, ""), "Driver: configured", "Real run: not verified. No interactive screenshots", "Verify a real run", "Limits: 8 steps and 10 minutes", "InteractiveSteps (1 to 60)")

	// Screenshots are archived for blocked and failed attempts too, so they never prove a pass.
	run := filepath.Join(archive, "work-7-abc")
	if err := os.Mkdir(run, 0700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(run, "interactive-1.png"), []byte("png"), 0600); err != nil {
		t.Fatal(err)
	}
	out = report(path, "1")
	has(out, "Driver: configured", "Real run: not verified by this command", "outcome not checked", "Confirm a real run", "Sharing: MW_SHARE_QA=1 in this shell", "cannot read")
	lacks(out, "Real run: verified", "- None.")

	if b, err := os.ReadFile(path); err != nil || !bytes.Equal(b, saved) {
		t.Fatal("project file changed", err)
	}
	if _, err := os.Stat(wrapper + ".ran"); !os.IsNotExist(err) {
		t.Fatal("qa-setup started the wrapper")
	}
	if entries, _ := os.ReadDir(archive); len(entries) != 1 {
		t.Fatal("qa-setup wrote to the archive", entries)
	}

	// Evidence without a configured driver is never reported as a run.
	write(map[string]any{"QAArchive": archive})
	out = report(path, "")
	has(out, "Interactive QA: not configured", "Driver: not configured", "Real run: not verified. Configure the driver first")
	lacks(out, "outcome not checked", "Real run: verified")
}
