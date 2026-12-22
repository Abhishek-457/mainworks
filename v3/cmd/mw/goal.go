package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

func readBriefs(input io.Reader) ([]ledger.Brief, error) {
	var steps []ledger.Brief
	dec := json.NewDecoder(input)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&steps); err != nil {
		return nil, err
	}
	if dec.Decode(new(any)) != io.EOF || len(steps) == 0 {
		return nil, errors.New("expected a single nonempty outcome array")
	}
	return steps, nil
}

// The planner sees a read-only snapshot. Only the Coordinator can create
// work, with the owner's unchanged goal included in each brief.
func planGoal(ctx context.Context, s *ledger.Store, p runner.Project, goal string) error {
	ids, _, err := planGoalIDs(ctx, s, p, goal)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(ids)
}

// planGoalIDs plans one explicit goal and reports whether it already existed.
// A repeated goal returns its existing work and never calls the planner.
func planGoalIDs(ctx context.Context, s *ledger.Store, p runner.Project, goal string) ([]int64, bool, error) {
	goal = strings.TrimSpace(goal)
	if goal == "" {
		return nil, false, errors.New("supply a goal")
	}
	if ids, err := s.Goal(ctx, goal); err != nil {
		return nil, false, err
	} else if len(ids) > 0 {
		return ids, true, nil
	}
	out, _, err := launchPlanner(ctx, p, "", strings.NewReader(goal))
	if err != nil {
		return nil, false, err
	}
	steps, err := readBriefs(out)
	if err != nil {
		return nil, false, err
	}
	for i := range steps {
		if strings.TrimSpace(steps[i].Criteria) == "" {
			return nil, false, errors.New("Lead omitted acceptance criteria")
		}
		steps[i].Criteria = "Goal: " + goal + "\n" + steps[i].Criteria
	}
	ids, err := s.Plan(ctx, goal, steps)
	return ids, false, err
}

// launchPlanner runs the configured Lead planner on a fresh disposable
// checkout of main. An empty base reads main first. It returns the planner's
// stdout and the revision it inspected. Nothing in the ledger changes here.
func launchPlanner(ctx context.Context, p runner.Project, base string, stdin io.Reader, env ...string) (*bytes.Buffer, string, error) {
	exe := p.PlannerPath(os.Getenv("MW_PLANNER"))
	if !filepath.IsAbs(exe) {
		return nil, "", errors.New("set MW_PLANNER to an absolute trusted planner executable or add Planner to the project file (see mw lead-setup)")
	}
	dir, err := os.MkdirTemp("", "mw-goal-")
	if err != nil {
		return nil, "", err
	}
	defer os.RemoveAll(dir)
	if base == "" {
		if base, err = p.Base(ctx); err != nil {
			return nil, "", err
		}
	}
	tree := filepath.Join(dir, "tree")
	if err = gitops.Checkout(ctx, p.Repo, base, tree); err != nil {
		return nil, "", err
	}
	// The planner reads guidance from the same main revision it inspects.
	guide, summary, err := p.GuidanceContext(ctx, base, dir)
	if err != nil {
		return nil, "", err
	}
	if summary != "" {
		fmt.Fprintln(os.Stderr, summary)
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Minute)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe)
	cmd.Dir = tree
	cmd.Env = append(append([]string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + dir, "MW_REVISION=" + base}, guide...), env...)
	// Shared Lead decisions and handed goals, never the private conversation.
	cmd.Env = append(cmd.Env, p.LeadContextEnv()...)
	cmd.Stdin = stdin
	var out bytes.Buffer
	cmd.Stdout = &out
	err = job.Run(cmd)
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err != nil {
		return nil, "", fmt.Errorf("Lead failed before creating work: %w", err)
	}
	return &out, base, nil
}
