package runner

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func fixture(t *testing.T) (Project, string) {
	t.Helper()
	root := filepath.Join(t.TempDir(), "pilot")
	if out, err := exec.Command("python3", "../../demo/setup.py", root).CombinedOutput(); err != nil {
		t.Fatalf("%s: %v", out, err)
	}
	p, key, err := Load(filepath.Join(root, "project.json"))
	if err != nil {
		t.Fatal(err)
	}
	return p, key
}

func TestRecovery(t *testing.T) {
	for _, tc := range []struct{ name, stop string }{
		{"credits", "exit 75"},
		{"crash", "kill -KILL $$"},
		{"timeout", "sleep 30"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			p, _ := fixture(t)
			a := ledger.Assignment{Work: ledger.Work{ID: 7, Title: "Download", Criteria: "Deny Bob", Stage: "building", Reason: "Repair negative test"}}
			p.Builder = `rm README
mkdir src
echo first > src/one
git add -A
git -c user.email=test@local -c user.name=test commit -qm first
echo second > src/two
chmod +x src/two
echo ignored > .gitignore
echo private > ignored
echo private > .env.local
echo private > src/foo.key
echo 'token=not-a-real-token' > notes
echo private > .git/hooks/custom
git config builder.private yes
echo private > "$HOME/account"
ln -s .env.local alias
` + tc.stop
			ctx, cancel := context.WithTimeout(t.Context(), time.Second)
			defer cancel()
			r := ledger.Result{Outcome: "retry"}
			if err := p.execute(ctx, a, &r); err == nil || r.Outcome != "retry" {
				t.Fatalf("expected retry, got %v %+v", err, r)
			}
			root := p.recovery(a.ID)
			if _, err := os.Stat(filepath.Join(root, "tree")); !errors.Is(err, os.ErrNotExist) {
				t.Fatalf("retained workspace: %v", err)
			}
			b, err := os.ReadFile(filepath.Join(root, "checkpoint.json"))
			if err != nil {
				t.Fatal(err)
			}
			var c checkpoint
			if err = json.Unmarshal(b, &c); err != nil || c.Active || len(c.Edits) != 4 {
				t.Fatalf("unexpected checkpoint: %s, %v", b, err)
			}
			if c.Reason != "Repair negative test" {
				t.Fatalf("checkpoint lost the repair instruction: %q", c.Reason)
			}
			// The resumed Builder receives the failure summary ahead of the
			// original repair instruction, never the interruption notice that
			// triggered the retry.
			want := builderReason(c.Reason)
			if !strings.HasPrefix(want, "Failure summary\n") || !strings.HasSuffix(want, diagnosticsMarker+"Repair negative test") {
				t.Fatalf("unexpected Builder reason %q", want)
			}
			a.Reason = "Retry after interruption"
			a.Epoch++
			p.Builder = `test "$MW_RESUMED" = 1
test "$MW_TITLE" = Download && test "$MW_CRITERIA" = "Deny Bob"
test "$MW_REASON" = ` + testShellQuote(want) + `
case "$MW_REASON" in *"Retry after interruption"*) exit 1;; esac
test "$(cat src/one)" = first
test "$(cat src/two)" = second
test -x src/two
for f in README .env.local ignored src/foo.key notes .git/hooks/custom "$HOME/account" alias; do test ! -e "$f" && test ! -L "$f" || exit 1; done
test -z "$(git config --get builder.private)"
git add -A
git -c user.email=test@local -c user.name=test commit -qm resumed`
			if err = p.execute(t.Context(), a, &r); err != nil {
				t.Fatalf("resume failed %v: %s", err, r.Detail)
			}
			if got, err := gitops.Base(t.Context(), p.Repo); err != nil || got != r.Base || r.Head == r.Base {
				t.Fatalf("main changed or submission missing: %v", err)
			}
		})
	}
}

func TestLostCoordinator(t *testing.T) {
	p, _ := fixture(t)
	ctx := t.Context()
	a := ledger.Assignment{Work: ledger.Work{ID: 17, Title: "Download", Stage: "building"}}
	a.RehearsalBase = "stale"
	if _, _, err := p.prepare(ctx, a); err == nil {
		t.Fatal("accepted stale rehearsal")
	}
	a.RehearsalBase = ""
	c, _, err := p.prepare(ctx, a)
	if err != nil {
		t.Fatal(err)
	}
	root := p.recovery(a.ID)
	file := filepath.Join(root, "tree", "README")
	if err = os.WriteFile(file, []byte("partial edit"), 0600); err != nil {
		t.Fatal(err)
	}
	// Simulate a new assignment after the active process vanished without cleanup.
	a.Epoch++
	got, resumed, err := p.prepare(ctx, a)
	if err != nil || !resumed || c.Base != got.Base {
		t.Fatalf("%v %v %+v", err, resumed, got)
	}
	if data, err := os.ReadFile(file); err != nil || string(data) != "partial edit" {
		t.Fatalf("edit lost %s %v", data, err)
	}
}

func TestAccountPolicy(t *testing.T) {
	p, key := fixture(t)
	path := filepath.Join(t.TempDir(), "pool.json")
	for _, aliases := range [][]string{{"primary", "spare"}, {"primary", "primary"}, {"bad alias"}} {
		p.BuilderAccounts = aliases
		b, err := json.Marshal(p)
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(path, b, 0600); err != nil {
			t.Fatal(err)
		}
		_, next, err := Load(path)
		if aliases[len(aliases)-1] == "spare" {
			if err != nil || next == key {
				t.Fatal("account choices missing from policy", err)
			}
		} else if err == nil {
			t.Fatal("invalid pool accepted")
		}
	}
}

// Builder failover: the account that built an item is preferred for its
// rework, but when it is unavailable at resume a different eligible Builder
// continues from the saved edits. Neither Builder may review the result; a
// separate independent reviewer must.
func TestAcceptedHandoff(t *testing.T) {
	url := pgtest.URL(t)
	p, key := fixture(t)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	w, err := s.Create(ctx, "Retry", "Resume before submitting", 1, 1)
	if err != nil {
		t.Fatal(err)
	}
	p.BuilderAccounts = []string{"first", "second"}
	p.ReviewAccounts = []string{"first", "second", "third"}
	p.Registry = filepath.Join(t.TempDir(), "accounts.json")
	host, _ := os.Hostname()
	ready := Account{Host: host, Roles: []string{"worker", "reviewer"}, State: "available", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	spent := ready
	spent.State = "exhausted"
	publish := func(first, second, third Account) {
		t.Helper()
		data, err := json.Marshal(map[string]Account{"first": first, "second": second, "third": third})
		if err != nil {
			t.Fatal(err)
		}
		if err = os.WriteFile(p.Registry, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	p.Builder = `set -eu
if test -z "${MW_RESUMED:-}"; then test "$MW_ACCOUNT" = first; echo "$MW_ACCOUNT" > work; exit 75; fi
test "$MW_ACCOUNT" = second
test "$(cat work)" = first
git add work
git -c user.email=test@local -c user.name=test commit -qm resumed`
	p.TestRunner = `test "$(cat work)" = first`
	p.Review = `test "$MW_ACCOUNT" = third || exit 1
test "$(cat work)" = first || exit 1`
	step := func(outcome, stage string) ledger.Work {
		t.Helper()
		r, err := p.Step(ctx, s, w.ID)
		if err != nil || r.Outcome != outcome {
			t.Fatalf("%v: %+v", err, r)
		}
		got, err := s.Preview(ctx, w.ID)
		if err != nil || got.Stage != stage {
			t.Fatalf("%v %+v", err, got)
		}
		return got
	}

	// Only the first Builder is available. It edits and is interrupted.
	publish(ready, spent, ready)
	interrupted := step("retry", "rework")
	if !slices.Equal(interrupted.Builders, []string{"first"}) {
		t.Fatalf("first Builder not recorded: %v", interrupted.Builders)
	}
	var c checkpoint
	b, err := os.ReadFile(filepath.Join(p.recovery(w.ID), "checkpoint.json"))
	if err == nil {
		err = json.Unmarshal(b, &c)
	}
	if err != nil || c.Active || len(c.Edits) != 1 || c.Edits[0].Name != "work" || string(c.Edits[0].Data) != "first\n" {
		t.Fatalf("edits not saved: %s %v", b, err)
	}

	// The first account is spent at resume. The prior-Builder preference in
	// candidates falls over to the other eligible Builder, which resumes
	// the saved edits and submits.
	publish(spent, ready, ready)
	submitted := step("passed", "queued")
	if !slices.Equal(submitted.Builders, []string{"first", "second"}) || submitted.Head == "" {
		t.Fatalf("failover not recorded: %+v", submitted)
	}
	if _, err = os.Stat(p.recovery(w.ID)); !errors.Is(err, os.ErrNotExist) {
		t.Fatalf("checkpoint left behind: %v", err)
	}
	if slot, err := p.reserveCurrent("second", ready); err != nil || slot == nil {
		t.Fatal("Builder reservation not released", err)
	} else {
		slot.Close()
	}
	step("passed", "review")

	// Both Builders are available again but neither may review. Without the
	// independent reviewer the item waits instead of launching anyone.
	publish(ready, ready, spent)
	if _, err = p.Step(ctx, s, w.ID); !errors.Is(err, ledger.ErrBusy) {
		t.Fatal("review launched without an independent reviewer", err)
	}
	held, err := s.Preview(ctx, w.ID)
	if err != nil || held.Stage != "review" || held.Waiting == "" || held.Account != "" {
		t.Fatalf("%v %+v", err, held)
	}
	publish(ready, ready, ready)
	step("passed", "validation")

	// Exactly one launch per Builder and one review by the independent alias.
	state, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	alias := func(detail string) string {
		for _, line := range strings.Split(detail, "\n") {
			if name, ok := strings.CutPrefix(line, "Account "); ok {
				return name
			}
		}
		return ""
	}
	var builds, reviews []string
	for _, e := range state.Events {
		if e.WorkID != w.ID || e.Action == "assigned" || e.Action == "recovered" {
			continue
		}
		switch e.Actor {
		case "Builder":
			builds = append(builds, e.Action+" "+alias(e.Detail))
		case "Code Reviewer":
			reviews = append(reviews, e.Action+" "+alias(e.Detail))
		}
	}
	if !slices.Equal(builds, []string{"retry first", "passed second"}) || !slices.Equal(reviews, []string{"passed third"}) {
		t.Fatalf("launches %v, reviews %v", builds, reviews)
	}
}

func testShellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}
