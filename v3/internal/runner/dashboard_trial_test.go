package runner

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
)

// Run against an operator-selected bare mirror whose main is serving the pilot.
func TestDashboardProducerTrial(t *testing.T) {
	repo := os.Getenv("MW_DASHBOARD_TRIAL_REPO")
	if repo == "" {
		t.Skip("requires a running V3 pilot and a matching bare mirror")
	}
	p := Project{Repo: repo, ScenarioProducer: os.Getenv("MW_DASHBOARD_TRIAL_PRODUCER")}
	head, err := p.Base(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	check := func(stage, sha, proof string) error {
		a := ledger.Assignment{Work: ledger.Work{Stage: stage, Candidate: sha, Proofs: []string{proof}}}
		var result ledger.Result
		e, err := p.protectedEvidence(t.Context(), a, &result)
		if err != nil {
			return fmt.Errorf("%w %s", err, result.Detail)
		}
		return a.CheckEvidence(e)
	}
	for _, stage := range []string{"validation", "released"} {
		if err := check(stage, head, "dashboard-http"); err != nil {
			t.Fatalf("%s %s: %v", stage, head, err)
		}
	}
	if err := check("released", strings.Repeat("0", 40), "dashboard-http"); err == nil || !strings.Contains(err.Error(), "Unexpected dashboard revision") {
		t.Fatalf("expected a revision mismatch, got %v", err)
	}
	if err := check("released", head, "e2e:undeclared"); err == nil {
		t.Fatal("accepted unrelated requirement")
	}

	// A separate local commit attempts to write to the read-only input and
	// receipt locations. If any write succeeds the app refuses to serve.
	clone := filepath.Join(t.TempDir(), "tree")
	git := func(args ...string) string {
		t.Helper()
		b, err := exec.CommandContext(t.Context(), "git", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v %s", err, b)
		}
		return strings.TrimSpace(string(b))
	}
	git("clone", "-q", "--no-local", repo, clone)
	src := `package main
import "os"
func init(){
    if os.Getenv("MW_EVIDENCE")!="" || os.Getenv("MW_PROOFS")!="" {panic("producer inputs exposed")}
    for _,name:=range []string{"/src/attempt","/observer","/evidence.json","/proc/1/root/observer"} {
        if os.WriteFile(name,[]byte("attempt"),0600)==nil{panic(name)}
    }
}
`
	if err := os.WriteFile(filepath.Join(clone, "cmd/mw/boundary.go"), []byte(src), 0600); err != nil {
		t.Fatal(err)
	}
	git("-C", clone, "add", "cmd/mw/boundary.go")
	git("-C", clone, "-c", "user.name=Trial", "-c", "user.email=trial@localhost", "commit", "-qm", "Check sandbox boundary")
	p.Repo = clone + ".git"
	git("clone", "--bare", "-q", "--no-local", clone, p.Repo)
	if err := check("validation", git("-C", clone, "rev-parse", "HEAD"), "dashboard-http"); err != nil {
		t.Fatal(err)
	}
}
