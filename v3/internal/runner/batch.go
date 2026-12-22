package runner

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// batchLimit is the most items that share one Test Runner candidate.
// Rehearsal projects always run individually. Native work in a migrated
// installation may batch. The ledger keeps resumed, source-check, repair
// and solo work apart, including as the leader.
func (p Project) batchLimit() int {
	if p.ReleaseStrategy != "adaptive" || len(p.RehearsalChecks) > 0 {
		return 1
	}
	if p.MaxBatchSize == 0 {
		return 4
	}
	return p.MaxBatchSize
}

// Check for revocation while a sibling or predecessor is still running.
var leaseCheck = 5 * time.Second

// candidatePage is how many priority-ordered candidates one classification
// round reads from the ledger. Paging keeps memory bounded while the scan
// itself stays unbounded: an incompatible neighbor never consumes a member
// slot, however far behind it the next compatible item sits.
const candidatePage = 64

// batchGroup classifies one submission by test environment: the group its
// every changed path belongs to, read from the trusted repository outside
// any coordination transaction. An empty result means the submission is
// unclassified - the change touches no listed path, spans several groups,
// changes nothing, or its paths cannot be read - and it runs individually.
func (p Project) batchGroup(ctx context.Context, base, head string) (string, error) {
	if len(p.BatchGroups) == 0 {
		return "", nil
	}
	paths, err := gitops.ChangedPaths(ctx, p.Repo, base, head)
	if err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", nil
	}
	group := ""
	for _, path := range paths {
		g := ""
		for name, prefixes := range p.BatchGroups {
			for _, prefix := range prefixes {
				prefix = strings.TrimSuffix(prefix, "/")
				if path == prefix || strings.HasPrefix(path, prefix+"/") {
					g = name
				}
			}
		}
		if g == "" || (group != "" && group != g) {
			return "", nil
		}
		group = g
	}
	return group, nil
}

// batchKeys classifies the lead and enough ready candidates from their
// actual submitted change paths in Git. Plain reads with no leases held; the
// ledger re-checks each item's stage, lease and head when membership
// commits, so a stale head or a moved item simply runs individually. The
// candidate scan pages through the priority-ordered ready queue in the
// lead's Builder history until every member slot has a compatible item, so
// later compatible work passes an incompatible neighbor without waiting for
// another turn. Unclassified items are left out of the map and can never
// share a candidate; a candidate whose paths cannot be read is skipped
// instead of failing the lead. The second result reports whether groups are
// configured at all; an error means the lead's own classification is
// uncertain and it must run individually.
func (p Project) batchKeys(ctx context.Context, s *ledger.Store, lead ledger.Assignment, limit int) (map[int64]ledger.BatchKey, bool, error) {
	budget := os.Getenv("MW_BATCH_DIFF_BYTES")
	if len(p.BatchGroups) == 0 && budget == "" {
		return nil, false, nil
	}
	var remaining int64
	if budget != "" {
		n, err := strconv.ParseInt(budget, 10, 64)
		if err != nil || n <= 0 {
			return nil, true, errors.New("MW_BATCH_DIFF_BYTES must be positive")
		}
		remaining = n
	}
	classify := func(w ledger.Work) (string, int64, error) {
		group := "default"
		var err error
		if len(p.BatchGroups) > 0 {
			group, err = p.batchGroup(ctx, w.Base, w.Head)
		}
		if group == "" || err != nil || budget == "" {
			return group, 0, err
		}
		n, err := gitops.DiffBytes(ctx, p.Repo, w.Base, w.Head)
		if n > remaining {
			return "", 0, err
		}
		return group, n, err
	}
	keys := map[int64]ledger.BatchKey{}
	group, size, err := classify(lead.Work)
	if err != nil {
		return keys, true, err
	}
	if group == "" {
		return keys, true, nil
	}
	remaining -= size
	keys[lead.ID] = ledger.BatchKey{Head: lead.Head, Group: group}
	var afterPriority any
	afterID := int64(0)
	for need := limit - 1; need > 0; {
		cands, err := s.BatchCandidates(ctx, lead.ID, lead.Builders, afterPriority, afterID, candidatePage)
		if err != nil {
			return keys, true, err
		}
		for _, w := range cands {
			afterPriority, afterID = w.Priority, w.ID
			g, size, err := classify(w)
			if err != nil {
				continue
			}
			if g == group {
				remaining -= size
				keys[w.ID] = ledger.BatchKey{Head: w.Head, Group: g}
				need--
				if need == 0 {
					break
				}
			}
		}
		if len(cands) < candidatePage {
			break
		}
	}
	return keys, true, nil
}

// Stop the watcher before recording our own verdict. The lease-revocation
// monitor covers speculative assignments at every stage and shared group
// verification; the base-moved monitor covers running reviews and candidate
// validations, which pass a non-nil obsolete flag.
func monitorAssignment(job context.Context, s *ledger.Store, p Project, a ledger.Assignment, cancel context.CancelFunc, obsolete *atomic.Bool) func() {
	// The first lane can lose its lease too when a direct push invalidates
	// the entire chain. Stop its process so the next attempt can take the lock.
	if a.Stage != "verifying" && a.Stage != "review" && a.Stage != "validation" {
		return func() {}
	}
	watch, stop := context.WithCancel(job)
	done := make(chan struct{})
	go func() {
		defer close(done)
		watchLease(watch, s, p, a, cancel, obsolete)
	}()
	return func() {
		stop()
		<-done
	}
}

// watchLease stops an expensive stage as soon as it is conclusively
// obsolete, instead of waiting for Finish to reject its result. Two checks
// run on every tick, both reading authoritative ledger and Git state and
// both fenced by this assignment's own principal and epoch, so a newer
// assignment is never affected:
//
//   - The ledger no longer holds the lease: a replacement claimed the item.
//     An expired but unclaimed lease is left alone; Finish still refuses to
//     record a verdict from an expired assignment.
//   - Trusted main moved past the tested base AND the candidate has not
//     already landed. A speculative successor (QueueBase set) whose expected
//     predecessor has not landed yet keeps running while main is still an
//     ancestor of that QueueBase; unknown ancestry never cancels. A
//     candidate that already landed when its predecessor merged stays
//     publishable without moving main, so it keeps running too.
//
// An unreadable main never cancels; the publication compare-and-swap still
// fences the stale candidate at merge. Cancellation kills the process group
// and the runner then releases the account and trial resources. The runner
// stops the watcher before Finish, so it never reacts to our own verdict;
// a verdict that finished before the stop wins the race and stands.
func watchLease(ctx context.Context, s *ledger.Store, p Project, a ledger.Assignment, cancel context.CancelFunc, obsolete *atomic.Bool) {
	t := time.NewTicker(leaseCheck)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
		}
		if held, err := s.Holds(ctx, a); err == nil && !held {
			fmt.Fprintf(os.Stderr, "Work %d lost assignment %d, stopping its %s\n", a.ID, a.Epoch, a.Stage)
			cancel()
			return
		}
		if obsolete == nil || (a.Stage != "review" && a.Stage != "validation") || a.Base == "" {
			continue
		}
		current, err := p.Base(ctx)
		if err != nil || current == a.Base {
			continue
		}
		if a.QueueBase != "" {
			// Ordered speculative work stays useful while main advances along
			// the expected chain: the predecessor may still be pending. Only
			// divergence from that chain obsoletes the assignment, and even
			// then only when Git answers; unknown ancestry never cancels.
			if current == a.QueueBase {
				continue
			}
			ok, e := gitops.Ancestor(ctx, p.Repo, current, a.QueueBase)
			if e != nil || ok {
				continue
			}
		}
		if a.Candidate != "" {
			if landed, e := gitops.Landed(ctx, p.Repo, a.Candidate); e != nil || landed {
				continue
			}
		}
		if ctx.Err() != nil {
			return
		}
		obsolete.Store(true)
		fmt.Fprintf(os.Stderr, "Work %d assignment %d is obsolete: main moved to %s past base %s, stopping its %s\n", a.ID, a.Epoch, current, a.Base, a.Stage)
		cancel()
		return
	}
}

// verifyGroup tests one combined candidate for several claimed items. Each
// member keeps its own review, validation, proofs and live check.
func (p Project) verifyGroup(ctx context.Context, s *ledger.Store, limit time.Duration, all []ledger.Assignment) (ledger.Result, error) {
	job, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	stopWatch := monitorAssignment(job, s, p, all[0], cancel, nil)
	defer func() { stopWatch() }()
	start := time.Now()
	heads := make([]string, len(all))
	for i, a := range all {
		heads[i] = a.Head
	}
	shared := ledger.Result{Outcome: "retry"}
	var included []bool
	var ids []string
	var err error
	shared.Base, err = p.Base(job)
	if err == nil {
		if prior := all[0].QueueBase; prior != "" {
			var ok bool
			ok, err = gitops.Ancestor(job, p.Repo, shared.Base, prior)
			if err == nil && !ok {
				err = gitops.ErrStaleBase
			}
			if err == nil {
				shared.Base = prior
				shared.Candidate, included, err = gitops.CombineOn(job, p.Repo, prior, heads)
			}
		} else {
			shared.Candidate, included, err = gitops.Combine(job, p.Repo, shared.Base, heads)
		}
	}
	if errors.Is(err, gitops.ErrStaleBase) {
		stopWatch()
		// Finishing the leader requeues the entire group in one transaction.
		shared.Outcome, shared.Detail = "base-moved", err.Error()
		return shared, s.Finish(ctx, all[0], shared)
	}
	conflict := errors.Is(err, gitops.ErrConflict)
	var excludedLead *ledger.Result
	if err == nil {
		// Release conflicts before publishing the remaining candidate. An
		// unprepared group member blocks every later lane until it leaves.
		if !included[0] {
			stopWatch()
		}
		kept := make([]ledger.Assignment, 0, len(all))
		for i, a := range all {
			if included[i] {
				kept = append(kept, a)
				ids = append(ids, fmt.Sprint(a.ID))
				continue
			}
			r := ledger.Result{Outcome: "isolate", Base: shared.Base, Head: a.Head,
				Detail: "Conflicts with the shared candidate. Requeued for an individual run."}
			if err := s.Finish(ctx, a, r); err != nil {
				return shared, err
			}
			if i == 0 {
				excludedLead = &r
			}
		}
		all = kept
		if excludedLead != nil {
			stopWatch = monitorAssignment(job, s, p, all[0], cancel, nil)
		}
		if s.Lanes() > 1 {
			if err = s.PrepareCandidates(job, all, shared.Base, shared.Candidate); err != nil {
				// The lease watcher can cancel a pending database call before it
				// observes the revoked assignment. Keep parent shutdown distinct.
				if job.Err() == context.Canceled && ctx.Err() == nil {
					return shared, ledger.ErrStale
				}
				return shared, err
			}
			for i := range all {
				all[i].Base, all[i].Candidate = shared.Base, shared.Candidate
			}
			select {
			case s.Prepared <- struct{}{}:
			default:
			}
		}
		combined := all[0]
		combined.Group = strings.Join(ids, ",")
		err = p.execute(job, combined, &shared)
	}
	if err != nil {
		shared.Detail += "\n" + err.Error()
	} else {
		shared.Outcome = "passed"
	}
	host, _ := os.Hostname()
	elapsed := time.Since(start).Round(time.Millisecond)
	results := make([]ledger.Result, len(all))
	for i, a := range all {
		r := shared
		r.Head = a.Head
		switch {
		case conflict:
			r.Outcome = "isolate"
			r.Detail = "Conflicts with the shared candidate. Requeued for an individual run.\n" + r.Detail
		case r.Outcome == "failed" && len(ids) > 1:
			// Never blame one member for a combined failure.
			r.Outcome = "isolate"
			// One failed shared candidate. The ledger counts it once per group.
			r.Split = true
			r.Detail = "Shared candidate for work " + strings.Join(ids, ", ") + " failed. Requeued for an individual run.\n" + r.Detail
		}
		r.Detail = fmt.Sprintf("%s · %s · %s · base %s · submission %s · candidate %s\n%s", a.Owner, host, elapsed, r.Base, r.Head, r.Candidate, strings.TrimSpace(r.Detail))
		results[i] = r
		results[i].Detail = strings.ToValidUTF8(strings.ReplaceAll(r.Detail, "\x00", ""), "\ufffd")
	}
	stopWatch()
	var errs error
	for i, a := range all {
		errs = errors.Join(errs, s.Finish(ctx, a, results[i]))
	}
	if excludedLead != nil {
		return *excludedLead, errs
	}
	return results[0], errs
}

// releaseTag records the release of one work item on the publication target.
func (p Project) releaseTag(ctx context.Context, w ledger.Work) error {
	tag := fmt.Sprintf("mw-%d", w.ID)
	if len(p.RehearsalChecks) > 0 {
		tag = "rehearsal/" + w.Candidate + "/" + tag
	}
	if w.Repairs > 0 {
		tag += fmt.Sprintf("-repair-%d", w.Repairs)
	}
	if p.Remote != "" {
		return gitops.ReleaseRemote(ctx, p.Repo, p.Remote, w.Candidate, tag)
	}
	return gitops.Release(ctx, p.Repo, w.Candidate, tag)
}
