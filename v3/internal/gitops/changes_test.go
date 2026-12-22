package gitops

import (
	"slices"
	"testing"
)

func TestChangedPathsIncludesDeletions(t *testing.T) {
	ctx := t.Context()
	repo, base := project(t)
	dir, added := submit(t, repo, base, "app.js", "ui")
	mustGit(t, dir, "rm", "-q", "app.js")
	mustGit(t, dir, "commit", "-qm", "remove ui")
	removed, err := Submit(ctx, repo, dir, added)
	check(t, err)
	for _, tc := range []struct{ from, to string }{{base, added}, {added, removed}} {
		got, err := ChangedPaths(ctx, repo, tc.from, tc.to)
		check(t, err)
		if !slices.Equal(got, []string{"app.js"}) {
			t.Fatal(got)
		}
	}
	if _, err := ChangedPaths(ctx, repo, base, "HEAD"); err == nil {
		t.Fatal("require full commit IDs")
	}
}
