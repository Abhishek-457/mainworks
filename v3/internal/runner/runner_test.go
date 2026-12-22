package runner

import (
	"context"
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func TestDelivery(t *testing.T) {
	url := pgtest.URL(t)
	ctx := context.Background()
	root := filepath.Join(t.TempDir(), "pilot")
	run := func(cmd string, args ...string) string {
		t.Helper()
		out, err := exec.Command(cmd, args...).CombinedOutput()
		if err != nil {
			t.Fatalf("%s %s %v", cmd, out, err)
		}
		return strings.TrimSpace(string(out))
	}
	run("python3", "../../demo/setup.py", root)
	p, key, err := Load(filepath.Join(root, "project.json"))
	if err != nil {
		t.Fatal(err)
	}
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	ids, err := s.Plan(ctx, "Invoice access", []ledger.Brief{{Title: "Invoice", Criteria: "Bob must not see Alice's invoice", Feature: 4, Proofs: []string{"Alice", "Bob"}}})
	if err != nil {
		t.Fatal(err)
	}
	base, err := gitops.Base(ctx, p.Repo)
	if err != nil {
		t.Fatal(err)
	}
	step := func(project Project, outcome, stage string) ledger.Work {
		t.Helper()
		r, err := project.Step(ctx, s, ids[0])
		if err != nil || r.Outcome != outcome {
			t.Fatalf("%v %+v", err, r)
		}
		st, err := s.State(ctx)
		if err != nil || len(st.Work) != 1 || st.Work[0].Stage != stage {
			t.Fatalf("%v %+v", err, st.Work)
		}
		return st.Work[0]
	}
	p.Review = `grep -Fq "$MW_REVISION" "$MW_TEST_REPORT" || exit 1
` + p.Review
	step(p, "passed", "queued")
	outage := p
	outage.TestRunner = "exit 75"
	step(outage, "retry", "queued")
	ready := step(p, "passed", "review")
	p.ReviewAccounts = []string{"blue", "green"}
	unavailable := p
	unavailable.Review = "echo $MW_ACCOUNT; exit 75"
	interrupted := step(unavailable, "retry", "review")
	if ready.Candidate != interrupted.Candidate || !strings.Contains(interrupted.Reason, "Account ") {
		t.Fatal("lost candidate or attribution")
	}
	retry := p
	retry.Review = `test -n "$MW_ACCOUNT" && ! echo "$MW_REASON" | grep -Fq "Account $MW_ACCOUNT" || exit 1
` + p.Review
	step(retry, "passed", "validation")
	failure := step(p, "failed", "rework")
	if !strings.Contains(failure.Reason, "Bob 200") {
		t.Fatal(failure.Reason)
	}
	for _, role := range []string{"verify", "review"} {
		broken := p
		if role == "verify" {
			broken.TestRunner = "exit 1"
		} else {
			broken.Review = `test -z "${MW_PREVIOUS_REVIEW-}" && echo "missing ownership check"; exit 1`
		}
		step(p, "passed", "queued")
		if role == "review" {
			step(p, "passed", "review")
		}
		step(broken, "failed", "rework")
		if role == "review" {
			p.Review = `grep -Fq "missing ownership check" "$MW_PREVIOUS_REVIEW" || exit 1
` + p.Review
		}
	}
	if got, _ := gitops.Base(ctx, p.Repo); got != base {
		t.Fatal("rejected change moved main")
	}
	step(p, "passed", "queued")
	step(p, "passed", "review")
	step(p, "passed", "validation")
	outage.Validate = `true`
	step(outage, "retry", "validation")
	outage.Validate = `printf '{"revision":"%s","environment":"candidate","passed":{"Alice":"HTTP 200"}}' "$MW_REVISION" > "$MW_EVIDENCE"`
	step(outage, "retry", "validation")
	old := step(p, "passed", "approved")
	seed := filepath.Join(root, "seed")
	run("git", "-C", seed, "-c", "user.email=test@localhost", "-c", "user.name=Test", "commit", "--allow-empty", "-qm", "Competing change")
	run("git", "-C", seed, "push", p.Repo, "main")
	step(p, "base-moved", "queued")
	fresh := step(p, "passed", "review")
	if fresh.Candidate == old.Candidate || fresh.Base == old.Base {
		t.Fatal("stale approval")
	}
	step(p, "passed", "validation")
	step(p, "passed", "approved")
	step(p, "passed", "merged")
	outage = p
	outage.Deploy = "exit 1"
	step(outage, "retry", "merged")
	step(p, "passed", "released")
	outage.Live = "exit 1"
	step(outage, "failed", "released")
	outage.Live = p.Live + `
sed -i 's/"live"/"candidate"/' "$MW_EVIDENCE"`
	step(outage, "retry", "released")
	step(p, "passed", "live")
	private, tag, err := s.Dashboard(ctx, false, "")
	if err != nil {
		t.Fatal(err)
	}
	var public []string
	for _, event := range private.Events {
		if event.Actor == "Validator" && (event.Action == "failed" || event.Action == "retry" || event.Action == "passed") && event.Revision == "" {
			t.Fatal("missing validation revision")
		}
		if event.Evidence != nil && event.Revision == fresh.Candidate {
			public = append(public, fmt.Sprintf("%d:%s:Bob", event.ID, event.Revision))
		}
	}
	visible, newTag, err := s.Dashboard(ctx, false, tag, public...)
	if err != nil || tag == newTag || len(visible.Events) != len(private.Events) {
		t.Fatal("observation policy did not invalidate cache", err)
	}
	for i, view := range []ledger.State{private, visible} {
		seen := map[string]bool{}
		for _, e := range view.Events {
			if receipt := e.Evidence; receipt != nil {
				if (receipt.Revision != fresh.Candidate && receipt.Revision != old.Candidate) || receipt.Passed["Alice"] != "" || e.Detail != "" {
					t.Fatal("wrong revision or private observation exposed")
				}
				if receipt.Passed["Bob"] != "" {
					if receipt.Revision != fresh.Candidate {
						t.Fatal("observation from a different receipt exposed")
					}
					seen[receipt.Environment] = true
				}
			}
		}
		if i == 1 {
			if !seen["candidate"] || !seen["live"] {
				t.Fatal("missing receipt")
			}
		} else if len(seen) > 0 {
			t.Fatal("unexpected observation")
		}
	}
	snapshot, _, err := s.Dashboard(ctx, true, "")
	if err != nil || len(snapshot.Work) != 1 || snapshot.Work[0].Stage != "live" || len(snapshot.Events) == 0 || snapshot.Events[len(snapshot.Events)-1].Stage != "live" {
		t.Fatal(err, snapshot)
	}
	for _, e := range snapshot.Events {
		if e.Detail != "" {
			t.Fatal("raw runner output in dashboard")
		}
	}
	if got, _ := gitops.Base(ctx, p.Repo); got != fresh.Candidate {
		t.Fatal("wrong main")
	}
}

func TestLiveRepairTags(t *testing.T) {
	url := pgtest.URL(t)
	for _, mode := range []string{"local", "remote", "rehearsal"} {
		remote := mode == "remote"
		t.Run(mode, func(t *testing.T) {
			if mode == "rehearsal" {
				requireSandbox(t)
			}
			ctx := t.Context()
			p, key := fixture(t)
			repo := p.Repo
			if remote {
				p.Remote = filepath.Join(t.TempDir(), "server.git")
				if out, e := exec.Command("git", "clone", "--bare", "--no-local", repo, p.Remote).CombinedOutput(); e != nil {
					t.Fatal(string(out), e)
				}
				repo = p.Remote
			}
			s, err := ledger.Open(ctx, url, key)
			if err != nil {
				t.Fatal(err)
			}
			defer s.Close()
			s.RepairLive = true
			s.RequiredProofs = []string{"Alice", "Bob"}
			var w ledger.Work
			if mode == "rehearsal" {
				base, e := p.Base(ctx)
				if e != nil {
					t.Fatal(e)
				}
				ids, e := s.Rehearse(ctx, "trial", ledger.Brief{Title: "invoice", Criteria: "private", Priority: 1}, "", base, "demo")
				if e != nil {
					t.Fatal(e)
				}
				w.ID = ids[0]
			} else {
				w, err = s.Create(ctx, "invoice", "private", 0, 1)
			}
			if err != nil {
				t.Fatal(err)
			}
			step := func(outcome, stage string) ledger.Work {
				t.Helper()
				r, e := p.Automatic(ctx, s, w.ID)
				got, readErr := s.Preview(ctx, w.ID)
				if e != nil || readErr != nil || r.Outcome != outcome || got.Stage != stage {
					t.Fatalf("%v %v %+v %s", e, readErr, r, got.Stage)
				}
				return got
			}
			// The demo's initial candidate deliberately fails its access check.
			for _, stage := range []string{"queued", "review", "validation"} {
				step("passed", stage)
			}
			step("failed", "rework")
			publish := func() string {
				for _, stage := range []string{"queued", "review", "validation", "approved", "merged"} {
					step("passed", stage)
				}
				return step("passed", "released").Candidate
			}
			original := publish()
			live := p.Live
			p.Live = "exit 1"
			step("failed", "rework")
			p.Live = live
			p.Builder = `echo '# repaired' >> invoice.py
git -c user.name=Builder -c user.email=builder@localhost commit -qam repair`
			repair := publish()
			step("passed", "live")
			if original == repair {
				t.Fatal("same release")
			}
			for suffix, want := range map[string]string{"": original, "-repair-1": repair} {
				tag := fmt.Sprintf("refs/tags/mw-%d%s", w.ID, suffix)
				out, e := exec.Command("git", "-C", repo, "rev-parse", tag).Output()
				if e != nil || strings.TrimSpace(string(out)) != want {
					t.Fatal(tag, string(out), e)
				}
			}
		})
	}
}
