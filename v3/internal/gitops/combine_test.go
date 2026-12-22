package gitops

import (
	"errors"
	"path/filepath"
	"testing"
)

func TestCombine(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	_, a := submit(t, repo, base, "a", "first")
	_, b := submit(t, repo, base, "b", "second")
	_, c := submit(t, repo, base, "a", "conflicting")
	combined, included, err := Combine(ctx, repo, base, []string{a, b, c})
	check(t, err)
	replay, _, err := Combine(ctx, repo, base, []string{a, b, c})
	check(t, err)
	preview := filepath.Join(t.TempDir(), "combined")
	check(t, Checkout(ctx, repo, combined, preview))
	if !included[0] || !included[1] || included[2] || replay != combined || mustGit(t, preview, "ls-files") != "a\nb" || mustGit(t, repo, "rev-parse", main) != base {
		t.Fatal("unexpected combined candidate", included)
	}
	check(t, Publish(ctx, repo, base, combined))
	_, _, stale := Combine(ctx, repo, base, []string{c})
	if _, _, err = Combine(ctx, repo, combined, []string{c}); !errors.Is(err, ErrConflict) || !errors.Is(stale, ErrStaleBase) {
		t.Fatal(err, stale)
	}
}
