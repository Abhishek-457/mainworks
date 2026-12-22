package main

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

// extendTestlanes needs a bound project. This builds a disposable bare
// repository, binds its policy and pauses the project with a large queue.
func testLanesBoundProject(t *testing.T, ctx context.Context, db string) (string, string, string, func()) {
	t.Helper()
	root := t.TempDir()
	repo := filepath.Join(root, "repo")
	inRepo := root
	git := func(args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir = inRepo
		cmd.Env = []string{"PATH=" + os.Getenv("PATH"), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=T", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=T", "GIT_COMMITTER_EMAIL=t@example.invalid"}
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s", args, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--bare", "-b", "main", repo)
	inRepo = repo
	tree := git("mktree")
	base := git("commit-tree", tree, "-m", "base")
	head := git("commit-tree", tree, "-p", base, "-m", "submitted")
	git("update-ref", "refs/heads/main", base)
	git("-C", repo, "update-ref", "refs/heads/submission", head)

	p := runner.Project{
		Repo:       repo,
		Seconds:    600,
		Builder:    "exit 0",
		TestRunner: "exit 0",
		Review:     "exit 0",
		Validate:   "exit 0",
		Deploy:     "exit 0",
		Live:       "exit 0",
	}
	data, err := json.Marshal(p)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(root, "project.json")
	if err = os.WriteFile(path, data, 0600); err != nil {
		t.Fatal(err)
	}
	_, key, err := runner.Load(path)
	if err != nil {
		t.Fatal(err)
	}
	s, err := ledger.Open(ctx, db, key)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Bind(ctx, repo); err != nil {
		t.Fatal(err)
	}
	return root, path, key, s.Close
}

func testLanesWrite(t *testing.T, path string, mutate func(p *runner.Project), lanes any) string {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var raw map[string]any
	if err = json.Unmarshal(b, &raw); err != nil {
		t.Fatal(err)
	}
	if lanes == nil {
		delete(raw, runner.TestLanesKey)
	} else {
		raw[runner.TestLanesKey] = lanes
	}
	if mutate != nil {
		var p runner.Project
		data, _ := json.Marshal(raw)
		if err = json.Unmarshal(data, &p); err != nil {
			t.Fatal(err)
		}
		mutate(&p)
		if data, err = json.Marshal(p); err != nil {
			t.Fatal(err)
		}
		if err = json.Unmarshal(data, &raw); err != nil {
			t.Fatal(err)
		}
	}
	data, err := json.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	next := strings.TrimSuffix(path, ".json") + "-" + rand.Text() + ".json"
	if err = os.WriteFile(next, data, 0600); err != nil {
		t.Fatal(err)
	}
	return next
}

// testLanesTestQueue moves a freshly created item into the test queue, the
// way the builder hand-off does, and returns a synthetic commit id.
func testLanesTestQueue(t *testing.T, ctx context.Context, s *ledger.Store, id int64) {
	t.Helper()
	a, err := s.Claim(ctx, id, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "passed", Base: "m1", Head: testLanesSha(id, "h")}); err != nil {
		t.Fatal(err)
	}
}

func testLanesSha(id int64, seed string) string {
	out := seed
	for len(out) < 40 {
		out += fmt.Sprintf("%x", id)
	}
	return out[:40]
}

func TestExtendTestlanesWaitsForIdleAndPreservesQueue(t *testing.T) {
	db := pgtest.URL(t)
	ctx := t.Context()
	root, path, key, closeStore := testLanesBoundProject(t, ctx, db)
	defer closeStore()

	s, err := ledger.Open(ctx, db, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	var first int64
	for i := 0; i < 63; i++ {
		w, err := s.Create(ctx, "queue "+rand.Text(), "criteria", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		if i == 0 {
			first = w.ID
		}
	}
	// A shared database may already contain work from other projects.
	a, err := s.Claim(ctx, first, time.Minute)
	if err != nil {
		t.Fatal(err)
	}
	if a.Stage != "building" {
		t.Fatalf("first claim is %s", a.Stage)
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}

	t.Setenv("MW_DATABASE_URL", db)
	t.Setenv("MW_PROJECT", path)
	next := testLanesWrite(t, path, nil, 4)
	err = extendTestlanes([]string{next})
	if err == nil || !strings.Contains(err.Error(), "no assignment is active") {
		t.Fatalf("err=%v", err)
	}

	admin, err := pgx.Connect(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	var policy string
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", filepath.Join(root, "repo")).Scan(&policy); err != nil {
		t.Fatal(err)
	}
	if policy != key {
		t.Fatal("the refusal still changed the policy")
	}
	var history int
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_policy_history WHERE repo=$1", filepath.Join(root, "repo")).Scan(&history); err != nil {
		t.Fatal(err)
	}
	if history != 0 {
		t.Fatal("the refusal recorded history")
	}
	var work, queued int
	if err = admin.QueryRow(ctx, "SELECT count(*), count(*) FILTER (WHERE body->>'stage'='ready') FROM mw3_work WHERE project=(SELECT project FROM mw3_projects WHERE repo=$1)", filepath.Join(root, "repo")).Scan(&work, &queued); err != nil {
		t.Fatal(err)
	}
	if work != 63 || queued != 62 {
		t.Fatalf("work=%d queued=%d", work, queued)
	}
	if paused, err := s.Paused(ctx); err != nil || !paused {
		t.Fatalf("paused=%v err=%v", paused, err)
	}
	// Mismatched settings are refused by the same command before the ledger.
	bad := testLanesWrite(t, path, func(p *runner.Project) { p.Seconds = 900 }, 4)
	if err = extendTestlanes([]string{bad}); err == nil || !strings.Contains(err.Error(), "changes more than") {
		t.Fatalf("err=%v", err)
	}
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "retry", Detail: "interrupted"}); err != nil {
		t.Fatal(err)
	}
	if err = extendTestlanes([]string{next}); err != nil {
		t.Fatal(err)
	}
	_, expected, err := runner.Load(next)
	if err != nil {
		t.Fatal(err)
	}
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", filepath.Join(root, "repo")).Scan(&policy); err != nil || policy != expected {
		t.Fatal(policy, err)
	}
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_work WHERE project=(SELECT project FROM mw3_projects WHERE repo=$1)", filepath.Join(root, "repo")).Scan(&work); err != nil || work != 63 {
		t.Fatal(work, err)
	}
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_policy_history WHERE repo=$1", filepath.Join(root, "repo")).Scan(&history); err != nil || history != 1 {
		t.Fatal(history, err)
	}
}

// The mechanism extend-testlanes relies on still refuses stale and
// concurrent swaps, records history and keeps work, holds and gates.
func TestExtendPolicyMechanismStaysSafe(t *testing.T) {
	db := pgtest.URL(t)
	ctx := t.Context()
	_, path, key, closeStore := testLanesBoundProject(t, ctx, db)
	defer closeStore()

	grown := testLanesWrite(t, path, func(p *runner.Project) {
		p.BuilderAccounts = []string{"a", "b"}
		p.ReviewAccounts = []string{"a", "b", "c"}
	}, nil)
	next, nextKey, err := runner.Load(grown)
	if err != nil {
		t.Fatal(err)
	}
	s, err := ledger.Open(ctx, db, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	// Stale call: the bound key moved on before this swap runs.
	if err = s.ExtendPolicy(ctx, next.Repo, "stale-"+key, nextKey, "stale"); err == nil {
		t.Fatal("accepted a stale policy")
	}
	if err = s.ExtendPolicy(ctx, next.Repo, key, nextKey, "extend-testlanes rehearsal"); err != nil {
		t.Fatal(err)
	}
	if err = s.ExtendPolicy(ctx, next.Repo, key, nextKey, "repeat"); err == nil {
		t.Fatal("replayed an already applied extension")
	}
	admin, err := pgx.Connect(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	var notes []string
	rows, err := admin.Query(ctx, "SELECT note FROM mw3_policy_history WHERE repo=$1 ORDER BY id", next.Repo)
	if err != nil {
		t.Fatal(err)
	}
	for rows.Next() {
		var note string
		if err = rows.Scan(&note); err != nil {
			t.Fatal(err)
		}
		notes = append(notes, note)
	}
	rows.Close()
	if len(notes) != 1 || !strings.Contains(notes[0], "extend-testlanes") {
		t.Fatalf("history=%v", notes)
	}
	var paused bool
	if err = admin.QueryRow(ctx, "SELECT coalesce((SELECT paused FROM mw3_control WHERE project=(SELECT project FROM mw3_projects WHERE repo=$1) ORDER BY id DESC LIMIT 1),false)", next.Repo).Scan(&paused); err != nil {
		t.Fatal(err)
	}
	if !paused {
		t.Fatal("the extension unpaused the project")
	}
}

// testLanesAdvance drives one item through the pipeline with the real claim
// and finish calls until it reaches want (review, validation or approved).
func testLanesAdvance(t *testing.T, ctx context.Context, s *ledger.Store, id int64, want string) {
	t.Helper()
	for {
		w, err := s.Preview(ctx, id)
		if err != nil {
			t.Fatal(err)
		}
		if w.Stage == want {
			return
		}
		claim := s.ClaimAutomatic
		if w.Stage == "ready" {
			claim = s.Claim
		}
		a, err := claim(ctx, id, time.Minute)
		if err != nil {
			t.Fatalf("claim %d in %s: %v", id, w.Stage, err)
		}
		r := ledger.Result{Outcome: "passed"}
		switch a.Stage {
		case "ready", "building":
			r.Head, r.Base = testLanesSha(id, "h"), "m1"
		case "verifying":
			r.Candidate, r.Base = testLanesSha(id, "c"), a.QueueBase
			if r.Base == "" {
				r.Base = "m1"
			}
		}
		if err = s.Finish(ctx, a, r); err != nil {
			t.Fatalf("finish %d in %s: %v", id, w.Stage, err)
		}
	}
}

// captureStdout runs fn while everything it prints to stdout is returned.
func captureStdout(t *testing.T, fn func() error) (string, error) {
	t.Helper()
	old := os.Stdout
	r, w, err := os.Pipe()
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout = w
	done := make(chan string, 1)
	go func() {
		out, err := io.ReadAll(r)
		if err != nil {
			t.Errorf("read stdout: %v", err)
		}
		done <- string(out)
	}()
	fnErr := fn()
	w.Close()
	os.Stdout = old
	return <-done, fnErr
}

// Lowering capacity is refused while speculative work waits in any of the
// ordered pipeline stages, including after an earlier policy move, and once
// nothing is pending the rollback applies through the same transactional
// path.
func TestExtendTestlanesReductionGuard(t *testing.T) {
	db := pgtest.URL(t)
	ctx := t.Context()
	_, path, key, closeStore := testLanesBoundProject(t, ctx, db)
	defer closeStore()
	four := testLanesWrite(t, path, nil, 4)
	s, err := ledger.Open(ctx, db, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(2)
	repo := filepath.Join(filepath.Dir(path), "repo")

	// Move the policy once first: after this raise the bound policy differs
	// from the original project key that mw3_work rows keep forever.
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MW_DATABASE_URL", db)
	t.Setenv("MW_PROJECT", path)
	if err = extendTestlanes([]string{four}); err != nil {
		t.Fatal(err)
	}
	admin, err := pgx.Connect(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	var project string
	if err = admin.QueryRow(ctx, "SELECT project FROM mw3_projects WHERE repo=$1", repo).Scan(&project); err != nil {
		t.Fatal(err)
	}
	_, fourKey, err := runner.Load(four)
	if err != nil {
		t.Fatal(err)
	}
	var policy string
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", repo).Scan(&policy); err != nil || policy != fourKey || policy == project {
		t.Fatal(policy, project, err)
	}

	ns, err := ledger.Open(ctx, db, fourKey)
	if err != nil {
		t.Fatal(err)
	}
	defer ns.Close()
	if err = ns.Bind(ctx, repo); err != nil {
		t.Fatal(err)
	}
	ns.SetLanes(4)
	if err = ns.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	ids := make([]int64, 0, 3)
	for i := 0; i < 3; i++ {
		w, err := ns.Create(ctx, "queue "+rand.Text(), "criteria", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		testLanesAdvance(t, ctx, ns, w.ID, []string{"review", "validation", "approved"}[i])
		ids = append(ids, w.ID)
	}
	if err = ns.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	if pending, err := ns.PendingTestWork(ctx, repo); err != nil || pending != 3 {
		t.Fatalf("pending=%d err=%v, want the speculative review, validation and approval", pending, err)
	}

	t.Setenv("MW_PROJECT", four)
	down := testLanesWrite(t, four, nil, 1)
	err = extendTestlanes([]string{down})
	if err == nil || !strings.Contains(err.Error(), "pending") || !strings.Contains(err.Error(), "3 item(s)") {
		t.Fatalf("err=%v, want a refusal naming the pending tests", err)
	}
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", repo).Scan(&policy); err != nil || policy != fourKey {
		t.Fatal("the refused reduction still changed the policy", policy, err)
	}
	var history int
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_policy_history WHERE repo=$1", repo).Scan(&history); err != nil || history != 1 {
		t.Fatal(history, err)
	}

	// Nothing is speculative once every item left the pipeline stages.
	if _, err = admin.Exec(ctx, `UPDATE mw3_work SET body=jsonb_set(body,'{stage}','"live"') WHERE project=$1 AND body->>'stage' IN ('review','validation','approved')`, project); err != nil {
		t.Fatal(err)
	}
	if pending, err := ns.PendingTestWork(ctx, repo); err != nil || pending != 0 {
		t.Fatalf("pending=%d err=%v", pending, err)
	}
	if err = extendTestlanes([]string{down}); err != nil {
		t.Fatal(err)
	}
	_, downKey, err := runner.Load(down)
	if err != nil {
		t.Fatal(err)
	}
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", repo).Scan(&policy); err != nil || policy != downKey {
		t.Fatal(policy, err)
	}
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_policy_history WHERE repo=$1", repo).Scan(&history); err != nil || history != 2 {
		t.Fatal(history, err)
	}
	if paused, err := ns.Paused(ctx); err != nil || !paused {
		t.Fatalf("paused=%v err=%v", paused, err)
	}
}

// The positive scenario with #6012 integrated: one validation waits for a
// human, 63 independent items sit queued, one lane blocks every new test,
// and after the operator raises one lane to four once the last lease ended,
// exactly four automatic test claims follow - without releasing the
// validator, without a fifth claim and with merges strictly serialized in
// lane order. The command runs through the real dispatch in run() and the
// project is re-opened from the new file while still paused.
func TestExtendTestlanesGrowsQueueCapacity(t *testing.T) {
	db := pgtest.URL(t)
	ctx := t.Context()
	_, path, _, closeStore := testLanesBoundProject(t, ctx, db)
	defer closeStore()
	serial := testLanesWrite(t, path, nil, 1)
	_, key, err := runner.Load(serial)
	if err != nil {
		t.Fatal(err)
	}
	s, err := ledger.Open(ctx, db, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	s.SetLanes(1)
	repo := filepath.Join(filepath.Dir(path), "repo")
	if err = s.Bind(ctx, repo); err != nil {
		t.Fatal(err)
	}
	admin, err := pgx.Connect(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	project := func(t *testing.T) string {
		t.Helper()
		var p string
		if err := admin.QueryRow(ctx, "SELECT project FROM mw3_projects WHERE repo=$1", repo).Scan(&p); err != nil {
			t.Fatal(err)
		}
		return p
	}
	ids := make([]int64, 0, 64)
	for i := 0; i < 64; i++ {
		w, err := s.Create(ctx, "queue "+rand.Text(), "criteria", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		testLanesTestQueue(t, ctx, s, w.ID)
		ids = append(ids, w.ID)
	}
	// One validation waits for a human: no dispatch lane, no assignment.
	if _, err = admin.Exec(ctx, `UPDATE mw3_work SET body=jsonb_set(jsonb_set(body,'{stage}','"validation"'),'{waiting}','"Waiting for a human validator"') WHERE project=$1 AND id=$2`, project(t), ids[0]); err != nil {
		t.Fatal(err)
	}

	// A single lane admits exactly one test.
	a, err := s.ClaimAutomatic(ctx, ids[1], time.Minute)
	if err != nil {
		t.Fatalf("the single lane denied the first test: %v", err)
	}
	if a.Stage != "verifying" {
		t.Fatalf("claim %d is %s, want a test claim", ids[1], a.Stage)
	}
	if _, err = s.ClaimAutomatic(ctx, ids[2], time.Minute); err == nil {
		t.Fatal("a second test started on one lane")
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}

	t.Setenv("MW_DATABASE_URL", db)
	t.Setenv("MW_PROJECT", serial)
	next := testLanesWrite(t, serial, nil, 4)
	if err = run([]string{"extend-testlanes", next}); err == nil || !strings.Contains(err.Error(), "no assignment is active") {
		t.Fatalf("err=%v, want an active-assignment refusal", err)
	}
	// The operator waits for the lease to end, as mw state shows.
	if err = s.Finish(ctx, a, ledger.Result{Outcome: "retry", Detail: "interrupted"}); err != nil {
		t.Fatal(err)
	}
	out, err := captureStdout(t, func() error { return run([]string{"extend-testlanes", next}) })
	if err != nil {
		t.Fatal(err)
	}
	for _, hint := range []string{"from 1 to 4", "stays paused", "set TestLanes in the project file before binding", "binds TestLanes into the policy (issue #6012)"} {
		if !strings.Contains(out, hint) {
			t.Fatalf("instructions %q miss %q", out, hint)
		}
	}
	_, nextKey, err := runner.Load(next)
	if err != nil {
		t.Fatal(err)
	}
	var policy string
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", repo).Scan(&policy); err != nil || policy != nextKey {
		t.Fatal(policy, err)
	}
	var history int
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_policy_history WHERE repo=$1 AND old_policy=$2 AND new_policy=$3", repo, key, nextKey).Scan(&history); err != nil || history != 1 {
		t.Fatal(history, err)
	}

	// Re-open the same paused project from the new file, as a restarted
	// process does.
	ns, err := ledger.Open(ctx, db, nextKey)
	if err != nil {
		t.Fatal(err)
	}
	defer ns.Close()
	if err = ns.Bind(ctx, repo); err != nil {
		t.Fatal(err)
	}
	if paused, err := ns.Paused(ctx); err != nil || !paused {
		t.Fatalf("the extension unpaused the project: paused=%v err=%v", paused, err)
	}
	ns.SetLanes(4)
	if err = ns.Pause(ctx, false); err != nil {
		t.Fatal(err)
	}
	// Four independent tests claim in parallel. Each claim publishes its
	// synthetic candidate on the previous candidate as base before the next
	// item may enter.
	base := "m1"
	var claimed []ledger.Assignment
	var cands []string
	for _, id := range ids[1:] {
		w, err := ns.Preview(ctx, id)
		if err != nil || w.Stage != "queued" || w.Failures > 0 || w.RetryAt != nil {
			continue // the waiting validator and the retried item
		}
		a, err := ns.ClaimAutomatic(ctx, id, time.Minute)
		if err != nil {
			t.Fatalf("claim %d on lane %d: %v", id, len(claimed)+1, err)
		}
		if a.Stage != "verifying" {
			t.Fatalf("claim %d is %s, want a test claim", id, a.Stage)
		}
		cand := testLanesSha(id, "c")
		if err = ns.PrepareCandidates(ctx, []ledger.Assignment{a}, base, cand); err != nil {
			t.Fatalf("prepare %d: %v", id, err)
		}
		base = cand
		claimed = append(claimed, a)
		cands = append(cands, cand)
		if len(claimed) == 4 {
			break
		}
	}
	if len(claimed) != 4 {
		t.Fatalf("claimed=%d, want four automatic test claims on four lanes", len(claimed))
	}
	// Every lane is busy now: the fifth test waits.
	for _, id := range ids[1:] {
		w, err := ns.Preview(ctx, id)
		if err != nil || w.Stage != "queued" || w.Failures > 0 || w.RetryAt != nil {
			continue
		}
		if _, err = ns.ClaimAutomatic(ctx, id, time.Minute); err == nil {
			t.Fatal("a fifth test claimed a lane")
		}
		break
	}
	// Advance the two earliest lanes through review and validation to
	// approval with the real claim and finish path.
	for i := 0; i < 2; i++ {
		a := claimed[i]
		// PrepareCandidates moved the leased row onto the candidate, so the
		// assignment must follow before the verdict binds.
		a.Candidate = cands[i]
		a.Base = "m1"
		if i > 0 {
			a.Base = cands[i-1]
		}
		if err = ns.Finish(ctx, a, ledger.Result{Outcome: "passed", Candidate: cands[i], Base: a.Base}); err != nil {
			t.Fatal(err)
		}
		testLanesAdvance(t, ctx, ns, a.ID, "approved")
	}
	// Merge serialization: the later approval may not claim the writer
	// while the earlier lane's approval is still unclaimed.
	if _, err = ns.ClaimAutomatic(ctx, claimed[1].ID, time.Minute); !errors.Is(err, ledger.ErrBusy) {
		t.Fatalf("a later lane claimed the merge writer ahead of lane one: err=%v", err)
	}
	w1, err := ns.Preview(ctx, claimed[0].ID)
	if err != nil {
		t.Fatal(err)
	}
	a1, err := ns.ClaimReserved(ctx, w1, time.Minute, true)
	if err != nil {
		t.Fatal(err)
	}
	if err = ns.Finish(ctx, a1, ledger.Result{Outcome: "passed"}); err != nil {
		t.Fatal(err)
	}
	w2, err := ns.Preview(ctx, claimed[1].ID)
	if err != nil {
		t.Fatal(err)
	}
	a2, err := ns.ClaimReserved(ctx, w2, time.Minute, true)
	if err != nil {
		t.Fatal("the later lane could not claim the writer after lane one merged", err)
	}
	_ = a2
	var work int
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_work WHERE project=$1", project(t)).Scan(&work); err != nil || work != 64 {
		t.Fatal(work, err)
	}
	var merged, approved int
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_work WHERE project=$1 AND body->>'stage'='merged'", project(t)).Scan(&merged); err != nil || merged != 1 {
		t.Fatal("merged stages", merged, err)
	}
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_work WHERE project=$1 AND body->>'stage'='approved'", project(t)).Scan(&approved); err != nil || approved != 1 {
		t.Fatal("approved stages", approved, err)
	}
	var validatorActive int
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_work WHERE project=$1 AND body->>'stage'='validation' AND expires IS NOT NULL", project(t)).Scan(&validatorActive); err != nil || validatorActive != 0 {
		t.Fatal("the waiting validator received an assignment")
	}
	if w0, err := ns.Preview(ctx, ids[0]); err != nil || w0.Waiting == "" {
		t.Fatal("the waiting validator was released", w0, err)
	}
}

// A stale or concurrent extend-testlanes call loses against the transactional
// mechanism: exactly one of two racing calls applies and a call carrying a
// key that already moved changes nothing.
func TestExtendTestlanesStaleAndConcurrentCalls(t *testing.T) {
	db := pgtest.URL(t)
	ctx := t.Context()
	_, path, key, closeStore := testLanesBoundProject(t, ctx, db)
	defer closeStore()
	s, err := ledger.Open(ctx, db, key)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	repo := filepath.Join(filepath.Dir(path), "repo")
	for i := 0; i < 3; i++ {
		w, err := s.Create(ctx, "queue "+rand.Text(), "criteria", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		testLanesTestQueue(t, ctx, s, w.ID)
	}
	if err = s.Pause(ctx, true); err != nil {
		t.Fatal(err)
	}
	t.Setenv("MW_DATABASE_URL", db)
	t.Setenv("MW_PROJECT", path)
	four := testLanesWrite(t, path, nil, 4)
	if err = extendTestlanes([]string{four}); err != nil {
		t.Fatal(err)
	}
	_, fourKey, err := runner.Load(four)
	if err != nil {
		t.Fatal(err)
	}
	admin, err := pgx.Connect(ctx, db)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close(ctx)
	var policy string
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", repo).Scan(&policy); err != nil || policy != fourKey {
		t.Fatal(policy, err)
	}

	// Stale call: the operator still holds the pre-raise key.
	stale := testLanesWrite(t, path, nil, 3)
	err = extendTestlanes([]string{stale})
	if err == nil || !strings.Contains(err.Error(), "bound policy differs") {
		t.Fatalf("err=%v, want a stale refusal", err)
	}
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", repo).Scan(&policy); err != nil || policy != fourKey {
		t.Fatal("the stale call changed the policy", policy, err)
	}

	// Concurrent calls: two operators raise four lanes to eight at once.
	t.Setenv("MW_PROJECT", four)
	eight1 := testLanesWrite(t, four, nil, 8)
	eight2 := testLanesWrite(t, four, nil, 8)
	results := make(chan error, 2)
	for _, next := range []string{eight1, eight2} {
		go func(next string) { results <- extendTestlanes([]string{next}) }(next)
	}
	applied := 0
	var failures []string
	for range 2 {
		if err = <-results; err == nil {
			applied++
		} else {
			failures = append(failures, err.Error())
		}
	}
	if applied != 1 {
		t.Fatalf("applied=%d, want exactly one of two racing calls to win; errors=%v", applied, failures)
	}
	_, eightKey, err := runner.Load(eight1)
	if err != nil {
		t.Fatal(err)
	}
	if err = admin.QueryRow(ctx, "SELECT policy FROM mw3_projects WHERE repo=$1", repo).Scan(&policy); err != nil || policy != eightKey {
		t.Fatal(policy, err)
	}
	var work int
	if err = admin.QueryRow(ctx, "SELECT count(*) FROM mw3_work WHERE project=(SELECT project FROM mw3_projects WHERE repo=$1)", repo).Scan(&work); err != nil || work != 3 {
		t.Fatal(work, err)
	}
	if paused, err := s.Paused(ctx); err != nil || !paused {
		t.Fatalf("paused=%v err=%v", paused, err)
	}
}
