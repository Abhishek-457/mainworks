package runner

// Focused test for the shipped scripts/lead-follow-up adapter. It runs the
// real script with fake local Leads and checks input, output and fail-closed
// behavior without a database.

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
)

func adapterScript(t *testing.T, dir string) string {
	t.Helper()
	adapter := filepath.Join(dir, "lead-follow-up")
	data, err := os.ReadFile(filepath.Join("..", "..", "scripts", "lead-follow-up"))
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(adapter, data, 0o700); err != nil {
		t.Fatal(err)
	}
	return adapter
}

// runAdapter runs the real adapter with an optional Lead script and brief.
func runAdapter(t *testing.T, lead, brief string) string {
	t.Helper()
	dir := t.TempDir()
	adapter := adapterScript(t, dir)
	args := []string{adapter}
	if lead != "" {
		path := filepath.Join(dir, "lead")
		if err := os.WriteFile(path, []byte(lead), 0o700); err != nil {
			t.Fatal(err)
		}
		args = append(args, path)
	}
	cmd := exec.Command(args[0], args[1:]...)
	cmd.Stdin = strings.NewReader(brief)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + dir}
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("adapter failed: %v %s", err, out)
	}
	return string(out)
}

func TestLeadFollowUpAdapter(t *testing.T) {
	brief := `{"id":7,"plannable":true,"revision":"abc"}`
	plan := `{"action":"retry","diagnosis":"d","correction":"c","regression":"r","revision":"abc"}`

	// A working Lead passes its JSON answer through unchanged.
	got := runAdapter(t, "#!/bin/sh -e\ntest \"$MW_PLANNER_MODE\" = follow-up\ncat <<'ANSWER'\n"+plan+"\nANSWER\n", brief)
	if strings.TrimSpace(got) != plan {
		t.Fatalf("plan answer: %q", got)
	}

	// A bare retry is refused and escalates: a model Lead needs a plan.
	got = runAdapter(t, "#!/bin/sh\nprintf 'retry\\n'\n", brief)
	if !strings.Contains(got, `"action":"escalate"`) || !strings.Contains(got, "bare retry") {
		t.Fatalf("bare retry accepted: %q", got)
	}

	// An oversized answer is escalated whole, never truncated into a
	// potentially valid prefix.
	bridge := "#!/bin/sh\nprintf '%s' '" + `{"action":"escalate","reason":"` + strings.Repeat("x", 70000) + `"}` + "'\n"
	got = runAdapter(t, bridge, brief)
	if !strings.Contains(got, `"action":"escalate"`) || !strings.Contains(got, "too large") {
		t.Fatalf("oversized answer not refused: %.120q", got)
	}
	if strings.Contains(got, strings.Repeat("x", 1000)) {
		t.Fatal("the oversized answer leaked through")
	}

	// A missing, relative, failing or silent Lead escalates.
	if got := runAdapter(t, "", brief); !strings.Contains(got, `"action":"escalate"`) || !strings.Contains(got, "exactly one Lead executable") {
		t.Fatalf("no argument: %q", got)
	}
	dir := t.TempDir()
	adapter := adapterScript(t, dir)
	out, err := exec.Command(adapter, "lead").Output()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"action":"escalate"`) || !strings.Contains(string(out), "absolute path") {
		t.Fatalf("relative Lead: %q", out)
	}
	for name, script := range map[string]string{
		"fails": "#!/bin/sh\nexit 3\n",
		"empty": "#!/bin/sh\n",
	} {
		if got := runAdapter(t, script, brief); !strings.Contains(got, `"action":"escalate"`) {
			t.Fatalf("%s: adapter answered %q", name, got)
		}
	}

	// A non-executable Lead file escalates.
	dead := filepath.Join(dir, "lead")
	if err := os.WriteFile(dead, []byte("#!/bin/sh\ncat\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	out, err = exec.Command(adapter, dead).Output()
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(out), `"action":"escalate"`) || !strings.Contains(string(out), "executable") {
		t.Fatalf("non-executable Lead: %q", out)
	}
}
