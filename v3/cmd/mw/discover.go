package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"syscall"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

// Feature discovery asks the configured Lead, on a checkout of main, which
// features, user journeys and links to existing tests and cases the project
// feature map lacks. Proposals stay in a private operator file until a person
// accepts them. Accepting only edits MW_FEATURE_MAP and never creates work.
const discoverNote = "Proposals are the Lead's suggestions from repository guidance, code and tests. They stay private until accepted, and accepting one only edits MW_FEATURE_MAP. Linked tests and cases are not run evidence: only Test Runner, Code Reviewer and Validator events and validator proof receipts record results."

const discoverInstruction = "Read the repository guidance, code and tests on this revision. Propose user-facing features, user journeys and links to existing tests and cases that the feature map below lacks. Reuse existing feature and flow names when a journey belongs to them. Cite only test files and case ids that exist on this revision. Prefer journeys touched by changed_paths and cases in unmatched_cases. Do not repeat rejected proposals. Do not modify files, run code, create accounts or buy access."

const discoverOutput = `Print exactly one JSON object and nothing else: {"proposals":[{"feature":"...","flow":"...","steps":["..."],"expected":"observable result","tests":["path"],"cases":["case id"],"rationale":"..."}]}. List at most max_proposals entries. A new feature or flow needs steps and an expected result. A link to an existing flow may list only tests and cases.`

const discoverSource = "lead-suggestion"

// Generic guidance files. Nothing here names a product.
var discoverGuidance = []string{"AGENTS.md", "CLAUDE.md", "README.md", "CONTRIBUTING.md", "docs"}

var discoverCaseID = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9._-]*$`)

// featureDiscovery.enabled lets mw loop run discovery when main changes.
// mw discover is always an explicit operator action.
type discoverSettings struct {
	Enabled      bool
	MaxProposals int
}

type discoverFlow struct {
	Name     string   `json:"name"`
	Steps    []string `json:"steps,omitempty"`
	Expected string   `json:"expected,omitempty"`
	Paths    []string `json:"paths,omitempty"`
	Cases    []string `json:"cases,omitempty"`
}

type discoverFeature struct {
	Name  string         `json:"name"`
	Paths []string       `json:"paths,omitempty"`
	Flows []discoverFlow `json:"flows,omitempty"`
}

type discoverMap struct {
	FeatureMap       []discoverFeature
	FeatureDiscovery discoverSettings
}

type discoverRequest struct {
	Mode             string            `json:"mode"`
	Revision         string            `json:"revision"`
	PreviousRevision string            `json:"previous_revision,omitempty"`
	ChangedPaths     []string          `json:"changed_paths"`
	Guidance         []string          `json:"guidance"`
	Features         []discoverFeature `json:"features"`
	Cases            []string          `json:"cases"`
	UnmatchedCases   []string          `json:"unmatched_cases"`
	Rejected         []string          `json:"rejected"`
	MaxProposals     int               `json:"max_proposals"`
	Instruction      string            `json:"instruction"`
	Output           string            `json:"output"`
}

type discoverLeadProposal struct {
	Feature   string   `json:"feature"`
	Flow      string   `json:"flow"`
	Steps     []string `json:"steps"`
	Expected  string   `json:"expected"`
	Tests     []string `json:"tests"`
	Cases     []string `json:"cases"`
	Rationale string   `json:"rationale"`
}

type discoverLeadResult struct {
	Proposals []discoverLeadProposal `json:"proposals"`
}

// A proposal is a suggestion. Verified is always false.
type discoverProposal struct {
	ID        string   `json:"id"`
	Kind      string   `json:"kind"`
	Status    string   `json:"status"`
	Source    string   `json:"source"`
	Verified  bool     `json:"verified"`
	Feature   string   `json:"feature"`
	Flow      string   `json:"flow"`
	Steps     []string `json:"steps,omitempty"`
	Expected  string   `json:"expected,omitempty"`
	Tests     []string `json:"tests,omitempty"`
	Cases     []string `json:"cases,omitempty"`
	Rationale string   `json:"rationale"`
	Revision  string   `json:"revision"`
}

// discoverState is the private proposal file. Revision and MapDigest are the
// bases the proposals were computed against.
type discoverState struct {
	Revision       string             `json:"revision"`
	MapDigest      string             `json:"map_digest"`
	Failed         string             `json:"failed_revision,omitempty"`
	Proposals      []discoverProposal `json:"proposals"`
	Discarded      []string           `json:"discarded,omitempty"`
	Deferred       int                `json:"deferred,omitempty"`
	Cases          []string           `json:"cases"`
	UnmatchedCases []string           `json:"unmatched_cases"`
}

type discoverReport struct {
	discoverState
	Note   string `json:"note"`
	Paused bool   `json:"paused,omitempty"`
	Asked  bool   `json:"asked_lead"`
	Stale  string `json:"stale,omitempty"`
}

func (st discoverState) normal() discoverState {
	if st.Proposals == nil {
		st.Proposals = []discoverProposal{}
	}
	if st.Cases == nil {
		st.Cases = []string{}
	}
	if st.UnmatchedCases == nil {
		st.UnmatchedCases = []string{}
	}
	return st
}

func discoverPaths() (string, string, error) {
	mapFile := os.Getenv("MW_FEATURE_MAP")
	if !filepath.IsAbs(mapFile) {
		return "", "", errors.New("set MW_FEATURE_MAP to an absolute path. The file may be missing on a new installation")
	}
	stateFile := os.Getenv("MW_FEATURE_PROPOSALS")
	if stateFile == "" {
		stateFile = mapFile + ".proposals.json"
	}
	if !filepath.IsAbs(stateFile) {
		return "", "", errors.New("MW_FEATURE_PROPOSALS must be an absolute path")
	}
	return mapFile, stateFile, nil
}

func discoverCommand(ctx context.Context, s *ledger.Store, p runner.Project, w io.Writer, args []string) error {
	mapFile, stateFile, err := discoverPaths()
	if err != nil {
		return err
	}
	var r discoverReport
	switch {
	case len(args) == 0 || len(args) == 1 && args[0] == "run":
		r, err = runDiscovery(ctx, s, p, mapFile, stateFile, true)
	case len(args) == 1 && args[0] == "show":
		r, err = showDiscovery(mapFile, stateFile)
	case len(args) > 1 && (args[0] == "accept" || args[0] == "reject"):
		r, err = decideDiscovery(ctx, p, mapFile, stateFile, args[1:], args[0] == "accept")
	default:
		return errors.New("mw discover [run|show|accept ID...|reject ID...]")
	}
	if r.Paused {
		fmt.Fprintln(os.Stderr, "Project is paused. The Lead was not asked and nothing changed.")
	}
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	if e := enc.Encode(r); e != nil {
		return errors.Join(err, e)
	}
	return err
}

func showDiscovery(mapFile, stateFile string) (discoverReport, error) {
	r := discoverReport{Note: discoverNote}
	_, _, _, digest, err := readDiscoverMap(mapFile)
	if err != nil {
		return r, err
	}
	st, err := readDiscoverState(stateFile)
	r.discoverState = st
	if st.Revision != "" && st.MapDigest != digest {
		r.Stale = "MW_FEATURE_MAP changed since discovery. Run mw discover to refresh the proposals."
	}
	return r, err
}

// readDiscoverMap reads MW_FEATURE_MAP leniently. A missing file is an empty
// map, as on a new installation without a V2 import.
func readDiscoverMap(path string) (discoverMap, []byte, os.FileMode, string, error) {
	var m discoverMap
	mode := os.FileMode(0o600)
	data, err := os.ReadFile(path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		data = nil
	case err != nil:
		return m, nil, 0, "", err
	default:
		if info, err := os.Stat(path); err == nil {
			mode = info.Mode().Perm()
		}
		if err := json.Unmarshal(data, &m); err != nil {
			return m, nil, 0, "", fmt.Errorf("MW_FEATURE_MAP: %w", err)
		}
	}
	digest := "absent"
	if data != nil {
		sum := sha256.Sum256(data)
		digest = hex.EncodeToString(sum[:])
	}
	if m.FeatureDiscovery.MaxProposals == 0 {
		m.FeatureDiscovery.MaxProposals = 10
	}
	if m.FeatureDiscovery.MaxProposals < 1 || m.FeatureDiscovery.MaxProposals > 50 {
		return m, nil, 0, "", errors.New("featureDiscovery.maxProposals must be 1 to 50")
	}
	return m, data, mode, digest, nil
}

func readDiscoverState(path string) (discoverState, error) {
	var st discoverState
	data, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return st.normal(), nil
	}
	if err != nil {
		return st.normal(), err
	}
	if err = json.Unmarshal(data, &st); err != nil {
		return discoverState{}.normal(), fmt.Errorf("feature proposals: %w", err)
	}
	return st.normal(), nil
}

func writeDiscoverState(path string, st discoverState) error {
	data, err := json.MarshalIndent(st.normal(), "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	if old, err := os.ReadFile(path); err == nil && bytes.Equal(old, data) {
		return nil
	}
	return discoverWrite(path, data, 0o600)
}

// discoverWrite replaces path atomically with the given mode.
func discoverWrite(path string, data []byte, mode os.FileMode) error {
	f, err := os.CreateTemp(filepath.Dir(path), ".mw-discover-*")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	if _, err = f.Write(data); err == nil {
		err = f.Chmod(mode)
	}
	if err == nil {
		err = f.Sync()
	}
	if e := f.Close(); err == nil {
		err = e
	}
	if err != nil {
		return err
	}
	return os.Rename(f.Name(), path)
}

// discoverLock serializes discovery runs and decisions for one map.
func discoverLock(stateFile string) (func(), error) {
	if err := os.MkdirAll(filepath.Dir(stateFile), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(stateFile+".lock", os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		f.Close()
		return nil, err
	}
	return func() { f.Close() }, nil
}

// discoverCases lists explicit case ids that are valid case files on revision.
func discoverCases(ctx context.Context, repo, revision string) []string {
	ids := []string{}
	out, err := gitops.ReadMirror(ctx, repo)("", "ls-tree", "--name-only", revision, "--", "e2e/cases/")
	if err != nil {
		return ids
	}
	for _, line := range strings.Split(out, "\n") {
		name, ok := strings.CutPrefix(line, "e2e/cases/")
		id, isJSON := strings.CutSuffix(name, ".json")
		if ok && isJSON && discoverCaseID.MatchString(id) && gitops.CaseProof(ctx, repo, revision, id) != "" {
			ids = append(ids, id)
		}
	}
	slices.Sort(ids)
	return ids
}

func discoverChanged(ctx context.Context, repo, old, revision string) []string {
	paths := []string{}
	if old == "" || old == revision {
		return paths
	}
	out, err := gitops.ReadMirror(ctx, repo)("", "diff", "--name-only", "--no-renames", old, revision, "--")
	if err != nil {
		return paths
	}
	for _, line := range strings.Split(out, "\n") {
		if line != "" && len(paths) < 200 {
			paths = append(paths, line)
		}
	}
	return paths
}

func discoverUnmatched(m discoverMap, cases []string) []string {
	linked := map[string]bool{}
	for _, f := range m.FeatureMap {
		for _, flow := range f.Flows {
			for _, id := range flow.Cases {
				linked[id] = true
			}
		}
	}
	out := []string{}
	for _, id := range cases {
		if !linked[id] {
			out = append(out, id)
		}
	}
	return out
}

func discoverUnique(list []string) []string {
	if len(list) == 0 {
		return nil
	}
	out := slices.Clone(list)
	slices.Sort(out)
	return slices.Compact(out)
}

// discoverID depends only on the proposed content, so a repeated suggestion
// keeps its id and a rejected one stays rejected.
func discoverID(pr discoverProposal) string {
	data, _ := json.Marshal([]any{pr.Feature, pr.Flow, pr.Steps, pr.Expected, pr.Tests, pr.Cases})
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:6])
}

func checkDiscoverProposal(pr discoverProposal, isFile func(string) bool, cases map[string]bool) error {
	switch {
	case !flowText(pr.Feature, 200) || !flowText(pr.Flow, 200):
		return errors.New("missing feature or flow name")
	case !flowText(pr.Rationale, 4000):
		return errors.New("missing rationale")
	case len(pr.Steps) > 20 || len(pr.Tests) > 20 || len(pr.Cases) > 20:
		return errors.New("more than 20 steps, tests or cases")
	case pr.Expected != "" && !flowText(pr.Expected, 1000):
		return errors.New("invalid expected result")
	case len(pr.Steps) == 0 && len(pr.Tests) == 0 && len(pr.Cases) == 0:
		return errors.New("proposes nothing")
	}
	for _, step := range pr.Steps {
		if !flowText(step, 500) {
			return errors.New("empty step")
		}
	}
	for _, path := range pr.Tests {
		if strings.HasSuffix(path, "/") || !flowPathOK(path) || !isFile(path) {
			return fmt.Errorf("%q is not a file on this revision", path)
		}
	}
	for _, id := range pr.Cases {
		if !cases[id] {
			return fmt.Errorf("case %q is not on this revision", id)
		}
	}
	return nil
}

// discoverKind classifies a proposal against the current map. mapped means
// the map already holds everything it proposes.
func discoverKind(m discoverMap, pr discoverProposal) (kind string, mapped bool) {
	fi := slices.IndexFunc(m.FeatureMap, func(f discoverFeature) bool { return f.Name == pr.Feature })
	if fi < 0 {
		return "feature", false
	}
	f := m.FeatureMap[fi]
	li := slices.IndexFunc(f.Flows, func(flow discoverFlow) bool { return flow.Name == pr.Flow })
	if li < 0 {
		return "flow", false
	}
	flow := f.Flows[li]
	for _, path := range pr.Tests {
		if !slices.Contains(flow.Paths, path) && !slices.Contains(f.Paths, path) {
			return "link", false
		}
	}
	for _, id := range pr.Cases {
		if !slices.Contains(flow.Cases, id) {
			return "link", false
		}
	}
	return "link", true
}

func discoverRefresh(st *discoverState, m discoverMap) {
	for i := range st.Proposals {
		pr := &st.Proposals[i]
		if pr.Status != "pending" {
			continue
		}
		var mapped bool
		if pr.Kind, mapped = discoverKind(m, *pr); mapped {
			pr.Status = "mapped"
		}
	}
}

// runDiscovery asks the Lead at most once per main revision. A repeated run
// on the same revision only reconciles the proposals with the current map.
// force retries a revision whose Lead call failed. Pause stops every call.
func runDiscovery(ctx context.Context, s *ledger.Store, p runner.Project, mapFile, stateFile string, force bool) (discoverReport, error) {
	r := discoverReport{Note: discoverNote}
	unlock, err := discoverLock(stateFile)
	if err != nil {
		return r, err
	}
	defer unlock()
	m, _, _, digest, err := readDiscoverMap(mapFile)
	if err != nil {
		return r, err
	}
	st, err := readDiscoverState(stateFile)
	r.discoverState = st
	if err != nil {
		return r, err
	}
	if r.Paused, err = s.Paused(ctx); err != nil || r.Paused {
		return r, err
	}
	base, err := p.Base(ctx)
	if err != nil {
		return r, err
	}
	cases := discoverCases(ctx, p.Repo, base)
	unmatched := discoverUnmatched(m, cases)
	if st.Revision == base || !force && st.Failed == base {
		if st.Revision != "" && st.MapDigest != digest {
			discoverRefresh(&st, m)
			st.MapDigest = digest
		}
		st.Cases, st.UnmatchedCases = cases, unmatched
		r.discoverState = st
		return r, writeDiscoverState(stateFile, st)
	}
	isFile := func(path string) bool { return flowGitObject(ctx, p.Repo, base, path) == "blob" }
	caseSet := map[string]bool{}
	for _, id := range cases {
		caseSet[id] = true
	}
	req := discoverRequest{Mode: "feature-discovery", Revision: base, PreviousRevision: st.Revision, ChangedPaths: discoverChanged(ctx, p.Repo, st.Revision, base),
		Guidance: []string{}, Features: m.FeatureMap, Cases: cases, UnmatchedCases: unmatched, Rejected: []string{},
		MaxProposals: m.FeatureDiscovery.MaxProposals, Instruction: discoverInstruction, Output: discoverOutput}
	if req.Features == nil {
		req.Features = []discoverFeature{}
	}
	for _, path := range discoverGuidance {
		if flowGitObject(ctx, p.Repo, base, path) != "" {
			req.Guidance = append(req.Guidance, path)
		}
	}
	for _, pr := range st.Proposals {
		if label := pr.Feature + " / " + pr.Flow; pr.Status == "rejected" && !slices.Contains(req.Rejected, label) {
			req.Rejected = append(req.Rejected, label)
		}
	}
	input, err := json.Marshal(req)
	if err != nil {
		return r, err
	}
	r.Asked = true
	res, err := askDiscoveryLead(ctx, p, base, input)
	if err != nil {
		st.Failed = base
		r.discoverState = st
		return r, errors.Join(err, writeDiscoverState(stateFile, st))
	}
	next := discoverState{Revision: base, MapDigest: digest, Proposals: []discoverProposal{}, Cases: cases, UnmatchedCases: unmatched}
	known := map[string]bool{}
	pending := 0
	// Earlier pending proposals stay while their tests and cases exist.
	for _, pr := range st.Proposals {
		if pr.Status == "pending" {
			if err := checkDiscoverProposal(pr, isFile, caseSet); err != nil {
				next.Discarded = append(next.Discarded, pr.Feature+" / "+pr.Flow+": "+err.Error())
				continue
			}
			pending++
		}
		known[pr.ID] = true
		next.Proposals = append(next.Proposals, pr)
	}
	for _, lp := range res.Proposals {
		pr := discoverProposal{Status: "pending", Source: discoverSource, Feature: lp.Feature, Flow: lp.Flow, Expected: lp.Expected,
			Tests: discoverUnique(lp.Tests), Cases: discoverUnique(lp.Cases), Rationale: lp.Rationale, Revision: base}
		if len(lp.Steps) > 0 {
			pr.Steps = lp.Steps
		}
		pr.ID = discoverID(pr)
		if known[pr.ID] {
			continue
		}
		if err := checkDiscoverProposal(pr, isFile, caseSet); err != nil {
			next.Discarded = append(next.Discarded, pr.Feature+" / "+pr.Flow+": "+err.Error())
			continue
		}
		kind, mapped := discoverKind(m, pr)
		switch {
		case mapped:
			continue
		case kind != "link" && (len(pr.Steps) == 0 || pr.Expected == ""):
			next.Discarded = append(next.Discarded, pr.Feature+" / "+pr.Flow+": a new feature or flow needs steps and an expected result")
			continue
		case pending >= m.FeatureDiscovery.MaxProposals:
			next.Deferred++
			continue
		}
		pr.Kind = kind
		known[pr.ID] = true
		pending++
		next.Proposals = append(next.Proposals, pr)
	}
	discoverRefresh(&next, m)
	r.discoverState = next
	return r, writeDiscoverState(stateFile, next)
}

func askDiscoveryLead(ctx context.Context, p runner.Project, base string, input []byte) (discoverLeadResult, error) {
	out, _, err := launchPlanner(ctx, p, base, bytes.NewReader(input), "MW_PLANNER_MODE=feature-discovery")
	if err != nil {
		return discoverLeadResult{}, err
	}
	if out.Len() > 1<<20 {
		return discoverLeadResult{}, errors.New("Lead output exceeds 1 MiB")
	}
	return readDiscoverResult(out)
}

// readDiscoverResult accepts exactly one JSON object with known fields. A Lead
// cannot set status, verification or proofs.
func readDiscoverResult(r io.Reader) (discoverLeadResult, error) {
	var res discoverLeadResult
	dec := json.NewDecoder(r)
	dec.DisallowUnknownFields()
	if err := dec.Decode(&res); err != nil {
		return res, fmt.Errorf("malformed Lead discovery result: %w", err)
	}
	if dec.Decode(new(any)) != io.EOF {
		return res, errors.New("malformed Lead discovery result: expected a single JSON object")
	}
	if len(res.Proposals) > 100 {
		return res, errors.New("Lead returned more than 100 proposals")
	}
	return res, nil
}

// decideDiscovery accepts or rejects pending proposals. It refuses when main
// or MW_FEATURE_MAP changed since discovery. Accepting only adds entries:
// manual features, flows, paths, cases and other fields stay unchanged.
func decideDiscovery(ctx context.Context, p runner.Project, mapFile, stateFile string, ids []string, accept bool) (discoverReport, error) {
	r := discoverReport{Note: discoverNote}
	unlock, err := discoverLock(stateFile)
	if err != nil {
		return r, err
	}
	defer unlock()
	st, err := readDiscoverState(stateFile)
	r.discoverState = st
	if err != nil {
		return r, err
	}
	if st.Revision == "" {
		return r, errors.New("no proposals yet, run mw discover first")
	}
	_, data, mode, digest, err := readDiscoverMap(mapFile)
	if err != nil {
		return r, err
	}
	if digest != st.MapDigest {
		return r, errors.New("MW_FEATURE_MAP changed since discovery, run mw discover to refresh the proposals. Nothing changed")
	}
	base, err := p.Base(ctx)
	if err != nil {
		return r, err
	}
	if base != st.Revision {
		return r, errors.New("main moved since discovery, run mw discover again. Nothing changed")
	}
	var chosen []int
	for _, id := range ids {
		i := slices.IndexFunc(st.Proposals, func(pr discoverProposal) bool { return pr.ID == id && pr.Status == "pending" })
		if i < 0 {
			return r, fmt.Errorf("%s is not a pending proposal. Nothing changed", id)
		}
		if !slices.Contains(chosen, i) {
			chosen = append(chosen, i)
		}
	}
	if accept {
		props := make([]discoverProposal, len(chosen))
		for j, i := range chosen {
			props[j] = st.Proposals[i]
		}
		out, err := discoverApply(data, props)
		if err != nil {
			return r, err
		}
		if err = discoverWrite(mapFile, out, mode); err != nil {
			return r, err
		}
		m, _, _, digest, err := readDiscoverMap(mapFile)
		if err != nil {
			return r, err
		}
		for _, i := range chosen {
			st.Proposals[i].Status = "accepted"
		}
		st.MapDigest = digest
		discoverRefresh(&st, m)
		st.UnmatchedCases = discoverUnmatched(m, st.Cases)
	} else {
		for _, i := range chosen {
			st.Proposals[i].Status = "rejected"
		}
	}
	r.discoverState = st
	return r, writeDiscoverState(stateFile, st)
}

// discoverApply adds accepted proposals to the raw map. Every manual key and
// value is kept. New entries carry a discovered marker that names the
// proposal and revision, so a suggestion is never mistaken for run evidence.
func discoverApply(data []byte, props []discoverProposal) ([]byte, error) {
	top := map[string]json.RawMessage{}
	if len(data) > 0 {
		if err := json.Unmarshal(data, &top); err != nil {
			return nil, fmt.Errorf("MW_FEATURE_MAP: %w", err)
		}
	}
	fk := discoverKey(top, "featureMap")
	var features []map[string]json.RawMessage
	if err := discoverDecode(top[fk], &features); err != nil {
		return nil, fmt.Errorf("MW_FEATURE_MAP featureMap: %w", err)
	}
	for _, pr := range props {
		marker := discoverRaw(map[string]string{"source": discoverSource, "proposal": pr.ID, "revision": pr.Revision})
		fi := slices.IndexFunc(features, func(f map[string]json.RawMessage) bool { return discoverName(f) == pr.Feature })
		if fi < 0 {
			features = append(features, map[string]json.RawMessage{"name": discoverRaw(pr.Feature), "discovered": marker})
			fi = len(features) - 1
		}
		f := features[fi]
		flowsKey := discoverKey(f, "flows")
		var flows []map[string]json.RawMessage
		if err := discoverDecode(f[flowsKey], &flows); err != nil {
			return nil, fmt.Errorf("flows of %q: %w", pr.Feature, err)
		}
		li := slices.IndexFunc(flows, func(flow map[string]json.RawMessage) bool { return discoverName(flow) == pr.Flow })
		if li < 0 {
			if len(pr.Steps) == 0 || pr.Expected == "" {
				return nil, fmt.Errorf("proposal %s links a flow that is not mapped, run mw discover again", pr.ID)
			}
			flows = append(flows, map[string]json.RawMessage{"name": discoverRaw(pr.Flow), "steps": discoverRaw(pr.Steps), "expected": discoverRaw(pr.Expected), "discovered": marker})
			li = len(flows) - 1
		}
		if err := discoverUnion(flows[li], "paths", pr.Tests); err != nil {
			return nil, fmt.Errorf("%s / %s: %w", pr.Feature, pr.Flow, err)
		}
		if err := discoverUnion(flows[li], "cases", pr.Cases); err != nil {
			return nil, fmt.Errorf("%s / %s: %w", pr.Feature, pr.Flow, err)
		}
		f[flowsKey] = discoverRaw(flows)
	}
	top[fk] = discoverRaw(features)
	out, err := json.MarshalIndent(top, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(out, '\n'), nil
}

func discoverDecode(raw json.RawMessage, v any) error {
	if len(raw) == 0 || string(raw) == "null" {
		return nil
	}
	return json.Unmarshal(raw, v)
}

func discoverRaw(v any) json.RawMessage {
	data, _ := json.Marshal(v)
	return data
}

// discoverKey finds a field the way encoding/json does, case-insensitively.
func discoverKey(m map[string]json.RawMessage, name string) string {
	if _, ok := m[name]; ok {
		return name
	}
	for key := range m {
		if strings.EqualFold(key, name) {
			return key
		}
	}
	return name
}

func discoverName(m map[string]json.RawMessage) string {
	var name string
	_ = json.Unmarshal(m[discoverKey(m, "name")], &name)
	return name
}

// discoverUnion appends missing values to a list field and keeps its order.
func discoverUnion(m map[string]json.RawMessage, name string, add []string) error {
	if len(add) == 0 {
		return nil
	}
	key := discoverKey(m, name)
	var list []string
	if err := discoverDecode(m[key], &list); err != nil {
		return fmt.Errorf("%s is not a list of strings", name)
	}
	changed := false
	for _, v := range add {
		if !slices.Contains(list, v) {
			list, changed = append(list, v), true
		}
	}
	if changed {
		m[key] = discoverRaw(list)
	}
	return nil
}

// discoverLoop runs discovery from mw loop when featureDiscovery.enabled is
// set. A revision whose Lead call failed is retried only by mw discover.
func discoverLoop(stop context.Context, s *ledger.Store, p runner.Project, every time.Duration) {
	for stop.Err() == nil {
		if mapFile, stateFile, err := discoverPaths(); err == nil {
			if m, _, _, _, err := readDiscoverMap(mapFile); err == nil && m.FeatureDiscovery.Enabled {
				if _, err := runDiscovery(stop, s, p, mapFile, stateFile, false); err != nil && stop.Err() == nil {
					fmt.Fprintln(os.Stderr, "Feature discovery:", err)
				}
			}
		}
		select {
		case <-stop.Done():
			return
		case <-time.After(every):
		}
	}
}
