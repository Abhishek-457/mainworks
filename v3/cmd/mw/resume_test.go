package main

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/migrate"
	"mainworks.local/v3/internal/runner"
)

// Use dedicated disposable databases even when the suite shares a test cluster.
func TestResumeAfterHandoff(t *testing.T) {
	raw := os.Getenv("MW_TEST_DATABASE_URL")
	if raw == "" {
		t.Skip("requires disposable PostgreSQL with createdb")
	}
	ctx := t.Context()
	must := func(err error) {
		t.Helper()
		if err != nil {
			t.Fatal(err)
		}
	}
	base, err := url.Parse(raw)
	must(err)
	if base.Scheme != "postgres" && base.Scheme != "postgresql" {
		t.Skip("requires a PostgreSQL URI")
	}
	admin, err := pgx.Connect(ctx, raw)
	must(err)
	defer admin.Close(ctx)
	for _, env := range []string{"MW_SOURCE_URL", "MW_RESTORE_URL", "MW_DATABASE_URL"} {
		name := "mw3_resume_" + rand.Text()
		ident := pgx.Identifier{name}.Sanitize()
		base.Path = "/" + name
		cfg, err := pgx.ParseConfig(base.String())
		must(err)
		if cfg.Database != name {
			t.Fatal("test URI overrides database name")
		}
		_, err = admin.Exec(ctx, "CREATE DATABASE "+ident)
		must(err)
		defer func() {
			if _, err := admin.Exec(ctx, "DROP DATABASE "+ident); err != nil {
				t.Error(err)
			}
		}()
		t.Setenv(env, base.String())
	}
	repo := t.TempDir()
	git := func(args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=T", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=T", "GIT_COMMITTER_EMAIL=t@example.invalid"}
		output, err := cmd.Output()
		must(err)
		return strings.TrimSpace(string(output))
	}
	git("init", "--bare", "-b", "main")
	tree := git("mktree")
	main := git("commit-tree", tree, "-m", "base")
	head := git("commit-tree", tree, "-p", main, "-m", "submitted")
	git("update-ref", "refs/heads/main", main)
	git("update-ref", "refs/heads/submission", head)

	// Canonical V2 JSON has sorted object keys.
	hash := strings.Repeat("a", 64)
	pin := `{"environment":"uat","hash":"` + hash + `","proof":"e2e:invoice","revision":3}`
	doc := `{"candidate":{"sha":"` + head + `"},"criteria":[{"id":"AC1","proofs":["e2e:invoice"],"text":"Download"}],"goal":"Billing","id":"7878f91d-b8e6-4a9d-b45e-225b672fc0eb","key":"GY-1","policy":{"checks":["test"]},"ready":true,"revision":1,"scenarioRequirements":[` + pin + `],"stage":"review","title":"Invoice"}`
	for _, env := range []string{"MW_SOURCE_URL", "MW_RESTORE_URL"} {
		db, err := pgx.Connect(ctx, os.Getenv(env))
		must(err)
		_, err = db.Exec(ctx, `CREATE TABLE work_items(document jsonb);
        CREATE TABLE delivery_leases(expires_at timestamptz);
        CREATE TABLE jobs(locked_until timestamptz);
        CREATE TABLE scenarios(id text,revision int,document jsonb);`)
		must(err)
		_, err = db.Exec(ctx, "INSERT INTO work_items VALUES($1)", doc)
		must(err)
		_, err = db.Exec(ctx, `INSERT INTO scenarios VALUES('invoice',3,jsonb_build_object('hash',$1::text,'environment','uat'))`, hash)
		must(err)
		must(db.Close(ctx))
	}
	snapshot := `{"format":"graphyard-backup-v1","graphyardVersion":"2.0","schemaVersion":68,"sequences":[],"tables":[{"name":"work_items","rows":[{"document":` + doc + `,"id":"7878f91d-b8e6-4a9d-b45e-225b672fc0eb"}]}],"takenAt":"2026-12-13T20:00:00.000Z"}`
	digest := fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(snapshot)))
	backup := filepath.Join(t.TempDir(), "backup")
	must(os.WriteFile(backup, []byte(snapshot[:len(snapshot)-1]+`,"digest":"`+digest+`"}`), 0600))
	target := os.Getenv("MW_DATABASE_URL")
	dst, err := pgx.Connect(ctx, target)
	must(err)
	defer dst.Close(ctx)
	report, err := migrate.Archive(ctx, dst, "import-new", backup)
	must(err)
	root := t.TempDir()
	release := filepath.Join(root, "live")
	observer := filepath.Join(root, "observe")
	must(os.WriteFile(observer, []byte(`#!/bin/sh
set -eu
if test "$MW_ENVIRONMENT" = live; then
  cp "`+release+`/revision" "$MW_OBSERVED_REVISION"
  tree="`+release+`"
else
  tree="$MW_SCENARIO_TREE"
fi
grep -q Download "$tree/invoice"
printf '{"revision":"%s","environment":"%s","passed":{"unit:invoice":"Download","smoke":"present"}}' "$MW_REVISION" "$MW_ENVIRONMENT" >"$MW_EVIDENCE"
`), 0700))
	project := runner.Project{Repo: repo, Seconds: 30,
		Builder: `test "$MW_ACCOUNT" = a; test "$(git -C "$HOME/previous" rev-parse HEAD)" = ` + head + `
echo Download >invoice; git add invoice; git -c user.name=Test -c user.email=t@example.invalid commit -m Invoice`,
		TestRunner: "test -f invoice", Review: `test "$MW_ACCOUNT" = b; grep -q "Required check test" "$MW_TEST_REPORT"`,
		Validate:        "grep -q Download invoice",
		Deploy:          `mkdir "` + release + `"; cp invoice "` + release + `"; git rev-parse HEAD >"` + release + `/revision"; cp "` + release + `/revision" "$MW_OBSERVED_REVISION"`,
		Live:            `cp "` + release + `/revision" "$MW_OBSERVED_REVISION"`,
		MigrationChecks: map[string]string{"test": "grep -q Download invoice", "unrelated": "exit 1"},
		RequiredProofs:  []string{"smoke"}, Registry: filepath.Join(root, "accounts"),
		BuilderAccounts: []string{"a"}, ReviewAccounts: []string{"b"}, ScenarioProducer: observer,
	}
	path := filepath.Join(t.TempDir(), "project.json")
	write := func(name string, v any) {
		data, err := json.Marshal(v)
		must(err)
		must(os.WriteFile(name, data, 0600))
	}
	host, err := os.Hostname()
	must(err)
	acct := runner.Account{Host: host, State: "available", Roles: []string{"worker", "reviewer"}, Slots: 1, ValidUntil: time.Now().Add(time.Hour)}
	write(project.Registry, map[string]runner.Account{"a": acct, "b": acct})
	write(path, project)
	t.Setenv("MW_PROJECT", path)
	_, policy, err := runner.Load(path)
	must(err)
	store, err := ledger.Open(ctx, target, policy)
	must(err)
	defer store.Close()
	must(store.Bind(ctx, repo))
	_, err = migrate.Adopt(ctx, dst, "import", digest, "", report["inventory_sha256"].(string))
	must(err)
	must(reconcile([]string{digest}))
	restore, err := pgx.Connect(ctx, os.Getenv("MW_RESTORE_URL"))
	must(err)
	_, err = restore.Exec(ctx, `UPDATE work_items SET document=document-'scenarioRequirements'`)
	must(err)
	if err := reconcile([]string{digest}); err == nil || !strings.Contains(err.Error(), "work mismatch") {
		t.Fatal("reconciliation accepted missing restored pins", err)
	}
	_, err = restore.Exec(ctx, "UPDATE work_items SET document=$1", doc)
	must(err)
	must(restore.Close(ctx))
	proposal, err := migrate.Cutover(ctx, dst, digest, repo, nil)
	must(err)
	data, err := json.Marshal(proposal)
	must(err)
	var plan map[string]any
	must(json.Unmarshal(data, &plan))
	plan["available_proofs"] = []string{"unit:invoice"}
	plan["available_checks"] = []string{"test"}
	item := plan["items"].([]any)[0].(map[string]any)
	item["workspace"] = head
	item["action"] = "resume"
	item["scenario_mappings"] = []map[string]any{{"v2": json.RawMessage(pin), "v3_proof": "unit:invoice"}}
	file := filepath.Join(t.TempDir(), "plan.json")
	write(file, plan)
	args := []string{"resume-item", digest, file, "GY-1"}
	if run(args) == nil {
		t.Fatal("unfenced source accepted")
	}
	must(handoff([]string{"compare"}))
	src, err := pgx.Connect(ctx, os.Getenv("MW_SOURCE_URL"))
	must(err)
	_, err = src.Exec(ctx, "CREATE TABLE webhook_receipts(id bigint)")
	must(err)
	if err = handoff([]string{"compare"}); err == nil || !strings.Contains(err.Error(), "webhook_receipts") {
		t.Fatal("did not identify missing source table", err)
	}
	_, err = src.Exec(ctx, "DROP TABLE webhook_receipts")
	must(err)
	must(src.Close(ctx))
	must(handoff([]string{"switch", digest, repo}))
	if run(args) == nil {
		t.Fatal("database-only handoff accepted work")
	}
	must(handoff([]string{"rollback", digest, repo}))
	if run(args) == nil {
		t.Fatal("accepted after rollback")
	}
	must(handoff([]string{"switch", digest, repo, path}))
	item["action"] = "rehearse"
	write(file, plan)
	if run(args) == nil {
		t.Fatal("accepted rehearsal as production intake")
	}
	item["action"] = "resume"
	write(file, plan)
	deploy := project.Deploy
	project.Deploy = "changed"
	write(path, project)
	if run(args) == nil {
		t.Fatal("accepted changed deployment adapter")
	}
	project.Deploy = deploy
	write(path, project)
	rawPlan, err := os.ReadFile(file)
	must(err)
	attempted := false
	_, err = store.ResumeLegacy(ctx, digest, []string{"GY-1", "GY-2"}, rawPlan, func(key string) (ledger.Brief, string, error) {
		attempted = true
		return ledger.Brief{Title: "Invoice", Criteria: "Download"}, head, nil
	})
	if !attempted || err == nil {
		t.Fatal("expected missing second item", err)
	}
	before, err := store.State(ctx)
	must(err)
	if len(before.Work) != 0 {
		t.Fatal("partial batch committed")
	}
	all := []string{"resume-item", digest, file, "--all"}
	results := make(chan error, 2)
	for _, request := range [][]string{all, args} {
		go func() { results <- run(request) }()
	}
	for range 2 {
		must(<-results)
	}
	state, err := store.State(ctx)
	must(err)
	if len(state.Work) != 1 {
		t.Fatal(state)
	}
	w := state.Work[0]
	if w.ResumedFrom != "GY-1" || w.Stage != "ready" || w.Goal != "Billing" || w.Head != head || w.Candidate != "" || w.Criteria != "AC1 · Download" || !slices.Equal(w.Proofs, []string{"unit:invoice", "smoke"}) {
		t.Fatal(w)
	}
	for _, stage := range []string{"queued", "review", "validation", "approved", "merged", "released", "live"} {
		result, err := project.Step(ctx, store, w.ID)
		must(err)
		after, err := store.Preview(ctx, w.ID)
		must(err)
		if after.Stage != stage || result.Outcome != "passed" {
			t.Fatalf("expected %s, got %+v %+v", stage, after, result)
		}
	}
	must(run(args))
	var recordedID int64
	must(dst.QueryRow(ctx, `SELECT r.work_id FROM mw_archive.resumptions r
        JOIN mw3_work a ON a.id=r.archived_id
        JOIN mw_archive.handoff h ON h.id=r.handoff_id
        WHERE h.digest=$1 AND h.phase='active' AND h.policy=$2
        AND a.body->'legacy'->>'key'='GY-1' AND a.body->>'stage'='held'`, digest, policy).Scan(&recordedID))
	if recordedID != w.ID {
		t.Fatal("missing link to original archive")
	}
	must(run(all))
	// An operator changes the delivery policy after the continuation went live.
	project.TestRunner = "test -f invoice && test -s invoice"
	write(path, project)
	_, changed, err := runner.Load(path)
	must(err)
	again := []string{"revalidate", digest, repo, policy}
	if err = handoff(again); err == nil || !strings.Contains(err.Error(), "bind the changed project") {
		t.Fatal("revalidated an unbound policy", err)
	}
	if run(args) == nil {
		t.Fatal("changed policy resumed without revalidation")
	}
	if err = handoff(again); err == nil || !strings.Contains(err.Error(), "pause dispatch") {
		t.Fatal("revalidated while dispatch was running", err)
	}
	must(run([]string{"pause"}))
	if handoff([]string{"revalidate", digest, repo, changed}) == nil {
		t.Fatal("accepted the current policy as the previous one")
	}
	must(handoff(again))
	if err = handoff(again); err == nil || !strings.Contains(err.Error(), "stale") {
		t.Fatal("accepted a stale revalidation", err)
	}
	must(run(args))
	held, err := store.State(ctx)
	must(err)
	if !held.Paused || len(held.Work) != 1 || held.Work[0].ID != w.ID {
		t.Fatal("revalidation changed dispatch or work", held)
	}
	plan["available_checks"] = []string{"test", "other"}
	write(file, plan)
	if run(args) == nil {
		t.Fatal("accepted changed plan")
	}
	if handoff([]string{"rollback", digest, repo}) == nil {
		t.Fatal("rollback discarded new work")
	}
	_, err = migrate.Adopt(ctx, dst, "status", digest, "", "")
	must(err)
}
