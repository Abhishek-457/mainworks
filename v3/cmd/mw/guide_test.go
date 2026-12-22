package main

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"mainworks.local/v3/internal/gitops"
)

// The packaged guide consumer checks the digest and base before copying the
// operator draft onto AGENTS.md in a checkout, with no per-project adapter.
func TestGuideApply(t *testing.T) {
	dir := t.TempDir()
	bare, work := filepath.Join(dir, "repo.git"), filepath.Join(dir, "work")
	for _, args := range [][]string{
		{"init", "-q", "--bare", "-b", "main", bare},
		{"init", "-q", "-b", "main", work},
	} {
		cmd := exec.Command("git", args...)
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatal(err, string(out))
		}
	}
	write := func(name, text string) {
		t.Helper()
		if err := os.WriteFile(filepath.Join(work, name), []byte(text), 0o644); err != nil {
			t.Fatal(err)
		}
	}
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = work
		cmd.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=T", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=T", "GIT_COMMITTER_EMAIL=t@example.invalid")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatal(args, err, string(out))
		}
	}
	write("README.md", "readme\n")
	git("add", "-A")
	git("commit", "-q", "-m", "base")
	git("push", "-q", bare, "HEAD:refs/heads/main")
	ctx := t.Context()
	rev, blob, _, err := gitops.ReadGuide(ctx, bare)
	if err != nil {
		t.Fatal(err)
	}
	checkout := filepath.Join(dir, "checkout")
	if err := gitops.Checkout(ctx, bare, rev, checkout); err != nil {
		t.Fatal(err)
	}
	drafts := filepath.Join(dir, "drafts")
	if err := os.Mkdir(drafts, 0o700); err != nil {
		t.Fatal(err)
	}
	text := "# Guide\nNew rule.\n"
	sum := sha256.Sum256([]byte(text))
	digest := hex.EncodeToString(sum[:])
	draft := filepath.Join(drafts, digest+".md")
	if err := os.WriteFile(draft, []byte(text), 0o600); err != nil {
		t.Fatal(err)
	}
	// Wrong base refuses.
	if err := run([]string{"guide-apply", draft, checkout, "deadbeef"}); err == nil {
		t.Fatal("accepted a stale base")
	}
	if err := run([]string{"guide-apply", draft, checkout, blob}); err != nil {
		t.Fatal(err)
	}
	kept, err := os.ReadFile(filepath.Join(checkout, "AGENTS.md"))
	if err != nil || string(kept) != text {
		t.Fatal("guide not applied", err, string(kept))
	}
	// A draft whose bytes no longer match its digest name refuses.
	if err := os.WriteFile(draft, []byte("changed\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	other := filepath.Join(dir, "other")
	if err := os.Mkdir(other, 0o700); err != nil {
		t.Fatal(err)
	}
	if err := run([]string{"guide-apply", draft, other, ""}); err == nil {
		t.Fatal("accepted draft bytes that do not match the digest")
	}
	// Wrong argument counts print usage.
	for _, args := range [][]string{{"guide-apply"}, {"guide-apply", "a"}, {"guide-apply", "a", "b", "c", "d"}} {
		if err := run(args); err == nil {
			t.Fatal("accepted", args)
		}
	}
}
