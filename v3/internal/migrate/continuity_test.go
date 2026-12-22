package migrate

import (
	"bytes"
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/jackc/pgx/v5"
)

func testMirror(t *testing.T) (string, []string) {
	t.Helper()
	dir := t.TempDir()
	git := func(args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = dir
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=Test", "GIT_AUTHOR_EMAIL=test@example.invalid", "GIT_COMMITTER_NAME=Test", "GIT_COMMITTER_EMAIL=test@example.invalid"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatal(err, string(out))
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--bare", "-b", "main")
	tree := git("mktree")
	main := git("commit-tree", tree, "-m", "base")
	branch := git("commit-tree", tree, "-p", main, "-m", "branch")
	orphan := git("commit-tree", tree, "-p", main, "-m", "orphan")
	git("update-ref", "refs/heads/main", main)
	git("update-ref", "refs/heads/topic", branch)
	before := git("show-ref")
	t.Cleanup(func() {
		if git("show-ref") != before {
			t.Error("audit changed refs")
		}
	})
	return dir, []string{main, branch, orphan, strings.Repeat("a", 40), ""}
}

func TestContinuity(t *testing.T) {
	repo, heads := testMirror(t)
	var items []map[string]any
	for i, head := range heads {
		items = append(items, map[string]any{"id": string(rune('a' + i)), "key": "GY-" + string(rune('1'+i)), "title": "SECRET", "head": head, "stage": "build", "criteria": []any{map[string]any{"text": "SECRET", "proofs": []string{"SECRET"}}}})
	}
	items[0]["stage"] = "done"
	items[1]["assigned"] = true
	items[1]["hold"] = map[string]string{"reason": "SECRET"}
	items[1]["dependencies"] = []string{"a", "GY-3", "SECRET"}
	items[1]["blocker"] = "SECRET"
	items[2]["criteria"] = []any{}
	items[3]["stage"] = "done"
	raw, err := json.Marshal(map[string]any{"digest": "digest", "rows": map[string]int{"work_items": 5, "worker_checks": 1}, "work": items, "checks": []any{map[string]string{"work_id": "GY-2", "outcome": "pending", "head": heads[2]}}})
	if err != nil {
		t.Fatal(err)
	}
	report, err := reconcile(context.Background(), raw, "digest", repo)
	if err != nil {
		t.Fatal(err)
	}
	if got := report.Unfinished[0]; got.Head != heads[1] || len(got.PendingHeads) != 1 || got.PendingHeads[0] != heads[2] {
		t.Fatal(got)
	}
	if report.Main != heads[0] || report.Shallow || len(report.Unfinished) != 3 || len(report.DoneExceptions) != 1 {
		t.Fatal(report)
	}
	for _, key := range strings.Fields("no_candidate on_main other_ref unreferenced missing assigned held blocked pending_checks missing_dependencies unfinished_dependency no_criteria") {
		if report.Totals[key] != 1 {
			t.Fatal(key, report.Totals)
		}
	}
	if report.UnfinishedTotals["proof_requirements"] != 2 || report.Unfinished[0].WaitingOn[0] != "GY-3" {
		t.Fatal(report)
	}
	output, err := json.Marshal(report)
	if err != nil || bytes.Contains(output, []byte("SECRET")) {
		t.Fatal("unsafe report")
	}
	if _, err = reconcile(context.Background(), raw, "digest", t.TempDir()); err == nil {
		t.Fatal("invalid mirror accepted")
	}
}

func TestContinuityReadOnly(t *testing.T) {
	url := os.Getenv("MW_TEST_DATABASE_URL")
	if url == "" {
		t.Skip("set MW_TEST_DATABASE_URL to a disposable database")
	}
	ctx := context.Background()
	db, err := pgx.Connect(ctx, url)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close(ctx)
	file := filepath.Join(t.TempDir(), "backup")
	if err = os.WriteFile(file, zipped(t), 0600); err != nil {
		t.Fatal(err)
	}
	report, err := Archive(ctx, db, "import", file)
	if err != nil {
		t.Fatal(err)
	}
	digest := report["digest"].(string)
	defer Archive(ctx, db, "rollback", digest)
	if _, err = db.Exec(ctx, "SET default_transaction_read_only = on"); err != nil {
		t.Fatal(err)
	}
	defer db.Exec(ctx, "RESET default_transaction_read_only")
	repo, _ := testMirror(t)
	r, err := Continuity(ctx, db, digest, repo)
	if err != nil {
		t.Fatal(err)
	}
	if r.UnfinishedTotals["missing"] != 1 || r.UnfinishedTotals["policy_checks"] != 1 || r.Totals["proof_requirements"] != 1 {
		t.Fatal(r)
	}
}
