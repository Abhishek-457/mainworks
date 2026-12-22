package gitops

import (
	"context"
	"errors"
	"slices"
	"strings"
)

// Conflicts reports the paths where head conflicts with base, using the
// same merge-tree merge as Candidate. It writes no commit or ref and runs
// nothing from the submission. A clean merge returns no paths and no error.
// A conflict returns its sorted paths with ErrConflict. Any other error is an
// infrastructure fault and must never be reported to a Builder as a defect.
func Conflicts(ctx context.Context, repo, base, head string) ([]string, error) {
	if err := bare(ctx, repo); err != nil {
		return nil, err
	}
	for _, id := range []string{base, head} {
		if err := commit(ctx, repo, id); err != nil {
			return nil, err
		}
	}
	for _, pair := range [][2]string{{base, head}, {head, base}} {
		if ok, err := ancestor(ctx, repo, pair[0], pair[1]); ok || err != nil {
			return nil, err
		}
	}
	out, err := gitOutput(ctx, repo, "", false, "merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", base, head)
	if err == nil {
		return nil, nil
	}
	if !exitOne(err) {
		return nil, err
	}
	// The first field is the tree. Conflicted paths follow, NUL separated.
	var paths []string
	for i, field := range strings.Split(string(out), "\x00") {
		if i > 0 && field != "" && !slices.Contains(paths, field) {
			paths = append(paths, field)
		}
	}
	if len(paths) == 0 {
		return nil, errors.New("merge-tree reported a conflict without naming a path")
	}
	slices.Sort(paths)
	return paths, ErrConflict
}
