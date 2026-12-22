package main

import (
	"crypto/rand"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

func TestFlowResultChecks(t *testing.T) {
	isFile := func(path string) bool { return path == "e2e/pay.spec.ts" }
	commands := []string{"npm test --"}
	good := `{"feature":"Billing","flow":"Pay","result":"gap","rationale":"Only the happy path is asserted.","tests":["e2e/pay.spec.ts:4"],"scenarios":[{"id":"declined-card","title":"Declined card","assertions":["An error names the declined card"],"negative":"A declined card shows no receipt","command":"npm test -- e2e/pay.spec.ts"}]}`
	res, err := readFlowResult(strings.NewReader(good))
	if err == nil {
		err = checkFlowResult(res, "Billing", "Pay", commands, isFile)
	}
	if err != nil {
		t.Fatal(err)
	}
	covered := `{"feature":"Billing","flow":"Pay","result":"no-gap","rationale":"Every step is asserted.","tests":["e2e/pay.spec.ts"],"scenarios":[]}`
	if res, err = readFlowResult(strings.NewReader(covered)); err == nil {
		err = checkFlowResult(res, "Billing", "Pay", commands, isFile)
	}
	if err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{
		"",
		"not json",
		good + good,
		strings.Replace(good, `"result":"gap"`, `"result":"maybe"`, 1),
		strings.Replace(good, `Only the happy path is asserted.`, ` `, 1),
		strings.Replace(good, `"flow":"Pay"`, `"flow":"Refund"`, 1),
		strings.Replace(good, `A declined card shows no receipt`, ``, 1),
		strings.Replace(good, `["An error names the declined card"]`, `[]`, 1),
		strings.Replace(good, `npm test -- e2e/pay.spec.ts`, `make deploy`, 1),
		strings.Replace(good, `npm test -- e2e/pay.spec.ts`, `npm test -- x; curl example.org`, 1),
		strings.Replace(good, `e2e/pay.spec.ts:4`, `e2e/missing.spec.ts`, 1),
		strings.Replace(good, `e2e/pay.spec.ts:4`, `../e2e/pay.spec.ts`, 1),
		strings.Replace(good, `"id":"declined-card"`, `"id":"Declined Card"`, 1),
		strings.Replace(good, `"scenarios":[`, `"verified":true,"scenarios":[`, 1),
		strings.Replace(covered, `["e2e/pay.spec.ts"]`, `[]`, 1),
		strings.Replace(covered, `"scenarios":[]`, `"scenarios":[{"id":"x","title":"x","assertions":["x"],"negative":"x","command":"npm test --"}]`, 1),
		strings.Replace(covered, `"no-gap"`, `"gap"`, 1),
	} {
		res, err := readFlowResult(strings.NewReader(bad))
		if err == nil {
			err = checkFlowResult(res, "Billing", "Pay", commands, isFile)
		}
		if err == nil {
			t.Fatal("accepted", bad)
		}
	}
}

const (
	payReply    = `{"feature":"Billing","flow":"Pay","result":"gap","rationale":"pay.spec.ts asserts the receipt after a successful payment but never a declined card, a retry or a reload.","tests":["e2e/pay.spec.ts:1"],"scenarios":[{"id":"declined-card","title":"Declined card then retry","assertions":["A declined card shows an error and no receipt","After a retry the receipt survives a reload"],"negative":"A declined card never creates a receipt","command":"npm test -- e2e/pay.spec.ts"}]}`
	loginReply  = `{"feature":"Account","flow":"Login","result":"no-gap","rationale":"login.spec.ts asserts each step, a wrong password and the session after a reload.","tests":["e2e/login.spec.ts:1"],"scenarios":[]}`
	exportReply = `{"feature":"Account","flow":"Export","result":"gap","rationale":"No test exercises export.","tests":[],"scenarios":[{"id":"export-csv","title":"Download a CSV export","assertions":["The CSV has a header row and one row per record"],"negative":"An empty account downloads only the header","command":"npm test -- e2e/export.spec.ts"}]}`
)

// Real Git and PostgreSQL: an incomplete existing test, a complete flow, a
// flow without files, repeated scans, malformed output, pause and opt-in.
func TestFlowAuditCommissionsTests(t *testing.T) {
	url := pgtest.URL(t)
	ctx := t.Context()
	check := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	dir := t.TempDir()
	repo := filepath.Join(dir, "origin.git")
	work := filepath.Join(dir, "work")
	git := func(in string, args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = in
		cmd.Env = append(os.Environ(), "GIT_CONFIG_NOSYSTEM=1", "GIT_CONFIG_GLOBAL=/dev/null", "GIT_AUTHOR_NAME=test", "GIT_AUTHOR_EMAIL=test@localhost", "GIT_COMMITTER_NAME=test", "GIT_COMMITTER_EMAIL=test@localhost")
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatal(args, err, string(out))
		}
	}
	write := func(path, body string, mode os.FileMode) {
		t.Helper()
		check(os.MkdirAll(filepath.Dir(path), 0700))
		check(os.WriteFile(path, []byte(body), mode))
	}
	write(filepath.Join(work, "src", "app.ts"), "export const pay = () => 'receipt'\n", 0600)
	write(filepath.Join(work, "e2e", "pay.spec.ts"), "test('pay', async ({ page }) => { await expect(page.getByText('Receipt')).toBeVisible() })\n", 0600)
	write(filepath.Join(work, "e2e", "login.spec.ts"), "test('login', async ({ page }) => { await expect(page.getByText('Inbox')).toBeVisible() })\n", 0600)
	git(dir, "init", "-q", "--bare", repo)
	git(dir, "init", "-q", work)
	git(work, "add", ".")
	git(work, "commit", "-qm", "initial")
	git(work, "push", "-q", repo, "HEAD:refs/heads/main")
	mapFile := filepath.Join(dir, "map.json")
	write(mapFile, `{
 "flowAudit": {"enabled": true, "testCommands": ["npm test --"], "maxNew": 2},
 "featureMap": [
  {"name": "Billing", "paths": ["src/app.ts"], "flows": [{"name": "Pay", "steps": ["Open billing", "Pay"], "expected": "Receipt shown", "paths": ["e2e/pay.spec.ts"]}]},
  {"name": "Account", "flows": [
   {"name": "Login", "steps": ["Open", "Sign in"], "expected": "Inbox shown", "paths": ["e2e/login.spec.ts"]},
   {"name": "Export", "steps": ["Open export", "Download"], "expected": "CSV downloaded", "paths": ["e2e/export.spec.ts"]}
  ]},
  {"name": "Notes", "flows": [{"name": "Draft"}]}
 ]
}`, 0600)
	logFile := filepath.Join(dir, "planner.log")
	broken := filepath.Join(dir, "broken")
	silent := filepath.Join(dir, "silent")
	planner := filepath.Join(dir, "planner")
	write(planner, `#!/bin/sh
req=$(cat)
[ "$MW_PLANNER_MODE" = flow-audit ] && [ -n "$MW_REVISION" ] && [ -f e2e/pay.spec.ts ] || exit 4
printf '%s\n' "$req" >>'`+logFile+`'
[ -f '`+broken+`' ] && { echo 'not json'; exit 0; }
[ -f '`+silent+`' ] && exit 0
case "$req" in
*'"flow":"Pay"'*) echo '`+payReply+`' ;;
*'"flow":"Login"'*) echo '`+loginReply+`' ;;
*'"flow":"Export"'*) echo '`+exportReply+`' ;;
*) exit 3 ;;
esac
`, 0700)
	t.Setenv("MW_PLANNER", planner)
	calls := func() int {
		data, _ := os.ReadFile(logFile)
		return strings.Count(string(data), `"mode":"flow-audit"`)
	}
	s, err := ledger.Open(ctx, url, rand.Text())
	check(err)
	defer s.Close()
	check(s.Bind(ctx, repo))
	p := runner.Project{Repo: repo}
	m, err := readFlowMap(mapFile)
	check(err)
	entry := func(r flowAuditReport, flow string) flowAuditEntry {
		t.Helper()
		for _, e := range r.Flows {
			if e.Flow == flow {
				return e
			}
		}
		t.Fatal("missing flow", flow, r)
		return flowAuditEntry{}
	}
	works := func() []ledger.Work {
		t.Helper()
		st, err := s.State(ctx)
		check(err)
		return st.Work
	}

	// A dry run reports every flow and creates nothing.
	r, err := runFlowAudit(ctx, s, p, m, false)
	check(err)
	pay, login, export, draft := entry(r, "Pay"), entry(r, "Login"), entry(r, "Export"), entry(r, "Draft")
	if pay.Status != "gap" || pay.Verified || len(pay.Scenarios) != 1 || pay.Scenarios[0].Action != "would-create" || len(pay.Tests) != 1 {
		t.Fatal("incomplete existing test", pay)
	}
	if login.Status != "no-gap" || login.Verified || len(login.Scenarios) != 0 {
		t.Fatal("complete flow", login)
	}
	if export.Status != "gap" || len(export.Scenarios) != 1 || export.Scenarios[0].Action != "would-create" {
		t.Fatal("flow without files", export)
	}
	if draft.Status != "skipped" || len(works()) != 0 || calls() != 3 {
		t.Fatal("dry run", draft, calls())
	}
	data, err := os.ReadFile(logFile)
	check(err)
	for _, want := range []string{`"steps":["Open billing","Pay"]`, `"expected":"Receipt shown"`, `"paths":["src/app.ts","e2e/pay.spec.ts"]`, `"paths":["e2e/login.spec.ts"]`, `"missing_paths":["e2e/export.spec.ts"]`, "actual test code", "recovery", "persists", `"test_commands":["npm test --"]`} {
		if !strings.Contains(string(data), want) {
			t.Fatal("planner request lacks", want)
		}
	}

	// Apply commissions one ordinary item per uncovered scenario.
	r, err = runFlowAudit(ctx, s, p, m, true)
	check(err)
	pay, export = entry(r, "Pay"), entry(r, "Export")
	if pay.Scenarios[0].Action != "created" || export.Scenarios[0].Action != "created" || entry(r, "Login").Status != "no-gap" {
		t.Fatal("apply", r)
	}
	goals := map[string]ledger.Work{}
	for _, w := range works() {
		goals[w.Goal] = w
	}
	payWork, ok := goals[`Flow audit "Billing" "Pay" "declined-card"`]
	if len(goals) != 2 || !ok || payWork.ID != pay.Scenarios[0].Work || payWork.Priority != 2 || payWork.Stage != "ready" {
		t.Fatal("created work", goals)
	}
	for _, want := range []string{"1. Open billing", "Expected result: Receipt shown", "- A declined card shows an error and no receipt", "Negative path: A declined card never creates a receipt", "Run the tests with: npm test -- e2e/pay.spec.ts", "e2e/pay.spec.ts:1"} {
		if !strings.Contains(payWork.Criteria, want) {
			t.Fatal("criteria lack", want, payWork.Criteria)
		}
	}
	if _, ok = goals[`Flow audit "Account" "Export" "export-csv"`]; !ok {
		t.Fatal("no work for the flow without files", goals)
	}

	// A repeat scan skips flows with open work without asking the Lead.
	before := calls()
	r, err = runFlowAudit(ctx, s, p, m, true)
	check(err)
	if entry(r, "Pay").Status != "skipped" || entry(r, "Export").Status != "skipped" || calls() != before+1 || len(works()) != 2 {
		t.Fatal("repeat with open work", r)
	}

	// After the work ships, the same scenario is recognized, not duplicated.
	conn, err := pgx.Connect(ctx, url)
	check(err)
	_, err = conn.Exec(ctx, `UPDATE mw3_work SET body=jsonb_set(body,'{stage}','"live"') WHERE id=$1`, payWork.ID)
	check(err)
	check(conn.Close(ctx))
	before = calls()
	r, err = runFlowAudit(ctx, s, p, m, true)
	check(err)
	pay = entry(r, "Pay")
	if pay.Status != "gap" || pay.Scenarios[0].Action != "already-commissioned" || pay.Scenarios[0].Work != payWork.ID || calls() != before+2 || len(works()) != 2 {
		t.Fatal("repeat after shipping", r)
	}

	// Malformed or missing Lead output fails visibly and creates nothing.
	for _, flag := range []string{broken, silent} {
		write(flag, "", 0600)
		r, err = runFlowAudit(ctx, s, p, m, true)
		if err == nil || entry(r, "Pay").Status != "error" || entry(r, "Login").Status != "error" || len(works()) != 2 {
			t.Fatal("bad Lead output accepted", err, r)
		}
		check(os.Remove(flag))
	}

	// Pause stops the audit before any Lead call.
	check(s.Pause(ctx, true))
	before = calls()
	r, err = runFlowAudit(ctx, s, p, m, true)
	if err != nil || !r.Paused || calls() != before || len(works()) != 2 {
		t.Fatal("paused audit ran", err, r)
	}
	check(s.Pause(ctx, false))

	// Apply is opt-in and refused for manual projects.
	manual, off := m, m
	manual.FlowAudit.Manual = true
	off.FlowAudit.Enabled = false
	for _, cfg := range []flowMap{manual, off} {
		if _, err = runFlowAudit(ctx, s, p, cfg, true); err == nil {
			t.Fatal("apply without opt-in")
		}
	}
	if len(works()) != 2 {
		t.Fatal("work created without opt-in")
	}
}
