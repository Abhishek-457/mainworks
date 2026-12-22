package main

import (
	"fmt"
	"mainworks.local/v3/internal/ledger"
	"mainworks.local/v3/internal/runner"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"
)

// A small module with the engine's real version command keeps the default
// regression suite usable outside Git. The opt-in trial builds the whole CLI.
func TestRecovery(t *testing.T) { exercise(t, "small") }
func TestEngineTrial(t *testing.T) {
	if os.Getenv("MW_RELEASE_TRIAL") != "1" {
		t.Skip("set MW_RELEASE_TRIAL=1 for the complete engine trial")
	}
	exercise(t, "full")
}

func exercise(t *testing.T, mode string) {
	ctx := t.Context()
	root, err := filepath.Abs("../..")
	if err != nil {
		t.Fatal(err)
	}
	d := t.TempDir()
	install := filepath.Join(d, "install")
	tree := filepath.Join(d, "tree")
	mw := filepath.Join(d, "mw")
	adapter := filepath.Join(d, "mw-release")
	probe := filepath.Join(root, "demo", "rollout.sh")
	if mode == "small" {
		check := exec.Command(probe)
		check.Env = []string{"MW_DEACTIVATE=1", "MW_ACTIVE_BINARY=" + filepath.Join(install, "current")}
		if err := check.Run(); err != nil {
			t.Fatal(err)
		}
	}
	receipt := filepath.Join(d, "receipt")
	goTool := filepath.Join(runtime.GOROOT(), "bin", "go")
	for k, v := range map[string]string{"GIT_CONFIG_NOSYSTEM": "1", "GIT_CONFIG_GLOBAL": "/dev/null", "GOPROXY": "off", "GOTOOLCHAIN": "local", "MW_PROOFS": "", "MW_OBSERVED_REVISION": receipt} {
		t.Setenv(k, v)
	}
	must := func(args ...string) string {
		t.Helper()
		out, err := exec.CommandContext(ctx, args[0], args[1:]...).CombinedOutput()
		if err != nil {
			t.Fatalf("%v: %s %v", args, out, err)
		}
		return strings.TrimSpace(string(out))
	}
	write := func(path, text string) {
		t.Helper()
		if err := os.WriteFile(path, []byte(text), 0700); err != nil {
			t.Fatal(err)
		}
	}
	must(goTool, "build", "-o", adapter, ".")
	if err = os.Mkdir(install, 0700); err != nil {
		t.Fatal(err)
	}
	if mode != "small" {
		// Archive only the committed module, whether it is the repository root or v3/.
		archive := filepath.Join(d, "engine.tar")
		must("git", "-C", root, "archive", "-o", archive, "HEAD", ".")
		if err = os.Mkdir(tree, 0700); err != nil {
			t.Fatal(err)
		}
		must("tar", "-xf", archive, "-C", tree)
	} else {
		if err = os.MkdirAll(filepath.Join(tree, "cmd/mw"), 0700); err != nil {
			t.Fatal(err)
		}
		write(filepath.Join(tree, "go.mod"), "module mainworks.local/v3\n\ngo 1.25\n")
		source, err := os.ReadFile(filepath.Join(root, "cmd/mw/version.go"))
		if err != nil {
			t.Fatal(err)
		}
		write(filepath.Join(tree, "cmd/mw/version.go"), string(source))
		write(filepath.Join(tree, "cmd/mw/main.go"), "package main\nimport \"os\"\nfunc main(){_ = writeVersion(os.Stdout,os.Args[2:])}\n")
	}
	must("git", "init", "-q", tree)
	must("git", "-C", tree, "add", "-f", ".")
	t.Chdir(tree)
	next := func() string {
		t.Helper()
		must("git", "-c", "user.name=Trial", "-c", "user.email=trial@test.invalid", "commit", "-qm", "Trial", "--allow-empty")
		rev := must("git", "rev-parse", "HEAD")
		t.Setenv("MW_REVISION", rev)
		must(goTool, "build", "-buildvcs=true", "-o", mw, "./cmd/mw")
		return rev
	}
	command := func(check, op string, extra ...string) *exec.Cmd {
		args := []string{op, "-root", install, "-probe", check}
		if op == "deploy" {
			args = append(args, "-binary", mw)
		}
		return exec.CommandContext(ctx, adapter, append(args, extra...)...)
	}
	call := func(ok bool, check, op string, extra ...string) {
		t.Helper()
		os.Remove(receipt)
		out, err := command(check, op, extra...).CombinedOutput()
		t.Logf("%s %s", op, strings.TrimSpace(string(out)))
		if (err == nil) != ok {
			t.Fatalf("%s: %v %s", op, err, out)
		}
		if op == "deploy" || op == "live" {
			actual, e := os.ReadFile(receipt)
			if ok && (e != nil || strings.TrimSpace(string(actual)) != os.Getenv("MW_REVISION")) || !ok && e == nil {
				t.Fatalf("unexpected receipt %q, %v", actual, e)
			}
		}
	}
	active := func(rev string) {
		t.Helper()
		link, err := os.Readlink(filepath.Join(install, "current"))
		if err != nil || link != rev {
			t.Fatalf("expected %s, got %s %v", rev, link, err)
		}
	}
	first := next()
	var writeAfterRestart func()
	if mode == "service" {
		probe, writeAfterRestart = serviceFixture(t, root, d, install, mw)
		reject := filepath.Join(d, "reject-first")
		stopped := filepath.Join(d, "confirmed-offline")
		write(reject, fmt.Sprintf(`#!/bin/sh
set -eu
%q
if [ "${MW_DEACTIVATE:-}" = 1 ]; then touch %q; exit 0; fi
exit 1
`, probe, stopped))
		call(false, reject, "deploy")
		if _, err := os.Stat(stopped); err != nil {
			t.Fatal(err)
		}
		// The same deployment can retry after automatic recovery.
	}
	call(true, probe, "deploy")
	for _, status := range []int{75, 1} {
		check := filepath.Join(d, "status")
		write(check, fmt.Sprintf("#!/bin/sh\nexit %d\n", status))
		if ex, ok := command(check, "live").Run().(*exec.ExitError); !ok || ex.ExitCode() != status {
			t.Fatalf("expected probe status %d, got %v", status, ex)
		}
	}
	pipe := filepath.Join(d, "fifo")
	write(pipe, `#!/bin/sh
mkfifo "$MW_OBSERVED_REVISION"
`)
	call(false, pipe, "live")
	wrong := filepath.Join(d, "mismatch")
	write(wrong, `#!/bin/sh
echo 0000000000000000000000000000000000000000 > "$MW_OBSERVED_REVISION"
`)
	if ex, ok := command(wrong, "live").Run().(*exec.ExitError); !ok || ex.ExitCode() != 1 {
		t.Fatalf("expected mismatch failure, got %v", ex)
	}
	// A partial receipt or a probe timeout gives no verdict and changes nothing.
	partial := filepath.Join(d, "partial")
	write(partial, `#!/bin/sh
printf deadbeef > "$MW_OBSERVED_REVISION"
`)
	slow := filepath.Join(d, "slow")
	write(slow, `#!/bin/sh
exec sleep 5
`)
	for _, c := range [][]string{{partial}, {slow, "-timeout", "200ms"}} {
		os.Remove(receipt)
		if ex, ok := command(c[0], "live", c[1:]...).Run().(*exec.ExitError); !ok || ex.ExitCode() != 75 {
			t.Fatalf("expected no verdict from %s, got %v", c[0], ex)
		}
		if _, err := os.Stat(receipt); err == nil {
			t.Fatal("an inconclusive Live check wrote a receipt")
		}
	}
	t.Setenv("MW_PROOFS", `["invoice"]`)
	t.Setenv("MW_EVIDENCE", filepath.Join(d, "absent"))
	call(false, probe, "live")
	t.Setenv("MW_PROOFS", "")
	call(true, probe, "live")
	protected := func(first string, pass bool, wrapperFails, inconclusive bool) {
		repo := filepath.Join(d, first+"-mirror.git")
		if inconclusive {
			repo = filepath.Join(d, first+"-inconclusive-mirror.git")
		}
		must("git", "clone", "--bare", "--no-local", tree, repo)
		producer := filepath.Join(d, "producer")
		write(producer, fmt.Sprintf(`#!/bin/sh
set -eu
test "$MW_PROOFS" = '["invoice"]'
test "$MW_ENVIRONMENT" = live
MW_ACTIVE_BINARY=%q %q
printf '{"revision":"%%s","environment":"live","passed":{"invoice":"observed version"}}' "$(cat "$MW_OBSERVED_REVISION")" > "$MW_EVIDENCE"
`, filepath.Join(install, "current"), probe))
		if !pass {
			write(producer, fmt.Sprintf("#!/bin/sh\ntest -f %q && exit 1\nexit 75\n", filepath.Join(d, "live-ran")))
		}
		p := runner.Project{Repo: repo, Seconds: 30, ScenarioProducer: producer, Live: fmt.Sprintf("%q live -root %q -probe %q", adapter, install, probe)}
		if !pass {
			p.Live += fmt.Sprintf(" && touch %q", filepath.Join(d, "live-ran"))
		}
		if wrapperFails {
			p.Live += " && exit 1"
		}
		if inconclusive {
			p.Live = fmt.Sprintf("%q live -root %q -probe %q", adapter, install, partial)
		}
		s, err := ledger.Open(ctx, os.Getenv("MW_TEST_DATABASE_URL"), repo)
		if err != nil {
			t.Fatal(err)
		}
		defer s.Close()
		s.RequiredProofs = []string{"invoice"}
		w, err := s.Create(ctx, "release", "check version", 0, 0)
		if err != nil {
			t.Fatal(err)
		}
		for range 6 {
			a, e := s.Claim(ctx, w.ID, time.Minute)
			if e != nil {
				t.Fatal(e)
			}
			r := ledger.Result{Outcome: "passed", Head: first, Base: first, Candidate: first}
			if a.Stage == "validation" {
				r.Evidence = &ledger.Evidence{Revision: first, Environment: "candidate", Passed: map[string]string{"invoice": "fixture"}}
			}
			if e = s.Finish(ctx, a, r); e != nil {
				t.Fatal(e)
			}
		}
		result, e := p.Step(ctx, s, w.ID)
		if inconclusive {
			// No verdict leaves the active release alone. Any rollback needs a failed verdict.
			if result.Outcome == "failed" || result.Outcome == "passed" {
				t.Fatalf("inconclusive Live observation recorded %q: %v", result.Outcome, e)
			}
			active(first)
			return
		}
		if (!pass || wrapperFails) && e == nil && result.Outcome == "failed" {
			return
		}
		if !pass || wrapperFails || e != nil || result.Outcome != "passed" || result.Evidence == nil {
			t.Fatal(result, e)
		}
	}
	if mode == "service" {
		protected(first, true, false, false)
		protected(first, true, false, true)
	}
	second := next()
	t.Setenv("MW_REVISION", first)
	call(false, probe, "deploy")
	t.Setenv("MW_REVISION", second)
	// Kill only this disposable adapter after it has switched the symlink.
	block := filepath.Join(d, "wait")
	ready := filepath.Join(d, "switched")
	write(block, fmt.Sprintf("#!/bin/sh\ntouch %q\nexec sleep 20\n", ready))
	crash := command(block, "deploy")
	if err = crash.Start(); err != nil {
		t.Fatal(err)
	}
	defer crash.Process.Kill()
	deadline := time.Now().Add(5 * time.Second)
	for {
		if _, err = os.Stat(ready); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("did not reach activation")
		}
		time.Sleep(10 * time.Millisecond)
	}
	active(second)
	call(false, probe, "recover") // still locked
	if err = crash.Process.Kill(); err != nil {
		t.Fatal(err)
	}
	if err = crash.Wait(); err == nil {
		t.Fatal("expected interruption")
	}
	call(true, probe, "recover")
	call(true, probe, "deploy") // interrupted handoff replay
	if writeAfterRestart != nil {
		writeAfterRestart()
	}
	call(true, probe, "live")
	call(false, probe, "rollback", "-from", first, "-to", second)
	prior := filepath.Join(install, first)
	if err = os.Rename(prior, prior+".bak"); err != nil {
		t.Fatal(err)
	}
	write(prior, "invalid")
	call(false, probe, "rollback", "-from", second, "-to", first)
	active(second)
	if err = os.Rename(prior+".bak", prior); err != nil {
		t.Fatal(err)
	}
	call(true, probe, "rollback", "-from", second, "-to", first)
	active(first)
	call(false, probe, "deploy") // cannot resurrect a rolled-back revision
	call(false, probe, "live")
	if mode == "service" {
		rejected := next()
		call(true, probe, "deploy")
		protected(rejected, false, false, false)
		wrapped := next()
		call(true, probe, "deploy")
		protected(wrapped, true, true, false)
	}
	third := next()
	bad := filepath.Join(d, "reject")
	observedThird := filepath.Join(d, "third-receipt")
	write(bad, fmt.Sprintf(`#!/bin/sh
set -e
%q
if [ "$(readlink "$MW_ACTIVE_BINARY")" = %q ]; then
  cp "$MW_OBSERVED_REVISION" %q
  exit 1
fi
`, probe, third, observedThird))
	call(false, bad, "deploy")
	if observed, err := os.ReadFile(observedThird); err != nil || strings.TrimSpace(string(observed)) != third {
		t.Fatalf("third revision failed before the intended health check: %v", err)
	}
	active(first)
	// A retry after publication failed must also restore the verified release.
	call(true, probe, "deploy")
	call(false, bad, "deploy")
	active(first)
	t.Setenv("MW_REVISION", first)
	call(true, probe, "live")
	if mode == "service" {
		return // Keep the restored process serving until supervised shutdown.
	}
	// Detect an out-of-band switch without modifying it.
	current := filepath.Join(install, "current")
	if err = os.Remove(current); err != nil {
		t.Fatal(err)
	}
	if err = os.Symlink(second, current); err != nil {
		t.Fatal(err)
	}
	call(false, probe, "live")
	active(second)
}
