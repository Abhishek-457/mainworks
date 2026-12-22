package ledger

import (
	"crypto/rand"
	"fmt"
	"testing"
	"time"

	"mainworks.local/v3/internal/pgtest"
)

// longStore builds n ready items, all priority 1 except a single
// higher-priority item at index 0 of the returned ids, mirroring the
// default queue order.
func longStore(t *testing.T, n int) (*Store, []int64, func(error)) {
	t.Helper()
	url := pgtest.URL(t)
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	s, err := Open(t.Context(), url, rand.Text())
	must(err)
	t.Cleanup(s.Close)
	var ids []int64
	for i := range n {
		priority := 1
		if i == 0 {
			priority = 0
		}
		w, err := s.CreateBrief(t.Context(), Brief{Title: fmt.Sprint("item ", i), Criteria: "independent", Priority: priority})
		must(err)
		a, err := s.Claim(t.Context(), w.ID, time.Minute)
		must(err)
		must(s.Finish(t.Context(), a, Result{Outcome: "passed", Base: "base", Head: fmt.Sprint("head", i)}))
		ids = append(ids, w.ID)
	}
	return s, ids, must
}

// TestJoinBatchCompatibleKeys proves the environment filter: only members
// classified into the lead's group, at the exact head the classification
// was computed for, may join. Stale or unclassified items run individually.
func TestJoinBatchCompatibleKeys(t *testing.T) {
	s, ids, must := queuedStore(t, false, false, false, false)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	if members, err := s.JoinBatchCompatible(ctx, lead, time.Minute, 4, nil); err != nil || len(members) != 0 {
		t.Fatal("empty keys must keep the lead alone", members, err)
	}
	head := func(id int64) string {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w.Head
	}
	// The lead is classified at its own head; one same-group member at its
	// true head, one member at a stale head, and one in another group.
	keys := map[int64]BatchKey{
		lead.ID: {Head: head(ids[0]), Group: "web"},
		ids[1]:  {Head: head(ids[1]), Group: "web"},
		ids[2]:  {Head: "stale", Group: "web"},
		ids[3]:  {Head: head(ids[3]), Group: "api"},
	}
	members, err := s.JoinBatchCompatible(ctx, lead, time.Minute, 4, keys)
	if err != nil || len(members) != 1 || members[0].ID != ids[1] {
		t.Fatal("expected only the same-group fresh member", members, err)
	}
	for _, id := range []int64{ids[2], ids[3]} {
		if w, err := s.Preview(ctx, id); err != nil || w.Stage != "queued" || w.Group != "" {
			t.Fatal("an excluded member was leased anyway", id, w, err)
		}
	}
	// An unclassified lead never forms a group. Release the first lead so
	// the next-priority item can be claimed.
	must(s.Finish(ctx, members[0], Result{Outcome: "retry"}))
	must(s.Finish(ctx, lead, Result{Outcome: "retry"}))
	alone, err := s.ClaimAutomatic(ctx, ids[3], time.Minute)
	must(err)
	keys[alone.ID] = BatchKey{Head: head(ids[3]), Group: ""}
	if more, err := s.JoinBatchCompatible(ctx, alone, time.Minute, 4, keys); err != nil || len(more) != 0 {
		t.Fatal("unclassified lead formed a group", more, err)
	}
}

// TestJoinBatchCompatibleSkipsPastNeighbor proves the member window is
// applied after compatibility filtering: an incompatible neighbor between
// two same-group items must not consume a member slot, so the later
// compatible item still joins in the same turn.
func TestJoinBatchCompatibleSkipsPastNeighbor(t *testing.T) {
	s, ids, must := queuedStore(t, false, false, false, false)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	head := func(id int64) string {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w.Head
	}
	// ids[1] and the higher-priority ids[3] belong to another environment;
	// ids[2] shares the lead's group. A window taken before filtering would
	// fill both slots with the two api items, so the web item would never
	// join. Filtering first, then limiting, must pick ids[2].
	keys := map[int64]BatchKey{
		lead.ID: {Head: head(ids[0]), Group: "web"},
		ids[1]:  {Head: head(ids[1]), Group: "api"},
		ids[2]:  {Head: head(ids[2]), Group: "web"},
		ids[3]:  {Head: head(ids[3]), Group: "api"},
	}
	members, err := s.JoinBatchCompatible(ctx, lead, time.Minute, 3, keys)
	if err != nil || len(members) != 1 || members[0].ID != ids[2] {
		t.Fatal("expected the compatible member past the neighbors", members, err)
	}
}

// TestJoinBatchCompatiblePastLongRun proves the compatible-work guarantee is
// not a bounded fixed window: a long run of incompatible higher-priority
// items ahead of one same-group item must not starve it. With a scan LIMIT
// applied before filtering, the whole window would be consumed by the api
// run and the web item would never join.
func TestJoinBatchCompatiblePastLongRun(t *testing.T) {
	s, ids, must := longStore(t, 10)
	ctx := t.Context()
	lead, err := s.ClaimAutomatic(ctx, ids[0], time.Minute)
	must(err)
	head := func(id int64) string {
		t.Helper()
		w, err := s.Preview(ctx, id)
		must(err)
		return w.Head
	}
	// Only ids[6] shares the lead's web group; the eight items ahead of it
	// in priority order are all api.
	keys := map[int64]BatchKey{lead.ID: {Head: head(ids[0]), Group: "web"}}
	for _, id := range ids[1:] {
		keys[id] = BatchKey{Head: head(id), Group: "api"}
	}
	keys[ids[6]] = BatchKey{Head: head(ids[6]), Group: "web"}
	members, err := s.JoinBatchCompatible(ctx, lead, time.Minute, 2, keys)
	if err != nil || len(members) != 1 || members[0].ID != ids[6] {
		t.Fatal("expected the compatible member past the long incompatible run", members, err)
	}
	// BatchCandidates pages with the same builders predicate the join
	// enforces, so the caller only ever classifies items that could join.
	// One of the nine is dropped by conflict resolution, like the existing
	// membership tests, leaving eight candidates; the cursor page returns
	// the five after the first page.
	first, err := s.BatchCandidates(ctx, lead.ID, nil, nil, 0, 3)
	if err != nil || len(first) != 3 {
		t.Fatal("expected a full first page", len(first), err)
	}
	after, err := s.BatchCandidates(ctx, lead.ID, nil, first[2].Priority, first[2].ID, 64)
	if err != nil || len(after) != 5 {
		t.Fatal("expected the remaining candidates past the cursor", len(after), err)
	}
	if _, err := s.BatchCandidates(ctx, lead.ID, nil, nil, 0, 0); err != nil {
		t.Fatal(err)
	}
}
