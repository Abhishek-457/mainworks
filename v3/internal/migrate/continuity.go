package migrate

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/gitops"
)

type sourceWork struct {
	ID, Key, Stage, Head, Blocker, Title string
	Assigned                             bool
	Hold                                 *struct{}
	Dependencies                         []string
	Ready                                bool
	InvalidScenarioPins                  bool          `json:"invalid_scenario_pins"`
	ScenarioPins                         []scenarioPin `json:"scenario_pins"`
	Criteria                             []struct {
		ID, Text  string
		Proofs    []string
		Bootstrap *struct{}
	}
	Policy struct {
		Checks         []string
		DeploySmoke    bool
		ReviewProvider string
	}
}

type continuityItem struct {
	cases               map[string]string
	source              *sourceWork
	Key                 string   `json:"key"`
	Stage               string   `json:"stage"`
	Head                string   `json:"head,omitempty"`
	Candidate           string   `json:"candidate"`
	Blockers            []string `json:"blockers"`
	Pending             int      `json:"pending_checks"`
	PendingHeads        []string `json:"pending_check_heads,omitempty"`
	Dependencies        int      `json:"dependencies"`
	WaitingOn           []string `json:"waiting_on,omitempty"`
	MissingDependencies int      `json:"missing_dependencies"`
	Criteria            int      `json:"criteria"`
	Proofs              int      `json:"proof_requirements"`
	Checks              int      `json:"policy_checks"`
}

type continuityReport struct {
	target           string
	Digest           string           `json:"digest"`
	Main             string           `json:"main"`
	Shallow          bool             `json:"shallow"`
	Totals           map[string]int   `json:"totals"`
	UnfinishedTotals map[string]int   `json:"unfinished_totals"`
	Unfinished       []continuityItem `json:"unfinished"`
	DoneExceptions   []continuityItem `json:"done_exceptions"`
}

// Continuity reads one archive projection. It needs no execution ledger,
// archive payloads or remote Git access.
func Continuity(ctx context.Context, db *pgx.Conn, digest, repo string) (continuityReport, error) {
	var raw []byte
	if err := db.QueryRow(ctx, "SELECT inventory::text FROM mw_archive.snapshots WHERE digest=$1", digest).Scan(&raw); err != nil {
		return continuityReport{}, err
	}
	return reconcile(ctx, raw, digest, repo)
}

func reconcile(ctx context.Context, raw []byte, digest, repo string) (continuityReport, error) {
	var v struct {
		Digest string
		Rows   map[string]int
		Work   []sourceWork
		Checks []struct {
			WorkID        string `json:"work_id"`
			Outcome, Head string
		}
	}
	r := continuityReport{
		Digest: digest, Totals: newTotals(), UnfinishedTotals: newTotals(),
		Unfinished: []continuityItem{}, DoneExceptions: []continuityItem{},
	}
	if err := json.Unmarshal(raw, &v); err != nil {
		return r, errors.New("invalid archive inventory")
	}
	n, ok := v.Rows["work_items"]
	if !ok || v.Digest != digest || n != len(v.Work) || v.Rows["worker_checks"] != len(v.Checks) {
		return r, errors.New("archive counts or digest differ")
	}
	byRef := map[string]*sourceWork{}
	heads := map[string]string{}
	key := regexp.MustCompile(`^GY-[0-9]+$`)
	for i := range v.Work {
		w := &v.Work[i]
		if !key.MatchString(w.Key) || w.ID == "" || byRef[w.Key] != nil || byRef[w.ID] != nil {
			return r, errors.New("invalid work identity")
		}
		byRef[w.Key], byRef[w.ID] = w, w
		if w.Head != "" {
			if !sha.MatchString(w.Head) {
				return r, errors.New("invalid candidate ID")
			}
			heads[w.Head] = "missing"
		}
	}
	pending := map[string][]string{}
	for _, check := range v.Checks {
		if byRef[check.WorkID] == nil {
			return r, errors.New("orphan check")
		}
		if check.Outcome == "pending" {
			if check.Head != "" && !sha.MatchString(check.Head) {
				return r, errors.New("invalid pending check head")
			}
			id := byRef[check.WorkID].ID
			pending[id] = append(pending[id], check.Head)
		}
	}
	var err error
	r.Main, r.Shallow, err = classifyHeads(ctx, repo, heads)
	if err != nil {
		return r, err
	}
	for i := range v.Work {
		w := &v.Work[i]
		c := continuityItem{
			source: w,
			Key:    w.Key, Stage: w.Stage, Head: w.Head, Candidate: heads[w.Head],
			Pending: len(pending[w.ID]), PendingHeads: pending[w.ID], Dependencies: len(w.Dependencies),
			Criteria: len(w.Criteria), Checks: len(w.Policy.Checks), Blockers: []string{},
		}
		add := func(condition bool, code string) {
			if condition {
				c.Blockers = append(c.Blockers, code)
			}
		}
		if w.Head == "" {
			c.Candidate = "no_candidate"
		}
		add(c.Candidate == "missing", "missing_head")
		add(c.Candidate == "unreferenced", "unreferenced_head")
		add((w.Stage == "done") != (c.Candidate == "on_main"), "confirm_disposition")
		switch w.Stage {
		case "review", "test", "acceptance", "merge":
			add(w.Head == "", "expected_candidate")
		}
		add(w.Assigned, "assigned")
		add(w.Hold != nil, "held")
		add(w.Blocker != "", "blocked")
		add(c.Pending > 0, "pending_check")
		for _, ref := range w.Dependencies {
			if d := byRef[ref]; d == nil {
				c.MissingDependencies++
			} else if d.Stage != "done" {
				c.WaitingOn = append(c.WaitingOn, d.Key)
			}
		}
		add(c.MissingDependencies > 0, "missing_dependency")
		add(len(c.WaitingOn) > 0, "unfinished_dependency")
		missingProof := false
		for _, criterion := range w.Criteria {
			c.Proofs += len(criterion.Proofs)
			missingProof = missingProof || len(criterion.Proofs) == 0
		}
		add(c.Criteria == 0, "no_criteria")
		add(missingProof, "missing_proof_requirement")
		countItem(r.Totals, c)
		if w.Stage != "done" {
			countItem(r.UnfinishedTotals, c)
			r.Unfinished = append(r.Unfinished, c)
		} else if len(c.Blockers) > 0 {
			r.DoneExceptions = append(r.DoneExceptions, c)
		}
	}
	return r, nil
}

func newTotals() map[string]int {
	m := map[string]int{}
	for _, key := range strings.Fields(`work_items unresolved assigned held blocked pending_check
    missing_head unreferenced_head confirm_disposition expected_candidate
    missing_dependency unfinished_dependency no_criteria missing_proof_requirement
    no_candidate on_main other_ref unreferenced missing dependencies
    missing_dependencies pending_checks criteria proof_requirements policy_checks`) {
		m[key] = 0
	}
	return m
}
func countItem(m map[string]int, c continuityItem) {
	m["work_items"]++
	m[c.Candidate]++
	if len(c.Blockers) > 0 {
		m["unresolved"]++
	}
	for _, blocker := range c.Blockers {
		m[blocker]++
	}
	m["dependencies"] += c.Dependencies
	m["missing_dependencies"] += c.MissingDependencies
	m["pending_checks"] += c.Pending
	m["criteria"] += c.Criteria
	m["proof_requirements"] += c.Proofs
	m["policy_checks"] += c.Checks
}

// Walk each graph once, then look up all remaining objects in one batch.
// Do not allow a partial clone to fetch absent objects during an audit.
func classifyHeads(ctx context.Context, repo string, heads map[string]string) (string, bool, error) {
	git := gitops.ReadMirror(ctx, repo)
	info, err := git("", "rev-parse", "--is-bare-repository", "--is-shallow-repository", "--verify", "refs/heads/main^{commit}")
	if err != nil {
		return "", false, err
	}
	fields := strings.Fields(info)
	if len(fields) != 3 || fields[0] != "true" {
		return "", false, errors.New("expected bare mirror with main")
	}
	main := fields[2]
	walk := func(state string, args ...string) error {
		out, err := git("", append([]string{"rev-list"}, args...)...)
		if err != nil {
			return err
		}
		for id := range strings.Lines(out) {
			id = strings.TrimSpace(id)
			if heads[id] == "missing" {
				heads[id] = state
			}
		}
		return nil
	}
	if err = walk("on_main", main); err != nil {
		return "", false, err
	}
	if err = walk("other_ref", "--all", "--not", main); err != nil {
		return "", false, err
	}
	var query strings.Builder
	for id, state := range heads {
		if state == "missing" {
			query.WriteString(id + "\n")
		}
	}
	if query.Len() > 0 {
		out, err := git(query.String(), "cat-file", "--batch-check=%(objectname) %(objecttype)")
		if err != nil {
			return "", false, err
		}
		for line := range strings.Lines(out) {
			fields := strings.Fields(line)
			if len(fields) == 2 && fields[1] == "commit" {
				heads[fields[0]] = "unreferenced"
			}
		}
	}
	return main, fields[1] == "true", nil
}

var sha = regexp.MustCompile(`^[0-9a-f]{40}$`)
