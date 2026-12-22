package main

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/publish"
)

const (
	driftRevPublished = "0123456789abcdef0123456789abcdef01234567"
	driftRevVerified  = "89abcdef0123456789abcdef0123456789abcdef"
)

func releaseDriftStore(t *testing.T) *ledger.Store {
	t.Helper()
	s, err := ledger.Open(t.Context(), pgtest.URL(t), "mwdrift-"+rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

func runDrift(t *testing.T, s *ledger.Store, args ...string) (publish.Decision, string, error) {
	t.Helper()
	var out bytes.Buffer
	err := releaseDrift(t.Context(), s, &out, args)
	var d publish.Decision
	text := out.String()
	if text != "" {
		if err := json.NewDecoder(strings.NewReader(text)).Decode(&d); err != nil {
			t.Fatalf("output is not one JSON decision: %v %q", err, text)
		}
	}
	return d, text, err
}

func driftWork(t *testing.T, s *ledger.Store) []ledger.Work {
	t.Helper()
	st, err := s.State(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	return st.Work
}

// Usage checks never touch the ledger, so they run without a database.
func TestReleaseDriftUsage(t *testing.T) {
	for _, args := range [][]string{nil, {"-commission"}, {"3.1.9-dev", driftRevVerified}, {"-bogus", "a", "b", "c", "d"}} {
		if _, _, err := runDrift(t, nil, args...); err == nil {
			t.Fatal("accepted", args)
		}
	}
}

// The dry run never writes and needs no database.
func TestReleaseDriftDryRun(t *testing.T) {
	// Dry run never writes, even for an unpublished decision.
	d, out, err := runDrift(t, nil, "3.1.9-dev", driftRevVerified, "3.1.9-dev", driftRevPublished)
	if err != nil || d.Action != "unpublished" || d.Next != "3.1.10-dev" || d.Goal != "Release Mainworks 3.1.10-dev" || d.Paused {
		t.Fatal(d, err)
	}
	if !json.Valid([]byte(out)) {
		t.Fatal("not JSON:", out)
	}
	// Identical and refused decisions need no commission.
	d, _, err = runDrift(t, nil, "3.1.9-dev", driftRevPublished, "3.1.9-dev", driftRevPublished)
	if err != nil || d.Action != "none" || d.IDs != nil {
		t.Fatal(d, err)
	}
	d, _, err = runDrift(t, nil, "3.1.9-dev", driftRevVerified, "3.1.9", driftRevPublished)
	if err != nil || d.Action != "refused" {
		t.Fatal(d, err)
	}
}

func TestReleaseDriftCommissionIsolatedDatabase(t *testing.T) {
	s := releaseDriftStore(t)
	ctx := t.Context()
	args := []string{"3.1.9-dev", driftRevVerified, "3.1.9-dev", driftRevPublished}
	// While paused nothing is created.
	if err := s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	d, _, err := runDrift(t, s, append([]string{"-commission"}, args...)...)
	if err != nil || d.Action != "unpublished" || !d.Paused || d.IDs != nil || len(driftWork(t, s)) != 0 {
		t.Fatal("paused commission", d, err)
	}
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	// The first running commission creates one work item.
	d, _, err = runDrift(t, s, append([]string{"-commission"}, args...)...)
	if err != nil || d.Paused || len(d.IDs) != 1 {
		t.Fatal(d, err)
	}
	first := d.IDs[0]
	// A repeat poll with the same or a later revision reuses the same work.
	for _, verified := range []string{driftRevVerified, "fedcba9876543210fedcba9876543210fedcba98"} {
		d, _, err = runDrift(t, s, "-commission", "3.1.9-dev", verified, "3.1.9-dev", driftRevPublished)
		if err != nil || d.Paused || len(d.IDs) != 1 || d.IDs[0] != first {
			t.Fatal("repeat poll", d, err)
		}
	}
	// A later pause reports the already commissioned goal and the pause.
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	d, _, err = runDrift(t, s, append([]string{"-commission"}, args...)...)
	if err != nil || !d.Paused || len(d.IDs) != 1 || d.IDs[0] != first || len(driftWork(t, s)) != 1 {
		t.Fatal("paused repeat", d, err)
	}
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	// The item went through the ordinary goal plan, so mw plan deduplicates.
	d, _, _ = runDrift(t, s, args...)
	ids, err := s.Plan(ctx, d.Goal, d.Outcomes)
	if err != nil || len(ids) != 1 || ids[0] != first {
		t.Fatal("mw plan path", ids, err)
	}
	w := driftWork(t, s)
	if len(w) != 1 || w[0].ID != first || w[0].Goal != d.Goal || !w[0].Solo {
		t.Fatal(w)
	}
}
