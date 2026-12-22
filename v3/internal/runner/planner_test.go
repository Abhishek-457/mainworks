package runner

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestPlannerValidationAndPolicy(t *testing.T) {
	base := Project{Repo: "/srv/project/repo.git", Seconds: 60, Builder: "true", TestRunner: "true",
		Review: "true", Validate: "true", Deploy: "true", Live: "true"}
	write := func(p Project) string {
		t.Helper()
		path := filepath.Join(t.TempDir(), "project.json")
		b, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
		return path
	}
	// A valid Planner loads and binds into the policy like LeadFollowUp.
	p := base
	p.Planner = "/opt/mainworks/lead/plan"
	p.LeadFollowUp = "/opt/mainworks/lead/follow-up"
	loaded, key, err := Load(write(p))
	if err != nil {
		t.Fatal(err)
	}
	if loaded.Planner != p.Planner {
		t.Fatal("Planner not loaded")
	}
	if key != loaded.policyKey() {
		t.Fatal("key mismatch")
	}
	noPlanner := base
	_, keyNoPlanner, err := Load(write(noPlanner))
	if err != nil {
		t.Fatal(err)
	}
	if keyNoPlanner == key {
		t.Fatal("adding the Planner must change the bound policy")
	}
	p2 := p
	p2.Planner = "/opt/mainworks/lead/other"
	_, keyOther, err := Load(write(p2))
	if err != nil {
		t.Fatal(err)
	}
	if keyOther == key {
		t.Fatal("a different planner must change the bound policy")
	}
	for _, bad := range []string{"relative/plan", "/opt/./plan", "/opt/../plan"} {
		q := base
		q.Planner = bad
		if _, _, err := Load(write(q)); err == nil || !strings.Contains(err.Error(), "Planner") {
			t.Fatalf("accepted invalid Planner %q: %v", bad, err)
		}
	}
	q := base
	q.LeadFollowUp = "relative/follow-up"
	if _, _, err := Load(write(q)); err == nil {
		t.Fatal("accepted relative LeadFollowUp")
	}
	// Manual projects without any Lead setup keep working.
	if _, _, err := Load(write(base)); err != nil {
		t.Fatal(err)
	}
}

func TestPlannerPathPrecedence(t *testing.T) {
	p := Project{}
	if got := p.PlannerPath("/usr/bin/env-planner"); got != "/usr/bin/env-planner" {
		t.Fatal("MW_PLANNER compatibility fallback lost:", got)
	}
	if got := p.PlannerPath(""); got != "" {
		t.Fatal("unexpected planner", got)
	}
	p.Planner = "/opt/mainworks/lead/plan"
	if got := p.PlannerPath("/usr/bin/env-planner"); got != p.Planner {
		t.Fatal("project setting must win over MW_PLANNER, got", got)
	}
}

// The environment fallback must reject values mw goal rejects, so the
// dashboard and the goal command always agree on the effective planner.
func TestPlannerPathRejectsUncleanEnv(t *testing.T) {
	p := Project{}
	for _, bad := range []string{"relative/plan", "/opt/./plan", "/opt/../plan", " ", "/opt/plan/"} {
		if got := p.PlannerPath(bad); got != "" {
			t.Fatalf("PlannerPath accepted invalid MW_PLANNER %q, got %q", bad, got)
		}
	}
}
