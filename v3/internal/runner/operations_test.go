package runner

import (
	"crypto/rand"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/gitops"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func TestAccountProbeAndSharedLimits(t *testing.T) {
	dir := t.TempDir()
	host, _ := os.Hostname()
	p := Project{Machines: filepath.Join(dir, "machines"), Registry: filepath.Join(dir, "registry"), AccountProbe: filepath.Join(dir, "probe"), BuilderAccounts: []string{"empty", "paid"}}
	write := func(path, stringValue string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(stringValue), 0700); err != nil {
			t.Fatal(err)
		}
	}
	machines, _ := json.Marshal(map[string]Machine{host: {Stages: []string{"building"}, Slots: 1}})
	write(p.Machines, string(machines))
	slot, err := p.machine(host, "ready")
	if err != nil {
		t.Fatal(err)
	}
	other := p
	other.Repo = t.TempDir()
	if _, err = other.machine(host, "building"); !errors.Is(err, ledger.ErrBusy) {
		t.Fatal("slot shared across projects", err)
	}
	slot.Close()
	if _, err = p.machine(host, "review"); !errors.Is(err, ledger.ErrBusy) {
		t.Fatal("ineligible role", err)
	}
	a := Account{Host: host, State: "available", Roles: []string{"worker"}, Slots: 2, ValidUntil: time.Now().Add(time.Minute), DailyCents: 25, MaxCents: 20}
	empty := a
	empty.Remaining = new(int64)
	rows, _ := json.Marshal(map[string]Account{"paid": a, "empty": empty})
	write(p.AccountProbe, "#!/bin/sh\necho '"+string(rows)+"'\n")
	if err = p.refresh(t.Context()); err != nil {
		t.Fatal(err)
	}
	w := ledger.Work{Stage: "ready"}
	name, s, wait, err := p.reserve(w)
	if err != nil || name != "paid" || s == nil {
		t.Fatal(name, wait, err)
	}
	defer s.Close()
	if ok, e := p.budget(name, a, true); !ok || e != nil {
		t.Fatal(e)
	}
	if _, next, _, e := other.reserve(w); next != nil || e != nil {
		t.Fatal("limit ignored", e)
	}
	if ok, _ := p.budget(name, a, true); ok {
		t.Fatal("second debit passed")
	}
}

func TestLeadAndLiveRollback(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	p, _ := fixture(t)
	s, err := ledger.Open(ctx, url, rand.Text())
	must(err)
	defer s.Close()
	s.RepairLive = true
	dir := t.TempDir()
	host, err := os.Hostname()
	must(err)
	p.Machines = filepath.Join(dir, "machines")
	machines, err := json.Marshal(map[string]Machine{host: {Slots: 1, Stages: []string{"building", "verifying", "review", "validation", "approved", "merged", "released"}}})
	must(err)
	must(os.WriteFile(p.Machines, machines, 0600))
	active := filepath.Join(dir, "current")
	p.Builder = `mkdir -p e2e/cases
echo '{"id":"invoice","steps":['"$MW_ID"']}' >e2e/cases/invoice.json
git add e2e/cases/invoice.json
` + "echo $MW_ID >version; git add version; git -c user.email=test@localhost -c user.name=test commit -m change"
	p.TestRunner = "test -f version"
	p.Review = p.TestRunner
	p.Validate = p.TestRunner
	p.Live = "cat " + active + " >$MW_OBSERVED_REVISION"
	p.Deploy = "echo $MW_REVISION >" + active + "; " + p.Live
	p.Rollback = filepath.Join(dir, "rollback")
	must(os.WriteFile(p.Rollback, []byte("#!/bin/sh -e\ngrep -qx \"$MW_FAILED_REVISION\" "+active+"\necho \"$MW_REVISION\" >"+active+"\n"+p.Live), 0700))
	p.LeadFollowUp = filepath.Join(dir, "lead")
	must(os.WriteFile(p.LeadFollowUp, []byte("#!/bin/sh\ncat >/dev/null; echo retry"), 0700))
	create := func() int64 { w, e := s.Create(ctx, "change", "works", 1, 0); must(e); return w.ID }
	run := func(id int64, n int) {
		for range n {
			r, e := p.Step(ctx, s, id)
			must(e)
			if r.Outcome != "passed" {
				t.Fatal(r)
			}
		}
	}
	first := create()
	run(first, 7)
	old, e := s.Preview(ctx, first)
	must(e)
	second := create()
	run(second, 6)
	proof := gitops.CaseProof(ctx, p.Repo, old.Candidate, "e2e:invoice")
	if proof == "" {
		t.Fatal("missing submitted case")
	}
	newer, e := s.Preview(ctx, second)
	must(e)
	for _, stage := range []string{"validation", "released"} {
		var check ledger.Result
		newer.Proofs = []string{proof}
		newer.Stage = stage
		if _, e = p.protectedEvidence(ctx, ledger.Assignment{Work: newer}, &check); e == nil || check.Outcome != "failed" {
			t.Fatal("changed scenario accepted", stage, e)
		}
	}
	p.Live = "exit 1"
	r, e := p.Step(ctx, s, second)
	must(e)
	current, e := os.ReadFile(active)
	must(e)
	if strings.TrimSpace(string(current)) != old.Candidate || !strings.Contains(r.Detail, "Rolled back to "+old.Candidate) {
		t.Fatal(r)
	}
	w, e := s.Preview(ctx, second)
	must(e)
	if w.Stage != "rework" || w.Repairs != 1 {
		t.Fatal(w)
	}
	p.Builder = "exit 1"
	for range 2 {
		_, e = p.Step(ctx, s, second)
		must(e)
	}
	must(s.Pause(ctx, true))
	must(p.Supervise(ctx, s))
	parked, e := s.Preview(ctx, second)
	must(e)
	if parked.LeadReviewed {
		t.Fatal("review during pause")
	}
	must(s.Pause(ctx, false))
	must(p.Supervise(ctx, s))
	r, e = p.Automatic(ctx, s, second)
	must(e)
	if r.Outcome != "failed" {
		t.Fatal(r)
	}
	must(p.Supervise(ctx, s))
	if id, e := s.Next(ctx); e != nil || id != 0 {
		t.Fatal("unbounded retry", id, e)
	}
}
