package gitops

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func mustGit(t *testing.T, dir string, args ...string) string {
	t.Helper()
	out, err := git(t.Context(), dir, args...)
	check(t, err)
	return out
}

func project(t *testing.T) (string, string) {
	t.Helper()
	dir := t.TempDir()
	mustGit(t, dir, "init", "--bare", "--initial-branch=main")
	tree := mustGit(t, dir, "mktree")
	sha := mustGit(t, dir, "commit-tree", tree, "-m", "Initial")
	mustGit(t, dir, "update-ref", main, sha)
	return dir, sha
}

func TestCaseProofRequiresRegularFile(t *testing.T) {
	repo, base := project(t)
	dir := filepath.Join(t.TempDir(), "candidate")
	check(t, Checkout(t.Context(), repo, base, dir))
	path := filepath.Join(dir, "e2e", "cases", "invoice.json")
	check(t, os.MkdirAll(filepath.Dir(path), 0700))
	spec := `{"id":"invoice","steps":[1]}`
	check(t, os.WriteFile(path, []byte(spec), 0600))
	mustGit(t, dir, "add", ".")
	mustGit(t, dir, "commit", "-qm", "regular scenario")
	regular, err := Submit(t.Context(), repo, dir, base)
	check(t, err)
	if CaseProof(t.Context(), repo, regular, "e2e:invoice") == "" {
		t.Fatal("regular scenario was rejected")
	}

	check(t, os.Remove(path))
	check(t, os.Symlink(spec, path))
	mustGit(t, dir, "add", ".")
	mustGit(t, dir, "commit", "-qm", "replace scenario with symlink")
	link, err := Submit(t.Context(), repo, dir, base)
	check(t, err)
	if proof := CaseProof(t.Context(), repo, link, "e2e:invoice"); proof != "" {
		t.Fatalf("symlink received a scenario proof: %s", proof)
	}
}

func submit(t *testing.T, repo, base, file, content string) (string, string) {
	t.Helper()
	ctx := t.Context()
	dir := filepath.Join(t.TempDir(), "builder")
	check(t, Checkout(ctx, repo, base, dir))
	check(t, os.WriteFile(filepath.Join(dir, file), []byte(content), 0600))
	mustGit(t, dir, "add", file)
	mustGit(t, dir, "commit", "-qm", content)
	sha, err := Submit(ctx, repo, dir, base)
	check(t, err)
	if sha != mustGit(t, dir, "rev-parse", "HEAD") || sha != mustGit(t, repo, "rev-parse", "refs/mw/submissions/"+sha) {
		t.Fatal("submission is not the Builder HEAD")
	}
	return dir, sha
}

func TestIntegration(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	dir, a := submit(t, repo, base, "a", "first")
	_, b := submit(t, repo, base, "b", "second")
	repeated, err := Submit(ctx, repo, dir, base)
	check(t, err)
	if repeated != a || mustGit(t, repo, "rev-parse", main) != base {
		t.Fatal("submission moved main or changed on retry")
	}
	if Release(ctx, repo, a, "v0") == nil {
		t.Fatal("released unlanded change")
	}
	ff, err := Candidate(ctx, repo, base, a)
	check(t, err)
	if ff != a {
		t.Fatal("fast-forward should keep the tested commit")
	}
	check(t, Publish(ctx, repo, base, a))
	if _, err = Candidate(ctx, repo, base, b); !errors.Is(err, ErrStaleBase) {
		t.Fatalf("prepared on stale base: %v", err)
	}
	if err = Publish(ctx, repo, base, b); !errors.Is(err, ErrStaleBase) {
		t.Fatalf("published stale base: %v", err)
	}
	if Publish(ctx, repo, a, b) == nil {
		t.Fatal("accepted non-fast-forward")
	}
	if _, err = Submit(ctx, repo, dir, b); err == nil {
		t.Fatal("accepted unrelated assignment")
	}
	merge, err := Candidate(ctx, repo, a, b)
	check(t, err)
	replay, err := Candidate(ctx, repo, a, b)
	check(t, err)
	if merge != replay || mustGit(t, repo, "show", "-s", "--format=%P", merge) != a+" "+b {
		t.Fatal("integration candidate changed or has wrong parents")
	}
	// Before publication only an object ID names this commit in the bare repo.
	preview := filepath.Join(t.TempDir(), "integration")
	check(t, Checkout(ctx, repo, merge, preview))
	if mustGit(t, preview, "rev-parse", "HEAD") != merge || mustGit(t, preview, "remote") != "" || mustGit(t, preview, "rev-parse", "--abbrev-ref", "HEAD") != "HEAD" {
		t.Fatal("preview must be detached and local")
	}
	if mustGit(t, preview, "ls-files") != "a\nb" {
		t.Fatal("missing integrated change")
	}
	check(t, Publish(ctx, repo, a, merge))
	check(t, Publish(ctx, repo, a, merge))
	check(t, Publish(ctx, repo, base, a))
	if mustGit(t, repo, "rev-parse", main) != merge {
		t.Fatal("replay moved main backward")
	}
	check(t, Release(ctx, repo, merge, "v1"))
	check(t, Release(ctx, repo, merge, "v1"))
	if Release(ctx, repo, a, "v1") == nil || mustGit(t, repo, "rev-parse", "refs/tags/v1") != merge {
		t.Fatal("release tag mutated")
	}
	if Release(ctx, repo, a, "../main") == nil {
		t.Fatal("invalid release tag was accepted")
	}
	check(t, os.Rename(repo, repo+"-moved"))
	defer os.Rename(repo+"-moved", repo)
	mustGit(t, preview, "fsck", "--full")
}

func TestConflictAndScope(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	dir, a := submit(t, repo, base, "same", "first")
	_, b := submit(t, repo, base, "same", "second")
	check(t, Publish(ctx, repo, base, a))
	if _, err := Candidate(ctx, repo, a, b); !errors.Is(err, ErrConflict) {
		t.Fatalf("missing conflict: %v", err)
	}
	if mustGit(t, repo, "rev-parse", main) != a {
		t.Fatal("conflict changed main")
	}
	for _, bad := range []string{dir, ".", "https://example.invalid/test.git"} {
		if _, err := Base(ctx, bad); err == nil {
			t.Errorf("unexpectedly accepted %q", bad)
		}
	}
	if Publish(ctx, repo, a, "HEAD") == nil || Release(ctx, repo, strings.Repeat("0", 40), "v1") == nil {
		t.Fatal("require full commit ID")
	}
}

func TestCompetingPublishers(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	_, a := submit(t, repo, base, "a", "first")
	_, b := submit(t, repo, base, "b", "second")
	results := make(chan error, 2)
	for _, id := range []string{a, b} {
		go func() { results <- Publish(ctx, repo, base, id) }()
	}
	first, second := <-results, <-results
	if first != nil {
		first, second = second, first
	}
	if first != nil || !errors.Is(second, ErrStaleBase) {
		t.Fatalf("expected one successful publish and one stale base, got %v and %v", first, second)
	}
}
