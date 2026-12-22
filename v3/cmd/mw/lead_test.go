package main

// TestLeadConversation is the isolated Lead end-to-end test. A disposable Git
// repository and PostgreSQL database, a fake planner as the model provider and
// a fake follow-up: no model, account or network is used. Run it with
//   MW_REQUIRE_DATABASE_TESTS=1 go test -count=1 -run TestLeadConversation -v ./cmd/mw

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

func TestLeadConversation(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	t.Setenv("MW_PLANNER", "")
	t.Setenv("MW_LEAD_DIR", "")
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	root := t.TempDir()
	repo := filepath.Join(root, "repo.git")
	git := func(dir string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=T", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=T", "GIT_COMMITTER_EMAIL=t@example.invalid"}
		out, err := cmd.Output()
		if err != nil {
			t.Fatalf("git %v: %v", args, err)
		}
		return strings.TrimSpace(string(out))
	}
	git(root, "init", "-q", "--bare", "-b", "main", repo)
	tree := git(repo, "mktree")
	git(repo, "update-ref", "refs/heads/main", git(repo, "commit-tree", tree, "-m", "base"))

	executable := func(name, body string) string {
		t.Helper()
		path := filepath.Join(root, name)
		must(os.WriteFile(path, []byte(body), 0o700))
		return path
	}
	calls, seen := filepath.Join(root, "calls"), filepath.Join(root, "seen.json")
	// The fake provider answers each question and plans one brief per goal.
	// A goal is planned only with the shared decision in MW_LEAD_DECISIONS.
	planner := executable("plan", `#!/bin/sh
set -eu
input=$(cat)
mode=${MW_PLANNER_MODE:-goal}
echo "$mode" >>'`+calls+`'
case "$mode" in
conversation)
	printf '%s' "$input" >'`+seen+`'
	printf '{"answer":"Fake Lead answer"}'
	;;
goal)
	grep -q 'Ship invoices first' "$MW_LEAD_DECISIONS"
	printf '[{"title":"Invoice download","criteria":"The owner downloads the PDF"}]'
	;;
*)
	exit 2
	;;
esac
`)
	// The fake follow-up sees the shared decisions, never the conversation.
	follow := executable("follow-up", `#!/bin/sh
set -eu
cat >/dev/null
grep -q 'Ship invoices first' "$MW_LEAD_DECISIONS"
if grep -q 'Which invoices' "$MW_LEAD_DECISIONS"; then exit 3; fi
echo escalate
`)
	cfg, err := json.Marshal(map[string]any{"Repo": repo, "Seconds": 60, "Builder": "true", "TestRunner": "true", "Review": "true",
		"Validate": "true", "Deploy": "true", "Live": "true", "Planner": planner, "LeadFollowUp": follow})
	must(err)
	path := filepath.Join(root, "project.json")
	must(os.WriteFile(path, cfg, 0o600))
	p, key, err := runner.Load(path)
	must(err)
	if p.LeadDir = leadHome(path); p.LeadDir != path+".lead" {
		t.Fatal("unexpected Lead home", p.LeadDir)
	}
	s, err := ledger.Open(ctx, url, key)
	must(err)
	defer s.Close()
	must(s.Bind(ctx, repo))
	callLog := func() []string {
		data, err := os.ReadFile(calls)
		if os.IsNotExist(err) {
			return nil
		}
		must(err)
		return strings.Fields(string(data))
	}
	work := func() []ledger.Work {
		st, err := s.State(ctx)
		must(err)
		return st.Work
	}

	// Missing configuration is reported and a question changes nothing.
	unconfigured := p
	unconfigured.Planner = ""
	l, err := openLead(ctx, s, unconfigured)
	must(err)
	if _, err = l.Ask("What is in progress?"); !errors.Is(err, errLeadPlanner) {
		t.Fatal("question without a planner:", err)
	}
	var out bytes.Buffer
	must(l.Report(&out))
	for _, want := range []string{"Lead model access: not ready", "Run mw lead-setup", "Open work: 0"} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %q in\n%s", want, out.String())
		}
	}
	l.Close()

	// A question answers without creating work, and a second session is refused.
	l, err = openLead(ctx, s, p)
	must(err)
	answer, err := l.Ask("What is in progress?")
	if err != nil || answer != "Fake Lead answer" || len(work()) != 0 {
		t.Fatalf("question: %q %v %d", answer, err, len(work()))
	}
	if _, err = openLead(ctx, s, p); !errors.Is(err, errLeadBusy) {
		t.Fatal("a second Lead session was not refused:", err)
	}
	l.Close()

	// The first session asks, records a decision and hands over a goal.
	l, err = openLead(ctx, s, p)
	must(err)
	out.Reset()
	must(l.Run(strings.NewReader("Which invoices are blocked?\n/decide Ship invoices first\n/goal Customers can download invoices\n/quit\n"), &out))
	l.Close()
	items := work()
	if len(items) != 1 || items[0].Title != "Invoice download" || items[0].Goal != "Customers can download invoices" {
		t.Fatalf("goal not handed over: %+v\n%s", items, out.String())
	}
	for _, want := range []string{"Resuming the conversation: 2 earlier turns", "Lead: Fake Lead answer", "Decision recorded", fmt.Sprintf("Handed to the Coordinator as #%d", items[0].ID)} {
		if !strings.Contains(out.String(), want) {
			t.Fatalf("missing %q in\n%s", want, out.String())
		}
	}

	// Repeating the goal reuses its work and never calls the planner again.
	l, err = openLead(ctx, s, p)
	must(err)
	ids, existed, err := l.Goal("Customers can download invoices")
	l.Close()
	if err != nil || !existed || !slices.Equal(ids, []int64{items[0].ID}) || len(work()) != 1 {
		t.Fatalf("duplicate goal: %v %v %v %d", ids, existed, err, len(work()))
	}
	if got := callLog(); !slices.Equal(got, []string{"conversation", "conversation", "goal"}) {
		t.Fatal("unexpected planner calls", got)
	}

	// A resumed session sends the earlier turns, the decision and the current
	// work with a follow-up question.
	l, err = openLead(ctx, s, p)
	must(err)
	out.Reset()
	must(l.Run(strings.NewReader("And what did I decide?\n/quit\n"), &out))
	l.Close()
	if !strings.Contains(out.String(), "Resuming the conversation") {
		t.Fatal("not resumed:", out.String())
	}
	var req leadRequest
	data, err := os.ReadFile(seen)
	must(err)
	must(json.Unmarshal(data, &req))
	if req.Mode != "conversation" || req.Question != "And what did I decide?" ||
		!slices.ContainsFunc(req.History, func(t leadTurn) bool { return t.Text == "Which invoices are blocked?" }) ||
		len(req.Decisions) != 1 || req.Decisions[0].Text != "Ship invoices first" ||
		len(req.Goals) != 1 || !slices.Equal(req.Goals[0].Work, ids) ||
		!slices.ContainsFunc(req.Work.Open, func(w leadWork) bool { return w.ID == items[0].ID }) {
		t.Fatalf("follow-up question lost its context: %s", data)
	}
	if got := callLog(); len(got) != 4 || got[3] != "conversation" {
		t.Fatal("unexpected planner calls", got)
	}

	// The conversation stays private on disk.
	for name, mode := range map[string]os.FileMode{"": 0o700, "conversation.jsonl": 0o600, "decisions.json": 0o600} {
		info, err := os.Stat(filepath.Join(p.LeadDir, name))
		if err != nil || info.Mode().Perm() != mode {
			t.Fatalf("%s is not private: %v %v", name, info, err)
		}
	}

	// The operator console API refuses malformed and concurrent requests.
	rec := httptest.NewRecorder()
	leadState(s, p)(rec, httptest.NewRequest(http.MethodGet, "/api/lead", nil))
	var view leadView
	must(json.Unmarshal(rec.Body.Bytes(), &view))
	if rec.Code != http.StatusOK || !view.Ready || !view.FollowUp || len(view.Decisions) != 1 || len(view.Turns) == 0 {
		t.Fatalf("operator status: %d %s", rec.Code, rec.Body)
	}
	post := func(contentType, body string) int {
		req := httptest.NewRequest(http.MethodPost, "/api/lead", strings.NewReader(body))
		if contentType != "" {
			req.Header.Set("Content-Type", contentType)
		}
		rec := httptest.NewRecorder()
		leadAction(s, p)(rec, req)
		return rec.Code
	}
	if post("", `{"action":"decide","text":"Invoices stay private"}`) != http.StatusBadRequest ||
		post("application/json", `{"action":"approve","text":"Invoices stay private"}`) != http.StatusBadRequest {
		t.Fatal("operator API accepted a malformed request")
	}
	held, err := openLead(ctx, s, p)
	must(err)
	if post("application/json", `{"action":"decide","text":"Invoices stay private"}`) != http.StatusConflict {
		t.Fatal("operator API ignored the open session")
	}
	held.Close()
	if post("application/json", `{"action":"decide","text":"Invoices stay private"}`) != http.StatusOK {
		t.Fatal("operator API refused a decision")
	}

	// The follow-up receives the shared decisions and never the conversation.
	env := p.LeadContextEnv()
	if len(env) != 1 {
		t.Fatal("no shared Lead context", env)
	}
	cmd := exec.Command(follow)
	cmd.Env = append([]string{"PATH=/usr/local/bin:/usr/bin:/bin"}, env...)
	cmd.Stdin = strings.NewReader(`{"ID":1}`)
	decision, err := cmd.Output()
	if err != nil || strings.TrimSpace(string(decision)) != "escalate" {
		t.Fatalf("follow-up did not read the shared decisions: %q %v", decision, err)
	}
}
