package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

// The flow audit asks the Lead whether the tests on main exercise each
// configured user journey. Its answer is a judgement, never verified
// coverage. Only the Coordinator creates work, as ordinary briefs that pass
// every usual gate. The goal text is the stable deduplication key.
const flowGoalBase = "Flow audit "

const flowInstruction = "Decide whether the automated tests on this revision exercise the user journey below. Read the actual test code and its assertions. A file or test name is not evidence. Check that the tests perform the steps in order, assert the expected result where a user can observe it, cover a failure or negative path, cover recovery after that failure and check that state persists across steps and after a reload. Paths under missing_paths do not exist. Do not modify files, create accounts or buy access. Report no-gap only when you can cite tests that do all of this. Otherwise report each concrete uncovered scenario."

const flowOutput = `Print exactly one JSON object and nothing else: {"feature":"...","flow":"...","result":"gap or no-gap","rationale":"...","tests":["path or path:line"],"scenarios":[{"id":"lowercase-slug","title":"...","assertions":["observable result"],"negative":"failure or negative path","command":"a command starting with one of test_commands"}]}. A no-gap result cites the covering tests and lists no scenarios. A gap result lists one to five scenarios.`

const flowNote = "gap and no-gap are the Lead's reading of the tests on this revision. Neither file names nor model answers are verified coverage. Coverage is shown only by those tests passing in the normal pipeline."

type flowMapFlow struct {
	Name, Expected string
	Steps, Paths   []string
}

type flowMapFeature struct {
	Name  string
	Paths []string
	Flows []flowMapFlow
}

// Opt-in settings in MW_FEATURE_MAP. Without enabled the audit only reports.
type flowAuditSettings struct {
	Enabled, Manual bool
	TestCommands    []string
	MaxNew, MaxOpen int
}

type flowMap struct {
	FeatureMap []flowMapFeature
	FlowAudit  flowAuditSettings
}

type flowLeadRequest struct {
	Mode         string   `json:"mode"`
	Feature      string   `json:"feature"`
	Flow         string   `json:"flow"`
	Steps        []string `json:"steps"`
	Expected     string   `json:"expected"`
	Paths        []string `json:"paths"`
	MissingPaths []string `json:"missing_paths"`
	TestCommands []string `json:"test_commands"`
	Instruction  string   `json:"instruction"`
	Output       string   `json:"output"`
}

type flowLeadScenario struct {
	ID         string   `json:"id"`
	Title      string   `json:"title"`
	Assertions []string `json:"assertions"`
	Negative   string   `json:"negative"`
	Command    string   `json:"command"`
}

type flowLeadResult struct {
	Feature   string             `json:"feature"`
	Flow      string             `json:"flow"`
	Result    string             `json:"result"`
	Rationale string             `json:"rationale"`
	Tests     []string           `json:"tests"`
	Scenarios []flowLeadScenario `json:"scenarios"`
}

type flowAuditScenario struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Action string `json:"action"`
	Work   int64  `json:"work,omitempty"`
}

// Verified stays false. The report never claims coverage.
type flowAuditEntry struct {
	Feature   string              `json:"feature"`
	Flow      string              `json:"flow"`
	Status    string              `json:"status"`
	Verified  bool                `json:"verified"`
	Rationale string              `json:"rationale,omitempty"`
	Tests     []string            `json:"tests,omitempty"`
	Scenarios []flowAuditScenario `json:"scenarios,omitempty"`
	Detail    string              `json:"detail,omitempty"`
}

type flowAuditReport struct {
	Applied  bool             `json:"applied"`
	Paused   bool             `json:"paused,omitempty"`
	Revision string           `json:"revision,omitempty"`
	Note     string           `json:"note"`
	Flows    []flowAuditEntry `json:"flows"`
}

var flowScenarioID = regexp.MustCompile(`^[a-z0-9][a-z0-9-]{0,62}$`)

func flowPathOK(path string) bool {
	path = strings.TrimSuffix(path, "/")
	return path != "" && path != "." && filepath.IsLocal(path) && filepath.ToSlash(filepath.Clean(path)) == path
}

func flowCommandOK(command string) bool {
	return command != "" && len(command) <= 500 && strings.TrimSpace(command) == command && !strings.ContainsAny(command, "\n\r\x00;&|`$<>\\")
}

func flowText(s string, limit int) bool {
	return strings.TrimSpace(s) != "" && len(s) <= limit && utf8.ValidString(s) && !strings.ContainsRune(s, 0)
}

func flowClip(s string, n int) string {
	if len(s) <= n {
		return s
	}
	for n > 0 && !utf8.RuneStart(s[n]) {
		n--
	}
	return s[:n]
}

func flowGoalPrefix(feature, flow string) string {
	return flowGoalBase + strconv.Quote(feature) + " " + strconv.Quote(flow) + " "
}

func readFlowMap(path string) (flowMap, error) {
	var m flowMap
	if path == "" {
		return m, errors.New("set MW_FEATURE_MAP to the project map that lists flows")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return m, err
	}
	if err = json.Unmarshal(data, &m); err != nil {
		return m, fmt.Errorf("MW_FEATURE_MAP: %w", err)
	}
	features := map[string]bool{}
	for _, f := range m.FeatureMap {
		if strings.TrimSpace(f.Name) == "" || features[f.Name] {
			return m, errors.New("MW_FEATURE_MAP: missing or duplicate feature name")
		}
		features[f.Name] = true
		paths := slices.Clone(f.Paths)
		flows := map[string]bool{}
		for _, flow := range f.Flows {
			if strings.TrimSpace(flow.Name) == "" || flows[flow.Name] {
				return m, fmt.Errorf("MW_FEATURE_MAP: missing or duplicate flow name in %q", f.Name)
			}
			flows[flow.Name] = true
			paths = append(paths, flow.Paths...)
		}
		for _, path := range paths {
			if !flowPathOK(path) {
				return m, fmt.Errorf("MW_FEATURE_MAP: %q is not a relative repository path", path)
			}
		}
	}
	a := &m.FlowAudit
	if a.MaxNew == 0 {
		a.MaxNew = 1
	}
	if a.MaxOpen == 0 {
		a.MaxOpen = 3
	}
	if a.MaxNew < 1 || a.MaxNew > 20 || a.MaxOpen < 1 || a.MaxOpen > 50 {
		return m, errors.New("flowAudit.maxNew must be 1 to 20 and maxOpen 1 to 50")
	}
	for _, command := range a.TestCommands {
		if !flowCommandOK(command) {
			return m, fmt.Errorf("flowAudit.testCommands: %q is not a plain command", command)
		}
	}
	return m, nil
}

// readFlowResult accepts exactly one JSON object with known fields.
func readFlowResult(r io.Reader) (flowLeadResult, error) {
	var res flowLeadResult
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&res); err != nil {
		if errors.Is(err, io.EOF) {
			return res, errors.New("Lead returned no flow audit result")
		}
		return res, fmt.Errorf("malformed Lead flow audit result: %w", err)
	}
	if dec.Decode(new(any)) != io.EOF {
		return res, errors.New("malformed Lead flow audit result: expected a single JSON object")
	}
	return res, nil
}

// checkFlowResult requires an explicit gap or no-gap answer for the asked
// flow. Cited tests must be files on the audited revision. A gap needs
// concrete scenarios with observable assertions, a negative path and a
// runnable project test command.
func checkFlowResult(r flowLeadResult, feature, flow string, commands []string, isFile func(string) bool) error {
	if r.Feature != feature || r.Flow != flow {
		return errors.New("Lead answered for a different feature or flow")
	}
	if !flowText(r.Rationale, 8192) {
		return errors.New("Lead omitted the rationale")
	}
	if len(r.Tests) > 50 {
		return errors.New("Lead cited more than 50 tests")
	}
	for _, ref := range r.Tests {
		path, _, _ := strings.Cut(ref, ":")
		if !flowText(ref, 1024) || strings.HasSuffix(path, "/") || !flowPathOK(path) || !isFile(path) {
			return fmt.Errorf("Lead cited %q, which is not a file on the audited revision", ref)
		}
	}
	switch r.Result {
	case "no-gap":
		if len(r.Tests) == 0 {
			return errors.New("a no-gap result must cite the tests that cover the flow")
		}
		if len(r.Scenarios) > 0 {
			return errors.New("a no-gap result cannot list uncovered scenarios")
		}
		return nil
	case "gap":
	default:
		return errors.New(`Lead result must be "gap" or "no-gap"`)
	}
	if len(r.Scenarios) == 0 || len(r.Scenarios) > 5 {
		return errors.New("a gap result needs one to five concrete uncovered scenarios")
	}
	seen := map[string]bool{}
	for _, sc := range r.Scenarios {
		if !flowScenarioID.MatchString(sc.ID) || seen[sc.ID] {
			return errors.New("each scenario needs a distinct id of lowercase letters, digits and hyphens")
		}
		seen[sc.ID] = true
		if !flowText(sc.Title, 200) {
			return fmt.Errorf("scenario %s has no title", sc.ID)
		}
		if len(sc.Assertions) == 0 || len(sc.Assertions) > 10 {
			return fmt.Errorf("scenario %s needs one to ten observable assertions", sc.ID)
		}
		for _, assertion := range sc.Assertions {
			if !flowText(assertion, 1000) {
				return fmt.Errorf("scenario %s has an empty assertion", sc.ID)
			}
		}
		if !flowText(sc.Negative, 2000) {
			return fmt.Errorf("scenario %s has no negative path", sc.ID)
		}
		if !flowRunnable(sc.Command, commands) {
			return fmt.Errorf("scenario %s has no runnable project test command", sc.ID)
		}
	}
	return nil
}

// Without configured commands a dry run only rejects shell operators.
// Apply requires testCommands, so created work always names one of them.
func flowRunnable(command string, allowed []string) bool {
	if !flowCommandOK(command) {
		return false
	}
	if len(allowed) == 0 {
		return true
	}
	for _, prefix := range allowed {
		if command == prefix || strings.HasPrefix(command, prefix+" ") {
			return true
		}
	}
	return false
}

// flowGitObject returns the object type at path on revision, or "".
func flowGitObject(ctx context.Context, repo, revision, path string) string {
	cmd := exec.CommandContext(ctx, "git", "--no-replace-objects", "--git-dir="+repo, "cat-file", "-t", revision+":"+strings.TrimSuffix(path, "/"))
	cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "LC_ALL=C", "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
	out, err := cmd.Output()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(string(out))
}

func flowAuditCommand(ctx context.Context, s *ledger.Store, p runner.Project, w io.Writer, args []string) error {
	flags := flag.NewFlagSet("flow-audit", flag.ContinueOnError)
	apply := flags.Bool("apply", false, "create test-writing work for new gaps")
	if err := flags.Parse(args); err != nil {
		return err
	}
	if flags.NArg() != 0 {
		return errors.New("mw flow-audit [-apply]")
	}
	m, err := readFlowMap(os.Getenv("MW_FEATURE_MAP"))
	if err != nil {
		return err
	}
	report, err := runFlowAudit(ctx, s, p, m, *apply)
	if report.Paused {
		fmt.Fprintln(os.Stderr, "Project is paused. No flow was audited and no work was created.")
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	if e := enc.Encode(report); e != nil {
		return errors.Join(err, e)
	}
	return err
}

// runFlowAudit audits every flow of MW_FEATURE_MAP. A dry run never writes
// to the ledger. Apply respects pause, the opt-in and manual settings, the
// quotas and open work, and creates ordinary briefs only.
func runFlowAudit(ctx context.Context, s *ledger.Store, p runner.Project, m flowMap, apply bool) (flowAuditReport, error) {
	r := flowAuditReport{Applied: apply, Note: flowNote, Flows: []flowAuditEntry{}}
	if apply {
		switch {
		case !m.FlowAudit.Enabled:
			return r, errors.New("set flowAudit.enabled in MW_FEATURE_MAP before using -apply, nothing was created")
		case m.FlowAudit.Manual:
			return r, errors.New("this project is manual, run mw flow-audit without -apply and create work by hand")
		case len(m.FlowAudit.TestCommands) == 0:
			return r, errors.New("set flowAudit.testCommands in MW_FEATURE_MAP before using -apply, nothing was created")
		}
		paused, err := s.Paused(ctx)
		if err != nil {
			return r, err
		}
		if paused {
			r.Paused = true
			return r, nil
		}
	}
	base, err := p.Base(ctx)
	if err != nil {
		return r, err
	}
	r.Revision = base
	open, err := s.OpenGoalWork(ctx, flowGoalBase)
	if err != nil {
		return r, err
	}
	created := 0
	var failures error
	for _, f := range m.FeatureMap {
		for _, flow := range f.Flows {
			e := flowAuditEntry{Feature: f.Name, Flow: flow.Name}
			if err := auditOneFlow(ctx, s, p, m, base, f, flow, apply, &open, &created, &e); err != nil {
				e.Status, e.Detail = "error", err.Error()
				failures = errors.Join(failures, fmt.Errorf("%s / %s: %w", f.Name, flow.Name, err))
			}
			r.Flows = append(r.Flows, e)
		}
	}
	if failures != nil {
		return r, fmt.Errorf("flow audit incomplete, see the report: %w", failures)
	}
	return r, nil
}

func auditOneFlow(ctx context.Context, s *ledger.Store, p runner.Project, m flowMap, base string, f flowMapFeature, flow flowMapFlow, apply bool, open, created *int, e *flowAuditEntry) error {
	if len(flow.Steps) == 0 || strings.TrimSpace(flow.Expected) == "" {
		e.Status, e.Detail = "skipped", "Add steps and an expected result to audit this flow."
		return nil
	}
	prefix := flowGoalPrefix(f.Name, flow.Name)
	busy, err := s.OpenGoalWork(ctx, prefix)
	if err != nil {
		return err
	}
	if busy > 0 {
		e.Status, e.Detail = "skipped", "Audit work for this flow is unfinished. The flow is audited again after it ships."
		return nil
	}
	req := flowLeadRequest{Mode: "flow-audit", Feature: f.Name, Flow: flow.Name, Steps: flow.Steps, Expected: flow.Expected,
		Paths: []string{}, MissingPaths: []string{}, TestCommands: append([]string{}, m.FlowAudit.TestCommands...), Instruction: flowInstruction, Output: flowOutput}
	for _, path := range append(slices.Clone(f.Paths), flow.Paths...) {
		if slices.Contains(req.Paths, path) || slices.Contains(req.MissingPaths, path) {
			continue
		}
		if flowGitObject(ctx, p.Repo, base, path) != "" {
			req.Paths = append(req.Paths, path)
		} else {
			req.MissingPaths = append(req.MissingPaths, path)
		}
	}
	input, err := json.Marshal(req)
	if err != nil {
		return err
	}
	out, _, err := launchPlanner(ctx, p, base, bytes.NewReader(input), "MW_PLANNER_MODE=flow-audit")
	if err != nil {
		return err
	}
	if out.Len() > 1<<20 {
		return errors.New("Lead output exceeds 1 MiB")
	}
	res, err := readFlowResult(out)
	if err != nil {
		return err
	}
	isFile := func(path string) bool { return flowGitObject(ctx, p.Repo, base, path) == "blob" }
	if err = checkFlowResult(res, f.Name, flow.Name, m.FlowAudit.TestCommands, isFile); err != nil {
		return err
	}
	e.Status, e.Rationale, e.Tests = res.Result, res.Rationale, res.Tests
	madeHere := false
	for _, sc := range res.Scenarios {
		item := flowAuditScenario{ID: sc.ID, Title: sc.Title}
		goal := prefix + strconv.Quote(sc.ID)
		ids, err := s.Goal(ctx, goal)
		if err != nil {
			return err
		}
		switch {
		case len(ids) > 0:
			item.Action, item.Work = "already-commissioned", ids[0]
		case !apply:
			item.Action = "would-create"
		case madeHere:
			item.Action = "deferred"
		case *created >= m.FlowAudit.MaxNew || *open >= m.FlowAudit.MaxOpen:
			item.Action = "quota"
		default:
			paused, err := s.Paused(ctx)
			if err != nil {
				return err
			}
			if paused {
				item.Action = "paused"
				break
			}
			if ids, err = s.Plan(ctx, goal, []ledger.Brief{flowBrief(f.Name, flow, sc, res)}); err != nil {
				return err
			}
			item.Action, item.Work = "created", ids[0]
			madeHere = true
			*created++
			*open++
		}
		e.Scenarios = append(e.Scenarios, item)
	}
	return nil
}

// flowBrief is ordinary test-writing work. The criteria restate the journey
// and the scenario. The Lead rationale is untrusted context.
func flowBrief(feature string, flow flowMapFlow, sc flowLeadScenario, res flowLeadResult) ledger.Brief {
	var b strings.Builder
	fmt.Fprintf(&b, "Write automated tests for one uncovered scenario of a user journey. Change product code only if a new test exposes a defect.\nFeature: %s\nFlow: %s\nSteps:\n", feature, flow.Name)
	for i, step := range flow.Steps {
		fmt.Fprintf(&b, "%d. %s\n", i+1, step)
	}
	fmt.Fprintf(&b, "Expected result: %s\nScenario: %s\nObservable assertions:\n", flow.Expected, sc.Title)
	for _, assertion := range sc.Assertions {
		fmt.Fprintf(&b, "- %s\n", assertion)
	}
	fmt.Fprintf(&b, "Negative path: %s\nRun the tests with: %s\n", sc.Negative, sc.Command)
	b.WriteString("Done when the new test asserts each observable result above, exercises the negative path, fails if the asserted behavior is removed and passes with that command.\n")
	if len(res.Tests) > 0 {
		fmt.Fprintf(&b, "Existing tests the Lead cited: %s\n", strings.Join(res.Tests, ", "))
	}
	fmt.Fprintf(&b, "Lead rationale, unverified: %s", res.Rationale)
	title := "Test journey: " + feature + " / " + flow.Name + ": " + sc.Title
	return ledger.Brief{Title: flowClip(title, 200), Criteria: b.String(), Priority: 2}
}
