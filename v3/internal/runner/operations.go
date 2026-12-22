package runner

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"time"

	"mainworks.local/v3/internal/diagnose"
	"mainworks.local/v3/internal/job"
	"mainworks.local/v3/internal/ledger"
)

// Each host runs the same loop against shared PostgreSQL and Git storage.
// A worker only takes work it can execute. Slot locks span project processes.
type Machine struct {
	Stages   []string
	Slots    int
	Disabled bool
}

func (p Project) machine(host, stage string) (*os.File, error) {
	data, err := os.ReadFile(p.Machines)
	if err != nil {
		return nil, err
	}
	var machines map[string]Machine
	if err = json.Unmarshal(data, &machines); err != nil {
		return nil, err
	}
	m := machines[host]
	stage = ledger.ActiveStage(stage)
	if m.Disabled || m.Slots < 1 || !slices.Contains(m.Stages, stage) {
		return nil, ledger.ErrBusy
	}
	dir := p.Machines + ".slots"
	if err = os.MkdirAll(dir, 0700); err != nil {
		return nil, err
	}
	slot, err := reserveSlot(dir, host, m.Slots)
	if slot == nil && err == nil {
		err = ledger.ErrBusy
	}
	return slot, err
}

// RefreshAccounts runs AccountProbe with the same validation, shared lock,
// 30-second coalescing and expiry limits as an assignment attempt. Without a
// probe it does nothing.
func (p Project) RefreshAccounts(ctx context.Context) error {
	if p.AccountProbe == "" {
		return nil
	}
	return p.refresh(ctx)
}

// A provider adapter returns the whole registry. Never replace a valid
// observation with partial output from a failed or timed out probe.
func (p Project) refresh(ctx context.Context) error {
	dir := filepath.Dir(p.Registry)
	lock, err := reserveSlot(dir, ".refresh", 1)
	if err != nil || lock == nil {
		return err
	}
	defer lock.Close()
	if info, e := os.Stat(p.Registry); e == nil && time.Since(info.ModTime()) < 30*time.Second {
		return nil
	}
	ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ctx, p.AccountProbe)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + os.Getenv("HOME")}
	f, err := os.CreateTemp(dir, ".registry-")
	if err != nil {
		return err
	}
	defer os.Remove(f.Name())
	cmd.Stdout = f
	err = job.Run(cmd)
	if e := f.Close(); err != nil || e != nil {
		return errors.New("provider probe failed")
	}
	next := p
	next.Registry = f.Name()
	rows, err := next.Accounts()
	if err != nil || rows == nil {
		return errors.New("invalid provider response")
	}
	for alias, a := range rows {
		if !accountAlias.MatchString(alias) || a.ValidUntil.After(time.Now().Add(15*time.Minute)) || !a.validBudget() {
			return errors.New("invalid provider account or expiration")
		}
	}
	return os.Rename(f.Name(), p.Registry)
}

func (a Account) validBudget() bool {
	return (a.DailyCents == 0 && a.MaxCents == 0) || (a.DailyCents >= a.MaxCents && a.MaxCents > 0)
}

// Debit the full per-launch ceiling up front, including interrupted jobs.
// The trusted provider wrapper must enforce MW_MAX_CENTS at the provider.
func (p Project) budget(name string, a Account, debit bool) (bool, error) {
	if !a.validBudget() {
		return false, nil
	}
	if a.DailyCents == 0 {
		return true, nil
	}
	dir := filepath.Dir(p.Registry)
	lock, err := fileLock(filepath.Join(dir, ".budget-"+name+".lock"), 0)
	if err != nil {
		return false, err
	}
	defer lock.Close()
	path := filepath.Join(dir, fmt.Sprintf("spent-%s-%s.json", name, time.Now().UTC().Format("2006-01-02")))
	var spent int64
	raw, err := os.ReadFile(path)
	if err == nil {
		if json.Unmarshal(raw, &spent) != nil || spent < 0 {
			return false, errors.New("invalid account spend record")
		}
	} else if !os.IsNotExist(err) {
		return false, err
	}
	if spent > a.DailyCents-a.MaxCents {
		return false, nil
	}
	if !debit {
		return true, nil
	}
	f, err := os.CreateTemp(dir, ".spent-")
	if err != nil {
		return false, err
	}
	defer os.Remove(f.Name())
	err = json.NewEncoder(f).Encode(spent + a.MaxCents)
	if err == nil {
		err = f.Sync()
	}
	if closeErr := f.Close(); err != nil || closeErr != nil {
		return false, errors.Join(err, closeErr)
	}
	return true, os.Rename(f.Name(), path)
}

// Run a trusted release adapter against exactly the previous known-good
// revision. The adapter must conditionally switch only from MW_FAILED_REVISION.
func (p Project) rollback(ctx context.Context, a ledger.Assignment) error {
	if !observedSHA.MatchString(a.LastLive) || a.LastLive == a.Candidate {
		return errors.New("no distinct verified live revision")
	}
	cmd := exec.CommandContext(ctx, "git", "--git-dir="+p.Repo, "rev-parse", "refs/mw/rollout-intent")
	head, err := cmd.Output()
	if err != nil || strings.TrimSpace(string(head)) != a.Candidate {
		return errors.New("deployment superseded")
	}
	home, err := os.MkdirTemp("", "mw-rollback-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(home)
	observation := filepath.Join(home, "revision")
	cmd = exec.CommandContext(ctx, p.Rollback)
	cmd.Dir = home
	cmd.Env = []string{"HOME=" + home, "PATH=/usr/local/bin:/usr/bin:/bin", "MW_FAILED_REVISION=" + a.Candidate, "MW_REVISION=" + a.LastLive, "MW_OBSERVED_REVISION=" + observation}
	if err = job.Run(cmd); err != nil {
		return err
	}
	data, err := job.ReadRegular(observation, 128)
	if err != nil || strings.TrimSpace(string(data)) != a.LastLive {
		return errors.New("rollback revision mismatch")
	}
	return nil
}

// Keep external Lead calls outside ledger transactions. Use the same work
// lock as the dispatch path so concurrent loops cannot call twice.
func (p Project) Supervise(ctx context.Context, s *ledger.Store) error {
	err := p.SuperviseParked(ctx, s)
	if p.LeadQA != "" {
		err = errors.Join(err, p.investigateHolds(ctx, s))
	}
	return err
}

// SuperviseIncidents runs one Factory Doctor pass beside the Lead
// supervision above. It never replaces it: LeadQA and LeadFollowUp keep the
// work they own, and without Doctor it does nothing, so upgraded projects
// keep their behavior.
func (p Project) SuperviseIncidents(ctx context.Context, s *ledger.Store) error {
	if p.Doctor == "" {
		return nil
	}
	return p.DoctorPass(ctx, s)
}

// SuperviseParked runs independently of both Builder slots and the QA hold loop.
func (p Project) SuperviseParked(ctx context.Context, s *ledger.Store) error {
	work, err := s.LeadCandidates(ctx)
	if err != nil {
		return err
	}
	var failures error
	for _, w := range work {
		if p.LeadFollowUp == "" || !w.NeedsLead() {
			continue
		}
		err = p.followUp(ctx, s, w)
		if err != nil && !errors.Is(err, ledger.ErrStale) && !errors.Is(err, ledger.ErrBusy) && !errors.Is(err, syscall.EWOULDBLOCK) {
			failures = errors.Join(failures, err)
		}
	}
	return failures
}

func (p Project) followUp(ctx context.Context, s *ledger.Store, w ledger.Work) error {
	lock, err := p.lockWork(w.ID)
	if err != nil {
		return err
	}
	defer lock.Close()
	current, err := s.Preview(ctx, w.ID)
	if err != nil {
		return err
	}
	if current.Epoch != w.Epoch || !current.NeedsLead() {
		return ledger.ErrStale
	}
	// A reopening after an accepted plan also needs recorded evidence of a
	// different failure. Same evidence never reaches the Lead again.
	if current.LeadReviewed {
		ready, err := s.LeadReopenReady(ctx, current)
		if err != nil {
			return err
		}
		if !ready {
			return ledger.ErrStale
		}
	}
	attempts, err := s.LeadAttempts(ctx, current.ID)
	if err != nil {
		return err
	}
	// Private bounded feedback: the summary and excerpt the Builder reads,
	// the failed revision and earlier attempts, never the raw log.
	data, err := json.Marshal(followUpBrief{Work: current, Reason: builderReason(current.Reason), Revision: current.Head,
		Failure: ledger.FailureKey(current), Summary: diagnose.Summary(current.Reason, 1024), Plannable: current.Plannable(),
		Attempts: attempts, Next: followUpContract, Reopened: current.LeadReviewed})
	if err != nil {
		return err
	}
	run, cancel := context.WithTimeout(ctx, followUpLimit)
	defer cancel()
	cmd := exec.CommandContext(run, p.LeadFollowUp)
	cmd.Env = []string{"PATH=/usr/local/bin:/usr/bin:/bin", "HOME=" + os.Getenv("HOME")}
	// Shared Lead decisions and handed goals, never the private conversation.
	cmd.Env = append(cmd.Env, p.LeadContextEnv()...)
	cmd.Stdin = bytes.NewReader(data)
	var out logBuffer
	cmd.Stdout = &out
	if err = job.Run(cmd); err != nil {
		return err
	}
	answer, err := ledger.DecodeFollowUp([]byte(out.String()))
	switch {
	case err == nil && answer.Legacy:
		// The plain words keep their original meaning.
		return s.LeadDecision(ctx, current, answer.Action == "retry")
	case err == nil, errors.Is(err, ledger.ErrLeadAnswer):
		// A plan or an explicit escalation. A refused or malformed answer is
		// recorded as an escalation with a fixed reason. The item stays parked.
		_, err = s.LeadFollowUp(ctx, current, answer)
	}
	return err
}

// followUpLimit bounds one follow-up call. A Lead that consults a model
// needs longer than a static script.
const followUpLimit = 2 * time.Minute

// followUpContract tells the follow-up how to answer.
const followUpContract = `Answer with exactly one JSON object. {"action":"retry","diagnosis":"...","correction":"...","regression":"...","revision":"<revision>"} sends Builder rework parked by failed checks back once, only when you understand a new cause: name the concrete correction and a regression check that fails on the current revision. {"action":"escalate","reason":"..."} keeps the item parked for an operator. Escalate repeated identical failures you cannot explain, QA holds, waits and every account, budget, permission or policy decision. You cannot approve work, skip a check or change a gate. The plain words retry and escalate stay accepted.`

// followUpBrief is the private follow-up input. It keeps every work field
// existing executables read, replaces the raw reason with the bounded
// Builder feedback and adds the failed revision and earlier attempts.
type followUpBrief struct {
	ledger.Work
	Reason    string               `json:"reason"`
	Revision  string               `json:"revision"`
	Failure   string               `json:"failure"`
	Summary   string               `json:"summary"`
	Plannable bool                 `json:"plannable"`
	Attempts  []ledger.LeadAttempt `json:"attempts"`
	Next      string               `json:"next"`
	Reopened  bool                 `json:"reopened,omitempty"`
}

// LeadDecisionsFile is the shared Lead context beside the private conversation.
// It holds decisions and handed goals only, never the conversation itself.
func (p Project) LeadDecisionsFile() string {
	if p.LeadDir == "" {
		return ""
	}
	return filepath.Join(p.LeadDir, "decisions.json")
}

// LeadContextEnv shares those decisions with the planner and the follow-up.
// Nothing is shared until a decision or goal has been recorded.
func (p Project) LeadContextEnv() []string {
	path := p.LeadDecisionsFile()
	if path == "" {
		return nil
	}
	if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() {
		return nil
	}
	return []string{"MW_LEAD_DECISIONS=" + path}
}
