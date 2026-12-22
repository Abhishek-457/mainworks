package gitops

import (
	"context"
	"errors"
	"io"
	"os/exec"
	"strings"
)

// ChangedPaths lists every path that differs between two commits. A move
// reports its old and new path. A deletion reports the removed path.
func ChangedPaths(ctx context.Context, repo, base, candidate string) ([]string, error) {
	if err := bare(ctx, repo); err != nil {
		return nil, err
	}
	for _, id := range []string{base, candidate} {
		if err := commit(ctx, repo, id); err != nil {
			return nil, err
		}
	}
	out, err := git(ctx, repo, "diff-tree", "-r", "-z", "--no-renames", "--name-only", "--no-commit-id", base, candidate)
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, name := range strings.Split(out, "\x00") {
		if name != "" {
			paths = append(paths, name)
		}
	}
	return paths, nil
}

// DiffBytes measures the review patch without retaining a second copy of it.
func DiffBytes(ctx context.Context, repo, base, head string) (int64, error) {
	if !fullID.MatchString(base) || !fullID.MatchString(head) {
		return 0, errors.New("invalid batch revision")
	}
	cmd := exec.CommandContext(ctx, "git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "diff", "--no-ext-diff", "--no-textconv", "--binary", base, head, "--")
	cmd.Dir = repo
	cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "LC_ALL=C"}
	out, err := cmd.StdoutPipe()
	if err != nil {
		return 0, err
	}
	if err = cmd.Start(); err != nil {
		return 0, err
	}
	n, readErr := io.Copy(io.Discard, out)
	return n, errors.Join(readErr, cmd.Wait())
}
