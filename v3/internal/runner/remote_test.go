package runner

import (
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"reflect"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

func TestRemotePolicy(t *testing.T) {
	path := filepath.Join(t.TempDir(), "project.json")
	// Exact bytes hashed by the original local policy, including Verifier.
	legacy := `{"Repo":"/mirror","Builder":"b","Verifier":"t","Review":"r","Validate":"v","Deploy":"d","Live":"l","Seconds":10}`
	load := func(config string) (Project, string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(config), 0600); err != nil {
			t.Fatal(err)
		}
		p, key, err := Load(path)
		if err != nil {
			t.Fatal(err)
		}
		return p, key
	}
	p, local := load(legacy)
	if local != fmt.Sprintf("%x", sha256.Sum256([]byte(legacy))) {
		t.Fatal("local policy changed")
	}
	keys := map[string]bool{local: true}
	for _, target := range []string{"/first.git", "/second.git"} {
		p.Remote = target
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		got, key := load(string(data))
		if !reflect.DeepEqual(got, p) || keys[key] {
			t.Fatal("remote missing from policy")
		}
		keys[key] = true
	}
	for _, target := range []string{"origin", "/mirror", "https://example.invalid/r"} {
		p.Remote = target
		data, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, data, 0600); err != nil {
			t.Fatal(err)
		}
		if _, _, err = Load(path); err == nil {
			t.Fatalf("accepted %q", target)
		}
	}
}

func TestRemoteApproval(t *testing.T) {
	ctx := t.Context()
	p, _ := fixture(t)
	p.Remote = filepath.Join(t.TempDir(), "remote.git")
	if out, err := exec.Command("git", "clone", "--bare", "--no-local", p.Repo, p.Remote).CombinedOutput(); err != nil {
		t.Fatalf("%s %v", out, err)
	}
	base, err := p.Base(ctx)
	if err != nil {
		t.Fatal(err)
	}
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	change := func(repo, file string) string {
		t.Helper()
		if err := os.WriteFile(filepath.Join(seed, file), []byte(file), 0600); err != nil {
			t.Fatal(err)
		}
		for _, args := range [][]string{{"add", file}, {"-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "-qm", file}} {
			if out, err := exec.Command("git", append([]string{"-C", seed}, args...)...).CombinedOutput(); err != nil {
				t.Fatalf("%s %v", out, err)
			}
		}
		id, err := gitops.Submit(ctx, repo, seed, base)
		if err != nil {
			t.Fatal(err)
		}
		return id
	}
	first := change(p.Remote, "one")
	head := change(p.Repo, "two")
	if err = gitops.Publish(ctx, p.Remote, base, first); err != nil {
		t.Fatal(err)
	}
	a := ledger.Assignment{Work: ledger.Work{Stage: "approved", Base: base, Head: head, Candidate: head}}
	var r ledger.Result
	if err = p.execute(ctx, a, &r); !errors.Is(err, gitops.ErrStaleBase) || r.Outcome != "base-moved" {
		t.Fatalf("stale approval: %v %+v", err, r)
	}
	a.Stage = "verifying"
	p.TestRunner = `test -f one && test -f two && test "$(git rev-parse HEAD)" = "$MW_REVISION"`
	if err = p.execute(ctx, a, &r); err != nil || r.Base != first || r.Candidate != head {
		t.Fatalf("verification: %v %+v", err, r)
	}
	if tip, err := gitops.Base(ctx, p.Remote); err != nil || tip != first {
		t.Fatalf("premature publication %s %v", tip, err)
	}
	a.Stage, a.Base, a.Candidate = "approved", r.Base, r.Candidate
	for range 2 {
		if err = p.execute(ctx, a, &r); err != nil {
			t.Fatal(err)
		}
	}
	for _, repo := range []string{p.Remote, p.Repo} {
		if tip, err := gitops.Base(ctx, repo); err != nil || tip != head {
			t.Fatalf("publication %s %v", tip, err)
		}
	}
	a.Stage, a.ID = "merged", 1
	p.Deploy = "true"
	if err = p.execute(ctx, a, &r); err == nil {
		t.Fatal("release succeeded without a deployment observation")
	}
	tag := func(repo string) string {
		t.Helper()
		out, err := exec.Command("git", "-C", repo, "tag", "--list", "--points-at", head).Output()
		if err != nil {
			t.Fatal(err)
		}
		return string(out)
	}
	if tag(p.Remote) != "" || tag(p.Repo) != "" {
		t.Fatal("tag created before deployment observation")
	}
	p.Deploy = `git rev-parse HEAD > "$MW_OBSERVED_REVISION"`
	if err = p.execute(ctx, a, &r); err != nil {
		t.Fatal(err)
	}
	if tag(p.Remote) != "mw-1\n" || tag(p.Repo) != "mw-1\n" {
		t.Fatal("observed deployment did not tag the publication target and mirror")
	}
	a.Stage = "approved"
	if err = os.Rename(p.Remote, p.Remote+".offline"); err != nil {
		t.Fatal(err)
	}
	r = ledger.Result{Outcome: "retry"}
	if err = p.execute(ctx, a, &r); err == nil || r.Outcome != "retry" {
		t.Fatal("trusted cached main while remote unavailable")
	}
}
