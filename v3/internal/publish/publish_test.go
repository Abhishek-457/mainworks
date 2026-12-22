package publish

import (
	"crypto/rand"
	"reflect"
	"slices"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

const (
	revA = "0123456789abcdef0123456789abcdef01234567"
	revB = "89abcdef0123456789abcdef0123456789abcdef"
	revC = "fedcba9876543210fedcba9876543210fedcba98"
)

func TestPlan(t *testing.T) {
	for _, c := range []struct {
		name                string
		verified, published Release
		action, next        string
	}{
		{"identical pair", Release{"3.1.9-dev", revA}, Release{"3.1.9-dev", revA}, None, ""},
		{"same dev version, new revision", Release{"3.1.9-dev", revB}, Release{"3.1.9-dev", revA}, Unpublished, "3.1.10-dev"},
		{"mismatched channel", Release{"3.1.9-dev", revB}, Release{"3.1.9", revA}, Refused, ""},
		{"mismatched channel reversed", Release{"3.1.9", revB}, Release{"3.1.9-dev", revA}, Refused, ""},
		{"stable drift", Release{"3.1.9", revB}, Release{"3.1.9", revA}, Refused, ""},
		{"other major", Release{"4.0.0-dev", revB}, Release{"4.0.0-dev", revA}, Refused, ""},
		{"newer verified version", Release{"3.1.10-dev", revB}, Release{"3.1.9-dev", revA}, OtherVersion, ""},
	} {
		t.Run(c.name, func(t *testing.T) {
			d, err := Plan(c.verified, c.published)
			if err != nil || d.Action != c.action || d.Next != c.next {
				t.Fatal(d, err)
			}
			if c.action != Unpublished {
				if d.Goal != "" || d.Outcomes != nil {
					t.Fatal("planned work for", d)
				}
				return
			}
			if d.Goal != "Release Mainworks 3.1.10-dev" || len(d.Outcomes) != 1 || !strings.Contains(d.Outcomes[0].Criteria, "3.1.10-dev") {
				t.Fatal(d)
			}
			if strings.Contains(d.Goal+d.Outcomes[0].Title+d.Outcomes[0].Criteria, revB) {
				t.Fatal("the plan names a revision, so later revisions would not deduplicate", d)
			}
		})
	}
	for _, bad := range [][2]Release{
		{{"3.1", revA}, {"3.1.9-dev", revA}},
		{{"3.1.9-dev", "abc"}, {"3.1.9-dev", revA}},
		{{"3.1.9-dev", revA}, {"03.1.9-dev", revA}},
		{{"3.1.9-dev", strings.ToUpper(revA)}, {"3.1.9-dev", revA}},
	} {
		if _, err := Plan(bad[0], bad[1]); err == nil {
			t.Fatal("accepted", bad)
		}
	}
}

// Polls with the same or a later revision plan the same goal and outcomes.
func TestRepeatPlan(t *testing.T) {
	published := Release{"3.1.9-dev", revA}
	first, err := Plan(Release{"3.1.9-dev", revB}, published)
	if err != nil {
		t.Fatal(err)
	}
	for _, rev := range []string{revB, revC} {
		again, err := Plan(Release{"3.1.9-dev", rev}, published)
		if err != nil || again.Goal != first.Goal || !reflect.DeepEqual(again.Outcomes, first.Outcomes) {
			t.Fatal(again, err)
		}
	}
}

func TestCommissionIsolatedDatabase(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, "publish-"+rand.Text())
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	work := func() []ledger.Work {
		t.Helper()
		st, err := s.State(ctx)
		if err != nil {
			t.Fatal(err)
		}
		return st.Work
	}
	commission := func(verified, published Release) Decision {
		t.Helper()
		d, err := Plan(verified, published)
		if err == nil {
			d, err = Commission(ctx, s, d)
		}
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	published := Release{"3.1.9-dev", revA}
	if d := commission(published, published); d.Action != None || d.IDs != nil || len(work()) != 0 {
		t.Fatal("identical pair", d)
	}
	if d := commission(Release{"3.1.9-dev", revB}, Release{"3.1.9", revA}); d.Action != Refused || d.IDs != nil || len(work()) != 0 {
		t.Fatal("mismatched channel", d)
	}
	drift := Release{"3.1.9-dev", revB}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	paused := commission(drift, published)
	if paused.Action != Unpublished || !paused.Paused || paused.IDs != nil || len(work()) != 0 {
		t.Fatal("paused project", paused)
	}
	if ids, err := s.Goal(ctx, paused.Goal); err != nil || ids != nil {
		t.Fatal("goal recorded while paused", ids, err)
	}
	if err = s.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	first := commission(drift, published)
	if first.Paused || len(first.IDs) != 1 {
		t.Fatal(first)
	}
	// A repeat poll and a later verified revision reuse the same work.
	for _, verified := range []Release{drift, {"3.1.9-dev", revC}} {
		if d := commission(verified, published); d.Paused || !slices.Equal(d.IDs, first.IDs) {
			t.Fatal("repeat", d)
		}
	}
	// Once commissioned, a later pause still reports the same work and adds
	// none, and the decision reports the pause.
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	if d := commission(drift, published); !d.Paused || !slices.Equal(d.IDs, first.IDs) {
		t.Fatal("paused repeat", d)
	}
	if len(work()) != 1 {
		t.Fatal("work added while paused")
	}
	// The plan has the same identity as mw plan GOAL with these outcomes.
	if ids, err := s.Plan(ctx, first.Goal, first.Outcomes); err != nil || !slices.Equal(ids, first.IDs) {
		t.Fatal("mw plan path", ids, err)
	}
	w := work()
	if len(w) != 1 || w[0].ID != first.IDs[0] || w[0].Stage != "ready" || w[0].Goal != first.Goal || w[0].Title != first.Goal || !w[0].Solo {
		t.Fatal(w)
	}
}
