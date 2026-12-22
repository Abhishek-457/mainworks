package doctor

import (
	"context"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// The doctor executable runs with no credentials: the caller's HOME and
// token variables are never forwarded into its environment, matching the
// documented protocol.
func TestCallDoesNotForwardHome(t *testing.T) {
	dir := t.TempDir()
	script := filepath.Join(dir, "doctor")
	body := "#!/bin/sh\nenv | grep -E '^(HOME|GH_TOKEN|AWS_)=' > " + filepath.Join(dir, "env.txt") + "\nprintf '%s' '{\"code\":\"ok-set\",\"diagnosis\":\"d\",\"action\":\"none\"}'\n"
	if err := os.WriteFile(script, []byte(body), 0700); err != nil {
		t.Fatal(err)
	}
	t.Setenv("HOME", "/home/operator-with-credentials")
	t.Setenv("GH_TOKEN", "secret")
	if _, err := Call(context.Background(), script, Request{Task: 1, Stage: "verifying", Epoch: 1}); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(filepath.Join(dir, "env.txt"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(data), "HOME=") || strings.Contains(string(data), "GH_TOKEN=") || strings.Contains(string(data), "AWS_") {
		t.Fatal("credential environment leaked into the doctor process:", string(data))
	}
}
