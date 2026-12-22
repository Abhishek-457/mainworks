package runner

import (
	"context"
	"encoding/json"
	"fmt"
	"maps"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
)

// TestFlow names the suites one user journey needs before the Test Runner may
// call that journey tested. A test planner can select only the suite a patch
// edits, so the Coordinator passes these IDs as data and checks the results.
type TestFlow struct {
	Suites []string
	Paths  []string `json:",omitempty"`
}

var (
	flowName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$`)
	suiteID  = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_./:@+-]{0,127}$`)
	// assertionID names one assertion a suite reported, such as simulated-outage.
	assertionID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.:@/+-]{0,127}$`)
)

func validFlows(flows map[string]TestFlow) error {
	for name, flow := range flows {
		if !flowName.MatchString(name) || len(flow.Suites) == 0 {
			return fmt.Errorf("TestFlows %q needs a plain name and at least one suite ID", name)
		}
		seen := map[string]bool{}
		for _, id := range flow.Suites {
			if !suiteID.MatchString(id) || seen[id] {
				return fmt.Errorf("TestFlows %q has an invalid or repeated suite ID", name)
			}
			seen[id] = true
		}
		for _, prefix := range flow.Paths {
			clean := strings.TrimSuffix(prefix, "/")
			if clean == "." || !filepath.IsLocal(clean) || filepath.ToSlash(filepath.Clean(clean)) != clean {
				return fmt.Errorf("TestFlows %q paths must be relative repository files or directory prefixes", name)
			}
		}
	}
	return nil
}

// flowPlan holds the flows that apply to one Test Runner assignment.
type flowPlan struct {
	candidate string
	base      string
	flows     map[string][]string
	suites    []string
	results   string
	// The suite digest binds the Test Runner command, the candidate tree and
	// the runner identity recorded with every executed suite.
	command, tree, runner string
}

func (p Project) planFlows(ctx context.Context, base, candidate, home string) (*flowPlan, error) {
	if len(p.TestFlows) == 0 {
		return nil, nil
	}
	var paths []string
	for _, flow := range p.TestFlows {
		if len(flow.Paths) > 0 {
			changed, err := p.changedPaths(ctx, base, candidate)
			if err != nil {
				return nil, fmt.Errorf("Test Runner configuration fault: cannot list changed paths for candidate %s: %w", candidate, err)
			}
			paths = changed
			break
		}
	}
	plan := &flowPlan{candidate: candidate, flows: map[string][]string{}, results: filepath.Join(home, "suite-results.json")}
	for name, flow := range p.TestFlows {
		if !flowApplies(flow.Paths, paths) {
			continue
		}
		plan.flows[name] = slices.Sorted(slices.Values(flow.Suites))
		plan.suites = append(plan.suites, flow.Suites...)
	}
	if len(plan.flows) == 0 {
		return nil, nil
	}
	slices.Sort(plan.suites)
	plan.suites = slices.Compact(plan.suites)
	tree, err := p.revTree(ctx, candidate)
	if err != nil {
		return nil, fmt.Errorf("Test Runner configuration fault: cannot read the tree of candidate %s: %w", candidate, err)
	}
	plan.base, plan.command, plan.tree, plan.runner = base, p.TestRunner, tree, runnerIdentity()
	return plan, nil
}

func flowApplies(prefixes, paths []string) bool {
	if len(prefixes) == 0 {
		return true
	}
	for _, prefix := range prefixes {
		dir := strings.TrimSuffix(prefix, "/") + "/"
		for _, path := range paths {
			if path == prefix || strings.HasPrefix(path, dir) {
				return true
			}
		}
	}
	return false
}

func (p Project) changedPaths(ctx context.Context, base, candidate string) ([]string, error) {
	cmd := exec.CommandContext(ctx, "git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "--git-dir="+p.Repo,
		"diff", "--no-renames", "--no-ext-diff", "--name-only", "-z", base, candidate, "--")
	cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	out, err := cmd.Output()
	if err != nil {
		return nil, err
	}
	var paths []string
	for _, path := range strings.Split(string(out), "\x00") {
		if path != "" {
			paths = append(paths, path)
		}
	}
	return paths, nil
}

// env passes the declared suites as JSON data. Nothing here is evaluated.
func (f *flowPlan) env() []string {
	if f == nil {
		return nil
	}
	suites, _ := json.Marshal(f.suites)
	flows, _ := json.Marshal(f.flows)
	return []string{"MW_REQUIRED_SUITES=" + string(suites), "MW_REQUIRED_FLOWS=" + string(flows), "MW_SUITE_RESULTS=" + f.results}
}

type suiteResult struct {
	ID     string `json:"id"`
	Status string `json:"status"`
	Cases  int    `json:"cases"`
	// Seconds is the optional wall time the adapter measured for the suite.
	Seconds float64 `json:"seconds,omitempty"`
	// Assertions lists the assertion IDs the suite proved on this candidate.
	Assertions []string `json:"assertions,omitempty"`
}

// check runs after the Test Runner exited 0. Its exit 1 stays the only
// Builder defect. Missing, malformed or incomplete results are a fault in the
// runner configuration and never call a flow tested.
func (f *flowPlan) check(r *ledger.Result) error {
	fault := func(format string, args ...any) error {
		return fmt.Errorf("Test Runner configuration fault, not a Builder defect: "+format, args...)
	}
	var receipt struct {
		Revision string        `json:"revision"`
		Suites   []suiteResult `json:"suites"`
	}
	data, err := job.ReadRegular(f.results, 65536)
	if err != nil || json.Unmarshal(data, &receipt) != nil {
		r.Detail += fmt.Sprintf("\nRequired suites · candidate %s · expected %v · executed []", f.candidate, f.suites)
		return fault("no suite results in MW_SUITE_RESULTS for candidate %s", f.candidate)
	}
	if receipt.Revision != f.candidate {
		r.Detail += fmt.Sprintf("\nRequired suites · candidate %s · expected %v · results for %.80q", f.candidate, f.suites, receipt.Revision)
		return fault("suite results describe %.80q, not candidate %s", receipt.Revision, f.candidate)
	}
	results := map[string]suiteResult{}
	for _, s := range receipt.Suites {
		if _, repeated := results[s.ID]; repeated || !suiteID.MatchString(s.ID) {
			return fault("invalid or repeated suite result %.80q for candidate %s", s.ID, f.candidate)
		}
		if s.Status != "passed" && s.Status != "skipped" {
			return fault("suite %s reported %.32q although the Test Runner exited 0 on candidate %s", s.ID, s.Status, f.candidate)
		}
		if err := checkAssertions(s); err != nil {
			return fault("suite %s %v on candidate %s", s.ID, err, f.candidate)
		}
		results[s.ID] = s
	}
	tested := true
	for _, name := range slices.Sorted(maps.Keys(f.flows)) {
		expected := f.flows[name]
		var executed, omitted, skipped, empty []string
		for _, id := range expected {
			s, ok := results[id]
			switch {
			case !ok:
				omitted = append(omitted, id)
			case s.Status == "skipped":
				skipped = append(skipped, id)
			case s.Cases < 1:
				empty = append(empty, id)
			default:
				executed = append(executed, id)
			}
		}
		if len(executed) == len(expected) {
			r.Detail += fmt.Sprintf("\nFlow %s tested · candidate %s · expected %v · executed %v", name, f.candidate, expected, executed)
			continue
		}
		tested = false
		r.Detail += fmt.Sprintf("\nFlow %s NOT tested · candidate %s · expected %v · executed %v · omitted %v · skipped %v · zero-case %v", name, f.candidate, expected, executed, omitted, skipped, empty)
	}
	if !tested {
		return fault("required suites did not all execute on candidate %s", f.candidate)
	}
	f.record(r, results)
	// Record each declared journey's suites with their own status, case count
	// and assertion IDs for this exact candidate. Interactive QA may satisfy a
	// fixture-only requirement only with an assertion listed here, under the
	// journey and suite its scenario names. See docs/qa.md#test-runner-evidence.
	r.Flows = map[string]map[string]ledger.SuiteProof{}
	for name, expected := range f.flows {
		proof := map[string]ledger.SuiteProof{}
		for _, id := range expected {
			s := results[id]
			proof[id] = ledger.SuiteProof{Status: s.Status, Cases: s.Cases, Assertions: slices.Sorted(slices.Values(s.Assertions))}
		}
		r.Flows[name] = proof
	}
	return nil
}

// record attributes every required suite to the Test Runner run that executed
// it, so a later validation can prove an identical suite already passed.
func (f *flowPlan) record(r *ledger.Result, results map[string]suiteResult) {
	rec := &ledger.SuiteRecord{Stage: "Test Runner", Candidate: f.candidate, Base: f.base}
	for _, id := range f.suites {
		s := results[id]
		seconds := max(s.Seconds, 0)
		rec.Executed = append(rec.Executed, ledger.SuiteRun{ID: id, Cases: s.Cases, Seconds: seconds,
			Digest: suiteDigest(id, f.command, f.tree), Runner: f.runner})
		r.Detail += fmt.Sprintf("\nSuite %s executed by the Test Runner · candidate %s · %d cases · %.3fs", id, f.candidate, s.Cases, seconds)
	}
	r.Suites = rec
}

// maxAssertions bounds the assertion IDs one suite may report.
const maxAssertions = 64

func checkAssertions(s suiteResult) error {
	if len(s.Assertions) > maxAssertions {
		return fmt.Errorf("reported more than %d assertions", maxAssertions)
	}
	if s.Status != "passed" && len(s.Assertions) > 0 {
		return fmt.Errorf("reported assertions although it was %s", s.Status)
	}
	seen := map[string]bool{}
	for _, id := range s.Assertions {
		if !assertionID.MatchString(id) || seen[id] {
			return fmt.Errorf("reported an invalid or repeated assertion ID")
		}
		seen[id] = true
	}
	return nil
}
