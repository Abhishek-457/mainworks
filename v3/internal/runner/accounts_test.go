package runner

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
)

func TestSharedAccounts(t *testing.T) {
	p, key := fixture(t)
	p.Registry = filepath.Join(t.TempDir(), "accounts.json")
	p.BuilderAccounts = []string{"builder"}
	p.ReviewAccounts = []string{"builder", "other"}
	host, _ := os.Hostname()
	available := Account{Host: host, Roles: []string{"worker", "reviewer"}, State: "available", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	publish := func(other Account) {
		data, _ := json.Marshal(map[string]Account{"builder": available, "other": other, "spare": available})
		if err := os.WriteFile(p.Registry, data, 0600); err != nil {
			t.Fatal(err)
		}
	}
	publish(Account{State: "available", Slots: 1, ValidUntil: time.Now().Add(-time.Hour)})
	w := ledger.Work{Stage: "ready"}
	name, slot, wait, err := p.reserve(w)
	if err != nil || slot == nil || name != "builder" || wait != "" {
		t.Fatal(name, wait, err)
	}
	publish(Account{})
	if !p.stillEligible(name, slot.snapshot) {
		t.Fatal("unchanged account became unavailable")
	}
	available.State = "disabled"
	publish(Account{})
	if p.stillEligible(name, slot.snapshot) {
		t.Fatal("disabled account during claim")
	}
	available.State = "available"
	publish(Account{})
	other := p
	other.Repo = t.TempDir()
	if _, file, msg, e := other.reserve(w); file != nil || msg == "" || e != nil {
		t.Fatal("overbooked", msg, e)
	}
	other.BuilderAccounts = []string{"other", "builder", "spare"}
	chosen, spare, _, e := other.reserve(w)
	if e != nil || chosen != "spare" || spare == nil {
		t.Fatal(chosen, e)
	}
	spare.Close()
	available.Slots = 2
	publish(Account{})
	_, high, _, err := p.reserve(w)
	if err != nil || high == nil {
		t.Fatal(err)
	}
	slot.Close()
	available.Slots = 1
	publish(Account{})
	if _, extra, _, err := p.reserve(w); err != nil || extra != nil {
		t.Fatal("exceeded reduced ceiling", err)
	}
	high.Close()
	old := available
	old.Slots = 2
	if f, err := p.reserveCurrent("builder", old); err != nil || f != nil {
		t.Fatal("accepted a superseded ceiling", err)
	}
	if f, err := p.reserveCurrent("builder", available); err != nil || f == nil {
		t.Fatal("stale reservation retained a slot", err)
	} else {
		f.Close()
	}
	w.Stage = "review"
	w.Builders = []string{"builder"}
	if _, file, msg, e := p.reserve(w); file != nil || msg == "" || e != nil {
		t.Fatal("stale account or self review", msg, e)
	}
	for _, missing := range []Account{
		{Host: host, State: "available", Slots: 1, ValidUntil: available.ValidUntil},
		{Host: host, Roles: []string{}, State: "available", Slots: 1, ValidUntil: available.ValidUntil},
		{Roles: available.Roles, State: "available", Slots: 1, ValidUntil: available.ValidUntil},
	} {
		publish(missing)
		if _, f, _, e := p.reserve(w); e != nil || f != nil {
			t.Fatal("missing host or role", e)
		}
	}
	limited := available
	limited.Roles = []string{"worker"}
	publish(limited)
	if _, file, msg, e := p.reserve(w); file != nil || msg == "" || e != nil {
		t.Fatal("role hold ignored", msg, e)
	}
	limited.Roles = []string{"reviewer"}
	limited.Host = "unrelated-host"
	publish(limited)
	if _, file, msg, e := p.reserve(w); file != nil || msg == "" || e != nil {
		t.Fatal("wrong host", msg, e)
	}
	url := pgtest.URL(t)
	ctx := t.Context()
	s, err := ledger.Open(ctx, url, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.RequiredProofs = []string{"Alice", "Bob"}
	item, err := s.Create(ctx, "invoice", "private", 0, 0)
	if err != nil || len(item.Proofs) != 2 {
		t.Fatal(item, err)
	}
	broken := p
	broken.Repo = t.TempDir()
	if _, err := broken.Step(ctx, s, item.ID); !errors.Is(err, ledger.ErrBusy) {
		t.Fatal("workspace failure", err)
	}
	before, err := s.Preview(ctx, item.ID)
	if len(before.Builders) > 0 || before.Retries != 0 || before.Waiting == "" {
		t.Fatal(before)
	}
	if err != nil {
		t.Fatal(err)
	}
	alias, held, _, err := p.reserve(before)
	if err != nil || held == nil {
		t.Fatal(err)
	}
	before.Account, before.Waiting = alias, ""
	assignment, err := s.ClaimReserved(ctx, before, time.Minute, true)
	if err != nil {
		t.Fatal(err)
	}
	available.State = "disabled"
	publish(Account{})
	result := ledger.Result{Outcome: "retry"}
	if err = p.executeReserved(ctx, assignment, &result, held); err == nil || result.Outcome != "waiting" {
		t.Fatal(err, result)
	}
	if err = s.Finish(ctx, assignment, result); err != nil {
		t.Fatal(err)
	}
	held.Close()
	state, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	events := state.Events
	if !strings.Contains(events[len(events)-2].Detail, "Reserved alias "+alias) || events[len(events)-1].Detail != "Reservation released before launch" {
		t.Fatal("reservation misattributed")
	}
	after, err := s.Preview(ctx, item.ID)
	if err != nil || after.Waiting == "" || after.Retries != 0 || len(after.Builders) != 0 || after.Stage != before.Stage {
		t.Fatal(after, err)
	}
	available.State = "available"
	publish(Account{})
	for range 2 {
		if r, e := p.Step(ctx, s, item.ID); e != nil || r.Outcome != "passed" {
			t.Fatal(r, e)
		}
	}
	publish(Account{State: "exhausted", Slots: 1, ValidUntil: available.ValidUntil})
	for range 2 {
		if _, e := p.Automatic(ctx, s, item.ID); !errors.Is(e, ledger.ErrBusy) {
			t.Fatal(e)
		}
	}
	stalled, e := s.Preview(ctx, item.ID)
	if e != nil || stalled.Stage != "review" || stalled.Waiting == "" || stalled.Retries != 0 || stalled.Epoch != 5 {
		t.Fatal(stalled, e)
	}
	pub, _, e := s.Dashboard(ctx, false, "")
	if e != nil || len(pub.Work[0].Builders) != 0 || pub.Work[0].Waiting == "" {
		t.Fatal(pub.Work, e)
	}
	publish(available)
	w.Builders = []string{"builder", "other"}
	if _, file, msg, e := p.reserve(w); file != nil || msg != "Waiting for an independent reviewer" || e != nil {
		t.Fatal("prior builder allowed to review", msg, e)
	}
	p.Review = "test \"$MW_ACCOUNT\" = other || exit 1\n" + p.Review
	if r, e := p.Automatic(ctx, s, item.ID); e != nil || r.Outcome != "passed" {
		t.Fatal(r, e)
	}
}

func TestRehearsalChecks(t *testing.T) {
	requireSandbox(t)
	p, _ := fixture(t)
	root := t.TempDir()
	p.Registry = filepath.Join(root, "accounts")
	p.ScenarioProducer = filepath.Join(root, "protected")
	p.BuilderAccounts = []string{"b"}
	p.ReviewAccounts = []string{"r"}
	p.TestRunner = "exit 0"
	p.RehearsalChecks = map[string]string{"required": "exit 1"}
	data, _ := json.Marshal(p)
	path := filepath.Join(root, "project.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Load(path); err == nil {
		t.Fatal("accepted existing repo as rehearsal target")
	}
	if err := NewMirror(p.Repo, p.Repo); err == nil {
		t.Fatal("marked existing project")
	}
	mirror := filepath.Join(root, "isolated.git")
	if err := NewMirror(p.Repo, mirror); err != nil {
		t.Fatal(err)
	}
	p.Repo = mirror
	data, _ = json.Marshal(p)
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	project, _, err := Load(path)
	if err != nil {
		t.Fatal(err)
	}
	head, err := project.Base(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	a := ledger.Assignment{Work: ledger.Work{Stage: "verifying", Head: head}}
	if err := project.execute(t.Context(), a, &ledger.Result{}); err == nil {
		t.Fatal("missing required failure")
	}
	hostNetwork, err := os.Readlink("/proc/self/ns/net")
	if err != nil {
		t.Fatal(err)
	}
	secret := filepath.Join(root, "host-only")
	if err := os.WriteFile(secret, []byte("private"), 0600); err != nil {
		t.Fatal(err)
	}
	project.RehearsalChecks = map[string]string{
		"a": "test ! -e " + secret + "; test ! -w README; touch /tmp/scratch; test \"$(readlink /proc/self/ns/net)\" != '" + hostNetwork + "'",
		"b": "test ! -e /tmp/scratch; grep 'Synthetic invoice' README",
	}
	// An unchanged tree must still carry mandatory path-independent checks.
	a.Proofs = []string{"check:browser-tests/"}
	project.RehearsalChecks["forced"] = `test "$MW_PROOFS" = '["check:browser-tests/"]'`
	project.TestRunner = project.RehearsalChecks["forced"] + "; test ! -e " + secret + "; test ! -w README; test ! -e untracked; git diff --exit-code"
	if err := project.execute(t.Context(), a, &ledger.Result{}); err != nil {
		t.Fatal(err)
	}
}

func TestReviewerNeedsBuilderIdentity(t *testing.T) {
	p, _ := fixture(t)
	p.ReviewAccounts = []string{"a"}
	data, _ := json.Marshal(p)
	path := filepath.Join(t.TempDir(), "project.json")
	if err := os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := Load(path); err == nil {
		t.Fatal("review-only alias pool")
	}
}

// Harness and model come from trusted per-role registry metadata. An
// account can use different models per role. Unsafe values read as unknown.
func TestAgentSetup(t *testing.T) {
	var a Account
	raw := `{"roles":["worker","reviewer"],"agents":{"worker":{"harness":"claude-code","model":"opus"},"reviewer":{"harness":"codex","model":"/srv/logins/check"}}}`
	if err := json.Unmarshal([]byte(raw), &a); err != nil {
		t.Fatal(err)
	}
	for _, c := range []struct{ stage, harness, model string }{
		{"ready", "claude-code", "opus"},
		{"rework", "claude-code", "opus"},
		{"review", "codex", ""},
		{"queued", "", ""},
		{"approved", "", ""},
	} {
		if h, m := a.Setup(stageRole(c.stage)); h != c.harness || m != c.model {
			t.Errorf("%s: got %q %q", c.stage, h, m)
		}
	}
	if h, m := (Account{}).Setup("worker"); h != "" || m != "" {
		t.Fatal("older registry without metadata must stay unknown")
	}
}

func TestRotateIndependentReviewers(t *testing.T) {
	host, err := os.Hostname()
	if err != nil {
		t.Fatal(err)
	}
	a := Account{Host: host, Roles: []string{"reviewer"}, State: "available", Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	p := Project{Registry: filepath.Join(t.TempDir(), "accounts.json"), ReviewAccounts: []string{"offline", "builder", "one", "two", "three"}}
	data, err := json.Marshal(map[string]Account{"builder": a, "one": a, "two": a, "three": a})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(p.Registry, data, 0600); err != nil {
		t.Fatal(err)
	}
	w := ledger.Work{Stage: "review", Builders: []string{"builder"}}
	counts := map[string]int{}
	for w.ID = 1; w.ID <= 15; w.ID++ {
		name, slot, wait, err := p.reserve(w)
		if err != nil || slot == nil {
			t.Fatal(name, wait, err)
		}
		counts[name]++
		slot.Close()
	}
	if counts["one"] != 5 || counts["two"] != 5 || counts["three"] != 5 {
		t.Fatal(counts)
	}
	name, slot, _, err := p.reserve(w)
	if err != nil || slot == nil {
		t.Fatal(err)
	}
	defer slot.Close()
	next, spare, _, err := p.reserve(w)
	if err != nil || spare == nil {
		t.Fatal(err)
	}
	defer spare.Close()
	if next == name || next == "builder" || next == "offline" {
		t.Fatal(name, next)
	}
}
