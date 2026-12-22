package dashboard

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"reflect"
	"strings"
	"testing"
	"time"
)

func TestProjectLabel(t *testing.T) {
	for _, c := range []struct{ name, repo, want string }{
		{"Invoice Portal", "/srv/git/billing.git", "Invoice Portal"},
		{"", "/srv/git/billing.git", "billing"},
		{"  ", "/home/alice/projects/mail-ui", "mail-ui"},
		{"/home/alice/secret", "/srv/git/billing.git", "billing"},
		{"https://user:token@example.org/x.git", "", "Project"},
		{"git@github.com:org/private.git", "/srv/repo.git", "Project"},
		{"<b>Mail</b>", "/srv/git/mail.git", "mail"},
		{"Mail\nInbox", "", "Project"},
		{"sk-ant-api03-AbCdEf0123456789AbCdEf0123", "", "Project"},
		{"", "/srv/git/repo.git", "Project"},
		{"", "/srv/git/.git", "Project"},
		{"", "/srv/git/.hidden.git", "Project"},
		{"", "/srv/3f9a1c22d4e5b6a7c8d9e0f1a2b3c4d5", "Project"},
		{"", "", "Project"},
		{"project", "/srv/git/main.git", "Project"},
		{strings.Repeat("a", 49), "", "Project"},
	} {
		if got := ProjectLabel(c.name, c.repo); got != c.want {
			t.Errorf("ProjectLabel(%q, %q) = %q, want %q", c.name, c.repo, got, c.want)
		}
	}
}

// The API publishes only the label, pool sizes and whether a registry exists.
func TestAgentsPrivacy(t *testing.T) {
	m := http.NewServeMux()
	Register(m, "")
	RegisterAgents(m, Agents{Name: "/srv/private/billing.git", Builders: 2, Reviewers: -1, Registry: true})
	rec := httptest.NewRecorder()
	m.ServeHTTP(rec, httptest.NewRequest("GET", "/api/project", nil))
	var got map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(err, rec.Body.String())
	}
	want := map[string]any{"name": "Project", "builders": 2.0, "reviewers": 0.0, "registry": true}
	if !reflect.DeepEqual(got, want) || strings.Contains(rec.Body.String(), "srv") {
		t.Fatal(rec.Body.String())
	}
	m = http.NewServeMux()
	RegisterAgents(m, Agents{Name: ProjectLabel("Invoice Portal", "/srv/private/billing.git")})
	rec = httptest.NewRecorder()
	m.ServeHTTP(rec, httptest.NewRequest("GET", "/api/project", nil))
	if rec.Body.String() != `{"name":"Invoice Portal","builders":0,"reviewers":0,"registry":false}` {
		t.Fatal(rec.Body.String())
	}
}

// Every page loads the header script, which writes text only and never mutates.
func TestAgentsMarkup(t *testing.T) {
	m := http.NewServeMux()
	Register(m, "")
	rec := httptest.NewRecorder()
	m.ServeHTTP(rec, httptest.NewRequest("GET", "/agents.js", nil))
	script := rec.Body.String()
	for _, want := range []string{"/api/project", "/factory?tab=agents", "aria-current", "/api/version", "engine-version", "updated_source", "'Updated '", "'Binary date '", "'Update unknown'", ".brand-line", ".brand-text"} {
		if rec.Code != http.StatusOK || !strings.Contains(script, want) {
			t.Fatal("agents.js lacks", want)
		}
	}
	for _, banned := range []string{"innerHTML", "POST", "method:", "localStorage", "showModal", "dialog", "/api/agents"} {
		if strings.Contains(script, banned) {
			t.Fatal("agents.js uses", banned)
		}
	}
	// The header link and the Factory tab are the only Agents view.
	for _, want := range []string{`<a id="agents-tab" href="/factory?tab=agents">Agents</a>`, `<a id="settings-tab" href="/factory?tab=settings">Settings</a>`, `id="agents-settings-link" href="/factory?tab=settings"`, "'/api/agents'", "'/api/settings'", "<code>BuilderAccounts</code>", "<code>ReviewAccounts</code>", "<code>MaxBatchSize</code>", "<code>-workers</code>", "<code>mw agents</code>", "<code>mw attention</code>"} {
		if !bytes.Contains(factory, []byte(want)) {
			t.Fatal("factory lacks", want)
		}
	}
	guide, err := os.ReadFile("../guide/page.html")
	if err != nil {
		t.Fatal(err)
	}
	for name, page := range map[string][]byte{"reports": reports, "factory": factory, "guide": guide} {
		head, _, _ := bytes.Cut(page, []byte("</head>"))
		if !bytes.Contains(head, []byte(`<script defer src="/agents.js"></script>`)) || bytes.Contains(page, []byte("MW_PROJECT_NAME")) {
			t.Fatal(name, "lacks the shared header script")
		}
		if bytes.Contains(page, []byte("<small>V3</small>")) || !bytes.Contains(page, []byte(`<span class="brand-text"><span class="brand-line">Mainworks</span></span>`)) {
			t.Fatal(name, "needs the compact two-line brand without a static version tag")
		}
	}
	if bytes.Contains(archiveHTML, []byte("<small>V3</small>")) {
		t.Fatal("archive keeps a static version tag")
	}
}

// Exhausted, stale, missing, ineligible and busy records map to fixed words.
// Private aliases become positional labels and unknown roles are dropped.
func TestAgentRows(t *testing.T) {
	now := time.Date(2026, 12, 17, 12, 0, 0, 0, time.UTC)
	fresh, stale := now.Add(time.Hour), now.Add(-time.Minute)
	health := func(state string, slots int, until time.Time) *AgentHealth {
		return &AgentHealth{State: state, Slots: slots, ValidUntil: until}
	}
	drained := health("available", 2, fresh)
	drained.Exhausted = true
	refused := health("available", 2, fresh)
	refused.Ineligible = true
	busy := health("available", 1, fresh)
	busy.Setup = map[string]AgentSetup{"Builder": {Harness: "claude-code", Model: "opus"}, "Code Reviewer": {Harness: "codex", Model: "/srv/logins/check"}}
	snap := AgentSnapshot{Registry: true, HealthOK: true, Agents: []AgentInput{
		{Alias: "blue", Roles: []string{"Builder"}, Health: health("exhausted", 1, fresh)},
		{Alias: "teal", Roles: []string{"Code Reviewer"}, Health: drained},
		{Alias: "green", Roles: []string{"Builder", "Code Reviewer"}, Health: busy, Active: []int64{9}},
		{Alias: "gold", Roles: []string{"Code Reviewer"}, Health: health("available", 2, stale)},
		{Alias: "ops@example.com", Roles: []string{"Builder", "Owner"}},
		{Alias: "rose", Roles: []string{"Builder"}, Health: health("disabled", 1, fresh)},
		{Alias: "mint", Roles: []string{"Builder"}, Health: health("available", 3, fresh), Active: []int64{12, 4}},
		{Alias: "/srv/logins/build", Roles: []string{"Builder"}, Health: health("exhausted", 1, stale)},
		{Alias: "3f9a1c22d4e5b6a7c8d9", Roles: []string{"Builder"}},
		{Alias: "sky", Roles: []string{"Code Reviewer"}, Health: refused},
	}}
	rows := AgentRows(snap, now)
	want := []string{"blue Exhausted", "teal Exhausted", "green Busy", "gold Unknown", "Agent 5 Unknown", "rose Unavailable", "mint Available", "Agent 8 Unknown", "Agent 9 Unknown", "sky Unavailable"}
	if len(rows) != len(want) {
		t.Fatal(rows)
	}
	for i, r := range rows {
		if got := r.Alias + " " + r.Status; got != want[i] {
			t.Errorf("row %d = %q, want %q", i, got, want[i])
		}
	}
	if r := rows[3]; r.Reason != "Health record expired" || r.Slots != nil || r.ValidUntil == nil || !r.ValidUntil.Equal(stale) {
		t.Fatal("stale health", r)
	}
	if r := rows[4]; r.Reason != "No health record" || !reflect.DeepEqual(r.Roles, []string{"Builder"}) || r.ValidUntil != nil {
		t.Fatal("missing health", r)
	}
	if r := rows[6]; !reflect.DeepEqual(r.Active, []int64{4, 12}) || r.Occupied != 2 || r.Slots == nil || *r.Slots != 3 {
		t.Fatal("occupied slots", r)
	}
	if r := rows[7]; r.Reason != "Health record expired" {
		t.Fatal("stale exhaustion must read as unknown", r)
	}
	if r := rows[0]; r.Reason == "" || r.Slots == nil || *r.Slots != 1 || len(r.Active) != 0 {
		t.Fatal("exhausted", r)
	}
	if r := rows[9]; r.Reason != "Not eligible for its role on this Coordinator" || r.Slots == nil || len(r.Active) != 0 {
		t.Fatal("ineligible", r)
	}
	if r := rows[2]; !reflect.DeepEqual(r.Setup, []RoleSetup{{"Builder", "claude-code", "opus"}, {"Code Reviewer", "codex", ""}}) {
		t.Fatal("setup per role", r.Setup)
	}
	if r := rows[4]; !reflect.DeepEqual(r.Setup, []RoleSetup{{Role: "Builder"}}) {
		t.Fatal("missing setup must read as unknown", r.Setup)
	}
	snap.HealthOK = false
	for _, r := range AgentRows(snap, now) {
		if r.Status != "Unknown" || r.Reason != "Health registry unreadable" {
			t.Fatal("unreadable registry", r)
		}
	}
	if r := AgentRows(snap, now)[2]; r.Setup[0].Harness != "" || r.Setup[1].Model != "" {
		t.Fatal("unreadable registry kept setup", r.Setup)
	}
	snap.Registry, snap.HealthOK = false, true
	if r := AgentRows(snap, now)[0]; r.Status != "Unknown" || r.Reason != "No shared registry configured" {
		t.Fatal("static pool", r)
	}
}

// The endpoint publishes only the row fields and never caches.
func TestAgentListAPI(t *testing.T) {
	m := http.NewServeMux()
	fail := false
	RegisterAgentList(m, func(ctx context.Context) (AgentSnapshot, error) {
		if fail {
			return AgentSnapshot{}, context.DeadlineExceeded
		}
		return AgentSnapshot{Registry: true, HealthOK: true, Agents: []AgentInput{
			{Alias: "ops@example.com", Roles: []string{"Builder"}, Health: &AgentHealth{State: "exhausted", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}, Active: []int64{3}},
		}}, nil
	})
	rec := httptest.NewRecorder()
	m.ServeHTTP(rec, httptest.NewRequest("GET", "/api/agents", nil))
	var got map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &got); err != nil || rec.Header().Get("Cache-Control") != "no-store" || strings.Contains(rec.Body.String(), "example") {
		t.Fatal(err, rec.Body.String())
	}
	if len(got) != 4 || got["registry"] != true || got["health_readable"] != true {
		t.Fatal(got)
	}
	rows, _ := got["agents"].([]any)
	if len(rows) != 1 {
		t.Fatal(got)
	}
	row, _ := rows[0].(map[string]any)
	allowed := map[string]bool{"alias": true, "roles": true, "status": true, "reason": true, "slots": true, "occupied": true, "active": true, "valid_until": true, "setup": true}
	for key := range row {
		if !allowed[key] {
			t.Fatal("unexpected field", key)
		}
	}
	if row["alias"] != "Agent 1" || row["status"] != "Exhausted" {
		t.Fatal(row)
	}
	fail = true
	rec = httptest.NewRecorder()
	m.ServeHTTP(rec, httptest.NewRequest("GET", "/api/agents", nil))
	if rec.Code != http.StatusServiceUnavailable || rec.Header().Get("Cache-Control") != "no-store" {
		t.Fatal(rec.Code)
	}
}

// Settings publish only normalized limits and never cache.
func TestSettingsAPI(t *testing.T) {
	for _, c := range []struct {
		in   Settings
		want string
	}{
		{Settings{ReleaseStrategy: "/srv/private", MaxBatchSize: 8, AssignmentSeconds: 600, LeaseSeconds: 630, SingleMergeWriter: true},
			`{"release_strategy":"individual","max_batch_size":1,"assignment_seconds":600,"lease_seconds":630,"machines":false,"test_lanes":1,"single_merge_writer":true,"independent_review":false,"lead_planner":false,"lead_follow_up":false,"lead_qa_investigation":false,"interactive_qa":false,"interactive_steps":0,"interactive_minutes":0,"test_slots":0}`},
		{Settings{ReleaseStrategy: "adaptive", MaxBatchSize: 40, AssignmentSeconds: -1, LeaseSeconds: 90, Machines: true, SingleMergeWriter: true, IndependentReview: true, LeadPlanner: true, LeadFollowUp: true, LeadQA: true, InteractiveQA: true, InteractiveSteps: 20, InteractiveMinutes: -1},
			`{"release_strategy":"adaptive","max_batch_size":16,"assignment_seconds":0,"lease_seconds":90,"machines":true,"test_lanes":1,"single_merge_writer":true,"independent_review":true,"lead_planner":true,"lead_follow_up":true,"lead_qa_investigation":true,"interactive_qa":true,"interactive_steps":20,"interactive_minutes":0,"test_slots":0}`},
		// An effective count passes through; anything outside 1 to 16 stays
		// zero, the fault value, instead of being clamped to a default.
		{Settings{MaxBatchSize: 2, AssignmentSeconds: 60, LeaseSeconds: 60, InteractiveQA: true, InteractiveSteps: 8, InteractiveMinutes: 10, TestSlots: 4},
			`{"release_strategy":"individual","max_batch_size":1,"assignment_seconds":60,"lease_seconds":60,"machines":false,"test_lanes":1,"single_merge_writer":false,"independent_review":false,"lead_planner":false,"lead_follow_up":false,"lead_qa_investigation":false,"interactive_qa":true,"interactive_steps":8,"interactive_minutes":10,"test_slots":4}`},
		{Settings{MaxBatchSize: 2, AssignmentSeconds: 60, LeaseSeconds: 60, TestSlots: 99},
			`{"release_strategy":"individual","max_batch_size":1,"assignment_seconds":60,"lease_seconds":60,"machines":false,"test_lanes":1,"single_merge_writer":false,"independent_review":false,"lead_planner":false,"lead_follow_up":false,"lead_qa_investigation":false,"interactive_qa":false,"interactive_steps":0,"interactive_minutes":0,"test_slots":0}`},
		{Settings{MaxBatchSize: 2, AssignmentSeconds: 60, LeaseSeconds: 60, TestSlots: -3},
			`{"release_strategy":"individual","max_batch_size":1,"assignment_seconds":60,"lease_seconds":60,"machines":false,"test_lanes":1,"single_merge_writer":false,"independent_review":false,"lead_planner":false,"lead_follow_up":false,"lead_qa_investigation":false,"interactive_qa":false,"interactive_steps":0,"interactive_minutes":0,"test_slots":0}`},
		{Settings{ReleaseStrategy: "adaptive", MaxBatchSize: 4, TestLanes: 40},
			`{"release_strategy":"adaptive","max_batch_size":4,"assignment_seconds":0,"lease_seconds":0,"machines":false,"test_lanes":16,"single_merge_writer":false,"independent_review":false,"lead_planner":false,"lead_follow_up":false,"lead_qa_investigation":false,"interactive_qa":false,"interactive_steps":0,"interactive_minutes":0,"test_slots":0}`},
	} {
		m := http.NewServeMux()
		RegisterSettings(m, c.in)
		rec := httptest.NewRecorder()
		m.ServeHTTP(rec, httptest.NewRequest("GET", "/api/settings", nil))
		if rec.Code != http.StatusOK || rec.Header().Get("Cache-Control") != "no-store" || rec.Body.String() != c.want {
			t.Fatal(rec.Code, rec.Body.String())
		}
	}
}

func TestUnavailableProbeDoesNotImplyRoleLoss(t *testing.T) {
	now := time.Now()
	rows := AgentRows(AgentSnapshot{Registry: true, HealthOK: true, Agents: []AgentInput{
		{Alias: "review", Roles: []string{"Code Reviewer"}, Health: &AgentHealth{State: "unavailable", Ineligible: true, ValidUntil: now.Add(time.Minute)}},
		{Alias: "build", Roles: []string{"Builder"}, Health: &AgentHealth{State: "unavailable", Slots: 10, ValidUntil: now.Add(time.Minute)}, Active: []int64{7}},
	}}, now)
	if r := rows[0]; r.Status != "Unavailable" || r.Slots != nil || !strings.Contains(r.Reason, "account check") {
		t.Fatal(r)
	}
	if r := rows[1]; r.Status != "Unavailable" || r.Slots == nil || *r.Slots != 10 || r.Occupied != 1 || !strings.Contains(r.Reason, "assigned") {
		t.Fatal(r)
	}
}
