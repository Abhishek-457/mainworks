package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

const pin = "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// Fake SSH and Docker only. Run the real Git archive, shell quoting, tar,
// timeout and exit translation in a disposable directory.
func checkout(t *testing.T) string {
	t.Helper()
	home := t.TempDir()
	t.Chdir(home)
	t.Setenv("HOME", home)
	t.Setenv("GIT_CONFIG_NOSYSTEM", "1")
	t.Setenv("GIT_CONFIG_GLOBAL", "/dev/null")
	git := func(args ...string) string {
		out, err := exec.Command("git", args...).CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %s", args, out)
		}
		return strings.TrimSpace(string(out))
	}
	put := func(name, body string) {
		if err := os.WriteFile(filepath.Join(home, name), []byte(body), 0700); err != nil {
			t.Fatal(err)
		}
	}
	git("init", "-q")
	put("source", "committed")
	git("add", "source")
	git("-c", "user.name=Test", "-c", "user.email=test@test.invalid", "commit", "-qm", "seed")
	put("source", "uncommitted")
	put("other", "untracked")
	put("ssh", `#!/bin/sh
test "$2" = -oBatchMode=yes || exit 2
while test "$1" != --; do shift; done
case "$2" in
disk) export FIXTURE_FREE=1;;
io) export FIXTURE_PSI=91;;
volume) export FIXTURE_IMAGE=volumes;;
absent) exit 255;;
pressure-shift) case "$3" in *'docker run'*) export FIXTURE_PSI=91;; esac;;
spare) exec /bin/sh -c "$(printf '%s' "$3" | sed 's|/admission.lock|/spare/admission.lock|g')";;
lost) case "$3" in *'docker run'*) exit 255;; *) exec /bin/sh -c "$3";; esac;;
nolockdir) exec /bin/sh -c "$(printf '%s' "$3" | sed 's#/admission.lock#/proc/no/x.lock#')";;
esac
exec /bin/sh -c "$3"
`)
	put("df", `#!/bin/sh
echo "d 1 1 ${FIXTURE_FREE:-99999999}"
`)
	put("awk", `#!/bin/sh
case "$2" in /proc/pressure/io) echo "${FIXTURE_PSI:-0}";; *) exec /usr/bin/awk "$@";; esac
`)
	put("sudo", `#!/bin/sh
test "$1 $2 $3 $4 $5 $6 $7" = "-n -u gy-compute -H docker -H unix:///run/user/1001/docker.sock" || exit 2
shift 7
exec docker "$@"
`)
	put("docker", `#!/bin/bash
echo "$@" >> "$HOME/invocations"
case "$1" in
image) echo "${FIXTURE_IMAGE:-ready}";;
rm) exit 0;;
run)
while [[ "$1" != -c ]]; do
  case "$1" in MW_REVISION=*|MW_REUSED_SUITES=*) export "$1";; esac
  shift
done
args=("${@//\/tmp\/src/$HOME\/work}")
exec /bin/sh "${args[@]}";;
*) exit 2;;
esac
`)
	t.Setenv("PATH", home+":/usr/bin:/bin")
	return git("rev-parse", "HEAD")
}

func TestPlacement(t *testing.T) {
	sha := checkout(t)
	var out, log bytes.Buffer
	script := `test "$(cat source)" = committed
test ! -e .git
test ! -e other
printf '%s' "$MW_REVISION"`
	code := run([]string{"-image", "example.com/repo@" + pin, "-rootless-host", "worker-west", "-hosts", "disk,io,absent,volume,pressure-shift,worker-west,local", "--", script}, sha, "", &out, &log, filepath.Join(os.Getenv("HOME"), "admission.lock"))
	if code != 0 || out.String() != sha {
		t.Fatalf("code %d, output %s, %s", code, out.String(), log.String())
	}
	for _, s := range []string{"Skip disk", "Skip io", "Skip absent", "Skip volume", "Skip pressure-shift: locked pressure", "Running on worker-west"} {
		if !strings.Contains(log.String(), s) {
			t.Fatal(log.String())
		}
	}
	b, err := os.ReadFile("invocations")
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{"--rm", "--network=none", "--read-only", "--cpus=2", "--memory=2g", "--tmpfs=/tmp:rw,exec,nosuid,nodev,mode=1777,size=1g", "--pull=never", "--cap-drop=ALL", "rm --force mw-test-"} {
		if !bytes.Contains(b, []byte(s)) {
			t.Fatalf("missing %q in %s", s, b)
		}
	}
}

func TestVerdicts(t *testing.T) {
	for _, test := range []struct {
		name, host, script string
		code               int
	}{
		{"defect", "local", "exit 1", 1},
		{"infrastructure", "worker-east", "exit 75", 75},
		{"deadline", "local", "sleep 20", 75},
		{"lost ssh", "lost,local", "exit 0", 75},
		{"no capacity", "disk,io", "exit 0", 75},
	} {
		t.Run(test.name, func(t *testing.T) {
			sha := checkout(t)
			var out, log bytes.Buffer
			got := run([]string{"-image", pin, "-hosts", test.host, "-timeout", "1s", "--", test.script}, sha, "", &out, &log, filepath.Join(os.Getenv("HOME"), "admission.lock"))
			if got != test.code {
				t.Fatalf("code %d: %s", got, log.String())
			}
		})
	}
}

func TestRejectUnpinned(t *testing.T) {
	sha := checkout(t)
	for _, tc := range [][2]string{{"node:latest", sha}, {pin, "HEAD"}, {pin, strings.Repeat("0", 40)}} {
		var out, log bytes.Buffer
		if run([]string{"-image", tc[0], "--", "true"}, tc[1], "", &out, &log, filepath.Join(os.Getenv("HOME"), "admission.lock")) != retry {
			t.Fatal("ran invalid assignment")
		}
	}
	if _, err := os.Stat("invocations"); !os.IsNotExist(err) {
		t.Fatal("contacted Docker before validating inputs")
	}
}

func TestAdmissionProcess(t *testing.T) {
	if os.Getenv("MW_TEST_ADMISSION_CHILD") != "1" {
		return
	}
	args := []string{"-image", pin, "-timeout", "15s"}
	if hosts := os.Getenv("MW_TEST_ADMISSION_HOSTS"); hosts != "" {
		args = append(args, "-hosts", hosts)
	}
	os.Exit(run(append(args, "--", os.Getenv("MW_TEST_ADMISSION_SCRIPT")),
		os.Getenv("MW_TEST_ADMISSION_REVISION"), "", os.Stdout, os.Stderr, os.Getenv("MW_TEST_ADMISSION_LOCK")))
}

func TestAdmissionAcrossProjects(t *testing.T) {
	t.Setenv("MW_TEST_SLOTS", "1")
	sha := checkout(t)
	host := os.Getenv("HOME")
	other := t.TempDir()
	clone := exec.Command("git", "clone", "--quiet", "--local", "--", host, other)
	if out, err := clone.CombinedOutput(); err != nil {
		t.Fatalf("second checkout: %v: %s", err, out)
	}
	process := func(dir, hosts, lock, script string) *exec.Cmd {
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestAdmissionProcess$")
		cmd.Dir = dir
		cmd.Env = append(os.Environ(), "MW_TEST_ADMISSION_CHILD=1", "MW_TEST_ADMISSION_SCRIPT="+script,
			"MW_TEST_ADMISSION_REVISION="+sha, "MW_TEST_ADMISSION_LOCK="+lock)
		if hosts != "" {
			cmd.Env = append(cmd.Env, "MW_TEST_ADMISSION_HOSTS="+hosts)
		}
		return cmd
	}
	entered := filepath.Join(host, "entered")
	release := filepath.Join(host, "release")
	first := process(host, "", filepath.Join(host, "admission.lock"), "touch "+quote(entered)+"\nwhile ! test -e "+quote(release)+"; do sleep .02; done")
	var firstLog bytes.Buffer
	first.Stdout, first.Stderr = &firstLog, &firstLog
	if err := first.Start(); err != nil {
		t.Fatal(err)
	}
	waited := false
	defer func() {
		if !waited {
			_ = os.WriteFile(release, nil, 0600)
			_ = first.Wait()
		}
	}()
	for deadline := time.Now().Add(5 * time.Second); ; {
		if _, err := os.Stat(entered); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("first project never entered Docker")
		}
		time.Sleep(10 * time.Millisecond)
	}
	second := process(other, "", filepath.Join(host, "admission.lock"), "echo second-project")
	out, err := second.CombinedOutput()
	var exit *exec.ExitError
	// A host whose only refusal is a held slot reports the capacity wait 76,
	// never the infrastructure retry 75 used for the mixed reports below.
	if !errors.As(err, &exit) || exit.ExitCode() != slotBusy ||
		!bytes.Contains(out, []byte("slot unavailable")) || bytes.Contains(out, []byte("Running on")) {
		t.Fatalf("concurrent project: %v\n%s", err, out)
	}
	// A mixed report is different: one host's admission refused for a
	// non-slot reason (its lock directory is unwritable) while another's
	// slot was busy. That stays 75, an infrastructure retry.
	out, err = process(other, "nolockdir,local", filepath.Join(host, "admission.lock"), "echo mixed").CombinedOutput()
	if !errors.As(err, &exit) || exit.ExitCode() != retry ||
		!bytes.Contains(out, []byte("slot unavailable")) || bytes.Contains(out, []byte("mixed")) {
		t.Fatalf("mixed decline: %v\n%s", err, out)
	}
	out, err = process(other, "io,local", filepath.Join(host, "admission.lock"), "echo pressure").CombinedOutput()
	if !errors.As(err, &exit) || exit.ExitCode() != retry || !bytes.Contains(out, []byte("slot unavailable")) || bytes.Contains(out, []byte("Running on")) {
		t.Fatalf("pressure and occupied slot: %v\n%s", err, out)
	}
	if err := os.WriteFile(release, nil, 0600); err != nil {
		t.Fatal(err)
	}
	err = first.Wait()
	waited = true
	if err != nil {
		t.Fatalf("first project: %v\n%s", err, &firstLog)
	}
	// The Docker shim reuses the fake container's work directory.
	if err := os.RemoveAll(filepath.Join(host, "work")); err != nil {
		t.Fatal(err)
	}
	out, err = process(other, "", filepath.Join(host, "admission.lock"), "echo second-project").CombinedOutput()
	if err != nil || !bytes.Contains(out, []byte("second-project")) {
		t.Fatalf("retry after releasing slot: %v\n%s", err, out)
	}
}

func TestRootlessHostIsExplicit(t *testing.T) {
	c := config{rootlessHost: "worker-west"}
	if !strings.HasPrefix(c.docker("worker-west"), "sudo -n -u gy-compute ") || c.docker("worker-east") != "docker" || (config{}).docker("worker-west") != "docker" {
		t.Fatal("unexpected Docker host selection")
	}
}
