package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/pgtest"
	"mainworks.local/v3/internal/runner"
)

// TestInterruptedStepReleasesLease drives a real mw process against a
// disposable PostgreSQL cluster and bare Git repository. A long-running fake
// Builder keeps the assignment leased while SIGTERM reaches mw. The interrupted
// pre-publication assignment must release promptly through the normal Finish
// path, keep the Builder checkpoint, leave no surviving child and never record
// a stale result after another worker takes the expired lease over. An
// interrupted interactive QA run is released as a plain retry, never as a
// human attention hold.
func TestInterruptedStepReleasesLease(t *testing.T) {
	ctx := t.Context()
	url := pgtest.URL(t)
	suffix := strings.ToLower(fmt.Sprintf("%x", time.Now().UnixNano()))

	bin := filepath.Join(t.TempDir(), "mw")
	build := exec.Command("go", "build", "-o", bin, "./cmd/mw")
	build.Dir = "../.."
	if out, err := build.CombinedOutput(); err != nil {
		t.Fatalf("build mw: %v\n%s", err, out)
	}

	repo := filepath.Join(t.TempDir(), "origin.git")
	if err := os.MkdirAll(repo, 0700); err != nil {
		t.Fatal(err)
	}
	gitEnv := append(os.Environ(), "GIT_CONFIG_GLOBAL=/dev/null", "GIT_CONFIG_NOSYSTEM=1", "GIT_AUTHOR_NAME=T", "GIT_AUTHOR_EMAIL=t@example.invalid", "GIT_COMMITTER_NAME=T", "GIT_COMMITTER_EMAIL=t@example.invalid")
	git := func(args ...string) string {
		cmd := exec.Command("git", args...)
		cmd.Dir = repo
		cmd.Env = gitEnv
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
		return strings.TrimSpace(string(out))
	}
	git("init", "--bare", "-b", "main", ".")
	var empty bytes.Buffer
	treeCmd := exec.Command("git", "mktree")
	treeCmd.Dir = repo
	treeCmd.Env = gitEnv
	treeCmd.Stdin = &empty
	tree, err := treeCmd.Output()
	if err != nil {
		t.Fatal(err)
	}
	git("-C", repo, "update-ref", "refs/heads/main", git("commit-tree", strings.TrimSpace(string(tree)), "-m", "base"))

	// The fake Builder encodes its scratch paths in the work title. The
	// interrupted attempt starts a long child the process group must reap.
	builder := fmt.Sprintf(`#!/bin/sh
d=/tmp/mw-interrupt-$MW_TITLE
mkdir -p "$d"
case "$MW_TITLE" in
A*)
  if [ -z "$MW_RESUMED" ]; then
    echo start >> "$d/log"
    sleep 120 & echo $! > "$d/child"
    printf 'interrupted edit\n' > edit.txt
    git add -A
    git -c user.email=b@l -c user.name=B commit -qm wip
    wait
    exit 0
  fi
  printf 'resumed edit\n' >> edit.txt
  ;;
B*)
  echo start >> "$d/log"
  sleep 120
  exit 0
;;
*)
  printf 'ordinary change\n' > "feat-$MW_TITLE.txt"
;;
esac
git add -A
git -c user.email=b@l -c user.name=B commit -qm "$MW_TITLE"
`)
	dir := t.TempDir()
	builderPath := filepath.Join(dir, "builder")
	if err := os.WriteFile(builderPath, []byte(builder), 0700); err != nil {
		t.Fatal(err)
	}
	// Interactive QA wrapper. The first attempt blocks so the test can TERM a
	// mw run during validation; the resumed attempt passes at once.
	qa := fmt.Sprintf(`#!/bin/sh
d=/tmp/mw-qa-%s
mkdir -p "$d"
echo start >> "$d/log"
if [ ! -f "$d/first" ]; then
  touch "$d/first"
  echo $$ > "$d/pid.tmp"
  mv "$d/pid.tmp" "$d/pid"
  sleep 90
fi
base64 -d > "$MW_QA_DIR/1.png" <<'PNG'
iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==
PNG
printf '%%s' "$MW_REVISION" > "$MW_OBSERVED_REVISION"
printf '{"Revision":"%%s","Verdict":"pass","Reason":"ok"}' "$MW_REVISION" > "$MW_QA_RESULT"
`, suffix)
	qaPath := filepath.Join(dir, "qa")
	if err := os.WriteFile(qaPath, []byte(qa), 0700); err != nil {
		t.Fatal(err)
	}
	qaArchive := filepath.Join(dir, "qa-archive")
	if err := os.MkdirAll(qaArchive, 0700); err != nil {
		t.Fatal(err)
	}
	// Deployment and live check both confirm the revision they observe.
	deploy := `#!/bin/sh
printf '%s' "$MW_REVISION" > "$MW_OBSERVED_REVISION"
`
	deployPath := filepath.Join(dir, "deploy")
	if err := os.WriteFile(deployPath, []byte(deploy), 0700); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		for _, title := range []string{"A" + suffix, "B" + suffix, "C" + suffix, "D" + suffix + "[UX]"} {
			os.RemoveAll("/tmp/mw-interrupt-" + title)
		}
		os.RemoveAll("/tmp/mw-qa-" + suffix)
	})
	projectFile := filepath.Join(dir, "project.json")
	project := fmt.Sprintf(`{"Repo":%q,"Seconds":120,"Builder":%q,"TestRunner":":","Review":":","Validate":":","Deploy":%q,"Live":%q,"InteractiveQA":%q,"QAArchive":%q}`, repo, builderPath, deployPath, deployPath, qaPath, qaArchive)
	if err := os.WriteFile(projectFile, []byte(project), 0600); err != nil {
		t.Fatal(err)
	}

	// The mw process keys its ledger rows by the trusted project policy, so
	// the test store must use the same key.
	var s *ledger.Store
	if _, key, err := runner.Load(projectFile); err != nil {
		t.Fatal(err)
	} else if s, err = ledger.Open(ctx, url, key); err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	mk := func(title string) int64 {
		w, err := s.Create(ctx, title, "criteria", 0, 1)
		if err != nil {
			t.Fatal(err)
		}
		return w.ID
	}
	idA, idB, idC, idD := mk("A"+suffix), mk("B"+suffix), mk("C"+suffix), mk("D"+suffix+"[UX]")

	run := func(command string, id int64, deadline time.Duration) (int, error, string) {
		cmd := exec.Command(bin, command, fmt.Sprint(id))
		cmd.Env = append(os.Environ(), "MW_DATABASE_URL="+url, "MW_PROJECT="+projectFile, "MW_TEST_POSTGRES_BIN=")
		var out bytes.Buffer
		cmd.Stdout, cmd.Stderr = &out, &out
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		done := make(chan error, 1)
		go func() { done <- cmd.Wait() }()
		select {
		case err := <-done:
			return cmd.ProcessState.ExitCode(), err, out.String()
		case <-time.After(deadline):
			cmd.Process.Kill()
			<-done
			t.Fatalf("mw %s %d exceeded %v: %s", command, id, deadline, out.String())
			return 0, nil, ""
		}
	}
	wait := func(cond func() bool, limit time.Duration, what string) {
		t.Helper()
		deadline := time.Now().Add(limit)
		for time.Now().Before(deadline) {
			if cond() {
				return
			}
			time.Sleep(100 * time.Millisecond)
		}
		t.Fatalf("timed out waiting for %s", what)
	}
	scratch := func(title, name string) string {
		return filepath.Join("/tmp", "mw-interrupt-"+title, name)
	}
	// workAt reads the row with the expires column; Work.Expires from Preview
	// is never populated.
	workAt := func(id int64) ledger.Work {
		t.Helper()
		st, err := s.State(ctx)
		if err != nil {
			t.Fatal(err)
		}
		for _, w := range st.Work {
			if w.ID == id {
				return w
			}
		}
		t.Fatalf("work %d not found", id)
		return ledger.Work{}
	}

	// 1. TERM during a long build: prompt release, checkpoint, no orphan.
	cmdA := exec.Command(bin, "step", fmt.Sprint(idA))
	cmdA.Env = append(os.Environ(), "MW_DATABASE_URL="+url, "MW_PROJECT="+projectFile, "MW_TEST_POSTGRES_BIN=")
	var outA bytes.Buffer
	cmdA.Stdout, cmdA.Stderr = &outA, &outA
	if err := cmdA.Start(); err != nil {
		t.Fatal(err)
	}
	doneA := make(chan error, 1)
	go func() { doneA <- cmdA.Wait() }()
	childFile := scratch("A"+suffix, "child")
	startWait := time.After(20 * time.Second)
	for {
		if _, err := os.Stat(childFile); err == nil {
			break
		}
		select {
		case err := <-doneA:
			t.Fatalf("mw step A exited early: %v %s", err, outA.String())
		case <-startWait:
			t.Fatalf("fake Builder never started; mw says: %s", outA.String())
		case <-time.After(100 * time.Millisecond):
		}
	}
	child := strings.TrimSpace(string(mustRead(t, childFile)))
	started := time.Now()
	if err := cmdA.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-doneA:
		if err == nil {
			t.Fatalf("interrupted step exited 0: %s", outA.String())
		}
		if code := cmdA.ProcessState.ExitCode(); code != 1 {
			t.Fatalf("interrupted step exit %d: %s", code, outA.String())
		}
	case <-time.After(45 * time.Second):
		cmdA.Process.Kill()
		t.Fatalf("TERM did not stop mw within 45s (Builder sleeps 120s): %s", outA.String())
	}
	if elapsed := time.Since(started); elapsed > 45*time.Second {
		t.Fatalf("release took %v", elapsed)
	}
	// The child tree did not survive mw.
	wait(func() bool { return !processAlive(child) }, 10*time.Second, "Builder child exit")
	if processAlive(child) {
		t.Fatalf("child %s survived mw", child)
	}
	// The lease released promptly through the normal Finish path.
	w := workAt(idA)
	if w.Stage != "rework" || w.Owner != "" || w.Expires != nil {
		t.Fatalf("interrupted assignment not released: stage=%q owner=%q expires=%v", w.Stage, w.Owner, w.Expires)
	}
	// Builder edits were checkpointed for recovery.
	var cp struct {
		Active bool
		Edits  []struct {
			Name string
			Data []byte
		}
	}
	cpData := mustRead(t, filepath.Join(repo+".mw-recovery", fmt.Sprint(idA), "checkpoint.json"))
	if err := json.Unmarshal(cpData, &cp); err != nil {
		t.Fatal(err)
	}
	if cp.Active || len(cp.Edits) != 1 || cp.Edits[0].Name != "edit.txt" || string(cp.Edits[0].Data) != "interrupted edit\n" {
		t.Fatalf("checkpoint lost Builder edits: %s", cpData)
	}
	// Exactly one attempt ran.
	if lines := startLines(t, scratch("A"+suffix, "log")); lines != 1 {
		t.Fatalf("interrupted Builder attempt count %d", lines)
	}

	// 2. Checkpoint recovery: the next step resumes the saved edits and passes.
	code, err, out := run("step", idA, 90*time.Second)
	if code != 0 {
		t.Fatalf("resume step failed (%d): %v %s", code, err, out)
	}
	if w = workAt(idA); w.Stage != "queued" {
		t.Fatalf("resume did not advance to verifying: stage=%q", w.Stage)
	}
	content := git("-C", repo, "show", w.Head+":edit.txt")
	if !strings.Contains(content, "interrupted edit") || !strings.Contains(content, "resumed edit") {
		t.Fatalf("resumed submission lost edits: %q", content)
	}
	if lines := startLines(t, scratch("A"+suffix, "log")); lines != 1 {
		t.Fatalf("resume re-ran the interrupted attempt: %d starts", lines)
	}

	// 3. Expired lease with a second worker: no premature theft, stale epoch
	// refusal, no duplicate accounting.
	cmdB := exec.Command(bin, "step", fmt.Sprint(idB))
	cmdB.Env = append(os.Environ(), "MW_DATABASE_URL="+url, "MW_PROJECT="+projectFile, "MW_TEST_POSTGRES_BIN=")
	var outB bytes.Buffer
	cmdB.Stdout, cmdB.Stderr = &outB, &outB
	if err := cmdB.Start(); err != nil {
		t.Fatal(err)
	}
	doneB := make(chan error, 1)
	go func() { doneB <- cmdB.Wait() }()
	wait(func() bool { _, err := os.Stat(scratch("B"+suffix, "log")); return err == nil }, 20*time.Second, "second Builder start")
	// While leased, nobody else can claim it.
	if _, err := s.Claim(ctx, idB, time.Minute); err == nil {
		t.Fatal("claimed a live lease")
	}
	// Expire the lease; a second worker recovers the epoch.
	if out, err := exec.Command("psql", url, "-c", fmt.Sprintf("UPDATE mw3_work SET expires=clock_timestamp() WHERE id=%d", idB)).CombinedOutput(); err != nil {
		t.Fatalf("expire lease: %v %s", err, out)
	}
	takeover, err := s.Claim(ctx, idB, time.Hour)
	if err != nil {
		t.Fatalf("second worker could not recover the expired assignment: %v", err)
	}
	if err := cmdB.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-doneB:
		if err == nil {
			t.Fatalf("stale step exited 0: %s", outB.String())
		}
	case <-time.After(45 * time.Second):
		cmdB.Process.Kill()
		t.Fatalf("TERM did not stop the stale step: %s", outB.String())
	}
	if b := mustRead(t, scratch("B"+suffix, "log")); strings.Count(string(b), "start") != 1 {
		t.Fatalf("duplicate Builder attempts: %s", b)
	}
	// The interrupted client result was refused: the recovering principal
	// still owns the assignment and finishes it without a duplicate event.
	if w = workAt(idB); w.Owner == "" || w.Epoch != takeover.Epoch {
		t.Fatalf("takeover lease was disturbed: owner=%q epoch=%d want %d", w.Owner, w.Epoch, takeover.Epoch)
	}
	if err := s.Finish(ctx, takeover, ledger.Result{Outcome: "retry", Detail: "recovered by the second worker"}); err != nil {
		t.Fatalf("recovered worker cannot finish: %v", err)
	}
	if w = workAt(idB); w.Owner != "" || w.Expires != nil {
		t.Fatalf("recovered assignment not released: %+v", w)
	}
	// A is still queued from section 2. Ordered fairness never lets D
	// overtake a queued earlier item, so finish A through the full pipeline
	// before section 4 tests work D.
	if code, err, out := run("run", idA, 90*time.Second); code != 0 || workAt(idA).Stage != "live" {
		t.Fatalf("drain A: code %d err %v stage %s: %s", code, err, workAt(idA).Stage, out)
	}

	// 4. TERM during interactive QA in validation: a plain retry, never a
	// human attention hold, and the wrapper child does not survive.
	cmdD := exec.Command(bin, "run", fmt.Sprint(idD))
	cmdD.Env = append(os.Environ(), "MW_DATABASE_URL="+url, "MW_PROJECT="+projectFile, "MW_TEST_POSTGRES_BIN=")
	var outD bytes.Buffer
	cmdD.Stdout, cmdD.Stderr = &outD, &outD
	if err := cmdD.Start(); err != nil {
		t.Fatal(err)
	}
	doneD := make(chan error, 1)
	go func() { doneD <- cmdD.Wait() }()
	wait(func() bool { _, err := os.Stat("/tmp/mw-qa-" + suffix + "/pid"); return err == nil }, 45*time.Second, "interactive QA wrapper start")
	if err := cmdD.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-doneD:
		if err == nil {
			t.Fatalf("interrupted run exited 0: %s", outD.String())
		}
	case <-time.After(45 * time.Second):
		cmdD.Process.Kill()
		t.Fatalf("TERM did not stop the run: %s", outD.String())
	}
	// The wrapper child tree did not survive mw.
	qaPid := strings.TrimSpace(string(mustRead(t, filepath.Join("/tmp/mw-qa-"+suffix, "pid"))))
	wait(func() bool { return !processAlive(qaPid) }, 10*time.Second, "interactive QA wrapper exit")
	if processAlive(qaPid) {
		t.Fatalf("wrapper %s survived mw", qaPid)
	}
	if w = workAt(idD); w.Attention != "" || w.Owner != "" || w.Expires != nil || w.Stage != "validation" {
		t.Fatalf("interrupted validation not released as a retry: stage=%q owner=%q attention=%q expires=%v", w.Stage, w.Owner, w.Attention, w.Expires)
	}
	st, err := s.State(ctx)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range st.Events {
		if e.WorkID != idD {
			continue
		}
		if e.Action == "attention" {
			t.Fatalf("interrupted interactive QA recorded a human hold: %+v", e)
		}
	}
	// 5. Recovery: the released item reruns interactive QA and reaches live.
	code, err, out = run("run", idD, 120*time.Second)
	if code != 0 {
		t.Fatalf("recovery run failed (%d): %v %s", code, err, out)
	}
	if w = workAt(idD); w.Stage != "live" {
		t.Fatalf("recovery did not reach live: stage=%q", w.Stage)
	}
	if b := mustRead(t, filepath.Join("/tmp/mw-qa-"+suffix, "log")); strings.Count(string(b), "start") != 2 {
		t.Fatalf("interactive QA attempt count %d, want interrupted attempt plus recovery", strings.Count(string(b), "start"))
	}

	// 6. Ordinary success is unchanged.
	if code, err, out := run("step", idC, 90*time.Second); code != 0 {
		t.Fatalf("ordinary step failed (%d): %v %s", code, err, out)
	}
	if w = workAt(idC); w.Stage != "queued" {
		t.Fatalf("ordinary step did not advance: stage=%q", w.Stage)
	}
}

func mustRead(t *testing.T, path string) []byte {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read %s: %v", path, err)
	}
	return data
}

func startLines(t *testing.T, path string) int {
	return strings.Count(string(mustRead(t, path)), "start")
}

func processAlive(pid string) bool {
	return exec.Command("kill", "-0", pid).Run() == nil
}
