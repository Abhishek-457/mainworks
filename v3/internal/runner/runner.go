// Package runner executes one bounded assignment on a trusted Linux host.
package runner

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"mainworks.local/v3/internal/diagnose"
	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
)

var accountAlias = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_.-]*$`)

type Project struct {
	ReleaseStrategy string `json:",omitempty"`
	MaxBatchSize    int    `json:",omitempty"`
	// TestLanes is the ordered merge queue capacity: how many independent
	// candidates may progress through test, review and validation at once.
	// Zero defaults to two lanes. One selects serial tests. Part of project policy.
	TestLanes int `json:",omitempty"`

	// BatchGroups maps each operator-defined test environment group to the
	// repository path prefixes it covers. Only adaptive batches whose every
	// member's submitted change stays inside one group share a candidate;
	// a change that spans groups or matches none runs individually. The
	// prefixes bind into the project policy like the other batching settings.
	BatchGroups                                    map[string][]string `json:",omitempty"`
	Machines, AccountProbe, Rollback, LeadFollowUp string              `json:",omitempty"`
	// Planner plans a goal into work. It is Lead policy like LeadFollowUp.
	// An unset Planner keeps the MW_PLANNER environment compatibility.
	Planner                                                   string            `json:",omitempty"`
	QAAgent, QACapture, QAArchive                             string            `json:",omitempty"`
	MigrationSandbox                                          *MigrationSandbox `json:",omitempty"`
	MigrationChecks                                           map[string]string `json:",omitempty"`
	RehearsalChecks                                           map[string]string `json:",omitempty"`
	Registry                                                  string            `json:",omitempty"`
	RequiredProofs                                            []string          `json:",omitempty"`
	RepairLive                                                bool              `json:",omitempty"`
	BuilderAccounts                                           []string          `json:",omitempty"`
	ReviewAccounts                                            []string          `json:",omitempty"`
	Remote                                                    string            `json:",omitempty"`
	ScenarioProducer                                          string            `json:",omitempty"`
	Preflight, PostMerge                                      string            `json:",omitempty"`
	Repo, Builder, TestRunner, Review, Validate, Deploy, Live string
	Seconds                                                   int

	// Interactive candidate validation. Both settings bind into the project policy.
	InteractiveQA    string   `json:",omitempty"`
	InteractivePaths []string `json:",omitempty"`
	// Limits for one interactive run. Zero keeps 8 steps and 10 minutes. See InteractiveLimits.
	InteractiveSteps   int `json:",omitempty"`
	InteractiveMinutes int `json:",omitempty"`

	// Suites each operator-declared journey requires from the Test Runner.
	// Part of the project policy. See docs/premerge.md.
	TestFlows map[string]TestFlow `json:",omitempty"`

	// Deterministic suites the Validator may take from a trusted Test Runner
	// result on the same candidate instead of running them again. An explicit
	// opt-in and part of the project policy. See docs/premerge.md.
	ReuseSuites []string `json:",omitempty"`

	// Repository guidance for model-backed roles, read from an approved
	// revision. AGENTS.md always comes first. See docs/operations.md.
	Guidance []string `json:",omitempty"`

	// LeadQA asks the Lead to investigate blocked interactive QA holds. It
	// can only record a diagnosis or commission ordinary work that passes
	// every gate, so it is not part of the policy key and can be enabled
	// while items are held. See docs/qa.md.
	LeadQA string `json:",omitempty"`

	// TestRunnerNested is the operator-provisioned nested-worker test host:
	// the project's gate command wrapped in scripts/mw-gate-nested on an
	// operator-owned offline host. When the gate reports that the trusted
	// base policy names a suite or check in its actually resolved selection
	// (exit 79), the whole gate is routed there on the exact candidate;
	// every other gate keeps the default TestRunner and its default
	// isolation. Like LeadQA it is not part of the policy key, so it can be
	// provisioned on fresh and upgraded projects without pausing dispatch
	// (the mw loop loads the project once, so restarting the mw processes
	// applies it). Only operator configuration selects the host; candidate
	// content can request routing only through the trusted base it landed on,
	// never grant the capability itself or reach the host environment.
	// See docs/premerge.md.
	TestRunnerNested string `json:",omitempty"`

	// LeadDir holds the private Lead conversation. mw sets it from the
	// environment. It is never read from the project file and is not policy.
	LeadDir string `json:"-"`

	// Doctor is the operator-configured Factory Doctor executable. It is
	// supervision like LeadQA, outside the policy key. DoctorDir and Workers
	// come from the environment and process flags, never the project file.
	Doctor    string `json:",omitempty"`
	DoctorDir string `json:"-"`
	Workers   int    `json:"-"`
}

func Load(path string) (Project, string, error) {
	var p Project
	b, err := os.ReadFile(path)
	if err != nil {
		return p, "", err
	}
	// Existing pilot configurations and ledger keys use the original name.
	var config struct {
		*Project
		Legacy string `json:"Verifier"`
	}
	config.Project = &p
	if err = json.Unmarshal(b, &config); err != nil {
		return p, "", err
	}
	if p.TestRunner == "" {
		p.TestRunner = config.Legacy
	}
	if !filepath.IsAbs(p.Repo) || p.Seconds < 1 || p.Seconds > 3600 {
		return p, "", errors.New("expected absolute bare Repo and Seconds between 1 and 3600")
	}
	if p.Remote != "" && !gitops.IsGitHub(p.Remote) && (!filepath.IsAbs(p.Remote) || filepath.Clean(p.Remote) != p.Remote || p.Remote == filepath.Clean(p.Repo)) {
		return p, "", errors.New("Remote must be a distinct absolute bare repository path or GitHub SSH repository")
	}
	if p.ScenarioProducer != "" && (!filepath.IsAbs(p.ScenarioProducer) || filepath.Clean(p.ScenarioProducer) != p.ScenarioProducer) {
		return p, "", errors.New("ScenarioProducer must be an absolute path to an operator-controlled executable")
	}
	if p.QAArchive != "" && !filepath.IsAbs(p.QAArchive) {
		return p, "", errors.New("QAArchive must be absolute")
	}
	if p.QAAgent != "" || p.QACapture != "" {
		if p.QAArchive == "" {
			return p, "", errors.New("QA requires QAArchive")
		}
		if !filepath.IsAbs(p.QAAgent) || !filepath.IsAbs(p.QACapture) {
			return p, "", errors.New("QAAgent and QACapture must both be absolute executable paths")
		}
	}
	if p.InteractiveQA != "" || len(p.InteractivePaths) > 0 {
		if !filepath.IsAbs(p.InteractiveQA) || filepath.Clean(p.InteractiveQA) != p.InteractiveQA || p.QAArchive == "" {
			return p, "", errors.New("InteractiveQA must be an absolute path to an operator-controlled executable and requires QAArchive")
		}
		if rel, err := filepath.Rel(filepath.Clean(p.Repo), p.InteractiveQA); err == nil && filepath.IsLocal(rel) {
			return p, "", errors.New("InteractiveQA must be outside the candidate repository")
		}
		for _, prefix := range p.InteractivePaths {
			clean := strings.TrimSuffix(prefix, "/")
			if clean == "." || !filepath.IsLocal(clean) || filepath.ToSlash(filepath.Clean(clean)) != clean {
				return p, "", errors.New("InteractivePaths must be relative repository files or directory prefixes")
			}
		}
	}
	if err = validFlows(p.TestFlows); err != nil {
		return p, "", err
	}
	if err = validReuse(p.ReuseSuites, p.TestFlows); err != nil {
		return p, "", err
	}
	if p.InteractiveSteps < 0 || p.InteractiveSteps > MaxInteractiveSteps || p.InteractiveMinutes < 0 || p.InteractiveMinutes > MaxInteractiveMinutes {
		return p, "", fmt.Errorf("InteractiveSteps must be 1 to %d and InteractiveMinutes 1 to %d", MaxInteractiveSteps, MaxInteractiveMinutes)
	}
	if (p.InteractiveSteps > 0 || p.InteractiveMinutes > 0) && p.InteractiveQA == "" {
		return p, "", errors.New("InteractiveSteps and InteractiveMinutes require InteractiveQA")
	}
	for _, g := range p.Guidance {
		if g == "" || !filepath.IsLocal(g) || filepath.ToSlash(filepath.Clean(g)) != g {
			return p, "", errors.New("Guidance must list relative repository files")
		}
	}
	for _, c := range []string{p.Builder, p.TestRunner, p.Review, p.Validate, p.Deploy, p.Live} {
		if strings.TrimSpace(c) == "" {
			return p, "", errors.New("all six commands are required")
		}
	}
	if len(p.ReviewAccounts) > 0 && len(p.BuilderAccounts) == 0 {
		return p, "", errors.New("review accounts require named builders")
	}
	if p.TestRunnerNested != "" {
		wrapper := strings.Fields(p.TestRunnerNested)
		if len(wrapper) == 0 || !filepath.IsAbs(wrapper[0]) || filepath.Clean(wrapper[0]) != wrapper[0] {
			return p, "", errors.New("TestRunnerNested must start with a canonical absolute path to the operator's mw-gate-nested wrapper")
		}
		if rel, err := filepath.Rel(filepath.Clean(p.Repo), wrapper[0]); err == nil && filepath.IsLocal(rel) {
			return p, "", errors.New("TestRunnerNested must be an operator-controlled path outside the candidate repository")
		}
	}
	if p.Registry != "" && (!filepath.IsAbs(p.Registry) || len(p.BuilderAccounts) == 0 || len(p.ReviewAccounts) == 0) {
		return p, "", errors.New("registry requires an absolute path and both account pools")
	}
	if len(p.RequiredProofs) > 0 && p.ScenarioProducer == "" {
		return p, "", errors.New("required proofs need an independent ScenarioProducer")
	}
	if p.MigrationSandbox != nil && len(p.sourceChecks()) == 0 {
		return p, "", errors.New("MigrationSandbox requires migration or rehearsal checks")
	}
	if err = p.MigrationSandbox.validate(); err != nil {
		return p, "", err
	}
	if len(p.MigrationChecks) > 0 {
		if len(p.RehearsalChecks) > 0 || p.ScenarioProducer == "" || p.Registry == "" {
			return p, "", errors.New("migration requires a production project with a protected producer and registry")
		}
		if _, err := os.Stat(filepath.Join(p.Repo, "mw-rehearsal")); !os.IsNotExist(err) {
			return p, "", errors.New("migration requires a non-rehearsal repository")
		}
	}
	if len(p.RehearsalChecks) > 0 {
		if p.Remote != "" || p.ScenarioProducer == "" || p.Registry == "" {
			return p, "", errors.New("rehearsal requires a local mirror, protected producer and registry")
		}
		if err := checkMirror(p.Repo); err != nil {
			return p, "", err
		}
	}
	for name, cmd := range p.sourceChecks() {
		if !ledger.ValidProofName(name) || strings.TrimSpace(cmd) == "" {
			return p, "", errors.New("empty source check")
		}
	}
	for _, name := range p.RequiredProofs {
		if !ledger.ValidProofName(name) {
			return p, "", errors.New("invalid required proof")
		}
	}
	for _, pool := range [][]string{p.BuilderAccounts, p.ReviewAccounts} {
		seen := map[string]bool{}
		for _, alias := range pool {
			if !accountAlias.MatchString(alias) || seen[alias] {
				return p, "", errors.New("each account list must contain distinct aliases")
			}
			seen[alias] = true
		}
	}
	for _, path := range []string{p.Machines, p.AccountProbe, p.Rollback, p.LeadFollowUp} {
		if path != "" && !filepath.IsAbs(path) {
			return p, "", errors.New("machine and adapter paths must be absolute")
		}
	}
	if p.Planner != "" && (!filepath.IsAbs(p.Planner) || filepath.Clean(p.Planner) != p.Planner) {
		return p, "", errors.New("Planner must be an absolute path to an operator-controlled executable")
	}
	if p.LeadFollowUp != "" && filepath.Clean(p.LeadFollowUp) != p.LeadFollowUp {
		return p, "", errors.New("LeadFollowUp must be an absolute path to an operator-controlled executable")
	}
	if p.LeadQA != "" && (!filepath.IsAbs(p.LeadQA) || filepath.Clean(p.LeadQA) != p.LeadQA) {
		return p, "", errors.New("LeadQA must be an absolute path to an operator-controlled executable")
	}
	if p.Doctor != "" && (!filepath.IsAbs(p.Doctor) || filepath.Clean(p.Doctor) != p.Doctor) {
		return p, "", errors.New("Doctor must be an absolute path to an operator-controlled executable")
	}
	if p.AccountProbe != "" && p.Registry == "" {
		return p, "", errors.New("AccountProbe requires Registry")
	}
	if p.PostMerge != "" && (!p.RepairLive || p.LaneLimit() < 2) {
		return p, "", errors.New("PostMerge requires RepairLive and at least two TestLanes")
	}
	for _, check := range []string{p.Preflight, p.PostMerge} {
		if check != "" && strings.TrimSpace(check) == "" {
			return p, "", errors.New("empty pipeline check")
		}
	}
	if p.Rollback != "" && !p.RepairLive {
		return p, "", errors.New("Rollback requires RepairLive")
	}
	switch p.ReleaseStrategy {
	case "", "individual", "adaptive":
	default:
		return p, "", errors.New("ReleaseStrategy must be individual or adaptive")
	}
	if p.MaxBatchSize < 0 || p.MaxBatchSize > 16 || (p.MaxBatchSize > 0 && p.ReleaseStrategy != "adaptive") {
		return p, "", errors.New("MaxBatchSize must be between 1 and 16 with ReleaseStrategy adaptive")
	}
	if p.TestLanes < 0 || p.TestLanes > 16 {
		return p, "", errors.New("TestLanes must be between 1 and 16")
	}
	seen := map[string]string{}
	for group, prefixes := range p.BatchGroups {
		if group == "" || len(prefixes) == 0 {
			return p, "", errors.New("BatchGroups needs a name and at least one path prefix per group")
		}
		for _, prefix := range prefixes {
			clean := filepath.ToSlash(filepath.Clean(prefix))
			if strings.HasSuffix(prefix, "/") || clean != prefix || clean == "." || !filepath.IsLocal(clean) {
				return p, "", errors.New("BatchGroups prefixes must be repository-local slash paths without a trailing slash")
			}
			if other := seen[clean]; other != "" || overlaps(clean, seen) {
				return p, "", fmt.Errorf("BatchGroups prefixes must not overlap: %q conflicts with another group", clean)
			}
			seen[clean] = group
		}
	}
	if len(p.BatchGroups) > 0 && p.ReleaseStrategy != "adaptive" {
		return p, "", errors.New("BatchGroups requires ReleaseStrategy adaptive")
	}
	return p, p.policyKey(), nil
}

// overlaps reports whether a path prefix sits inside or contains another
// prefix a group already claims, so no path ever matches two groups.
func overlaps(prefix string, claimed map[string]string) bool {
	for other := range claimed {
		if strings.HasPrefix(prefix, other+"/") || strings.HasPrefix(other, prefix+"/") {
			return true
		}
	}
	return false
}

// policyKey is the ledger identity of a loaded project. Reviewer extension
// compares it after removing only the appended Code Reviewers.
func (p Project) policyKey() string {
	// Individual is the original behavior and keeps the original policy key.
	strategy := p.ReleaseStrategy
	if strategy == "individual" {
		strategy = ""
	}
	policy, _ := json.Marshal(struct {
		Machines, AccountProbe, Rollback, LeadFollowUp, Planner string            `json:",omitempty"`
		MigrationSandbox                                        *MigrationSandbox `json:",omitempty"`
		MigrationChecks                                         map[string]string `json:",omitempty"`
		RehearsalChecks                                         map[string]string `json:",omitempty"`
		Registry                                                string            `json:",omitempty"`
		RequiredProofs                                          []string          `json:",omitempty"`
		RepairLive                                              bool              `json:",omitempty"`
		Preflight, PostMerge                                    string            `json:",omitempty"`
		Repo, Builder, Verifier, Review, Validate, Deploy, Live string
		Seconds                                                 int
		Remote                                                  string              `json:",omitempty"`
		ScenarioProducer                                        string              `json:",omitempty"`
		BuilderAccounts                                         []string            `json:",omitempty"`
		ReviewAccounts                                          []string            `json:",omitempty"`
		QAAgent, QACapture, QAArchive                           string              `json:",omitempty"`
		ReleaseStrategy                                         string              `json:",omitempty"`
		MaxBatchSize                                            int                 `json:",omitempty"`
		TestLanes                                               int                 `json:",omitempty"`
		BatchGroups                                             map[string][]string `json:",omitempty"`

		// The run limits InteractiveSteps and InteractiveMinutes stay out of the
		// key like LeadQA: they never change a check, only its budget, so the
		// documented retry can raise them while an item is held at a limit.
		InteractiveQA    string              `json:",omitempty"`
		InteractivePaths []string            `json:",omitempty"`
		TestFlows        map[string]TestFlow `json:",omitempty"`
		ReuseSuites      []string            `json:",omitempty"`
		Guidance         []string            `json:",omitempty"`
	}{p.Machines, p.AccountProbe, p.Rollback, p.LeadFollowUp, p.Planner, p.MigrationSandbox, p.MigrationChecks, p.RehearsalChecks, p.Registry, p.RequiredProofs, p.RepairLive, p.Preflight, p.PostMerge, p.Repo, p.Builder, p.TestRunner, p.Review, p.Validate, p.Deploy, p.Live, p.Seconds, p.Remote, p.ScenarioProducer, p.BuilderAccounts, p.ReviewAccounts, p.QAAgent, p.QACapture, p.QAArchive, strategy, p.MaxBatchSize, p.TestLanes, p.BatchGroups, p.InteractiveQA, p.InteractivePaths, p.TestFlows, p.ReuseSuites, p.Guidance})
	return fmt.Sprintf("%x", sha256.Sum256(policy))
}

func (p Project) sourceChecks() map[string]string {
	if len(p.MigrationChecks) > 0 {
		return p.MigrationChecks
	}
	return p.RehearsalChecks
}

// BatchLimit is the effective number of items one Test Runner job may share.
func (p Project) BatchLimit() int { return p.batchLimit() }

// Lease is how long an assignment stays claimed: the command limit plus 30
// seconds, and one more limit when a failed live check may roll back.
func (p Project) Lease() time.Duration {
	limit := time.Duration(p.Seconds) * time.Second
	ttl := limit + 30*time.Second
	if p.Rollback != "" {
		ttl += limit
	}
	return ttl
}

// Base refreshes the integration repository before selecting a new snapshot.
func (p Project) Base(ctx context.Context) (string, error) {
	if p.Remote != "" {
		return gitops.SyncMain(ctx, p.Repo, p.Remote)
	}
	return gitops.Base(ctx, p.Repo)
}

// PlannerPath resolves the effective planner: the project setting wins and
// MW_PLANNER stays compatible with existing installations. mw goal, flow
// audits and the dashboard settings view must agree on this answer, so an
// environment value that is not a canonical absolute path is rejected here
// exactly the way Load rejects the project setting.
func (p Project) PlannerPath(env string) string {
	if p.Planner != "" {
		return p.Planner
	}
	if filepath.IsAbs(env) && filepath.Clean(env) == env {
		return env
	}
	return ""
}

// Serialize claims and publication. Independent build and test work uses
// private checkouts and can run concurrently after acquiring an assignment.
func (p Project) Step(ctx context.Context, s *ledger.Store, id int64) (ledger.Result, error) {
	return p.step(ctx, s, id, false)
}
func (p Project) Automatic(ctx context.Context, s *ledger.Store, id int64) (ledger.Result, error) {
	return p.step(ctx, s, id, true)
}

// A lease can expire while its old runner still owns files. Lock before
// claiming and hold through cleanup. Keep this empty inode outside the
// removable checkpoint so every contender always locks the same file.
func (p Project) lockWork(id int64) (*os.File, error) {
	path := p.recovery(id) + ".lock"
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	return fileLock(path, syscall.LOCK_NB)
}

func fileLock(path string, flags int) (*os.File, error) {
	f, err := os.OpenFile(path, os.O_CREATE|os.O_RDONLY|syscall.O_NOFOLLOW, 0600)
	if err != nil {
		return nil, err
	}
	if err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|flags); err != nil {
		f.Close()
		return nil, err
	}
	return f, nil
}

func (p Project) step(ctx context.Context, s *ledger.Store, id int64, automatic bool) (ledger.Result, error) {
	f, err := os.Open(p.Repo)
	if err != nil {
		return ledger.Result{}, err
	}
	defer f.Close()
	work, err := p.lockWork(id)
	if err != nil {
		return ledger.Result{}, err
	}
	defer work.Close()
	limit := time.Duration(p.Seconds) * time.Second
	ttl := p.Lease()
	var a ledger.Assignment
	var slot *reservation
	if p.Machines != "" || len(p.BuilderAccounts)+len(p.ReviewAccounts) > 0 {
		w, e := s.Preview(ctx, id)
		if e != nil {
			return ledger.Result{}, e
		}
		if p.Machines != "" {
			host, e := os.Hostname()
			if e != nil {
				return ledger.Result{}, e
			}
			machine, e := p.machine(host, w.Stage)
			if e != nil {
				return ledger.Result{}, e
			}
			defer machine.Close()
			w.Machine = host
		}
		if p.AccountProbe != "" {
			if e = p.refresh(ctx); e != nil {
				fmt.Fprintln(os.Stderr, "Account refresh failed, using unexpired observations only")
			}
		}
		w.Account, slot, w.Waiting, e = p.reserve(w)
		if e != nil {
			return ledger.Result{}, e
		}
		// Record what this reservation selects, never an earlier assignment's labels.
		w.Harness, w.Model = "", ""
		if slot != nil {
			defer slot.Close()
			w.Harness, w.Model = slot.snapshot.Setup(stageRole(w.Stage))
		}
		a, err = s.ClaimReserved(ctx, w, ttl, automatic)
	} else if automatic {
		a, err = s.ClaimAutomatic(ctx, id, ttl)
	} else {
		a, err = s.Claim(ctx, id, ttl)
	}
	if err != nil {
		return ledger.Result{}, err
	}
	// The ledger serializes publication claims. Keep the local fence too,
	// in case an expired process still owns the deployment target.
	switch a.Stage {
	case "approved":
		mergeLock, e := fileLock(p.Repo+".mw-merge.lock", syscall.LOCK_NB)
		if e != nil {
			err = e
		} else {
			defer mergeLock.Close()
		}
	case "merged", "released":
		err = syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB)
	}
	if err == nil && automatic && a.Stage == "verifying" && p.batchLimit() > 1 {
		// A combined candidate occupies one lane, even when it follows another batch.
		// Without configured groups the original behavior stands: any eligible
		// item with the same Builder history joins. With groups, membership
		// additionally requires the same test environment classification, read
		// from Git outside every coordination transaction. If the lead's own
		// classification cannot be read, this item runs individually rather
		// than joining under unknown conditions.
		// Repeated split groups shrink the shared size down to individual runs and
		// clean deliveries grow it back to the configured maximum, independent of
		// test lanes and environment groups. When the ledger cannot answer, run alone.
		size := 1
		if adapted, _, e := s.BatchLimit(ctx, p.batchLimit()); e == nil {
			size = adapted
		}
		var (
			keys       map[int64]ledger.BatchKey
			configured bool
			keyErr     error
			members    []ledger.Assignment
			joinErr    error
		)
		if size > 1 {
			keys, configured, keyErr = p.batchKeys(ctx, s, a, size)
		}
		if size > 1 && keyErr == nil {
			if !configured {
				members, joinErr = s.JoinBatch(ctx, a, ttl, size, p.batchLimit())
			} else {
				members, joinErr = s.JoinBatchCompatible(ctx, a, ttl, size, keys, p.batchLimit())
			}
		}
		if joinErr == nil && len(members) > 0 {
			a.Group = members[0].Group
			return p.verifyGroup(ctx, s, limit, append([]ledger.Assignment{a}, members...))
		}
		err = joinErr
	}
	job, cancel := context.WithTimeout(ctx, limit)
	defer cancel()
	// A sibling's verdict can revoke a parallel review's lease, and a
	// competing merge can conclusively obsolete a running review or candidate
	// validation. Stop the obsolete process instead of waiting for Finish to
	// reject its result. The watcher ends before Finish, so it never reacts
	// to our own verdict.
	var obsolete atomic.Bool
	stopWatch := monitorAssignment(job, s, p, a, cancel, &obsolete)
	defer stopWatch()
	start := time.Now()
	r := ledger.Result{Outcome: "retry", Base: a.Base, Head: a.Head, Candidate: a.Candidate}
	if a.Stage == "validation" || a.Stage == "released" {
		r.Environment = scenarioEnvironment(a)
	}
	if err == nil {
		err = p.executeAssigned(job, &a, &r, slot, s)
	}
	if err != nil {
		r.Detail += "\n" + err.Error()
		if a.Stage == "released" && r.Outcome == "failed" && p.Rollback != "" {
			recovery, stop := context.WithTimeout(ctx, limit)
			defer stop()
			if e := p.rollback(recovery, a); e != nil {
				r.Detail += "\nRollback failed: " + e.Error()
			} else {
				r.Detail += "\nRolled back to " + a.LastLive
				r.RolledBack = true
			}
		}
	} else if a.Stage == "merged" && p.PostMerge != "" && a.CheckedRevision != a.Candidate {
		r.Outcome = "checked"
	} else {
		r.Outcome = "passed"
	}
	stopWatch()
	// The watcher stopped a conclusively obsolete stage before any verdict
	// was recorded. Requeue once for verification on the new base through the
	// normal transactional Finish path: base movement is never a defect, so
	// no strike is counted. A cancellation that lands inside candidate QA must
	// not record a human attention hold either, so an attention outcome from
	// the stopped attempt converts the same way, keeping any interactive QA
	// media already archived so the history still references those files. A
	// verdict that won the race stands and the publication compare-and-swap
	// fences it instead.
	if obsolete.Load() && (a.Stage == "review" || a.Stage == "validation") && (r.Outcome == "retry" || r.Outcome == "attention") {
		r.Outcome, r.Attention = "base-moved", ""
		r.Detail += "\nMain moved past the tested base while the " + a.Stage + " ran. Requeued for verification on the new base."
	}
	host, _ := os.Hostname()
	r.Detail = fmt.Sprintf("%s · %s · %s · base %s · submission %s · candidate %s\n%s", a.Owner, host, time.Since(start).Round(time.Millisecond), r.Base, r.Head, r.Candidate, strings.TrimSpace(r.Detail))
	r.Detail = strings.ToValidUTF8(strings.ReplaceAll(r.Detail, "\x00", ""), "�")
	// A canceled context means the assignment was interrupted, not failed:
	// the process group is already stopped and reaped and Builder edits are
	// saved. Normalize to a plain retry and finish through the normal ledger
	// path with bounded cleanup that is independent of the canceled context,
	// so the next worker recovers immediately instead of waiting for lease
	// expiry. A canceled parent must never record a human hold: interactive
	// QA that stops because the client was signaled is a retry, not an
	// attention verdict. Publication stages keep the safe expiry and
	// reconciliation path: a killed deployment or uncertain publish records
	// no result from the client.
	finish := ctx
	if ctx.Err() != nil {
		switch a.Stage {
		case "building", "verifying", "review", "validation":
			r.Outcome, r.Attention, r.Interactive = "retry", "", nil
			var cancel context.CancelFunc
			finish, cancel = context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
			defer cancel()
		}
	}
	err = s.Finish(finish, a, r)
	if err == nil && r.Outcome == "waiting" {
		return r, ledger.ErrBusy
	}
	if err == nil && a.Stage == "building" && r.Outcome == "passed" {
		err = os.RemoveAll(p.recovery(a.ID))
	}
	return r, err
}

func (p Project) execute(ctx context.Context, a ledger.Assignment, r *ledger.Result) error {
	return p.executeReserved(ctx, a, r, nil)
}

// gateNestedNeeded is mw-gate's exit code when the trusted base policy names
// a check or actually selected suite in its resolved plan and the gate is
// not already running under the operator's nested-worker profile. The
// Coordinator routes the whole gate to Project.TestRunnerNested, or waits on
// the slot path without charging a Builder retry. See docs/premerge.md.
const gateNestedNeeded = 79

func (p Project) executeReserved(ctx context.Context, a ledger.Assignment, r *ledger.Result, slot *reservation) error {
	return p.executeAssigned(ctx, &a, r, slot, nil)
}
func (p Project) executeAssigned(ctx context.Context, assignment *ledger.Assignment, r *ledger.Result, slot *reservation, s *ledger.Store) (result error) {
	a := *assignment
	var err error
	var script, revision, dir string

	launched := false
	routedNested := false
	defer func() {
		if a.Account != "" && !launched && result != nil && r.Outcome != "base-moved" {
			r.Outcome = "waiting"
		}
	}()
	resumed := false
	switch a.Stage {
	case "building":
		var c checkpoint
		c, resumed, err = p.prepare(ctx, a)
		if err != nil {
			return err
		}
		root := p.recovery(a.ID)
		dir = filepath.Join(root, "tree")
		defer func() {
			if a.Account != "" && !launched && !resumed {
				result = errors.Join(result, os.RemoveAll(root))
				return
			}
			if result != nil {
				if saveErr := c.interrupted(ctx, p.Repo, root); saveErr != nil {
					result = errors.Join(result, fmt.Errorf("saving Builder edits: %w", saveErr))
				}
			}
		}()
		r.Base, a.Reason = c.Base, c.Reason
		revision, script = r.Base, p.Builder
	case "verifying":
		if a.Group != "" && r.Candidate != "" {
			// verifyGroup prepared one combined candidate for every member.
			revision, script = r.Candidate, p.TestRunner
			break
		}
		current, err := p.Base(ctx)
		if err != nil {
			return err
		}
		if a.QueueBase != "" && (a.RehearsalBase != "" || a.ResumedFrom != "" || a.Repairs > 0 || len(a.SourceChecks) > 0) {
			r.Outcome = "base-moved"
			return errors.New("audited work requires current main")
		}
		if a.QueueBase != "" {
			// Ordered speculative integration: verify on the exact expected
			// predecessor commit. An outside push that diverged from the
			// expected chain requeues the rebuilt candidate without blame.
			if current != a.QueueBase {
				landed, e := gitops.Ancestor(ctx, p.Repo, current, a.QueueBase)
				if e != nil {
					return e
				}
				if !landed {
					r.Outcome = "base-moved"
					return fmt.Errorf("main is %s, not an ancestor of the expected predecessor %s. Requeued for verification on the new base", current, a.QueueBase)
				}
			}
			r.Base = a.QueueBase
			r.Candidate, err = gitops.CandidateOn(ctx, p.Repo, r.Base, a.Head)
		} else {
			r.Base = current
			if a.RehearsalBase != "" && a.RehearsalBase != r.Base {
				return errors.New("rehearsal main changed since audit")
			}
			r.Candidate, err = gitops.Candidate(ctx, p.Repo, r.Base, a.Head)
		}
		if errors.Is(err, gitops.ErrStaleBase) {
			// Main moved under the verification. Never a defect: the rebuilt
			// candidate is rechecked on the new base.
			r.Outcome = "base-moved"
		}
		if errors.Is(err, gitops.ErrConflict) {
			if a.QueueBase != "" && a.QueueBase != current {
				// The conflict may exist only against the speculative
				// predecessor. Check the branch against actual main before
				// waiting: a branch that also conflicts with main would defer
				// forever on a busy queue.
				_, mainErr := gitops.Candidate(ctx, p.Repo, current, a.Head)
				if mainErr == nil {
					r.Outcome = "deferred"
					return fmt.Errorf("Waiting for work %d to finish before checking the merge conflict against main", a.QueueAfter)
				}
				if errors.Is(mainErr, gitops.ErrStaleBase) {
					// Main moved while we checked. Requeue on the new base
					// without blame.
					r.Outcome = "base-moved"
					return mainErr
				}
				if !errors.Is(mainErr, gitops.ErrConflict) {
					// Transient Git failure: keep the infrastructure retry and
					// never charge a defect.
					return mainErr
				}
				// The branch conflicts with main too. Return it before testing.
			}
			r.Outcome = "conflict"
		}
		if err != nil {
			return err
		}
		if s != nil && s.Lanes() > 1 && a.Group == "" {
			if err = s.PrepareCandidates(ctx, []ledger.Assignment{a}, r.Base, r.Candidate); err != nil {
				return err
			}
			assignment.Base, assignment.Candidate = r.Base, r.Candidate
			select {
			case s.Prepared <- struct{}{}:
			default:
			}
		}
		revision, script = r.Candidate, p.TestRunner
	case "review", "validation":
		// Review and candidate validation are expensive and read an approved
		// revision. Skip both once trusted main already moved past the tested
		// base: the ledger requeues for verification on the new base in one
		// transaction, and base movement is never a defect. An unreadable main
		// never skips; the publication compare-and-swap still fences the stale
		// candidate at merge time.
		// A tested base is always recorded before these stages. Without one,
		// direct callers keep the legacy behavior; publication still fences.
		if a.Base != "" {
			if a.QueueBase != "" {
				// The speculative approval stays proven while main is still an
				// ancestor of the expected predecessor commit. When the
				// predecessor lands, main equals it and the approval is retained.
				if current, e := p.Base(ctx); e == nil {
					landed, e := gitops.Ancestor(ctx, p.Repo, current, a.QueueBase)
					if e == nil && !landed {
						r.Outcome = "base-moved"
						return fmt.Errorf("main is %s, not an ancestor of the expected predecessor %s. Requeued for verification on the new base", current, a.QueueBase)
					}
				}
			} else if current, e := p.Base(ctx); e == nil && current != a.Base {
				r.Outcome = "base-moved"
				return fmt.Errorf("main moved to %s past tested base %s. Requeued for verification on the new base", current, a.Base)
			}
		}
		if a.Stage == "review" {
			revision, script = a.Candidate, p.Review
		} else {
			revision, script = a.Candidate, p.Validate
		}
	case "approved":
		if len(p.RehearsalChecks) > 0 {
			if err := checkMirror(p.Repo); err != nil {
				return err
			}
		}
		if p.Remote != "" {
			err = gitops.PublishRemote(ctx, p.Repo, p.Remote, a.Base, a.Candidate)
		} else {
			err = gitops.Publish(ctx, p.Repo, a.Base, a.Candidate)
		}
		if errors.Is(err, gitops.ErrStaleBase) {
			r.Outcome = "base-moved"
		}
		return err
	case "merged":
		if a.Candidate == "" || (s != nil && s.PostMerge != (p.PostMerge != "")) {
			return errors.New("missing revision or inconsistent post-merge policy")
		}
		if p.PostMerge != "" && a.CheckedRevision != a.Candidate {
			return p.snapshotCheck(ctx, a, r, "post-merge", p.PostMerge, a.Candidate)
		}
		revision, script = a.Candidate, p.Deploy
	case "released":
		revision, script = a.Candidate, p.Live
	default:
		return errors.New("unknown assignment")
	}
	home, err := os.MkdirTemp("", "mw-job-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(home)
	if dir == "" {
		dir = filepath.Join(home, "tree")
		if err = gitops.Checkout(ctx, p.Repo, revision, dir); err != nil {
			return err
		}
	}
	// Supply a prior submission for explicit repair, without applying stale edits.
	if a.Stage == "building" && a.Head != "" {
		if err = gitops.Checkout(ctx, p.Repo, a.Head, filepath.Join(home, "previous")); err != nil {
			return err
		}
	}
	if a.Stage == "merged" {
		for _, member := range append([]ledger.Work{a.Work}, a.Members...) {
			if old := member.IncludedRevision; old != "" {
				included, e := gitops.Ancestor(ctx, p.Repo, old, revision)
				if e != nil || !included {
					return fmt.Errorf("repair %s does not prove inclusion of merged revision %s", revision, old)
				}
			}
		}
		if err = p.reserveRollout(ctx, revision); err != nil {
			return err
		}
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-ec", script)
	cmd.Dir = dir
	// A Builder returning to rework reads a deterministic summary of the latest
	// failure before the bounded diagnostics. The ledger keeps the raw reason.
	reason := headTail(a.Reason, reasonLimit)
	if a.Stage == "building" {
		reason = builderReason(a.Reason)
		// A Lead repair plan reaches the next Builder ahead of the original
		// failure, never in place of it, within the same byte budget.
		if a.LeadPlan != nil {
			reason = leadPlanReason(a.LeadPlan, reason)
		}
	}
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + home, "MW_TITLE=" + a.Title, "MW_CRITERIA=" + a.Criteria, "MW_BASE=" + r.Base, "MW_REVISION=" + revision, "MW_REASON=" + reason, fmt.Sprintf("MW_ID=%d", a.ID)}
	// Wrappers that read the whole plan find it in MW_LEAD_PLAN.
	if a.Stage == "building" && a.LeadPlan != nil {
		plan := filepath.Join(home, "lead-plan.json")
		data, err := json.Marshal(a.LeadPlan)
		if err == nil {
			err = os.WriteFile(plan, data, 0600)
		}
		if err != nil {
			return err
		}
		cmd.Env = append(cmd.Env, "MW_LEAD_PLAN="+plan)
		r.Detail += fmt.Sprintf("\nLead plan from decision %d", a.LeadPlan.Epoch)
	}
	// The per-host Test Runner slot count is operator configuration set in
	// this process environment. Forward it so the mw-test and
	// mw-gate-isolated adapters enforce the capacity Settings reports.
	// Candidates cannot set it; empty keeps the adapters' default of two.
	if slots := os.Getenv("MW_TEST_SLOTS"); slots != "" {
		cmd.Env = append(cmd.Env, "MW_TEST_SLOTS="+slots)
	}
	if a.Stage == "review" {
		report := filepath.Join(home, "test-report")
		if err = os.WriteFile(report, []byte(a.TestReport), 0600); err != nil {
			return err
		}
		cmd.Env = append(cmd.Env, "MW_TEST_REPORT="+report)
		if a.PreviousReview != "" {
			previous := filepath.Join(home, "previous-review")
			if err = os.WriteFile(previous, []byte(a.PreviousReview), 0600); err != nil {
				return err
			}
			cmd.Env = append(cmd.Env, "MW_PREVIOUS_REVIEW="+previous)
		}
	}
	// Model-backed roles read guidance from an approved base, never the candidate.
	if a.Stage == "building" || a.Stage == "review" || a.Stage == "validation" {
		guide, summary, err := p.GuidanceContext(ctx, r.Base, home)
		if err != nil {
			return err
		}
		cmd.Env = append(cmd.Env, guide...)
		if summary != "" {
			r.Detail += "\n" + summary
		}
	}
	evidencePath := filepath.Join(home, "evidence.json")
	needsEvidence := len(a.Proofs) > 0 && (a.Stage == "validation" || a.Stage == "released")
	var proofEnv []string
	if len(a.Proofs) > 0 {
		names, _ := json.Marshal(a.Proofs)
		proofEnv = []string{"MW_PROOFS=" + string(names)}
		cmd.Env = append(cmd.Env, proofEnv...)
	}
	if needsEvidence && p.ScenarioProducer == "" {
		cmd.Env = append(cmd.Env, "MW_EVIDENCE="+evidencePath, "MW_ENVIRONMENT="+scenarioEnvironment(a))
	}
	observation := filepath.Join(home, "observed-revision")
	if a.Stage == "merged" || a.Stage == "released" {
		cmd.Env = append(cmd.Env, "MW_OBSERVED_REVISION="+observation, "MW_LEDGER_LIVE="+a.LastLive)
	}
	if resumed {
		cmd.Env = append(cmd.Env, "MW_RESUMED=1")
	}
	if a.Head != "" && (a.Stage == "review" || a.Stage == "validation") {
		cmd.Env = append(cmd.Env, "MW_SUBMISSION="+a.Head)
	}
	if a.Group != "" && a.Stage == "verifying" {
		cmd.Env = append(cmd.Env, "MW_GROUP="+a.Group)
	}
	if a.Account != "" {
		cmd.Env = append(cmd.Env, "MW_ACCOUNT="+a.Account)

	}
	// The launcher must honor the harness and model recorded for this assignment.
	if a.Harness != "" {
		cmd.Env = append(cmd.Env, "MW_HARNESS="+a.Harness)
	}
	if a.Model != "" {
		cmd.Env = append(cmd.Env, "MW_MODEL="+a.Model)
	}
	var out logBuffer
	cmd.Stdout = &out
	cmd.Stderr = &out
	if a.Stage == "verifying" && (len(p.RehearsalChecks) > 0 || a.RehearsalBase != "" || a.ResumedFrom != "") {
		checks := p.sourceChecks()
		names := slices.Sorted(maps.Keys(checks))
		if a.ResumedFrom != "" {
			if len(p.MigrationChecks) == 0 || len(a.SourceChecks) == 0 {
				return errors.New("missing migration checks")
			}
			names = slices.Clone(a.SourceChecks)
		}
		mount, err := p.MigrationSandbox.mount(home)
		if err != nil {
			return err
		}
		for i, name := range append(names, "Test Runner") {
			command := checks[name]
			if i == len(names) {
				command = p.TestRunner
			} else if strings.TrimSpace(command) == "" {
				return errors.New("missing configured source check: " + name)
			}

			// A separate mount and network namespace for each source check.
			// No host fallback. Exit 42 identifies a check failure inside the sandbox.
			args := []string{"--unshare-all", "--unshare-user", "--disable-userns", "--die-with-parent", "--new-session",
				"--ro-bind", "/usr/bin", "/usr/bin", "--symlink", "usr/bin", "/bin", "--ro-bind", "/usr/lib", "/usr/lib", "--ro-bind", "/usr/share", "/usr/share",
				"--ro-bind", "/lib", "/lib", "--ro-bind-try", "/lib64", "/lib64", "--proc", "/proc", "--dev", "/dev"}
			args = append(args, mount...)
			var scratch string
			if sandbox := p.MigrationSandbox; sandbox != nil && sandbox.ScratchRoot != "" {
				scratch, err = os.MkdirTemp(sandbox.ScratchRoot, "mw-check-")
				if err != nil {
					return err
				}
				args = append(args, "--bind", scratch, "/scratch")
			}
			args = append(args,
				"--ro-bind", dir, "/work", "--remount-ro", "/", "--chdir", "/work", "--", "/bin/sh", "-c", `/bin/sh -ec "$1" || { code=$?; [ "$code" = 1 ] && exit 42; [ "$code" = 79 ] && exit 79; exit 75; }`, "check", command)
			check := exec.CommandContext(ctx, "/usr/bin/bwrap", args...)
			check.Env = []string{"PATH=/usr/bin:/bin", "HOME=/tmp/home", "MW_REVISION=" + revision, "MW_BASE=" + r.Base}
			check.Env = append(check.Env, proofEnv...)
			check.Stdout, check.Stderr = &out, &out
			r.Detail += "\nRequired check " + name
			err = job.Run(check)
			if scratch != "" {
				if cleanupErr := os.RemoveAll(scratch); cleanupErr != nil {
					return cleanupErr
				}
			}
			if err != nil {
				var ex *exec.ExitError
				if ctx.Err() == nil && errors.As(err, &ex) && ex.ExitCode() == 42 {
					r.Outcome = "failed"
				}
				// The Test Runner entry asks for the nested-worker host with
				// exit 79 exactly like the plain verifying path: route whole to
				// the provisioned capable host, or hold on the slot path
				// without charging a retry. Never a defect and never a retry.
				if ctx.Err() == nil && errors.As(err, &ex) && ex.ExitCode() == gateNestedNeeded && i == len(names) && a.Stage == "verifying" {
					if p.TestRunnerNested != "" {
						r.Detail += "\nThe trusted base policy names a suite or check in the resolved selection; the whole gate runs on the nested-worker test host.\n"
						nested := exec.CommandContext(ctx, "/bin/sh", "-ec", p.TestRunnerNested)
						nested.Dir, nested.Env = dir, check.Env
						nested.Stdout, nested.Stderr = &out, &out
						err = job.Run(nested)
						// The capable host runs the gate outside the sandbox
						// mapping, so its own exits need the verdict mapping here:
						// a real assertion failure (exit 1) still fails the check
						// exactly as it would anywhere else, and a slot request
						// (exit 76) still holds. A routed host asking again (79)
						// stays an infrastructure fault, never a wait or verdict.
						var nex *exec.ExitError
						if ctx.Err() == nil && errors.As(err, &nex) {
							switch nex.ExitCode() {
							case 1:
								r.Outcome = "failed"
							case 76:
								r.Outcome = "slot"
							}
						}
					} else {
						r.Outcome = "slot"
						r.Detail += "\nWaiting for a nested-worker test host: no capable host is provisioned for suites the trusted base policy names in the resolved selection. Set TestRunnerNested to the operator's scripts/mw-gate-nested command and restart the mw loop; candidate content cannot grant this capability.\n"
					}
				}
				r.Detail += out.String()
				return err
			}
		}
		r.Detail += out.String()
		return ctx.Err()
	}
	// Operator-declared journeys need results from every suite they name.
	var flows *flowPlan
	if a.Stage == "verifying" {
		if flows, err = p.planFlows(ctx, r.Base, revision, home); err != nil {
			return err
		}
		cmd.Env = append(cmd.Env, flows.env()...)
		if slots := os.Getenv("MW_TEST_SLOTS"); slots != "" {
			cmd.Env = append(cmd.Env, "MW_TEST_SLOTS="+slots)
		}
	}
	// A configured deterministic suite may take its trusted Test Runner result.
	var reuse *reusePlan
	if a.Stage == "validation" && len(p.ReuseSuites) > 0 {
		reuse = p.planReuse(ctx, a, r, home)
		cmd.Env = append(cmd.Env, reuse.env()...)
	}
	var elapsed time.Duration
	if err == nil {
		if slot != nil && !p.stillEligible(a.Account, slot.snapshot) {
			r.Outcome = "waiting"
			return errors.New("account eligibility changed before launch")
		}
		if slot != nil && slot.snapshot.MaxCents > 0 {
			ok, e := p.budget(a.Account, slot.snapshot, true)
			if e != nil || !ok {
				r.Outcome = "waiting"
				return errors.New("account budget unavailable")
			}
			cmd.Env = append(cmd.Env, fmt.Sprintf("MW_MAX_CENTS=%d", slot.snapshot.MaxCents))
		}
		// Work may begin once the job is handed over, even if it fails to start
		// cleanly. Charge the attempt and keep the alias recorded as a Builder.
		launched = true
		started := time.Now()
		err = job.Run(cmd)
		// GY-6042: the gate asked for the nested-worker profile with exit 79
		// before running any check. Route the whole gate — same candidate,
		// same environment, no split — to the explicitly provisioned nested
		// host once. Only this operator configuration can answer the request;
		// a routed host asking again is an infrastructure fault, not a wait.
		var nestedRequest *exec.ExitError
		if errors.As(err, &nestedRequest) && nestedRequest.ExitCode() == gateNestedNeeded &&
			a.Stage == "verifying" && p.TestRunnerNested != "" {
			routedNested = true
			r.Detail += "\nThe trusted base policy names a suite or check in the resolved selection; the whole gate runs on the nested-worker test host.\n"
			nested := exec.CommandContext(ctx, "/bin/sh", "-ec", p.TestRunnerNested)
			nested.Dir, nested.Env, nested.Stdout, nested.Stderr = cmd.Dir, cmd.Env, cmd.Stdout, cmd.Stderr
			cmd = nested
			err = job.Run(cmd)
			// The suites actually execute in the nested host's other runner and
			// environment. Record no runner identity for them, so a later
			// validation can never attribute them to this Coordinator's local
			// pinned identity and take a foreign environment as proof.
			if routedNested && flows != nil {
				flows.runner = ""
			}
		}
		elapsed = time.Since(started)
		if cmd.Process != nil && a.Account != "" {
			r.Detail = "Account " + a.Account + "\n" + r.Detail
		}
	}
	r.Detail += out.String()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err != nil {
		var ex *exec.ExitError
		// GY-6042: the gate asked for the nested-worker profile and no capable
		// host is provisioned. The slot outcome holds the work for one minute
		// at a time without consuming a Builder retry or losing the candidate,
		// and the detail names the concrete environment reason and the fix.
		// Candidate content cannot grant the capability; only operator setup
		// answers it, and a restarted mw loop picks the setting up.
		if errors.As(err, &ex) && ex.ExitCode() == gateNestedNeeded && a.Stage == "verifying" && !routedNested {
			r.Outcome = "slot"
			r.Detail += "\nWaiting for a nested-worker test host: no capable host is provisioned for suites the trusted base policy names in the resolved selection. Set TestRunnerNested to the operator's scripts/mw-gate-nested command and restart the mw loop; candidate content cannot grant this capability.\n"
		}
		if errors.As(err, &ex) && ex.ExitCode() == 76 && a.Stage == "verifying" && !a.Slot && a.Retries == 0 {
			r.Outcome = "slot"
		}
		if errors.As(err, &ex) && ex.ExitCode() == 1 && a.Stage != "merged" {
			r.Outcome = "failed"
		}
		return err
	}
	if flows != nil {
		if err = flows.check(r); err != nil {
			return err
		}
	}
	if reuse != nil {
		reuse.record(r)
	}
	// Measure the component time of every runner stage, also before a
	// project opts into ReuseSuites, so a pre-reuse baseline exists.
	if flows != nil && r.Suites != nil {
		r.Suites.Seconds = float64(elapsed.Milliseconds()) / 1000
		r.Detail += fmt.Sprintf("\n%s command %.3fs · candidate %s", r.Suites.Stage, r.Suites.Seconds, r.Suites.Candidate)
	}
	if a.Stage == "validation" && r.Outcome != "waiting" {
		seconds := float64(elapsed.Milliseconds()) / 1000
		if r.Suites != nil {
			r.Suites.Seconds = seconds
		}
		r.Detail += fmt.Sprintf("\nValidator command %.3fs · candidate %s", seconds, a.Candidate)
	}
	if a.Stage == "building" {
		r.Head, err = gitops.Submit(ctx, p.Repo, dir, r.Base)
		if err == nil && r.Head == r.Base {
			r.Outcome = "failed"
			return errors.New("Builder made no commit")
		}
		if err == nil && p.Preflight != "" {
			return p.snapshotCheck(ctx, a, r, "preflight", p.Preflight, r.Head)
		}
		return err
	}
	if a.Stage == "merged" || a.Stage == "released" {
		observed, err := job.ReadRegular(observation, 128)
		if err != nil || strings.TrimSpace(string(observed)) != revision {
			if a.Stage == "released" && err == nil && observedSHA.MatchString(strings.TrimSpace(string(observed))) {
				r.Outcome = "failed"
			}
			return fmt.Errorf("active deployment did not report expected revision %s via MW_OBSERVED_REVISION", revision)
		}
		if a.Stage == "released" {
			r.Observed = revision
		}
		r.Detail += "\nObserved active revision " + revision
	}
	if needsEvidence {
		if p.ScenarioProducer != "" {
			r.Evidence, err = p.protectedEvidence(ctx, a, r)
		} else {
			r.Evidence, err = readEvidence(evidencePath)
		}
		if err != nil {
			return err
		}
		if err = a.CheckEvidence(r.Evidence); err != nil {
			return err
		}
		for _, name := range a.Proofs {
			r.Detail += "\n" + name + " · " + r.Evidence.Passed[name]
		}
	}
	if p.QAAgent != "" && (a.Stage == "validation" || a.Stage == "released") {
		if err = p.visualQA(ctx, a, r); err != nil {
			return err
		}
	}
	// Interactive candidate QA runs only after every required check and visual review passed.
	if err = p.candidateQA(ctx, a, r); err != nil {
		return err
	}
	if a.Stage == "merged" {
		// One deployment tags every member of a combined release.
		for _, w := range append([]ledger.Work{a.Work}, a.Members...) {
			if err = p.releaseTag(ctx, w); err != nil {
				return err
			}
		}
		return nil
	}
	return nil
}

// Record the highest attempted rollout before any external side effect. A
// process may die after switching traffic and before publishing its receipt.
// The project lock serializes these attempts. The same revision may retry.
func (p Project) reserveRollout(ctx context.Context, revision string) error {
	const ref = "refs/mw/rollout-intent"
	tip, err := p.Base(ctx)
	if err != nil {
		return err
	}
	git := func(args ...string) (string, error) {
		cmd := exec.CommandContext(ctx, "git", append([]string{"--no-replace-objects", "-c", "core.hooksPath=/dev/null", "--git-dir=" + p.Repo}, args...)...)
		cmd.Env = []string{"GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null"}
		out, err := cmd.Output()
		return strings.TrimSpace(string(out)), err
	}
	if _, err = git("merge-base", "--is-ancestor", revision, tip); err != nil {
		return fmt.Errorf("rollout must be on main: %w", err)
	}
	previous, err := git("for-each-ref", "--format=%(objectname)", ref)
	if err != nil || previous == revision {
		return err
	}
	if previous != "" {
		if _, err = git("merge-base", "--is-ancestor", previous, revision); err != nil {
			return fmt.Errorf("refusing rollout behind %s: %w", previous, err)
		}
	}
	_, err = git("update-ref", "--no-deref", ref, revision, previous)
	return err
}

func truncate(s string, n int) string {
	if len(s) > n {
		return s[:n]
	}
	return s
}

// Raw output and builder feedback stay within fixed byte budgets. Short text
// is kept intact. Longer text keeps its identifying start and its most recent
// end around an omission marker, because test runners report the failing
// assertion last. Cuts never split a UTF-8 sequence.
const (
	logLimit    = 65536
	logHead     = 16384
	reasonLimit = 8192
)

func omission(n int64) string {
	return fmt.Sprintf("\n[... %d bytes omitted ...]\n", n)
}

// headTail returns s when it fits in n bytes. Otherwise it keeps about a
// quarter of n from the start, preferring a line break, and fills the rest
// with the end of s.
func headTail(s string, n int) string {
	if len(s) <= n {
		return s
	}
	keep := n / 4
	head := s[:runeEnd(s, keep)]
	if i := strings.LastIndexByte(head, '\n'); i >= keep/2 {
		head = head[:i+1]
	}
	room := n - len(head) - len(omission(int64(len(s))))
	if room <= 0 {
		return s[:runeEnd(s, n)]
	}
	start := runeStart(s, len(s)-room)
	return head + omission(int64(start-len(head))) + s[start:]
}

// diagnosticsMarker separates the Builder's failure summary from the excerpt.
const diagnosticsMarker = "\nDiagnostics, start and end of the private log:\n"

// leadPlanReason prepends the Lead plan to the Builder feedback within
// reasonLimit bytes, keeping the correction and the original diagnosis.
func leadPlanReason(plan *ledger.LeadPlan, reason string) string {
	prefix := "Lead plan for revision " + plan.Revision + "\nDiagnosis: " + plan.Diagnosis +
		"\nCorrection: " + plan.Correction + "\nRegression check: " + plan.Regression + "\nOriginal failure follows.\n"
	return prefix + headTail(reason, reasonLimit-len(prefix))
}

// builderReason puts a structured summary of the latest failure ahead of the
// head and tail excerpt, within reasonLimit bytes in total.
func builderReason(reason string) string {
	if strings.TrimSpace(reason) == "" {
		return headTail(reason, reasonLimit)
	}
	summary := diagnose.Summary(reason, reasonLimit/4)
	return summary + diagnosticsMarker + headTail(reason, reasonLimit-len(summary)-len(diagnosticsMarker))
}

// runeEnd backs n off to the start of the rune containing byte n.
func runeEnd(s string, n int) int {
	if n >= len(s) {
		return len(s)
	}
	for i := 0; i < utf8.UTFMax-1 && n > 0 && !utf8.RuneStart(s[n]); i++ {
		n--
	}
	return n
}

// runeStart advances n past continuation bytes to the next rune.
func runeStart(s string, n int) int {
	for i := 0; i < utf8.UTFMax-1 && n < len(s) && !utf8.RuneStart(s[n]); i++ {
		n++
	}
	return n
}

// fullRunes drops a trailing incomplete UTF-8 sequence.
func fullRunes(s string) int {
	for i := len(s) - 1; i >= 0 && i >= len(s)-utf8.UTFMax; i-- {
		if utf8.RuneStart(s[i]) {
			if utf8.FullRuneInString(s[i:]) {
				return len(s)
			}
			return i
		}
	}
	return len(s)
}

// logBuffer collects streamed output in bounded memory. It keeps the first
// logHead bytes and enough of the latest bytes to fill logLimit.
type logBuffer struct {
	strings.Builder        // the first logHead bytes
	tail            []byte // later bytes, at most twice the tail budget
	dropped         int64  // bytes discarded between head and tail
}

func (b *logBuffer) Write(data []byte) (int, error) {
	n := len(data)
	if room := logHead - b.Builder.Len(); room > 0 {
		k := min(room, len(data))
		b.Builder.Write(data[:k])
		data = data[k:]
	}
	keep := logLimit - logHead
	if all := len(b.tail) + len(data); all > 2*keep {
		b.dropped += int64(all - keep)
		if len(data) >= keep {
			b.tail = append(b.tail[:0], data[len(data)-keep:]...)
		} else {
			b.tail = append(b.tail[:0], b.tail[len(b.tail)-(keep-len(data)):]...)
			b.tail = append(b.tail, data...)
		}
	} else {
		b.tail = append(b.tail, data...)
	}
	return n, nil
}

// String returns everything when at most logLimit bytes were written.
// Otherwise it returns the head, an omission marker and the latest output.
func (b *logBuffer) String() string {
	head := b.Builder.String()
	total := int64(len(head)+len(b.tail)) + b.dropped
	if total <= logLimit {
		return head + string(b.tail)
	}
	head = head[:fullRunes(head)]
	tail := string(b.tail)
	room := logLimit - len(head) - len(omission(total))
	start := runeStart(tail, len(tail)-room)
	return head + omission(total-int64(len(head)+len(tail)-start)) + tail[start:]
}

func (b *logBuffer) Len() int { return len(b.String()) }

func (b *logBuffer) Reset() {
	b.Builder.Reset()
	b.tail, b.dropped = nil, 0
}

// Check an immutable submission or merge in a separate disposable checkout.
// Never let test files or environment variables flow into the deploy command.
func (p Project) snapshotCheck(ctx context.Context, a ledger.Assignment, r *ledger.Result, phase, script, rev string) error {
	root, err := os.MkdirTemp("", "mw-check-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(root)
	tree := filepath.Join(root, "tree")
	if err = gitops.Checkout(ctx, p.Repo, rev, tree); err != nil {
		return err
	}
	cmd := exec.CommandContext(ctx, "/bin/sh", "-ec", script)
	cmd.Dir = tree
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + root, "MW_REVISION=" + rev, "MW_BASE=" + r.Base, fmt.Sprintf("MW_ID=%d", a.ID), "MW_PHASE=" + phase}
	if slots := os.Getenv("MW_TEST_SLOTS"); slots != "" {
		cmd.Env = append(cmd.Env, "MW_TEST_SLOTS="+slots)
	}
	var out logBuffer
	cmd.Stdout, cmd.Stderr = &out, &out
	start := time.Now()
	err = job.Run(cmd)
	r.Detail += fmt.Sprintf("\n%s %s (%s)\n%s", phase, rev, time.Since(start).Round(time.Millisecond), out.String())
	if ctx.Err() != nil {
		return ctx.Err()
	}
	var ex *exec.ExitError
	if errors.As(err, &ex) && ex.ExitCode() == 1 {
		r.Outcome = "failed"
	}
	return err
}

// AddsChecks verifies an additive upgrade without changing any existing gate.
func (p Project) AddsChecks(next Project) bool {
	if p.policyKey() == next.policyKey() {
		return false
	}
	if p.Preflight == "" {
		p.Preflight = next.Preflight
	}
	if p.PostMerge == "" {
		p.PostMerge = next.PostMerge
	}
	return p.policyKey() == next.policyKey()
}

// AddsFollowUp permits a first installation without changing any other policy.
func (p Project) AddsFollowUp(next Project) bool {
	if p.LeadFollowUp != "" || next.LeadFollowUp == "" {
		return false
	}
	p.LeadFollowUp = next.LeadFollowUp
	return p.policyKey() == next.policyKey()
}
