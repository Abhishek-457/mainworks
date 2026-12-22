package main

import (
	"os"
	"strconv"
	"time"

	"mainworks.local/v3/internal/dashboard"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
)

// agentSnapshot reduces the mw agents aggregation for the dashboard. Each
// record contributes only its state, slot count, expiry, whether credit is
// at zero and whether dispatch could admit it here. Hosts, record roles,
// spending limits and balances stay private.
func agentSnapshot(p runner.Project, work []ledger.Work, now time.Time) dashboard.AgentSnapshot {
	pool, err := p.AgentPool(work, now)
	host, _ := os.Hostname()
	snap := dashboard.AgentSnapshot{Registry: p.Registry != "", HealthOK: err == nil}
	for _, name := range p.AgentAliases() {
		entry := pool[name]
		in := dashboard.AgentInput{Alias: name, Roles: entry.Roles, Active: entry.Active}
		if a := entry.Health; a != nil {
			in.Health = &dashboard.AgentHealth{State: a.State, Slots: a.Slots, Exhausted: a.Remaining != nil && *a.Remaining <= 0,
				Ineligible: !admitted(*a, entry.Roles, host), ValidUntil: a.ValidUntil, Setup: map[string]dashboard.AgentSetup{}}
			for role, key := range registryRoles {
				harness, model := a.Setup(key)
				in.Health.Setup[role] = dashboard.AgentSetup{Harness: harness, Model: model}
			}
		}
		snap.Agents = append(snap.Agents, in)
	}
	return snap
}

// registryRoles maps dashboard role names to registry roles.
var registryRoles = map[string]string{"Builder": "worker", "Code Reviewer": "reviewer"}

// admitted applies the dispatch checks that do not depend on freshness:
// some configured role must be allowed by the record on this Coordinator
// within a valid budget.
func admitted(a runner.Account, roles []string, host string) bool {
	for _, role := range roles {
		if a.Admits(registryRoles[role], host) {
			return true
		}
	}
	return false
}

// projectSettings reads the effective limits for Factory Settings from the
// loaded project. Only counts and flags leave this function.
func projectSettings(p runner.Project) dashboard.Settings {
	s := dashboard.Settings{ReleaseStrategy: "individual", MaxBatchSize: p.BatchLimit(), AssignmentSeconds: p.Seconds,
		LeaseSeconds: int(p.Lease() / time.Second), Machines: p.Machines != "",
		// The ledger serializes publication for every project. Reviewer
		// independence is checked whenever a reviewer pool exists.
		SingleMergeWriter: true, IndependentReview: len(p.ReviewAccounts) > 0,
		TestLanes: p.LaneLimit(),
		// Same effective planner as mw goal, resolved from the trusted
		// project file with MW_PLANNER as the compatibility fallback.
		LeadPlanner: p.PlannerPath(os.Getenv("MW_PLANNER")) != "", LeadFollowUp: p.LeadFollowUp != "",
		LeadQA: p.LeadQA != ""}
	// Browser QA limits, the same values the Validator passes to the wrapper. Never the wrapper path.
	if p.InteractiveQA != "" {
		steps, run := p.InteractiveLimits()
		s.InteractiveQA, s.InteractiveSteps, s.InteractiveMinutes = true, steps, int(run/time.Minute)
	}
	// The per-host Test Runner slot count from the same operator variable
	// the mw-test and mw-gate-isolated adapters read, resolved exactly like
	// the adapters resolve it: empty means the default two slots, only 1 to
	// 16 is an explicit count, and anything else is a configuration fault
	// reported as zero so Settings shows Check MW_TEST_SLOTS. Never clamp.
	if raw := os.Getenv("MW_TEST_SLOTS"); raw == "" {
		s.TestSlots = 2
	} else if n, err := strconv.ParseUint(raw, 10, 8); err == nil && n >= 1 && n <= 16 {
		s.TestSlots = int(n)
	}
	if s.MaxBatchSize > 1 {
		s.ReleaseStrategy = "adaptive"
	}
	return s
}
