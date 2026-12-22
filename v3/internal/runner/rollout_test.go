package runner

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
)

func TestRollout(t *testing.T) {
	p, _ := fixture(t)
	ctx := t.Context()
	first, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	seed := filepath.Join(filepath.Dir(p.Repo), "seed")
	cmd := exec.Command("git", "-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "new revision")
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("%s %v", out, err)
	}
	second, err := gitops.Submit(ctx, p.Repo, seed, first)
	if err != nil {
		t.Fatal(err)
	}

	active := filepath.Join(filepath.Dir(p.Repo), "active")
	observe := "cat " + active + ` > "$MW_OBSERVED_REVISION"`
	deploy := "git rev-parse HEAD > " + active + "\n" + observe
	step := func(stage, revision, script string, pass bool) ledger.Result {
		t.Helper()
		id := int64(1)
		if revision == second {
			id = 2
		}
		a := ledger.Assignment{Work: ledger.Work{ID: id, Stage: stage, Candidate: revision}}
		p.Deploy, p.Live = script, script
		r := ledger.Result{Outcome: "retry"}
		err := p.execute(ctx, a, &r)
		if (err == nil) != pass {
			t.Fatalf("%s %s: %v %+v", stage, revision, err, r)
		}
		return r
	}
	step("merged", second, deploy, false)
	if _, err = os.Stat(active); !os.IsNotExist(err) {
		t.Fatal("unlanded revision reached deployment")
	}
	step("merged", first, deploy, true)
	if err = gitops.Publish(ctx, p.Repo, first, second); err != nil {
		t.Fatal(err)
	}

	t.Run("inherited production tag", func(t *testing.T) {
		source := filepath.Join(t.TempDir(), "source.git")
		if err := NewMirror(p.Repo, source); err != nil {
			t.Fatal(err)
		}
		if err := gitops.Release(ctx, source, first, "mw-2"); err != nil {
			t.Fatal(err)
		}
		trial := p
		trial.Repo = filepath.Join(t.TempDir(), "rehearsal.git")
		if err := NewMirror(source, trial.Repo); err != nil {
			t.Fatal(err)
		}
		trial.RehearsalChecks = map[string]string{"build": "true"}
		trial.Deploy = deploy
		a := ledger.Assignment{Work: ledger.Work{ID: 2, Stage: "merged", Candidate: second}}
		if err := trial.execute(ctx, a, &ledger.Result{}); err != nil {
			t.Fatal(err)
		}
		for tag, want := range map[string]string{"mw-2": first, "rehearsal/" + second + "/mw-2": second} {
			got, e := exec.Command("git", "-C", trial.Repo, "rev-parse", "refs/tags/"+tag).Output()
			if e != nil || strings.TrimSpace(string(got)) != want {
				t.Fatal(tag, e)
			}
		}
	})

	// Crash after activation and before the release tag or ledger receipt.
	step("merged", second, deploy+"\nkill -KILL $$", false)
	step("merged", first, deploy, false)
	if got, err := os.ReadFile(active); err != nil || strings.TrimSpace(string(got)) != second {
		t.Fatal("rolled active copy back")
	}
	step("merged", second, "true", false)
	step("merged", second, `echo stale > "$MW_OBSERVED_REVISION"`, false)
	if exec.Command("git", "-C", p.Repo, "rev-parse", "--verify", "refs/tags/mw-2").Run() == nil {
		t.Fatal("tag created before deployment was observed")
	}
	step("merged", second, deploy, true)
	step("merged", second, deploy, true)
	if got, err := exec.Command("git", "-C", p.Repo, "rev-parse", "--verify", "refs/tags/mw-2").Output(); err != nil || strings.TrimSpace(string(got)) != second {
		t.Fatal("missing release tag")
	}
	if r := step("released", first, observe, false); r.Outcome != "failed" {
		t.Fatal("stale live check must fail")
	}
	step("released", second, "true", false)
	step("released", second, observe, true)
}
