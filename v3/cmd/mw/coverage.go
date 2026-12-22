package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"os"
	"path"
	"slices"
	"strings"
	"unicode/utf8"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

// Test levels a flow may declare. Anything else marks the flow invalid.
var coverageLevels = []string{"unit", "integration", "e2e"}

const coverageNote = "A present file is not evidence that a test passes. Only Test Runner, Code Reviewer and Validator events in the ledger record verdicts. Validator proof receipts for a flow are tracked separately from test code."

const coverageRules = `Each file must hold meaningful executable tests in the project's existing test framework. Perform the steps above and assert the expected result and the stated scenario, so the test fails if the behavior regresses.
Use the existing fakes, fixtures and helpers. Never contact real services, send real messages or email, or spend money.
Never skip, delete, weaken or loosen existing tests, checks or gates. Change product code only for a minimal test seam.
The ordinary Test Runner, Code Reviewer and Validator gates decide this work. Validator proof receipts for the flow are separate and are not satisfied by test files.`

type coverageTest struct {
	Level    string `json:"level"`
	Path     string `json:"path"`
	Scenario string `json:"scenario"`
	// present, missing or not-regular on the scanned main revision.
	File string `json:"file,omitempty"`
}

type coverageWork struct {
	ID        int64  `json:"id"`
	Stage     string `json:"stage"`
	LastCheck string `json:"last_check,omitempty"`
}

// Status is unplanned, invalid, blocked, missing, planned or files-present.
// None of them means the tests pass.
type coverageFlow struct {
	Feature  string         `json:"feature"`
	Flow     string         `json:"flow"`
	Status   string         `json:"status"`
	Reason   string         `json:"reason,omitempty"`
	Goal     string         `json:"goal,omitempty"`
	Tests    []coverageTest `json:"tests,omitempty"`
	Work     []coverageWork `json:"work,omitempty"`
	steps    []string
	expected string
}

type coverageReport struct {
	Revision string         `json:"revision"`
	Applied  bool           `json:"applied"`
	Paused   bool           `json:"paused"`
	Note     string         `json:"note"`
	Flows    []coverageFlow `json:"flows"`
}

func runCoverage(ctx context.Context, s *ledger.Store, args []string) error {
	flags := flag.NewFlagSet("coverage", flag.ContinueOnError)
	apply := flags.Bool("apply", false, "plan one test-writing goal per flow with missing test files")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("mw coverage [-apply]")
	}
	report, err := coverage(ctx, s, os.Getenv("MW_FEATURE_MAP"), *apply)
	if err != nil {
		return err
	}
	return json.NewEncoder(os.Stdout).Encode(report)
}

// coverage compares declared flow tests with the committed tree of the bound
// repository's main. It never checks out or runs repository code. With apply
// it plans one ordinary goal per flow with missing files, unless paused.
func coverage(ctx context.Context, s *ledger.Store, mapFile string, apply bool) (coverageReport, error) {
	flows, err := readCoverageMap(mapFile)
	if err != nil {
		return coverageReport{}, err
	}
	report := coverageReport{Applied: apply, Note: coverageNote, Flows: flows}
	repo := s.BoundRepo()
	if repo == "" {
		return coverageReport{}, errors.New("the ledger is not bound to a repository")
	}
	if report.Revision, err = gitops.Base(ctx, repo); err != nil {
		return coverageReport{}, fmt.Errorf("read main: %w", err)
	}
	var paths []string
	for _, c := range flows {
		if c.Status == "pending" {
			for _, t := range c.Tests {
				paths = append(paths, t.Path)
			}
		}
	}
	modes, err := gitops.TreeModes(ctx, repo, report.Revision, paths)
	if err != nil {
		return coverageReport{}, fmt.Errorf("read main tree: %w", err)
	}
	st, err := s.State(ctx)
	if err != nil {
		return coverageReport{}, err
	}
	report.Paused = st.Paused
	planned := false
	goals := make([][]int64, len(report.Flows))
	for i := range report.Flows {
		c := &report.Flows[i]
		if c.Status != "pending" {
			continue
		}
		c.Goal = coverageGoal(*c)
		blocked, missing := false, false
		for j := range c.Tests {
			t := &c.Tests[j]
			switch modes[t.Path] {
			case "100644", "100755":
				t.File = "present"
			case "":
				t.File, missing = "missing", true
			default:
				t.File, blocked = "not-regular", true
			}
		}
		ids, err := s.Goal(ctx, c.Goal)
		if err != nil {
			return coverageReport{}, err
		}
		switch {
		case len(ids) > 0:
			c.Status = "planned"
		case blocked:
			c.Status, c.Reason = "blocked", "a declared test path is not a regular file on main"
		case missing:
			c.Status = "missing"
		default:
			c.Status = "files-present"
		}
		if apply && c.Status == "missing" && !report.Paused {
			if ids, err = s.Plan(ctx, c.Goal, []ledger.Brief{coverageBrief(*c)}); err != nil {
				// A concurrent scan of a different main may have planned it first.
				again, readErr := s.Goal(ctx, c.Goal)
				if readErr != nil || len(again) == 0 {
					return coverageReport{}, err
				}
				ids = again
			}
			c.Status, planned = "planned", true
		}
		goals[i] = ids
	}
	if planned {
		if st, err = s.State(ctx); err != nil {
			return coverageReport{}, err
		}
	}
	stages, checks := map[int64]string{}, map[int64]string{}
	for _, w := range st.Work {
		stages[w.ID] = w.Stage
	}
	for _, e := range st.Events {
		if (e.Actor == "Test Runner" || e.Actor == "Code Reviewer" || e.Actor == "Validator") && (e.Action == "passed" || e.Action == "failed") {
			checks[e.WorkID] = e.Actor + " " + e.Action
		}
	}
	for i, ids := range goals {
		for _, id := range ids {
			report.Flows[i].Work = append(report.Flows[i].Work, coverageWork{ID: id, Stage: stages[id], LastCheck: checks[id]})
		}
	}
	return report, nil
}

// readCoverageMap reads only the coverage fields of MW_FEATURE_MAP. A flow
// without tests is unplanned. Any doubtful declaration is invalid and never
// becomes work.
func readCoverageMap(file string) ([]coverageFlow, error) {
	if file == "" {
		return nil, errors.New("set MW_FEATURE_MAP to the project feature map")
	}
	data, err := os.ReadFile(file)
	if err != nil {
		return nil, err
	}
	var config struct {
		FeatureMap []struct {
			Name  string
			Flows []struct {
				Name, Expected string
				Steps          []string
				Tests          json.RawMessage
			}
		}
	}
	if err = json.Unmarshal(data, &config); err != nil {
		return nil, fmt.Errorf("read MW_FEATURE_MAP: %w", err)
	}
	flows := []coverageFlow{}
	keys, targets := map[string]int{}, map[string]int{}
	for _, f := range config.FeatureMap {
		for _, raw := range f.Flows {
			c := coverageFlow{Feature: f.Name, Flow: raw.Name, steps: raw.Steps, expected: raw.Expected}
			c.Status, c.Reason = checkCoverageFlow(&c, raw.Tests)
			if c.Status != "unplanned" {
				keys[c.Feature+"\x00"+c.Flow]++
				for _, t := range c.Tests {
					targets[t.Path]++
				}
			}
			flows = append(flows, c)
		}
	}
	// Two declarations of one target or goal cannot both own the work.
	for i := range flows {
		c := &flows[i]
		if c.Status == "unplanned" {
			continue
		}
		if keys[c.Feature+"\x00"+c.Flow] > 1 {
			c.Status, c.Reason = "invalid", "duplicate feature and flow name"
		}
		for _, t := range c.Tests {
			if targets[t.Path] > 1 {
				c.Status, c.Reason = "invalid", "test path "+t.Path+" is declared more than once"
			}
		}
	}
	return flows, nil
}

func checkCoverageFlow(c *coverageFlow, raw json.RawMessage) (string, string) {
	raw = bytes.TrimSpace(raw)
	if len(raw) == 0 || string(raw) == "null" {
		return "unplanned", ""
	}
	var input []struct{ Level, Path, Scenario string }
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	err := dec.Decode(&input)
	for _, t := range input {
		c.Tests = append(c.Tests, coverageTest{Level: t.Level, Path: t.Path, Scenario: t.Scenario})
	}
	switch {
	case err != nil || len(input) == 0:
		return "invalid", "tests must be a nonempty array of {level, path, scenario}"
	case !coverageText(c.Feature) || !coverageText(c.Flow):
		return "invalid", "missing feature or flow name"
	case !coverageText(c.expected) || len(c.steps) == 0 || slices.ContainsFunc(c.steps, func(s string) bool { return !coverageText(s) }):
		return "invalid", "missing steps or expected result"
	}
	for _, t := range c.Tests {
		if !slices.Contains(coverageLevels, t.Level) {
			return "invalid", "level must be unit, integration or e2e"
		}
		if !safeTestPath(t.Path) {
			return "invalid", "unsafe or non-canonical test path"
		}
		if !coverageText(t.Scenario) {
			return "invalid", "missing scenario"
		}
	}
	return "pending", ""
}

func coverageText(s string) bool {
	return strings.TrimSpace(s) != "" && utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}

// safeTestPath accepts only a canonical relative file path inside the repository.
func safeTestPath(p string) bool {
	if !coverageText(p) || len(p) > 512 || p != strings.TrimSpace(p) || strings.Contains(p, "\\") || path.IsAbs(p) || path.Clean(p) != p {
		return false
	}
	for _, part := range strings.Split(p, "/") {
		if part == "." || part == ".." || strings.EqualFold(part, ".git") {
			return false
		}
		for _, r := range part {
			if r < 0x20 || r == 0x7f {
				return false
			}
		}
	}
	return true
}

// coverageGoal names the flow and its declared tests. It excludes the main
// revision and file states, so repeat scans and unrelated commits reuse it.
func coverageGoal(c coverageFlow) string {
	type spec struct{ Level, Path, Scenario string }
	tests := make([]spec, len(c.Tests))
	for i, t := range c.Tests {
		tests[i] = spec{t.Level, t.Path, t.Scenario}
	}
	data, _ := json.Marshal(struct {
		Feature, Flow string
		Tests         []spec
	}{c.Feature, c.Flow, tests})
	sum := sha256.Sum256(data)
	return fmt.Sprintf("Test coverage · %s · %s · %x", c.Feature, c.Flow, sum[:6])
}

// coverageBrief asks for the missing files only. It names no revision, so
// briefs computed from different scans of the same files are identical.
func coverageBrief(c coverageFlow) ledger.Brief {
	var levels []string
	for _, level := range coverageLevels {
		if slices.ContainsFunc(c.Tests, func(t coverageTest) bool { return t.Level == level && t.File == "missing" }) {
			levels = append(levels, level)
		}
	}
	var b strings.Builder
	fmt.Fprintf(&b, "Goal: %s\nFeature: %s\nFlow: %s\nSteps:\n", c.Goal, c.Feature, c.Flow)
	for i, step := range c.steps {
		fmt.Fprintf(&b, "%d. %s\n", i+1, step)
	}
	fmt.Fprintf(&b, "Expected result: %s\nCreate each missing test file below:\n", c.expected)
	for _, t := range c.Tests {
		if t.File == "missing" {
			fmt.Fprintf(&b, "- %s test at %s. Scenario: %s\n", t.Level, t.Path, t.Scenario)
		}
	}
	b.WriteString(coverageRules)
	return ledger.Brief{Title: fmt.Sprintf("Add %s tests for %s: %s", strings.Join(levels, ", "), c.Feature, c.Flow), Criteria: b.String(), Priority: 1}
}
