package gitops

import (
	"context"
	"errors"
)

// Combine merges submissions onto current main in order. A head that
// conflicts with the combination is left out. ErrConflict means none fit.
func Combine(ctx context.Context, repo, base string, heads []string) (string, []bool, error) {
	tip, err := Base(ctx, repo)
	if err != nil {
		return "", nil, err
	}
	if tip != base {
		return "", nil, ErrStaleBase
	}
	return CombineOn(ctx, repo, base, heads)
}

// CombineOn integrates a batch onto the ordered predecessor.
func CombineOn(ctx context.Context, repo, base string, heads []string) (string, []bool, error) {
	if err := commit(ctx, repo, base); err != nil {
		return "", nil, err
	}
	included := make([]bool, len(heads))
	current, found := base, false
	for i, head := range heads {
		next, err := integrate(ctx, repo, current, head)
		if errors.Is(err, ErrConflict) {
			continue
		} else if err != nil {
			return "", nil, err
		}
		current, included[i], found = next, true, true
	}
	if !found {
		return "", included, ErrConflict
	}
	return current, included, nil
}
