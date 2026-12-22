package runner

import (
	"context"
	"errors"
	"fmt"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// conflictBatch bounds the submissions inspected in one pass.
const conflictBatch = 8

// afterConflictCheck lets tests move main between an inspection and its
// record. It does nothing in production.
var afterConflictCheck = func() {}

// ScanConflicts checks queued submissions against current main while they
// wait for the Test Runner, so a conflict reaches its Builder without waiting
// for the candidate ahead. The dispatch loop calls it beside the workers, so
// it adds no scheduler. Each submission is inspected once per main revision.
// A clean result never approves or skips a check. Main is reread once per
// pass before any result of that pass is recorded, clean or conflicting: if
// it moved during the inspection, the whole pass is dropped and the next pass
// checks the new main. One reread per pass bounds how often the branch is
// polled. Git errors are returned for the log, never recorded as defects, and
// cannot consume the bounded scan: unreadable entries are set aside for this
// pass only, so healthy work behind them is still inspected and they are
// retried later. Rehearsal projects stay on their audited base.
func (p Project) ScanConflicts(ctx context.Context, s *ledger.Store) error {
	if len(p.RehearsalChecks) > 0 {
		return nil
	}
	base, err := p.Base(ctx)
	if err != nil {
		return err
	}
	failures := p.releaseDiverged(ctx, s, base)
	var skip []int64
	type observation struct {
		w     ledger.Work
		paths []string
	}
	for inspected := 0; inspected < conflictBatch; {
		queued, err := s.ConflictCandidates(ctx, base, conflictBatch-inspected, skip)
		if err != nil {
			return errors.Join(failures, err)
		}
		if len(queued) == 0 {
			return failures
		}
		var found []observation
		for _, w := range queued {
			paths, err := gitops.Conflicts(ctx, p.Repo, base, w.Head)
			afterConflictCheck()
			if err != nil && !errors.Is(err, gitops.ErrConflict) {
				// An infrastructure fault: move past it for this pass
				// without caching it as a success or a defect. The next
				// pass retries it, so recovery stays possible. Skipped
				// entries consume no inspection budget.
				failures = errors.Join(failures, fmt.Errorf("work %d: %w", w.ID, err))
				skip = append(skip, w.ID)
				continue
			}
			found = append(found, observation{w, paths})
			inspected++
		}
		if len(found) == 0 {
			continue
		}
		// Recheck main once per pass before applying any result, clean or
		// conflicting. If it moved during the inspection, every result of
		// the pass is stale and is dropped; the next pass checks the new
		// main. This is the only poll of main inside the loop.
		tip, err := p.Base(ctx)
		if err != nil {
			return errors.Join(failures, err)
		}
		if tip != base {
			return failures
		}
		for _, o := range found {
			if err = s.ConflictObserved(ctx, o.w, base, o.paths); err != nil && !errors.Is(err, ledger.ErrStale) && !errors.Is(err, ledger.ErrBusy) {
				failures = errors.Join(failures, fmt.Errorf("work %d: %w", o.w.ID, err))
			}
		}
	}
	return failures
}

// An outside push can leave every worker waiting behind a long review.
// The existing conflict scan already refreshes main. Preserve a chain
// still related in either direction, including a merge being published.
func (p Project) releaseDiverged(ctx context.Context, s *ledger.Store, base string) error {
	w, err := s.FirstCandidate(ctx)
	if err != nil || w.Stage == "approved" || w.Candidate == "" || w.Base == base || w.Candidate == base {
		return err
	}
	if related, err := gitops.Ancestor(ctx, p.Repo, base, w.Candidate); err != nil || related {
		return err
	}
	if related, err := gitops.Ancestor(ctx, p.Repo, w.Candidate, base); err != nil || related {
		return err
	}
	tip, err := p.Base(ctx)
	if err != nil || tip != base {
		return err
	}
	return s.RequeueDiverged(ctx, w, base)
}
