package dashboard

import (
	"context"
	"encoding/json"
	"net/http"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"mainworks.local/v3/internal/ledger"
)

// Agents is the public summary behind the shared header. Counts describe the
// project file, not availability. The Factory Agents tab reads /api/agents.
type Agents struct {
	Name      string `json:"name"`
	Builders  int    `json:"builders"`
	Reviewers int    `json:"reviewers"`
	Registry  bool   `json:"registry"`
}

const fallbackLabel = "Project"

var (
	plainLabel = regexp.MustCompile(`^[\p{L}\p{N}](?:[\p{L}\p{N} ._-]{0,46}[\p{L}\p{N}])?$`)
	// Digests, tokens and similar identifiers can be private even when plain.
	opaqueLabel   = regexp.MustCompile(`^(?:[0-9a-fA-F]{16,}|[A-Za-z0-9_-]{32,})$`)
	genericLabels = map[string]bool{
		"app": true, "bare": true, "checkout": true, "code": true, "default": true, "git": true, "home": true,
		"main": true, "master": true, "mirror": true, "origin": true, "private": true, "project": true,
		"projects": true, "repo": true, "repos": true, "repository": true, "root": true, "secret": true,
		"source": true, "src": true, "temp": true, "test": true, "tmp": true, "work": true, "workspace": true,
	}
)

func publicLabel(s string) bool {
	return plainLabel.MatchString(s) && !opaqueLabel.MatchString(s) && !strings.Contains(s, "..") && !genericLabels[strings.ToLower(s)]
}

// ProjectLabel picks the public display name once at startup. A plain
// MW_PROJECT_NAME wins. Otherwise use the repository folder without .git,
// never its path. Generic or private-looking values become Project.
func ProjectLabel(name, repo string) string {
	if name = strings.TrimSpace(name); publicLabel(name) {
		return name
	}
	if repo != "" {
		if base := strings.TrimSuffix(filepath.Base(repo), ".git"); publicLabel(base) {
			return base
		}
	}
	return fallbackLabel
}

// RegisterAgents publishes the header label and configured pool sizes.
func RegisterAgents(m *http.ServeMux, a Agents) {
	if !publicLabel(a.Name) && a.Name != fallbackLabel {
		a.Name = fallbackLabel
	}
	a.Builders, a.Reviewers = max(a.Builders, 0), max(a.Reviewers, 0)
	body, _ := json.Marshal(a)
	m.HandleFunc("GET /api/project", func(w http.ResponseWriter, r *http.Request) {
		write(w, "application/json", body)
	})
}

// AgentHealth is the part of a registry record the Agents tab may use. The
// caller reduces any credit balance to Exhausted and the host, role and
// budget checks of dispatch to Ineligible. Hosts, spending limits, balances,
// registry paths and provider responses never reach this package.
type AgentHealth struct {
	State      string
	Slots      int
	Exhausted  bool
	Ineligible bool
	ValidUntil time.Time

	// Harness and model labels per configured role, keyed Builder or Code Reviewer.
	Setup map[string]AgentSetup
}

// AgentSetup is the registry's harness and model for one role.
type AgentSetup struct{ Harness, Model string }

// AgentInput is one configured alias from the mw agents aggregation.
type AgentInput struct {
	Alias  string
	Roles  []string
	Health *AgentHealth
	Active []int64
}

// AgentSnapshot lists this project's configured aliases in pool order.
type AgentSnapshot struct {
	Agents   []AgentInput
	Registry bool
	HealthOK bool
}

// AgentRow is the public projection of one alias. Status is one of
// Available, Busy, Exhausted, Unavailable or Unknown.
type AgentRow struct {
	Alias      string     `json:"alias"`
	Roles      []string   `json:"roles"`
	Status     string     `json:"status"`
	Reason     string     `json:"reason"`
	Slots      *int       `json:"slots,omitempty"`
	Occupied   int        `json:"occupied"`
	Active     []int64    `json:"active"`
	ValidUntil *time.Time `json:"valid_until,omitempty"`

	// Setup lists the harness and model per role. Empty means unknown.
	Setup []RoleSetup `json:"setup"`
}

// RoleSetup is one role's public harness and model labels.
type RoleSetup struct {
	Role    string `json:"role"`
	Harness string `json:"harness"`
	Model   string `json:"model"`
}

// Short plain aliases only. Emails, hosts, paths and tokens fail this test.
var shortAlias = regexp.MustCompile(`^[A-Za-z0-9](?:[A-Za-z0-9_-]{0,22}[A-Za-z0-9])?$`)

func publicAlias(alias string, n int) string {
	if shortAlias.MatchString(alias) && !opaqueLabel.MatchString(alias) {
		return alias
	}
	return "Agent " + strconv.Itoa(n)
}

// AgentRows derives each status from fixed rules. A missing, expired or
// unreadable health record is Unknown. Occupied slots and active work
// count this project's unexpired assignments only.
func AgentRows(snap AgentSnapshot, now time.Time) []AgentRow {
	missing := "No health record"
	switch {
	case !snap.Registry:
		missing = "No shared registry configured"
	case !snap.HealthOK:
		missing = "Health registry unreadable"
	}
	rows := make([]AgentRow, 0, len(snap.Agents))
	for i, a := range snap.Agents {
		active := append([]int64{}, a.Active...)
		slices.Sort(active)
		row := AgentRow{Alias: publicAlias(a.Alias, i+1), Roles: []string{}, Occupied: len(active), Active: active}
		for _, role := range a.Roles {
			if (role == "Builder" || role == "Code Reviewer") && !slices.Contains(row.Roles, role) {
				row.Roles = append(row.Roles, role)
			}
		}
		h := a.Health
		if !snap.Registry || !snap.HealthOK {
			h = nil
		}
		row.Setup = []RoleSetup{}
		for _, role := range row.Roles {
			s := RoleSetup{Role: role}
			if h != nil {
				s.Harness, s.Model = ledger.AgentLabel(h.Setup[role].Harness), ledger.AgentLabel(h.Setup[role].Model)
			}
			row.Setup = append(row.Setup, s)
		}
		switch {
		case h == nil:
			row.Status, row.Reason = "Unknown", missing
		case !now.Before(h.ValidUntil):
			row.Status, row.Reason = "Unknown", "Health record expired"
		case h.Exhausted || h.State == "exhausted":
			row.Status, row.Reason = "Exhausted", "Credit used up. Waiting for a fresh observation."
		// An unavailable probe may omit the reviewer role and its slots.
		// That alone says nothing about the configured permissions or limit.
		case h.State == "unavailable":
			row.Status, row.Reason = "Unavailable", "Waiting for a successful account check before assigning new work"
			if row.Occupied > 0 {
				row.Reason = "Work is assigned. New assignments wait for a successful account check"
			}
		case h.Ineligible:
			row.Status, row.Reason = "Unavailable", "Not eligible for its role on this Coordinator"
		case h.State != "available" || h.Slots <= 0:
			row.Status, row.Reason = "Unavailable", "Not accepting new work"
		case row.Occupied >= h.Slots:
			row.Status, row.Reason = "Busy", "Every slot in use by this project"
		default:
			row.Status, row.Reason = "Available", "Healthy with a free slot"
		}
		if h != nil && !h.ValidUntil.IsZero() {
			until := h.ValidUntil.UTC().Truncate(time.Second)
			row.ValidUntil = &until
		}
		if row.Status != "Unknown" && !(h.State == "unavailable" && h.Slots == 0) {
			slots := h.Slots
			row.Slots = &slots
		}
		rows = append(rows, row)
	}
	return rows
}

// RegisterAgentList serves the Factory Agents tab. read reuses the mw agents
// aggregation. Only sanitized rows for configured aliases leave the process.
func RegisterAgentList(m *http.ServeMux, read func(context.Context) (AgentSnapshot, error)) {
	m.HandleFunc("GET /api/agents", func(w http.ResponseWriter, r *http.Request) {
		snap, err := read(r.Context())
		var body []byte
		if err == nil {
			now := time.Now()
			body, err = json.Marshal(struct {
				CheckedAt      time.Time  `json:"checked_at"`
				Registry       bool       `json:"registry"`
				HealthReadable bool       `json:"health_readable"`
				Agents         []AgentRow `json:"agents"`
			}{now.UTC().Truncate(time.Second), snap.Registry, snap.Registry && snap.HealthOK, AgentRows(snap, now)})
		}
		if err != nil {
			w.Header().Set("Cache-Control", "no-store")
			http.Error(w, "Agent status unavailable", http.StatusServiceUnavailable)
			return
		}
		write(w, "application/json", body)
	})
}

// Settings are the effective delivery limits under Factory Settings. The
// caller derives them from the trusted project file at startup. Only fixed
// words, counts and flags are published, never paths or commands.
type Settings struct {
	ReleaseStrategy   string `json:"release_strategy"`
	MaxBatchSize      int    `json:"max_batch_size"`
	AssignmentSeconds int    `json:"assignment_seconds"`
	LeaseSeconds      int    `json:"lease_seconds"`
	Machines          bool   `json:"machines"`
	TestLanes         int    `json:"test_lanes"`
	SingleMergeWriter bool   `json:"single_merge_writer"`
	IndependentReview bool   `json:"independent_review"`
	// Lead roles, resolved with the same precedence as mw goal: the
	// project setting wins, MW_PLANNER keeps older installations working.
	LeadPlanner  bool `json:"lead_planner"`
	LeadFollowUp bool `json:"lead_follow_up"`
	// Automatic Lead investigation of blocked QA holds, from LeadQA.
	LeadQA bool `json:"lead_qa_investigation"`

	// Browser QA limits of one interactive run, from InteractiveSteps and
	// InteractiveMinutes. Zero when interactive QA is not configured.
	InteractiveQA      bool `json:"interactive_qa"`
	InteractiveSteps   int  `json:"interactive_steps"`
	InteractiveMinutes int  `json:"interactive_minutes"`
	// Effective per-host Test Runner admission slots from MW_TEST_SLOTS on
	// this Coordinator. Empty resolves to the default of two; 1 to 16 is the
	// configured count; zero means the configured value is invalid, so the
	// adapters admit no test jobs until the operator checks MW_TEST_SLOTS.
	TestSlots int `json:"test_slots"`
	// Adaptive releases: the shared-candidate size learned from real
	// outcomes while it is below MaxBatchSize, with one fixed reason.
	EffectiveBatchSize int    `json:"effective_batch_size,omitempty"`
	BatchReason        string `json:"batch_reason,omitempty"`
}

// RegisterSettings serves fixed settings behind the Settings tab.
func RegisterSettings(m *http.ServeMux, s Settings) {
	body, _ := json.Marshal(normalizeSettings(s))
	m.HandleFunc("GET /api/settings", func(w http.ResponseWriter, r *http.Request) {
		write(w, "application/json", body)
	})
}

// RegisterLiveSettings reads the settings for every request, so the adapted
// batch size follows the ledger while the other limits stay fixed.
func RegisterLiveSettings(m *http.ServeMux, read func(context.Context) Settings) {
	m.HandleFunc("GET /api/settings", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		body, _ := json.Marshal(normalizeSettings(read(r.Context())))
		write(w, "application/json", body)
	})
}

// normalizeSettings publishes only bounded counts, flags and fixed words.
func normalizeSettings(s Settings) Settings {
	if s.ReleaseStrategy != "adaptive" || s.MaxBatchSize < 2 {
		s.ReleaseStrategy, s.MaxBatchSize = "individual", 1
	}
	s.MaxBatchSize = min(s.MaxBatchSize, 16)
	s.TestLanes = min(max(s.TestLanes, 1), 16)
	s.AssignmentSeconds, s.LeaseSeconds = max(s.AssignmentSeconds, 0), max(s.LeaseSeconds, 0)
	if !s.InteractiveQA {
		s.InteractiveSteps, s.InteractiveMinutes = 0, 0
	}
	s.InteractiveSteps, s.InteractiveMinutes = max(s.InteractiveSteps, 0), max(s.InteractiveMinutes, 0)
	// The producer already resolves MW_TEST_SLOTS the way the adapters do.
	// Anything outside 1 to 16 here is a fault, never a silent default.
	if s.TestSlots < 1 || s.TestSlots > 16 {
		s.TestSlots = 0
	}
	// Only an adapted size below the configured maximum is shown, and only
	// with one of the two fixed reasons the ledger reports.
	if s.ReleaseStrategy != "adaptive" || s.EffectiveBatchSize < 1 || s.EffectiveBatchSize >= s.MaxBatchSize {
		s.EffectiveBatchSize, s.BatchReason = 0, ""
	}
	if s.BatchReason != ledger.BatchSplitReason && s.BatchReason != ledger.BatchRecoveryReason {
		s.BatchReason = ""
	}
	return s
}
