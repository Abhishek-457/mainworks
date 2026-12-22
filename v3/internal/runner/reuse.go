package runner

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"

	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
)

// Validation may take a deterministic suite from the Test Runner only when the
// operator lists it in ReuseSuites and the trusted ledger record matches the
// same work, candidate, base, suite digest and pinned runner identity.
// Missing, stale, ambiguous, failed or mismatched proof runs the suite
// afresh. See docs/premerge.md.

func validReuse(reuse []string, flows map[string]TestFlow) error {
	declared := map[string]bool{}
	for _, flow := range flows {
		for _, id := range flow.Suites {
			declared[id] = true
		}
	}
	seen := map[string]bool{}
	for _, id := range reuse {
		if !suiteID.MatchString(id) || seen[id] || !declared[id] {
			return fmt.Errorf("ReuseSuites must list distinct suite IDs that a TestFlows entry declares, got %.80q", id)
		}
		seen[id] = true
	}
	return nil
}

// runnerPinned reports whether the operator pinned this runner and its
// environment with MW_RUNNER_IDENTITY, for example to an image digest.
// Without a pinned identity on both sides no result may ever be reused.
func runnerPinned() bool {
	return strings.TrimSpace(os.Getenv("MW_RUNNER_IDENTITY")) != ""
}

// runnerIdentity names the pinned runner and environment. It is meaningful
// only while runnerPinned holds.
func runnerIdentity() string {
	id := os.Getenv("MW_RUNNER_IDENTITY")
	if strings.TrimSpace(id) == "" {
		return ""
	}
	sum := sha256.Sum256([]byte("mw-runner\x00" + id))
	return fmt.Sprintf("%x", sum[:16])
}

// suiteDigest binds a suite to its command and the exact candidate tree.
func suiteDigest(id, command, tree string) string {
	sum := sha256.Sum256([]byte(strings.Join([]string{"mw-suite-v1", id, command, tree}, "\x00")))
	return fmt.Sprintf("%x", sum)
}

func (p Project) revTree(ctx context.Context, revision string) (string, error) {
	if revision == "" || strings.HasPrefix(revision, "-") {
		return "", fmt.Errorf("invalid revision %.80q", revision)
	}
	cmd := exec.CommandContext(ctx, "git", "--no-replace-objects", "-c", "core.hooksPath=/dev/null", "--git-dir="+p.Repo, "rev-parse", "--verify", "--quiet", revision+"^{tree}")
	cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	out, err := cmd.Output()
	if err != nil {
		return "", err
	}
	tree := strings.TrimSpace(string(out))
	if tree == "" {
		return "", fmt.Errorf("no tree for %.80q", revision)
	}
	return tree, nil
}

// reusePlan describes one validation that may reuse Test Runner suites.
type reusePlan struct {
	candidate, results, command, tree, runner string
	reused                                    []string
}

// planReuse decides suite by suite. It records every reuse with the Test
// Runner event it came from and names the reason for every fresh run.
func (p Project) planReuse(ctx context.Context, a ledger.Assignment, r *ledger.Result, home string) *reusePlan {
	plan := &reusePlan{candidate: a.Candidate, results: filepath.Join(home, "validation-suites.json"), command: p.Validate, runner: runnerIdentity(), reused: []string{}}
	rec := &ledger.SuiteRecord{Stage: "Validator", Candidate: a.Candidate, Base: a.Base}
	r.Suites = rec
	tree, treeErr := p.revTree(ctx, a.Candidate)
	plan.tree = tree
	proof := a.SuiteProof
	runs := map[string][]ledger.SuiteRun{}
	if proof != nil {
		for _, run := range proof.Executed {
			runs[run.ID] = append(runs[run.ID], run)
		}
	}
	for _, id := range slices.Sorted(slices.Values(p.ReuseSuites)) {
		var run ledger.SuiteRun
		reason := ""
		switch {
		case proof == nil || a.SuiteProofEvent < 1:
			reason = "no trusted Test Runner result"
		case proof.Stage != "Test Runner":
			reason = "the record does not come from a Test Runner run"
		case proof.Candidate != a.Candidate || proof.Base != a.Base:
			reason = "the Test Runner result describes another candidate or base"
		case treeErr != nil:
			reason = "the candidate tree could not be read"
		case len(runs[id]) == 0:
			reason = "the Test Runner result does not include the suite"
		case len(runs[id]) > 1:
			reason = "the Test Runner result lists the suite more than once"
		default:
			run = runs[id][0]
			switch {
			case run.Cases < 1:
				reason = "the suite ran zero cases"
			case run.Digest != suiteDigest(id, p.TestRunner, tree):
				reason = "the suite digest differs"
			case !runnerPinned():
				reason = "the runner or environment identity is not pinned on this host"
			case run.Runner == "" || run.Runner != plan.runner:
				reason = "the runner or environment identity differs"
			}
		}
		if reason != "" {
			r.Detail += fmt.Sprintf("\nSuite %s runs afresh in validation · candidate %s · %s", id, a.Candidate, reason)
			continue
		}
		plan.reused = append(plan.reused, id)
		rec.Reused = append(rec.Reused, ledger.SuiteReuse{ID: id, Event: a.SuiteProofEvent, Candidate: proof.Candidate, Base: proof.Base,
			Digest: run.Digest, Runner: run.Runner, Cases: run.Cases, Seconds: run.Seconds})
		r.Detail += fmt.Sprintf("\nSuite %s reused from Test Runner event %d · candidate %s · base %s · %d cases · %.3fs not repeated",
			id, a.SuiteProofEvent, proof.Candidate, proof.Base, run.Cases, run.Seconds)
	}
	return plan
}

// env passes the proven suite IDs and a results path as data.
func (v *reusePlan) env() []string {
	reused, _ := json.Marshal(v.reused)
	return []string{"MW_REUSED_SUITES=" + string(reused), "MW_SUITE_RESULTS=" + v.results}
}

// record attributes the suites the Validator reports it executed. The receipt
// is optional and never decides the verdict.
func (v *reusePlan) record(r *ledger.Result) {
	if r.Suites == nil {
		return
	}
	data, err := job.ReadRegular(v.results, 65536)
	if err != nil {
		r.Detail += "\nValidator reported no suite results · candidate " + v.candidate
		return
	}
	var receipt struct {
		Revision string        `json:"revision"`
		Suites   []suiteResult `json:"suites"`
	}
	if json.Unmarshal(data, &receipt) != nil || receipt.Revision != v.candidate {
		r.Detail += "\nValidator suite results ignored, malformed or for another revision · candidate " + v.candidate
		return
	}
	seen := map[string]bool{}
	for _, s := range receipt.Suites {
		if !suiteID.MatchString(s.ID) || seen[s.ID] || s.Status != "passed" || s.Cases < 1 {
			continue
		}
		seen[s.ID] = true
		seconds := max(s.Seconds, 0)
		r.Suites.Executed = append(r.Suites.Executed, ledger.SuiteRun{ID: s.ID, Cases: s.Cases, Seconds: seconds,
			Digest: suiteDigest(s.ID, v.command, v.tree), Runner: v.runner})
		r.Detail += fmt.Sprintf("\nSuite %s executed by the Validator · candidate %s · %d cases · %.3fs", s.ID, v.candidate, s.Cases, seconds)
	}
}
