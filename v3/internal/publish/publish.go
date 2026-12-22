// Package publish plans releases on the publisher side. It compares the
// revision that passed independent review and live verification with the
// one the trusted feed publishes. It never writes Git, the feed or a bundle,
// and new work only enters the ledger through the ordinary goal plan path.
package publish

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"strconv"

	"mainworks.local/v3/internal/ledger"
)

// Actions reported by Plan.
const (
	None         = "none"          // the feed already publishes the verified revision
	Unpublished  = "unpublished"   // same dev version, different verified revision
	Refused      = "refused"       // never automated: channel, major or stable drift
	OtherVersion = "other-version" // versions differ, the normal release path applies
)

var (
	versionPattern  = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(-dev)?$`)
	revisionPattern = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)
)

// Release names one build by its application version and full commit.
type Release struct {
	Version  string `json:"version"`
	Revision string `json:"revision"`
}

// Decision is the publisher's plan for one poll.
type Decision struct {
	Action    string         `json:"action"`
	Reason    string         `json:"reason"`
	Verified  Release        `json:"verified"`
	Published Release        `json:"published"`
	Next      string         `json:"next,omitempty"`
	Goal      string         `json:"goal,omitempty"`
	Outcomes  []ledger.Brief `json:"outcomes,omitempty"`
	IDs       []int64        `json:"ids,omitempty"`
	Paused    bool           `json:"paused,omitempty"`
}

type version struct {
	major, minor, patch int
	dev                 bool
}

func parse(text string) (version, bool) {
	m := versionPattern.FindStringSubmatch(text)
	if m == nil {
		return version{}, false
	}
	var v version
	var err error
	for i, part := range []*int{&v.major, &v.minor, &v.patch} {
		if *part, err = strconv.Atoi(m[i+1]); err != nil {
			return version{}, false
		}
	}
	v.dev = m[4] != ""
	return v, true
}

// Plan compares a verified release with the published feed entry. It reads
// nothing and writes nothing. Only a 3.x dev version whose verified revision
// differs from the published one reports unpublished changes, with the
// single next patch as the goal. The goal and outcomes never name a
// revision, so every poll and every later revision yields the same plan.
func Plan(verified, published Release) (Decision, error) {
	d := Decision{Verified: verified, Published: published}
	v, okVerified := parse(verified.Version)
	p, okPublished := parse(published.Version)
	if !okVerified || !okPublished || !revisionPattern.MatchString(verified.Revision) || !revisionPattern.MatchString(published.Revision) {
		return d, errors.New("expected x.y.z or x.y.z-dev versions and full lowercase commit revisions")
	}
	switch {
	case verified == published:
		d.Action, d.Reason = None, "the feed already publishes the verified revision"
	case v.major != 3 || p.major != 3:
		d.Action, d.Reason = Refused, "only V3 releases are planned automatically"
	case v.dev != p.dev:
		d.Action, d.Reason = Refused, fmt.Sprintf("verified %s and published %s are on different channels", verified.Version, published.Version)
	case verified.Version != published.Version:
		d.Action, d.Reason = OtherVersion, "the versions differ, so the normal release path publishes the verified version"
	case !v.dev:
		d.Action, d.Reason = Refused, fmt.Sprintf("stable %s is already published at another revision and is never replaced or re-planned", verified.Version)
	default:
		d.Action = Unpublished
		d.Next = fmt.Sprintf("%d.%d.%d-dev", v.major, v.minor, v.patch+1)
		d.Reason = fmt.Sprintf("verified %s differs from the published %s build of %s, so the changes are unpublished", verified.Revision, published.Revision, verified.Version)
		d.Goal = "Release Mainworks " + d.Next
		d.Outcomes = outcomes(verified.Version, d.Next)
	}
	return d, nil
}

func outcomes(current, next string) []ledger.Brief {
	return []ledger.Brief{{
		Title: "Release Mainworks " + next,
		Criteria: "Ship the verified changes that the published " + current + " bundle lacks as the single next patch " + next + ". " +
			"In v3/ set the application version in cmd/mw/version.go and its tests to " + next + " and add an upgrade note to docs/upgrade.md. " +
			"Never replace or republish " + current + ". Deliver only through the normal Builder, independent Code Reviewer, validation, deploy and live verification gates, with rollback available. " +
			"Publish the bundle afterwards through the documented feed procedure.",
		Priority: 1,
		Solo:     true,
	}}
}

// Commission creates the single next-patch release work for an unpublished
// decision through the ordinary goal plan. It always goes through
// PlanWhileRunning, so an already commissioned goal deduplicates and a
// paused project never creates work: the decision then reports Paused,
// together with the existing goal's ids when one was commissioned before
// the pause. It never writes Git or the feed and adds no shortcut past
// any gate.
func Commission(ctx context.Context, s *ledger.Store, d Decision) (Decision, error) {
	fresh, err := Plan(d.Verified, d.Published)
	if err != nil || fresh.Action != Unpublished {
		return fresh, err
	}
	ids, err := s.PlanWhileRunning(ctx, fresh.Goal, fresh.Outcomes)
	if errors.Is(err, ledger.ErrPaused) {
		fresh.Paused = true
		fresh.Reason += ". Dispatch is paused, so nothing was commissioned"
		// Reporting only: an already commissioned goal is still reported.
		if existing, gerr := s.Goal(ctx, fresh.Goal); gerr == nil && len(existing) > 0 {
			fresh.IDs = existing
			fresh.Reason = "the goal " + fresh.Goal + " was commissioned before the pause and no work was added"
		}
		return fresh, nil
	}
	if err != nil {
		return fresh, err
	}
	fresh.IDs = ids
	return fresh, nil
}
