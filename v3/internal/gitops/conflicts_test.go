package gitops

import (
	"errors"
	"testing"
)

// A genuine conflict names its paths. An unrelated branch is clean. Neither
// moves main or leaves a candidate, and a bad revision is no conflict.
func TestConflictsNamePaths(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	_, a := submit(t, repo, base, "same", "first")
	_, b := submit(t, repo, base, "same", "second")
	_, c := submit(t, repo, base, "other", "unrelated")
	check(t, Publish(ctx, repo, base, a))
	paths, err := Conflicts(ctx, repo, a, b)
	if !errors.Is(err, ErrConflict) || len(paths) != 1 || paths[0] != "same" {
		t.Fatal("expected a conflict on same", paths, err)
	}
	for _, head := range []string{c, a, base} {
		if paths, err = Conflicts(ctx, repo, a, head); err != nil || paths != nil {
			t.Fatal("expected a clean merge", head, paths, err)
		}
	}
	if mustGit(t, repo, "rev-parse", main) != a || mustGit(t, repo, "for-each-ref", "refs/mw/candidates") != "" {
		t.Fatal("the check moved main or left a candidate")
	}
	if _, err = Conflicts(ctx, repo, a, "HEAD"); err == nil || errors.Is(err, ErrConflict) {
		t.Fatal("an invalid revision was reported as a conflict", err)
	}
}
