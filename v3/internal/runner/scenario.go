package runner

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strings"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
)

func scenarioEnvironment(a ledger.Assignment) string {
	if a.Stage == "released" {
		return "live"
	}
	return "candidate"
}

func (p Project) protectedEvidence(ctx context.Context, a ledger.Assignment, r *ledger.Result) (*ledger.Evidence, error) {
	home, err := os.MkdirTemp("", "mw-scenarios-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(home)
	path := filepath.Join(home, "evidence.json")
	proofs, _ := json.Marshal(a.Proofs)
	cmd := exec.CommandContext(ctx, p.ScenarioProducer)
	cmd.Dir = home
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + home,
		"MW_REVISION=" + a.Candidate, "MW_ENVIRONMENT=" + scenarioEnvironment(a),
		"MW_PROOFS=" + string(proofs), "MW_EVIDENCE=" + path}
	observation := filepath.Join(home, "observed-revision")
	var tree string
	if a.Stage == "released" {
		cmd.Env = append(cmd.Env, "MW_OBSERVED_REVISION="+observation)
	} else {
		tree = filepath.Join(home, "candidate")
		if err := gitops.Checkout(ctx, p.Repo, a.Candidate, tree); err != nil {
			return nil, err
		}
		cmd.Env = append(cmd.Env, "MW_SCENARIO_TREE="+tree)
	}
	for _, proof := range a.Proofs {
		name, digest, pinned := strings.Cut(proof, "@sha256:")
		id, scenario := strings.CutPrefix(name, "e2e:")
		if !pinned || !scenario {
			continue
		}
		if gitops.CaseProof(ctx, p.Repo, a.Candidate, name) != proof {
			r.Outcome = "failed"
			return nil, fmt.Errorf("scenario %s differs from the approved definition", name)
		}
		if tree != "" {
			// Git attributes can transform a regular blob during checkout.
			raw, err := os.ReadFile(filepath.Join(tree, "e2e", "cases", id+".json"))
			if err != nil || fmt.Sprintf("%x", sha256.Sum256(raw)) != digest {
				r.Outcome = "failed"
				return nil, fmt.Errorf("scenario %s checkout differs from the approved definition", name)
			}
		}
	}
	var out logBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	err = job.Run(cmd)
	r.Detail += "\n" + out.String()
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	if err != nil {
		var exit *exec.ExitError
		if errors.As(err, &exit) && exit.ExitCode() == 1 {
			r.Outcome = "failed"
		}
		return nil, fmt.Errorf("protected scenario producer: %w", err)
	}
	if a.Stage == "released" {
		observed, err := job.ReadRegular(observation, 128)
		if err != nil || strings.TrimSpace(string(observed)) != a.Candidate {
			if err == nil && observedSHA.MatchString(strings.TrimSpace(string(observed))) {
				r.Outcome = "failed"
			}
			return nil, fmt.Errorf("protected scenario producer did not observe deployed revision %s", a.Candidate)
		}
	}
	return readEvidence(path)
}

var observedSHA = regexp.MustCompile(`^[0-9a-f]{40}([0-9a-f]{24})?$`)

func readEvidence(path string) (*ledger.Evidence, error) {
	var evidence *ledger.Evidence
	data, err := job.ReadRegular(path, 65536)
	if err != nil || json.Unmarshal(data, &evidence) != nil || evidence == nil {
		return nil, errors.New("Validator must write a regular JSON receipt up to 64 KiB at MW_EVIDENCE")
	}
	return evidence, nil
}
